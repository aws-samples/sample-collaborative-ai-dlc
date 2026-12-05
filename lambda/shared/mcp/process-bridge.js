// Process bridge for the MCP server's collaboration/process tools.
//
// Business writes go to Neptune via graph-writer; PROCESS writes go to the v2
// DynamoDB process table + the realtime websocket here:
//   - ask_question     opens a pending HUMAN# gate, mirrors a Question vertex,
//                      broadcasts it, parks the stage WAITING, then either returns
//                      a fast inline answer (within a grace window) or a PARKED
//                      sentinel so the CLI exits and the session can go idle.
//   - send_output      persists an OUTPUT# chunk (restore-on-reload) AND
//                      broadcasts it live.
//   - emit_stage_note  appends an EVENT# audit row.
//
// Scope (executionId / intentId / stageInstanceId) comes from the trusted
// container ENV, never tool args. Everything effectful is injected (store,
// graph-writer, broadcast, clock, ids, sleep) so the suite runs the whole flow —
// including the blocking poll — with no AWS and no real timers.

import { scopeStageAttempt } from '../stage-attempt.js';
import { randomUUID, createHash } from 'node:crypto';
import { canonicalJson } from '../workflow-checkpoint.js';
import { eventTypeOf } from '../v2-process-keys.js';
import { normaliseChangeDescription } from '../commit-description.js';

// The capability-registry handler ids (aidlc-capabilities.js RUNTIME_HANDLERS)
// this module implements. Checked against the registry by a test, so a
// capability cannot be declared handled without the code that handles it.
export const IMPLEMENTED_RUNTIME_HANDLERS = Object.freeze(['checkpoint.summary-confirmation@v1']);

const DEFAULT_POLL_MS = 3000;
// How long ask_question waits inline before PARKING. A near-instant answer still
// returns inline (today's fast-path UX); past the grace window the question parks
// so the CLI exits and the session can go idle (see docs/v2-resume.md).
const DEFAULT_PARK_GRACE_MS = 12000;

// The consolidated-confirmation checkpoint family.
//
// A checkpoint is an ask_question with THREE things the platform owns rather than
// the agent: the two exact option labels, the receipt the positive label writes,
// and the digest binding that receipt to the content the human actually saw.
// Owning the labels server-side is what lets the completion ladder tell "this was
// THE confirmation" from "this was an ordinary question" without matching prose,
// and lets it refuse authority to any other answer shape (upstream §1.4).
export const CHECKPOINTS = Object.freeze({
  'summary-confirmation': Object.freeze({
    receiptKind: 'summary-confirmation',
    approve: 'Looks correct',
    reject: 'Request changes',
    question: 'Does this all look correct before I generate the artifacts?',
    events: Object.freeze({
      requested: 'v2.summary.requested',
      confirmed: 'v2.summary.confirmed',
      changesRequested: 'v2.summary.changes_requested',
    }),
  }),
  'plan-approval': Object.freeze({
    receiptKind: 'plan-approval',
    approve: 'Approve plan',
    reject: 'Request changes',
    question: 'Do you approve this implementation plan before I write any code?',
    events: Object.freeze({
      requested: 'v2.plan.requested',
      confirmed: 'v2.plan.approved',
      changesRequested: 'v2.plan.changes_requested',
    }),
  }),
});

const CHECKPOINT_MAX_ROUNDS = 12;

// Why an answered gate may still authorize NOTHING. Read on the resume leg, where
// the gate row is the only evidence left, so each rule closes a way a row that is
// not a human decision could mint an authorization:
//   - no `answeredBy`: nothing recorded WHO decided. That is a machine-written or
//     truncated row, and an authorization with no human attached is not one.
//   - no `boundDigest`: the gate carries no record of WHAT the human saw, so a
//     receipt minted from it could not be checked against anything later.
const authorizationRefusal = (gate) => {
  if (!gate?.answeredBy) return 'the answered gate records no answeredBy';
  if (!gate?.detail?.boundDigest) return 'the answered gate carries no boundDigest';
  return null;
};

const sha256 = (value) => createHash('sha256').update(value).digest('hex');

// The gate UI's answer shape: `answers[0].selectedOptions` holds indices into the
// gate's own `questions[0].options`, so the label is read from the gate row. Only
// one well-formed index names a label; anything else names none.
const selectedOptionLabel = (answer, questions) => {
  const selected = answer?.answers?.[0]?.selectedOptions;
  if (!Array.isArray(selected) || selected.length !== 1) return null;
  const [index] = selected;
  if (!Number.isInteger(index)) return null;
  try {
    return JSON.parse(questions)?.[0]?.options?.[index]?.label ?? null;
  } catch {
    return null;
  }
};

