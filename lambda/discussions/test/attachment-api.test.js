import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handler } from '../index.js';
import { ddb, s3, query } from '../clients.js';
import { authorizeScope } from '../services.js';
import { createPresignedPost } from '@aws-sdk/s3-presigned-post';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import {
  attachmentStore,
  cleanupAbandonedDiscussionAttachments,
  resolveMessageAttachments,
} from '../attachments.js';

vi.mock('../clients.js', () => ({
  ddb: { send: vi.fn() },
  s3: { send: vi.fn() },
  ssm: { send: vi.fn() },
  query: vi.fn(),
  close: vi.fn(),
  cardinality: { single: 'single' },
  order: {},
  P: {},
  TextP: {},
  __: {},
  locksTable: () => 'locks',
  readStateTable: () => 'read-state',
  // No notification store: a redaction puts no marker and changes no record.
  notificationStoreTable: () => undefined,
}));
vi.mock('../services.js', () => ({
  authorizeScope: vi.fn(),
  broadcastToScope: vi.fn(),
  broadcastToUser: vi.fn(),
  getSecret: vi.fn(),
  invokeDiscussionAssist: vi.fn(),
}));
vi.mock('@aws-sdk/s3-presigned-post', () => ({ createPresignedPost: vi.fn() }));
vi.mock('@aws-sdk/s3-request-presigner', () => ({ getSignedUrl: vi.fn() }));

