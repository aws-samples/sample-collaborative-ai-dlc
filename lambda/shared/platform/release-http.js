import { AIDLC_RELEASE_IMPORTER_REVISION } from '../aidlc-release-version.js';
import { AidlcReleaseError } from '../aidlc-release-contract.js';
import { ReleaseResolverError } from '../release-resolver-core.js';
import {
  ReleaseRegistryError,
  releasePinFromRecord,
  releaseToSelectionApi,
} from '../release-registry-contract.js';
import { BLOCK_TYPES, normalizeType, sha256 } from '../blocks.js';
import { releaseBlockToApi, releaseWorkflowToApi } from '../catalog-dto.js';
import { PlatformError, requireFields, requirePlatformAdminIdentity } from './contracts.js';
import { readHttpJson } from './http.js';

const decode = (value) => {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new PlatformError('INVALID_PATH', 'Malformed release path');
  }
};
const result = (body, status = 200) => ({ status, body });

export const releaseHttpError = (error) => {
  if (
    !(error instanceof ReleaseRegistryError) &&
    !(error instanceof ReleaseResolverError) &&
    !(error instanceof AidlcReleaseError)
  )
    return null;
  const status = ['release_not_found', 'release_workflow_not_found', 'workflow_not_found'].includes(
    error.code,
  )
    ? 404
    : [
          'release_conflict',
          'release_revision_conflict',
          'release_channel_pinned',
          'release_closure_mismatch',
          'user_block_missing',
          'unpinned_user_block',
        ].includes(error.code)
      ? 409
      : 400;
  return {
    status,
    body: {
      error: error.message,
      code: error.code,
      ...(error.details ? { details: error.details } : {}),
    },
  };
};

