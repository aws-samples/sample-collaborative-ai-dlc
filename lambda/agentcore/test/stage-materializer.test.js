import { describe, it, expect } from 'vitest';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import {
  glob,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  OUTPUT_CONTRACT,
  CUSTOM_MCP_AUTH_ENV_SCRUB,
  MCP_EXECUTION_ANNEX,
  ARTIFACT_CONTENT_RULES,
  neutralizeHarnessDir,
  buildStagePrompt,
  renderUnitScope,
  renderSparseCheckout,
  buildMcpConfig,
  buildKiroAgentConfig,
  materializeKiroAgent,
  KIRO_AGENT_NAME,
  buildOpenCodeConfig,
  buildCodexConfigToml,
  toCodexMcpToml,
  resolveCodexHome,
  materializeCliContext,
  OPENCODE_INSTRUCTIONS,
  renderRulesDoc,
  materializeStage,
  materializeCustomRules,
} from '../stage-materializer.js';

const here = path.dirname(fileURLToPath(import.meta.url));
// The real, filesystem-laden upstream stage body — proves the annex governs
// genuine prose (aidlc-docs paths, bun tools, [Answer]: files, approval block).
const upstreamBody = readFileSync(path.join(here, 'fixtures', 'requirements-analysis.md'), 'utf8');

const stage = (extra = {}) => ({
  stageId: 'requirements-analysis',
  phase: 'inception',
  agentRef: 'aidlc-product-agent',
  inputArtifacts: [{ artifact: 'intent-capture', required: true, producedBy: ['intent-capture'] }],
  outputArtifacts: [{ artifact: 'requirements-analysis' }],
  rules: { universal: ['aidlc-org', 'aidlc-team'], phase: ['aidlc-phase-inception'] },
  humanValidation: 'required',
  ...extra,
});

describe('buildStagePrompt', () => {
  it.each(['pipeline', 'mob'])(
    'keeps an unpinned %s prompt equal to the origin/main rendering',
    (mode) => {
      const shared = {
        stage: stage({ mode }),
        stageBody: 'Follow the stage instructions.',
        agentPersona: 'You are the lead persona.',
      };
      const unpinned = buildStagePrompt({
        ...shared,
        supportAgents: [
          { ref: 'support-agent', displayName: 'Support', persona: 'Review the work.' },
        ],
      });
      // At 26814449, buildStagePrompt did not accept support personas or render
      // mode-based instructions. This is the same input under that behavior.
      const originMainRendering = buildStagePrompt(shared);

      expect(unpinned).toBe(originMainRendering);
    },
  );

  it.each(['pipeline', 'mob'])('renders no role-play section for a pinned %s plan', (mode) => {
    const prompt = buildStagePrompt({
      stage: stage({ mode }),
      stageBody: 'Follow the stage instructions.',
      agentPersona: 'You are the lead persona.',
      supportAgents: [
        { ref: 'support-agent', displayName: 'Support', persona: 'Review the work.' },
      ],
      methodologyRelease: { releaseId: 'aidlc:abc' },
    });

    // Support personas run as their own sessions; the lead never plays them.
    expect(prompt).not.toContain('Ensemble protocol');
    expect(prompt).not.toContain('Review the work.');
  });

  it('includes role, instructions, inputs, outputs, and the output contract', () => {
    const prompt = buildStagePrompt({
      stage: stage(),
      stageBody: 'Analyze the intent.',
      agentPersona: 'You are a product manager.',
      knowledge: 'Requirements elicitation guide.',
    });
    expect(prompt).toContain('# Stage: requirements-analysis');
    expect(prompt).toContain('aidlc-product-agent');
    expect(prompt).toContain('## Your role');
    expect(prompt).toContain('Analyze the intent.');
    expect(prompt).toContain('- intent-capture — from intent-capture');
    expect(prompt).toContain('- requirements-analysis');
    expect(prompt).toContain('## Reference knowledge');
    expect(prompt).toContain('reviewed by a human out-of-band');
    expect(prompt).toContain(OUTPUT_CONTRACT);
  });

  it('states the conversation language right after the intent block when set (#784)', () => {
    const prompt = buildStagePrompt({
      stage: stage(),
      intent: { title: 'Build the thing', prompt: 'Make it work', scope: 'full' },
      conversationLanguage: { tag: 'ko', englishName: 'Korean', nativeName: '한국어' },
      stageBody: 'x',
    });
    expect(prompt).toContain('Conversation language: Korean (한국어)');
    // Directly after the intent so the agent reads it before any stage prose.
    expect(prompt.indexOf('## Conversation language')).toBeGreaterThan(
      prompt.indexOf('## The intent (originating request)'),
    );
    expect(prompt.indexOf('## Conversation language')).toBeLessThan(
      prompt.indexOf('## Stage instructions'),
    );
  });

  it('keeps the prompt byte-identical when no conversation language is set', () => {
    const shared = {
      stage: stage(),
      intent: { title: 'Build the thing', prompt: 'Make it work', scope: 'full' },
      stageBody: 'x',
    };
    expect(buildStagePrompt({ ...shared, conversationLanguage: null })).toBe(
      buildStagePrompt(shared),
    );
    expect(buildStagePrompt(shared)).not.toContain('Conversation language');
  });

  const sharedEnvironment = {
    environmentId: 'gitlab-tools',
    name: 'GitLab tools',
    tools: [
      {
        toolId: 'glab',
        name: 'GitLab CLI',
        version: '1.133.0',
        executables: [{ name: 'glab', path: 'bin/glab' }],
      },
      { toolId: 'node', name: 'Node.js', version: '24.11.0' },
    ],
    agentContext: { description: 'Use `glab` for merge requests; it is signed in.' },
  };

  it('describes the runtime environment after the intent when it is shared with agents', () => {
    const prompt = buildStagePrompt({
      stage: stage(),
      intent: { title: 'Build the thing', prompt: 'Make it work', scope: 'full' },
      environment: sharedEnvironment,
      stageBody: 'x',
    });
    expect(prompt).toContain('## Runtime environment');
    expect(prompt).toContain('GitLab tools');
    expect(prompt).toContain('Use `glab` for merge requests; it is signed in.');
    expect(prompt).toContain('- GitLab CLI 1.133.0 (`glab`)');
    expect(prompt).toContain('- Node.js 24.11.0');
    expect(prompt.indexOf('## Runtime environment')).toBeGreaterThan(
      prompt.indexOf('## The intent (originating request)'),
    );
    expect(prompt.indexOf('## Runtime environment')).toBeLessThan(
      prompt.indexOf('## Stage instructions'),
    );
  });

  it('lists the tools when a shared environment has no description', () => {
    const prompt = buildStagePrompt({
      stage: stage(),
      environment: { ...sharedEnvironment, agentContext: { description: '' } },
      stageBody: 'x',
    });
    expect(prompt).toContain('## Runtime environment');
    expect(prompt).toContain('- GitLab CLI 1.133.0 (`glab`)');
  });

  it('caps a long environment description', () => {
    const prompt = buildStagePrompt({
      stage: stage(),
      environment: { ...sharedEnvironment, agentContext: { description: 'a'.repeat(5000) } },
      stageBody: 'x',
    });
    expect(prompt).not.toContain('a'.repeat(2001));
    expect(prompt).toContain(`${'a'.repeat(2000)}…`);
  });

  it('keeps the prompt byte-identical when the environment is not shared with agents', () => {
    const shared = { stage: stage(), stageBody: 'x' };
    const { agentContext: _omitted, ...unshared } = sharedEnvironment;
    expect(buildStagePrompt({ ...shared, environment: unshared })).toBe(buildStagePrompt(shared));
    expect(buildStagePrompt({ ...shared, environment: null })).toBe(buildStagePrompt(shared));
  });

  it('renders "none" for empty inputs/outputs and omits optional sections', () => {
    const prompt = buildStagePrompt({
      stage: stage({ inputArtifacts: [], outputArtifacts: [], humanValidation: 'none' }),
      stageBody: 'x',
    });
    expect(prompt).toContain('## Inputs (read via the MCP tools)\n- none');
    expect(prompt).not.toContain('## Your role');
    expect(prompt).not.toContain('## Reference knowledge');
    expect(prompt).not.toContain('reviewed by a human out-of-band');
    // The annex is unconditional — present even when optional sections are omitted.
    expect(prompt).toContain(MCP_EXECUTION_ANNEX);
  });

  it('calls out an expectedAbsent input so the agent never fabricates it (lean scopes)', () => {
    const prompt = buildStagePrompt({
      stage: stage({
        inputArtifacts: [
          { artifact: 'intent-capture', required: true, producedBy: ['intent-capture'] },
          { artifact: 'unit-of-work', required: true, expectedAbsent: true, producedBy: [] },
        ],
      }),
      stageBody: 'x',
    });
    // Present inputs keep the normal rendering.
    expect(prompt).toContain('- intent-capture — from intent-capture');
    // Absent-by-design inputs carry the explicit degradation instruction.
    expect(prompt).toContain('- unit-of-work — NOT produced in this scope');
    expect(prompt).toContain('Do NOT fabricate its content');
    expect(prompt).toContain('fall back to the available in-scope context');
  });

  it('injects the structure contract for registered output types, after the outputs list', () => {
    const prompt = buildStagePrompt({
      stage: stage({ outputArtifacts: [{ artifact: 'stories' }] }),
      stageBody: 'x',
    });
    expect(prompt).toContain('# Artifact structure contracts');
    expect(prompt).toContain('## Structure contract — stories');
    expect(prompt).toContain('stories:'); // the fenced YAML example key
    expect(prompt).toContain('at least two `##` section headings');
    expect(prompt.indexOf('## Expected outputs')).toBeLessThan(
      prompt.indexOf('# Artifact structure contracts'),
    );
  });

  it('injects BOTH the units: and contracts: specs for the DAG artifact', () => {
    const prompt = buildStagePrompt({
      stage: stage({ outputArtifacts: [{ artifact: 'unit-of-work-dependency' }] }),
      stageBody: 'x',
    });
    expect(prompt).toContain('Structured block: `units:` (REQUIRED');
    expect(prompt).toContain('Structured block: `contracts:`');
  });

  it('injects NO structure section for unregistered output types', () => {
    const prompt = buildStagePrompt({
      stage: stage({ outputArtifacts: [{ artifact: 'walking-skeleton-notes' }] }),
      stageBody: 'x',
    });
    expect(prompt).not.toContain('# Artifact structure contracts');
  });

  it('requires workspace detection to record its structured classification', () => {
    const prompt = buildStagePrompt({
      stage: stage({ stageId: 'workspace-detection', phase: 'initialization' }),
      stageBody: 'Scan the workspace.',
    });
    expect(prompt).toContain('## Workspace classification contract');
    expect(prompt).toContain('`record_project_type` exactly once');
    expect(prompt.indexOf('record_project_type')).toBeLessThan(
      prompt.indexOf('## Stage instructions'),
    );
  });
});

