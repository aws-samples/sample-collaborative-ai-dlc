import { api, ApiError } from './api';
import type { AgentCli } from './projects';
import type { AttachmentUpload } from './attachment-upload';

// Discussions service — typed client for lambda/discussions.
//
// Concurrency contract: the backend serializes thread creation and message
// append through DynamoDB guards and answers `409 {reason, retryAfter}` while
// a competing writer is in flight. Those 409s are TRANSPARENT-retry signals
// (same request, same id), handled here so callers never see them.

export type DiscussionEntityType =
  | 'sprint'
  | 'inception'
  // `question` is valid in BOTH scopes: v1 sprint questions and v2 question
  // gates (the Neptune Question mirror of a HUMAN# gate).
  | 'question'
  | 'requirement'
  | 'userstory'
  | 'task'
  | 'review'
  | 'generalinfo'
  // v2 intent-scoped anchors.
  | 'intent'
  | 'artifact'
  // A derived typed item (Story/Requirement/Persona/Component/Decision/
  // StoryMapEntry/Contract) mirrored from an artifact's structured block. One
  // `item` type spans all seven vertex labels; the backend anchors it via
  // Intent --CONTAINS--> Artifact --HAS_ITEM--> item (current rows only).
  | 'item';

// A discussion lives under a scope root: a v1 sprint or a v2 intent. The scope
// decides the REST base path; the intent path is project-scoped.
//
// v1 sprint discussions are READ-ONLY: the backend keeps list/messages/search
// + the read-state PUT, but the write routes (thread create, post, resolve,
// redact) only exist for the intent scope.
export type DiscussionScope =
  | { kind: 'sprint'; sprintId: string }
  | { kind: 'intent'; projectId: string; intentId: string };

export const discussionBasePath = (scope: DiscussionScope): string =>
  scope.kind === 'intent'
    ? `/projects/${scope.projectId}/intents/${scope.intentId}`
    : `/sprints/${scope.sprintId}`;

// The scope root id (sprintId | intentId) — used as the realtime/channel key.
export const discussionScopeId = (scope: DiscussionScope): string =>
  scope.kind === 'intent' ? scope.intentId : scope.sprintId;

export interface OpenDiscussionArgs {
  entityType: DiscussionEntityType;
  entityId?: string;
  entityTitle?: string;
  /** Position in the gate's original question array, starting at zero. */
  questionIndex?: number;
}

export interface Discussion {
  id: string;
  title: string | null;
  entityType: DiscussionEntityType;
  entityId: string;
  questionIndex?: number;
  entityTitle: string;
  sprintId: string;
  status: 'open' | 'resolved';
  resolvedBy?: string;
  resolvedByName?: string;
  resolvedAt?: string;
  resolutionSummary?: string;
  outcomeMessageId?: string;
  createdAt: string;
  createdBy: string;
  createdByName: string;
  lastMessageAt: string;
  messageCount?: number;
  unreadCount?: number;
}

export interface DiscussionMessage {
  id: string;
  requestId?: string;
  content: string;
  authorId: string;
  authorName: string;
  authorType: 'user' | 'agent';
  command?: string;
  requestedBy?: string;
  requestedByName?: string;
  assistStatus?: 'running' | 'completed' | 'failed';
  mentions: string[];
  attachments?: DiscussionAttachment[];
  redacted?: boolean;
  redactedBy?: string;
  redactedByName?: string;
  redactedAt?: string;
  createdAt: string;
  updatedAt: string;
  discussionId: string;
  sprintId: string;
}

export interface DiscussionFile {
  kind: 'file';
  attachmentId: string;
  versionId: string;
  filename: string;
  mimeType: string;
  size: number;
  uploadedAt?: string;
  uploadedBy?: string;
  previewSupported?: boolean;
}

export interface DiscussionArtifact {
  kind: 'artifact';
  artifactId: string;
  /** Canonical lane identity; absent only on older persisted references. */
  logicalKey?: string;
  versionId: string;
  title: string;
  filename: string;
  mimeType: string;
  size: number;
  generation: number;
  contentHash: string;
}

export type DiscussionAttachment = DiscussionFile | DiscussionArtifact;
export type DiscussionArtifactRead = Partial<DiscussionArtifact> & {
  available: boolean;
  hasNewerVersion: boolean;
  sourceAvailable?: boolean;
  content?: string;
};
const attachmentBasePath = (scope: DiscussionScope, discussionId: string) =>
  `${discussionBasePath(scope)}/discussions/${encodeURIComponent(discussionId)}`;

