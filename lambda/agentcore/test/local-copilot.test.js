import { describe, expect, it, vi } from 'vitest';
import {
  assertLocalCopilotEnvironment,
  copilotDriver,
  createCopilotOutputSink,
  localCopilotDependencies,
  manualCopilotAnswer,
  taskCopilotDependencies,
} from './local-copilot.js';
import { getDriver, selectCli } from '../cli/drivers.js';
import { childEnvironment } from '../cli/environment.js';
import { isolatedEnvironment } from '../../../scripts/copilot-agent-e2e.mjs';

const sessionId = '93a1ed65-2e92-46f6-9246-3fce7bf93915';

describe('local-only Copilot driver', () => {
  it('real tasks use only scoped workspace MCP tools, with no write tool before approval', () => {
    const input = { prompt: 'Goal', mcpConfigPath: '/control/.aidlc/mcp.json' };
    const planning = taskCopilotDependencies({ taskFile: '/control/task.json', writable: false })
      .getDriver('copilot')
      .buildInvocation(input);
    const implementing = taskCopilotDependencies({ taskFile: '/control/task.json', writable: true })
      .getDriver('copilot')
      .buildResumeInvocation({ ...input, sessionId, answerMessage: 'Approve plan' });
    expect(planning.args).toContain('workspace-read_file');
    expect(planning.args).not.toContain('workspace-write_file');
    expect(planning.args).not.toContain('apply_patch');
    expect(planning.args).not.toContain('view');
    expect(implementing.args).toContain('workspace-write_file');
    expect(implementing.args).not.toContain('--allow-all-paths');
    expect(implementing.args).not.toContain('--allow-all-tools');
  });
  it('uses only a browser-submitted answer for the exact pending sample gate', () => {
    const gate = {
      humanTaskId: 'question-1',
      questions: JSON.stringify([
        { text: 'Continue this sample?', type: 'single', options: [{ label: 'Proceed' }] },
      ]),
    };
    expect(manualCopilotAnswer(gate, { humanTaskId: gate.humanTaskId, answer: 'Proceed' })).toEqual(
      { text: 'Continue this sample?', answer: 'Proceed' },
    );
    expect(() => manualCopilotAnswer(gate, undefined)).toThrow(/current sample gate/);
    expect(() => manualCopilotAnswer(gate, { humanTaskId: 'old', answer: 'Proceed' })).toThrow(
      /current sample gate/,
    );
    expect(() =>
      manualCopilotAnswer(gate, { humanTaskId: gate.humanTaskId, answer: 'Other' }),
    ).toThrow(/current sample gate/);
  });
  it('keeps production selection closed while explicitly selecting the proof driver', () => {
    expect(() => getDriver('copilot')).toThrow(/unsupported CLI/);
    expect(selectCli({ requested: 'copilot', availableClis: ['copilot'] })).toBeNull();
    expect(
      localCopilotDependencies.selectCli({ requested: 'copilot', availableClis: ['copilot'] }),
    ).toBe('copilot');
    expect(
      localCopilotDependencies.selectCli({ requested: 'copilot', availableClis: ['claude'] }),
    ).toBeNull();
    expect(() => localCopilotDependencies.getDriver('claude')).toThrow(/cannot fall back/);
  });

  it('reattaches scoped tools on resume without new-session trust or broad permissions', () => {
    const fresh = copilotDriver.buildInvocation({
      prompt: 'fixture only',
      mcpConfigPath: '/work/.aidlc/mcp.json',
    });
    const resumed = copilotDriver.buildResumeInvocation({
      sessionId,
      answerMessage: 'Proceed',
      mcpConfigPath: '/work/.aidlc/new-mcp.json',
    });
    expect(fresh.args).toContain('--trust-folder');
    expect(resumed.args).not.toContain('--trust-folder');
    expect(resumed.args).toContain(`--resume=${sessionId}`);
    expect(resumed.args).toContain('--additional-mcp-config=@/work/.aidlc/new-mcp.json');
    expect(resumed.args).toContain('--allow-tool=aidlc(ask_question)');
    expect(resumed.args).toContain('--deny-tool=shell');
    expect(resumed.args).toContain('--allow-tool=write(/work/agent-output-copilot.txt)');
    expect(resumed.args).not.toContain('--allow-all-tools');
    expect(resumed.args).not.toContain('--allow-all-paths');
    expect(resumed.prompt).toBe('Proceed');
    expect(resumed.promptViaStdin).toBe(true);
    expect(() =>
      copilotDriver.buildResumeInvocation({
        sessionId: 'not-a-session',
        mcpConfigPath: '/work/.aidlc/new-mcp.json',
      }),
    ).toThrow(/session ID/);
  });

  it('does not inherit repository, model or application credentials into the proof', () => {
    const ambient = {
      PATH: '/bin',
      HOME: '/home/example',
      GH_TOKEN: 'repository-credential',
      GITHUB_TOKEN: 'repository-credential',
      COPILOT_GITHUB_TOKEN: 'unselected-credential',
      COPILOT_PROVIDER_BASE_URL: 'https://other-provider.invalid',
      AWS_ACCESS_KEY_ID: 'not-local',
      AWS_SECRET_ACCESS_KEY: 'not-local',
      AWS_SESSION_TOKEN: 'not-local',
      AWS_ENDPOINT_URL_S3: 'https://s3.amazonaws.com',
      AWS_PROFILE: 'production',
      NODE_OPTIONS: '--import=untrusted.mjs',
    };
    const isolated = isolatedEnvironment(ambient);
    expect(isolated.AWS_ACCESS_KEY_ID).toBe('localinert');
    for (const key of [
      'GH_TOKEN',
      'GITHUB_TOKEN',
      'COPILOT_GITHUB_TOKEN',
      'COPILOT_PROVIDER_BASE_URL',
      'AWS_SESSION_TOKEN',
      'AWS_PROFILE',
      'AWS_ENDPOINT_URL_S3',
      'NODE_OPTIONS',
    ]) {
      expect(isolated).not.toHaveProperty(key);
    }
    const child = childEnvironment(copilotDriver.envForAuth(isolated), ambient);
    expect(child.COPILOT_HOME).toBe(isolated.COPILOT_HOME);
    expect(child).not.toHaveProperty('GH_TOKEN');
    expect(child).not.toHaveProperty('COPILOT_GITHUB_TOKEN');
    expect(child).not.toHaveProperty('COPILOT_PROVIDER_BASE_URL');
    expect(child).not.toHaveProperty('AWS_ACCESS_KEY_ID');
  });

  it('rejects cloud endpoints and credential overrides before the harness can use stores', () => {
    const env = {
      ...isolatedEnvironment({}),
      V2_COPILOT_PROOF: '1',
      AWS_ENDPOINT_URL: 'http://127.0.0.1:8000',
      AWS_ENDPOINT_URL_DYNAMODB: 'http://127.0.0.1:8000',
      DYNAMODB_LOCAL_ENDPOINT: 'http://127.0.0.1:8000',
      NEPTUNE_ENDPOINT: '127.0.0.1',
      GREMLIN_PROTOCOL: 'ws',
      GREMLIN_PORT: '8182',
    };
    expect(() => assertLocalCopilotEnvironment(env)).not.toThrow();
    for (const change of [
      { DYNAMODB_LOCAL_ENDPOINT: 'https://dynamodb.us-east-1.amazonaws.com' },
      { AWS_ACCESS_KEY_ID: 'not-local' },
      { AWS_IGNORE_CONFIGURED_ENDPOINT_URLS: 'true' },
      { NEPTUNE_ENDPOINT: 'neptune.amazonaws.com' },
      { AWS_ENDPOINT_URL_S3: 'https://s3.amazonaws.com' },
      { GH_TOKEN: 'repository-credential' },
    ]) {
      expect(() => assertLocalCopilotEnvironment({ ...env, ...change })).toThrow();
    }
  });
});

