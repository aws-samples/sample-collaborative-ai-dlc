import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const lib = join(root, 'scripts/lib/terraform-filters.sh');

const esc = '\x1b';
// What `terraform apply` prints to a pipe: coloured, with the output list last.
const applyOutput = [
  'module.api.aws_lambda_function.this: Modifying...',
  'Warning: Argument is deprecated',
  `${esc}[0m${esc}[1m${esc}[32m`,
  `Apply complete! Resources: 0 added, 1 changed, 0 destroyed.${esc}[0m`,
  `${esc}[0m${esc}[1m${esc}[32m`,
  'Outputs:',
  '',
  `${esc}[0mmarker_arn = "arn:aws:iam::000000000000:role/marker"`,
  'outputs_line = "Outputs:"',
  '',
].join('\n');

test('tf_hide_apply_outputs keeps the apply lines and drops the output list', () => {
  const result = spawnSync('/bin/bash', ['-c', 'source "$LIB"\ntf_hide_apply_outputs'], {
    encoding: 'utf8',
    env: { ...process.env, LIB: lib },
    input: applyOutput,
  });
  assert.equal(result.status, 0, result.stderr);
  // The colour Terraform leaves open is reset where the list is dropped.
  assert.equal(result.stdout, `${applyOutput.split('Outputs:')[0]}${esc}[0m`);
});

