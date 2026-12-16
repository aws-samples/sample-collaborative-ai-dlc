// The `refresh-capabilities` event of the agents function.
//
// The agents function stores what a runtime can run with a set of credentials
// (capabilities-store.js) under a key made of the revisions of its inputs. It
// sends itself this event for a stored discovery that is due and after a
// credential was saved, and a deployment sends it for a new runtime version,
// so the discovery under the new key is made before the first reader asks for
// it. Nothing depends on the event for correctness: a discovery that was not
// made in advance is made by the first request.
//
// The event names whose discovery to read, by identifier only. The function
// resolves the runtime, the credentials and the key itself.
//
//   {}                    the platform's credentials on the core runtime
//   { userId }            a user's effective credentials on the core runtime
//   { projectId }         a space's effective credentials on its runtime
//   { projectId, userId } a member's effective credentials on a space's runtime;
//                         for a user who is not a member, the space's
//   { ..., defer: true }  only queue the read and answer at once (deployments)
//
// Lambda does not retry the event (terraform: aws_lambda_function_event_invoke_config
// "agents"): a read that timed out would open a runtime session per attempt.
import { InvokeCommand } from '@aws-sdk/client-lambda';

export const REFRESH_CAPABILITIES_ACTION = 'refresh-capabilities';

// Queue one read as an invocation of its own; resolves once it is accepted.
export const requestCapabilitiesRefresh = (lambda, functionName, scope = {}) =>
  lambda.send(
    new InvokeCommand({
      FunctionName: functionName,
      InvocationType: 'Event',
      Payload: Buffer.from(JSON.stringify({ action: REFRESH_CAPABILITIES_ACTION, ...scope })),
    }),
  );

export default { REFRESH_CAPABILITIES_ACTION, requestCapabilitiesRefresh };
