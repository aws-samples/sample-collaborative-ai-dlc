import { describe, expect, it } from 'vitest';
import {
  attachmentCommittedKey,
  attachmentCommittedPrefix,
  currentAnswerAttachments,
  executionAttachments,
} from '../intent-attachment-keys.js';

describe('committed attachment keys', () => {
  it('builds every committed key of an intent under the prefix of that intent', () => {
    expect(attachmentCommittedPrefix('intent-1')).toBe('intent-attachments/committed/intent-1/');
    expect(attachmentCommittedKey('intent-1', 'file-1', '.md')).toBe(
      'intent-attachments/committed/intent-1/file-1.md',
    );
    expect(
      attachmentCommittedKey('intent-1', 'file-1', '.md').startsWith(
        attachmentCommittedPrefix('intent-1'),
      ),
    ).toBe(true);
  });

  it('keeps the key of another intent, also one whose id starts alike, outside the prefix', () => {
    const prefix = attachmentCommittedPrefix('intent-1');
    expect(attachmentCommittedKey('intent-2', 'file-1', '.md').startsWith(prefix)).toBe(false);
    expect(attachmentCommittedKey('intent-10', 'file-1', '.md').startsWith(prefix)).toBe(false);
  });
});

describe('current answer attachments', () => {
  const original = { attachmentId: 'original' };
  const files = ['old-question', 'old-review', 'current-question', 'sibling-lane'].map(
    (humanTaskId) => ({ attachmentId: humanTaskId, humanTaskId }),
  );
  const meta = { attachments: [original], answerAttachments: files };
  const humanTasks = [
    { humanTaskId: 'old-question', stageInstanceId: 's1', createdAt: '2026-12-01T10:10:00Z' },
    { humanTaskId: 'old-review', stageInstanceId: 's1', createdAt: '2026-12-01T10:20:00Z' },
    { humanTaskId: 'current-question', stageInstanceId: 's1', createdAt: '2026-12-01T12:10:00Z' },
    { humanTaskId: 'sibling-lane', stageInstanceId: 's2', createdAt: '2026-12-01T10:30:00Z' },
  ];
  it.each([null, '2026-12-01T12:00:00Z'])(
    'excludes answers from before a reset or re-run (%s) and preserves another lane',
    (startedAt) => {
      const answerAttachments = currentAnswerAttachments(meta, {
        stages: [
          { stageInstanceId: 's1', startedAt },
          { stageInstanceId: 's2', startedAt: '2026-12-01T10:00:00Z' },
        ],
        humanTasks,
      });
      expect(executionAttachments({ ...meta, answerAttachments })).toEqual([
        original,
        ...(startedAt ? [files[2]] : []),
        files[3],
      ]);
      expect(meta.answerAttachments).toEqual(files);
    },
  );
  it('keeps all question and review files when resuming the same stage run', () => {
    expect(
      currentAnswerAttachments(meta, {
        stages: [
          { stageInstanceId: 's1', startedAt: '2026-12-01T10:00:00Z' },
          { stageInstanceId: 's2', startedAt: '2026-12-01T10:30:00Z' },
        ],
        humanTasks,
      }),
    ).toEqual(files);
  });
  it('excludes answers whose stage was removed by recomposition', () => {
    expect(currentAnswerAttachments(meta, { stages: [], humanTasks })).toEqual([]);
  });
  it.each([null, '2026-12-01T14:00:00Z'])(
    'keeps files accepted in this attempt before a stage starts or after conversation recovery (%s)',
    (startedAt) => {
      const file = { ...files[0], stageAttempt: 3 };
      const input = { answerAttachments: [file] };
      const stages = [{ stageInstanceId: 's1', attempt: 3, startedAt }];
      expect(currentAnswerAttachments(input, { stages, humanTasks })).toEqual([file]);
      expect(
        currentAnswerAttachments(input, {
          stages: [{ ...stages[0], attempt: 4 }],
          humanTasks,
        }),
      ).toEqual([]);
    },
  );
  it.each(['run1', 'run2', undefined])(
    'keeps section-wide files only for the run that accepted them (%s)',
    (orchestratorRunId) => {
      const file = { attachmentId: 'section', humanTaskId: 'section-gate' };
      expect(
        currentAnswerAttachments(
          { orchestratorRunId, answerAttachments: [file] },
          {
            humanTasks: [
              {
                humanTaskId: 'section-gate',
                stageInstanceId: null,
                orchestratorRunId: 'run1',
                status: 'answered',
              },
            ],
          },
        ),
      ).toEqual(orchestratorRunId === 'run1' ? [file] : []);
    },
  );
  it('does not mistake missing run IDs for a current section-wide answer', () => {
    expect(
      currentAnswerAttachments(
        { answerAttachments: [{ humanTaskId: 'section-gate' }] },
        { humanTasks: [{ humanTaskId: 'section-gate', stageInstanceId: null }] },
      ),
    ).toEqual([]);
  });
  it.each([false, true])(
    'keeps the latest loop-back instruction through a target restart (later answer has files: %s)',
    (withFiles) => {
      const loopBack = (humanTaskId, createdAt) => ({
        humanTaskId,
        stageInstanceId: 'review',
        createdAt,
        orchestratorRunId: 'run1',
        loopBackTarget: 'build',
        answer: { decision: 'loop-back' },
      });
      const prior = loopBack('first', '2026-12-01T10:00:00Z');
      const latest = loopBack('latest', '2026-12-01T12:00:00Z');
      const firstFile = { attachmentId: 'first', humanTaskId: 'first' };
      const latestFile = { attachmentId: 'latest', humanTaskId: 'latest' };
      const input = {
        orchestratorRunId: 'run1',
        answerAttachments: [firstFile, ...(withFiles ? [latestFile] : [])],
      };
      const records = {
        stages: [
          { stageInstanceId: 'review', startedAt: null },
          { stageInstanceId: 'build', startedAt: '2026-12-01T13:00:00Z' },
        ],
        humanTasks: [latest, prior],
      };
      expect(currentAnswerAttachments(input, records)).toEqual(withFiles ? [latestFile] : []);
      expect(currentAnswerAttachments({ ...input, orchestratorRunId: 'new-run' }, records)).toEqual(
        [],
      );
    },
  );
});
