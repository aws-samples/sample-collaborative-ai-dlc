import { overridableFindings } from './gate-preconditions.js';
import { LOOP_BACK_OPTION } from './stage-loopback.js';
import { GRANT_AUTONOMY_OPTION } from './construction-autonomy.js';

// Hosts share decisions, not replay SDK contexts. No I/O, clocks or identifiers.
export const buildGateOptions = ({
  findings = [],
  loopBackOffered = false,
  autonomyGrantOffered = false,
} = {}) => {
  const blocking = findings.filter((item) => item.severity === 'blocking');
  const everyBlockOverridable = blocking.every((item) => item.overridable);
  const blocked = blocking.length > 0;
  return [
    ...(blocking.length === 0
      ? ['approve', 'request-changes']
      : everyBlockOverridable && overridableFindings(findings).length > 0
        ? ['request-changes', 'override-and-approve']
        : ['request-changes']),
    ...(loopBackOffered ? [LOOP_BACK_OPTION] : []),
    ...(autonomyGrantOffered && !blocked ? [GRANT_AUTONOMY_OPTION] : []),
  ];
};

export const livePayloadFor = (type, summary) => {
  if (type.startsWith('v2.workspace.')) {
    return {
      action: 'agent.workspace',
      state: type === 'v2.workspace.initialized' ? 'INITIALIZED' : 'INITIALIZING',
      summary,
    };
  }
  if (type === 'v2.execution.failed')
    return { action: 'agent.execution', status: 'FAILED', summary };
  if (type === 'v2.execution.succeeded')
    return { action: 'agent.execution', status: 'SUCCEEDED', summary };
  if (type.startsWith('v2.unit.')) return { action: 'agent.unit', noteType: type, summary };
  if (type.startsWith('v2.unit_pr.')) return { action: 'agent.unit-pr', noteType: type, summary };
  if (type.startsWith('v2.feedback.')) return { action: 'agent.feedback', noteType: type, summary };
  return { action: 'agent.note', noteType: type, summary };
};
