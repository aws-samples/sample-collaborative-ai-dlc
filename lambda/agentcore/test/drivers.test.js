import { describe, it, expect } from 'vitest';
import { EventEmitter } from 'node:events';
import {
  selectCli,
  getDriver,
  claudeDriver,
  kiroDriver,
  opencodeDriver,
  codexDriver,
  SUPPORTED_CLIS,
  buildKiroListSessions,
  parseKiroSessionSource,
  buildKiroUsage,
  parseKiroCreditRate,
} from '../cli/drivers.js';
import { runChild } from '../cli/spawn.js';

describe('selectCli', () => {
  it('uses the requested CLI when installed', () => {
    expect(selectCli({ requested: 'kiro', availableClis: ['claude', 'kiro'] })).toBe('kiro');
  });
  it('returns null for an explicit request that is NOT installed (no silent fallback)', () => {
    // The project's choice depends on which CLI is authed — running a different
    // CLI than requested would run the wrong agent, so this fails closed.
    expect(selectCli({ requested: 'kiro', availableClis: ['claude'] })).toBeNull();
  });
  it('falls back to preference order only when NO CLI is requested', () => {
    expect(selectCli({ availableClis: ['kiro'] })).toBe('kiro');
    expect(selectCli({ availableClis: ['claude', 'kiro'] })).toBe('claude');
    expect(selectCli({ availableClis: ['opencode'] })).toBe('opencode');
  });
  it('returns null when nothing is installed', () => {
    expect(selectCli({ availableClis: [] })).toBeNull();
    expect(selectCli({ requested: 'claude', availableClis: ['opencode'] })).toBeNull();
  });
  it('preference order is claude, kiro, opencode, then codex', () => {
    expect(SUPPORTED_CLIS).toEqual(['claude', 'kiro', 'opencode', 'codex']);
  });
});

