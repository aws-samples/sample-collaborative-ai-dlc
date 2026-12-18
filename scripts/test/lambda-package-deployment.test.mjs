import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { stubPublicEcr } from './helpers/public-ecr.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
// The scripts mask deployment values when GITHUB_ACTIONS is true, which CI
// sets for this process too; each test that wants the masks sets it itself.
delete process.env.GITHUB_ACTIONS;
// Colour is decided from these and from the terminal; the tests read plain text.
for (const name of ['AIDLC_COLOR', 'FORCE_COLOR', 'CLICOLOR_FORCE', 'NO_COLOR', 'TERM']) {
  delete process.env[name];
}
const workflow = readFileSync(join(root, '.github/workflows/deploy-demo.yml'), 'utf8');
const stepSource = (name) => workflow.split(`      - name: ${name}\n`)[1]?.split('\n      - ')[0];
const step = (name) => {
  const source = stepSource(name);
  assert.ok(source, `Missing workflow step: ${name}`);
  const block = source.split('        run: |\n')[1];
  return block ? block.replace(/^          /gm, '') : source.split('        run: ')[1].trim();
};
const write = (path, value) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, value, { mode: 0o755 });
};
const temporary = (t) => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'aidlc deployment ')));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
};
const git = (directory, ...args) =>
  execFileSync('git', args, {
    cwd: directory,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();

const deploymentFixture = (t) => {
  const directory = temporary(t);
  for (const path of ['terraform', 'frontend', 'bin', 'tmp']) {
    mkdirSync(join(directory, path));
  }
  for (const file of [
    'scripts/deploy-terraform.sh',
    'scripts/deploy-frontend.sh',
    'scripts/generate-env.sh',
    'scripts/lib/terraform-outputs.sh',
    'scripts/lib/terraform-filters.sh',
    'scripts/lib/ui.sh',
    'scripts/inspect-terraform-plan.mjs',
    'scripts/check-active-executions.mjs',
    'scripts/with-public-ecr-auth.mjs',
    'scripts/docker-proxy-build-args.mjs',
    'lambda/agentcore/Dockerfile',
    'lambda/yjs-server/Dockerfile',
  ]) {
    write(join(directory, file), readFileSync(join(root, file)));
  }
  write(
    join(directory, 'config/environments/prod.tfvars'),
    'environment = "prod"\nproject_name = "test"\naws_region = "eu-central-1"\n',
  );
  write(
    join(directory, 'config/environments/prod.s3.tfbackend'),
    'bucket = "test-state"\nkey = "main"\n',
  );
  const env = {
    ...process.env,
    PATH: `${join(directory, 'bin')}:${process.env.PATH}`,
    AIDLC_CONFIG_DIR: join(directory, 'config'),
    AIDLC_PLAN_FILE: join(directory, 'tmp/saved.tfplan'),
    RUNNER_TEMP: join(directory, 'tmp'),
    TF_ENVIRONMENT: 'prod',
    TF_INPUT: 'false',
    TF_IN_AUTOMATION: 'true',
    TF_VAR_docker_build_args: '{}',
    DEPLOY_REF_TYPE: 'commit',
    DOCKER_CONFIG: join(directory, 'docker'),
    DOCKER_BUILDKIT: '1',
    ECR_TEST_LOG: join(directory, 'auth-events'),
    EVENTS: join(directory, 'events'),
    PLAN_JSON: join(directory, 'plan.json'),
    PLAN_EPOCH: join(directory, 'plan-epoch'),
  };
  delete env.TF_VAR_os_packages_epoch;
  delete env.TF_RECREATE_MISSING_LAMBDA_PACKAGE;
  delete env.AIDLC_SKIP_NPM_CI;
  delete env.AIDLC_PUBLIC_ECR_AUTH_WRAPPED;
  write(
    env.PLAN_JSON,
    JSON.stringify({
      resource_changes: [
        {
          address: 'module.lambda.module.workflows_lambda.aws_lambda_function.this[0]',
          type: 'aws_lambda_function',
          change: {
            actions: ['update'],
            before: { filename: 'builds/old.zip' },
            after: {},
            // Real Terraform reproduction: a module-wide dependency defers archive_prepare.
            after_unknown: { filename: true, source_code_hash: true },
          },
        },
      ],
    }),
  );
  write(
    join(directory, 'bin/terraform'),
    `#!${process.execPath}
const fs = require('node:fs');
const assert = require('node:assert/strict');
let args = process.argv.slice(2);
if (args[0].startsWith('-chdir=')) process.chdir(args.shift().slice(7));
const command = args[0];
// The scripts pass -no-color when colour is off; record it and compare the rest.
if (args.includes('-no-color')) fs.appendFileSync(process.env.EVENTS + '.no-color', command + '\\n');
args = args.filter((arg) => arg !== '-no-color');
// A filter holds back a prompt, which has no line end, so the commands the
// scripts filter must not ask for input; record it and compare the rest.
if (args.includes('-input=false')) fs.appendFileSync(process.env.EVENTS + '.no-input', command + '\\n');
args = args.filter((arg) => arg !== '-input=false');
assert.equal(process.cwd(), ${JSON.stringify(join(directory, 'terraform'))});
if (command === 'output') {
  fs.appendFileSync(process.env.EVENTS, args.join(' ') + '\\n');
  // The plan compares with the deployed epoch; older states lack the output.
  if (args.at(-1) === 'os_packages_epoch' && !fs.existsSync(${JSON.stringify(join(directory, 'applied'))})) {
    if (!process.env.FAKE_DEPLOYED_EPOCH) process.exit(1);
    process.stdout.write(process.env.FAKE_DEPLOYED_EPOCH);
    process.exit(0);
  }
  assert.ok(fs.existsSync(${JSON.stringify(join(directory, 'applied'))}));
  const outputs = { environment: 'prod', aws_region: 'eu-central-1',
    user_pool_id: 'test-pool', user_pool_client_id: 'test-client', auth_mode: 'local',
    application_url: 'https://test.example.invalid', application_domain: 'test.example.invalid',
    s3_bucket_name: 'test-frontend', cloudfront_distribution_id: 'test-distribution',
    v2_executions_table_name: 'test-inventory', seed_blocks_lambda_name: 'test-seed', sso_providers: [],
    os_packages_epoch: process.env.FAKE_EPOCH_OUTPUT || '', prebuilt_images: JSON.parse(process.env.FAKE_PREBUILT || '[]') };
  const [format, name] = args.slice(1);
  if (!name) {
    process.stdout.write(JSON.stringify(Object.fromEntries(
      Object.entries(outputs).map(([key, value]) => [key, { sensitive: false, value }]))));
    process.exit(0);
  }
  if (!Object.hasOwn(outputs, name)) process.exit(1);
  process.stdout.write(format === '-json' ? JSON.stringify(outputs[name]) : String(outputs[name]));
  process.exit(0);
}
fs.appendFileSync(process.env.EVENTS, command + '\\n');
assert.notEqual(process.env.TF_RECREATE_MISSING_LAMBDA_PACKAGE, 'false');
assert.equal(process.env.TF_INPUT, 'false');
const config = JSON.parse(fs.readFileSync(process.env.DOCKER_CONFIG + '/config.json'));
assert.ok(config.auths['public.ecr.aws'].auth);
if (process.env.FAIL_PHASE === command) process.exit(42);
if (command === 'init') {
  assert.ok(args.includes('-backend-config=' + process.env.AIDLC_CONFIG_DIR + '/environments/prod.s3.tfbackend'));
  // A managed install and CI never run terraform/tests, so init skips their
  // modules there; a developer's checkout keeps them for terraform validate.
  const skipsTests = process.env.AIDLC_MANAGED_INSTALL === '1' || process.env.GITHUB_ACTIONS === 'true';
  assert.equal(args.includes('-test-directory=.terraform/no-tests'), skipsTests, 'init test modules: ' + args.join(' '));
  // Terraform warns "Test directory does not exist" for a missing folder.
  if (skipsTests) assert.deepEqual(fs.readdirSync('.terraform/no-tests'), []);
  fs.writeFileSync(process.env.EVENTS + '.automation', process.env.TF_IN_AUTOMATION ?? '<unset>');
  // One line per module, which the deployment prints as a count.
  process.stdout.write('Initializing modules...\\n- api in modules/api\\nDownloading registry.terraform.io/x/lambda/aws 1.0.0 for api.handler...\\n- api.handler in .terraform/modules/api.handler\\n\\nTerraform has been successfully initialized!\\n');
}
else if (command === 'plan') {
  assert.ok(args.includes('-var-file=' + process.env.AIDLC_CONFIG_DIR + '/environments/prod.tfvars'));
  assert.ok(args.includes('-out=' + process.env.AIDLC_PLAN_FILE));
  fs.writeFileSync(process.env.PLAN_EPOCH, process.env.TF_VAR_os_packages_epoch ?? '<unset>');
  fs.writeFileSync(process.env.AIDLC_PLAN_FILE, 'saved plan');
  // A refresh line with a resource ID, which the deployment must not print.
  process.stdout.write('\\x1b[0m\\x1b[1mmodule.lambda.aws_lambda_function.this[0]: Refreshing state... [id=marker-function]\\x1b[0m\\nPlan: 0 to add, 1 to change, 0 to destroy.\\n');
} else if (command === 'show' && args.length === 2) {
  // The deployed code check reads the applied state.
  assert.deepEqual(args.slice(1), ['-json']);
  assert.ok(fs.existsSync(${JSON.stringify(join(directory, 'applied'))}));
  process.stdout.write('{"values":{"root_module":{}}}');
} else if (command === 'show') {
  assert.deepEqual(args.slice(1), ['-json', process.env.AIDLC_PLAN_FILE]);
  process.stdout.write(fs.readFileSync(process.env.PLAN_JSON));
} else if (command === 'apply') {
  assert.deepEqual(args.slice(1), [process.env.AIDLC_PLAN_FILE]);
  // A slow apply, for the heartbeat tests.
  const pause = Number(process.env.FAKE_APPLY_SECONDS || 0) * 1000;
  if (pause) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, pause);
  assert.equal(fs.readFileSync(args[1], 'utf8'), 'saved plan');
  fs.writeFileSync(${JSON.stringify(join(directory, 'applied'))}, 'applied');
  // Terraform's coloured output list, which the deployment must not print.
  process.stdout.write('\\x1b[0m\\x1b[1m\\x1b[32m\\nApply complete!\\x1b[0m\\n\\x1b[0m\\x1b[1m\\x1b[32m\\nOutputs:\\n\\n\\x1b[0mmarker_arn = "arn:aws:iam::000000000000:role/marker"\\n');
} else process.exit(98);
`,
  );
  write(
    join(directory, 'bin/npm'),
    `#!/bin/bash
set -eu
# --no-fund: the deployment output has no funding appeal.
if [[ "$*" == 'ci --ignore-scripts --no-fund' ]]; then
  [[ "$PWD" == */frontend ]] && echo frontend-ci >> "$EVENTS" || echo root-ci >> "$EVENTS"
elif [[ "$PWD" == */frontend && "$*" == 'run build -- --logLevel warn' ]]; then
  [[ -f .env ]]
  echo frontend-build >> "$EVENTS"
  mkdir -p dist/assets
else exit 98
fi
`,
  );
  write(
    join(directory, 'bin/node'),
    `#!/bin/bash
# Slow checks, for the heartbeat tests.
[[ "$1" == */inspect-terraform-plan.mjs ]] && sleep "\${FAKE_INSPECT_SECONDS:-0}"
if [[ "$1" == */verify-deployed-code.mjs ]]; then
  cat > /dev/null
  sleep "\${FAKE_VERIFY_SECONDS:-0}"
  echo verify >> "$EVENTS"
  [[ "\${FAIL_PHASE:-}" == verify ]] && exit 1
  exit 0
fi
if [[ "$1" == */initialize-agent-auth-inventory.mjs ]]; then
  echo inventory >> "$EVENTS"
  exit 0
fi
if [[ "$1" == */prepare-aidlc-releases.mjs ]]; then
  echo prepare-releases >> "$EVENTS"
  [[ "\${FAIL_PHASE:-}" == release-preparation ]] && exit 42
  exit 0
fi
exec '${process.execPath}' "$@"
`,
  );
  write(
    join(directory, 'bin/aws'),
    `#!/bin/bash
set -eu
[[ "$1" == --version ]] && { echo 'aws-cli/2.27.53 Python/3.13.4 Linux/6.8 exe/x86_64'; exit 0; }
case "$1 $2" in
  'ecs describe-clusters') echo None ;;
  'lambda invoke') echo seed >> "$EVENTS"; echo None ;;
  's3 sync') [[ -d "$3" && " $* " == *' --only-show-errors '* ]] || exit 97; echo "upload $4" >> "$EVENTS" ;;
  'cloudfront create-invalidation')
    echo invalidate >> "$EVENTS"
    if [[ -n "\${FAKE_INVALIDATION_EXIT:-}" ]]; then
      echo 'An error occurred (AccessDenied) when calling the CreateInvalidation operation' >&2
      exit "$FAKE_INVALIDATION_EXIT"
    fi
    # The AWS CLI prints the whole response unless asked for one field.
    if [[ " $* " == *' --query Invalidation.Id --output text '* ]]; then echo I2EXAMPLE
    else echo '{"Location": "https://cloudfront.example.invalid/I2EXAMPLE", "Invalidation": {"Id": "I2EXAMPLE", "InvalidationBatch": {"Paths": {"Items": ["/*"]}}}}'
    fi
    ;;
  *) exit 98 ;;
esac
`,
  );
  // Answers only the ISO week format (%G-W%V); other date calls pass through.
  write(
    join(directory, 'bin/date'),
    `#!/bin/bash
if [[ "$*" == "-u +%G-W%V" ]]; then echo "\${FAKE_ISO_WEEK:-2026-W48}"; exit 0; fi
[[ "$*" == *%V* || "$*" == *%U* || "$*" == *%W* ]] && exit 98
exec /bin/date "$@"
`,
  );
  stubPublicEcr(join(directory, 'bin'));
  return { directory, env };
};
const run = ({ directory, env }, source, extraEnv = {}) =>
  spawnSync('bash', ['-e', '-c', source], {
    cwd: directory,
    encoding: 'utf8',
    env: { ...env, ...extraEnv },
  });
const deploy = (fixture, env) =>
  run(fixture, `${step('Deploy infrastructure')}\n${step('Deploy frontend')}`, env);
const events = ({ env }) =>
  existsSync(env.EVENTS) ? readFileSync(env.EVENTS, 'utf8').trim().split('\n') : [];

test('MAIN runs one saved plan/apply through the scripts and hands outputs to the frontend', (t) => {
  const fixture = deploymentFixture(t);
  const result = deploy(fixture);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(events(fixture), [
    'root-ci',
    'init',
    'output -raw os_packages_epoch',
    'plan',
    'show',
    'apply',
    'output -json',
    'show',
    'verify',
    'inventory',
    'seed',
    'prepare-releases',
    'output -json',
    'output -json',
    'frontend-ci',
    'frontend-build',
    'upload s3://test-frontend/assets/',
    'upload s3://test-frontend',
    'invalidate',
  ]);
  assert.match(
    readFileSync(join(fixture.directory, 'frontend/.env'), 'utf8'),
    /VITE_API_BASE_URL="https:\/\/test.example.invalid\/api"/,
  );
  assert.equal(existsSync(fixture.env.AIDLC_PLAN_FILE), false);
  assert.equal(
    readFileSync(fixture.env.ECR_TEST_LOG, 'utf8')
      .split('\n')
      .filter((line) => line === 'login').length,
    1,
  );
});

test('a managed install reads the outputs once per script', (t) => {
  const fixture = deploymentFixture(t);
  const result = deploy(fixture, { AIDLC_MANAGED_INSTALL: '1' });
  assert.equal(result.status, 0, result.stderr);
  // The deployed epoch before the plan, then one read each for
  // deploy-terraform.sh, generate-env.sh and deploy-frontend.sh.
  assert.deepEqual(
    events(fixture).filter((event) => event.startsWith('output ')),
    ['output -raw os_packages_epoch', 'output -json', 'output -json', 'output -json'],
  );
});

const outputsHint = /^Terraform outputs are not printed; list them with: /m;
const assertOutputListHidden = (result) => {
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Apply complete!/);
  assert.doesNotMatch(result.stdout, /marker_arn|000000000000/);
  // The plan keeps its plan line and drops the refresh line with its ID.
  assert.match(result.stdout, /^Refreshed 1 resources and read 0 data sources\.$/m);
  assert.match(result.stdout, /^Plan: 0 to add, 1 to change, 0 to destroy\.$/m);
  assert.doesNotMatch(result.stdout, /Refreshing state|marker-function/);
};

test('run on its own the deployment numbers its phases and names the environment once', (t) => {
  const result = deploy(deploymentFixture(t));
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.match(/^\[\d\/\d\] .*$/gm), [
    '[1/4] Prepare',
    '[2/4] Plan',
    '[3/4] Apply',
    '[4/4] After apply',
  ]);
  // The script runs again under the Public ECR wrapper before it prints it.
  assert.equal(result.stdout.match(/^Deploying environment: prod \(all\)$/gm)?.length, 1);
});