export interface MessagePage {
  messages: DiscussionMessage[];
  hasMore: boolean;
}

export interface SearchResult {
  discussion: Discussion;
  message?: DiscussionMessage;
}

export type AssistCommand = 'summarize' | 'explain' | 'brainstorm' | 'ask';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// Retry the SAME request while the backend reports a competing writer
// (creation_in_progress / message_in_progress).
const RETRYABLE_REASONS = ['creation_in_progress', 'message_in_progress'];
const MAX_TRANSPARENT_RETRIES = 4;

async function withTransparentRetry<T>(fn: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      const reason = err instanceof ApiError ? (err.body?.reason as string) : undefined;
      const retryAfter = err instanceof ApiError ? Number(err.body?.retryAfter) || 1 : 1;
      if (
        err instanceof ApiError &&
        err.status === 409 &&
        reason &&
        RETRYABLE_REASONS.includes(reason) &&
        attempt < MAX_TRANSPARENT_RETRIES
      ) {
        await sleep(retryAfter * 1000);
        continue;
      }
      throw err;
    }
  }
}

export const discussionsService = {
  list: (scope: DiscussionScope) =>
    api.get<Discussion[]>(`${discussionBasePath(scope)}/discussions`),

  getOrCreate: (scope: DiscussionScope, input: OpenDiscussionArgs) =>
    withTransparentRetry(() =>
      api.post<Discussion>(`${discussionBasePath(scope)}/discussions`, input),
    ),

  listMessages: (
    scope: DiscussionScope,
    discussionId: string,
    opts: { before?: string; after?: string; limit?: number; messageId?: string } = {},
  ) => {
    const params = new URLSearchParams();
    if (opts.before) params.set('before', opts.before);
    if (opts.after) params.set('after', opts.after);
    if (opts.limit) params.set('limit', String(opts.limit));
    if (opts.messageId) params.set('messageId', opts.messageId);
    const qs = params.toString();
    return api.get<MessagePage>(
      `${discussionBasePath(scope)}/discussions/${discussionId}/messages${qs ? `?${qs}` : ''}`,
    );
  },

  postMessage: (
    scope: DiscussionScope,
    discussionId: string,
    input: {
      id: string;
      content: string;
      mentions?: string[];
      attachments?: DiscussionAttachment[];
    },
  ) =>
    withTransparentRetry(() =>
      api.post<DiscussionMessage>(
        `${discussionBasePath(scope)}/discussions/${discussionId}/messages`,
        {
          ...input,
          ...(input.attachments
            ? {
                attachments: input.attachments.map((attachment) =>
                  attachment.kind === 'file'
                    ? {
                        kind: 'file',
                        attachmentId: attachment.attachmentId,
                        versionId: attachment.versionId,
                      }
                    : {
                        kind: 'artifact',
                        artifactId: attachment.artifactId,
                        versionId: attachment.versionId,
                        ...(attachment.logicalKey ? { logicalKey: attachment.logicalKey } : {}),
                      },
                ),
              }
            : {}),
        },
      ),
    ),

  reserveAttachment: (
    scope: DiscussionScope,
    discussionId: string,
    input: { attachmentId: string; filename: string; mimeType: string; size: number },
  ) =>
    api.post<AttachmentUpload & { attachment?: DiscussionFile }>(
      `${attachmentBasePath(scope, discussionId)}/attachments`,
      input,
    ),
  commitAttachment: (scope: DiscussionScope, discussionId: string, attachmentId: string) =>
    api.post<DiscussionFile>(
      `${attachmentBasePath(scope, discussionId)}/attachments/${encodeURIComponent(attachmentId)}/commit`,
      {},
    ),
  removeAttachment: (scope: DiscussionScope, discussionId: string, attachmentId: string) =>
    api.delete(
      `${attachmentBasePath(scope, discussionId)}/attachments/${encodeURIComponent(attachmentId)}`,
    ),
  downloadAttachment: async (
    scope: DiscussionScope,
    discussionId: string,
    messageId: string,
    attachmentId: string,
    preview = false,
  ): Promise<{ url: string; expiresIn: number }> => {
    const response = await api.get<{
      url: string;
      expiresIn: number;
      transport?: 'application';
      previewSupported?: boolean;
    }>(
      `${attachmentBasePath(scope, discussionId)}/attachments/${encodeURIComponent(attachmentId)}/download?${new URLSearchParams({ messageId, preview: String(preview) })}`,
    );
    if (response.transport === undefined) return response;
    if (response.transport !== 'application')
      throw new Error('Unsupported attachment download transport');
    if (preview && !response.previewSupported)
      throw new Error('This file is available for download only');
    const blob = await api.getBlob(response.url);
    if (preview && !['image/png', 'image/jpeg', 'image/webp'].includes(blob.type))
      throw new Error('This file type cannot be previewed safely');
    const safe = preview ? blob : new Blob([blob], { type: 'application/octet-stream' });
    return { url: URL.createObjectURL(safe), expiresIn: 0 };
  },
  listArtifacts: (scope: DiscussionScope, discussionId: string) =>
    api.get<Array<{ artifactId: string; logicalKey?: string; title: string }>>(
      `${attachmentBasePath(scope, discussionId)}/artifact-references`,
    ),
  artifactVersions: (
    scope: DiscussionScope,
    discussionId: string,
    artifactId: string,
    logicalKey?: string,
  ) =>
    api.get<DiscussionArtifact[]>(
      `${attachmentBasePath(scope, discussionId)}/artifact-references?${new URLSearchParams({ artifactId, ...(logicalKey ? { logicalKey } : {}) })}`,
    ),
  pinArtifact: (
    scope: DiscussionScope,
    discussionId: string,
    artifactId: string,
    versionId: string,
    logicalKey?: string,
  ) =>
    api.post<DiscussionArtifact>(`${attachmentBasePath(scope, discussionId)}/artifact-references`, {
      artifactId,
      versionId,
      ...(logicalKey ? { logicalKey } : {}),
    }),
  readArtifact: (
    scope: DiscussionScope,
    discussionId: string,
    reference: Pick<DiscussionArtifact, 'artifactId' | 'versionId' | 'logicalKey'>,
    { includeContent = true }: { includeContent?: boolean } = {},
  ) =>
    api.get<DiscussionArtifactRead>(
      `${attachmentBasePath(scope, discussionId)}/artifact-references?${new URLSearchParams({
        artifactId: reference.artifactId,
        versionId: reference.versionId,
        ...(reference.logicalKey ? { logicalKey: reference.logicalKey } : {}),
        ...(!includeContent ? { metadataOnly: 'true' } : {}),
      })}`,
    ),
  update: (
    scope: DiscussionScope,
    discussionId: string,
    input: { status: 'open' | 'resolved'; resolutionSummary?: string; outcomeMessageId?: string },
  ) => api.put<Discussion>(`${discussionBasePath(scope)}/discussions/${discussionId}`, input),

  redact: (scope: DiscussionScope, discussionId: string, messageId: string) =>
    api.post<DiscussionMessage>(
      `${discussionBasePath(scope)}/discussions/${discussionId}/messages/${messageId}/redact`,
      {},
    ),

  assist: (
    scope: DiscussionScope,
    discussionId: string,
    input: {
      requestId: string;
      command: AssistCommand;
      instructions?: string;
      selectedMessageIds?: string[];
      agentCli?: AgentCli;
    },
  ) => {
    if (scope.kind !== 'intent') {
      return Promise.reject(
        new Error('Discussion assist is only available for v2 intent discussions'),
      );
    }
    return api.post<{ requestId: string; message: DiscussionMessage }>(
      `${discussionBasePath(scope)}/discussions/${discussionId}/assist`,
      input,
    );
  },

  markRead: (
    scope: DiscussionScope,
    discussionId: string,
    input: { lastReadAt: string; lastReadMessageId: string },
  ) =>
    api.put<{ lastReadAt: string; lastReadMessageId: string }>(
      `${discussionBasePath(scope)}/discussions/${discussionId}/read`,
      input,
    ),

  search: (
    scope: DiscussionScope,
    opts: { q: string; author?: string; status?: string; entityType?: string; limit?: number },
  ) => {
    const params = new URLSearchParams({ q: opts.q });
    if (opts.author) params.set('author', opts.author);
    if (opts.status) params.set('status', opts.status);
    if (opts.entityType) params.set('entityType', opts.entityType);
    if (opts.limit) params.set('limit', String(opts.limit));
    return api.get<{ results: SearchResult[] }>(
      `${discussionBasePath(scope)}/discussions/search?${params.toString()}`,
    );
  },
};
