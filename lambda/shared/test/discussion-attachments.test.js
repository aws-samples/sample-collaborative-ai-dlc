import { describe, expect, it, vi } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { createDiscussionAttachmentStore } from '../discussion-attachments.js';
import { payloadHashOf } from '../../discussions/mappers.js';

// The same conditional-Put fake pattern used by the environment registry
// suites, with atomic compare-and-swap for competing attachment transactions.
const fixture = () => {
  const key = (row) => `${row.pk}|${row.sk}`;
  const rows = new Map([
    [
      'EXEC#i1|META',
      {
        pk: 'EXEC#i1',
        sk: 'META',
        projectId: 'p1',
        attachments: [{ attachmentId: 'original-input' }],
      },
    ],
  ]);
  const conflict = () => {
    throw Object.assign(new Error('conditional write'), { name: 'TransactionCanceledException' });
  };
  const ddb = {
    send: async (command) => {
      const input = command.input;
      if (command.constructor.name === 'GetCommand')
        return { Item: structuredClone(rows.get(key(input.Key))) };
      if (command.constructor.name !== 'TransactWriteCommand')
        throw new Error('Unexpected command');
      for (const operation of input.TransactItems) {
        if (operation.ConditionCheck) {
          const check = operation.ConditionCheck;
          const meta = rows.get(key(check.Key));
          if (
            !meta ||
            meta.discussionAttachmentsClosed ||
            meta.projectId !== check.ExpressionAttributeValues[':project']
          )
            conflict();
        } else {
          const put = operation.Put;
          const previous = rows.get(key(put.Item));
          if (
            put.ConditionExpression === 'attribute_not_exists(pk)'
              ? previous
              : previous?.revision !== put.ExpressionAttributeValues[':revision']
          )
            conflict();
        }
      }
      for (const operation of input.TransactItems) {
        if (operation.Put) rows.set(key(operation.Put.Item), structuredClone(operation.Put.Item));
      }
      return {};
    },
  };
  let now = 1000;
  const store = createDiscussionAttachmentStore({ ddb, tableName: 'process', clock: () => now });
  const scope = { intentId: 'i1', projectId: 'p1', discussionId: 'd1' };
  const reserve = (attachmentId, size = 1, uploadedBy = 'u1') =>
    store.reserve(scope, {
      attachmentId,
      uploadedBy,
      filename: `${attachmentId}.txt`,
      mimeType: 'text/plain',
      size,
      status: 'uploading',
      references: 0,
      abandonedAt: 2000,
    });
  return {
    store,
    ddb,
    scope,
    reserve,
    rows,
    advance: () => {
      now = 3000;
    },
  };
};
const reference = { kind: 'file', attachmentId: 'a1', versionId: 'v1' };