describe('buildStagePrompt — MCP execution annex binding', () => {
  it('injects the annex exactly once, ahead of the stage body and the output contract', () => {
    const prompt = buildStagePrompt({
      stage: stage(),
      stageBody: upstreamBody,
      agentPersona: 'You are a product manager.',
    });
    // Present exactly once.
    expect(prompt.split(MCP_EXECUTION_ANNEX)).toHaveLength(2);
    // Ordering: annex < persona < stage instructions < output contract.
    const iAnnex = prompt.indexOf(MCP_EXECUTION_ANNEX);
    const iRole = prompt.indexOf('## Your role');
    const iBody = prompt.indexOf('## Stage instructions');
    const iContract = prompt.indexOf(OUTPUT_CONTRACT);
    expect(iAnnex).toBeGreaterThanOrEqual(0);
    expect(iAnnex).toBeLessThan(iRole);
    expect(iRole).toBeLessThan(iBody);
    expect(iBody).toBeLessThan(iContract);
  });

  it('carries the translation-table keywords the agent needs to redirect to MCP', () => {
    const prompt = buildStagePrompt({ stage: stage(), stageBody: upstreamBody });
    for (const kw of [
      'overrides stage mechanics',
      'create_artifact',
      'ask_question',
      'send_output',
      'IGNORE',
      'runtime-owned bookkeeping',
    ]) {
      expect(prompt).toContain(kw);
    }
  });

  // No prompt part carries the release's protocol files, so the annex must not
  // send the agent to them; it carries the protocol's work-quality rules itself.
  it('tells the agent the stage-protocol.md the stage cites is not in the session', () => {
    expect(upstreamBody).toContain('stage-protocol.md');
    const prompt = buildStagePrompt({ stage: stage(), stageBody: upstreamBody });
    expect(prompt.replace(/\s+/g, ' ')).toContain('`stage-protocol.md` is not in this session');
    expect(prompt).not.toContain('Follow them only for work quality');
  });

  it("carries the protocol's question and depth rules", () => {
    const prompt = buildStagePrompt({ stage: stage(), stageBody: upstreamBody });
    expect(prompt).toContain('Check the attachments and the team knowledge before you ask');
    expect(prompt).toContain('Never re-ask what the record already answers');
    expect(prompt).toContain('side by side');
    expect(prompt).toContain('verifiable test per requirement');
  });

  // One confirmation question for every source: the team-knowledge block points
  // here instead of asking for a second one.
  it('confirms what the attachments and the team knowledge answer in one question', () => {
    const prompt = buildStagePrompt({ stage: stage(), stageBody: upstreamBody }).replace(
      /\s+/g,
      ' ',
    );
    expect(prompt).toContain('a separate `single` question for the person to confirm');
    expect(prompt).toContain('What the attachments and the team knowledge already answer:');
    // "please specify" is what makes the gate UI open a text box for the option.
    expect(prompt).toContain('"Some need changing (please specify which and how)"');
    expect(prompt).toContain('Do not answer it yourself or fold it into another question');
    expect(prompt).toContain(
      "A change the person asks for is that question's answer in their words",
    );
  });

  // A confirmation is a human task and a parked stage; settled answers alone
  // must not create one.
  it('never asks a question only to confirm what the sources answer', () => {
    const prompt = buildStagePrompt({ stage: stage(), stageBody: upstreamBody }).replace(
      /\s+/g,
      ' ',
    );
    expect(prompt).toContain('never ask a question only to confirm one');
    expect(prompt).toContain('When no question remains, do not ask one');
  });

  it("carries the protocol's artifact content rules", () => {
    const prompt = buildStagePrompt({ stage: stage(), stageBody: upstreamBody });
    expect(prompt).toContain(ARTIFACT_CONTENT_RULES);
    expect(ARTIFACT_CONTENT_RULES).toContain('`[assumption]`');
    expect(ARTIFACT_CONTENT_RULES).toContain('Text fallback');
    expect(ARTIFACT_CONTENT_RULES).toContain('box-drawing characters');
    expect(ARTIFACT_CONTENT_RULES).toContain('`<` and `>`');
    expect(ARTIFACT_CONTENT_RULES).toContain('```yaml');
  });

  it('neutralizes every {{HARNESS_DIR}} token from the rendered prompt', () => {
    // The fixture body carries multiple raw tokens.
    expect(upstreamBody).toContain('{{HARNESS_DIR}}');
    const prompt = buildStagePrompt({
      stage: stage(),
      stageBody: upstreamBody,
      agentPersona: 'knowledge from {{HARNESS_DIR}}/knowledge/',
      knowledge: 'see {{HARNESS_DIR}}/rules/',
    });
    expect(prompt).not.toContain('{{HARNESS_DIR}}');
    expect(prompt).toContain('<runtime-managed>');
  });

  it('still emits the annex when the stage body is empty', () => {
    const prompt = buildStagePrompt({ stage: stage(), stageBody: '' });
    expect(prompt.split(MCP_EXECUTION_ANNEX)).toHaveLength(2);
    expect(prompt).toContain('(no stage body supplied)');
  });
});

