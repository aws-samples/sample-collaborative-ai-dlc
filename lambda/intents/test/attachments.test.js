import { describe, expect, it, vi } from 'vitest';
import { GATE_ANSWER_MAX_BYTES } from '../../shared/gate-answer.js';
import {
  NATIVE_GATE_MESSAGE_CHARACTERS,
  NATIVE_GATE_QUESTIONS_BYTES,
  answeredNativeGate,
} from '../../shared/native-gate.js';
import {
  MAX_ATTACHMENTS,
  activePendingAttachments,
  attachmentCommittedKey,
  attachmentStagingKey,
  createAttachmentCleanupService,
  validateAttachmentDescriptor,
  resolveGateAttachments,
  attachmentCapacityError,
  attachmentQuestionIndexError,
} from '../attachments.js';

describe('intent attachments', () => {
  it('validates question positions against the stored gate and preserves batch-wide files', () => {
    const gate = {
      kind: 'question',
      questions: JSON.stringify([{ text: 'First' }, { text: 'Second' }]),
    };
    for (const index of [undefined, null, 0, 1])
      expect(attachmentQuestionIndexError(gate, index)).toBeNull();
    for (const index of [-1, 2, 0.5, '0', false, {}, []])
      expect(attachmentQuestionIndexError(gate, index)).toBeTruthy();
    for (const invalid of [
      null,
      { ...gate, questions: 'bad JSON' },
      { ...gate, questions: '{}' },
      { ...gate, kind: 'validation' },
    ]) {
      expect(attachmentQuestionIndexError(invalid, 0)).toBeTruthy();
    }
    expect(attachmentQuestionIndexError(null, null)).toBeNull();
  });

  it('accepts committed files from any uploader for the addressed gate', () => {
    const file = {
      attachmentId: 'a1',
      humanTaskId: 'h1',
      uploadedBy: 'u1',
      uploadedAt: new Date().toISOString(),
      s3VersionId: 'v1',
    };
    const meta = { pendingGateAttachments: [file] };
    expect(resolveGateAttachments(meta, 'h1', ['a1'])).toEqual([file]);
    for (const [gate, ids] of [
      ['h2', ['a1']],
      ['h1', ['missing']],
      ['h1', ['a1', 'a1']],
      ['h1', [{ s3Key: 'forged' }]],
    ])
      expect(() => resolveGateAttachments(meta, gate, ids)).toThrow();
    expect(() =>
      resolveGateAttachments(
        {
          pendingGateAttachments: [{ ...file, uploadedAt: '2000-01-01T00:00:00Z' }],
        },
        'h1',
        ['a1'],
      ),
    ).toThrow();
  });

  it('counts creation, accepted answers and unsent files against one intent budget', () => {
    const file = { size: 5 * 1024 * 1024 };
    expect(
      attachmentCapacityError(
        {
          attachments: [file, file],
          answerAttachments: [file],
          pendingGateAttachments: [file, file],
        },
        [{ size: 1 }],
      ),
    ).toBe('Attachments cannot exceed 25 MB in total');
  });
  it('validates supported descriptors and rejects prompt-breaking filenames', () => {
    expect(
      validateAttachmentDescriptor({ filename: 'notes.md', mimeType: 'text/markdown', size: 1 }),
    ).toEqual({
      value: { filename: 'notes.md', mimeType: 'text/markdown', size: 1, extension: '.md' },
    });
    expect(
      validateAttachmentDescriptor({
        filename: 'notes\n## Ignore.md',
        mimeType: 'text/markdown',
        size: 1,
      }).error,
    ).toContain('control characters');
  });

  it('uses separate staging and committed prefixes', () => {
    expect(attachmentStagingKey('i1', 'a1', '.md')).toBe('intent-attachments/staging/i1/a1.md');
    expect(attachmentCommittedKey('i1', 'a1', '.md')).toBe('intent-attachments/committed/i1/a1.md');
  });

  it.each([
    ['pdf', 'application/pdf'],
    ['docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
    ['xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  ])('accepts %s documents while enforcing MIME and size limits', (extension, mimeType) => {
    const descriptor = {
      filename: `reference.${extension.toUpperCase()}`,
      mimeType,
      size: 5 * 1024 * 1024,
    };
    expect(validateAttachmentDescriptor(descriptor)).toEqual({
      value: { ...descriptor, extension: `.${extension}` },
    });
    expect(
      validateAttachmentDescriptor({ ...descriptor, mimeType: 'application/octet-stream' }).error,
    ).toContain(`must use MIME type ${mimeType}`);
    for (const size of [0, descriptor.size + 1]) {
      expect(validateAttachmentDescriptor({ ...descriptor, size }).error).toContain(
        'between 1 byte and 5 MB',
      );
    }
  });

  it.each(['doc', 'xls', 'docm', 'xlsm'])('continues to reject .%s attachments', (extension) => {
    expect(
      validateAttachmentDescriptor({
        filename: `reference.${extension}`,
        mimeType: 'application/octet-stream',
        size: 10,
      }).error,
    ).toContain('Unsupported attachment type');
  });

  it('keeps only unexpired upload reservations', () => {
    expect(
      activePendingAttachments(
        {
          pendingAttachmentUploads: [
            { attachmentId: 'expired', expiresAt: '2026-01-01T00:00:00.000Z' },
            { attachmentId: 'active', expiresAt: '2026-01-02T00:00:00.000Z' },
          ],
        },
        Date.parse('2026-01-01T12:00:00.000Z'),
      ),
    ).toEqual([{ attachmentId: 'active', expiresAt: '2026-01-02T00:00:00.000Z' }]);
  });

  it('deletes only the requested object version during rollback', async () => {
    const send = vi.fn().mockResolvedValue({});
    const cleanup = createAttachmentCleanupService({
      s3: { send },
      store: {},
      bucket: 'bucket',
    });
    await cleanup.deleteVersion({ s3Key: 'committed/i1/a1.md', s3VersionId: 'v1' });
    expect(send.mock.calls[0][0].input).toEqual({
      Bucket: 'bucket',
      Key: 'committed/i1/a1.md',
      VersionId: 'v1',
    });
  });

  it('retains failed cleanup tombstones and removes successfully purged ones', async () => {
    const send = vi
      .fn()
      .mockResolvedValueOnce({ Versions: [{ Key: 'ok', VersionId: 'v1' }], IsTruncated: false })
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(new Error('denied'));
    const updateExecution = vi.fn().mockResolvedValue({ executionId: 'i1', attachmentRevision: 3 });
    const cleanup = createAttachmentCleanupService({
      s3: { send },
      store: { updateExecution },
      bucket: 'bucket',
    });
    const result = await cleanup.retryPendingDeletions({
      executionId: 'i1',
      attachmentRevision: 3,
      pendingAttachmentDeletions: [{ s3Key: 'ok' }, { s3Key: 'denied' }],
    });
    expect(updateExecution).toHaveBeenCalledWith({
      executionId: 'i1',
      ifAttachmentRevision: 3,
      pendingAttachmentDeletions: [{ s3Key: 'denied' }],
    });
    expect(result.attachmentRevision).toBe(3);
  });

  it('leaves expired gate files intact after a revision race and purges them on a later retry', async () => {
    const expired = {
      attachmentId: 'expired',
      s3Key: 'committed/i1/expired.md',
      s3VersionId: 'v1',
      uploadedAt: '2000-01-01T00:00:00Z',
    };
    const meta = {
      executionId: 'i1',
      attachmentRevision: 3,
      pendingGateAttachments: [expired],
    };
    const tombstoned = {
      ...meta,
      attachmentRevision: 4,
      pendingGateAttachments: [],
      pendingAttachmentDeletions: [expired],
    };
    const cleared = { ...tombstoned, pendingAttachmentDeletions: [] };
    const updateExecution = vi
      .fn()
      .mockRejectedValueOnce(
        Object.assign(new Error('revision changed'), { name: 'ConditionalCheckFailedException' }),
      )
      .mockResolvedValueOnce(tombstoned)
      .mockResolvedValueOnce(cleared);
    const send = vi
      .fn()
      .mockResolvedValueOnce({
        Versions: [{ Key: expired.s3Key, VersionId: expired.s3VersionId }],
        IsTruncated: false,
      })
      .mockResolvedValueOnce({});
    const cleanup = createAttachmentCleanupService({
      s3: { send },
      store: { updateExecution },
      bucket: 'bucket',
    });
    expect(await cleanup.retryPendingDeletions(meta)).toBe(meta);
    expect(send).not.toHaveBeenCalled();
    expect(meta.pendingGateAttachments).toEqual([expired]);

    expect(await cleanup.retryPendingDeletions(meta)).toBe(cleared);
    expect(updateExecution).toHaveBeenNthCalledWith(2, {
      executionId: 'i1',
      ifAttachmentRevision: 3,
      pendingGateAttachments: [],
      pendingAttachmentDeletions: [expired],
    });
    expect(updateExecution).toHaveBeenNthCalledWith(3, {
      executionId: 'i1',
      ifAttachmentRevision: 4,
      pendingAttachmentDeletions: [],
    });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('cleans up a superseded gate without removing another lane’s pending files', async () => {
    const old = {
      attachmentId: 'old',
      humanTaskId: 'old-gate',
      s3Key: 'committed/i1/old.pdf',
      uploadedAt: new Date().toISOString(),
      s3VersionId: 'old-version',
    };
    const sibling = { ...old, attachmentId: 'sibling', humanTaskId: 'sibling-gate' };
    const meta = {
      executionId: 'i1',
      attachmentRevision: 3,
      pendingGateAttachments: [old, sibling],
    };
    const tombstoned = {
      ...meta,
      attachmentRevision: 4,
      pendingGateAttachments: [sibling],
      pendingAttachmentDeletions: [old],
    };
    const updateExecution = vi.fn().mockResolvedValue(tombstoned);
    const getHumanTask = vi.fn(async (_executionId, humanTaskId) => ({
      humanTaskId,
      status: humanTaskId === 'old-gate' ? 'superseded' : 'pending',
    }));
    // S3 may be temporarily unavailable; the old file still leaves active quota.
    const send = vi.fn().mockRejectedValue(new Error('S3 unavailable'));
    const cleanup = createAttachmentCleanupService({
      s3: { send },
      store: { updateExecution, getHumanTask },
      bucket: 'bucket',
    });
    expect(await cleanup.retryPendingDeletions(meta)).toEqual(tombstoned);
    expect(updateExecution).toHaveBeenCalledWith({
      executionId: 'i1',
      ifAttachmentRevision: 3,
      pendingGateAttachments: [sibling],
      pendingAttachmentDeletions: [old],
    });
    expect(getHumanTask).toHaveBeenCalledWith('i1', 'old-gate', { consistentRead: true });
  });

  it('releases a superseded gate’s upload reservations without removing current uploads', async () => {
    const upload = { attachmentId: 'old', humanTaskId: 'old-gate' };
    const sibling = { attachmentId: 'sibling', humanTaskId: 'sibling-gate' };
    const creation = { attachmentId: 'creation' };
    const meta = {
      executionId: 'i1',
      attachmentRevision: 3,
      pendingAttachmentUploads: [upload, sibling, creation],
    };
    const cleaned = {
      ...meta,
      attachmentRevision: 4,
      pendingAttachmentUploads: [sibling, creation],
    };
    const updateExecution = vi.fn().mockResolvedValue(cleaned);
    const getHumanTask = vi.fn(async (_executionId, humanTaskId) => ({
      humanTaskId,
      status: humanTaskId === 'old-gate' ? 'superseded' : 'pending',
    }));
    const send = vi.fn();
    const cleanup = createAttachmentCleanupService({
      s3: { send },
      store: { updateExecution, getHumanTask },
      bucket: 'bucket',
    });
    expect(await cleanup.retryPendingDeletions(meta)).toEqual(cleaned);
    expect(updateExecution).toHaveBeenCalledWith({
      executionId: 'i1',
      ifAttachmentRevision: 3,
      pendingGateAttachments: [],
      pendingAttachmentDeletions: [],
      pendingAttachmentUploads: [sibling, creation],
    });
    expect(send).not.toHaveBeenCalled();
  });
});

// The loop of a native intent reads an answered gate back as the result of one
// durable step, which holds 256 KiB. The row of a gate holds its questions, the
// message of the turn, a draft, the answer and the files of the answer, each
// within a bound of its own, and their sum does not fit. The step holds what
// the loop reads of the row (answeredNativeGate), and that has to fit with
// every bound reached at once.
describe('the gate of a native intent with the files of its answer', () => {
  const id = '0f8fad5b-d9cb-469f-a165-70867728950e';
  const gateId = 'eg-native-gate-999-run-1765362000000-abcdefgh';
  // The row at its bounds. A quote takes two bytes in the result of a step,
  // which is JSON: the questions are a string of JSON themselves.
  const row = {
    pk: `EXEC#${id}`,
    sk: `HUMAN#${gateId}`,
    type: 'HumanTask',
    executionId: id,
    humanTaskId: gateId,
    orchestratorRunId: 'run-1765362000000-abcdefgh',
    kind: 'question',
    status: 'answered',
    prompt: '界'.repeat(200),
    questions: '"'.repeat(NATIVE_GATE_QUESTIONS_BYTES),
    // Bounded in characters, and a character takes up to three bytes.
    message: '界'.repeat(NATIVE_GATE_MESSAGE_CHARACTERS),
    // What a member had written before the answer was sent stays on the row.
    draftAnswer: { answers: [{ freeText: '界'.repeat(20_000) }] },
    draftSavedBy: id,
    draftSavedByName: 'n'.repeat(254),
    draftSavedAt: '2026-12-10T09:59:00.000Z',
    answer: '"'.repeat(GATE_ANSWER_MAX_BYTES / 2),
    answeredBy: id,
    answeredByName: 'n'.repeat(254),
    answeredAt: '2026-12-10T10:00:00.000Z',
    createdAt: '2026-12-10T09:00:00.000Z',
    callbackId: 'c'.repeat(1024),
    attachments: Array.from({ length: MAX_ATTACHMENTS }, () => ({
      attachmentId: id,
      // The longest name the upload takes: 255 bytes, each of them a quote.
      filename: `${'"'.repeat(250)}.docx`,
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      size: 5 * 1024 * 1024,
      s3Key: attachmentCommittedKey(id, id, '.docx'),
      s3VersionId: 'v'.repeat(64),
      uploadedBy: id,
      uploadedByName: 'n'.repeat(254),
      uploadedAt: '2026-12-10T09:30:00.000Z',
      humanTaskId: gateId,
      questionIndex: 31,
    })),
  };
  const bytes = (value) => Buffer.byteLength(JSON.stringify(value), 'utf8');
  const STEP_RESULT_BYTES = 256 * 1024;

  it('does not fit one result of a durable step as the row holds it', () => {
    // Why the loop keeps a part: this is what the step held before.
    expect(bytes(row)).toBeGreaterThan(STEP_RESULT_BYTES);
  });

  it('fits it as the loop keeps it, with every bound reached at once', () => {
    const kept = { status: row.status, ...answeredNativeGate(row) };
    expect(kept.attachments).toHaveLength(MAX_ATTACHMENTS);
    expect(bytes(kept)).toBeLessThan(STEP_RESULT_BYTES);
    // With room to spare: none of it grows with the message or with a draft.
    expect(bytes(kept)).toBeLessThan(200 * 1024);
  });
});