test('tf_hide_apply_outputs passes an Outputs: line that comes before Apply complete!', () => {
  // A provisioner or a future Terraform line must not start the hiding early.
  const early = [
    'module.api.null_resource.this (local-exec):',
    'Outputs:',
    'module.api.null_resource.this: Creation complete after 1s',
    'Apply complete! Resources: 1 added, 0 changed, 0 destroyed.',
    '',
    'Outputs:',
    '',
    'marker_arn = "arn:aws:iam::000000000000:role/marker"',
    '',
  ].join('\n');
  const result = spawnSync('/bin/bash', ['-c', 'source "$LIB"\ntf_hide_apply_outputs'], {
    encoding: 'utf8',
    env: { ...process.env, LIB: lib },
    input: early,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, `${early.split('\n').slice(0, 5).join('\n')}\n`);
});

for (const summary of [
  `${esc}[1mApply complete! Resources: 0 added, 1 changed, 0 destroyed.${esc}[0m`,
  'Destroy complete! Resources: 3 destroyed.',
]) {
  test(`tf_hide_apply_outputs drops the output list after ${JSON.stringify(summary.replace(esc, '<ESC>').slice(0, 24))}`, () => {
    // A colour code on the summary line itself, and the destroy summary.
    const input = [
      summary,
      '',
      'Outputs:',
      '',
      'marker_arn = "arn:aws:iam::000000000000:role/marker"',
      '',
    ].join('\n');
    const result = spawnSync('/bin/bash', ['-c', 'source "$LIB"\ntf_hide_apply_outputs'], {
      encoding: 'utf8',
      env: { ...process.env, LIB: lib },
      input,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stdout, /marker_arn|Outputs:/);
    assert.match(result.stdout, /complete! Resources:/);
  });
}

test('tf_hide_apply_outputs keeps a plain-text apply without an output list', () => {
  const plain = 'Apply complete! Resources: 0 added, 0 changed, 0 destroyed.\n';
  const result = spawnSync('/bin/bash', ['-c', 'source "$LIB"\ntf_hide_apply_outputs'], {
    encoding: 'utf8',
    env: { ...process.env, LIB: lib },
    input: plain,
  });
  assert.equal(result.stdout, plain);
});

// What `terraform init` prints to a pipe, coloured, with the plugin cache.
const initLines = [
  `${esc}[0m${esc}[1mInitializing modules...${esc}[0m`,
  '- api in modules/api',
  'Downloading registry.terraform.io/terraform-aws-modules/lambda/aws 8.13.4 for api.handler...',
  '- api.handler in .terraform/modules/api.handler',
  '- test.tests.lambda-packaging.initial_build in tests/fixtures/lambda-packaging',
  '',
  `${esc}[0m${esc}[1mInitializing provider plugins...${esc}[0m`,
  '- terraform.io/builtin/terraform is built in to Terraform',
  '- Reusing previous version of hashicorp/aws from the dependency lock file',
  '- Reusing previous version of hashicorp/null from the dependency lock file',
  '- Using hashicorp/aws v6.56.0 from the shared cache directory',
  '- Using hashicorp/null v3.3.0 from the shared cache directory',
  `${esc}[33m╷${esc}[0m`,
  `${esc}[33m│${esc}[0m ${esc}[1m${esc}[33mWarning: ${esc}[0m${esc}[1mIncomplete lock file information for providers${esc}[0m`,
  `${esc}[33m╵${esc}[0m`,
  `${esc}[0m${esc}[1m${esc}[32mTerraform has been successfully initialized!${esc}[0m`,
];
const summarizeInit = (input) =>
  spawnSync('/bin/bash', ['-c', 'source "$LIB"\ntf_summarize_init'], {
    encoding: 'utf8',
    env: { ...process.env, LIB: lib },
    input,
  });

test('tf_summarize_init replaces the module and provider lines with counts', () => {
  const result = summarizeInit(`${initLines.join('\n')}\n`);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    result.stdout,
    `${[
      initLines[0],
      'Installed 3 modules (1 downloaded).',
      '',
      initLines[6],
      initLines[7],
      'Using 2 providers from the shared cache directory.',
      ...initLines.slice(12),
    ].join('\n')}\n`,
  );
});

test('tf_summarize_init keeps the provider installs of a run without the cache', () => {
  // A first run, or CI without the cache, shows each provider it downloads.
  const input = [
    '- Finding hashicorp/aws versions matching "~> 6.0"...',
    '- Installing hashicorp/aws v6.56.0...',
    '- Installed hashicorp/aws v6.56.0 (signed by HashiCorp)',
    '',
  ].join('\n');
  assert.equal(summarizeInit(input).stdout, input);
});

test('tf_summarize_init prints no pending count after init stops on an error', () => {
  // Terraform's error goes to stderr right away; a count printed when the
  // stream ends would come after it.
  const result = summarizeInit(`${initLines.slice(0, 4).join('\n')}\n`);
  assert.equal(result.stdout, `${initLines[0]}\n`);
});

// What `terraform plan` prints to a pipe: the refresh lines first, coloured.
const refreshLines = [
  `${esc}[0m${esc}[1mmodule.api.aws_lambda_function.this[0]: Refreshing state... [id=api-handler]${esc}[0m`,
  `${esc}[0m${esc}[1mdata.aws_caller_identity.current: Reading...${esc}[0m${esc}[0m`,
  `${esc}[0m${esc}[1mmodule.network.aws_subnet.private["a b"]: Refreshing state... [id=subnet-0example]${esc}[0m`,
  `${esc}[0m${esc}[1mdata.aws_caller_identity.current: Still reading... [10s elapsed]${esc}[0m`,
  `${esc}[0m${esc}[1mdata.aws_caller_identity.current: Read complete after 11s [id=000000000000]${esc}[0m`,
  `${esc}[0m${esc}[1mdata.aws_region.current: Read complete after 0s${esc}[0m`,
];
const planLines = [
  '',
  'Terraform will perform the following actions:',
  '  # module.api.aws_lambda_function.this[0] will be updated in-place',
  '      id = "api-handler"',
  '    # (resource "x": Refreshing state... [id=quoted] stays, it is indented)',
  'Warning: Argument is deprecated',
  `${esc}[1mPlan:${esc}[0m ${esc}[0m0 to add, 1 to change, 0 to destroy.`,
];
const hidePlanRefresh = (input, env = {}) =>
  spawnSync('/bin/bash', ['-c', 'source "$LIB"\ntf_hide_plan_refresh'], {
    encoding: 'utf8',
    env: { ...process.env, LIB: lib, ...env },
    input,
  });
const started = 'Refreshing the deployed resources...\n';
const refreshing = (count, from = 0) =>
  Array.from(
    { length: count },
    (_, index) =>
      `module.api.aws_iam_role.r${from + index}: Refreshing state... [id=role-${from + index}]`,
  );

test('tf_hide_plan_refresh replaces the refresh lines with their count', () => {
  const result = hidePlanRefresh(`${[...refreshLines, ...planLines].join('\n')}\n`);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    result.stdout,
    `${started}Refreshed 2 resources and read 2 data sources.\n${planLines.join('\n')}\n`,
  );
});

