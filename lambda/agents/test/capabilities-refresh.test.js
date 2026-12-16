import { describe, expect, it, vi } from 'vitest';
import { InvokeCommand } from '@aws-sdk/client-lambda';
import {
  REFRESH_CAPABILITIES_ACTION,
  requestCapabilitiesRefresh,
} from '../capabilities-refresh.js';

const sent = (lambda) => {
  const [command] = lambda.send.mock.calls.at(-1);
  expect(command).toBeInstanceOf(InvokeCommand);
  return { ...command.input, Payload: JSON.parse(Buffer.from(command.input.Payload).toString()) };
};

describe('the refresh-capabilities event', () => {
  it('is queued as an invocation of its own that nothing waits for', async () => {
    const lambda = { send: vi.fn().mockResolvedValue({ StatusCode: 202 }) };

    await requestCapabilitiesRefresh(lambda, 'agents-fn', { projectId: 'p-1', userId: 'u-1' });

    expect(lambda.send).toHaveBeenCalledOnce();
    expect(sent(lambda)).toEqual({
      FunctionName: 'agents-fn',
      InvocationType: 'Event',
      Payload: { action: REFRESH_CAPABILITIES_ACTION, projectId: 'p-1', userId: 'u-1' },
    });
  });

  it('names the platform when no scope is given', async () => {
    const lambda = { send: vi.fn().mockResolvedValue({ StatusCode: 202 }) };

    await requestCapabilitiesRefresh(lambda, 'agents-fn');

    expect(sent(lambda).Payload).toEqual({ action: 'refresh-capabilities' });
  });

  it('reports an invocation that was not accepted to its caller', async () => {
    const lambda = { send: vi.fn().mockRejectedValue(new Error('AccessDenied')) };

    await expect(requestCapabilitiesRefresh(lambda, 'agents-fn')).rejects.toThrow('AccessDenied');
  });
});
