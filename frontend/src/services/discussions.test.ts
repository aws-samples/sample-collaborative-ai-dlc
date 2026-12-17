import { describe, it, expect, vi, beforeEach } from 'vitest';

const get = vi.fn();
const post = vi.fn();
const put = vi.fn();
const getBlob = vi.fn();
vi.mock('./api', () => ({
  api: {
    get: (...a: unknown[]) => get(...a),
    post: (...a: unknown[]) => post(...a),
    put: (...a: unknown[]) => put(...a),
    getBlob: (...a: unknown[]) => getBlob(...a),
  },
  ApiError: class ApiError extends Error {},
}));

import {
  discussionBasePath,
  discussionScopeId,
  discussionsService,
  type DiscussionScope,
} from './discussions';

const SPRINT: DiscussionScope = { kind: 'sprint', sprintId: 's1' };
const INTENT: DiscussionScope = { kind: 'intent', projectId: 'p1', intentId: 'i1' };

describe('discussion scope helpers (the path contract)', () => {
  it('discussionBasePath differs per scope kind', () => {
    expect(discussionBasePath(SPRINT)).toBe('/sprints/s1');
    expect(discussionBasePath(INTENT)).toBe('/projects/p1/intents/i1');
  });
  it('discussionScopeId returns the root id', () => {
    expect(discussionScopeId(SPRINT)).toBe('s1');
    expect(discussionScopeId(INTENT)).toBe('i1');
  });
});

describe('discussionsService routes both scopes through the base path', () => {
  beforeEach(() => {
    get.mockReset().mockResolvedValue([]);
    post.mockReset().mockResolvedValue({});
    put.mockReset().mockResolvedValue({});
    getBlob.mockReset();
  });

  it('list/getOrCreate/messages on a sprint scope', async () => {
    await discussionsService.list(SPRINT);
    expect(get).toHaveBeenCalledWith('/sprints/s1/discussions');
    await discussionsService.getOrCreate(SPRINT, { entityType: 'sprint' });
    expect(post).toHaveBeenCalledWith('/sprints/s1/discussions', { entityType: 'sprint' });
    await discussionsService.listMessages(SPRINT, 'd1', {});
    expect(get).toHaveBeenCalledWith('/sprints/s1/discussions/d1/messages');
  });

  it('list/getOrCreate/messages/redact/assist on an intent scope', async () => {
    await discussionsService.list(INTENT);
    expect(get).toHaveBeenCalledWith('/projects/p1/intents/i1/discussions');
    await discussionsService.getOrCreate(INTENT, { entityType: 'artifact', entityId: 'a1' });
    expect(post).toHaveBeenCalledWith('/projects/p1/intents/i1/discussions', {
      entityType: 'artifact',
      entityId: 'a1',
    });
    await discussionsService.postMessage(INTENT, 'd1', { id: 'dm-1', content: 'hi' });
    expect(post).toHaveBeenCalledWith('/projects/p1/intents/i1/discussions/d1/messages', {
      id: 'dm-1',
      content: 'hi',
    });
    await discussionsService.redact(INTENT, 'd1', 'dm-1');
    expect(post).toHaveBeenCalledWith(
      '/projects/p1/intents/i1/discussions/d1/messages/dm-1/redact',
      {},
    );
    await discussionsService.assist(INTENT, 'd1', {
      requestId: 'assist-12345678',
      command: 'ask',
      instructions: 'focus',
      agentCli: 'kiro',
    });
    expect(post).toHaveBeenCalledWith('/projects/p1/intents/i1/discussions/d1/assist', {
      requestId: 'assist-12345678',
      command: 'ask',
      instructions: 'focus',
      agentCli: 'kiro',
    });
  });

  it('markRead stays available for the read-only sprint scope', async () => {
    await discussionsService.markRead(SPRINT, 'd1', {
      lastReadAt: '2026-01-01T00:00:00Z',
      lastReadMessageId: 'dm-9',
    });
    expect(put).toHaveBeenCalledWith('/sprints/s1/discussions/d1/read', {
      lastReadAt: '2026-01-01T00:00:00Z',
      lastReadMessageId: 'dm-9',
    });
  });

  it('preserves the selected artifact lane in version, pin, and read requests', async () => {
    const logicalKey = '["i1","0","api","si-api","design"]';
    const base = '/projects/p1/intents/i1/discussions/d1/artifact-references';
    await discussionsService.artifactVersions(INTENT, 'd1', 'design', logicalKey);
    expect(get).toHaveBeenLastCalledWith(
      `${base}?${new URLSearchParams({ artifactId: 'design', logicalKey })}`,
    );
    await discussionsService.pinArtifact(INTENT, 'd1', 'design', 'current', logicalKey);
    expect(post).toHaveBeenLastCalledWith(base, {
      artifactId: 'design',
      versionId: 'current',
      logicalKey,
    });
    await discussionsService.readArtifact(INTENT, 'd1', {
      artifactId: 'design',
      versionId: 'design:v1',
      logicalKey,
    });
    expect(get).toHaveBeenLastCalledWith(
      `${base}?${new URLSearchParams({ artifactId: 'design', versionId: 'design:v1', logicalKey })}`,
    );
    await discussionsService.readArtifact(INTENT, 'd1', {
      artifactId: 'requirements',
      versionId: 'requirements:v1',
    });
    expect(get).toHaveBeenLastCalledWith(
      `${base}?${new URLSearchParams({ artifactId: 'requirements', versionId: 'requirements:v1' })}`,
    );
  });

  it('assist is v2-only', async () => {
    await expect(
      discussionsService.assist(SPRINT, 'd1', {
        requestId: 'assist-12345678',
        command: 'summarize',
      }),
    ).rejects.toThrow(/v2 intent/);
  });

  it('fetches application files with API authorization and never creates active-content download URLs', async () => {
    const original = URL.createObjectURL;
    const created = vi.fn().mockReturnValue('blob:download');
    URL.createObjectURL = created;
    try {
      get.mockResolvedValue({
        transport: 'application',
        url: '/file-content',
        expiresIn: 0,
        previewSupported: false,
      });
      getBlob.mockResolvedValue(new Blob(['<svg></svg>'], { type: 'image/svg+xml' }));
      expect(await discussionsService.downloadAttachment(INTENT, 'd1', 'm1', 'a1')).toEqual({
        url: 'blob:download',
        expiresIn: 0,
      });
      expect(getBlob).toHaveBeenCalledWith('/file-content');
      expect(created.mock.calls[0][0].type).toBe('application/octet-stream');
      await expect(
        discussionsService.downloadAttachment(INTENT, 'd1', 'm1', 'a1', true),
      ).rejects.toThrow(/download only/);
      expect(getBlob).toHaveBeenCalledTimes(1);
    } finally {
      URL.createObjectURL = original;
    }
  });

  it('sends canonical attachment coordinates rather than caller-supplied display metadata', async () => {
    await discussionsService.postMessage(INTENT, 'd1', {
      id: 'dm-example',
      content: '',
      attachments: [
        {
          kind: 'file',
          attachmentId: 'a1',
          versionId: 'v1',
          filename: 'display.txt',
          mimeType: 'text/plain',
          size: 4,
        },
      ],
    });
    expect(post).toHaveBeenCalledWith('/projects/p1/intents/i1/discussions/d1/messages', {
      id: 'dm-example',
      content: '',
      attachments: [{ kind: 'file', attachmentId: 'a1', versionId: 'v1' }],
    });
  });
});