// The human's free-text note: top-level `freeText`, the gate UI's
// `answers[0].freeText`, or `feedback`; '' for a bare string.
export const answerFreeText = (answer) =>
  answer?.freeText ?? answer?.answers?.[0]?.freeText ?? answer?.feedback ?? '';

// The human's chosen label on an answered gate row, across every answer shape the
// answer endpoints write (`perQuestion[]`, the gate UI's `answers[0].selectedOptions`
// resolved against the row's `questions`, `freeText`, `decision`, or a bare string —
// see run-stage formatResumeAnswer). The gate UI's `answers[0].freeText` is
// feedback, never a label.
export const chosenLabel = (gate) => {
  const answer = gate?.answer;
  if (typeof answer === 'string') return answer.trim();
  const perQuestion = Array.isArray(answer?.perQuestion) ? answer.perQuestion[0]?.answer : null;
  return String(
    perQuestion ??
      selectedOptionLabel(answer, gate?.questions) ??
      answer?.freeText ??
      answer?.decision ??
      '',
  ).trim();
};

export const createProcessBridge = ({
  store,
  graphWriter = null,
  broadcast = async () => {},
  scope = {},
  pollIntervalMs = DEFAULT_POLL_MS,
  parkGraceMs = DEFAULT_PARK_GRACE_MS,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  ids = randomUUID,
} = {}) => {
  if (!store) throw new Error('createProcessBridge requires a process store');
  if (!scope.executionId) throw new Error('createProcessBridge requires scope.executionId');
  const {
    executionId,
    intentId = null,
    stageId = null,
    stageInstanceId = null,
    unitSlug = null,
    sectionIndex = null,
    reviewerAgent = null,
    stageAttempt = 0,
    // The resolved release policy, or null for a 2.3.3/unpinned run. Its presence
    // is what turns artifact stamping on; the checkpoint tools are registered (or
    // withheld) from the same value in mcp/server.js.
    policy = null,
    // The validation revision of this attempt ("Request changes" at the stage's
    // validation gate re-runs it without a new attempt). Checkpoint gates and
    // receipts are scoped to it so a decision about one revision never
    // authorizes the next.
    validationRound: revisionArg = 0,
  } = scope;
  const attempt = Number(stageAttempt) || 0;
  const revision = Number(revisionArg) || 0;
  // Revision 0 keeps the attempt-scoped ids and receipt keys unchanged.
  const revisionOrdinal = revision > 0 ? revision : null;
  const owned = Boolean(scope.orchestratorRunId && scope.stageCallbackId);
  store = scopeStageAttempt(store, scope);

  // The authorization the NEXT artifact write is stamped with — the receipt SK of
  // the confirmation the human actually gave for this (stage, attempt). Process
  // memory is only a cache: it is rehydrated from the durable receipt at
  // construction, because a parked confirmation is answered in a DIFFERENT
  // container than the one that raised it.
  let activeAuthorizationId = null;

  // Park the stage on an already-opened gate, then wait a BOUNDED grace window.
  // The resume lambda answers the gate (CAS on pending). If it lands within the
  // window, return inline (restore RUNNING); otherwise PARK — return a sentinel
  // telling the agent to stop so the CLI exits cleanly. Keeping the wait bounded
  // is what lets /ping drop to Healthy and the session go idle.
  //
  // Shared verbatim by ask_question and every checkpoint, so a parked checkpoint
  // inherits the same callback binding, supersede, deadline and cancel paths.
  const parkAndPoll = async ({ humanTaskId, parkedMessage }) => {
    // A lane question parks only its stage. One META pointer cannot represent
    // concurrent lane gates and previously caused sibling stages to adopt this
    // question. Non-lane stages retain the legacy execution mirror for the
    // linear workflow UI; HUMAN#/STAGE# rows remain authoritative everywhere.
    if (!unitSlug && !owned) {
      await store.updateExecution({
        executionId,
        status: 'WAITING',
        pendingHumanTaskId: humanTaskId,
      });
    }
    if (stageInstanceId && !owned) {
      await store
        .updateStageState({
          executionId,
          stageInstanceId,
          state: 'WAITING_FOR_HUMAN',
          pendingHumanTaskId: humanTaskId,
          // Human-wait accounting starts at the ASK, not the CLI exit: the
          // human is already waiting while the agent winds down its turn.
          parkedAt: true,
        })
        .catch(() => {});
    }

    const maxPolls = Math.max(0, Math.floor(parkGraceMs / pollIntervalMs));
    for (let i = 0; i < maxPolls; i += 1) {
      await sleep(pollIntervalMs);
      const task = await store.getHumanTask(executionId, humanTaskId);
      if (task && task.status !== 'pending') {
        if (task.status === 'superseded')
          return { humanTaskId, status: 'superseded', retired: true };
        // Files need materializing inside the agent workspace. The gateway may
        // run outside that workspace, so even a fast answer with files must use
        // the durable resume path before the agent continues.
        if (task.attachments?.length) {
          return { parked: true, humanTaskId, message: parkedMessage };
        }
        // Answered in time: clear the gate, un-park, and return the answer as before.
        if (!unitSlug) {
          await store.updateExecution({
            executionId,
            status: 'RUNNING',
            pendingHumanTaskId: null,
            ...(owned ? { ifPendingHumanTaskId: humanTaskId } : {}),
          });
        }
        if (stageInstanceId) {
          // resumeStageRow folds the parked window into waitMs and clears
          // parkedAt — the inline answer ends the human wait right here. If that
          // write fails, stop the agent turn and let the orchestrator resume it;
          // otherwise run-stage would still see the durable park marker.
          try {
            await store.resumeStageRow({ executionId, stageInstanceId });
          } catch {
            return { parked: true, humanTaskId, message: parkedMessage };
          }
        }
        return { humanTaskId, status: task.status, answer: task.answer ?? null };
      }
    }

    // Still pending after the grace window — park. Leave the gate pending and the
    // stage WAITING_FOR_HUMAN; the agent must stop now (run-stage re-checks the
    // gate at exit and reports WAITING_FOR_HUMAN, then a resume continues it).
    return { parked: true, humanTaskId, message: parkedMessage };
  };

  // Best-effort graph mirror of an asked question. A failed mirror must not
  // block the question: the gate + broadcast are the source of truth.
  const mirrorQuestion = async (questionId, questionsJson) => {
    if (!graphWriter?.recordQuestion) return;
    try {
      await graphWriter.recordQuestion({ questionId, questionsJson });
    } catch {}
  };

  // Ask the human team one or more structured questions. Opens a pending gate,
  // mirrors a Question vertex (so the Intent page renders it), broadcasts, then
  // parks + polls (see parkAndPoll).
  const askQuestion = async ({ questions }) => {
    const humanTaskId = `q-${ids()}`;
    const questionsJson = JSON.stringify(questions);

    await store.createHumanTask({
      executionId,
      stageInstanceId,
      unitSlug,
      sectionIndex,
      kind: 'question',
      questions: questionsJson,
      humanTaskId,
    });
    await mirrorQuestion(humanTaskId, questionsJson);
    await store.appendEvent({
      executionId,
      type: 'v2.question.asked',
      stageInstanceId,
      unitSlug,
      sectionIndex,
      actor: stageInstanceId ?? 'agent',
      summary: `Agent asked ${questions.length} question(s)`,
      // Attempt-scoped like every receipt in this phase: `summaryConfirmation:
      // if-present` fires only when THIS attempt asked a question, so a rewind must
      // stop the previous attempt's question from obliging the new one. Only a
      // release policy reads it, so an unpinned event keeps its old shape.
      ...(policy ? { detail: { attempt } } : {}),
    });
    await broadcast({
      action: 'agent.question',
      executionId,
      intentId,
      stageInstanceId,
      unitSlug,
      sectionIndex,
      humanTaskId,
      questions,
    });

    return parkAndPoll({
      humanTaskId,
      parkedMessage:
        'Question parked. STOP NOW — end your turn with no further tool calls; ' +
        'you will be resumed with the answer.',
    });
  };

  // A checkpoint gate's id is DERIVED, not random, so a container that did not
  // raise the gate can still find it: after a park the answer arrives in a fresh
  // MCP child which has no memory of a uuid. `round` distinguishes the re-asks a
  // "Request changes" loop produces.
  const checkpointTaskId = (checkpoint, round) =>
    `chk-${checkpoint}-${stageInstanceId ?? 'stage'}-${attempt}${
      revision > 0 ? `v${revision}` : ''
    }-${unitSlug ?? '-'}-${round}`;

  // Which round a checkpoint gate belongs to, read back off its derived id. The
  // receipt is keyed by the SAME round, so two re-asks within one revision can
  // never collapse onto each other's authorization.
  const checkpointRoundOf = (checkpoint, task) => {
    const taskId = String(task?.humanTaskId ?? '');
    for (let round = 0; round < CHECKPOINT_MAX_ROUNDS; round += 1) {
      if (taskId === checkpointTaskId(checkpoint, round)) return round;
    }
    return 0;
  };

  // The newest checkpoint gate for this (stage, attempt) and the first free round
  // after it, bounded so a pathological loop cannot scan forever.
  const latestCheckpointGate = async (checkpoint) => {
    let latest = null;
    for (let round = 0; round < CHECKPOINT_MAX_ROUNDS; round += 1) {
      const task = await store
        .getHumanTask(executionId, checkpointTaskId(checkpoint, round))
        .catch(() => null);
      if (!task) return { latest, nextRound: round };
      latest = task;
    }
    return { latest, nextRound: CHECKPOINT_MAX_ROUNDS };
  };

  // Record the authorization the human gave. Idempotent through putReceipt's
  // deterministic SK, so the same answer replayed by a resume or a redrive returns
  // the existing row instead of writing a second one. The SK carries the checkpoint
  // ROUND, so a second re-ask within one revision records its own decision rather
  // than resolving onto the first one's row.
  const recordCheckpointReceipt = async ({ spec, checkpoint, task, label }) => {
    const round = checkpointRoundOf(checkpoint, task);
    const receipt = await store.putReceipt({
      executionId,
      kind: spec.receiptKind,
      stageInstanceId,
      attempt,
      unitSlug,
      sectionIndex,
      ordinal: revisionOrdinal,
      round,
      boundDigest: task.detail?.boundDigest ?? null,
      choice: label,
      decidedBy: task.answeredBy ?? null,
      decidedByName: task.answeredByName ?? null,
      humanTaskId: task.humanTaskId,
      detail: { checkpoint, round },
    });
    if (spec.receiptKind === 'summary-confirmation') activeAuthorizationId = receipt.sk;
    await store
      .appendEvent({
        executionId,
        type: spec.events.confirmed,
        stageInstanceId,
        unitSlug,
        sectionIndex,
        actor: task.answeredByName || task.answeredBy || 'the human team',
        summary: `${checkpoint} authorized ("${label}")`,
        detail: { checkpoint, authorizationId: receipt.sk, attempt },
      })
      .catch(() => {});
    return receipt;
  };

  // Turn an answered gate into the agent's return value. ONLY the exact positive
  // label creates authority (upstream §1.4): the rejection re-opens the loop with
  // the human's words, and any other shape is a re-ask with no receipt — so a
  // free-text answer can never be mistaken for a confirmation.
  const resolveCheckpointAnswer = async ({ spec, checkpoint, task }) => {
    const label = chosenLabel(task);
    const feedback = answerFreeText(task.answer) || label;
    if (label === spec.approve) {
      // The same provenance rule the resume leg applies: an answer that records
      // no human, or no digest of what was shown, authorizes nothing.
      const refusal = authorizationRefusal(task);
      if (refusal) {
        await refuseAuthorization({ checkpoint, reason: refusal, humanTaskId: task.humanTaskId });
        return {
          checkpoint,
          decision: 're-ask',
          choice: label,
          authorizationId: null,
          humanTaskId: task.humanTaskId,
          message:
            'The answer could not be attributed to a person, so nothing was authorized. ' +
            'Raise the checkpoint again.',
        };
      }
      const receipt = await recordCheckpointReceipt({ spec, checkpoint, task, label });
      return {
        checkpoint,
        decision: 'approved',
        choice: label,
        authorizationId: receipt.sk,
        humanTaskId: task.humanTaskId,
      };
    }
    if (label === spec.reject) {
      // A later "Request changes" withdraws the confirmation given earlier in
      // this revision: the outputs written next are not covered by it. The
      // `changes_requested` event below is the DURABLE half of that withdrawal —
      // the gate evaluator reads it, so the receipt this process stops trusting
      // stops authorizing anything there too.
      if (spec.receiptKind === 'summary-confirmation') activeAuthorizationId = null;
      await store
        .appendEvent({
          executionId,
          type: spec.events.changesRequested,
          stageInstanceId,
          unitSlug,
          sectionIndex,
          actor: task.answeredByName || task.answeredBy || 'the human team',
          summary: `${checkpoint} changes requested${feedback ? `: ${String(feedback).slice(0, 240)}` : ''}`,
          detail: { checkpoint, attempt },
        })
        .catch(() => {});
      return {
        checkpoint,
        decision: 'changes-requested',
        choice: label,
        feedback: feedback ?? '',
        authorizationId: null,
        humanTaskId: task.humanTaskId,
      };
    }
    return {
      checkpoint,
      decision: 're-ask',
      choice: label,
      authorizationId: null,
      humanTaskId: task.humanTaskId,
      message:
        `The answer "${label}" is not one of the two this checkpoint accepts, so ` +
        `nothing was authorized. Raise it again and ask for exactly ` +
        `"${spec.approve}" or "${spec.reject}".`,
    };
  };

  // The newest decision this checkpoint has on the record, by `decidedAt`. A
  // withdrawal only has to be published when there IS an approval it withdraws.
  const latestReceiptDecidedAt = async (spec) => {
    if (typeof store.listReceipts !== 'function') return null;
    const rows = await store
      .listReceipts(executionId, { kind: spec.receiptKind, stageInstanceId, attempt })
      .catch(() => null);
    if (!Array.isArray(rows)) return null;
    return (
      rows
        .map((row) => String(row?.decidedAt ?? ''))
        .filter(Boolean)
        .toSorted()
        .at(-1) ?? null
    );
  };

  // Whether the withdrawal is already on the record. `rehydrateAuthorizations` runs
  // once per container and a parked rejection is read by every container that
  // resumes after it, so without this the same withdrawal would be appended again
  // on each resume.
  const withdrawalRecordedSince = async (spec, decidedAt) => {
    if (typeof store.listEvents !== 'function') return false;
    const events = await store.listEvents(executionId).catch(() => null);
    if (!Array.isArray(events)) return false;
    return events.some(
      (event) =>
        eventTypeOf(event) === spec.events.changesRequested &&
        (event?.stageInstanceId == null || event.stageInstanceId === stageInstanceId) &&
        String(event?.timestamp ?? '').localeCompare(String(decidedAt ?? '')) > 0,
    );
  };

  const refuseAuthorization = async ({ checkpoint, reason, humanTaskId = null }) => {
    await store
      .appendEvent({
        executionId,
        type: 'v2.checkpoint.authorization_refused',
        stageInstanceId,
        unitSlug,
        sectionIndex,
        actor: 'agentcore',
        summary: `${checkpoint} authorization refused: ${reason}`,
        detail: { checkpoint, reason, attempt, humanTaskId },
      })
      .catch(() => {});
  };

  // Rehydrate the active authorization from durable state. Called once at
  // construction: a parked checkpoint is answered while this container does not
  // exist, so on the resume leg the receipt — or the answered gate that should
  // have produced one — is the ONLY record that the human authorized anything.
  // Minting it here rather than on the raise path is what makes park/resume safe.
  //
  // Authority is resolved from the LATEST checkpoint round: an earlier round's
  // approval cannot speak for a later re-ask, and a later rejection withdraws it.
  //
  // An EXISTING receipt is re-checked against the gate it names before it is
  // allowed to stamp anything: same digest, and a gate that still records a human.
  // Refusing is safe — the completion ladder then reports the authorization as
  // missing, which the human can waive or override at the gate, so a refusal is
  // never a dead end.
  const rehydrateAuthorizations = async () => {
    if (!policy) return null;
    for (const [checkpoint, spec] of Object.entries(CHECKPOINTS)) {
      const { latest } = await latestCheckpointGate(checkpoint);
      const latestLabel = latest ? chosenLabel(latest) : '';
      const round = latest ? checkpointRoundOf(checkpoint, latest) : 0;
      const existing = await store
        .getReceipt(executionId, {
          kind: spec.receiptKind,
          stageInstanceId,
          attempt,
          unitSlug,
          ordinal: revisionOrdinal,
          round,
        })
        .catch(() => null);
      if (existing) {
        // A recorded rejection is a decision, not a missing one: it authorizes
        // nothing and no earlier round can be revived behind it.
        if (existing.detail?.decision === 'changes-requested') continue;
        // Only the summary confirmation mints the stamp this bridge applies, so it
        // is the only receipt whose provenance this code can act on. A plan-approval
        // receipt is judged by the completion ladder's commit-lineage rule from the
        // row itself; refusing it here would emit a signal nothing enforces.
        if (spec.receiptKind !== 'summary-confirmation') continue;
        const source = existing.humanTaskId
          ? await store.getHumanTask(executionId, existing.humanTaskId).catch(() => null)
          : null;
        const refusal = !source
          ? `receipt ${existing.sk} names no readable gate row`
          : (authorizationRefusal(source) ??
            (String(source.detail.boundDigest) === String(existing.boundDigest ?? '')
              ? null
              : `receipt ${existing.sk} boundDigest does not match gate ${source.humanTaskId}`));
        if (refusal) {
          await refuseAuthorization({
            checkpoint,
            reason: refusal,
            humanTaskId: existing.humanTaskId ?? null,
          });
          continue;
        }
        // A "Request changes" answered after this confirmation withdrew it.
        if (latest && latest.humanTaskId !== existing.humanTaskId && latestLabel === spec.reject) {
          continue;
        }
        activeAuthorizationId = existing.sk;
        continue;
      }
      if (!latest || latest.status === 'pending') continue;
      if (latestLabel === spec.reject) {
        // The rejection was answered while no container existed, so nothing has
        // recorded the withdrawal yet. Writing it here is what stops an EARLIER
        // round's approval from still satisfying the durable evaluator — and it is
        // written only when there is such an approval and no withdrawal already
        // postdates it, so a resume cannot duplicate the row.
        const withdrawnFrom = await latestReceiptDecidedAt(spec);
        if (withdrawnFrom && !(await withdrawalRecordedSince(spec, withdrawnFrom))) {
          // Best-effort like every other audit write here, but NOT silent: this row
          // is what the durable evaluator reads, so a failure has to be traceable.
          // stderr only — stdout is the StdioServerTransport JSON-RPC stream.
          await store
            .appendEvent({
              executionId,
              type: spec.events.changesRequested,
              stageInstanceId,
              unitSlug,
              sectionIndex,
              actor: latest.answeredByName || latest.answeredBy || 'the human team',
              summary: `${checkpoint} changes requested`,
              detail: { checkpoint, attempt, round },
            })
            .catch((error) => {
              console.error(
                `[mcp-bridge] ${checkpoint} withdrawal not recorded stage=${stageInstanceId} attempt=${attempt} round=${round} err=${error?.message}`,
              );
            });
        }
        continue;
      }
      if (latestLabel !== spec.approve) continue;
      const refusal = authorizationRefusal(latest);
      if (refusal) {
        await refuseAuthorization({
          checkpoint,
          reason: refusal,
          humanTaskId: latest.humanTaskId ?? null,
        });
        continue;
      }
      await recordCheckpointReceipt({
        spec,
        checkpoint,
        task: latest,
        label: spec.approve,
      }).catch(() => {});
    }
    return activeAuthorizationId;
  };
  // ONE rehydration per container: it is started at construction and every caller
  // awaits that same promise. Running it twice in one process would re-read the same
  // durable state and could append the withdrawal row below a second time.
  const rehydrated = rehydrateAuthorizations().catch(() => null);

  // Raise one checkpoint. Everything but the payload is identical to ask_question:
  // same gate kind, same park/poll, same resume path.
  const raiseCheckpoint = async ({ checkpoint, boundTo, prompt }) => {
    const spec = CHECKPOINTS[checkpoint];
    if (!spec) throw new Error(`unknown checkpoint "${checkpoint}"`);
    await rehydrated;
    const { latest, nextRound } = await latestCheckpointGate(checkpoint);
    const existingPending = latest?.status === 'pending' ? latest : null;
    if (!existingPending && nextRound >= CHECKPOINT_MAX_ROUNDS) {
      throw new Error(
        `${checkpoint} has already been raised ${CHECKPOINT_MAX_ROUNDS} times for this ` +
          'attempt; stop calling it and finish the stage so the human can decide at the gate.',
      );
    }
    const boundDigest = sha256(
      canonicalJson({ stageInstanceId, attempt, unitSlug, checkpoint, ...boundTo }),
    );
    const humanTaskId = existingPending?.humanTaskId ?? checkpointTaskId(checkpoint, nextRound);
    let reusedPending = Boolean(existingPending);
    const pendingDigest = existingPending?.detail?.boundDigest;
    if (existingPending && pendingDigest !== boundDigest) {
      throw new Error(
        `${checkpoint} already has a pending gate for different content; wait for its answer before raising it again.`,
      );
    }
    // What the digest DOES: it records, on the gate row, a fingerprint of the exact
    // content this question showed. `rehydrateAuthorizations` checks the receipt it
    // minted still matches that row, so a receipt cannot be re-pointed at a
    // different decision. It does NOT (yet) prove the bytes a later write recorded
    // are the bytes the human saw — that comparison belongs to the completion
    // ladder's lineage rule, which matches artifact stamps against the
    // authorization, not against this digest.
    if (!existingPending) {
      const questions = [
        {
          text: `${prompt}\n\n${spec.question}`,
          type: 'single',
          options: [{ label: spec.approve }, { label: spec.reject }],
        },
      ];
      try {
        await store.createHumanTask({
          executionId,
          stageInstanceId,
          unitSlug,
          sectionIndex,
          kind: 'question',
          questions: JSON.stringify(questions),
          detail: { checkpoint, boundDigest },
          humanTaskId,
        });
      } catch (error) {
        if (error?.name !== 'ConditionalCheckFailedException') throw error;
        const racedGate = await store.getHumanTask(executionId, humanTaskId).catch(() => null);
        if (racedGate?.status !== 'pending') throw error;
        if (racedGate.detail?.boundDigest !== boundDigest) {
          throw new Error(
            `${checkpoint} already has a pending gate for different content; wait for its answer before raising it again.`,
            { cause: error },
          );
        }
        reusedPending = true;
      }
      if (!reusedPending) {
        await mirrorQuestion(humanTaskId, JSON.stringify(questions));
        await store.appendEvent({
          executionId,
          type: spec.events.requested,
          stageInstanceId,
          unitSlug,
          sectionIndex,
          actor: stageInstanceId ?? 'agent',
          summary: `Agent raised the ${checkpoint} checkpoint`,
          detail: { checkpoint, boundDigest, attempt },
        });
        await broadcast({
          action: 'agent.question',
          executionId,
          intentId,
          stageInstanceId,
          unitSlug,
          sectionIndex,
          humanTaskId,
          questions,
        });
      }
    }

    const outcome = await parkAndPoll({
      humanTaskId,
      parkedMessage:
        `The ${checkpoint} checkpoint is parked. STOP NOW — end your turn with no further ` +
        'tool calls; you will be resumed with the decision.',
    });
    if (outcome.parked) return outcome;
    const task = await store.getHumanTask(executionId, humanTaskId);
    return resolveCheckpointAnswer({ spec, checkpoint, task: task ?? { humanTaskId } });
  };

  const confirmSummary = ({ summary, decisions = [] }) =>
    raiseCheckpoint({
      checkpoint: 'summary-confirmation',
      boundTo: { summary, decisions },
      prompt: [
        summary,
        ...(decisions.length
          ? ['', 'Decisions I am about to commit:', ...decisions.map((item) => `- ${item}`)]
          : []),
      ].join('\n'),
    });

  const requestPlanApproval = ({ plan, testInstructions }) =>
    raiseCheckpoint({
      checkpoint: 'plan-approval',
      boundTo: { plan, testInstructions },
      prompt: [plan, '', 'How to test this once it is built:', testInstructions].join('\n'),
    });

  // Record that an artifact was written, and under whose authorization. A write
  // with NO stamp is treated by the completion ladder exactly like an unauthorized
  // one, so this is evidence, not decoration — but it must never fail the tool
  // call, because the artifact IS already written.
  const stampArtifact = async ({ artifactId, artifactType }) => {
    if (!policy) return null;
    await rehydrated;
    const row = await store
      .appendEvent({
        executionId,
        type: 'v2.artifact.stamped',
        stageInstanceId,
        unitSlug,
        sectionIndex,
        actor: stageInstanceId ?? 'agent',
        summary: `Artifact ${artifactType ?? artifactId} written ${
          activeAuthorizationId ? 'under recorded authorization' : 'with no recorded authorization'
        }`,
        detail: {
          artifactId,
          artifactType: artifactType ?? null,
          authorizationId: activeAuthorizationId ?? null,
        },
      })
      .catch(() => null);
    return row ? { eventId: row.eventId } : null;
  };

  // Stream a unit of agent output to the UI and persist it for reload.
  const sendOutput = async ({ content, kind = 'text' }) => {
    const row = await store.appendOutput({
      executionId,
      stageInstanceId,
      unitSlug,
      sectionIndex,
      kind,
      content,
    });
    await broadcast({
      action: 'agent.output',
      executionId,
      intentId,
      stageInstanceId,
      unitSlug,
      sectionIndex,
      seq: row.seq,
      kind,
      content,
      timestamp: row.timestamp,
    });
    return { seq: row.seq, kind };
  };

  const recordProjectType = async ({ projectType }) => {
    if (stageId !== 'workspace-detection') {
      throw new Error('record_project_type is available only during workspace-detection');
    }
    if (projectType !== 'greenfield' && projectType !== 'brownfield') {
      throw new Error('projectType must be greenfield or brownfield');
    }
    await store.updateExecution({ executionId, projectType });
    await store.appendEvent({
      executionId,
      type: 'v2.workspace.classified',
      stageInstanceId,
      actor: stageInstanceId ?? 'agent',
      summary: `Workspace classified as ${projectType}`,
    });
    await broadcast({
      action: 'agent.note',
      executionId,
      intentId,
      stageInstanceId,
      noteType: 'v2.workspace.classified',
      summary: `Workspace classified as ${projectType}`,
    });
    return { projectType };
  };

  // describe_changes: the agent's Conventional Commits description of what this
  // stage changed, kept on the stage row for the engine's next commit message.
  // The latest call wins.
  const describeChanges = async (args) => {
    if (!stageInstanceId) throw new Error('describe_changes is available only in a stage');
    const description = {
      ...normaliseChangeDescription(args),
      descriptionId: ids(),
      ...(unitSlug ? { unitSlug } : {}),
    };
    await store.setCommitDescription({ executionId, stageInstanceId, description });
    const header = `${description.type}${description.scope ? `(${description.scope})` : ''}${
      description.breaking ? '!' : ''
    }: ${description.summary}`;
    await store.appendEvent({
      executionId,
      type: 'v2.commit.described',
      stageInstanceId,
      unitSlug,
      sectionIndex,
      actor: stageInstanceId,
      summary: `Changes described as ${header}`,
    });
    const { descriptionId: _id, ...recorded } = description;
    return recorded;
  };

  // Append a process/audit note and broadcast it live (progress feed).
  //
  // `loopBackRecommended` is the ONE structured field on this tool: a
  // build-and-test agent that finds a code defect it must not fix itself says so
  // here, and the platform writes the reason onto this stage's own row, where the
  // orchestrator's validation gate reads it (and clears it). Honoured only when
  // the pinned release has a construction loop-back; any other run records the
  // plain note, which is what keeps its timeline byte-identical. A failed write
  // fails the tool call, so the agent never believes a lost recommendation was
  // recorded.
  const emitStageNote = async ({ summary, type = 'v2.stage.note', loopBackRecommended = null }) => {
    const reason =
      policy?.loopBack === 'human-offered'
        ? String(loopBackRecommended ?? '')
            .trim()
            .slice(0, 300)
        : '';
    if (reason) await store.setLoopBackRecommendation({ executionId, stageInstanceId, reason });
    const row = await store.appendEvent({
      executionId,
      type,
      stageInstanceId,
      unitSlug,
      sectionIndex,
      actor: stageInstanceId ?? 'agent',
      summary,
    });
    await broadcast({
      action: 'agent.note',
      executionId,
      intentId,
      stageInstanceId,
      unitSlug,
      sectionIndex,
      eventId: row.eventId,
      noteType: type,
      summary,
    });
    return { eventId: row.eventId, ...(reason ? { loopBackRecommended: true } : {}) };
  };

  const submitReview = async ({
    reviewer,
    verdict,
    findings = '',
    round = 0,
    crossUnitFindings = '',
  }) => {
    const normalized = String(verdict ?? '')
      .trim()
      .toUpperCase();
    if (normalized !== 'READY' && normalized !== 'NOT-READY') {
      throw new Error('submit_review verdict must be READY or NOT-READY');
    }
    // Findings owned by other units (unit-lane reviewers only): recorded and
    // shown to the human, never counted towards the verdict or sent to the
    // author. Ignored when the scope doesn't offer them.
    const crossUnit = scope.crossUnitFindings ? String(crossUnitFindings ?? '').trim() : '';
    const result = normalized === 'READY' ? 'PASS' : 'FAIL';
    // Identity: the TRUSTED scope identity (set by run-stage, upstream §12a's
    // identity marker enforced server-side) wins over the agent's self-report —
    // a hallucinated or omitted `reviewer` arg can no longer detach the verdict
    // row from the reviewer round that ran (latestReviewerVerdict matches on
    // sensorId `reviewer:<agent>`). The self-report is still recorded, and a
    // mismatch is flagged, so prompt-contract drift stays visible in the audit
    // trail instead of silently disappearing.
    const identity = reviewerAgent || reviewer || 'unknown';
    const reported = reviewer ?? null;
    const identityMismatch = Boolean(reviewerAgent && reported && reported !== reviewerAgent);
    const row = await store.recordSensorRun({
      executionId,
      stageInstanceId,
      unitSlug,
      sectionIndex,
      sensorId: `reviewer:${identity}`,
      kind: 'reviewer',
      severity: 'advisory',
      result,
      held: false,
      detail: {
        verdict: normalized,
        findings,
        round,
        reviewer: identity,
        ...(identityMismatch ? { reportedReviewer: reported, identityMismatch: true } : {}),
        ...(crossUnit ? { crossUnitFindings: crossUnit } : {}),
      },
    });
    await store
      .appendEvent({
        executionId,
        type: normalized === 'READY' ? 'v2.review.ready' : 'v2.review.not_ready',
        stageInstanceId,
        unitSlug,
        sectionIndex,
        actor: identity,
        summary: `Reviewer ${identity} returned ${normalized}${findings ? `: ${String(findings).slice(0, 240)}` : ''}`,
      })
      .catch(() => {});
    await broadcast({
      action: 'agent.note',
      executionId,
      intentId,
      stageInstanceId,
      unitSlug,
      sectionIndex,
      noteType: normalized === 'READY' ? 'v2.review.ready' : 'v2.review.not_ready',
      summary: `Reviewer ${identity} returned ${normalized}`,
    });
    if (crossUnit) {
      const summary = `Reviewer ${identity} recorded findings for other units (not counted towards ${normalized}): ${crossUnit.slice(0, 4000)}`;
      await store
        .appendEvent({
          executionId,
          type: 'v2.review.cross_unit',
          stageInstanceId,
          unitSlug,
          sectionIndex,
          actor: identity,
          summary,
        })
        .catch(() => {});
      await broadcast({
        action: 'agent.note',
        executionId,
        intentId,
        stageInstanceId,
        unitSlug,
        sectionIndex,
        noteType: 'v2.review.cross_unit',
        summary: `Reviewer ${identity} recorded findings for other units`,
      });
    }
    return { sensorRunId: row.sensorRunId, verdict: normalized };
  };

  const recordGraphRead = async ({ tool, bytes = 0, resultCount = null, args = {} }) => {
    if (!store.recordGraphRead) return null;
    return store.recordGraphRead({
      executionId,
      stageInstanceId,
      unitSlug,
      sectionIndex,
      tool,
      bytes,
      resultCount,
      args,
    });
  };

  return {
    askQuestion,
    confirmSummary,
    requestPlanApproval,
    stampArtifact,
    stampsArtifacts: () => Boolean(policy),
    rehydrateAuthorizations: () => rehydrated,
    activeAuthorizationId: () => activeAuthorizationId,
    sendOutput,
    recordProjectType,
    describeChanges,
    emitStageNote,
    recordGraphRead,
    submitReview,
  };
};
