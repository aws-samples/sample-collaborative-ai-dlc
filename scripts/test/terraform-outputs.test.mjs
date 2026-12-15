import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
// The scripts mask deployment values when GITHUB_ACTIONS is true, which CI
// sets for this process too; each test that wants the masks sets it itself.
delete process.env.GITHUB_ACTIONS;
const lib = join(root, 'scripts/lib/terraform-outputs.sh');

const bash = (source, env = {}) =>
  spawnSync('/bin/bash', ['-c', `set -euo pipefail\nsource "$LIB"\n${source}`], {
    encoding: 'utf8',
    env: { ...process.env, LIB: lib, ...env },
  });

// Values as `terraform output -json` prints them. Terraform leaves null
// outputs out of that object, so a null output is a missing one.
const outputs = {
  text: 'He said "olá" — with  spaces',
  enabled: true,
  count: 42,
  ratio: 1.5,
  hosts: ['a.example.com', 'b.example.com'],
  provider: { name: 'Corp', claims: { email: 'email' } },
  multiline: 'first line\nsecond line',
  empty: '',
};
const outputsJson = JSON.stringify(
  Object.fromEntries(
    Object.entries(outputs).map(([name, value]) => [name, { sensitive: false, value }]),
  ),
);
const lookup = (name, format) =>
  bash('TF_OUTPUTS_JSON="$OUTPUTS"\ntf_output_value "$NAME" "$FORMAT"', {
    OUTPUTS: outputsJson,
    NAME: name,
    FORMAT: format,
  });

// [name, format, what `terraform output -<format> NAME` prints]
const found = [
  ['text', 'raw', outputs.text],
  ['enabled', 'raw', 'true'],
  ['count', 'raw', '42'],
  ['ratio', 'raw', '1.5'],
  ['multiline', 'raw', outputs.multiline],
  ['empty', 'raw', ''],
  ['text', 'json', JSON.stringify(outputs.text)],
  ['enabled', 'json', 'true'],
  ['hosts', 'json', '["a.example.com","b.example.com"]'],
  ['provider', 'json', '{"name":"Corp","claims":{"email":"email"}}'],
  ['empty', 'json', '""'],
];
for (const [name, format, expected] of found) {
  test(`tf_output_value prints ${name} like terraform output -${format}`, () => {
    const result = lookup(name, format);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, expected);
  });
}

// [name, format, Terraform's error summary]
const refused = [
  ['missing', 'raw', 'Error: Output "missing" not found'],
  ['missing', 'json', 'Error: Output "missing" not found'],
  ['constructor', 'raw', 'Error: Output "constructor" not found'],
  ['hosts', 'raw', 'Error: Unsupported value for raw output'],
  ['provider', 'raw', 'Error: Unsupported value for raw output'],
];
for (const [name, format, summary] of refused) {
  test(`tf_output_value fails for ${name} like terraform output -${format}`, () => {
    const result = lookup(name, format);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr.split('\n')[0], summary);
  });
}

test('tf_output_value without a load fails instead of printing nothing', () => {
  const result = bash('tf_output_value text');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Terraform outputs not loaded/);
});

