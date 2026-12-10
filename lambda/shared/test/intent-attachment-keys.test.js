import { describe, expect, it } from 'vitest';
import { currentAnswerAttachments, executionAttachments } from '../intent-attachment-keys.js';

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
  // A native intent has no stage, and a resume carries its conversation on
  // under a new run: the files of its answers stay its inputs.
  describe('of a native execution', () => {
    const gateOfRun = (humanTaskId, orchestratorRunId, more = {}) => ({
      humanTaskId,
      stageInstanceId: null,
      orchestratorRunId,
      status: 'answered',
      createdAt: '2026-12-01T10:00:00Z',
      ...more,
    });
    const fileOf = (humanTaskId) => ({ attachmentId: `file-${humanTaskId}`, humanTaskId });
    const earlier = fileOf('earlier');
    const current = fileOf('current');
    const records = {
      humanTasks: [
        gateOfRun('earlier', 'run-1'),
        gateOfRun('current', 'run-2'),
        gateOfRun('closed', 'run-1', { status: 'superseded' }),
        gateOfRun('closed-now', 'run-2', { status: 'superseded' }),
      ],
    };
    const answerAttachments = [
      earlier,
      fileOf('closed'),
      current,
      fileOf('not-there'),
      fileOf('closed-now'),
    ];

    it.each([
      ['the run that follows the one that took them', 'run-2'],
      ['a run that took none of them', 'run-9'],
      ['no run, as after a cancel', null],
      ['no run at all', undefined],
    ])(
      'keeps the files of every answered gate while the row names %s, and none of a gate that is missing or superseded',
      (_name, orchestratorRunId) => {
        const row = { engine: 'native', orchestratorRunId, attachments: [], answerAttachments };
        expect(currentAnswerAttachments(row, records)).toEqual([earlier, current]);
        expect(row.answerAttachments).toEqual(answerAttachments);
      },
    );

    it('keeps for a platform execution the files of the run on the row alone', () => {
      for (const engine of [undefined, 'platform']) {
        const row = { engine, orchestratorRunId: 'run-2', answerAttachments };
        expect(currentAnswerAttachments(row, records)).toEqual([current]);
        expect(currentAnswerAttachments({ ...row, orchestratorRunId: 'run-9' }, records)).toEqual(
          [],
        );
        expect(currentAnswerAttachments({ ...row, orchestratorRunId: null }, records)).toEqual([]);
      }
    });

    it('still judges the file of a stage gate by its stage', () => {
      const staged = fileOf('staged');
      const row = { engine: 'native', orchestratorRunId: 'run-2', answerAttachments: [staged] };
      const gates = [
        gateOfRun('staged', 'run-1', { stageInstanceId: 's1', createdAt: '2026-12-01T10:10:00Z' }),
      ];
      expect(currentAnswerAttachments(row, { stages: [], humanTasks: gates })).toEqual([]);
      expect(
        currentAnswerAttachments(row, {
          stages: [{ stageInstanceId: 's1', startedAt: '2026-12-01T10:00:00Z' }],
          humanTasks: gates,
        }),
      ).toEqual([staged]);
    });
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
