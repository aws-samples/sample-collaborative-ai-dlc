import { questionGraphNode, steeringGraphNode } from '../../knowledge-graph-dto.js';
import { PlatformError } from '../contracts.js';
import { createHash } from 'node:crypto';
import { canonicalJson } from '../../workflow-checkpoint.js';
import { isHumanTaskAnswerStatus } from '../../v2-process-keys.js';

const invalid = () => {
  throw new PlatformError(
    'PROCESS_GRAPH_INVALID',
    'Stored question or steering history has inconsistent source data',
    502,
  );
};
const validId = (value) =>
  typeof value === 'string' &&
  Boolean(value.trim()) &&
  value.length <= 512 &&
  !/\p{Cc}/u.test(value);
const questionPayload = (raw) => {
  if (raw == null) return null;
  let questions = raw;
  if (typeof raw === 'string') {
    try {
      questions = JSON.parse(raw);
    } catch {
      invalid();
    }
    if (questions === null) return null;
  }
  if (
    !Array.isArray(questions) ||
    questions.some(
      (question) =>
        !question ||
        typeof question !== 'object' ||
        Array.isArray(question) ||
        typeof (question.text ?? question.question) !== 'string',
    )
  )
    invalid();
  return questions;
};
const optionalText = (value) => {
  if (value == null) return null;
  if (typeof value !== 'string') invalid();
  return value;
};
export const processSourceHash = (snapshot) =>
  createHash('sha256').update(canonicalJson(snapshot)).digest('hex');

export function processSourceSnapshot(scope, sourceKind, data) {
  const id = sourceKind === 'question' ? data.humanTaskId : data.steerId;
  if (!['question', 'steering'].includes(sourceKind) || !validId(id)) invalid();
  const common = {
    projectId: scope.projectId,
    intentId: scope.intentId,
    sourceKind,
    id,
    createdAt: optionalText(data.createdAt),
  };
  if (sourceKind === 'question')
    return {
      ...common,
      stageInstanceId: optionalText(data.stageInstanceId),
      questions: questionPayload(data.questions),
      answer: data.answer ?? null,
      answeredBy: optionalText(data.answeredBy),
      answeredByName: optionalText(data.answeredByName),
      answeredAt: optionalText(data.answeredAt),
    };
  if (
    typeof data.message !== 'string' ||
    !common.createdAt ||
    !Number.isFinite(Date.parse(common.createdAt))
  )
    invalid();
  return {
    ...common,
    kind: optionalText(data.kind),
    message: data.message,
    targetGateId: optionalText(data.targetGateId),
    targetStageId: optionalText(data.targetStageId),
    createdBy: optionalText(data.createdBy),
    createdByName: optionalText(data.createdByName),
  };
}

export function validateProcessSnapshot(scope, snapshot) {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) invalid();
  const expected = processSourceSnapshot(scope, snapshot.sourceKind, {
    ...snapshot,
    humanTaskId: snapshot.id,
    steerId: snapshot.id,
  });
  if (canonicalJson(expected) !== canonicalJson(snapshot)) invalid();
}

// HUMAN# and STEER# are authoritative records; this read never writes a graph
// mirror, consumes steering, signals a gate or infers artifact influence.
export async function readProcessGraph(db, scope) {
  const params = [scope.projectId, scope.intentId];
  const where = `FROM process_records p JOIN executions e USING(execution_id)
    WHERE e.project_id=$1 AND p.execution_id=$2 AND
    ((p.record_key LIKE 'HUMAN#%' AND p.data->>'kind'='question') OR p.record_key LIKE 'STEER#%')`;
  const total = (
    await db.query(
      `SELECT count(*) AS count,COALESCE(sum(octet_length(p.data::text)),0) AS bytes ${where}`,
      params,
    )
  ).rows[0];
  if (Number(total.count) > 5000 || Number(total.bytes) > 4 * 1024 * 1024)
    throw new PlatformError(
      'PROCESS_GRAPH_LIMIT',
      'Question and steering graph exceeds 5000 records or 4 MiB',
      413,
    );
  const rows = (
    await db.query(`SELECT p.record_key,p.data ${where} ORDER BY p.record_key LIMIT 5001`, params)
  ).rows;
  const questions = [],
    steering = [],
    sources = new Map();
  for (const { record_key, data } of rows) {
    if (data.executionId !== scope.intentId || (data.sk !== undefined && data.sk !== record_key))
      invalid();
    if (record_key.startsWith('HUMAN#')) {
      if (!validId(data.humanTaskId) || record_key !== `HUMAN#${data.humanTaskId}`) invalid();
      const snapshot = processSourceSnapshot(scope, 'question', data);
      const answered =
        isHumanTaskAnswerStatus(data.status) ||
        Boolean(data.answeredAt) ||
        (data.answer !== undefined && data.answer !== null);
      const id = JSON.stringify(['question', scope.intentId, data.humanTaskId]);
      sources.set(JSON.stringify(['question', record_key]), {
        id,
        hash: processSourceHash(snapshot),
      });
      questions.push({
        ...questionGraphNode({
          id,
          questions: snapshot.questions === null ? null : JSON.stringify(snapshot.questions),
          structured_answer: answered ? JSON.stringify(data.answer ?? null) : null,
          answered_by: answered ? data.answeredBy : null,
          answered_by_name: answered ? data.answeredByName : null,
          answered_at: answered ? data.answeredAt : null,
          created_at: data.createdAt,
        }),
        humanTaskId: data.humanTaskId,
        status: data.status ?? null,
        supersededAt: data.supersededAt ?? null,
        revisedAt: data.revisedAt ?? null,
      });
    } else {
      if (
        !validId(data.steerId) ||
        record_key !== `STEER#${data.createdAt}#${data.steerId}` ||
        typeof data.message !== 'string'
      )
        invalid();
      const snapshot = processSourceSnapshot(scope, 'steering', data);
      const id = JSON.stringify(['steering', scope.intentId, data.steerId]);
      sources.set(JSON.stringify(['steering', record_key]), {
        id,
        hash: processSourceHash(snapshot),
      });
      steering.push({
        ...steeringGraphNode({
          id,
          message: data.message,
          kind: data.kind,
          target_gate_id: data.targetGateId,
          target_stage_id: data.targetStageId,
          created_by: data.createdBy,
          created_by_name: data.createdByName,
          created_at: data.createdAt,
        }),
        steerId: data.steerId,
        status: data.status ?? null,
        consumedAt: data.consumedAt ?? null,
        supersededAt: data.supersededAt ?? null,
      });
    }
  }
  return { questions, steering, sources };
}