const fakeTerraform = (t, script) => {
  const directory = mkdtempSync(join(tmpdir(), 'aidlc-tf-outputs-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const bin = join(directory, 'bin');
  mkdirSync(bin);
  writeFileSync(
    join(bin, 'terraform'),
    `#!/bin/bash\nprintf '%s\\n' "$*" >> "${directory}/calls"\n${script}\n`,
    { mode: 0o755 },
  );
  return { bin, calls: () => readFileSync(join(directory, 'calls'), 'utf8') };
};

test('tf_outputs_load reads every output with one call and passes global options', (t) => {
  const terraform = fakeTerraform(t, `printf '%s' "$OUTPUTS"`);
  const result = bash(
    'tf_outputs_load -chdir=/state\ntf_output_value text\ntf_output_value hosts json',
    { PATH: `${terraform.bin}:${process.env.PATH}`, OUTPUTS: outputsJson },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, `${outputs.text}["a.example.com","b.example.com"]`);
  assert.equal(terraform.calls(), '-chdir=/state output -json\n');
});

test('after a failed load every lookup fails with Terraform error, as each call did', (t) => {
  const error = 'Error: Backend initialization required\n\nRun "terraform init".';
  const terraform = fakeTerraform(t, `printf '%s\\n' "$ERROR" >&2\nexit 1`);
  const result = bash(
    'tf_outputs_load\ntf_output_value text || echo "exit=$?"\ntf_output_value hosts json || echo "exit=$?"',
    { PATH: `${terraform.bin}:${process.env.PATH}`, ERROR: error },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'exit=1\nexit=1\n');
  assert.equal(result.stderr, `${error}\n${error}\n`);
  assert.equal(terraform.calls(), 'output -json\n');
});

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
    `${started}  Refreshed 250 so far (Lambda packages built: 1)...\n` +
      '  Refreshed 500 so far (Lambda packages built: 1)...\n' +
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

test('tf_hide_plan_refresh notes a data source that reads for 30 s or more, without its address', () => {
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
    `${started}  Refreshed 1 so far; one data source still reading after 30s...\n` +
      '  Refreshed 1 so far; one data source still reading after 60s...\n' +
      'Refreshed 1 resources and read 0 data sources.\n',
  );
});

test('tf_hide_plan_refresh rewrites the count in place on a terminal', () => {
  const result = hidePlanRefresh(`${[...refreshing(25), ...planLines.slice(1, 2)].join('\n')}\n`, {
    AIDLC_UI_TTY: '1',
  });
  assert.equal(
    result.stdout,
    `${started}\r  Refreshed 10 so far (Lambda packages built: 0)...${esc}[K` +
      `\r  Refreshed 20 so far (Lambda packages built: 0)...${esc}[K\n` +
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
  assert.ok(onTerminal(input, 'xterm-256color').includes('\r  Refreshed 20 so far'));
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

const deploymentOutputs = JSON.stringify(
  Object.fromEntries(
    Object.entries({
      oidc_idp_callback_url:
        'https://auth-0example.auth.eu-west-1.amazoncognito.com/oauth2/idpresponse',
      saml_acs_url: 'https://auth-0example.auth.eu-west-1.amazoncognito.com/saml2/idpresponse',
      saml_entity_id: 'urn:amazon:cognito:sp:eu-west-1_0example',
      cognito_hosted_ui_domain: 'https://auth-0example.auth.eu-west-1.amazoncognito.com',
      user_pool_id: 'eu-west-1_0example',
      dns_target: 'd0example.cloudfront.net',
      nat_egress_public_ips: ['192.0.2.10', '192.0.2.11'],
      application_url: 'https://app.example.invalid',
      s3_bucket_name: 'frontend-bucket',
    }).map(([name, value]) => [name, { sensitive: false, value }]),
  ),
);
const maskOutputs = (env) =>
  bash('TF_OUTPUTS_JSON="$OUTPUTS"\ntf_mask_outputs_in_ci', { OUTPUTS: deploymentOutputs, ...env });

test('tf_mask_outputs_in_ci masks the deployment values in GitHub Actions', () => {
  const result = maskOutputs({ GITHUB_ACTIONS: 'true' });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split('\n').toSorted(), [
    '::add-mask::192.0.2.10',
    '::add-mask::192.0.2.11',
    '::add-mask::auth-0example.auth.eu-west-1.amazoncognito.com',
    '::add-mask::d0example.cloudfront.net',
    '::add-mask::eu-west-1_0example',
    '::add-mask::https://auth-0example.auth.eu-west-1.amazoncognito.com',
    '::add-mask::https://auth-0example.auth.eu-west-1.amazoncognito.com/oauth2/idpresponse',
    '::add-mask::https://auth-0example.auth.eu-west-1.amazoncognito.com/saml2/idpresponse',
    '::add-mask::urn:amazon:cognito:sp:eu-west-1_0example',
  ]);
});

test('tf_mask_outputs_in_ci prints nothing outside GitHub Actions', () => {
  for (const env of [{}, { GITHUB_ACTIONS: 'false' }]) {
    const result = maskOutputs(env);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, '');
  }
});

test('tf_mask_outputs_in_ci skips missing, empty and multiline values', () => {
  const incomplete = JSON.stringify({
    saml_entity_id: { value: '' },
    dns_target: { value: 'line one\n::warning::injected' },
    nat_egress_public_ips: { value: [] },
  });
  const result = bash('TF_OUTPUTS_JSON="$OUTPUTS"\ntf_mask_outputs_in_ci', {
    OUTPUTS: incomplete,
    GITHUB_ACTIONS: 'true',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '');
  // A failed load leaves nothing to mask.
  assert.equal(bash('tf_mask_outputs_in_ci', { GITHUB_ACTIONS: 'true' }).stdout, '');
});

test('the installer masks with the same code as tf_mask_outputs_in_ci', () => {
  // install.sh runs downloaded on its own and cannot source the library, so
  // it keeps a copy; every mask test above then covers both.
  const maskCode = (file, name) => {
    const text = readFileSync(file, 'utf8');
    const body = text.slice(text.indexOf(`\n${name}() {`));
    return body.slice(body.indexOf("node -e '"), body.indexOf("\n    '\n}"));
  };
  const library = maskCode(lib, 'tf_mask_outputs_in_ci');
  assert.match(library, /add-mask/);
  assert.equal(maskCode(join(root, 'scripts/install.sh'), 'mask_terraform_outputs_in_ci'), library);
});

test('tf_mask_outputs_in_ci sends a literal % as %25, which the runner decodes', () => {
  // Unescaped, the runner would decode %0A and mask a different string.
  const result = bash('TF_OUTPUTS_JSON="$OUTPUTS"\ntf_mask_outputs_in_ci', {
    OUTPUTS: JSON.stringify({ user_pool_id: { value: 'us-east-1_Ab%0Acd' } }),
    GITHUB_ACTIONS: 'true',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '::add-mask::us-east-1_Ab%250Acd\n');
});