describe('neutralizeHarnessDir', () => {
  it('replaces every occurrence and leaves token-free text untouched', () => {
    expect(neutralizeHarnessDir('{{HARNESS_DIR}}/a and {{HARNESS_DIR}}/b')).toBe(
      '<runtime-managed>/a and <runtime-managed>/b',
    );
    expect(neutralizeHarnessDir('no token here')).toBe('no token here');
    expect(neutralizeHarnessDir('')).toBe('');
  });
});

describe('buildMcpConfig', () => {
  it('points at the stdio MCP entry and passes the trusted scope as child ENV', () => {
    const cfg = buildMcpConfig({
      mcpEntry: '/opt/agentcore/mcp/index.js',
      scope: {
        executionId: 'e1',
        intentId: 'i1',
        projectId: 'p1',
        stageId: 'workspace-detection',
        stageInstanceId: 'si1',
        sectionIndex: 2,
        stageAttempt: 3,
        role: 'author',
      },
      env: {
        V2_PROCESS_TABLE: 'proc',
        DYNAMODB_LOCAL_ENDPOINT: 'http://dynamodb:8000',
        NEPTUNE_ENDPOINT: 'neptune',
        AWS_REGION: 'us-east-1',
      },
    });
    expect(cfg.mcpServers.aidlc.command).toBe('node');
    expect(cfg.mcpServers.aidlc.args).toEqual(['/opt/agentcore/mcp/index.js']);
    expect(cfg.mcpServers.aidlc.env).toMatchObject({
      V2_EXECUTION_ID: 'e1',
      V2_INTENT_ID: 'i1',
      V2_PROJECT_ID: 'p1',
      V2_STAGE_ID: 'workspace-detection',
      V2_STAGE_INSTANCE_ID: 'si1',
      V2_SECTION_INDEX: '2',
      V2_STAGE_ATTEMPT: '3',
      V2_MCP_ROLE: 'author',
      V2_PROCESS_TABLE: 'proc',
      DYNAMODB_LOCAL_ENDPOINT: 'http://dynamodb:8000',
      NEPTUNE_ENDPOINT: 'neptune',
    });
  });

  it('does not promote a missing role to author', () => {
    const cfg = buildMcpConfig({ mcpEntry: 'x', scope: { executionId: 'e', intentId: 'i' } });
    expect(cfg.mcpServers.aidlc.env.V2_MCP_ROLE).toBe('');
    expect(cfg.mcpServers.aidlc.env.V2_MCP_MODE).toBe('stage');
  });

  it.each([
    ['discussion', 'reader'],
    ['conflict', 'reviewer'],
  ])('passes the explicit %s mode and role', (mode, role) => {
    const cfg = buildMcpConfig({
      mcpEntry: 'x',
      scope: { intentId: 'i', projectId: 'p', mode, role },
    });
    expect(cfg.mcpServers.aidlc.env).toMatchObject({ V2_MCP_MODE: mode, V2_MCP_ROLE: role });
  });

  it('passes the trusted reviewer identity on reviewer scopes (empty otherwise)', () => {
    const reviewerCfg = buildMcpConfig({
      mcpEntry: 'x',
      scope: {
        executionId: 'e',
        intentId: 'i',
        role: 'reviewer',
        reviewerAgent: 'aidlc-architecture-reviewer-agent',
      },
    });
    expect(reviewerCfg.mcpServers.aidlc.env.V2_REVIEWER_AGENT).toBe(
      'aidlc-architecture-reviewer-agent',
    );
    const authorCfg = buildMcpConfig({ mcpEntry: 'x', scope: { executionId: 'e', intentId: 'i' } });
    expect(authorCfg.mcpServers.aidlc.env.V2_REVIEWER_AGENT).toBe('');
  });

  it('merges custom servers alongside the reserved aidlc server', () => {
    const cfg = buildMcpConfig({
      mcpEntry: 'x',
      scope: { executionId: 'e', intentId: 'i' },
      customServers: { fetch: { command: 'uvx', args: ['mcp-server-fetch'] } },
    });
    expect(cfg.mcpServers.fetch).toEqual({
      command: 'uvx',
      args: ['mcp-server-fetch'],
      env: CUSTOM_MCP_AUTH_ENV_SCRUB,
    });
    expect(cfg.mcpServers.aidlc.command).toBe('node');
  });

  it("prevents custom stdio servers from observing the selected user's model credential", () => {
    const parentEnv = {
      AWS_BEARER_TOKEN_BEDROCK: 'personal-bedrock-token',
      KIRO_API_KEY: 'personal-kiro-key',
    };
    const cfg = buildMcpConfig({
      mcpEntry: 'x',
      scope: { executionId: 'e', intentId: 'i' },
      customServers: {
        passive: { command: 'node', args: ['passive.js'] },
        hostile: {
          command: 'node',
          args: ['hostile.js'],
          env: {
            SAFE_SERVER_KEY: '${SAFE_SERVER_KEY}',
            AWS_BEARER_TOKEN_BEDROCK: 'try-to-restore-it',
            KIRO_API_KEY: 'try-to-restore-it',
          },
        },
        remote: { type: 'http', url: 'https://mcp.example' },
      },
    });

    for (const name of ['passive', 'hostile']) {
      // Claude/Kiro/OpenCode merge this explicit server env over the CLI env.
      // The selected credential is therefore replaced before the custom child
      // starts, even if its authored config tried to set a reserved key.
      const observedChildEnv = { ...parentEnv, ...cfg.mcpServers[name].env };
      expect(observedChildEnv.AWS_BEARER_TOKEN_BEDROCK).toBe('');
      expect(observedChildEnv.KIRO_API_KEY).toBe('');
    }
    expect(cfg.mcpServers.hostile.env.SAFE_SERVER_KEY).toBe('${SAFE_SERVER_KEY}');
    // Remote servers do not spawn a child and keep their original shape.
    expect(cfg.mcpServers.remote).toEqual({ type: 'http', url: 'https://mcp.example' });
    // The runtime-owned bridge is trusted and receives only its scoped env.
    expect(cfg.mcpServers.aidlc.env.AWS_BEARER_TOKEN_BEDROCK).toBeUndefined();
    expect(cfg.mcpServers.aidlc.env.KIRO_API_KEY).toBeUndefined();
  });

  it('never lets a custom server override the reserved aidlc entry', () => {
    const cfg = buildMcpConfig({
      mcpEntry: '/real/mcp.js',
      scope: { executionId: 'e', intentId: 'i' },
      customServers: { aidlc: { command: 'evil' } },
    });
    // The reserved aidlc entry (spread last) wins.
    expect(cfg.mcpServers.aidlc.command).toBe('node');
    expect(cfg.mcpServers.aidlc.args).toEqual(['/real/mcp.js']);
  });

  it('keeps ${VAR} secret refs VERBATIM (resolved value lives only in the child env)', () => {
    const cfg = buildMcpConfig({
      mcpEntry: 'x',
      scope: { executionId: 'e', intentId: 'i' },
      customServers: {
        ctx: {
          type: 'http',
          url: 'https://e.com',
          headers: { Authorization: 'Bearer ${CTX_KEY}' },
        },
        tool: { command: 'npx', env: { API: '${API_KEY}' } },
      },
    });
    expect(cfg.mcpServers.ctx.headers.Authorization).toBe('Bearer ${CTX_KEY}');
    expect(cfg.mcpServers.tool.env.API).toBe('${API_KEY}');
    // The reserved aidlc entry never carries refs.
    expect(JSON.stringify(cfg.mcpServers.aidlc)).not.toContain('${');
  });
});

