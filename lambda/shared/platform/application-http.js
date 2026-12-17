import { randomUUID } from 'node:crypto';
import { mapIntent } from '../intent-dto.js';
import { artifactHistoryDto, artifactVersionDto } from '../artifact-dto.js';
import { spacePermissions } from '../space-role-policy.js';
import { projectInput, projectRepositories } from './project-input.js';
import { isExecutionReadOnly, PlatformError } from './contracts.js';
import { readHttpJson, readHttpBytes } from './http.js';
import { createMembershipHttp } from './membership-http.js';
import { createStageResponsibilityReader } from './stage-responsibility-http.js';
import { createCatalogHttp } from './catalog-http.js';
import { createReleaseHttp, releaseHttpError } from './release-http.js';
import { createAdminUsersHttp } from './admin-users-http.js';
import { createArtifactHttp } from './artifact-http.js';
import { createIntentReadHttp, storedIntentCapabilities } from './intent-read-http.js';

const segment = (value) => {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new PlatformError('INVALID_PATH', 'Malformed path encoding');
  }
};
const unavailable = () => {
  throw new PlatformError(
    'AZURE_ROUTE_UNAVAILABLE',
    'This operation has not passed platform conformance. No AWS fallback or execution was attempted.',
    501,
  );
};

/** Existing dashboard REST shapes, only for implemented domains. */
export function createApplicationHttp({
  platform,
  clock = () => new Date().toISOString(),
  ids = randomUUID,
}) {
  const access = async (projectId, user, action = 'read') => {
    if (await platform.membership.getUserDeletion(user.userId))
      throw new PlatformError('USER_DELETING', 'Application access has been removed', 403);
    const member = await platform.membership.get(projectId, user.userId);
    if (!spacePermissions(member?.membershipRole)[action])
      throw new PlatformError('SPACE_FORBIDDEN', `Space ${action} permission required`, 403);
    return member;
  };
  const projectDto = (project, member) => ({
    ...project,
    userRole: member.membershipRole,
    permissions: spacePermissions(member.membershipRole),
  });
  const intentDto = (meta) => ({
    ...mapIntent(meta),
    ...storedIntentCapabilities(meta, platform.binding),
  });
  const ensureProjection = (meta) =>
    platform.knowledge.ensureIntent({
      projectId: meta.projectId,
      intentId: meta.intentId,
      title: meta.title ?? '',
      revision: meta.draftRevision ?? 0,
    });
  const readIntent = async (projectId, intentId, user) => {
    await access(projectId, user);
    const meta = await platform.execution.getExecution(intentId);
    if (!meta || meta.projectId !== projectId)
      throw new PlatformError('INTENT_NOT_FOUND', 'Intent not found in this space', 404);
    if (!isExecutionReadOnly(meta, platform.binding)) await ensureProjection(meta);
    else if (!(await platform.knowledge.getIntent({ projectId, intentId })))
      throw new PlatformError(
        'INTENT_HISTORY_INCOMPLETE',
        'Stored intent has no knowledge anchor',
        503,
      );
    return meta;
  };
  const membership = createMembershipHttp({ platform, access });
  const responsibilities = createStageResponsibilityReader({ platform, access });
  const catalog = createCatalogHttp({ platform, access });
  const releases = createReleaseHttp({ platform });
  const adminUsers = createAdminUsersHttp({ platform });
  const artifactActions = createArtifactHttp({ platform });
  const intentRead = createIntentReadHttp({ platform, clock });
  return async (request, user, route) => {
    const { method } = request;
    const params = new URL(request.url).searchParams;
    const result = (body, status = 200) => ({ status, body });
    const adminResult = await adminUsers(request, user, route);
    if (adminResult) return adminResult;
    for (const handle of [releases, catalog]) {
      try {
        const catalogResult = await handle(request, user, route);
        if (catalogResult) return catalogResult;
      } catch (error) {
        const response = releaseHttpError(error);
        if (response) return response;
        throw error;
      }
    }
    if (route === '/users' && method === 'GET')
      return result(await platform.identities.list(user.issuer));
    if (route === '/projects' && method === 'POST') {
      const settings = projectInput(await readHttpJson(request), { create: true, now: clock() });
      const { project, member } = await platform.membership.createOwnedProject({
        projectId: ids(),
        userId: user.userId,
        name: settings.name,
        description: settings.description,
        settings,
      });
      return result(projectDto(project, member), 201);
    }
    if (route === '/projects' && method === 'GET') {
      if (params.get('discoverable') === '1')
        return result(await platform.membership.listDiscoverableSpaces(user.userId));
      const items = [];
      let token = params.get('nextToken');
      do {
        const page = await platform.membership.listUserSpaces(user.userId, token);
        for (const member of page.items) {
          const project = await platform.knowledge.getProject(member.pk.slice('SPACE#'.length));
          if (!project)
            throw new PlatformError(
              'PROJECT_RECORD_MISSING',
              'Space membership has no canonical project record',
              503,
            );
          items.push(projectDto(project, member));
        }
        token = page.nextToken;
        if (params.get('paged') === '1' || params.has('nextToken'))
          return result({ items, nextToken: token });
      } while (token);
      return result(items);
    }
    const projectMatch = /^\/projects\/([^/]+)(?:\/(.*))?$/.exec(route);
    if (!projectMatch) return null;
    const projectId = segment(projectMatch[1]);
    const tail = projectMatch[2] ?? '';
    if (tail === 'stage-responsibilities' && method === 'GET')
      return result(await responsibilities(projectId, user, Object.fromEntries(params)));
    const membershipResult = await membership(request, user, projectId, tail);
    if (membershipResult) return membershipResult;
    if (tail === 'realtime-token' && method === 'POST') {
      if (!platform.collaboration) return unavailable();
      return result(await platform.collaboration.issueToken(user, { projectId }));
    }
    if (!tail && (method === 'GET' || method === 'PUT')) {
      const member = await access(projectId, user, method === 'PUT' ? 'manage' : 'read');
      if (params.has('section')) return unavailable();
      const current = await platform.knowledge.getProject(projectId);
      if (!current) throw new PlatformError('PROJECT_NOT_FOUND', 'Space not found', 404);
      const project =
        method === 'GET'
          ? current
          : await platform.knowledge.updateProject({
              projectId,
              userId: user.userId,
              patch: await readHttpJson(request),
            });
      if (!project) throw new PlatformError('PROJECT_NOT_FOUND', 'Space not found', 404);
      return result(projectDto(project, member));
    }
    if (tail === 'repos' && ['GET', 'POST', 'DELETE'].includes(method)) {
      await access(projectId, user, method === 'GET' ? 'read' : 'manage');
      if (method === 'GET') {
        const project = await platform.knowledge.getProject(projectId);
        if (!project) throw new PlatformError('PROJECT_NOT_FOUND', 'Space not found', 404);
        return result(projectRepositories(project));
      }
      if (method === 'POST')
        return result(
          await platform.knowledge.changeRepository({
            projectId,
            userId: user.userId,
            action: 'add',
            repository: await readHttpJson(request),
          }),
          201,
        );
      const url = params.get('url');
      return result(
        await platform.knowledge.changeRepository({
          projectId,
          userId: user.userId,
          action: 'remove',
          url: url?.startsWith('azure-devops:') ? url : url == null ? null : segment(url),
        }),
      );
    }
    if (tail === 'intents') {
      await access(projectId, user, method === 'GET' ? 'read' : 'write');
      if (method === 'POST') {
        const input = await readHttpJson(request, 1024 * 1024);
        if (input.draftOnly !== true) return unavailable();
        const meta = await platform.execution.createBusinessDraft({
          projectId,
          userId: user.userId,
          input,
        });
        await ensureProjection(meta);
        return result(intentDto(meta), 201);
      }
      if (method === 'GET') {
        const status = params.get('status') || null;
        if (params.get('paged') === '1') {
          let cursor;
          const token = params.get('nextToken');
          if (token) {
            try {
              if (token.length > 4096 || !/^[\w-]+$/.test(token)) throw new Error();
              cursor = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'));
              if (!cursor || typeof cursor !== 'object' || Array.isArray(cursor)) throw new Error();
            } catch {
              throw new PlatformError('INVALID_CURSOR', 'Invalid continuation token');
            }
          }
          const page = await platform.execution.listProjectExecutionsPage({
            projectId,
            status,
            limit: 50,
            cursor,
          });
          return result({
            items: page.items.map(intentDto),
            nextToken: page.cursor
              ? Buffer.from(JSON.stringify(page.cursor)).toString('base64url')
              : null,
          });
        }
        const rows = await platform.execution.listProjectExecutions({ projectId, status });
        return result(rows.map(intentDto));
      }
      return null;
    }
    const intentMatch = /^intents\/([^/]+)(?:\/(.*))?$/.exec(tail);
    if (!intentMatch) return null;
    const intentId = segment(intentMatch[1]);
    const part = intentMatch[2] ?? '';
    const editState = params.get('editState');
    if (!part && method === 'GET' && editState) {
      await access(projectId, user);
      const current = await platform.execution.getExecution(intentId);
      if (!current || current.projectId !== projectId)
        throw new PlatformError('INTENT_NOT_FOUND', 'Intent not found in this space', 404);
      if (editState === 'draft')
        return result({ draftRevision: current.draftRevision ?? 0, status: current.status });
      const state = await platform.knowledge.getArtifactEditState(
        { projectId, intentId },
        editState,
      );
      if (!state) throw new PlatformError('ARTIFACT_NOT_FOUND', 'Artifact not found', 404);
      return result(state);
    }
    const artifactRoute = /^artifacts\/([^/]+)\/versions(?:\/([^/]+))?$/.exec(part);
    const artifactAction = /^artifacts\/([^/]+)\/(content|verify|impact)$/.exec(part);
    const artifactRead = method === 'GET' && (part === 'artifacts' || artifactRoute);
    const graphRead = method === 'GET' && part === 'graph';
    const historyRead = method === 'GET' && ['', 'outputs', 'audit', 'composes'].includes(part);
    // The disabled execution surface is checked before any projection or side effect.
    if (
      ![
        '',
        'edit-state',
        'discussions',
        'discussions/search',
        'realtime-token',
        'realtime-connect',
      ].includes(part) &&
      !part.startsWith('discussions/') &&
      !artifactRead &&
      !artifactAction &&
      !graphRead &&
      !historyRead
    )
      return null;
    const meta = await readIntent(projectId, intentId, user);
    const scope = { projectId, intentId };
    if (historyRead) return intentRead(scope, part, params);
    if (graphRead) return result(await platform.knowledge.getKnowledgeGraph(scope));
    if (artifactAction)
      return artifactActions(request, user, scope, segment(artifactAction[1]), artifactAction[2]);
    if (part === 'artifacts' && method === 'GET')
      return result(
        await platform.knowledge.readArtifactContentsPage(scope, { cursor: params.get('cursor') }),
      );
    if (artifactRead && artifactRoute) {
      const versionId = artifactRoute[2] ? segment(artifactRoute[2]) : null;
      const history = await platform.knowledge.getArtifactHistory(
        scope,
        segment(artifactRoute[1]),
        { versionId },
      );
      if (!history) throw new PlatformError('ARTIFACT_NOT_FOUND', 'Artifact not found', 404);
      if (!artifactRoute[2]) return result(artifactHistoryDto(history));
      const version = history.versions.find((entry) => entry.summary.versionId === versionId);
      if (!version)
        throw new PlatformError('ARTIFACT_VERSION_NOT_FOUND', 'Artifact version not found', 404);
      return result(artifactVersionDto(version));
    }
    if (part === 'realtime-token' && method === 'POST') {
      if (!platform.collaboration) return unavailable();
      return result(await platform.collaboration.issueToken(user, scope));
    }
    if (part === 'realtime-connect' && method === 'POST') {
      if (!platform.realtime) return unavailable();
      return result(await platform.realtime.connect({ identity: user, scope }));
    }
    if (part === 'edit-state' && method === 'GET')
      return result({ draftRevision: meta.draftRevision ?? 0, status: meta.status });
    if (!part && method === 'PATCH') {
      const updated = await platform.execution.updateBusinessDraft({
        projectId,
        intentId,
        userId: user.userId,
        input: await readHttpJson(request, 1024 * 1024),
      });
      await ensureProjection(updated);
      return result(intentDto(updated));
    }
    if (part === 'discussions') {
      if (method === 'GET') return result(await platform.discussions.list(scope, user));
      if (method === 'POST')
        return result(
          await platform.discussions.getOrCreate(scope, user, await readHttpJson(request)),
        );
    }
    if (part === 'discussions/search' && method === 'GET')
      return result(await platform.discussions.search(scope, user, Object.fromEntries(params)));
    const discussionMatch = /^discussions\/([^/]+)(?:\/(.*))?$/.exec(part);
    if (!discussionMatch) return null;
    const discussionId = segment(discussionMatch[1]);
    const action = discussionMatch[2] ?? '';
    const fileScope = { ...scope, discussionId };
    const base = `/projects/${encodeURIComponent(projectId)}/intents/${encodeURIComponent(intentId)}/discussions/${encodeURIComponent(discussionId)}`;
    if (action === 'attachments' && method === 'POST') {
      if (!platform.files) return unavailable();
      const input = await readHttpJson(request);
      const reserved = await platform.files.reserve(fileScope, user, input);
      return result({
        url: `${base}/attachments/${encodeURIComponent(input.attachmentId)}/content`,
        fields: {},
        transport: 'application',
        ...reserved,
      });
    }
    const fileRoute = /^attachments\/([^/]+)(?:\/(content|commit|download))?$/.exec(action);
    if (fileRoute) {
      if (!platform.files) return unavailable();
      const attachmentId = segment(fileRoute[1]);
      if (fileRoute[2] === 'content' && method === 'PUT') {
        const info = await platform.files.uploadInfo(fileScope, user, attachmentId);
        if (
          request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== info.mimeType
        )
          throw new PlatformError(
            'ATTACHMENT_MIME_MISMATCH',
            'Upload must use the reserved MIME type',
            415,
          );
        const bytes = await readHttpBytes(request, info.size);
        await platform.files.upload(fileScope, user, attachmentId, bytes);
        return result(null, 204);
      }
      if (fileRoute[2] === 'commit' && method === 'POST')
        return result(await platform.files.commit(fileScope, user, attachmentId));
      if (!fileRoute[2] && method === 'DELETE') {
        await platform.files.remove(fileScope, user, attachmentId);
        return result(null, 204);
      }
      if (fileRoute[2] === 'download' && method === 'GET') {
        const allowed = await platform.files.authorizeDownload(
          fileScope,
          user,
          attachmentId,
          params.get('messageId'),
        );
        return result({
          transport: 'application',
          expiresIn: 0,
          ...allowed,
          url: `${base}/attachments/${encodeURIComponent(attachmentId)}/content?${new URLSearchParams({ messageId: params.get('messageId') })}`,
        });
      }
      if (fileRoute[2] === 'content' && method === 'GET')
        return {
          status: 200,
          binary: await platform.files.download(
            fileScope,
            user,
            attachmentId,
            params.get('messageId'),
          ),
        };
      return null;
    }
    if (action === 'artifact-references') {
      await platform.discussions.get(scope, user, discussionId);
      if (method === 'POST') {
        await access(projectId, user, 'write');
        const ref = await readHttpJson(request);
        return result(
          await platform.knowledge.pinArtifactReference(scope, ref, { actorId: user.userId }),
        );
      }
      if (method === 'GET') {
        const artifactId = params.get('artifactId');
        if (!artifactId)
          return result(
            (await platform.knowledge.readArtifactHeads(scope, { withContent: false })).map(
              (head) => ({
                artifactId: head.id,
                logicalKey: head.contentKey,
                title: head.title || head.id,
              }),
            ),
          );
        const logicalKey = params.get('logicalKey') || undefined;
        if (params.has('versionId')) {
          const data = await platform.knowledge.readArtifactReference(scope, {
            artifactId,
            logicalKey,
            versionId: params.get('versionId'),
          });
          if (params.get('metadataOnly') === 'true') {
            const { content: _content, ...metadata } = data;
            return result(metadata);
          }
          return result(data);
        }
        const history = await platform.knowledge.getArtifactHistory(
          scope,
          logicalKey || artifactId,
        );
        if (!history) throw new PlatformError('ARTIFACT_NOT_FOUND', 'Artifact not found', 404);
        const listed = artifactHistoryDto(history);
        return result(
          [...(listed.current ? [listed.current] : []), ...listed.versions].map((version) => ({
            kind: 'artifact',
            artifactId: version.artifactId,
            logicalKey: history.logicalKey,
            versionId: version.versionId,
            title: version.title || version.artifactId,
            filename: `${version.title || 'artifact'}.md`,
            mimeType: 'text/markdown',
            size: version.contentLength,
            generation: version.generation,
            contentHash: version.contentHash,
            ...(version.current ? { current: true } : {}),
          })),
        );
      }
      return null;
    }
    if (action === 'messages') {
      if (method === 'GET')
        return result(
          await platform.discussions.messages(
            scope,
            user,
            discussionId,
            Object.fromEntries(params),
          ),
        );
      if (method === 'POST')
        return result(
          await platform.discussions.post(
            scope,
            user,
            discussionId,
            await readHttpJson(request, 128 * 1024),
          ),
          201,
        );
    }
    if (!action && method === 'PUT')
      return result(
        await platform.discussions.update(scope, user, discussionId, await readHttpJson(request)),
      );
    if (action === 'read' && method === 'PUT')
      return result(
        await platform.discussions.markRead(scope, user, discussionId, await readHttpJson(request)),
      );
    const redaction = /^messages\/([^/]+)\/redact$/.exec(action);
    if (redaction && method === 'POST')
      return result(
        await platform.discussions.redact(scope, user, discussionId, segment(redaction[1])),
      );
    return null;
  };
}
