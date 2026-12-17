export const collectConsumingStages = ({
  plan = null,
  graphReads = [],
  stages = [],
  artifactId,
  artifactType,
}) => {
  const byStageId = new Map();
  const upsert = (stageId, via) => {
    if (!stageId) return;
    const entry = byStageId.get(stageId) ?? { stageId, via: [] };
    if (!entry.via.includes(via)) entry.via.push(via);
    byStageId.set(stageId, entry);
  };
  for (const stage of plan?.stages ?? []) {
    const inputs = Array.isArray(stage.inputArtifacts)
      ? stage.inputArtifacts
      : Array.isArray(stage.consumes)
        ? stage.consumes
        : [];
    if (
      inputs.some((consume) => {
        const ref = typeof consume === 'string' ? consume : consume?.artifact;
        return ref && artifactType && ref === artifactType;
      })
    )
      upsert(stage.stageId, 'declared');
  }
  const stagesByInstance = new Map(
    (stages ?? []).map((stage) => [stage.stageInstanceId, stage.stageId ?? stage.stageInstanceId]),
  );
  for (const read of graphReads ?? []) {
    const args = read.args ?? {};
    const namesArtifact =
      (artifactId && (args.id === artifactId || args.artifactId === artifactId)) ||
      (artifactType && args.artifactType === artifactType);
    if (namesArtifact && read.stageInstanceId)
      upsert(stagesByInstance.get(read.stageInstanceId) ?? read.stageInstanceId, 'read');
  }
  return [...byStageId.values()].toSorted((a, b) => a.stageId.localeCompare(b.stageId));
};

// Parked WAITING runs are editable; their next resume must consume the edit's steering record.
export const isExecutionActive = (meta) => ['CREATED', 'RUNNING'].includes(meta?.status);
const QEDIT_TERMINAL = new Set(['SUCCEEDED', 'FAILED', 'REJECTED', 'CANCELLED']);
export const activeQuorumEdit = (quorumEdits = []) =>
  (quorumEdits ?? []).find((edit) => edit?.state && !QEDIT_TERMINAL.has(edit.state)) ?? null;
export const editBlockReason = ({ meta, quorumEdits = [] }) => {
  if (isExecutionActive(meta)) return 'execution_active';
  if (activeQuorumEdit(quorumEdits)) return 'quorum_edit_active';
  return null;
};
export const artifactImpactView = ({ artifact, downstream, plan = null, records = {} }) => {
  const blockReason = editBlockReason({
    meta: records.meta,
    quorumEdits: records.quorumEdits ?? [],
  });
  return {
    artifactId: artifact.reference,
    artifactType: artifact.artifactType ?? artifact.artifact_type ?? null,
    consumingStages: collectConsumingStages({
      plan,
      graphReads: records.graphReads ?? [],
      stages: records.stages ?? [],
      artifactId: artifact.id,
      artifactType: artifact.artifactType ?? artifact.artifact_type ?? null,
    }),
    downstream: downstream.map((item) => ({
      id: item.id,
      title: item.title ?? null,
      artifactType: item.artifactType ?? null,
      depth: item.depth,
      via: item.via,
      stale: Boolean(item.staleSince),
    })),
    executionActive: isExecutionActive(records.meta),
    editBlocked: blockReason != null,
    blockReason,
    activeQuorumEditId: activeQuorumEdit(records.quorumEdits ?? [])?.editId ?? null,
  };
};
