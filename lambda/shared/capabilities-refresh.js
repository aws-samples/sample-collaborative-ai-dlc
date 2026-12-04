// The `refresh-capabilities` event of the agents function.
//
// The agents function stores what a runtime can run with a set of credentials
// (lambda/agents/capabilities-store.js) under a key made of the revisions of
// its inputs. A writer of one of those inputs sends this event after its
// change, so the discovery under the new key is made before the first reader
// asks for it. Nothing depends on the event for correctness: a discovery that
// was not made in advance is made by the first request.
//
//   {}                  the platform's credentials on the core runtime
//   { environmentId }   the platform's credentials on a published environment
//   { userId }          a user's effective credentials on the core runtime
//   { projectId, userId } a member's effective credentials on a space's runtime
//   { ..., defer: true }  only queue the read and answer at once (deployments)
import { InvokeCommand } from '@aws-sdk/client-lambda';

export const REFRESH_CAPABILITIES_ACTION = 'refresh-capabilities';

// Queue one read as an invocation of its own; resolves once it is accepted.
export const requestCapabilitiesRefresh = (lambda, functionName, request = {}) =>
  lambda.send(
    new InvokeCommand({
      FunctionName: functionName,
      InvocationType: 'Event',
      Payload: Buffer.from(JSON.stringify({ action: REFRESH_CAPABILITIES_ACTION, ...request })),
    }),
  );

export default { REFRESH_CAPABILITIES_ACTION, requestCapabilitiesRefresh };
