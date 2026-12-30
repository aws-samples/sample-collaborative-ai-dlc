// One source event per gate, which every notification about it carries. Gate
// IDs are unique within an execution only.
export const gateSourceEventId = (executionId, humanTaskId) => `gate:${executionId}:${humanTaskId}`;