const attachmentId = '11111111-1111-4111-8111-111111111111';
const file = {
  attachmentId,
  filename: 'notes.pdf',
  mimeType: 'application/pdf',
  size: 10,
  extension: '.pdf',
  uploadedBy: 'u1',
  status: 'uploading',
  abandonedAt: Date.now() + 100000,
};
const event = (suffix = '', overrides = {}) => ({
  httpMethod: 'POST',
  resource: `/api/projects/{projectId}/intents/{intentId}/discussions/{discussionId}/attachments${suffix}`,
  pathParameters: {
    projectId: 'p1',
    intentId: 'i1',
    discussionId: 'd1',
    ...(suffix ? { attachmentId } : {}),
  },
  requestContext: { authorizer: { claims: { sub: 'u1' } } },
  body: JSON.stringify(file),
  ...overrides,
});

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv('V2_PROCESS_TABLE', 'process');
  vi.stubEnv('ARTIFACTS_BUCKET', 'files');
  vi.mocked(authorizeScope).mockResolvedValue({ projectId: 'p1', role: 'member' });
  vi.mocked(query).mockResolvedValue(new Map([['id', ['d1']]]));
  vi.mocked(ddb.send).mockImplementation(async (command) => {
    if (command.input.Key?.sk === 'META') return { Item: { projectId: 'p1', intentId: 'i1' } };
    return {};
  });
  vi.mocked(createPresignedPost).mockResolvedValue({
    url: 'https://example.test/upload',
    fields: {},
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const readyFile = () => ({
  ...file,
  status: 'ready',
  references: 0,
  s3Key: `discussion-attachments/committed/i1/d1/${attachmentId}.pdf`,
  s3VersionId: 'committed-v1',
});
const fileRef = { kind: 'file', attachmentId, versionId: 'committed-v1' };
const scope = { kind: 'intent', projectId: 'p1', rootId: 'i1' };

describe('draft upload API', () => {
  const draftId = '22222222-2222-4222-8222-222222222222';
  const id = `${draftId}.${attachmentId}`;
  const storageScope = { projectId: 'p1', intentId: 'i1', discussionId: 'd1' };
  const request = (suffix = '', httpMethod = 'POST') =>
    event(suffix, {
      httpMethod,
      body: JSON.stringify({ ...file, attachmentId: id }),
      pathParameters: { ...event().pathParameters, ...(suffix ? { attachmentId: id } : {}) },
    });
  const storeRows = () => {
    const key = (row) => `${row.pk}|${row.sk}`;
    const rows = new Map([['EXEC#i1|META', { projectId: 'p1', intentId: 'i1' }]]);
    vi.mocked(ddb.send).mockImplementation(async (command) => {
      const input = command.input;
      if (command.constructor.name === 'GetCommand') {
        return { Item: structuredClone(rows.get(key(input.Key))) };
      }
      expect(command.constructor.name).toBe('TransactWriteCommand');
      for (const { Put } of input.TransactItems) {
        if (!Put) continue;
        const previous = rows.get(key(Put.Item));
        if (Put.ConditionExpression === 'attribute_not_exists(pk)') {
          expect(previous).toBeUndefined();
        } else {
          expect(previous.revision).toBe(Put.ExpressionAttributeValues[':revision']);
        }
      }
      for (const { Put } of input.TransactItems) {
        if (Put) rows.set(key(Put.Item), structuredClone(Put.Item));
      }
      return {};
    });
    vi.mocked(s3.send).mockImplementation(async (command) => {
      if (command.constructor.name === 'HeadObjectCommand') {
        return { ContentLength: 10, ContentType: 'application/pdf', VersionId: 'source' };
      }
      if (command.constructor.name === 'CopyObjectCommand') return { VersionId: 'committed' };
      return {};
    });
    return rows;
  };

  it('reserves and commits in a draft, then finds the same file after sending', async () => {
    const rows = storeRows();
    expect((await handler(request())).statusCode).toBe(200);
    expect(rows.get(`EXEC#i1|DISCUSSION_DRAFT#d1#${draftId}`).files).toHaveLength(1);
    expect(rows.get('EXEC#i1|DISCUSSION_ATTACHMENTS#d1').files).toEqual([]);
    const committed = await handler(request('/{attachmentId}/commit'));
    expect(committed.statusCode).toBe(200);
    const reference = JSON.parse(committed.body);
    expect(reference).toMatchObject({ attachmentId: id, versionId: 'committed' });
    expect(await resolveMessageAttachments(scope, 'd1', [reference])).toEqual([reference]);
    await attachmentStore.claim(storageScope, {
      messageId: 'message',
      authorId: 'u1',
      payloadHash: 'hash',
      attachments: [reference],
    });
    expect((await handler(request('/{attachmentId}/commit'))).statusCode).toBe(200);
    expect(await resolveMessageAttachments(scope, 'd1', [reference])).toEqual([reference]);
    expect((await handler(request('/{attachmentId}', 'DELETE'))).statusCode).toBe(409);
    expect(rows.get(`EXEC#i1|DISCUSSION_DRAFT#d1#${draftId}`).files).toEqual([]);
  });

  it('cleans an abandoned draft through the sweep without deleting a sent file', async () => {
    const rows = storeRows();
    await handler(request());
    await handler(request('/{attachmentId}/commit'));
    const draft = rows.get(`EXEC#i1|DISCUSSION_DRAFT#d1#${draftId}`);
    draft.files[0].abandonedAt = Date.now() - 1;
    const sent = { ...readyFile(), references: 1, published: true };
    rows.get('EXEC#i1|DISCUSSION_ATTACHMENTS#d1').files.push(sent);
    vi.spyOn(attachmentStore, 'due').mockResolvedValue({ records: [structuredClone(draft)] });
    await cleanupAbandonedDiscussionAttachments();
    expect(rows.get(`EXEC#i1|DISCUSSION_DRAFT#d1#${draftId}`).files).toEqual([]);
    expect(rows.get('EXEC#i1|DISCUSSION_ATTACHMENTS#d1').files).toEqual([sent]);
    const prefixes = vi
      .mocked(s3.send)
      .mock.calls.flatMap(([command]) => (command.input.Prefix ? [command.input.Prefix] : []));
    expect(prefixes).toEqual([
      `discussion-attachments/staging/i1/d1/${id}.pdf`,
      `discussion-attachments/committed/i1/d1/${id}.pdf`,
    ]);
  });

  it('removes an unsent file from its draft through the existing delete endpoint', async () => {
    const rows = storeRows();
    await handler(request());
    await handler(request('/{attachmentId}/commit'));
    expect((await handler(request('/{attachmentId}', 'DELETE'))).statusCode).toBe(200);
    expect(rows.get(`EXEC#i1|DISCUSSION_DRAFT#d1#${draftId}`).files).toEqual([]);
  });
});

describe('redaction attachment cleanup', () => {
  const storageScope = { projectId: 'p1', intentId: 'i1', discussionId: 'd1' };
  const messageId = 'dm-redact-file';
  const messageVertex = (redacted = false) =>
    new Map([
      ['id', [messageId]],
      ['attachments', [JSON.stringify(redacted ? [] : [fileRef])]],
      ['redacted', [String(redacted)]],
    ]);
  const redactEvent = () =>
    event('', {
      resource:
        '/api/projects/{projectId}/intents/{intentId}/discussions/{discussionId}/messages/{messageId}/redact',
      pathParameters: { projectId: 'p1', intentId: 'i1', discussionId: 'd1', messageId },
    });

  it('does not release files when the graph redaction fails', async () => {
    vi.mocked(authorizeScope).mockResolvedValue({ projectId: 'p1', role: 'owner' });
    vi.spyOn(attachmentStore, 'beginRedaction').mockResolvedValue();
    vi.spyOn(attachmentStore, 'release').mockResolvedValue();
    vi.mocked(query)
      .mockResolvedValueOnce(new Map([['id', ['d1']]]))
      .mockResolvedValueOnce(messageVertex())
      .mockRejectedValueOnce(new Error('Graph write unavailable'));
    expect((await handler(redactEvent())).statusCode).toBe(500);
    expect(attachmentStore.beginRedaction).toHaveBeenCalledWith(storageScope, messageId);
    expect(attachmentStore.release).not.toHaveBeenCalled();
    expect(s3.send).not.toHaveBeenCalled();
  });

  it('keeps a completed redaction successful when releasing its claim must be retried', async () => {
    vi.mocked(authorizeScope).mockResolvedValue({ projectId: 'p1', role: 'owner' });
    vi.spyOn(attachmentStore, 'beginRedaction').mockResolvedValue();
    vi.spyOn(attachmentStore, 'release').mockRejectedValue(new Error('DynamoDB unavailable'));
    vi.spyOn(attachmentStore, 'read').mockResolvedValue({
      files: [{ ...readyFile(), references: 1, published: true }],
    });
    vi.mocked(query)
      .mockResolvedValueOnce(new Map([['id', ['d1']]]))
      .mockResolvedValueOnce(messageVertex())
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce(messageVertex(true));
    const response = await handler(redactEvent());
    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.body).redacted).toBe(true);
    expect(attachmentStore.beginRedaction.mock.invocationCallOrder[0]).toBeLessThan(
      attachmentStore.release.mock.invocationCallOrder[0],
    );
    expect(s3.send).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'reconciles a queued redaction against persisted redacted=%s state',
    async (redacted) => {
      vi.spyOn(attachmentStore, 'due').mockResolvedValue({
        records: [
          {
            ...storageScope,
            sk: `DISCUSSION_FILES#d1#${messageId}`,
            state: 'redacting',
            revision: 7,
          },
        ],
      });
      vi.spyOn(attachmentStore, 'read').mockResolvedValue({ files: [] });
      vi.spyOn(attachmentStore, 'release').mockResolvedValue();
      vi.spyOn(attachmentStore, 'complete').mockResolvedValue();
      vi.mocked(query).mockResolvedValue(messageVertex(redacted));
      await cleanupAbandonedDiscussionAttachments();
      expect(redacted ? attachmentStore.release : attachmentStore.complete).toHaveBeenCalledWith(
        storageScope,
        messageId,
        7,
      );
      expect(redacted ? attachmentStore.complete : attachmentStore.release).not.toHaveBeenCalled();
    },
  );
  it('cleans a normal row after ten closed intents instead of repeating the first page', async () => {
    const closed = Array.from({ length: 10 }, (_, i) => ({
      pk: `EXEC#closed-${i}`,
      sk: 'DISCUSSION_ATTACHMENTS#d1',
      intentId: `closed-${i}`,
      projectId: 'p1',
      discussionId: 'd1',
      revision: 1,
    }));
    const normal = {
      ...storageScope,
      pk: 'EXEC#i1',
      sk: `DISCUSSION_FILES#d1#${messageId}`,
      revision: 2,
    };
    const cursor = { pk: closed[9].pk, sk: closed[9].sk };
    vi.spyOn(attachmentStore, 'due')
      .mockResolvedValueOnce({ records: closed, cursor })
      .mockResolvedValueOnce({ records: [normal] });
    vi.mocked(ddb.send).mockImplementation(async (command) => ({
      Item: {
        projectId: 'p1',
        ...(command.input.Key.pk !== 'EXEC#i1' ? { discussionAttachmentsClosed: true } : {}),
      },
    }));
    vi.mocked(s3.send).mockResolvedValue({});
    vi.spyOn(attachmentStore, 'scheduleCleanup').mockResolvedValue();
    vi.spyOn(attachmentStore, 'complete').mockResolvedValue();
    vi.spyOn(attachmentStore, 'read').mockResolvedValue({ files: [] });
    vi.mocked(query).mockResolvedValue(messageVertex());
    await cleanupAbandonedDiscussionAttachments();
    expect(attachmentStore.due).toHaveBeenLastCalledWith({ cursor, before: expect.any(Number) });
    expect(attachmentStore.scheduleCleanup).toHaveBeenCalledTimes(10);
    expect(s3.send).toHaveBeenCalledTimes(20);
    expect(s3.send.mock.calls[0][0].input.Prefix).toBe(
      'discussion-attachments/staging/closed-0/d1/',
    );
    expect(attachmentStore.complete).toHaveBeenCalledWith(storageScope, messageId, 2);
  });
  it('continues after a row fails and reports the sweep failure to Lambda', async () => {
    const failed = { ...storageScope, pk: 'EXEC#i1', sk: `DISCUSSION_FILES#d1#bad`, revision: 1 };
    const next = { ...failed, sk: `DISCUSSION_FILES#d1#${messageId}` };
    vi.spyOn(attachmentStore, 'due').mockResolvedValue({ records: [failed, next] });
    vi.spyOn(attachmentStore, 'scheduleCleanup').mockResolvedValue();
    vi.spyOn(attachmentStore, 'complete').mockResolvedValue();
    vi.spyOn(attachmentStore, 'read').mockResolvedValue({ files: [] });
    vi.mocked(query)
      .mockRejectedValueOnce(new Error('Neptune unavailable'))
      .mockResolvedValue(messageVertex());
    await expect(handler({ source: 'discussion-attachment-cleanup' })).rejects.toThrow(
      'failed for 1 records',
    );
    expect(attachmentStore.scheduleCleanup).toHaveBeenCalledWith(failed, expect.any(Number));
    expect(attachmentStore.complete).toHaveBeenCalledWith(storageScope, messageId, 1);
  });
  it('throws a cleanup query failure instead of returning an HTTP 500 response', async () => {
    vi.spyOn(attachmentStore, 'due').mockRejectedValue(new Error('DynamoDB unavailable'));
    await expect(handler({ source: 'discussion-attachment-cleanup' })).rejects.toThrow(
      'DynamoDB unavailable',
    );
  });
  it('leaves remaining rows due when the invocation has no cleanup time left', async () => {
    vi.spyOn(attachmentStore, 'due').mockResolvedValue({
      records: [{ ...storageScope }],
      cursor: { pk: 'next' },
    });
    await cleanupAbandonedDiscussionAttachments({ timeBudgetMs: 0 });
    expect(attachmentStore.due).toHaveBeenCalledTimes(1);
    expect(query).not.toHaveBeenCalled();
    expect(s3.send).not.toHaveBeenCalled();
  });
});

describe('message attachment references', () => {
  it.each([undefined, []])('allows messages without attachments (%j)', async (input) => {
    expect(await resolveMessageAttachments(scope, 'd1', input)).toEqual([]);
    expect(ddb.send).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
  });

  it.each([null, {}, 'file', Array.from({ length: 21 }, () => ({ ...fileRef }))])(
    'rejects invalid attachment lists (%j)',
    async (input) => {
      await expect(resolveMessageAttachments(scope, 'd1', input)).rejects.toMatchObject({
        status: 400,
        message: 'Provide at most 20 attachment references',
      });
      expect(ddb.send).not.toHaveBeenCalled();
    },
  );

  it.each([
    null,
    {},
    { ...fileRef, kind: 'url' },
    { ...fileRef, versionId: undefined },
    { ...fileRef, versionId: 1 },
    { ...fileRef, versionId: '' },
    { ...fileRef, versionId: 'current' },
    { ...fileRef, versionId: 'v'.repeat(1025) },
    { ...fileRef, attachmentId: undefined },
    { ...fileRef, attachmentId: '' },
    { ...fileRef, attachmentId: 123 },
    { ...fileRef, attachmentId: { toString: null } },
    { ...fileRef, attachmentId: 'a'.repeat(513) },
  ])('rejects malformed or unpinned references %#', async (reference) => {
    await expect(resolveMessageAttachments(scope, 'd1', [reference])).rejects.toMatchObject({
      status: 400,
    });
    expect(query).not.toHaveBeenCalled();
  });

  it.each([
    undefined,
    { files: [] },
    { files: [file] },
    { files: [{ ...readyFile(), status: 'removed' }] },
    { files: [{ ...readyFile(), s3VersionId: 'other-version' }] },
  ])('rejects missing, unfinished, removed or mismatched file versions %#', async (record) => {
    vi.mocked(ddb.send).mockResolvedValue({ Item: record });
    await expect(resolveMessageAttachments(scope, 'd1', [fileRef])).rejects.toMatchObject({
      status: 409,
    });
    expect(ddb.send.mock.calls[0][0].input.Key).toEqual({
      pk: 'EXEC#i1',
      sk: 'DISCUSSION_ATTACHMENTS#d1',
    });
  });

  it('uses stored metadata and preserves the order of mixed file and artifact references', async () => {
    vi.mocked(ddb.send).mockResolvedValue({ Item: { files: [readyFile()] } });
    const artifact = { kind: 'artifact', artifactId: 'art-1', versionId: 'version-1' };
    const pinned = { ...artifact, filename: 'requirements.md' };
    vi.mocked(query).mockResolvedValue(pinned);
    const result = await resolveMessageAttachments(scope, 'd1', [
      artifact,
      { ...fileRef, filename: 'forged.exe', s3Key: 'foreign-key', mimeType: 'text/html' },
    ]);
    expect(result).toEqual([
      pinned,
      {
        ...fileRef,
        filename: 'notes.pdf',
        mimeType: 'application/pdf',
        size: 10,
        uploadedBy: 'u1',
        uploadedAt: undefined,
      },
    ]);
    expect(ddb.send).toHaveBeenCalledTimes(1);
  });

  it('rejects duplicate references but allows different versions of an artifact', async () => {
    vi.mocked(ddb.send).mockResolvedValue({ Item: { files: [readyFile()] } });
    await expect(resolveMessageAttachments(scope, 'd1', [fileRef, fileRef])).rejects.toMatchObject({
      status: 400,
      message: 'Duplicate attachment reference',
    });
    vi.mocked(ddb.send).mockClear();
    const first = { kind: 'artifact', artifactId: 'art-1', versionId: 'version-1' };
    const second = { ...first, versionId: 'version-2' };
    vi.mocked(query).mockResolvedValueOnce(first).mockResolvedValueOnce(second);
    expect(await resolveMessageAttachments(scope, 'd1', [first, second])).toEqual([first, second]);
    expect(ddb.send).not.toHaveBeenCalled();
  });

  it('preserves logical keys for parallel artifact lanes and the hash shape of legacy references', async () => {
    const legacy = { kind: 'artifact', artifactId: 'design', versionId: 'version-1' };
    const first = { ...legacy, logicalKey: 'unit/api/design' };
    const second = { ...legacy, logicalKey: 'unit/ui/design' };
    vi.mocked(query)
      .mockResolvedValueOnce({ ...first })
      .mockResolvedValueOnce({ ...second });
    expect(await resolveMessageAttachments(scope, 'd1', [first, second])).toEqual([first, second]);
    vi.mocked(query).mockResolvedValueOnce({ ...first });
    expect(await resolveMessageAttachments(scope, 'd1', [legacy])).toEqual([legacy]);
  });

  it.each([null, '', 12, 'k'.repeat(4097)])(
    'rejects malformed artifact logical keys %#',
    async (logicalKey) => {
      await expect(
        resolveMessageAttachments(scope, 'd1', [
          { kind: 'artifact', artifactId: 'design', versionId: 'v1', logicalKey },
        ]),
      ).rejects.toMatchObject({ status: 400, message: 'Invalid artifact logical key' });
    },
  );
});

describe('discussion attachment API', () => {
  it('reads a single persisted message for a realtime refresh within its discussion scope', async () => {
    vi.mocked(query)
      .mockResolvedValueOnce(new Map([['id', ['d1']]]))
      .mockResolvedValueOnce(
        new Map([
          ['id', ['dm-12345678']],
          ['content', ['Files shared']],
          ['attachments', ['[]']],
        ]),
      );
    const response = await handler(
      event('', {
        httpMethod: 'GET',
        resource:
          '/api/projects/{projectId}/intents/{intentId}/discussions/{discussionId}/messages',
        queryStringParameters: { messageId: 'dm-12345678' },
      }),
    );
    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.body)).toMatchObject({
      messages: [{ id: 'dm-12345678', content: 'Files shared' }],
      hasMore: false,
    });
  });
  it('reserves files outside the execution inputs and constructs its own scoped storage key', async () => {
    const response = await handler(
      event('', { body: JSON.stringify({ ...file, s3Key: 'another-space/forged.pdf' }) }),
    );
    expect(response.statusCode).toBe(200);
    expect(createPresignedPost).toHaveBeenCalledWith(
      s3,
      expect.objectContaining({
        Key: `discussion-attachments/staging/i1/d1/${attachmentId}.pdf`,
        Conditions: [
          ['eq', '$Content-Type', 'application/pdf'],
          ['content-length-range', 10, 10],
        ],
      }),
    );
    const transaction = vi
      .mocked(ddb.send)
      .mock.calls.find(([command]) => command.constructor.name === 'TransactWriteCommand')[0].input;
    expect(transaction.TransactItems[0].ConditionCheck.Key).toEqual({ pk: 'EXEC#i1', sk: 'META' });
    expect(transaction.TransactItems[1].Put.Item.sk).toBe('DISCUSSION_ATTACHMENTS#d1');
  });
  it.each([
    { size: 5 * 1024 * 1024 + 1 },
    { mimeType: 'text/plain' },
    { filename: '../notes.pdf' },
    { filename: 'execute.exe', mimeType: 'application/octet-stream' },
  ])('rejects invalid file descriptors before granting upload access %#', async (change) => {
    const response = await handler(event('', { body: JSON.stringify({ ...file, ...change }) }));
    expect(response.statusCode).toBe(400);
    expect(createPresignedPost).not.toHaveBeenCalled();
  });
  it('rejects viewers and cross-space routes before object access', async () => {
    vi.mocked(authorizeScope).mockResolvedValueOnce({ projectId: 'p1', role: 'viewer' });
    expect((await handler(event())).statusCode).toBe(403);
    vi.mocked(authorizeScope).mockResolvedValue({ projectId: 'other-space', role: 'member' });
    expect((await handler(event())).statusCode).toBe(404);
    expect(s3.send).not.toHaveBeenCalled();
  });
  it('validates the uploaded object size and MIME before committing a version', async () => {
    vi.mocked(ddb.send).mockImplementation(async (command) => ({
      Item:
        command.input.Key.sk === 'META' ? { projectId: 'p1', intentId: 'i1' } : { files: [file] },
    }));
    vi.mocked(s3.send).mockResolvedValue({
      ContentLength: 999,
      ContentType: 'application/pdf',
      VersionId: 'v1',
    });
    expect((await handler(event('/{attachmentId}/commit'))).statusCode).toBe(400);
    expect(vi.mocked(s3.send).mock.calls.map(([command]) => command.constructor.name)).toEqual([
      'HeadObjectCommand',
    ]);
  });
  it('pins the verified source version and reuses the committed version on retry', async () => {
    let record = { revision: 1, files: [file] };
    vi.mocked(ddb.send).mockImplementation(async (command) => {
      if (command.input.TransactItems) {
        record = command.input.TransactItems[1].Put.Item;
        return {};
      }
      return {
        Item: command.input.Key.sk === 'META' ? { projectId: 'p1', intentId: 'i1' } : record,
      };
    });
    vi.mocked(s3.send)
      .mockResolvedValueOnce({
        ContentLength: file.size,
        ContentType: file.mimeType,
        VersionId: 'source+version/1',
      })
      .mockResolvedValueOnce({ VersionId: 'committed-v1' });
    const response = await handler(event('/{attachmentId}/commit'));
    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.body)).toMatchObject({
      attachmentId,
      versionId: 'committed-v1',
    });
    expect(JSON.parse(response.body)).not.toHaveProperty('s3Key');
    expect(vi.mocked(s3.send).mock.calls[1][0].input).toMatchObject({
      CopySource: `files/discussion-attachments/staging/i1/d1/${attachmentId}.pdf?versionId=source%2Bversion%2F1`,
      Tagging: 'retention=temporary',
    });
    expect((await handler(event('/{attachmentId}/commit'))).body).toBe(response.body);
    expect(s3.send).toHaveBeenCalledTimes(2);
  });
  it('removes a losing concurrent copy without changing the accepted immutable version', async () => {
    let reads = 0;
    const s3Key = `discussion-attachments/committed/i1/d1/${attachmentId}.pdf`;
    vi.mocked(ddb.send).mockImplementation(async (command) => {
      if (command.input.Key.sk === 'META') {
        return { Item: { projectId: 'p1', intentId: 'i1' } };
      }
      reads++;
      return {
        Item: {
          revision: 1,
          files: [
            reads === 1
              ? file
              : { ...file, status: 'ready', s3Key, s3VersionId: 'accepted-version' },
          ],
        },
      };
    });
    vi.mocked(s3.send)
      .mockResolvedValueOnce({
        ContentLength: file.size,
        ContentType: file.mimeType,
        VersionId: 'source-version',
      })
      .mockResolvedValueOnce({ VersionId: 'losing-copy' })
      .mockResolvedValueOnce({});
    const response = await handler(event('/{attachmentId}/commit'));
    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.body).versionId).toBe('accepted-version');
    const deletion = vi.mocked(s3.send).mock.calls[2][0];
    expect(deletion.constructor.name).toBe('DeleteObjectCommand');
    expect(deletion.input).toEqual({ Bucket: 'files', Key: s3Key, VersionId: 'losing-copy' });
  });

  it.each([
    undefined,
    { projectId: 'other' },
    { projectId: 'p1', discussionAttachmentsClosed: true },
  ])('rejects unavailable intents before accessing discussion files %#', async (meta) => {
    vi.mocked(ddb.send).mockResolvedValue({ Item: meta });
    expect((await handler(event())).statusCode).toBe(404);
    expect(query).not.toHaveBeenCalled();
    expect(s3.send).not.toHaveBeenCalled();
    expect(createPresignedPost).not.toHaveBeenCalled();
  });

  it('rejects missing discussions before reserving an upload', async () => {
    vi.mocked(query).mockResolvedValue(null);
    expect((await handler(event())).statusCode).toBe(404);
    expect(createPresignedPost).not.toHaveBeenCalled();
  });

  it.each(['{', JSON.stringify({ ...file, attachmentId: 'invalid' })])(
    'rejects malformed reservation requests (%s)',
    async (body) => {
      expect((await handler(event('', { body }))).statusCode).toBe(400);
      expect(createPresignedPost).not.toHaveBeenCalled();
    },
  );

  it('returns an existing committed reservation without granting another upload', async () => {
    vi.spyOn(attachmentStore, 'reserve').mockResolvedValue(readyFile());
    const response = await handler(event());
    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.body)).toMatchObject({ attachment: fileRef });
    expect(createPresignedPost).not.toHaveBeenCalled();
  });

  it('does not list unsent files for another tab', async () => {
    vi.spyOn(attachmentStore, 'read').mockResolvedValue({ files: [readyFile()] });
    expect((await handler(event('', { httpMethod: 'GET' }))).statusCode).toBe(404);
  });

  it('refuses to record a committed copy without an immutable version', async () => {
    vi.spyOn(attachmentStore, 'read').mockResolvedValue({ files: [file] });
    const commit = vi.spyOn(attachmentStore, 'commit');
    vi.mocked(s3.send)
      .mockResolvedValueOnce({
        ContentLength: file.size,
        ContentType: file.mimeType,
        VersionId: 'source',
      })
      .mockResolvedValueOnce({});
    expect((await handler(event('/{attachmentId}/commit'))).statusCode).toBe(500);
    expect(commit).not.toHaveBeenCalled();
  });

  it.each([
    ['image/png', 'true', 'inline', 'image/png'],
    ['image/jpeg', 'true', 'inline', 'image/jpeg'],
    ['image/webp', 'true', 'inline', 'image/webp'],
    ['image/png', undefined, 'attachment', 'application/octet-stream'],
    ['image/svg+xml', 'true', 'attachment', 'image/svg+xml'],
    ['image/svg+xml', undefined, 'attachment', 'application/octet-stream'],
    ['text/html', 'true', 'attachment', 'application/octet-stream'],
  ])(
    'signs %s downloads with preview=%s safely',
    async (mimeType, preview, disposition, contentType) => {
      const stored = { ...readyFile(), mimeType, filename: "design's (draft)*.png" };
      vi.spyOn(attachmentStore, 'read').mockResolvedValue({ files: [stored] });
      // Authorization itself is covered separately in the shared access tests.
      vi.mocked(query)
        .mockResolvedValueOnce(new Map([['id', ['d1']]]))
        .mockResolvedValueOnce(stored);
      vi.mocked(getSignedUrl).mockResolvedValue('https://example.test/download');
      const response = await handler(
        event('/{attachmentId}/download', {
          httpMethod: 'GET',
          queryStringParameters: { messageId: 'dm-message', preview },
        }),
      );
      expect(response.statusCode).toBe(200);
      const [client, command, options] = getSignedUrl.mock.calls[0];
      expect(client).toBe(s3);
      expect(command.input).toEqual({
        Bucket: 'files',
        Key: stored.s3Key,
        VersionId: stored.s3VersionId,
        ResponseContentType: contentType,
        ResponseContentDisposition: `${disposition}; filename*=UTF-8''design%27s%20%28draft%29%2a.png`,
        ResponseCacheControl: 'private, no-store',
      });
      expect(options).toEqual({ expiresIn: 300 });
    },
  );

  it('does not sign a download without a message or when message authorization fails', async () => {
    vi.spyOn(attachmentStore, 'read').mockResolvedValue({ files: [readyFile()] });
    expect(
      (await handler(event('/{attachmentId}/download', { httpMethod: 'GET' }))).statusCode,
    ).toBe(400);
    vi.mocked(query)
      .mockResolvedValueOnce(new Map([['id', ['d1']]]))
      .mockResolvedValueOnce(null);
    expect(
      (
        await handler(
          event('/{attachmentId}/download', {
            httpMethod: 'GET',
            queryStringParameters: { messageId: 'dm-other' },
          }),
        )
      ).statusCode,
    ).toBe(404);
    expect(getSignedUrl).not.toHaveBeenCalled();
  });

  it('keeps removal successful when object cleanup needs a retry', async () => {
    vi.spyOn(attachmentStore, 'remove').mockResolvedValue();
    vi.spyOn(attachmentStore, 'read').mockRejectedValue(new Error('cleanup unavailable'));
    const response = await handler(event('/{attachmentId}', { httpMethod: 'DELETE' }));
    expect(response.statusCode).toBe(200);
    expect(attachmentStore.remove).toHaveBeenCalledWith(
      {
        projectId: 'p1',
        intentId: 'i1',
        discussionId: 'd1',
      },
      attachmentId,
      'u1',
    );
  });

  it('serves artifact metadata without file storage and omits content only when requested', async () => {
    vi.stubEnv('ARTIFACTS_BUCKET', '');
    const resource =
      '/api/projects/{projectId}/intents/{intentId}/discussions/{discussionId}/artifact-references';
    for (const metadataOnly of ['true', 'false']) {
      vi.mocked(query)
        .mockResolvedValueOnce(new Map([['id', ['d1']]]))
        .mockResolvedValueOnce({ artifactId: 'art-1', versionId: 'v1', content: 'Requirements' });
      const response = await handler(
        event('', {
          resource,
          httpMethod: 'GET',
          queryStringParameters: { artifactId: 'art-1', versionId: 'v1', metadataOnly },
        }),
      );
      expect(response.statusCode).toBe(200);
      const result = JSON.parse(response.body);
      expect(result.artifactId).toBe('art-1');
      if (metadataOnly === 'true') expect(result).not.toHaveProperty('content');
      else expect(result.content).toBe('Requirements');
    }
    expect((await handler(event())).statusCode).toBe(503);
  });
});