test('under the installer the deployment prints no phase headers of its own', (t) => {
  const result = deploy(deploymentFixture(t), { AIDLC_MANAGED_INSTALL: '1' });
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /^\[\d\/\d\] /m);
});

test('the deployment names the silent steps before it runs them', (t) => {
  const result = deploy(deploymentFixture(t));
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^Checking the plan for deletions and active executions\.\.\.$/m);
  assert.match(
    result.stdout,
    /^Checking that AWS runs the code this deployment built\.\.\.\n {2}Reading the applied state\.\.\.$/m,
  );
});

const noColorCommands = ({ env }) =>
  existsSync(`${env.EVENTS}.no-color`)
    ? readFileSync(`${env.EVENTS}.no-color`, 'utf8').trim().split('\n')
    : [];

test('in a pipe the deployment prints no colour and asks Terraform for none', (t) => {
  const fixture = deploymentFixture(t);
  const result = deploy(fixture);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(noColorCommands(fixture), ['init', 'plan', 'apply']);
  assert.match(result.stdout, /^\[1\/4\] Prepare$/m);
});

for (const [name, value] of [
  ['NO_COLOR', '1'],
  ['TERM', 'dumb'],
]) {
  test(`${name}=${value} keeps colour off even in GitHub Actions`, (t) => {
    const fixture = deploymentFixture(t);
    const result = deploy(fixture, { GITHUB_ACTIONS: 'true', [name]: value });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(noColorCommands(fixture), ['init', 'plan', 'apply']);
    // The fake Terraform colours its own lines; the scripts add none.
    assert.equal(result.stdout.includes('\u001b[1;36m'), false);
  });
}

