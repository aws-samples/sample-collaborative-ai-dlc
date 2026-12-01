import { beforeEach, describe, expect, it, vi } from 'vitest';
import { handler } from '../index.js';
import { ddb, s3, query } from '../clients.js';
import { authorizeScope } from '../services.js';
import { createPresignedPost } from '@aws-sdk/s3-presigned-post';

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
}));
vi.mock('../services.js', () => ({
  authorizeScope: vi.fn(),
  broadcastToScope: vi.fn(),
  broadcastToUser: vi.fn(),
  getSecret: vi.fn(),
  invokeDiscussionAssist: vi.fn(),
}));
vi.mock('@aws-sdk/s3-presigned-post', () => ({ createPresignedPost: vi.fn() }));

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
});