export function createReleaseHttp({ platform }) {
  const readObject = async (closure, ref) => {
    if (!ref) return '';
    if (closure.objectDigests.get(ref.s3Key) !== ref.sha256)
      throw new ReleaseResolverError(
        'release_closure_mismatch',
        'Block content is not part of this release',
      );
    const content = await platform.library.repository.readText(ref.s3Key, {
      maxBytes: 5 * 1024 * 1024,
    });
    if (sha256(content) !== ref.sha256 || Buffer.byteLength(content) !== ref.bytes)
      throw new ReleaseResolverError(
        'release_closure_mismatch',
        'Release block content failed integrity verification',
      );
    return content;
  };
  return async (request, user, route) => {
    const releases = /^\/aidlc-releases(?:\/([^/]+)(?:\/(blocks)(?:\/([^/]+)\/([^/]+))?)?)?$/.exec(
      route,
    );
    const channels = /^\/aidlc-release-channels(?:\/([^/]+))?$/.exec(route);
    const profiles = route === '/aidlc-release-profiles';
    if (!releases && !channels && !profiles) return null;
    const isAdmin = user.groups?.includes('platform-admin') === true;
    if (request.method !== 'GET' || profiles) requirePlatformAdminIdentity(user);
    if (await platform.membership.getUserDeletion(user.userId))
      throw new PlatformError('USER_DELETING', 'Application access has been removed', 403);
    if (!platform.releases || !platform.library)
      throw new PlatformError('CATALOG_UNAVAILABLE', 'Release storage is not configured', 503);
    const params = new URL(request.url).searchParams;
    requireFields(Object.fromEntries(params), releases?.[2] && !releases[3] ? ['type'] : []);
    const registry = platform.releases;
    if (request.method === 'GET') {
      if (profiles) return result({ profiles: await registry.listRegistrableProfiles() });
      if (channels && !channels[1])
        return result({
          ...(await registry.getChannels({ selectionOnly: !isAdmin })),
          // Execution creation has not opted into release-based auto-pinning.
          pinningEnabled: false,
          executionEnabled: false,
          publicationMode: 'operator-bundle',
        });
      if (releases && !releases[1])
        return result({
          releases: await registry.listReleases({ visibleOnly: !isAdmin }),
          ...(isAdmin ? { currentImporterRevision: AIDLC_RELEASE_IMPORTER_REVISION } : {}),
          executionEnabled: false,
        });
      if (releases?.[2]) {
        const record = await registry.readableRelease({
          releaseId: decode(releases[1]),
          isAdmin,
        });
        const closure = await platform.library.resolver.inspectReleaseClosure({
          methodologyRelease: releasePinFromRecord(record),
        });
        if (releases[3]) {
          const type = normalizeType(decode(releases[3]));
          if (!type)
            throw new PlatformError('release_block_type_invalid', 'Unknown release block type');
          const blockId = decode(releases[4]);
          const block = (closure.blocksByType[type] ?? []).find(
            (entry) => (entry.id ?? entry.blockId) === blockId,
          );
          if (!block)
            throw new PlatformError(
              'release_block_not_found',
              'Block not found in this release',
              404,
            );
          const [body, script] = await Promise.all([
            readObject(closure, block.bodyRef),
            readObject(closure, block.scriptRef),
          ]);
          return result({ block: releaseBlockToApi(block, type, record.releaseId), body, script });
        }
        const rawTypes = params.get('type');
        const types = rawTypes
          ? [
              ...new Set(
                rawTypes
                  .split(',')
                  .map((type) => type.trim())
                  .filter(Boolean),
              ),
            ].map(normalizeType)
          : BLOCK_TYPES;
        if (types.some((type) => !type))
          throw new PlatformError('release_block_type_invalid', 'Unknown release block type');
        return result({
          release: releaseToSelectionApi(record),
          workflow: releaseWorkflowToApi(closure.catalog.workflow, record.releaseId),
          blocks: Object.fromEntries(
            types.map((type) => [
              type.toLowerCase(),
              (closure.blocksByType[type] ?? []).map((block) =>
                releaseBlockToApi(block, type, record.releaseId),
              ),
            ]),
          ),
        });
      }
    } else if (releases && !releases[1] && request.method === 'POST') {
      const input = await readHttpJson(request);
      requireFields(input, ['profileId', 'custom']);
      const custom = input.custom ?? null;
      const hasProfile = typeof input.profileId === 'string' && input.profileId.length > 0;
      if ((custom !== null) === hasProfile)
        throw new PlatformError('release_state_invalid', 'Provide either profileId or custom');
      if (custom !== null) requireFields(custom, ['repository', 'sha', 'baseProfile']);
      const registered = await registry.registerRelease({
        actor: user,
        profileId: input.profileId,
        custom,
      });
      return result(registered, registered.status === 'registered' ? 201 : 200);
    } else if (releases?.[1] && !releases[2] && request.method === 'PATCH') {
      const input = await readHttpJson(request);
      const releaseId = decode(releases[1]);
      if (Object.hasOwn(input, 'importerRevision')) {
        requireFields(input, ['expectedRevision', 'importerRevision']);
        return result(await registry.upgradeReleaseClosure({ actor: user, releaseId, ...input }));
      }
      requireFields(input, ['expectedRevision', 'supportState', 'visible', 'notes']);
      const { expectedRevision, ...patch } = input;
      if (!Object.keys(patch).length)
        throw new PlatformError('release_state_invalid', 'A support decision is required');
      return result({
        release: await registry.updateRelease({ actor: user, releaseId, expectedRevision, patch }),
      });
    } else if (channels?.[1] && ['PUT', 'DELETE'].includes(request.method)) {
      const input = await readHttpJson(request);
      const channel = decode(channels[1]);
      requireFields(
        input,
        request.method === 'PUT' ? ['expectedRevision', 'releaseId'] : ['expectedRevision'],
      );
      if (!Object.hasOwn(input, 'expectedRevision'))
        throw new PlatformError('release_revision_invalid', 'expectedRevision is required');
      if (request.method === 'DELETE')
        return result(await registry.clearChannel({ actor: user, channel, ...input }));
      return result({ channel: await registry.setChannel({ actor: user, channel, ...input }) });
    }
    return result({ error: 'Method not allowed' }, 405);
  };
}