test('in GitHub Actions the deployment keeps Terraform colours and colours its phase headers', (t) => {
  const fixture = deploymentFixture(t);
  const result = deploy(fixture, { GITHUB_ACTIONS: 'true' });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(noColorCommands(fixture), []);
  assert.ok(
    result.stdout.split('\n').includes('\u001b[1;36m[1/4]\u001b[0m \u001b[1mPrepare\u001b[0m'),
    result.stdout,
  );
});

test('FORCE_COLOR=1 turns colour on in a pipe', (t) => {
  const fixture = deploymentFixture(t);
  const result = deploy(fixture, { FORCE_COLOR: '1' });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(noColorCommands(fixture), []);
  assert.ok(result.stdout.includes('\u001b[1;36m[2/4]'), result.stdout);
});

const slowly = { AIDLC_HEARTBEAT_SECONDS: '1' };

test('the heartbeat covers the whole plan check, not only reading the plan', (t) => {
  const result = deploy(deploymentFixture(t), { ...slowly, FAKE_INSPECT_SECONDS: '2.5' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /^ {2}\.\.\. still checking the plan \(1s\)$/m);
});

test('the heartbeat covers the state read and the deployed code check', (t) => {
  const result = deploy(deploymentFixture(t), { ...slowly, FAKE_VERIFY_SECONDS: '2.5' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /^ {2}\.\.\. still checking the deployed code \(1s\)$/m);
});

test('an apply with resource changes gets no heartbeat: Terraform prints its own progress', (t) => {
  const result = deploy(deploymentFixture(t), { ...slowly, FAKE_APPLY_SECONDS: '2.5' });
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stderr, /still applying/);
});

test('an apply without resource changes gets the heartbeat', (t) => {
  const fixture = deploymentFixture(t);
  write(
    fixture.env.PLAN_JSON,
    JSON.stringify({
      resource_changes: [{ address: 'data.aws_region.current', change: { actions: ['read'] } }],
    }),
  );
  const result = deploy(fixture, { ...slowly, FAKE_APPLY_SECONDS: '2.5' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /^ {2}\.\.\. still applying \(1s\)$/m);
});

test('with colour on, errors get a bold red prefix and notes a dim one', (t) => {
  const fixture = deploymentFixture(t);
  writeFileSync(
    tfvarsPath(fixture),
    `${readFileSync(tfvarsPath(fixture), 'utf8')}os_packages_epoch = "2026-W40"\n`,
  );
  const result = deploy(fixture, {
    FORCE_COLOR: '1',
    FAIL_PHASE: 'verify',
    FAKE_ISO_WEEK: '2026-W48',
  });
  assert.equal(result.status, 1);
  assert.ok(
    result.stderr.includes('\u001b[1;31mError:\u001b[0m Terraform applied the plan,'),
    result.stderr,
  );
  assert.ok(result.stderr.includes('\u001b[2mNote:\u001b[0m the images'), result.stderr);
});

test('with colour off, errors and notes stay plain text', (t) => {
  const result = deploy(deploymentFixture(t), { FAIL_PHASE: 'verify' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /^Error: Terraform applied the plan,/m);
});

test('the deployment prints the init module list as one count', (t) => {
  const result = deploy(deploymentFixture(t));
  assert.equal(result.status, 0, result.stderr);
  assert.match(
    result.stdout,
    /^Initializing modules\.\.\.\nInstalled 2 modules \(1 downloaded\)\.\n\nTerraform has been successfully initialized!$/m,
  );
  assert.doesNotMatch(result.stdout, /api\.handler/);
});

test('the deployment runs Terraform in automation mode even when the caller does not', (t) => {
  // Terraform then leaves out the "terraform apply" and init advice.
  const fixture = deploymentFixture(t);
  const result = deploy(fixture, { TF_IN_AUTOMATION: '' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(`${fixture.env.EVENTS}.automation`, 'utf8'), '1');
});

test('the workflow prints the apply without its output list', (t) => {
  const result = deploy(deploymentFixture(t));
  assertOutputListHidden(result);
  // The filter resets the colour Terraform leaves open before the hint.
  assert.match(result.stdout.replaceAll('\u001b[0m', ''), outputsHint);
});

test('the workflow runs Terraform without the setup-terraform wrapper', () => {
  // The wrapper would sit between Terraform and the output filters, die on a
  // cancel, and copy the hidden output list into the step outputs.
  const setups = workflow.split('uses: hashicorp/setup-terraform@').slice(1);
  assert.ok(setups.length > 0, 'the workflow sets up Terraform');
  for (const setup of setups) {
    assert.match(setup.split('\n      - ')[0], /^\s+terraform_wrapper: false$/m);
  }
});

test('the filtered init and plan ask for no input, so a prompt cannot hide behind the filter', (t) => {
  const fixture = deploymentFixture(t);
  const result = deploy(fixture);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readFileSync(`${fixture.env.EVENTS}.no-input`, 'utf8').split('\n'), [
    'init',
    'plan',
    '',
  ]);
});

test('in GitHub Actions each deployment script masks the values it loads', (t) => {
  const result = deploy(deploymentFixture(t), { GITHUB_ACTIONS: 'true' });
  assert.equal(result.status, 0, result.stderr);
  // deploy-terraform.sh after the apply, then generate-env.sh and deploy-frontend.sh.
  assert.equal(result.stdout.match(/^::add-mask::test-pool$/gm)?.length, 3);
  const lines = result.stdout.split('\n');
  assert.ok(
    lines.indexOf('::add-mask::test-pool') <
      lines.indexOf('Deploying frontend for environment: prod'),
  );
});

test('outside GitHub Actions the deployment scripts mask nothing', (t) => {
  const result = deploy(deploymentFixture(t));
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /::add-mask::/);
});

test('a managed install prints the apply without its output list or the hint to list it', (t) => {
  // The installer has its own summary and the status command, and the
  // checkout path in the hint changes with every update.
  const result = deploy(deploymentFixture(t), { AIDLC_MANAGED_INSTALL: '1' });
  assertOutputListHidden(result);
  assert.doesNotMatch(result.stdout.replaceAll('\u001b[0m', ''), outputsHint);
});

test('the frontend deployment prints the CloudFront invalidation as one line', (t) => {
  const result = deploy(deploymentFixture(t));
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^CloudFront invalidation requested for \/\*$/m);
  assert.doesNotMatch(result.stdout, /InvalidationBatch|"Location"/);
});

test('the deployment output names neither the frontend bucket nor the invalidation', (t) => {
  // Public CI logs carry this output, and both identify the deployment.
  const result = deploy(deploymentFixture(t));
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^Uploading the frontend\.\.\.$/m);
  assert.doesNotMatch(result.stdout, /test-frontend|I2EXAMPLE/);
});