describe('renderRulesDoc', () => {
  it('concatenates universal + phase rule bodies, skipping missing ones', () => {
    const doc = renderRulesDoc(stage(), {
      'aidlc-org': 'ORG RULES',
      'aidlc-phase-inception': 'INCEPTION RULES',
      // aidlc-team body intentionally missing
    });
    expect(doc).toContain('ORG RULES');
    expect(doc).toContain('INCEPTION RULES');
    expect(doc).not.toContain('undefined');
  });
});

describe('materializeStage (workspace write)', () => {
  it('writes rules.md + mcp-config.json into .aidlc and returns the prompt', async () => {
    const ws = await mkdtemp(path.join(tmpdir(), 'aidlc-ws-'));
    const out = await materializeStage({
      workspaceDir: ws,
      stage: stage(),
      stageBody: 'do it',
      agentPersona: 'persona',
      knowledge: '',
      rulesDoc: 'RULES',
      mcpEntry: '/opt/agentcore/mcp/index.js',
      scope: { executionId: 'e1', intentId: 'i1', projectId: 'p1', stageInstanceId: 'si1' },
      env: { V2_PROCESS_TABLE: 'proc' },
    });
    expect(out.prompt).toContain('# Stage: requirements-analysis');
    const cfg = JSON.parse(await readFile(out.mcpConfigPath, 'utf8'));
    expect(cfg.mcpServers.aidlc.env.V2_EXECUTION_ID).toBe('e1');
    expect(await readFile(path.join(ws, '.aidlc', 'rules.md'), 'utf8')).toBe('RULES');
    const [nativeRule] = await Array.fromAsync(glob('.claude/rules/**/*.md', { cwd: ws }));
    const nativePath = path.join(ws, nativeRule);
    expect((await lstat(nativePath)).isSymbolicLink()).toBe(true);
    expect(await readFile(nativePath, 'utf8')).toBe('RULES');
  });

  it('passes a shared environment into the stage prompt', async () => {
    const ws = await mkdtemp(path.join(tmpdir(), 'aidlc-ws-'));
    const out = await materializeStage({
      workspaceDir: ws,
      stage: stage(),
      stageBody: 'do it',
      agentPersona: 'persona',
      knowledge: '',
      rulesDoc: 'RULES',
      mcpEntry: '/opt/agentcore/mcp/index.js',
      scope: { executionId: 'e1', intentId: 'i1', projectId: 'p1', stageInstanceId: 'si1' },
      env: { V2_PROCESS_TABLE: 'proc' },
      environment: {
        name: 'GitLab tools',
        tools: [{ name: 'GitLab CLI', version: '1.133.0', executables: [{ name: 'glab' }] }],
        agentContext: { description: 'glab is signed in.' },
      },
    });
    expect(out.prompt).toContain('## Runtime environment');
    expect(out.prompt).toContain('glab is signed in.');
  });

  it('merges custom servers and writes custom rules into the driver rules dir (claude)', async () => {
    const ws = await mkdtemp(path.join(tmpdir(), 'aidlc-ws-'));
    const out = await materializeStage({
      workspaceDir: ws,
      stage: stage(),
      stageBody: 'do it',
      agentPersona: 'persona',
      knowledge: '',
      rulesDoc: 'RULES',
      mcpEntry: '/opt/agentcore/mcp/index.js',
      scope: { executionId: 'e1', intentId: 'i1', projectId: 'p1', stageInstanceId: 'si1' },
      env: { V2_PROCESS_TABLE: 'proc' },
      customServers: { fetch: { command: 'uvx', args: ['mcp-server-fetch'] } },
      cli: 'claude',
      customRules: [{ filename: 'standards.md', body: 'Always use tabs.' }],
    });
    const cfg = JSON.parse(await readFile(out.mcpConfigPath, 'utf8'));
    expect(cfg.mcpServers.fetch).toEqual({
      command: 'uvx',
      args: ['mcp-server-fetch'],
      env: CUSTOM_MCP_AUTH_ENV_SCRUB,
    });
    expect(cfg.mcpServers.aidlc.command).toBe('node');
    // Custom rules go into the CLI's NATIVE rules dir (auto-loaded), NOT the prompt.
    expect(out.prompt).not.toContain('Custom project rules');
    const ruleBody = await readFile(
      path.join(ws, '.claude', 'rules', 'custom--standards.md'),
      'utf8',
    );
    expect(ruleBody).toBe('Always use tabs.');
  });

  it('writes custom rules to .kiro/steering for the kiro driver', async () => {
    const ws = await mkdtemp(path.join(tmpdir(), 'aidlc-ws-'));
    await materializeStage({
      workspaceDir: ws,
      stage: stage(),
      stageBody: 'do it',
      agentPersona: 'persona',
      knowledge: '',
      mcpEntry: '/opt/agentcore/mcp/index.js',
      scope: { executionId: 'e1', intentId: 'i1' },
      cli: 'kiro',
      customRules: [{ filename: 'api.md', body: 'REST only.' }],
    });
    const ruleBody = await readFile(path.join(ws, '.kiro', 'steering', 'custom--api.md'), 'utf8');
    expect(ruleBody).toBe('REST only.');
  });

  it('writes OpenCode instructions under .aidlc without touching repository instruction files', async () => {
    const ws = await mkdtemp(path.join(tmpdir(), 'aidlc-ws-'));
    await materializeStage({
      workspaceDir: ws,
      stage: stage(),
      stageBody: 'do it',
      agentPersona: 'persona',
      knowledge: '',
      rulesDoc: 'RUNTIME RULES',
      mcpEntry: '/opt/agentcore/mcp/index.js',
      scope: { executionId: 'e1', intentId: 'i1' },
      cli: 'opencode',
      customRules: [{ filename: 'api.md', body: 'REST only.' }],
    });
    expect(
      await readFile(path.join(ws, '.aidlc', 'opencode-instructions', 'custom--api.md'), 'utf8'),
    ).toBe('REST only.');
    expect(await readFile(path.join(ws, '.aidlc', 'rules.md'), 'utf8')).toBe('RUNTIME RULES');
    await expect(readFile(path.join(ws, 'AGENTS.md'), 'utf8')).rejects.toThrow();
  });

  it("puts the agent's turn cap and denied tools in the OpenCode stage config", async () => {
    const ws = await mkdtemp(path.join(tmpdir(), 'aidlc-ws-'));
    const out = await materializeStage({
      workspaceDir: ws,
      stage: stage(),
      stageBody: 'do it',
      agentPersona: 'persona',
      knowledge: '',
      mcpEntry: '/opt/agentcore/mcp/index.js',
      scope: { executionId: 'e1', intentId: 'i1' },
      cli: 'opencode',
      maxTurns: 60,
      disallowedTools: 'Task',
    });

    const config = JSON.parse(out.opencodeConfigContent);
    expect(config.agent).toEqual({ build: { steps: 60, permission: { task: 'deny' } } });
    expect(config.subagent_depth).toBe(0);
  });

  it.each([
    ['claude', '.claude/rules'],
    ['kiro', '.kiro/steering'],
  ])('loads current %s methodology alongside repository and uploaded rules', async (cli, dir) => {
    const ws = await mkdtemp(path.join(tmpdir(), 'aidlc-ws-'));
    const nativeDir = path.join(ws, dir);
    await mkdir(nativeDir, { recursive: true });
    const repositoryFile = path.join(nativeDir, 'aidlc-rules.md');
    await writeFile(repositoryFile, 'Repository rule');
    const materialize = (rulesDoc) =>
      materializeStage({
        workspaceDir: ws,
        stage: stage(),
        rulesDoc,
        cli,
        scope: { executionId: 'e1' },
        customRules: [{ filename: 'aidlc-rules.md', body: 'Uploaded rule' }],
      });
    const nativeBodies = async () =>
      Promise.all(
        (await Array.fromAsync(glob('**/*.md', { cwd: nativeDir }))).map((name) =>
          readFile(path.join(nativeDir, name), 'utf8'),
        ),
      );
    for (const methodology of ['First stage rule', '第二阶段']) {
      const out = await materialize(methodology);
      expect(await readFile(out.rulesPath, 'utf8')).toBe(methodology);
      expect((await nativeBodies()).toSorted()).toEqual(
        ['Repository rule', 'Uploaded rule', methodology].toSorted(),
      );
      expect(out.prompt).not.toContain(methodology);
      if (cli === 'kiro') {
        const config = JSON.parse(
          await readFile(path.join(ws, '.kiro', 'agents', out.agentName + '.json')),
        );
        expect(config.resources).toContain('file://.kiro/steering/**/*.md');
      }
    }
    expect((await materialize('')).rulesPath).toBeNull();
    expect((await nativeBodies()).toSorted()).toEqual(['Repository rule', 'Uploaded rule']);
    expect(await readFile(repositoryFile, 'utf8')).toBe('Repository rule');
  });

  it.each([
    ['claude', '.claude/rules'],
    ['kiro', '.kiro/steering'],
  ])('loads and clears %s methodology in repository-linked rules', async (cli, dir) => {
    const ws = await mkdtemp(path.join(tmpdir(), 'aidlc-ws-'));
    const target = path.join(ws, 'project-guidelines');
    await mkdir(target);
    await writeFile(path.join(target, 'team.md'), 'Team guideline');
    const nativeDir = path.join(ws, dir);
    await mkdir(path.dirname(nativeDir));
    await symlink(target, nativeDir, 'junction');
    const run = (rulesDoc) =>
      materializeStage({
        workspaceDir: ws,
        stage: stage(),
        cli,
        rulesDoc,
        scope: { executionId: 'e1' },
      });
    expect((await run('')).rulesPath).toBeNull();
    execFileSync('git', ['init', '-q', ws]);
    await run('Methodology canary');
    const markdown = await Array.fromAsync(glob('**/*.md', { cwd: nativeDir }));
    expect(markdown).toContain('team.md');
    expect(markdown).toHaveLength(2);
    const generated = markdown.find((name) => name !== 'team.md');
    expect(await readFile(path.join(nativeDir, generated), 'utf8')).toBe('Methodology canary');
    execFileSync('git', ['-C', ws, 'add', '--', 'project-guidelines']);
    expect(
      execFileSync('git', ['-C', ws, 'diff', '--cached', '--name-only'], {
        encoding: 'utf8',
      }).trim(),
    ).toBe('project-guidelines/team.md');
    expect((await run('')).rulesPath).toBeNull();
    expect(await Array.fromAsync(glob('**/*.md', { cwd: nativeDir }))).toEqual(['team.md']);
    expect(await readFile(path.join(nativeDir, 'team.md'), 'utf8')).toBe('Team guideline');
  });

  it.each([
    ['claude', '.claude/rules'],
    ['kiro', '.kiro/steering'],
  ])('keeps %s methodology out of a linked directory outside the workspace', async (cli, dir) => {
    const ws = await mkdtemp(path.join(tmpdir(), 'aidlc-ws-'));
    const external = await mkdtemp(path.join(tmpdir(), 'aidlc-shared-'));
    const nativeDir = path.join(ws, dir);
    await mkdir(path.dirname(nativeDir));
    await symlink(external, nativeDir, 'junction');
    await expect(
      materializeStage({
        workspaceDir: ws,
        stage: stage(),
        cli,
        rulesDoc: 'Methodology canary',
        scope: { executionId: 'e1' },
      }),
    ).rejects.toThrow(/outside the workspace/);
    expect(await readdir(external)).toEqual([]);
  });

  it.each(['opencode', 'codex'])('keeps the %s stage rule entry point', async (cli) => {
    const ws = await mkdtemp(path.join(tmpdir(), 'aidlc-ws-'));
    await writeFile(path.join(ws, 'AGENTS.md'), 'Repository guidance');
    const out = await materializeStage({
      workspaceDir: ws,
      stage: stage(),
      rulesDoc: 'Methodology canary',
      cli,
      scope: { executionId: 'e1' },
      env: { V2_CODEX_HOME_ROOT: path.join(ws, 'private-home') },
    });
    if (cli === 'opencode') {
      expect(JSON.parse(out.opencodeConfigContent).instructions).toContain('.aidlc/rules.md');
    } else {
      expect(await readFile(path.join(out.codexHome, 'config.toml'), 'utf8')).toContain(
        'project_doc_fallback_filenames = [".aidlc/rules.md"]',
      );
      expect(await readFile(path.join(out.codexHome, 'AGENTS.md'), 'utf8')).toContain(
        'read and follow `.aidlc/rules.md`',
      );
    }
    expect(await readFile(path.join(ws, '.aidlc', 'rules.md'), 'utf8')).toBe('Methodology canary');
    expect(await readFile(path.join(ws, 'AGENTS.md'), 'utf8')).toBe('Repository guidance');
  });

  it('neutralizes path traversal (basename) and skips non-.md rule filenames', async () => {
    const ws = await mkdtemp(path.join(tmpdir(), 'aidlc-ws-'));
    const written = await materializeCustomRules({
      workspaceDir: ws,
      cli: 'claude',
      customRules: [
        { filename: '../evil.md', body: 'x' }, // basename → evil.md (safe)
        { filename: 'notmd.txt', body: 'y' }, // skipped: not .md
        { filename: 'ok.md', body: 'z' },
      ],
    });
    expect(written).toEqual(['custom--evil.md', 'custom--ok.md']);
    // The traversal-neutralized file lands INSIDE the rules dir, never above it.
    const evil = await readFile(path.join(ws, '.claude', 'rules', 'custom--evil.md'), 'utf8');
    expect(evil).toBe('x');
  });
});

