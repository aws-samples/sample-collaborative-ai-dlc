import { describe, expect, it } from 'vitest';
import { authorizedDiscussionFile } from '../discussion-attachment-access.js';

const read = (overrides = {}) => {
  const file = {
    attachmentId: 'a1',
    filename: 'notes.txt',
    mimeType: 'text/plain',
    size: 1,
    status: 'ready',
    references: 1,
    s3Key: 'discussion-attachments/committed/i1/d1/a1.txt',
    s3VersionId: 'v1',
    ...overrides.file,
  };
  const message = {
    attachments: [JSON.stringify([{ kind: 'file', attachmentId: 'a1', versionId: 'v1' }])],
    ...overrides.message,
  };
  const selectors = [];
  const g = new Proxy(
    {},
    {
      get: (_target, property) => {
        if (property === 'next')
          return async () => (overrides.missing ? { done: true } : { done: false, value: message });
        return (...args) => {
          selectors.push([property, ...args]);
          return g;
        };
      },
    },
  );
  return {
    selectors,
    result: authorizedDiscussionFile({
      g,
      intentId: 'i1',
      discussionId: 'd1',
      messageId: 'm1',
      attachmentId: 'a1',
      store: {
        getMessage: async () => ({ state: overrides.claimState || 'complete' }),
        read: async () => ({ files: [file] }),
      },
    }),
  };
};
describe('discussion attachment read authorization', () => {
  it('binds reads to the intent, discussion, message and committed object version', async () => {
    const { result, selectors } = read();
    expect(await result).toMatchObject({ s3VersionId: 'v1' });
    expect(selectors).toContainEqual(['has', 'Discussion', 'id', 'd1']);
    expect(selectors).toContainEqual(['has', 'intent_id', 'i1']);
    expect(selectors).toContainEqual(['has', 'DiscussionMessage', 'id', 'm1']);
  });
  it.each([
    { file: { s3Key: 'discussion-attachments/committed/other/d1/a1.txt' } },
    { file: { s3VersionId: 'forged-version' } },
    { file: { status: 'uploading' } },
    { file: { references: 0 } },
    { message: { redacted: ['true'] } },
    { claimState: 'removed' },
    { missing: true },
  ])('refuses inaccessible or forged file metadata %#', async (overrides) => {
    expect(await read(overrides).result).toBeNull();
  });
});