describe('discussion draft quotas', () => {
  const fileId = (draftId) => `${draftId}.${randomUUID()}`;
  const ready = async (f, attachmentId, size = 1, author = 'u1') => {
    await f.reserve(attachmentId, size, author);
    await f.store.commit(f.scope, attachmentId, { s3VersionId: 'v1' });
    return { kind: 'file', attachmentId, versionId: 'v1' };
  };
  const send = (f, messageId, attachments, authorId = 'u1') =>
    f.store.claim(f.scope, {
      messageId,
      authorId,
      payloadHash: messageId,
      attachments,
    });

  it('lets the same person start a new full draft after refresh without cleaning up the old one', async () => {
    const f = fixture();
    const abandonedDraft = randomUUID();
    const currentDraft = randomUUID();
    const abandoned = [
      await ready(f, fileId(abandonedDraft), 5 * 1024 * 1024),
      await ready(f, fileId(abandonedDraft), 5 * 1024 * 1024),
    ];
    const current = [
      await ready(f, fileId(currentDraft), 5 * 1024 * 1024),
      await ready(f, fileId(currentDraft), 5 * 1024 * 1024),
    ];
    expect((await f.store.read('i1', 'd1')).files).toEqual([]);
    expect((await f.store.read('i1', 'd1', abandonedDraft)).files).toHaveLength(2);
    expect((await f.store.read('i1', 'd1', currentDraft)).files).toHaveLength(2);
    // Refresh, or a send which never reached the server, leaves the old draft
    // alone. Only the files in the message now being sent use the shared limit.
    await send(f, 'current-message', current);
    expect((await f.store.read('i1', 'd1')).files.map((file) => file.attachmentId)).toEqual(
      current.map((file) => file.attachmentId),
    );
    expect(
      (await f.store.read('i1', 'd1', abandonedDraft)).files.map((file) => file.attachmentId),
    ).toEqual(abandoned.map((file) => file.attachmentId));
  });

  it.each([
    { count: 20, size: 1 },
    { count: 2, size: 5 * 1024 * 1024 },
  ])('enforces $count files of $size bytes within each draft', async ({ count, size }) => {
    const f = fixture();
    for (const draft of [randomUUID(), randomUUID(), randomUUID()]) {
      for (let i = 0; i < count; i++) await f.reserve(fileId(draft), size);
      await expect(f.reserve(fileId(draft))).rejects.toMatchObject({ status: 400 });
    }
    expect((await f.store.read('i1', 'd1')).files).toEqual([]);
  });

  it('keeps uploads bounded per draft even when the person has many abandoned drafts', async () => {
    const f = fixture();
    for (let i = 0; i < 30; i++) {
      const draft = randomUUID();
      await f.reserve(fileId(draft), 5 * 1024 * 1024);
      await f.reserve(fileId(draft), 5 * 1024 * 1024);
    }
    const drafts = [...f.rows.values()].filter((row) => row.draftId);
    expect(drafts).toHaveLength(30);
    expect(drafts.every((row) => row.files.length === 2 && row.agentAuthTtl === undefined)).toBe(
      true,
    );
    expect((await f.store.read('i1', 'd1')).files).toEqual([]);
  });

  it('refuses uploads into another person’s draft', async () => {
    const f = fixture();
    const draft = randomUUID();
    await f.reserve(fileId(draft));
    await expect(f.reserve(fileId(draft), 1, 'u2')).rejects.toMatchObject({ status: 403 });
  });

  it('keeps the shared quota atomic when two drafts are sent concurrently', async () => {
    const f = fixture();
    const firstDraft = randomUUID();
    const secondDraft = randomUUID();
    const first = [
      await ready(f, fileId(firstDraft), 5 * 1024 * 1024),
      await ready(f, fileId(firstDraft), 5 * 1024 * 1024),
    ];
    const second = [
      await ready(f, fileId(secondDraft), 5 * 1024 * 1024),
      await ready(f, fileId(secondDraft), 5 * 1024 * 1024),
    ];
    const results = await Promise.allSettled([send(f, 'first', first), send(f, 'second', second)]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((result) => result.status === 'rejected').reason.status).toBe(400);
    expect((await f.store.read('i1', 'd1')).files.reduce((sum, file) => sum + file.size, 0)).toBe(
      10 * 1024 * 1024,
    );
    const draftRecords = await Promise.all(
      [firstDraft, secondDraft].map((draft) => f.store.read('i1', 'd1', draft)),
    );
    expect(draftRecords.map((row) => row.files.length).toSorted()).toEqual([0, 2]);
    expect(draftRecords.find((row) => !row.files.length).agentAuthTtl).toBeGreaterThan(0);
    expect(draftRecords.find((row) => row.files.length).agentAuthTtl).toBeUndefined();
  });

  it('does not recreate a sent file in its draft on late upload retries or cleanup', async () => {
    const f = fixture();
    const draft = randomUUID();
    const id = fileId(draft);
    const ref = await ready(f, id);
    await send(f, 'message', [ref]);
    await f.reserve(id);
    await f.store.commit(f.scope, id, { s3VersionId: 'other-copy' });
    await send(f, 'message', [ref]);
    await expect(f.store.remove(f.scope, id, 'u1')).rejects.toMatchObject({ status: 409 });
    f.advance();
    await f.store.expire(f.scope, id);
    await f.store.forget(f.scope, id);
    expect((await f.store.read('i1', 'd1', draft)).files).toEqual([]);
    expect((await f.store.read('i1', 'd1')).files).toMatchObject([
      { attachmentId: id, references: 1, status: 'ready', s3VersionId: 'v1' },
    ]);
  });

  it('finds a file promoted while an upload retry reads its draft and discussion', async () => {
    const f = fixture();
    const draft = randomUUID();
    const id = fileId(draft);
    const ref = await ready(f, id);
    const originalSend = f.ddb.send;
    let promote = true;
    vi.spyOn(f.ddb, 'send').mockImplementation(async (command) => {
      const result = await originalSend(command);
      if (
        promote &&
        command.constructor.name === 'GetCommand' &&
        command.input.Key.sk === 'DISCUSSION_ATTACHMENTS#d1'
      ) {
        promote = false;
        await send(f, 'message', [ref]);
      }
      return result;
    });
    await expect(f.store.commit(f.scope, id, { s3VersionId: 'retry-copy' })).resolves.toMatchObject(
      { s3VersionId: 'v1' },
    );
    expect((await f.store.read('i1', 'd1', draft)).files).toEqual([]);
    expect((await f.store.read('i1', 'd1')).files).toMatchObject([
      { attachmentId: id, references: 1, s3VersionId: 'v1' },
    ]);
  });

  it('expires abandoned draft files without changing files in other drafts or messages', async () => {
    const f = fixture();
    const abandonedDraft = randomUUID();
    const abandonedId = fileId(abandonedDraft);
    await ready(f, abandonedId);
    const otherDraft = randomUUID();
    const otherId = fileId(otherDraft);
    await ready(f, otherId);
    const sent = await ready(f, fileId(randomUUID()));
    await send(f, 'message', [sent]);
    f.advance();
    await f.store.expire(f.scope, abandonedId);
    await f.store.forget(f.scope, abandonedId);
    expect((await f.store.read('i1', 'd1', abandonedDraft)).files).toEqual([]);
    expect((await f.store.read('i1', 'd1', otherDraft)).files).toMatchObject([
      { attachmentId: otherId, status: 'ready' },
    ]);
    expect((await f.store.read('i1', 'd1')).files).toMatchObject([
      { attachmentId: sent.attachmentId, references: 1, status: 'ready' },
    ]);
  });
});