test('tf_hide_plan_refresh also drops refresh lines named by a resource identity', () => {
  // Newer providers name some resources by identity instead of [id=...], as
  // a deployed stack's AgentCore gateway does.
  const identityLines = [
    `${esc}[0m${esc}[1mmodule.agentcore.aws_bedrockagentcore_gateway.mcp[0]: Refreshing state... [name=collaborative-ai-dlc-mcp-dev]${esc}[0m`,
    `${esc}[0m${esc}[1mmodule.agentcore.aws_bedrockagentcore_gateway_target.custom["echo"]: Refreshing state... [name=echo]${esc}[0m`,
    `${esc}[0m${esc}[1mdata.aws_iam_role.this: Read complete after 0s [arn=arn:aws:iam::000000000000:role/x]${esc}[0m`,
  ];
  const result = hidePlanRefresh(
    `${[...refreshLines, ...identityLines, ...planLines].join('\n')}\n`,
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    result.stdout,
    `${started}Refreshed 4 resources and read 3 data sources.\n${planLines.join('\n')}\n`,
  );
});

test('tf_hide_plan_refresh counts refresh lines when the plan stops after them', () => {
  const result = hidePlanRefresh(`${refreshLines.slice(0, 3).join('\n')}\n`);
  assert.equal(result.stdout, `${started}Refreshed 2 resources and read 0 data sources.\n`);
});

test('tf_hide_plan_refresh prints a running count every 250 lines, with the Lambda packages', () => {
  const packageRead =
    'module.api.module.handler_package.data.external.package: Read complete after 12s [id=-]';
  const result = hidePlanRefresh(
    `${[...refreshing(249), packageRead, ...refreshing(300, 249)].join('\n')}\n`,
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    result.stdout,
    `${started}  Read 250 resources and data sources so far (Lambda packages built: 1)...\n` +
      '  Read 500 resources and data sources so far (Lambda packages built: 1)...\n' +
      'Refreshed 549 resources and read 1 data sources.\n',
  );
});

test('tf_hide_plan_refresh keeps its count across a line in the middle of the refresh', () => {
  // A warning, say. The start line is not repeated and the count does not
  // start over, so the last totals line holds every refresh line.
  const result = hidePlanRefresh(
    `${[...refreshing(3), 'Warning: a provider note', ...refreshing(2, 3)].join('\n')}\n`,
  );
  assert.equal(
    result.stdout,
    `${started}Refreshed 3 resources and read 0 data sources.\n` +
      'Warning: a provider note\n' +
      'Refreshed 5 resources and read 0 data sources.\n',
  );
});

