// Answers to a gate from Slack. The intents service gives the form of a gate
// and takes the answer (lambda/intents/slack-gates.js).
import {
  SLACK_GATE_ACTION,
  SLACK_GATE_SOURCE,
  readSlackGateView,
  slackGateNotice,
  slackGateTarget,
  slackGateView,
} from '../shared/slack/gate-form.js';
import { FAILED, NOT_LINKED, acknowledged, inputErrors } from './responses.js';

const SETTLED = 'This is settled already: somebody answered it, or the run was stopped.';
const IN_PLATFORM = 'Answer this one in AI-DLC: it needs what the page of the gate shows.';
const ANSWER_ATTEMPTS = 3;
const ANSWER_RETRY_MS = 1500;
const FAILURES = {
  403: 'You may not decide on this gate.',
  404: 'This gate no longer exists.',
  409: SETTLED,
};
const CODE_FAILURES = {
  gate_answer_conflict: 'The run was busy. Send your answer again.',
  quorum_edit_active: 'A document is being edited by Quorum. Send your answer again afterwards.',
  durable_execution_expired: 'The run had expired. Restart it in AI-DLC.',
  // The answer is stored; only the run did not continue.
  durable_callback_resume_failed:
    'It is recorded, but the run did not continue. Resume it in AI-DLC.',
};

const parseBody = (response) => {
  try {
    return JSON.parse(response.body);
  } catch {
    return {};
  }
};
const failureOf = ({ statusCode }, { code }) =>
  CODE_FAILURES[code] ?? FAILURES[statusCode] ?? FAILED;

const requestOf = ({ userId, projectId, intentId, humanTaskId }) => ({
  source: SLACK_GATE_SOURCE,
  userId,
  projectId,
  intentId,
  humanTaskId,
});
const idsOf = ({ projectId, intentId, humanTaskId }) => ({ projectId, intentId, humanTaskId });

// `callIntents(request)` resolves to the response of the intents service.
export const createGates = ({ slack, callIntents, runLater, logger, pause }) => {
  // The form is read from the gate as it is now, which can take longer than
  // the three seconds Slack gives. So a placeholder opens first, and a later
  // invocation puts the form in it.
  const open = async ({ payload, account, metadata }) => {
    if (!account) {
      await slack.openView(payload.trigger_id, slackGateNotice(NOT_LINKED));
      return acknowledged;
    }
    const { viewId } = await slack.openView(payload.trigger_id, slackGateNotice('Loading…'));
    await runLater({ ...metadata, work: 'gateForm', viewId });
    return acknowledged;
  };

  const viewOf = async ({ work: _work, viewId: _viewId, ...metadata }) => {
    const response = await callIntents({ ...requestOf(metadata), action: 'form' });
    const body = parseBody(response);
    if (response.statusCode !== 200) return slackGateNotice(failureOf(response, body));
    if (body.settled) return slackGateNotice(SETTLED);
    return body.form ? slackGateView({ form: body.form, metadata }) : slackGateNotice(IN_PLATFORM);
  };

  const showForm = async (work) => {
    let view;
    try {
      view = await viewOf(work);
    } catch (error) {
      logger.error('Slack gate form not loaded', {
        event: 'SlackGateFormFailed',
        ...idsOf(work),
        errorName: error?.name,
      });
      view = slackGateNotice(FAILED);
    }
    await slack.updateView(work.viewId, view);
  };

  const submit = async ({ payload, metadata, account }) => {
    const { filled, errors } = readSlackGateView(metadata, payload.view.state);
    if (errors) return inputErrors(errors);
    if (!account) {
      const [block] = Object.keys(payload.view.state.values);
      return inputErrors({ [block]: NOT_LINKED });
    }
    await runLater({
      ...metadata,
      work: 'gateAnswer',
      slackUserId: payload.user.id,
      displayName: account.displayName,
      filled,
    });
    return acknowledged;
  };

  const answer = async (request) => {
    for (let attempt = 1; ; attempt += 1) {
      const response = await callIntents(request);
      const body = parseBody(response);
      // Nothing was stored: the same answer can be sent again.
      if (body.code !== 'gate_answer_conflict' || attempt === ANSWER_ATTEMPTS)
        return { response, body };
      await pause(ANSWER_RETRY_MS);
    }
  };

  const deliver = async (work) => {
    const { displayName, filled } = work;
    let failure;
    try {
      const { response, body } = await answer({
        ...requestOf(work),
        action: 'answer',
        displayName,
        filled,
      });
      if (response.statusCode !== 200) {
        failure = failureOf(response, body);
        logger.warn('Slack gate answer refused', {
          event: 'SlackGateAnswerRefused',
          ...idsOf(work),
          statusCode: response.statusCode,
          code: body.code,
        });
      }
    } catch (error) {
      failure = FAILED;
      logger.error('Slack gate answer failed', {
        event: 'SlackGateAnswerFailed',
        ...idsOf(work),
        errorName: error?.name,
      });
    }
    // What was written comes back with a failure, so that it is not lost.
    const written = [filled.feedback, ...(filled.answers ?? []).map(({ freeText }) => freeText)];
    await slack.report(
      work,
      failure
        ? [`⚠️ Your answer did not go through. ${failure}`, ...written]
        : ['✅ Your answer is recorded.'],
    );
  };

  return {
    action: SLACK_GATE_ACTION,
    target: slackGateTarget,
    open,
    submit,
    work: { gateForm: showForm, gateAnswer: deliver },
  };
};