describe('discussion file ownership', () => {
  it('passes the cleanup cursor through without changing the sweep cutoff', async () => {
    const cursor = {
      pk: 'EXEC#i10',
      sk: 'DISCUSSION_ATTACHMENTS#d10',
      GSI3PK: 'DISCUSSION_ATTACHMENTS',
      GSI3SK: 'old',
    };
    const ddb = {
      send: vi
        .fn()
        .mockResolvedValueOnce({ Items: [{ intentId: 'i10' }], LastEvaluatedKey: cursor })
        .mockResolvedValueOnce({ Items: [{ intentId: 'i11' }] }),
    };
    const store = createDiscussionAttachmentStore({ ddb, tableName: 'process' });
    const first = await store.due({ before: 1000 });
    expect(first.cursor).toEqual(cursor);
    expect(await store.due({ cursor: first.cursor, before: 1000 })).toEqual({
      records: [{ intentId: 'i11' }],
      cursor: undefined,
    });
    expect(ddb.send.mock.calls[1][0].input).toMatchObject({
      ExclusiveStartKey: cursor,
      ExpressionAttributeValues: {
        ':pk': 'DISCUSSION_ATTACHMENTS',
        ':before': '1970-01-01T00:00:01.000Z#\uffff',
      },
    });
  });
  it('retries the same reservation without duplicating quota and refuses another uploader', async () => {
    const { reserve, store, scope } = fixture();
    await reserve('a1');
    await reserve('a1');
    expect((await store.read('i1', 'd1')).files).toHaveLength(1);
    await expect(reserve('a1', 1, 'u2')).rejects.toMatchObject({ status: 409 });
    expect(await store.read(scope.intentId, 'other-discussion')).toBeNull();
  });
  it('enforces the combined byte limit across concurrent reservations', async () => {
    const { reserve, store } = fixture();
    const results = await Promise.allSettled(
      Array.from({ length: 6 }, (_, index) => reserve(`a${index}`, 2 * 1024 * 1024)),
    );
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(5);
    expect((await store.read('i1', 'd1')).files.reduce((sum, file) => sum + file.size, 0)).toBe(
      10 * 1024 * 1024,
    );
  });
  it('enforces 20 files independently of the byte limit', async () => {
    const { reserve } = fixture();
    for (let index = 0; index < 20; index++) await reserve(`a${index}`);
    await expect(reserve('excess')).rejects.toMatchObject({ status: 400 });
  });
  it('keeps one uploader’s 20 unsent files out of another uploader’s allowance', async () => {
    const { reserve, store } = fixture();
    for (let index = 0; index < 20; index++) await reserve(`a${index}`, 512 * 1024);
    await expect(reserve('own-excess')).rejects.toMatchObject({ status: 400 });
    await reserve('other-file', 5 * 1024 * 1024, 'u2');
    expect((await store.read('i1', 'd1')).files).toHaveLength(21);
  });
  it('frees removed files from quota before their S3 objects have been purged', async () => {
    const { reserve, store, scope } = fixture();
    for (let index = 0; index < 20; index++) await reserve(`a${index}`, 512 * 1024);
    await store.remove(scope, 'a0', 'u1');
    await reserve('replacement', 512 * 1024);
    const files = (await store.read('i1', 'd1')).files;
    expect(files).toHaveLength(21);
    expect(files.filter((file) => file.status !== 'removed')).toHaveLength(20);
  });
  it.each([
    { count: 19, size: 1, extraSize: 1 },
    { count: 2, size: 4.5 * 1024 * 1024, extraSize: 1024 * 1024 },
  ])(
    'enforces the shared quota across concurrent sends: $count files of $size bytes',
    async ({ count, size, extraSize }) => {
      const { reserve, store, scope } = fixture();
      const shared = [];
      for (let index = 0; index < count; index++) {
        const attachmentId = `shared-${index}`;
        await reserve(attachmentId, size);
        await store.commit(scope, attachmentId, { s3VersionId: 'v1' });
        shared.push({ ...reference, attachmentId });
      }
      await store.claim(scope, {
        messageId: 'shared',
        authorId: 'u1',
        payloadHash: 'shared',
        attachments: shared,
      });
      await store.complete(scope, 'shared');
      for (const author of ['u2', 'u3']) {
        await reserve(author, extraSize, author);
        await store.commit(scope, author, { s3VersionId: 'v1' });
      }
      const sends = await Promise.allSettled(
        ['u2', 'u3'].map((authorId) =>
          store.claim(scope, {
            messageId: authorId,
            authorId,
            payloadHash: authorId,
            attachments: [{ ...reference, attachmentId: authorId }],
          }),
        ),
      );
      expect(sends.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
      expect(sends.find((result) => result.status === 'rejected').reason).toMatchObject({
        status: 400,
      });
      const files = (await store.read('i1', 'd1')).files;
      expect(files.filter((file) => file.references > 0)).toHaveLength(count + 1);
      expect(files.filter((file) => !file.references)).toHaveLength(1);
      // Sharing an existing file again does not consume another slot.
      await store.claim(scope, {
        messageId: 'reuse',
        authorId: 'u4',
        payloadHash: 'reuse',
        attachments: [shared[0]],
      });
      await expect(reserve('one-too-many', extraSize, 'u4')).rejects.toMatchObject({ status: 400 });
    },
  );
  it('pins the first committed version across retries', async () => {
    const { reserve, store, scope } = fixture();
    await reserve('a1');
    await store.commit(scope, 'a1', { s3Key: 'key', s3VersionId: 'v1' });
    expect(await store.commit(scope, 'a1', { s3Key: 'key', s3VersionId: 'v2' })).toMatchObject({
      s3VersionId: 'v1',
    });
  });
  it('counts each message once and preserves a file until its final reference is redacted', async () => {
    const { reserve, store, scope, rows } = fixture();
    await reserve('a1');
    await store.commit(scope, 'a1', { s3Key: 'key', s3VersionId: 'v1' });
    const first = {
      messageId: 'm1',
      authorId: 'u1',
      payloadHash: 'hash1',
      attachments: [reference],
    };
    await store.claim(scope, first);
    await store.claim(scope, first);
    await store.complete(scope, 'm1');
    await store.claim(scope, { ...first, messageId: 'm2', authorId: 'u2', payloadHash: 'hash2' });
    await store.complete(scope, 'm2');
    await store.release(scope, 'm1');
    expect((await store.read('i1', 'd1')).files[0]).toMatchObject({
      status: 'ready',
      references: 1,
    });
    expect((await store.getMessage(scope, 'm1')).attachments).toEqual([]);
    await store.release(scope, 'm1');
    await store.release(scope, 'm2');
    expect((await store.read('i1', 'd1')).files[0]).toMatchObject({
      status: 'removed',
      references: 0,
    });
    expect(rows.get('EXEC#i1|META').attachments).toEqual([{ attachmentId: 'original-input' }]);
  });
  it('rejects forged versions and prevents another member from claiming an unsent upload', async () => {
    const { reserve, store, scope } = fixture();
    await reserve('a1');
    await store.commit(scope, 'a1', { s3Key: 'key', s3VersionId: 'v1' });
    const message = {
      messageId: 'm1',
      authorId: 'u1',
      payloadHash: 'h',
      attachments: [{ ...reference, versionId: 'forged' }],
    };
    await expect(store.claim(scope, message)).rejects.toMatchObject({ status: 409 });
    await expect(
      store.claim(scope, { ...message, authorId: 'u2', attachments: [reference] }),
    ).rejects.toMatchObject({ status: 403 });
  });
  it('retains files until a durable redaction and fences stale cleanup against a new redaction', async () => {
    const { reserve, store, scope } = fixture();
    await reserve('a1');
    await store.commit(scope, 'a1', { s3Key: 'key', s3VersionId: 'v1' });
    await store.claim(scope, {
      messageId: 'm1',
      authorId: 'u1',
      payloadHash: 'hash1',
      attachments: [reference],
    });
    await store.complete(scope, 'm1');
    await store.beginRedaction(scope, 'm1');
    const firstAttempt = await store.getMessage(scope, 'm1');
    expect(firstAttempt).toMatchObject({ state: 'redacting', GSI3PK: 'DISCUSSION_ATTACHMENTS' });
    expect((await store.read('i1', 'd1')).files[0]).toMatchObject({
      status: 'ready',
      references: 1,
    });
    // A late completion from the original send cannot cancel redaction cleanup.
    await store.complete(scope, 'm1');
    expect((await store.getMessage(scope, 'm1')).state).toBe('redacting');
    await store.beginRedaction(scope, 'm1');
    await store.complete(scope, 'm1', firstAttempt.revision);
    await store.release(scope, 'm1', firstAttempt.revision);
    expect((await store.getMessage(scope, 'm1')).state).toBe('redacting');
    expect((await store.read('i1', 'd1')).files[0].references).toBe(1);
    // Reconciliation sees that the graph write failed: keep the published file.
    const latest = await store.getMessage(scope, 'm1');
    await store.complete(scope, 'm1', latest.revision);
    expect((await store.getMessage(scope, 'm1')).state).toBe('complete');
    await store.beginRedaction(scope, 'm1');
    await store.scheduleCleanup(await store.getMessage(scope, 'm1'), 900_000);
    const retry = await store.getMessage(scope, 'm1');
    expect(retry).toMatchObject({ state: 'redacting', GSI3PK: 'DISCUSSION_ATTACHMENTS' });
    // Once the graph is redacted, reconciliation can release and purge the file.
    await store.release(scope, 'm1', retry.revision);
    expect((await store.read('i1', 'd1')).files[0]).toMatchObject({
      status: 'removed',
      references: 0,
    });
  });
  it('expires abandoned reservations and fences deletion and cross-project writes', async () => {
    const { reserve, store, scope, rows, advance } = fixture();
    await reserve('a1');
    advance();
    await expect(store.commit(scope, 'a1', { s3VersionId: 'v1' })).rejects.toMatchObject({
      status: 410,
    });
    await store.expire(scope, 'a1');
    expect((await store.read('i1', 'd1')).files[0].status).toBe('removed');
    await expect(
      store.reserve({ ...scope, projectId: 'other' }, { attachmentId: 'a2', size: 1 }),
    ).rejects.toMatchObject({ status: 404 });
    rows.get('EXEC#i1|META').discussionAttachmentsClosed = true;
    await expect(reserve('a2')).rejects.toMatchObject({ status: 404 });
    expect((await store.read('i1', 'd1')).files).toHaveLength(1);
  });
  it('advances cleanup for a closed intent without changing files or recreating deleted rows', async () => {
    const { reserve, store, rows } = fixture();
    await reserve('a1');
    const record = await store.read('i1', 'd1');
    rows.get('EXEC#i1|META').discussionAttachmentsClosed = true;
    await store.scheduleCleanup(record, 900_000);
    expect(await store.read('i1', 'd1')).toMatchObject({
      files: record.files,
      GSI3PK: 'DISCUSSION_ATTACHMENTS',
      GSI3SK: expect.stringContaining('1970-01-01T00:15:00.000Z'),
    });
    await store.scheduleCleanup(await store.read('i1', 'd1'));
    expect((await store.read('i1', 'd1')).GSI3PK).toBeUndefined();
    rows.delete('EXEC#i1|DISCUSSION_ATTACHMENTS#d1');
    await store.scheduleCleanup(record, 900_000);
    expect(await store.read('i1', 'd1')).toBeNull();
  });
  it('does not requeue a claim completed before another file cleanup failed', async () => {
    const { reserve, store, scope } = fixture();
    await reserve('a1');
    await store.commit(scope, 'a1', { s3VersionId: 'v1' });
    await store.claim(scope, {
      messageId: 'm1',
      authorId: 'u1',
      payloadHash: 'hash',
      attachments: [reference],
    });
    const pending = await store.getMessage(scope, 'm1');
    await store.complete(scope, 'm1', pending.revision);
    await store.scheduleCleanup(pending, 900_000);
    const completed = await store.getMessage(scope, 'm1');
    expect(completed.state).toBe('complete');
    expect(completed.GSI3PK).toBeUndefined();
    await store.scheduleCleanup(completed, 900_000);
    expect(await store.getMessage(scope, 'm1')).toEqual(completed);
  });
  it('backs off a failed purge after the sweep expired the file', async () => {
    const { reserve, store, scope, advance } = fixture();
    await reserve('a1');
    const due = await store.read('i1', 'd1');
    advance();
    await store.expire(scope, 'a1');
    await store.scheduleCleanup(due, 900_000);
    const retry = await store.read('i1', 'd1');
    expect(retry.GSI3SK).toContain('1970-01-01T00:15:00.000Z');
    await store.expire(scope, 'a1');
    expect(await store.read('i1', 'd1')).toEqual(retry);
  });
  it('preserves a newer cleanup schedule and leaves fully cleaned rows unqueued', async () => {
    const { reserve, store, scope } = fixture();
    await reserve('a1');
    const original = await store.read('i1', 'd1');
    await store.scheduleCleanup(original, 900_000);
    const scheduled = await store.read('i1', 'd1');
    await store.scheduleCleanup(original, 1000_000);
    expect(await store.read('i1', 'd1')).toEqual(scheduled);
    await store.remove(scope, 'a1', 'u1');
    await store.forget(scope, 'a1');
    const cleaned = await store.read('i1', 'd1');
    await store.scheduleCleanup(cleaned, 900_000);
    expect(await store.read('i1', 'd1')).toEqual(cleaned);
    expect(cleaned.GSI3PK).toBeUndefined();
  });
});

describe('attachment message identity', () => {
  it('preserves text-only hashes and includes immutable reference identity', () => {
    expect(payloadHashOf('hello', ['u1'])).toBe(
      createHash('sha256')
        .update(JSON.stringify({ content: 'hello', mentions: ['u1'] }))
        .digest('hex'),
    );
    const hash = payloadHashOf('', [], [reference]);
    expect(payloadHashOf('', [], [{ ...reference, filename: 'display-only' }])).toBe(hash);
    expect(payloadHashOf('', [], [{ ...reference, versionId: 'v2' }])).not.toBe(hash);
    const artifact = { kind: 'artifact', artifactId: 'design', versionId: 'v1' };
    expect(payloadHashOf('', [], [artifact])).toBe(
      createHash('sha256')
        .update(JSON.stringify({ content: '', mentions: [], attachments: [artifact] }))
        .digest('hex'),
    );
    expect(payloadHashOf('', [], [{ ...artifact, logicalKey: 'unit/api/design' }])).not.toBe(
      payloadHashOf('', [], [{ ...artifact, logicalKey: 'unit/ui/design' }]),
    );
  });
});