test('a failed CloudFront invalidation fails the frontend deployment', (t) => {
  const result = deploy(deploymentFixture(t), { FAKE_INVALIDATION_EXIT: '255' });
  assert.equal(result.status, 255);
  assert.match(result.stderr, /AccessDenied.*CreateInvalidation/);
  assert.doesNotMatch(result.stdout, /Frontend deployment complete/);
});

const tfvarsPath = (fixture) => join(fixture.directory, 'config/environments/prod.tfvars');

test('without an epoch the plan keeps rebuilding images only on source changes', (t) => {
  const fixture = deploymentFixture(t);
  const result = deploy(fixture);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(fixture.env.PLAN_EPOCH, 'utf8'), '<unset>');
  assert.match(result.stdout, /OS package epoch: none \(default\)/);
  assert.doesNotMatch(result.stdout, /OS packages:/);
});

test('an exported empty epoch is reported as its source', (t) => {
  const fixture = deploymentFixture(t);
  const result = deploy(fixture, { TF_VAR_os_packages_epoch: '' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(fixture.env.PLAN_EPOCH, 'utf8'), '');
  assert.match(result.stdout, /OS package epoch: none \(TF_VAR_os_packages_epoch\)/);
});

test('a tfvars epoch takes precedence over TF_VAR and notes an older week', (t) => {
  const fixture = deploymentFixture(t);
  writeFileSync(
    tfvarsPath(fixture),
    `${readFileSync(tfvarsPath(fixture), 'utf8')}os_packages_epoch = "2026-W40"\n`,
  );
  const result = deploy(fixture, {
    TF_VAR_os_packages_epoch: '2026-W48',
    FAKE_ISO_WEEK: '2026-W48',
    FAKE_EPOCH_OUTPUT: '2026-W40',
  });
  assert.equal(result.status, 0, result.stderr);
  // The file name only: the full path is long and names the home folder.
  assert.match(result.stdout, /^OS package epoch: 2026-W40 \(prod\.tfvars\)$/m);
  assert.ok(!result.stdout.includes(tfvarsPath(fixture)), result.stdout);
  assert.match(result.stderr, /last refreshed in 2026-W40\..*--var os_packages_epoch=2026-W48\.$/m);
  assert.match(
    result.stderr,
    /creates a new AgentCore runtime version: run it when no intent is running\.$/m,
  );
  assert.match(result.stdout, /OS packages: +refreshed for epoch 2026-W40/);
});

test('under the managed installer the note names its refresh command', (t) => {
  const fixture = deploymentFixture(t);
  writeFileSync(
    tfvarsPath(fixture),
    `${readFileSync(tfvarsPath(fixture), 'utf8')}os_packages_epoch = "2026-W40"\n`,
  );
  const result = deploy(fixture, {
    FAKE_ISO_WEEK: '2026-W48',
    AIDLC_OS_PACKAGES_REFRESH_COMMAND: 'bash /opt/aidlc/install.sh update --refresh-os-packages',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(
    result.stderr,
    /last refreshed in 2026-W40\. To refresh them, run: bash \/opt\/aidlc\/install\.sh update --refresh-os-packages$/m,
  );
  assert.doesNotMatch(result.stderr, /--var os_packages_epoch=/);
  assert.match(result.stderr, /creates a new AgentCore runtime version/);
});

test('a tfvars epoch of the current ISO week prints no note', (t) => {
  const fixture = deploymentFixture(t);
  writeFileSync(
    tfvarsPath(fixture),
    `${readFileSync(tfvarsPath(fixture), 'utf8')}os_packages_epoch = "2026-W53"\n`,
  );
  const result = deploy(fixture, { FAKE_ISO_WEEK: '2026-W53' });
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stderr, /last refreshed/);
});

test('a plan without the deployed epoch warns before rebuilding over it', (t) => {
  const fixture = deploymentFixture(t);
  const result = deploy(fixture, { FAKE_DEPLOYED_EPOCH: '2026-W48' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(
    result.stderr,
    /WARNING: the deployed images were built with OS package epoch 2026-W48/,
  );
  assert.match(result.stderr, /add os_packages_epoch = "2026-W48" to /);
});

test('a plan that keeps the deployed epoch does not warn', (t) => {
  const fixture = deploymentFixture(t);
  const result = deploy(fixture, {
    FAKE_DEPLOYED_EPOCH: '2026-W48',
    TF_VAR_os_packages_epoch: '2026-W48',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stderr, /WARNING: the deployed images/);
});

test('the summary says when pinned images ignore the epoch', (t) => {
  const fixture = deploymentFixture(t);
  const result = deploy(fixture, { FAKE_EPOCH_OUTPUT: '2026-W48', FAKE_PREBUILT: '["agentcore"]' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(
    result.stdout,
    /OS packages: +epoch 2026-W48 configured; pinned images are not rebuilt \(agentcore\)/,
  );
  assert.doesNotMatch(result.stdout, /refreshed for epoch/);
});

test('a managed install warns when pinned images ignore the epoch', (t) => {
  const managed = { AIDLC_MANAGED_INSTALL: '1', FAKE_EPOCH_OUTPUT: '2026-W48' };
  const pinned = deploy(deploymentFixture(t), { ...managed, FAKE_PREBUILT: '["agentcore","yjs"]' });
  assert.equal(pinned.status, 0, pinned.stderr);
  assert.doesNotMatch(pinned.stdout, /OS packages:/);
  assert.match(
    pinned.stderr,
    /WARNING: OS package epoch 2026-W48 is configured, but pinned images are not rebuilt \(agentcore, yjs\)/,
  );

  const rebuilt = deploy(deploymentFixture(t), managed);
  assert.equal(rebuilt.status, 0, rebuilt.stderr);
  assert.doesNotMatch(rebuilt.stderr, /pinned images/);

  const single = deploy(deploymentFixture(t), { ...managed, FAKE_PREBUILT: '["yjs"]' });
  assert.match(single.stderr, /pinned images are not rebuilt \(yjs\)/);

  // Without an epoch, pinning is the usual pre-built deployment: nothing to say.
  const noEpoch = deploy(deploymentFixture(t), {
    AIDLC_MANAGED_INSTALL: '1',
    FAKE_PREBUILT: '["agentcore","yjs"]',
  });
  assert.equal(noEpoch.status, 0, noEpoch.stderr);
  assert.doesNotMatch(noEpoch.stderr, /pinned images/);
});

test('plan/apply/preparation failures stop deployment before frontend publication', (t) => {
  for (const phase of ['plan', 'apply', 'release-preparation']) {
    const fixture = deploymentFixture(t);
    const result = deploy(fixture, { FAIL_PHASE: phase });
    assert.equal(result.status, 42, result.stderr);
    assert.equal(
      events(fixture).at(-1),
      phase === 'release-preparation' ? 'prepare-releases' : phase,
    );
    // The baseline is reseeded before an upstream import can fail.
    if (phase === 'release-preparation') assert.ok(events(fixture).includes('seed'));
    assert.equal(existsSync(join(fixture.directory, 'frontend/.env')), false);
  }
});

test('a deployed code mismatch stops deployment before the data steps and the frontend', (t) => {
  const fixture = deploymentFixture(t);
  const result = deploy(fixture, { FAIL_PHASE: 'verify' });
  assert.equal(result.status, 1, result.stderr);
  assert.equal(events(fixture).at(-1), 'verify');
  assert.match(result.stderr, /AWS does not run what this deployment built/);
  assert.equal(existsSync(join(fixture.directory, 'frontend/.env')), false);
});

test('the script retains protected-resource destruction rejection before apply', (t) => {
  const fixture = deploymentFixture(t);
  write(
    fixture.env.PLAN_JSON,
    JSON.stringify({
      resource_changes: [
        {
          type: 'aws_dynamodb_table',
          address: 'aws_dynamodb_table.executions',
          change: { actions: ['delete'] },
        },
      ],
    }),
  );
  const result = deploy(fixture);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /protected persistent resources would be destroyed/);
  assert.equal(events(fixture).includes('apply'), false);

  // The operator's decision reaches the check in both phases and through the auth wrapper.
  const allowed = deploy(fixture, { AIDLC_ALLOW_DESTROY: 'aws_dynamodb_table.executions' });
  assert.equal(allowed.status, 0, allowed.stderr);
  assert.match(allowed.stdout, /aws_dynamodb_table\.executions \(delete\)/);
  assert.ok(events(fixture).includes('apply'));
});

const olderRelease = (t) => {
  const fixture = deploymentFixture(t);
  const { directory, env } = fixture;
  const origin = temporary(t);
  const relativeInspector = 'scripts/inspect-terraform-plan.mjs';
  const deployPath = join(directory, 'scripts/deploy-terraform.sh');
  // Emulate a release that has the ordinary destruction guard but no auth wrapper.
  write(
    deployPath,
    readFileSync(deployPath, 'utf8').replace(/if \[\[ "\$PHASE" != "plan" &&[\s\S]*?\nfi\n/, ''),
  );
  rmSync(join(directory, 'scripts/with-public-ecr-auth.mjs'));
  copyFileSync(
    join(root, 'scripts/test/fixtures/inspect-terraform-plan-v2.2.0.mjs'),
    join(directory, relativeInspector),
  );
  git(directory, 'init', '-b', 'main');
  git(directory, 'config', 'user.name', 'Deployment test');
  git(directory, 'config', 'user.email', 'deployment-test@example.com');
  const commit = (cwd, message) => {
    git(cwd, 'add', 'scripts', 'lambda');
    git(cwd, '-c', 'commit.gpgsign=false', 'commit', '-m', message);
    return git(cwd, 'rev-parse', 'HEAD');
  };
  const releaseSha = commit(directory, 'Older release');
  git(origin, 'clone', '--bare', directory, '.');
  git(directory, 'remote', 'add', 'origin', origin);
  write(
    join(directory, 'scripts/with-public-ecr-auth.mjs'),
    readFileSync(join(root, 'scripts/with-public-ecr-auth.mjs')),
  );
  const workflowSha = commit(directory, 'Workflow auth helper');
  write(
    join(directory, 'scripts/with-public-ecr-auth.mjs'),
    'throw new Error("Loaded mutable main");\n',
  );
  commit(directory, 'Newer main');
  git(directory, 'push', 'origin', 'main');
  git(directory, 'checkout', '--detach', releaseSha);
  env.WORKFLOW_SHA = workflowSha;
  env.DEPLOY_REF_TYPE = 'release-tag';
  env.GITHUB_SHA = releaseSha;
  assert.match(
    stepSource('Load release build authentication'),
    /WORKFLOW_SHA: \$\{\{ github\.workflow_sha \}\}/,
  );
  assert.match(stepSource('Load release build authentication'), /if: .*release-tag/);
  const loaded = run(fixture, step('Load release build authentication'));
  assert.equal(loaded.status, 0, loaded.stderr);
  assert.equal(git(directory, 'rev-parse', 'HEAD'), releaseSha);
  assert.equal(git(directory, 'status', '--porcelain', '--untracked-files=no'), '');
  assert.equal(existsSync(join(directory, 'scripts/with-public-ecr-auth.mjs')), false);
  return fixture;
};

test('older releases use immutable workflow auth and their own ordinary plan inspector', (t) => {
  const fixture = olderRelease(t);
  const result = deploy(fixture);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(events(fixture).filter((event) => event === 'plan').length, 1);
  assert.equal(events(fixture).at(-1), 'invalidate');
});

test('older release auth failure stops before planning or applying', (t) => {
  for (const failure of [{ ECR_TEST_LOGIN_FAIL: '1' }, { ECR_TEST_HTTP_STATUS: '429' }]) {
    const fixture = olderRelease(t);
    const result = deploy(fixture, failure);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Public ECR (login failed|manifest check failed)/);
    assert.deepEqual(events(fixture), []);
  }
});