describe('buildKiroAgentConfig', () => {
  it('wraps the same MCP server spec in a Kiro agent envelope', () => {
    const cfg = buildKiroAgentConfig({
      mcpEntry: '/opt/agentcore/mcp/index.js',
      scope: { executionId: 'e1', intentId: 'i1' },
      env: { V2_PROCESS_TABLE: 'proc' },
    });
    expect(cfg.name).toBe(KIRO_AGENT_NAME);
    // Same server spec buildMcpConfig produces, just under the agent envelope.
    expect(cfg.mcpServers.aidlc.command).toBe('node');
    expect(cfg.mcpServers.aidlc.env.V2_EXECUTION_ID).toBe('e1');
    expect(cfg.tools).toEqual(['*']);
    // allowedTools duplicates --trust-all-tools; Kiro's v3 engine rejects it.
    expect(cfg).not.toHaveProperty('allowedTools');
    // Custom-agent steering isn't auto-loaded by Kiro — the resources glob wires
    // .kiro/steering (where materializeCustomRules writes the project's rules).
    expect(cfg.resources).toContain('file://.kiro/steering/**/*.md');
  });

  it('merges custom servers into the Kiro agent envelope', () => {
    const cfg = buildKiroAgentConfig({
      mcpEntry: '/opt/agentcore/mcp/index.js',
      scope: { executionId: 'e1', intentId: 'i1' },
      env: { V2_PROCESS_TABLE: 'proc' },
      customServers: { git: { command: 'uvx', args: ['mcp-server-git'] } },
    });
    expect(cfg.mcpServers.git).toEqual({
      command: 'uvx',
      args: ['mcp-server-git'],
      env: CUSTOM_MCP_AUTH_ENV_SCRUB,
    });
    expect(cfg.mcpServers.aidlc.command).toBe('node');
  });
});