describe('claude driver', () => {
  it('builds a headless invocation with mcp-config, bypass perms, model, stream-json', () => {
    const inv = claudeDriver.buildInvocation({
      prompt: 'do it',
      mcpConfigPath: '/ws/.aidlc/mcp-config.json',
      model: 'us.anthropic.claude-sonnet-4-6',
      allowedTools: ['mcp__aidlc__create_artifact'],
    });
    expect(inv.command).toBe('claude');
    expect(inv.args).toEqual([
      '-p',
      '--mcp-config',
      '/ws/.aidlc/mcp-config.json',
      '--permission-mode',
      'bypassPermissions',
      '--model',
      'us.anthropic.claude-sonnet-4-6',
      '--allowedTools',
      'mcp__aidlc__create_artifact',
      '--output-format',
      'stream-json',
      '--verbose',
    ]);
    // Prompt piped on stdin, never on argv — a large prompt on argv overflows
    // ARG_MAX and makes spawn() throw E2BIG.
    expect(inv.args).not.toContain('do it');
    expect(inv.prompt).toBe('do it');
    expect(inv.promptViaStdin).toBe(true);
  });

  it('omits --mcp-config when no path is given (plain one-shot prompt)', () => {
    const inv = claudeDriver.buildInvocation({ prompt: 'summarize', model: 'm' });
    expect(inv.args).not.toContain('--mcp-config');
    expect(inv.args).toEqual([
      '-p',
      '--permission-mode',
      'bypassPermissions',
      '--model',
      'm',
      '--output-format',
      'stream-json',
      '--verbose',
    ]);
    expect(inv.args).not.toContain('summarize');
    expect(inv.prompt).toBe('summarize');
    expect(inv.promptViaStdin).toBe(true);
  });

  it('sets Bedrock auth env, including the bearer token when present', () => {
    const env = claudeDriver.envForAuth({
      AWS_REGION: 'eu-west-1',
      AWS_BEARER_TOKEN_BEDROCK: 'tok',
    });
    expect(env).toMatchObject({
      CLAUDE_CODE_USE_BEDROCK: '1',
      AWS_REGION: 'eu-west-1',
      IS_SANDBOX: '1',
      AWS_BEARER_TOKEN_BEDROCK: 'tok',
    });
  });

  it('sends inference to BEDROCK_REGION instead of the deployment region', () => {
    expect(
      claudeDriver.envForAuth({ AWS_REGION: 'eu-central-1', BEDROCK_REGION: 'us-east-1' })
        .AWS_REGION,
    ).toBe('us-east-1');
  });

  it('omits the bearer token when not configured', () => {
    expect(
      claudeDriver.envForAuth({ AWS_REGION: 'us-east-1' }).AWS_BEARER_TOKEN_BEDROCK,
    ).toBeUndefined();
  });

  it('pins Claude Code to the aliases the deployment configured', () => {
    const env = claudeDriver.envForAuth({
      BEDROCK_REGION: 'eu-central-1',
      AIDLC_MODEL_ALIASES: JSON.stringify({
        opus: 'eu.anthropic.claude-opus-5-5',
        haiku: 'anthropic.claude-haiku-5-5',
        fast: 'anthropic.claude-haiku-5-5',
      }),
    });

    expect(env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe('eu.anthropic.claude-opus-5-5');
    // The same geo-prefixed id the resolver hands to --model for this alias.
    expect(env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe('eu.anthropic.claude-haiku-5-5');
    // Not configured: Claude Code keeps its own target instead of the built-in table's.
    expect(env.ANTHROPIC_DEFAULT_SONNET_MODEL).toBeUndefined();
    expect(Object.keys(env).filter((name) => name.startsWith('ANTHROPIC_DEFAULT_'))).toEqual([
      'ANTHROPIC_DEFAULT_OPUS_MODEL',
      'ANTHROPIC_DEFAULT_HAIKU_MODEL',
    ]);
  });

  it('sets no model pin without configured aliases', () => {
    for (const AIDLC_MODEL_ALIASES of [undefined, '', 'not json', '["opus"]', '{"opus":""}'])
      expect(
        Object.keys(claudeDriver.envForAuth({ AWS_REGION: 'us-east-1', AIDLC_MODEL_ALIASES })),
      ).not.toContain('ANTHROPIC_DEFAULT_OPUS_MODEL');
  });

  it('forces the session id up front when supplied (new-session-only)', () => {
    const inv = claudeDriver.buildInvocation({
      prompt: 'do it',
      mcpConfigPath: '/cfg.json',
      sessionId: 'sess-uuid-1',
    });
    const i = inv.args.indexOf('--session-id');
    expect(i).toBeGreaterThan(-1);
    expect(inv.args[i + 1]).toBe('sess-uuid-1');
  });

  it('omits --session-id when none is supplied', () => {
    const inv = claudeDriver.buildInvocation({ prompt: 'x', mcpConfigPath: '/cfg.json' });
    expect(inv.args).not.toContain('--session-id');
  });

  it('adds a system prompt to a fresh and to a resumed run, and none by default', () => {
    const fresh = claudeDriver.buildInvocation({
      prompt: 'the words of the member',
      mcpConfigPath: '/cfg.json',
      systemPrompt: 'what the platform says',
    });
    const resumed = claudeDriver.buildResumeInvocation({
      sessionId: 'sess-uuid-1',
      answerMessage: 'the reply of the member',
      mcpConfigPath: '/cfg.json',
      systemPrompt: 'what the platform says',
    });
    for (const inv of [fresh, resumed]) {
      const at = inv.args.indexOf('--append-system-prompt');
      expect(at).toBeGreaterThan(-1);
      expect(inv.args[at + 1]).toBe('what the platform says');
      // It is no part of what the CLI reads as the prompt.
      expect(inv.prompt).not.toContain('what the platform says');
    }
    expect(
      claudeDriver.buildInvocation({ prompt: 'x', mcpConfigPath: '/cfg.json' }).args,
    ).not.toContain('--append-system-prompt');
  });

  it('holds the last answer of a fresh and of a resumed run to a schema, and of none by default', () => {
    const jsonSchema = {
      type: 'object',
      required: ['state'],
      properties: { state: { type: 'string', enum: ['waiting', 'working'] } },
    };
    const fresh = claudeDriver.buildInvocation({
      prompt: 'the words of the member',
      mcpConfigPath: '/cfg.json',
      jsonSchema,
    });
    const resumed = claudeDriver.buildResumeInvocation({
      sessionId: 'sess-uuid-1',
      answerMessage: 'the reply of the member',
      mcpConfigPath: '/cfg.json',
      jsonSchema,
    });
    for (const inv of [fresh, resumed]) {
      const at = inv.args.indexOf('--json-schema');
      expect(at).toBeGreaterThan(-1);
      // One argument, as JSON text: the CLI parses it.
      expect(typeof inv.args[at + 1]).toBe('string');
      expect(JSON.parse(inv.args[at + 1])).toEqual(jsonSchema);
      // The run still streams its events, which the runtime reads.
      expect(inv.args.slice(-3)).toEqual(['--output-format', 'stream-json', '--verbose']);
    }
    for (const inv of [
      claudeDriver.buildInvocation({ prompt: 'x', mcpConfigPath: '/cfg.json' }),
      claudeDriver.buildResumeInvocation({
        sessionId: 'sess-uuid-1',
        answerMessage: 'x',
        mcpConfigPath: '/cfg.json',
      }),
    ]) {
      expect(inv.args).not.toContain('--json-schema');
    }
  });

  it('knows the words of Claude Code for a conversation it does not have', () => {
    // On stderr, and among the errors of the result, of a resume without a
    // conversation (Claude Code 2.1.296).
    expect(
      claudeDriver.conversationNotFound(
        'No conversation found with session ID: 1f0e7c1a-8a55-4f3b-9d59-1c2f6c0c9a10\n',
      ),
    ).toBe(true);
    for (const other of ['API Error: 403 Forbidden', 'exit code 1', '', null, undefined]) {
      expect(claudeDriver.conversationNotFound(other)).toBe(false);
    }
  });

  it('builds a resume invocation with --resume (never --session-id)', () => {
    const inv = claudeDriver.buildResumeInvocation({
      sessionId: 'sess-uuid-1',
      answerMessage: 'the human said yes',
      mcpConfigPath: '/cfg.json',
      model: 'us.anthropic.claude-sonnet-4-6',
    });
    expect(inv.command).toBe('claude');
    expect(inv.args).toEqual([
      '--resume',
      'sess-uuid-1',
      '-p',
      '--mcp-config',
      '/cfg.json',
      '--permission-mode',
      'bypassPermissions',
      '--model',
      'us.anthropic.claude-sonnet-4-6',
      '--output-format',
      'stream-json',
      '--verbose',
    ]);
    expect(inv.args).not.toContain('--session-id');
    // Answer piped on stdin, not argv.
    expect(inv.args).not.toContain('the human said yes');
    expect(inv.prompt).toBe('the human said yes');
    expect(inv.promptViaStdin).toBe(true);
  });
});

describe('kiro driver', () => {
  it('builds a headless v2 stream-json chat invocation with --agent (no --mcp-config)', () => {
    const inv = kiroDriver.buildInvocation({ prompt: 'go', agentName: 'aidlc' });
    expect(inv.command).toBe('kiro-cli');
    // The engine is pinned: its session store and stream-json output are what
    // the store sync and output parser are built for.
    expect(inv.args).toEqual([
      'chat',
      '--no-interactive',
      '--trust-all-tools',
      '--agent-engine',
      'v2',
      '--output-format',
      'stream-json',
      '--agent',
      'aidlc',
    ]);
    // Kiro 2.10 has no --mcp-config flag — must not be emitted.
    expect(inv.args).not.toContain('--mcp-config');
    // Prompt piped on stdin, never on argv (positional omitted) — a large prompt
    // as a positional arg overflows ARG_MAX and makes spawn() throw E2BIG.
    expect(inv.args).not.toContain('go');
    expect(inv.prompt).toBe('go');
    expect(inv.promptViaStdin).toBe(true);
  });
  it('passes the API key as auth env', () => {
    expect(kiroDriver.envForAuth({ KIRO_API_KEY: 'k' })).toEqual({ KIRO_API_KEY: 'k' });
    expect(kiroDriver.envForAuth({})).toEqual({});
  });
  it('passes the Kiro store locations the store sync uses to the child', () => {
    // The child env is an allowlist, so the session tree kiro-store syncs
    // ($KIRO_HOME/sessions) must be named explicitly when relocated.
    expect(
      kiroDriver.envForAuth({ XDG_DATA_HOME: '/x', KIRO_HOME: '/k', V2_KIRO_STORE_DIR: '/m' }),
    ).toEqual({ XDG_DATA_HOME: '/x', KIRO_HOME: '/k' });
  });

  it('builds a resume invocation on the same engine with --agent + --resume-id', () => {
    const inv = kiroDriver.buildResumeInvocation({
      sessionId: 'kiro-sess-9',
      answerMessage: 'the human said go',
      agentName: 'aidlc',
    });
    expect(inv.command).toBe('kiro-cli');
    expect(inv.args).toEqual([
      'chat',
      '--no-interactive',
      '--trust-all-tools',
      '--agent-engine',
      'v2',
      '--output-format',
      'stream-json',
      '--agent',
      'aidlc',
      '--resume-id',
      'kiro-sess-9',
    ]);
    expect(inv.args).not.toContain('--mcp-config');
    // Answer piped on stdin, not argv.
    expect(inv.args).not.toContain('the human said go');
    expect(inv.prompt).toBe('the human said go');
    expect(inv.promptViaStdin).toBe(true);
  });
});

describe('opencode driver', () => {
  it('builds a JSONL auto-approved Bedrock invocation with prompt on stdin', () => {
    const inv = opencodeDriver.buildInvocation({
      prompt: 'go',
      model: 'us.anthropic.claude-sonnet-4-6',
      opencodeConfigContent: '{"share":"disabled"}',
    });
    expect(inv).toMatchObject({
      command: 'opencode',
      args: [
        'run',
        '--format',
        'json',
        '--auto',
        '--model',
        'amazon-bedrock/us.anthropic.claude-sonnet-4-6',
      ],
      prompt: 'go',
      promptViaStdin: true,
      env: { OPENCODE_CONFIG_CONTENT: '{"share":"disabled"}' },
    });
    expect(inv.args).not.toContain('go');
  });

  it('does not double-prefix an already provider-qualified model', () => {
    const inv = opencodeDriver.buildInvocation({
      prompt: 'go',
      model: 'amazon-bedrock/eu.anthropic.claude-sonnet-4-6',
    });
    expect(inv.args.at(-1)).toBe('amazon-bedrock/eu.anthropic.claude-sonnet-4-6');
  });

  it('resumes the same session and pipes the answer through stdin', () => {
    const inv = opencodeDriver.buildResumeInvocation({
      sessionId: 'ses_123',
      answerMessage: 'continue',
      model: 'us.anthropic.claude-sonnet-4-6',
      opencodeConfigContent: '{}',
    });
    expect(inv.args).toContain('--session');
    expect(inv.args[inv.args.indexOf('--session') + 1]).toBe('ses_123');
    expect(inv.prompt).toBe('continue');
    expect(inv.args).not.toContain('continue');
  });

  it('uses the Bedrock bearer token and an OpenCode-only XDG directory', () => {
    expect(
      opencodeDriver.envForAuth({
        AWS_REGION: 'eu-central-1',
        AWS_BEARER_TOKEN_BEDROCK: 'token',
        OPENCODE_XDG_DATA_HOME: '/local/opencode',
      }),
    ).toEqual({
      AWS_REGION: 'eu-central-1',
      AWS_BEARER_TOKEN_BEDROCK: 'token',
      XDG_DATA_HOME: '/local/opencode',
      OPENCODE_DISABLE_AUTOUPDATE: '1',
    });
  });
});

describe('Kiro session lookup', () => {
  it('lists sessions as JSON', () => {
    expect(buildKiroListSessions()).toEqual({
      command: 'kiro-cli',
      args: ['chat', '--list-sessions', '--format', 'json'],
    });
  });

  // Real 2.27 shape: one group per cwd; `source` names the store.
  const listing = JSON.stringify([
    {
      cwd: '/other',
      sessions: [{ sessionId: 'elsewhere', source: 'v2', updatedAt: '2026-10-06T08:00:00Z' }],
    },
    {
      cwd: '/mnt/workspace',
      sessions: [
        { sessionId: 'parked-v2', source: 'v2', updatedAt: '2026-10-06T08:00:00Z' },
        { sessionId: 'parked-classic', source: 'classic', updatedAt: '2026-10-01T08:00:00Z' },
      ],
    },
  ]);

  it('returns the store holding the session under the cwd', () => {
    expect(parseKiroSessionSource(listing, '/mnt/workspace', 'parked-v2')).toBe('v2');
    expect(parseKiroSessionSource(listing, '/mnt/workspace', 'parked-classic')).toBe('classic');
  });

  it('returns null on unparseable output or a session not listed for the cwd', () => {
    expect(parseKiroSessionSource('not json', '/mnt/workspace', 'parked-v2')).toBeNull();
    expect(parseKiroSessionSource(JSON.stringify([]), '/mnt/workspace', 'parked-v2')).toBeNull();
    expect(parseKiroSessionSource(listing, '/mnt/workspace', 'elsewhere')).toBeNull();
    expect(parseKiroSessionSource(listing, '/mnt/workspace', 'missing')).toBeNull();
  });
});

describe('Kiro credit capture', () => {
  it('builds the headless /usage invocation', () => {
    expect(buildKiroUsage()).toEqual({
      command: 'kiro-cli',
      args: ['chat', '--no-interactive', '/usage'],
    });
  });

  it('parses the $/credit overage rate out of /usage output', () => {
    const usage =
      '\u001b[1mEstimated Usage\u001b[0m | resets on 2026-08-01 | KIRO POWER\n' +
      '\u001b[1mCredits\u001b[0m (0.07 of 10000 covered in plan)\n' +
      'Overages: \u001b[1mEnabled\u001b[0m  \u001b[38;5;244mbilled at $0.04 per credit\u001b[0m\n';
    expect(parseKiroCreditRate(usage)).toBeCloseTo(0.04);
  });

  it('returns null when the rate line is missing or malformed (never guesses)', () => {
    expect(parseKiroCreditRate('Credits (0.00 of 50 covered in plan)')).toBeNull();
    expect(parseKiroCreditRate('billed at $0 per credit')).toBeNull();
    expect(parseKiroCreditRate('')).toBeNull();
  });
});

describe('codex driver', () => {
  it('builds a headless exec invocation: JSONL out, stdin prompt sentinel, CODEX_HOME', () => {
    const inv = codexDriver.buildInvocation({
      prompt: 'do it',
      model: 'openai.gpt-5.5',
      codexHome: '/ws/.aidlc/codex-home',
    });
    expect(inv.command).toBe('codex');
    expect(inv.args).toEqual([
      'exec',
      '--json',
      '--skip-git-repo-check',
      '-c',
      'model_provider="amazon-bedrock"',
      '-c',
      'approval_policy="never"',
      '-m',
      'openai.gpt-5.5',
      '-',
    ]);
    // Prompt on stdin (`-` sentinel), never argv — ARG_MAX/E2BIG guard.
    expect(inv.args).not.toContain('do it');
    expect(inv.prompt).toBe('do it');
    expect(inv.promptViaStdin).toBe(true);
    expect(inv.env).toEqual({ CODEX_HOME: '/ws/.aidlc/codex-home' });
  });

  it('pins the Bedrock provider on argv even without a materialized CODEX_HOME', () => {
    // A one-shot (no codexHome) must never fall through to codex's default
    // OpenAI-hosted provider — this deployment only holds Bedrock credentials.
    const inv = codexDriver.buildInvocation({ prompt: 'x' });
    expect(inv.args).toEqual([
      'exec',
      '--json',
      '--skip-git-repo-check',
      '-c',
      'model_provider="amazon-bedrock"',
      '-c',
      'approval_policy="never"',
      '-',
    ]);
    expect(inv.env).toEqual({});
  });

  it('resumes the same thread with `exec resume <id>`', () => {
    const inv = codexDriver.buildResumeInvocation({
      sessionId: 'thread_123',
      answerMessage: 'continue',
      model: 'openai.gpt-5.5',
      codexHome: '/ws/.aidlc/codex-home',
    });
    expect(inv.args).toEqual([
      'exec',
      'resume',
      'thread_123',
      '--json',
      '--skip-git-repo-check',
      '-c',
      'model_provider="amazon-bedrock"',
      '-c',
      'approval_policy="never"',
      '-m',
      'openai.gpt-5.5',
      '-',
    ]);
    expect(inv.prompt).toBe('continue');
    expect(inv.args).not.toContain('continue');
    expect(inv.promptViaStdin).toBe(true);
  });

  it('auths via the Bedrock bearer token + region (no CLAUDE_CODE vars)', () => {
    expect(
      codexDriver.envForAuth({ AWS_REGION: 'eu-central-1', AWS_BEARER_TOKEN_BEDROCK: 'tok' }),
    ).toEqual({ AWS_REGION: 'eu-central-1', AWS_BEARER_TOKEN_BEDROCK: 'tok' });
    expect(codexDriver.envForAuth({}).AWS_BEARER_TOKEN_BEDROCK).toBeUndefined();
    expect(codexDriver.envForAuth({}).AWS_REGION).toBe('us-east-1');
  });
});

describe('getDriver', () => {
  it('throws on an unsupported CLI', () => {
    expect(() => getDriver('gemini')).toThrow(/unsupported CLI/);
  });
});

describe('runChild — exit contract', () => {
  // A fake child the test drives to a close/error event.
  const fakeChild = () => {
    const c = new EventEmitter();
    c.stdin = { end() {} };
    return c;
  };

  it('resolves the exit code on close', async () => {
    const child = fakeChild();
    const p = runChild({ command: 'x', args: [], spawnFn: () => child });
    child.emit('close', 0);
    expect(await p).toEqual({ exitCode: 0, stderrTail: '' });
  });

  it('propagates an asynchronous spawn error to the caller', async () => {
    const child = fakeChild();
    const p = runChild({ command: 'x', args: [], spawnFn: () => child });
    const error = Object.assign(new Error('spawn x ENOENT'), { code: 'ENOENT' });
    child.emit('error', error);
    await expect(p).rejects.toBe(error);
  });

  it('tees + buffers the stderr tail when captureStderrTail is set', async () => {
    const child = fakeChild();
    child.stderr = new EventEmitter();
    const p = runChild({ command: 'x', args: [], captureStderrTail: 1024, spawnFn: () => child });
    child.stderr.emit('data', Buffer.from('boom'));
    child.emit('close', 1);
    expect(await p).toEqual({ exitCode: 1, stderrTail: 'boom' });
  });

  it('clamps the buffered stderr tail to the last N bytes', async () => {
    const child = fakeChild();
    child.stderr = new EventEmitter();
    const p = runChild({ command: 'x', args: [], captureStderrTail: 4, spawnFn: () => child });
    child.stderr.emit('data', Buffer.from('0123456789'));
    child.emit('close', 0);
    expect(await p).toEqual({ exitCode: 0, stderrTail: '6789' });
  });

  it('tees stdout to an onStdout handler when provided', async () => {
    const child = fakeChild();
    child.stdout = new EventEmitter();
    const chunks = [];
    const p = runChild({
      command: 'x',
      args: [],
      onStdout: (chunk) => chunks.push(chunk),
      spawnFn: () => child,
    });
    child.stdout.emit('data', Buffer.from('live'));
    child.emit('close', 0);
    expect(await p).toEqual({ exitCode: 0, stderrTail: '' });
    expect(chunks).toEqual(['live']);
  });

  it('pipes the prompt to stdin when promptViaStdin', async () => {
    const child = fakeChild();
    let piped = null;
    child.stdin = { end: (v) => (piped = v) };
    const p = runChild({
      command: 'x',
      args: [],
      prompt: 'hello',
      promptViaStdin: true,
      spawnFn: () => child,
    });
    child.emit('close', 0);
    await p;
    expect(piped).toBe('hello');
  });
});

describe('claudeDriver — turn cap', () => {
  it('passes a positive integer cap as --max-turns', () => {
    const inv = claudeDriver.buildInvocation({
      prompt: 'p',
      mcpConfigPath: '/m.json',
      maxTurns: 60,
    });
    const at = inv.args.indexOf('--max-turns');
    expect(at).toBeGreaterThan(-1);
    expect(inv.args[at + 1]).toBe('60');
  });

  it('adds no flag without a cap or for a value that is not a positive integer', () => {
    for (const maxTurns of [undefined, null, 0, -1, 2.5, '60']) {
      const inv = claudeDriver.buildInvocation({ prompt: 'p', mcpConfigPath: '/m.json', maxTurns });
      expect(inv.args).not.toContain('--max-turns');
    }
  });
});

describe('claudeDriver — disallowed tools', () => {
  const argsAfter = (args, flag) => args[args.indexOf(flag) + 1];

  it('sends the upstream Task tool as Agent, its current Claude Code name', () => {
    const inv = claudeDriver.buildInvocation({
      prompt: 'p',
      mcpConfigPath: '/m.json',
      disallowedTools: 'Task',
    });

    expect(argsAfter(inv.args, '--disallowedTools')).toBe('Agent');
  });

  it('accepts a comma-separated string and keeps other tool names as authored', () => {
    const inv = claudeDriver.buildInvocation({
      prompt: 'p',
      mcpConfigPath: '/m.json',
      disallowedTools: 'Task, WebFetch',
    });

    expect(argsAfter(inv.args, '--disallowedTools')).toBe('Agent,WebFetch');
  });

  it('accepts a YAML list of tool names', () => {
    const inv = claudeDriver.buildInvocation({
      prompt: 'p',
      mcpConfigPath: '/m.json',
      disallowedTools: ['Task', 'Bash'],
    });

    expect(argsAfter(inv.args, '--disallowedTools')).toBe('Agent,Bash');
  });

  it('skips list entries that are not tool names', () => {
    const inv = claudeDriver.buildInvocation({
      prompt: 'p',
      mcpConfigPath: '/m.json',
      disallowedTools: ['Task', 42, '  '],
    });

    expect(argsAfter(inv.args, '--disallowedTools')).toBe('Agent');
  });

  it('adds no flag when the agent denies nothing', () => {
    const inv = claudeDriver.buildInvocation({
      prompt: 'p',
      mcpConfigPath: '/m.json',
      disallowedTools: ' , ',
    });

    expect(inv.args).not.toContain('--disallowedTools');
  });

  it('denies the same tools on a resumed run', () => {
    const inv = claudeDriver.buildResumeInvocation({
      sessionId: 'sess-1',
      answerMessage: 'yes',
      mcpConfigPath: '/m.json',
      disallowedTools: 'Task',
    });

    expect(argsAfter(inv.args, '--disallowedTools')).toBe('Agent');
  });
});
