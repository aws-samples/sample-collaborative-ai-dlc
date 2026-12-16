import { describe, expect, it, vi } from 'vitest';
import { createRegistryTester } from '../package-registry-test.js';

const ARN = 'arn:aws:bedrock-agentcore:eu-west-1:111111111111:runtime/core';
const TOKEN = 'registry-token-value';

const entry = (overrides = {}) => ({
  key: 'a',
  name: 'Corp npm',
  family: 'npm',
  url: 'https://nexus.example.com/repository/npm',
  auth: { kind: 'token', username: null },
  secret: TOKEN,
  caPem: null,
  ...overrides,
});

const answer = (body) => ({
  response: {
    transformToString: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  },
});

// A runtime client whose invocation is `invoke`; stopping the session succeeds.
const client = (invoke) => ({
  send: vi.fn(async (command, options) =>
    command.constructor.name === 'InvokeAgentRuntimeCommand' ? invoke(command, options) : {},
  ),
});

const tester = (runtimeClient, overrides = {}) => {
  const logger = { info: vi.fn() };
  return {
    logger,
    ...createRegistryTester({ runtimeClient, runtimeArn: () => ARN, logger, ...overrides }),
  };
};

const invocations = (runtimeClient) =>
  runtimeClient.send.mock.calls
    .map(([command]) => command)
    .filter((command) => command.constructor.name === 'InvokeAgentRuntimeCommand');

describe('registry tester', () => {
  it('tests all registries in one invocation of the core runtime', async () => {
    const runtimeClient = client(async () =>
      answer({
        ok: true,
        results: [
          { key: 'a', category: 'passed', durationMs: 40 },
          {
            key: 'b',
            category: 'unexpected_answer',
            redirectHost: 'login.example.org',
            durationMs: 7,
          },
        ],
      }),
    );
    const { testRegistries } = tester(runtimeClient);

    const results = await testRegistries(
      [
        entry(),
        entry({
          key: 'b',
          name: 'Corp maven',
          family: 'maven',
          auth: { kind: 'basic', username: 'reader' },
          secret: 'reader-password',
        }),
      ],
      { actor: 'admin@example.com' },
    );

    expect(Object.fromEntries(results)).toEqual({
      a: { category: 'passed', durationMs: 40 },
      b: { category: 'unexpected_answer', redirectHost: 'login.example.org', durationMs: 7 },
    });
    const [command] = invocations(runtimeClient);
    expect(invocations(runtimeClient)).toHaveLength(1);
    expect(command.input.agentRuntimeArn).toBe(ARN);
    expect(JSON.parse(Buffer.from(command.input.payload).toString())).toEqual({
      command: 'verify-registry',
      registries: [
        {
          key: 'a',
          family: 'npm',
          url: 'https://nexus.example.com/repository/npm',
          auth: { kind: 'token', token: TOKEN },
          caPem: null,
        },
        {
          key: 'b',
          family: 'maven',
          url: 'https://nexus.example.com/repository/npm',
          auth: { kind: 'basic', username: 'reader', password: 'reader-password' },
          caPem: null,
        },
      ],
    });
    // The disposable session is stopped after the test.
    expect(
      runtimeClient.send.mock.calls.some(
        ([sent]) => sent.constructor.name === 'StopRuntimeSessionCommand',
      ),
    ).toBe(true);
  });

  it('writes one log entry per test, without the secret', async () => {
    const runtimeClient = client(async () =>
      answer({
        ok: true,
        results: [{ key: 'a', category: 'credentials_rejected', durationMs: 5 }],
      }),
    );
    const { testRegistries, logger } = tester(runtimeClient);

    const results = await testRegistries([entry()], { actor: 'admin@example.com' });

    expect(logger.info).toHaveBeenCalledTimes(1);
    expect(logger.info).toHaveBeenCalledWith('Package registry connection test', {
      registryName: 'Corp npm',
      registryHost: 'nexus.example.com',
      category: 'credentials_rejected',
      durationMs: 5,
      actor: 'admin@example.com',
    });
    expect(JSON.stringify(logger.info.mock.calls)).not.toContain(TOKEN);
    expect(JSON.stringify([...results])).not.toContain(TOKEN);
  });

  it('reports a runtime that does not know the command as too old', async () => {
    const rejecting = client(async () => {
      throw Object.assign(new Error('Received error (400) from runtime'), {
        name: 'RuntimeClientError',
      });
    });
    const answering = client(async () => answer({ error: 'unknown command "verify-registry"' }));

    for (const runtimeClient of [rejecting, answering]) {
      const results = await tester(runtimeClient).testRegistries([entry()]);
      expect(results.get('a')).toMatchObject({ category: 'not_run', reason: 'runtime_too_old' });
    }
  });

  it('reports a runtime that does not answer in time as timed out', async () => {
    const runtimeClient = client(
      (_command, { abortSignal }) =>
        new Promise((_resolve, reject) => {
          abortSignal.addEventListener('abort', () =>
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' })),
          );
        }),
    );
    const { testRegistries, logger } = tester(runtimeClient, { timeoutMs: 20 });

    const results = await testRegistries([entry()]);

    expect(results.get('a')).toMatchObject({ category: 'not_run', reason: 'timed_out' });
    expect(logger.info.mock.calls[0][1]).toMatchObject({ reason: 'timed_out' });
  });

  it.each([
    ['the invocation fails', async () => Promise.reject(new Error('ThrottlingException'))],
    ['the answer is not JSON', async () => answer('<html>bad gateway</html>')],
    [
      'the runtime rejects the payload',
      async () => answer({ ok: false, errorCode: 'VALIDATION_ERROR' }),
    ],
    ['the answer names no registry', async () => answer({ ok: true, results: [] })],
    [
      'the answer holds an unknown category',
      async () => answer({ ok: true, results: [{ key: 'a', category: 'fine', durationMs: 1 }] }),
    ],
  ])('reports the runtime as unavailable when %s', async (_label, invoke) => {
    const results = await tester(client(invoke)).testRegistries([entry()]);

    expect(results.get('a')).toMatchObject({ category: 'not_run', reason: 'runtime_unavailable' });
  });

  it('does not call a runtime that is not configured', async () => {
    const runtimeClient = client(async () => answer({ ok: true, results: [] }));
    const { testRegistries } = tester(runtimeClient, { runtimeArn: () => '' });

    const results = await testRegistries([entry()]);

    expect(results.get('a')).toMatchObject({ category: 'not_run', reason: 'runtime_unavailable' });
    expect(runtimeClient.send).not.toHaveBeenCalled();
  });

  it('tests nothing for an empty list and refuses more than 10 registries', async () => {
    const runtimeClient = client(async () => answer({ ok: true, results: [] }));
    const { testRegistries } = tester(runtimeClient);
    const eleven = Array.from({ length: 11 }, (_, index) => entry({ key: `k${index}` }));

    expect((await testRegistries([])).size).toBe(0);
    await expect(testRegistries(eleven)).rejects.toThrow('At most 10 registries');
    expect(runtimeClient.send).not.toHaveBeenCalled();
  });
});
