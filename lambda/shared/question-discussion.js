import gremlin from 'gremlin';

const { statics: __, P, order } = gremlin.process;

// An unindexed conversation belongs to question 0 only if it was the sole
// question and no explicitly indexed thread already owns that position.
export const legacySingleQuestionThreads = async (g, intentId, gateIds) => {
  const threads = new Map();
  if (!gateIds.length) return threads;
  const questionThreads = () => __.in_('DISCUSSES').has('Discussion', 'entity_type', 'question');
  const rows = await g
    .V()
    .has('Intent', 'id', intentId)
    .out('CONTAINS')
    .has('Question', 'id', P.within(...new Set(gateIds)))
    .not(questionThreads().has('question_index', 0))
    .project('gateId', 'questions', 'legacyId')
    .by('id')
    .by('questions')
    .by(
      questionThreads()
        .hasNot('question_index')
        .order()
        .by('created_at', order.asc)
        .by('id', order.asc)
        .limit(1)
        .values('id'),
    )
    .toList();
  for (const row of rows) {
    const id = row.get('legacyId');
    if (!id) continue;
    let questions;
    try {
      questions = JSON.parse(row.get('questions'));
    } catch {
      continue;
    }
    const title = questions?.[0]?.text;
    if (
      Array.isArray(questions) &&
      questions.length === 1 &&
      typeof title === 'string' &&
      title.trim()
    ) {
      threads.set(row.get('gateId'), { id, title });
    }
  }
  return threads;
};

// Used by the discussion API and the knowledge graph. Even a filtered search
// must check every sibling thread before assigning a historical conversation.
export const legacyQuestionAnchors = async (g, store, intentId, discussions) => {
  const singles = await legacySingleQuestionThreads(
    g,
    intentId,
    discussions.map((d) => d.entityId),
  );
  const anchors = new Map();
  const sets = [];
  for (const discussion of discussions) {
    const single = singles.get(discussion.entityId);
    if (single && single.id === discussion.id) {
      anchors.set(discussion.id, {
        questionIndex: 0,
        entityTitle: discussion.entityTitle || single.title,
      });
    } else {
      sets.push(discussion);
    }
  }
  const titles = await questionSetTitles(
    store,
    intentId,
    sets.map((d) => d.entityId),
  );
  for (const d of sets)
    anchors.set(d.id, { entityTitle: titles.get(d.entityId) ?? 'Stage questions' });
  return anchors;
};

// Resolve historical set titles from the same stage rows as the intent page.
// Each distinct gate and stage is read at most once per response.
const questionSetTitles = async (store, intentId, gateIds) => {
  if (!store || !gateIds.length) return new Map();
  const gates = await Promise.all(
    [...new Set(gateIds)].map((id) => store.getHumanTask(intentId, id)),
  );
  const stageIds = new Set(gates.map((gate) => gate?.stageInstanceId).filter(Boolean));
  const stages = await Promise.all([...stageIds].map((id) => store.getStage(intentId, id)));
  const stageNames = new Map(
    stages
      .filter((stage) => stage?.stageId)
      .map((stage) => [
        stage.stageInstanceId,
        stage.stageId.replace(/[_-]/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()),
      ]),
  );
  const titles = new Map();
  for (const gate of gates) {
    const name = stageNames.get(gate?.stageInstanceId);
    if (name) titles.set(gate.humanTaskId, `${name}'${/s$/i.test(name) ? '' : 's'} questions`);
  }
  return titles;
};

// A gate's question order is fixed when it is asked. Its answers and discussion
// anchors both refer to that same order, including after the gate is answered.
export const questionAnswerAt = (raw, index, count) => {
  if (!raw) return null;
  let answer;
  try {
    answer = JSON.parse(raw);
  } catch {
    // A plain-text answer can only be attributed to an individual question
    // when it is the sole question in the gate.
    return count === 1 ? raw : null;
  }
  if (Array.isArray(answer?.answers)) return answer.answers[index] ?? null;
  if (Array.isArray(answer?.perQuestion)) return answer.perQuestion[index] ?? null;
  return count === 1 ? answer : null;
};
