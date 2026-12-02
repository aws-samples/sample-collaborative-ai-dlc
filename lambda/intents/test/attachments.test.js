import { describe, expect, it, vi } from 'vitest';
import {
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
});