describe('Copilot JSONL output', () => {
  it('handles split records and does not mistake a requested tool for a completed edit', () => {
    const emit = vi.fn();
    const onSession = vi.fn();
    const onError = vi.fn();
    const sink = createCopilotOutputSink({ emit, onSession, onError });
    const events =
      [
        { type: 'session.start', data: { sessionId } },
        { type: 'session.resume', data: { eventCount: 2, resumeTime: '2026-01-01T00:00:00Z' } },
        {
          type: 'tool.execution_start',
          data: { toolCallId: 'edit-1', toolName: 'create', arguments: { path: 'example.txt' } },
        },
      ]
        .map((event) => JSON.stringify(event))
        .join('\n') + '\n';
    sink.write(events.slice(0, 17));
    sink.write(events.slice(17));
    expect(emit).not.toHaveBeenCalled();
    sink.write(
      JSON.stringify({
        type: 'tool.execution_complete',
        data: { toolCallId: 'edit-1', success: true, result: { content: 'Created file' } },
      }),
    );
    sink.flush();
    expect(onSession).toHaveBeenCalledExactlyOnceWith(sessionId);
    expect(emit).toHaveBeenCalledWith(
      expect.objectContaining({ display: expect.objectContaining({ type: 'edit' }) }),
    );
    expect(onError).not.toHaveBeenCalled();
  });

  it('surfaces failed MCP calls and records measured tokens, not multiplier dollars', () => {
    const onUsage = vi.fn();
    const onError = vi.fn();
    const sink = createCopilotOutputSink({ emit: vi.fn(), onUsage, onError });
    for (const event of [
      {
        type: 'tool.execution_start',
        data: {
          toolCallId: 'mcp-1',
          toolName: 'opaque-tool-name',
          mcpConfigServerName: 'aidlc',
          mcpToolName: 'create_artifact',
        },
      },
      {
        type: 'tool.execution_complete',
        data: {
          toolCallId: 'mcp-1',
          success: false,
          result: { content: 'Not created' },
          error: { message: 'scope denied' },
        },
      },
      {
        type: 'assistant.usage',
        data: {
          model: 'test-model',
          inputTokens: 100,
          cacheReadTokens: 70,
          outputTokens: 4,
          cost: 1,
        },
      },
      { type: 'session.usage_info', data: { currentTokens: 9999 } },
      { type: 'session.shutdown', data: { modelMetrics: {} } },
    ]) {
      sink.write(`${JSON.stringify(event)}\n`);
    }
    sink.flush();
    expect(onError).toHaveBeenCalledWith('scope denied');
    expect(onUsage).toHaveBeenCalledTimes(1);
    expect(onUsage.mock.calls[0][0]).toEqual({
      tokensInput: 30,
      tokensCacheRead: 70,
      tokensOutput: 4,
    });
  });

  it('uses observed CLI result/checkpoint records and subtracts cold-resume totals once', () => {
    let saved;
    const onUsage = vi.fn();
    const onSession = vi.fn();
    const checkpoint = (inputTokens, outputTokens, cacheReadTokens) => ({
      type: 'session.usage_checkpoint',
      data: {
        accountingSnapshot: {
          modelMetrics: {
            'test-model': { usage: { inputTokens, outputTokens, cacheReadTokens } },
          },
        },
      },
    });
    const result = { type: 'result', sessionId, exitCode: 0, usage: { premiumRequests: 1 } };
    const first = createCopilotOutputSink({
      emit: vi.fn(),
      onUsage,
      onSession,
      saveUsageBaseline: (snapshot) => {
        saved = snapshot;
      },
    });
    first.write(`${JSON.stringify(checkpoint(100, 5, 70))}\n${JSON.stringify(result)}\n`);
    first.flush();
    expect(onSession).toHaveBeenCalledExactlyOnceWith(sessionId);
    expect(onUsage.mock.calls[0][0]).toEqual({
      tokensInput: 30,
      tokensOutput: 5,
      tokensCacheRead: 70,
    });
    const resumed = createCopilotOutputSink({
      emit: vi.fn(),
      onUsage,
      usageBaseline: saved,
    });
    resumed.write(
      JSON.stringify({
        type: 'assistant.usage',
        data: { model: 'test-model', inputTokens: 60, outputTokens: 3, cacheReadTokens: 40 },
      }) + '\n',
    );
    resumed.write(`${JSON.stringify(checkpoint(160, 8, 110))}\n${JSON.stringify(result)}`);
    resumed.flush();
    expect(onUsage).toHaveBeenCalledTimes(2);
    expect(onUsage.mock.calls[1][0]).toEqual({
      tokensInput: 20,
      tokensOutput: 3,
      tokensCacheRead: 40,
    });
  });
});
