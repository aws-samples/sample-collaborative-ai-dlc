// The stage callback senders retry transient Lambda API failures, but a
// callback that expired, was closed, or does not exist, or a request Lambda
// rejects as invalid, cannot be delivered by any retry: they must stop after
// the first answer.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mockClient } from 'aws-sdk-client-mock';
import {
  CallbackTimeoutException,
  InvalidParameterValueException,
  LambdaClient,
  ResourceNotFoundException,
  SendDurableExecutionCallbackHeartbeatCommand,
  SendDurableExecutionCallbackSuccessCommand,
  TooManyRequestsException,
} from '@aws-sdk/client-lambda';
import { sendStageCallbackHeartbeat, sendStageCallbackSuccess } from '../clients.js';

const lambdaError = (ErrorClass, message) => new ErrorClass({ message, $metadata: {} });

let lambdaMock;
let sleep;

beforeEach(() => {
  lambdaMock = mockClient(LambdaClient);
  sleep = vi.fn(async () => {});
});

afterEach(() => {
  lambdaMock.restore();
});

describe('sendStageCallbackSuccess', () => {
  it('stops after one send when the callback timed out', async () => {
    lambdaMock
      .on(SendDurableExecutionCallbackSuccessCommand)
      .rejects(lambdaError(CallbackTimeoutException, 'Callback timed out'));

    const sent = await sendStageCallbackSuccess('cb-1', { ok: true }, { sleep });

    expect(sent).toEqual({ delivered: false, isPermanent: true, error: 'Callback timed out' });
    expect(lambdaMock.commandCalls(SendDurableExecutionCallbackSuccessCommand)).toHaveLength(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('stops after one send when Lambda rejects the request as invalid', async () => {
    lambdaMock
      .on(SendDurableExecutionCallbackSuccessCommand)
      .rejects(lambdaError(InvalidParameterValueException, 'Result is too large'));

    const sent = await sendStageCallbackSuccess('cb-1', { ok: true }, { sleep });

    expect(sent).toEqual({ delivered: false, isPermanent: true, error: 'Result is too large' });
    expect(lambdaMock.commandCalls(SendDurableExecutionCallbackSuccessCommand)).toHaveLength(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('retries a throttled send until it is delivered', async () => {
    lambdaMock
      .on(SendDurableExecutionCallbackSuccessCommand)
      .rejectsOnce(lambdaError(TooManyRequestsException, 'Rate exceeded'))
      .resolves({});

    const sent = await sendStageCallbackSuccess('cb-1', { ok: true }, { sleep });

    expect(sent).toEqual({ delivered: true });
    expect(lambdaMock.commandCalls(SendDurableExecutionCallbackSuccessCommand)).toHaveLength(2);
    expect(sleep).toHaveBeenCalledTimes(1);
  });
});

describe('sendStageCallbackHeartbeat', () => {
  it('stops after one heartbeat when the callback does not exist', async () => {
    lambdaMock
      .on(SendDurableExecutionCallbackHeartbeatCommand)
      .rejects(lambdaError(ResourceNotFoundException, 'Callback not found'));

    const sent = await sendStageCallbackHeartbeat('cb-1', { sleep });

    expect(sent).toEqual({ delivered: false, isPermanent: true, error: 'Callback not found' });
    expect(lambdaMock.commandCalls(SendDurableExecutionCallbackHeartbeatCommand)).toHaveLength(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('retries a throttled heartbeat on every attempt', async () => {
    lambdaMock
      .on(SendDurableExecutionCallbackHeartbeatCommand)
      .rejects(lambdaError(TooManyRequestsException, 'Rate exceeded'));

    const sent = await sendStageCallbackHeartbeat('cb-1', { sleep });

    expect(sent).toEqual({ delivered: false, error: 'Rate exceeded' });
    expect(lambdaMock.commandCalls(SendDurableExecutionCallbackHeartbeatCommand)).toHaveLength(3);
  });
});