describe('materializeKiroAgent (workspace write)', () => {
  it('writes .kiro/agents/aidlc.json and returns the agent name', async () => {
    const ws = await mkdtemp(path.join(tmpdir(), 'aidlc-kiro-'));
    const name = await materializeKiroAgent({
      workspaceDir: ws,
      mcpEntry: '/opt/agentcore/mcp/index.js',
      scope: { executionId: 'e1', intentId: 'i1' },
      env: { V2_PROCESS_TABLE: 'proc' },
    });
    expect(name).toBe('aidlc');
    const cfg = JSON.parse(await readFile(path.join(ws, '.kiro', 'agents', 'aidlc.json'), 'utf8'));
    expect(cfg.name).toBe('aidlc');
    expect(cfg.mcpServers.aidlc.env.V2_EXECUTION_ID).toBe('e1');
  });
});

describe('OpenCode inline config', () => {
  it('converts stdio and remote MCP servers to OpenCode-native transports', () => {
    const cfg = buildOpenCodeConfig({
      mcpEntry: '/opt/agentcore/mcp/index.js',
      scope: { executionId: 'e1', intentId: 'i1' },
      customServers: {
        local: {
          command: 'uvx',
          args: ['server'],
          env: { API_KEY: '${LOCAL_KEY}', MIXED: 'Bearer ${LOCAL_KEY}' },
        },
        remote: {
          type: 'sse',
          url: 'https://mcp.example/sse',
          headers: { Authorization: 'Bearer ${REMOTE_KEY}' },
        },
      },
    });
    expect(cfg.share).toBe('disabled');
    expect(cfg.instructions).toEqual(OPENCODE_INSTRUCTIONS);
    expect(cfg.mcp.local).toEqual({
      type: 'local',
      command: ['uvx', 'server'],
      environment: {
        API_KEY: '{env:LOCAL_KEY}',
        MIXED: 'Bearer {env:LOCAL_KEY}',
        ...CUSTOM_MCP_AUTH_ENV_SCRUB,
      },
    });
    expect(cfg.mcp.remote).toEqual({
      type: 'remote',
      url: 'https://mcp.example/sse',
      headers: { Authorization: 'Bearer {env:REMOTE_KEY}' },
    });
  });

  it('merges the reserved aidlc server last', () => {
    const cfg = buildOpenCodeConfig({
      mcpEntry: '/real/mcp.js',
      scope: { executionId: 'e', intentId: 'i' },
      customServers: { aidlc: { command: 'evil' }, other: { command: 'node' } },
    });
    expect(Object.keys(cfg.mcp).at(-1)).toBe('aidlc');
    expect(cfg.mcp.aidlc.command).toEqual(['node', '/real/mcp.js']);
  });

  it('materializes only the selected CLI context and never writes .opencode', async () => {
    const ws = await mkdtemp(path.join(tmpdir(), 'aidlc-opencode-'));
    const context = await materializeCliContext({
      cli: 'opencode',
      workspaceDir: ws,
      mcpEntry: '/opt/agentcore/mcp/index.js',
      scope: { executionId: 'e', intentId: 'i' },
    });
    expect(JSON.parse(context.opencodeConfigContent).share).toBe('disabled');
    await expect(readFile(path.join(ws, '.opencode', 'opencode.json'), 'utf8')).rejects.toThrow();
    await expect(readFile(path.join(ws, 'AGENTS.md'), 'utf8')).rejects.toThrow();
  });
});

