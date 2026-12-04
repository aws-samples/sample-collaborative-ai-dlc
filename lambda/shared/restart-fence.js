// The stage rule shared by the restart fence (lambda/intents) and the restart
// capabilities the UI reads (lambda/users stage-responsibilities), so the
// controls a member sees and the API that enforces them cannot drift apart.
import { isCleanPendingStage } from './v2-process-store.js';

const LIVE_STATES = new Set(['RUNNING', 'WAITING_FOR_HUMAN']);

// A rewind, reshape or cancel retires the run, so besides the stages it names
// it destroys the work of every stage the run is executing or parked on.
export const liveStageIds = ({ meta, rows }) => {
  const live = rows.filter((row) => LIVE_STATES.has(row.state)).map((row) => row.stageId);
  return [...new Set([...live, meta.currentStage])].filter(Boolean);
};

// A later stage that never ran (no row, or a clean PENDING row) comes through
// a rewind unchanged: resetStageRow leaves such a row as it is. Requiring its
// decision would stop a member from restarting their own stage whenever a
// later stage belongs to another role, so a rewind counts only the later
// stages with a row (in any unit lane) the reset would clear, by the same test
// resetStageRow uses.
export const laterStagesARewindChanges = ({
  rows,
  laterStageIds,
  preservePendingCodeCommitRefs,
}) => {
  const changed = new Set(
    rows
      .filter((row) => !isCleanPendingStage(row, { preservePendingCodeCommitRefs }))
      .map((row) => row.stageId),
  );
  return laterStageIds.filter((stageId) => changed.has(stageId));
};