test('tf_hide_plan_refresh notes a data source that reads for 30 s or more, with its address', () => {
  const slow = 'module.agentcore.module.runtime_package.data.external.package';
  const result = hidePlanRefresh(
    `${[
      ...refreshing(1),
      ...['10s', '20s', '30s', '40s', '50s', '1m0s', '1m10s'].map(
        (elapsed) => `${esc}[0m${esc}[1m${slow}: Still reading... [${elapsed} elapsed]${esc}[0m`,
      ),
    ].join('\n')}\n`,
  );
  assert.equal(
    result.stdout,
    `${started}  Read 1 resources and data sources so far; ${slow} still reading after 30s...\n` +
      `  Read 1 resources and data sources so far; ${slow} still reading after 60s...\n` +
      'Refreshed 1 resources and read 0 data sources.\n',
  );
});

test('tf_hide_plan_refresh notes each data source that reads for 30 s or more', () => {
  const first = 'module.api.module.intents_package.data.external.package';
  const second = 'data.aws_iam_policy_document.slow["a key"]';
  const still = (address, elapsed) =>
    `${esc}[0m${esc}[1m${address}: Still reading... [${elapsed} elapsed]${esc}[0m`;
  const result = hidePlanRefresh(
    `${[
      ...refreshing(1),
      still(first, '30s'),
      still(second, '30s'),
      still(first, '40s'),
      still(second, '1m0s'),
    ].join('\n')}\n`,
  );
  assert.equal(
    result.stdout,
    `${started}  Read 1 resources and data sources so far; ${first} still reading after 30s...\n` +
      `  Read 1 resources and data sources so far; ${second} still reading after 30s...\n` +
      `  Read 1 resources and data sources so far; ${second} still reading after 60s...\n` +
      'Refreshed 1 resources and read 0 data sources.\n',
  );
});

test('tf_hide_plan_refresh rewrites the count in place on a terminal', () => {
  const result = hidePlanRefresh(`${[...refreshing(25), ...planLines.slice(1, 2)].join('\n')}\n`, {
    AIDLC_UI_TTY: '1',
  });
  assert.equal(
    result.stdout,
    `${started}\r  Read 10 resources and data sources so far (Lambda packages built: 0)...${esc}[K` +
      `\r  Read 20 resources and data sources so far (Lambda packages built: 0)...${esc}[K\n` +
      `Refreshed 25 resources and read 0 data sources.\n${planLines[1]}\n`,
  );
});

test('tf_hide_plan_refresh prints nothing extra for a plan without refresh lines', () => {
  const input = `${planLines.join('\n')}\n`;
  assert.equal(hidePlanRefresh(input).stdout, input);
});

// Runs the refresh filter with a terminal on stdout, as a person's shell has.
const onTerminal = (input, term) => {
  const program = `
import os, pty, sys
pid, fd = pty.fork()
if pid == 0:
    os.execvp("bash", ["bash", "-c", 'source "$LIB"; tf_hide_plan_refresh < "$INPUT"'])
out = b""
while True:
    try:
        chunk = os.read(fd, 4096)
    except OSError:
        break
    if not chunk:
        break
    out += chunk
os.waitpid(pid, 0)
sys.stdout.write(out.decode())
`;
  const directory = mkdtempSync(join(tmpdir(), 'aidlc-tty-'));
  try {
    writeFileSync(join(directory, 'input'), input);
    const env = { ...process.env, LIB: lib, INPUT: join(directory, 'input'), TERM: term };
    delete env.AIDLC_UI_TTY;
    return spawnSync('python3', ['-c', program], { encoding: 'utf8', env }).stdout;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
};

test('tf_hide_plan_refresh rewrites in place on a terminal, but not on a dumb one', () => {
  const input = `${refreshing(25).join('\n')}\n`;
  assert.ok(
    onTerminal(input, 'xterm-256color').includes('\r  Read 20 resources and data sources so far'),
  );
  const dumb = onTerminal(input, 'dumb');
  assert.ok(!dumb.includes('\r  Refreshed') && !dumb.includes(`${esc}[K`), JSON.stringify(dumb));
  assert.match(dumb, /Refreshed 25 resources and read 0 data sources\./);
});

// Ctrl-C (SIGINT) and a CI cancel (SIGTERM) signal the whole process group.
// Each filter must keep passing Terraform's lines, as they arrive, until
// Terraform itself exits. A fake Terraform in the same group ignores the
// signal, as Terraform does while it shuts down, and prints its last line
// only after the signal.
for (const [filterName, signalName] of [
  'tf_hide_apply_outputs',
  'tf_hide_plan_refresh',
  'tf_summarize_init',
].flatMap((name) => ['SIGINT', 'SIGTERM'].map((sig) => [name, sig]))) {
  test(`${filterName} outlives a ${signalName} to its process group`, async (t) => {
    const script = [
      'source "$LIB"',
      "fake_terraform() { trap '' INT TERM; printf 'Stopping operation...\\n'; read -r _ || true; printf 'Apply cancelled.\\n'; }",
      `fake_terraform | ${filterName}`,
    ].join('\n');
    const filter = spawn('/bin/bash', ['-c', script], {
      env: { ...process.env, LIB: lib },
      detached: true,
      stdio: ['pipe', 'pipe', 'inherit'],
    });
    t.after(() => {
      try {
        process.kill(-filter.pid, 'SIGKILL');
      } catch {
        // Already exited.
      }
    });
    filter.stdin.on('error', () => {});
    let stdout = '';
    const firstLine = new Promise((arrived) =>
      filter.stdout.on('data', (chunk) => {
        stdout += chunk;
        arrived(true);
      }),
    );
    const closed = new Promise((exited) =>
      filter.on('close', (code, signal) => exited({ code, signal })),
    );
    // Each line reaches the terminal as Terraform prints it.
    assert.ok(await Promise.race([firstLine, delay(2000, false)]), 'the first line was held back');
    process.kill(-filter.pid, signalName);
    await delay(200);
    // Lets the fake Terraform print its last line. On SIGTERM the bash -c
    // wrapper has died, as deploy-terraform.sh would, and Node has already
    // closed this pipe, which does the same.
    filter.stdin.end('\n');
    const exit = await closed;
    if (signalName === 'SIGINT') assert.deepEqual(exit, { code: 0, signal: null });
    assert.equal(stdout, 'Stopping operation...\nApply cancelled.\n');
  });
}