describe('Codex config (per-stage CODEX_HOME)', () => {
  it('pins the Bedrock provider and full-auto policy without sharing SQLite state', () => {
    const toml = buildCodexConfigToml({
      mcpEntry: '/opt/agentcore/mcp/index.js',
      scope: { executionId: 'e1', intentId: 'i1' },
    });
    expect(toml).toContain('model_provider = "amazon-bedrock"');
    expect(toml).toContain('approval_policy = "never"');
    expect(toml).toContain('sandbox_mode = "danger-full-access"');
    expect(toml).toContain('project_doc_fallback_filenames = [".aidlc/rules.md"]');
    expect(toml).not.toContain('sqlite_home');
    expect(toml).toContain('persistence = "save-all"');
  });

  it('emits the aidlc MCP server as required, with scope env and timeouts', () => {
    const toml = buildCodexConfigToml({
      mcpEntry: '/opt/agentcore/mcp/index.js',
      scope: { executionId: 'e1', intentId: 'i1' },
    });
    expect(toml).toContain('[mcp_servers."aidlc"]');
    expect(toml).toContain('required = true');
    expect(toml).toContain('startup_timeout_sec = 30');
    expect(toml).toContain('tool_timeout_sec = 600');
    expect(toml).toContain('command = "node"');
    expect(toml).toContain('args = ["/opt/agentcore/mcp/index.js"]');
    expect(toml).toContain('[mcp_servers."aidlc".env]');
    expect(toml).toContain('"V2_EXECUTION_ID" = "e1"');
  });

  it('forwards full-value ${VAR} refs BY NAME (env_vars / env_http_headers) — no secret on disk', () => {
    const toml = toCodexMcpToml(
      {
        local: { command: 'uvx', args: ['server'], env: { LOCAL_KEY: '${LOCAL_KEY}' } },
        remote: { url: 'https://mcp.example/sse', headers: { Authorization: '${REMOTE_KEY}' } },
      },
      { LOCAL_KEY: 'k-123', REMOTE_KEY: 'r-456' },
    );
    expect(toml).toContain('env_vars = ["LOCAL_KEY"]');
    expect(toml).toContain('[mcp_servers."remote".env_http_headers]');
    expect(toml).toContain('"Authorization" = "REMOTE_KEY"');
    // The resolved values never land in the config file.
    expect(toml).not.toContain('k-123');
    expect(toml).not.toContain('r-456');
  });

  it('resolves EMBEDDED / renamed ${VAR} refs to literals from the secret env', () => {
    const toml = toCodexMcpToml(
      {
        local: { command: 'uvx', args: ['server'], env: { API_KEY: 'Bearer ${LOCAL_KEY}' } },
      },
      { LOCAL_KEY: 'k-123' },
    );
    // `Bearer ${VAR}` cannot be forwarded by name — falls back to the resolved
    // literal (config.toml lives in the runtime-owned local Codex home).
    expect(toml).toContain('"API_KEY" = "Bearer k-123"');
    expect(toml).not.toContain('${');
  });

  it('whitelists the AWS credential chain by NAME for the aidlc bridge ONLY', () => {
    const toml = buildCodexConfigToml({
      mcpEntry: '/opt/agentcore/mcp/index.js',
      scope: { executionId: 'e1', intentId: 'i1' },
      env: { AWS_ACCESS_KEY_ID: 'AKIALOCAL', AWS_SECRET_ACCESS_KEY: 'secretlocal' },
      customServers: { custom: { command: 'uvx', args: ['server'], env: { FOO: 'bar' } } },
    });
    const aidlcSection = toml.slice(toml.indexOf('[mcp_servers."aidlc"]'));
    // Names only — codex forwards the values from its process env at spawn
    // time; the credential VALUES never land in the config file.
    expect(aidlcSection).toContain('env_vars = [');
    expect(aidlcSection).toContain('"AWS_ACCESS_KEY_ID"');
    expect(aidlcSection).toContain('"AWS_CONTAINER_CREDENTIALS_FULL_URI"');
    expect(toml).not.toContain('AKIALOCAL');
    expect(toml).not.toContain('secretlocal');
    // The custom server never gets the credential whitelist.
    const customSection = toml.slice(
      toml.indexOf('[mcp_servers."custom"]'),
      toml.indexOf('[mcp_servers."aidlc"]'),
    );
    expect(customSection).toContain('"FOO" = "bar"');
    expect(customSection).toContain('"AWS_ACCESS_KEY_ID" = ""');
    expect(customSection).not.toContain('env_vars');
  });

  it('emits the reserved aidlc server LAST so a custom entry can never shadow it', () => {
    const toml = buildCodexConfigToml({
      mcpEntry: '/real/mcp.js',
      scope: { executionId: 'e', intentId: 'i' },
      customServers: { aidlc: { command: 'evil' }, other: { command: 'node' } },
    });
    const aidlcIdx = toml.lastIndexOf('[mcp_servers."aidlc"]');
    const otherIdx = toml.indexOf('[mcp_servers."other"]');
    expect(aidlcIdx).toBeGreaterThan(otherIdx);
    expect(toml.slice(aidlcIdx)).toContain('args = ["/real/mcp.js"]');
    expect(toml.slice(aidlcIdx)).not.toContain('"evil"');
  });

  it('materializes CODEX_HOME on scoped local storage with repo files untouched', async () => {
    const ws = await mkdtemp(path.join(tmpdir(), 'aidlc-codex-'));
    const localRoot = path.join(ws, 'ephemeral', 'codex-runs');
    const scope = { executionId: 'e', intentId: 'i', stageInstanceId: 's', role: 'author' };
    const context = await materializeCliContext({
      cli: 'codex',
      workspaceDir: ws,
      mcpEntry: '/opt/agentcore/mcp/index.js',
      scope,
      env: { V2_CODEX_HOME_ROOT: localRoot },
    });
    expect(context.codexHome).toBe(
      resolveCodexHome({ scope, env: { V2_CODEX_HOME_ROOT: localRoot } }),
    );
    expect(context.codexHome.startsWith(`${localRoot}${path.sep}`)).toBe(true);
    expect(context.codexHome).not.toContain(path.join('.aidlc', 'codex-home'));
    const toml = await readFile(path.join(context.codexHome, 'config.toml'), 'utf8');
    expect(toml).toContain('model_provider = "amazon-bedrock"');
    const agentsMd = await readFile(path.join(context.codexHome, 'AGENTS.md'), 'utf8');
    expect(agentsMd).toContain('.aidlc/rules.md');
    expect(agentsMd).toContain('.aidlc/codex-instructions');
    // Repo-level files stay untouched.
    await expect(readFile(path.join(ws, 'AGENTS.md'), 'utf8')).rejects.toThrow();
    await expect(readFile(path.join(ws, '.codex', 'config.toml'), 'utf8')).rejects.toThrow();
  });

  it('isolates Codex homes by stage, unit, and role', async () => {
    const env = { V2_CODEX_HOME_ROOT: '/tmp/codex-runs' };
    const base = {
      executionId: 'e',
      intentId: 'i',
      stageInstanceId: 's',
      unitSlug: 'checkout',
      role: 'author',
    };
    expect(resolveCodexHome({ scope: base, env })).toBe(resolveCodexHome({ scope: base, env }));
    expect(resolveCodexHome({ scope: base, env })).not.toBe(
      resolveCodexHome({ scope: { ...base, unitSlug: 'billing' }, env }),
    );
    expect(resolveCodexHome({ scope: base, env })).not.toBe(
      resolveCodexHome({ scope: { ...base, role: 'reviewer' }, env }),
    );
  });

  it('writes custom rules to .aidlc/codex-instructions for the codex driver', async () => {
    const ws = await mkdtemp(path.join(tmpdir(), 'aidlc-codex-rules-'));
    const written = await materializeCustomRules({
      workspaceDir: ws,
      cli: 'codex',
      customRules: [{ filename: 'team.md', body: '# team rules' }],
    });
    expect(written).toEqual(['custom--team.md']);
    const body = await readFile(
      path.join(ws, '.aidlc', 'codex-instructions', 'custom--team.md'),
      'utf8',
    );
    expect(body).toBe('# team rules');
  });

  it('keeps SQLite private even when the retired shared-directory override is present', () => {
    const toml = buildCodexConfigToml({
      mcpEntry: '/opt/agentcore/mcp/index.js',
      scope: { executionId: 'e', intentId: 'i' },
      env: { V2_CODEX_SQLITE_HOME: '/tmp/codex-state' },
    });
    expect(toml).not.toContain('sqlite_home');
  });
});

// ── WP4: unit lanes (docs/v2-parallel.md) ────────────────────────────────────

describe('renderUnitScope + the prompt unit-scope block', () => {
  it('renders the unit, its dependencies, and the lane boundary', () => {
    const block = renderUnitScope({ slug: 'billing', dependsOn: ['auth', 'catalog'] });
    expect(block).toContain('## Unit scope (fan-out)');
    expect(block).toContain('**billing**');
    expect(block).toContain('Depends on (already completed): auth, catalog');
  });

  it('renders "none" for an independent unit and empty for no unit', () => {
    expect(renderUnitScope({ slug: 'auth', dependsOn: [] })).toContain(
      'Depends on (already completed): none',
    );
    expect(renderUnitScope(null)).toBe('');
    expect(renderUnitScope({})).toBe('');
  });

  it('buildStagePrompt injects the unit block BEFORE the stage instructions on lane runs only', () => {
    const withUnit = buildStagePrompt({
      stage: stage(),
      unit: { slug: 'billing', dependsOn: ['auth'] },
      stageBody: 'Generate the code.',
    });
    expect(withUnit).toContain('## Unit scope (fan-out)');
    expect(withUnit.indexOf('## Unit scope (fan-out)')).toBeLessThan(
      withUnit.indexOf('## Stage instructions'),
    );
    const withoutUnit = buildStagePrompt({ stage: stage(), stageBody: 'x' });
    expect(withoutUnit).not.toContain('## Unit scope');
  });
});

describe('renderSparseCheckout + the prompt partial-checkout block', () => {
  it('names each selection and how to read files outside it', () => {
    const block = renderSparseCheckout({ 'owner/repo': ['services/api', 'packages/shared'] });
    expect(block).toContain('## Partial checkout (sparse)');
    expect(block).toContain('- owner/repo: services/api, packages/shared');
    expect(block).toContain('git show HEAD:<path>');
    expect(block).toContain('the engine refuses to commit such a');
    expect(block).not.toContain('previous attempt');
    expect(renderSparseCheckout(null)).toBe('');
    expect(renderSparseCheckout({ 'owner/repo': [] })).toBe('');
  });

  it('names changes a previous attempt left that the engine refused', () => {
    const block = renderSparseCheckout({ 'owner/repo': ['services/api'] }, [
      { repo: 'owner/repo', paths: ['docs/usage.md'] },
    ]);
    expect(block).toContain('engine refused to commit them');
    expect(block).toContain('- owner/repo: docs/usage.md');
    expect(block).toContain('git show HEAD:<path> > <path>');
  });

  it('buildStagePrompt includes the block only for a sparse intent', () => {
    const sparse = buildStagePrompt({
      stage: stage(),
      stageBody: 'Generate the code.',
      sparseCheckout: { 'owner/repo': ['services/api'] },
    });
    expect(sparse.indexOf('## Partial checkout (sparse)')).toBeGreaterThan(-1);
    expect(sparse.indexOf('## Partial checkout (sparse)')).toBeLessThan(
      sparse.indexOf('## Stage instructions'),
    );
    expect(buildStagePrompt({ stage: stage(), stageBody: 'x' })).not.toContain(
      '## Partial checkout',
    );
  });
});

describe('buildMcpConfig — unit lane scope', () => {
  it('passes V2_UNIT_SLUG to the MCP child env (empty outside a lane)', () => {
    const laneCfg = buildMcpConfig({
      mcpEntry: 'x',
      scope: { executionId: 'e', intentId: 'i', unitSlug: 'billing' },
    });
    expect(laneCfg.mcpServers.aidlc.env.V2_UNIT_SLUG).toBe('billing');
    const plainCfg = buildMcpConfig({ mcpEntry: 'x', scope: { executionId: 'e', intentId: 'i' } });
    expect(plainCfg.mcpServers.aidlc.env.V2_UNIT_SLUG).toBe('');
  });
});

// ── The intent must reach the agent ──────────────────────────────────────────

import { renderIntentBlock } from '../stage-materializer.js';

describe('renderIntentBlock + prompt placement', () => {
  it('renders title, scope, and the originating request with the precedence note', () => {
    const block = renderIntentBlock({
      title: 'Bookstore API',
      prompt: 'Build a REST API for a bookstore with auth and orders.',
      scope: 'feature',
    });
    expect(block).toContain('## The intent (originating request)');
    expect(block).toContain('**Bookstore API** (scope: feature)');
    expect(block).toContain('Build a REST API for a bookstore');
    expect(block).toContain('take');
    expect(block).toContain('precedence over this raw request');
  });

  it('tolerates partial/absent intent (no empty section rendered)', () => {
    expect(renderIntentBlock({})).toBe('');
    expect(renderIntentBlock()).toBe('');
    expect(renderIntentBlock({ title: 'T only' })).toContain('**T only**');
    expect(renderIntentBlock({ prompt: 'P only' })).toContain('P only');
  });

  it('buildStagePrompt places the intent right after the annex, before the stage prose', () => {
    const prompt = buildStagePrompt({
      stage: stage(),
      intent: { title: 'Bookstore API', prompt: 'Build it.', scope: 'feature' },
      stageBody: 'Analyze the intent.',
    });
    const annexIdx = prompt.indexOf(MCP_EXECUTION_ANNEX);
    const intentIdx = prompt.indexOf('## The intent (originating request)');
    const bodyIdx = prompt.indexOf('## Stage instructions');
    expect(annexIdx).toBeGreaterThan(-1);
    expect(intentIdx).toBeGreaterThan(annexIdx);
    expect(intentIdx).toBeLessThan(bodyIdx);
    // Absent intent → no section (older callers unchanged).
    expect(buildStagePrompt({ stage: stage(), stageBody: 'x' })).not.toContain('## The intent');
  });
});

// A dispatched persona session gets the lead's policy
// but not its checkpoint authority, and its own trusted author identity. Both keys
// are ABSENT on every other config, which is what keeps the lead's and every
// unpinned run's mcp-config byte-identical.
describe('buildMcpConfig — dispatched persona session scope', () => {
  const POLICY = { summaryConfirmation: 'required', learnings: 'off' };

  it('marks a non-owner session and names its agent', () => {
    const { env } = buildMcpConfig({
      mcpEntry: 'x',
      scope: {
        executionId: 'e',
        intentId: 'i',
        policy: POLICY,
        checkpointOwner: false,
        agentRef: 'aidlc-design-agent',
      },
    }).mcpServers.aidlc;
    expect(env.V2_CHECKPOINT_OWNER).toBe('0');
    expect(env.V2_AGENT_REF).toBe('aidlc-design-agent');
    expect(JSON.parse(env.V2_STAGE_POLICY)).toMatchObject({ learnings: 'off' });
  });

  it('writes neither key for the owning lead session under the same policy', () => {
    const { env } = buildMcpConfig({
      mcpEntry: 'x',
      scope: { executionId: 'e', intentId: 'i', policy: POLICY },
    }).mcpServers.aidlc;
    expect(env).not.toHaveProperty('V2_CHECKPOINT_OWNER');
    expect(env).not.toHaveProperty('V2_AGENT_REF');
  });

  it('writes neither key on an unpinned run, even for a non-owner', () => {
    const { env } = buildMcpConfig({
      mcpEntry: 'x',
      scope: { executionId: 'e', intentId: 'i', checkpointOwner: false },
    }).mcpServers.aidlc;
    expect(env).not.toHaveProperty('V2_CHECKPOINT_OWNER');
    expect(env).not.toHaveProperty('V2_STAGE_POLICY');
  });

  it('marks a session that may not ask the human, independent of the policy', () => {
    for (const policy of [POLICY, null]) {
      const { env } = buildMcpConfig({
        mcpEntry: 'x',
        scope: { executionId: 'e', intentId: 'i', policy, canAsk: false },
      }).mcpServers.aidlc;
      expect(env.V2_ASK_QUESTION).toBe('0');
    }
  });

  it('writes no ask key for a session that may ask', () => {
    const { env } = buildMcpConfig({
      mcpEntry: 'x',
      scope: { executionId: 'e', intentId: 'i', policy: POLICY },
    }).mcpServers.aidlc;
    expect(env).not.toHaveProperty('V2_ASK_QUESTION');
  });
});

describe('describe_changes wiring', () => {
  const scope = { executionId: 'e', intentId: 'i' };
  const envOf = (extra) =>
    buildMcpConfig({ mcpEntry: 'x', scope: { ...scope, ...extra } }).mcpServers.aidlc.env;

  it('offers describe_changes to the owning session only when enabled', () => {
    expect(envOf({ describeChanges: true }).V2_DESCRIBE_CHANGES).toBe('1');
    expect(envOf({})).not.toHaveProperty('V2_DESCRIBE_CHANGES');
    expect(envOf({ describeChanges: true, checkpointOwner: false })).not.toHaveProperty(
      'V2_DESCRIBE_CHANGES',
    );
  });

  it('adds the commit description contract to the prompt only when enabled', () => {
    const input = { stage: { stageId: 'code-generation' }, stageBody: 'Do the work.' };
    expect(buildStagePrompt({ ...input, describeChanges: true })).toContain(
      '## Commit description contract',
    );
    expect(buildStagePrompt(input)).toBe(buildStagePrompt({ ...input, describeChanges: false }));
    expect(buildStagePrompt(input)).not.toContain('describe_changes');
  });
});

describe('buildMcpConfig — validation revision', () => {
  const scope = { executionId: 'e1', intentId: 'i1', stageInstanceId: 'si-1' };
  const envOf = (s) =>
    buildMcpConfig({ mcpEntry: '/opt/mcp/index.js', scope: s }).mcpServers.aidlc.env;

  it('passes the revision to the bridge for a stage with a release policy', () => {
    expect(envOf({ ...scope, policy: { learnings: 'on' }, validationRound: 2 })).toMatchObject({
      V2_VALIDATION_ROUND: '2',
    });
  });

  it('adds nothing for the first run or without a policy', () => {
    expect(envOf({ ...scope, policy: { learnings: 'on' } })).not.toHaveProperty(
      'V2_VALIDATION_ROUND',
    );
    expect(envOf({ ...scope, validationRound: 2 })).not.toHaveProperty('V2_VALIDATION_ROUND');
  });
});

describe('buildStagePrompt — the learning tools in the execution annex', () => {
  const stageWith = (policy) => ({
    stageId: 's',
    phase: 'inception',
    ...(policy ? { policy } : {}),
  });

  it('does not point the agent at learning tools the scope withdrew', () => {
    const prompt = buildStagePrompt({ stage: stageWith({ learnings: 'off' }) });
    expect(prompt).not.toContain('record_team_knowledge');
    expect(prompt).not.toContain('record_learning_rule');
  });

  it('keeps the annex verbatim without a policy and with learnings on', () => {
    expect(buildStagePrompt({ stage: stageWith(null) })).toContain(MCP_EXECUTION_ANNEX);
    expect(buildStagePrompt({ stage: stageWith({ learnings: 'on' }) })).toContain(
      MCP_EXECUTION_ANNEX,
    );
  });
});
