import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import yaml from 'js-yaml';
import { stubPublicEcr } from './helpers/public-ecr.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
// The scripts mask deployment values when GITHUB_ACTIONS is true, which CI
// sets for this process too; each test that wants the masks sets it itself.
delete process.env.GITHUB_ACTIONS;
// Colour is decided from these and from the terminal; the tests read plain text.
for (const name of ['AIDLC_COLOR', 'FORCE_COLOR', 'CLICOLOR_FORCE', 'NO_COLOR', 'TERM']) {
  delete process.env[name];
}
// The scripts under test, relative to the repository root, where run()
// starts them. A command built from this file's absolute location would
// depend on where the checkout lives; file reads and copies join them to root.
const installer = 'scripts/install.sh';
const inspector = 'scripts/inspect-terraform-plan.mjs';
const deployFrontend = 'scripts/deploy-frontend.sh';
const deployTerraform = 'scripts/deploy-terraform.sh';
const destroyTerraform = 'scripts/destroy.sh';
const generateEnv = 'scripts/generate-env.sh';
const releaseWorkflow = join(root, '.github/workflows/release.yml');
const prepareWorkflow = join(root, '.github/workflows/prepare-release.yml');
const demoWorkflow = join(root, '.github/workflows/deploy-demo.yml');
const mainDemoWorkflow = join(root, '.github/workflows/deploy-main.yml');
const yjsDockerfile = join(root, 'lambda/yjs-server/Dockerfile');

// PWD follows the working directory, even when options.env copies
// process.env: bash keeps an inherited PWD that names the same folder, so from
// a checkout reached through a symlink the scripts would find themselves under
// the link instead of under root.
const run = (file, args, options = {}) => {
  const cwd = options.cwd ?? root;
  return spawnSync(file, args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, ...options.env, PWD: cwd },
    shell: false,
    input: options.input,
  });
};

const writeJson = (path, value) => writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
// The shell libraries the deployment scripts source.
const scriptsLib = join(root, 'scripts/lib');

// The case arm of a fake terraform that answers every `terraform output`
// form as Terraform does: `-json` alone prints all outputs, each value under
// "value"; `-raw NAME` and `-json NAME` print one, and fail when it is
// missing. A value written as { env, fallback, json } is read from that
// variable when the fake runs, so one fixture serves several runs; json
// parses the text, as for a list output.
const fakeTerraformOutputs = (outputs) => {
  const program = `
    const read = (spec) => {
      if (typeof spec !== "object") return spec;
      const text = process.env[spec.env] || spec.fallback;
      return spec.json ? JSON.parse(text) : text;
    };
    const values = Object.fromEntries(
      Object.entries(${JSON.stringify(outputs)}).map(([name, spec]) => [name, read(spec)]),
    );
    const args = process.argv.slice(1);
    const [format, name] = args.slice(args.indexOf("output") + 1);
    if (!name) {
      const all = Object.entries(values).map(([key, value]) => [key, { sensitive: false, value }]);
      console.log(JSON.stringify(Object.fromEntries(all)));
      process.exit(0);
    }
    if (!Object.hasOwn(values, name)) {
      console.error("Error: Output " + JSON.stringify(name) + " not found");
      process.exit(1);
    }
    console.log(format === "-json" ? JSON.stringify(values[name]) : String(values[name]));`;
  return `  *"output "*|*" output") node -e '${program}' -- "$@" ;;`;
};

test('release process helper preserves shell metacharacters in script paths and arguments', () => {
  const fixture = mkdtempSync(join(tmpdir(), 'aidlc-process-args-'));
  const marker = join(fixture, 'injected');
  const script = join(fixture, 'script with spaces; $(touch injected).sh');
  const argument = 'value with spaces; $(touch injected)';
  try {
    writeFileSync(script, '#!/bin/bash\nprintf "%s" "$1"\n');
    const result = run('bash', [script, argument], { cwd: fixture });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, argument);
    assert.equal(existsSync(marker), false);
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});

const resolveDemoBackend = (env = {}) => {
  const deployment = readFileSync(demoWorkflow, 'utf8');
  const source = deployment.match(
    /          node --input-type=module <<'NODE'\n([\s\S]*?)\n          NODE/,
  )?.[1];
  assert.ok(source, 'backend resolution must run before deployment concurrency is evaluated');
  const fixture = mkdtempSync(join(tmpdir(), 'aidlc-demo-backend-'));
  const outputFile = join(fixture, 'github-output');
  try {
    const result = run('node', ['--input-type=module', '-e', source], {
      env: {
        TF_STATE_BUCKET: 'demo-state-bucket',
        TF_STATE_KEY: 'terraform.tfstate',
        TF_STATE_REGION: 'us-east-1',
        ...env,
        GITHUB_OUTPUT: outputFile,
      },
    });
    const lines = existsSync(outputFile)
      ? readFileSync(outputFile, 'utf8').trimEnd().split('\n')
      : [];
    const outputs = Object.fromEntries(
      lines.map((line) => {
        const separator = line.indexOf('=');
        return [line.slice(0, separator), line.slice(separator + 1)];
      }),
    );
    return { ...result, outputs };
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
};

test('current release metadata is internally consistent', () => {
  const version = JSON.parse(readFileSync(join(root, 'package.json'))).version;
  const checked = run('node', ['scripts/release.mjs', 'check', version]);
  assert.equal(checked.status, 0, checked.stderr);
});

test('release forwards every deployment configuration secret through the reusable workflow contract', () => {
  const release = yaml.load(readFileSync(releaseWorkflow, 'utf8')).jobs['deploy-demo'];
  const deployment = yaml.load(readFileSync(demoWorkflow, 'utf8'));
  const configurationSecrets = Object.values(deployment.jobs.deploy.env)
    .flatMap((value) =>
      [...String(value).matchAll(/\bsecrets\.([A-Z_][A-Z0-9_]*)/g)].map((match) => match[1]),
    )
    .toSorted();

  assert.ok(configurationSecrets.includes('APP_DOMAIN'));
  assert.ok(configurationSecrets.includes('SSO_CONFIG'));
  assert.equal(typeof release.secrets, 'object', 'release must use explicit secret mappings');
  assert.deepEqual(
    Object.keys(release.secrets ?? {}).toSorted(),
    configurationSecrets,
    'release must forward all deployment configuration secrets, without unrelated secrets',
  );
  for (const name of configurationSecrets) {
    assert.equal(release.secrets[name], '${{ secrets.' + name + ' }}');
    assert.ok(
      Object.hasOwn(deployment.on.workflow_call.secrets, name),
      `${name} must be declared by the reusable workflow`,
    );
  }
});

test('release secret forwarding does not activate optional main deployment secrets', () => {
  const main = yaml.load(readFileSync(mainDemoWorkflow, 'utf8')).jobs['deploy-main'];
  const deployment = yaml.load(readFileSync(demoWorkflow, 'utf8'));
  assert.equal(main.secrets, undefined);
  for (const [name, secret] of Object.entries(deployment.on.workflow_call.secrets)) {
    assert.equal(secret.required, false, `${name} must remain optional for main deployments`);
  }
});

test('release configuration rejects missing domain or SSO settings before AWS credentials', () => {
  const deployment = yaml.load(readFileSync(demoWorkflow, 'utf8')).jobs.deploy;
  const validationIndex = deployment.steps.findIndex(
    (step) => step.name === 'Validate deployment configuration',
  );
  const credentialsIndex = deployment.steps.findIndex(
    (step) => step.name === 'Configure AWS credentials',
  );
  assert.ok(validationIndex >= 0 && validationIndex < credentialsIndex);
  const env = Object.fromEntries(Object.keys(deployment.env).map((name) => [name, '']));
  Object.assign(env, {
    AWS_ACCOUNT_ID: '123456789012',
    AWS_REGION: 'us-east-1',
    AWS_ROLE_ARN: 'arn:aws:iam::123456789012:role/deploy',
    BEDROCK_MODEL: 'test-model',
    TF_STATE_BUCKET: 'test-state',
    TF_STATE_KEY: 'terraform.tfstate',
    TF_STATE_REGION: 'us-east-1',
    GITHUB_ENVIRONMENT: 'demo-release',
    REQUIRE_CUSTOM_DOMAIN: 'true',
    APP_DOMAIN: 'localhost',
    APP_DOMAIN_ALIASES: '[]',
    ACM_CERTIFICATE_ARN: 'arn:aws:acm:us-east-1:123456789012:certificate/test',
    AUTH_MODE: 'hybrid',
    SSO_CONFIG: '{}',
  });
  const validate = (overrides = {}) =>
    run('bash', ['-e', '-c', deployment.steps[validationIndex].run], {
      env: { ...env, ...overrides },
    });
  const valid = validate();
  assert.equal(valid.status, 0, valid.stderr);

  const missingDomain = validate({ APP_DOMAIN: '', ACM_CERTIFICATE_ARN: '' });
  assert.notEqual(missingDomain.status, 0);
  assert.match(missingDomain.stderr, /Custom-domain configuration is required/);

  const missingSso = validate({ SSO_CONFIG: '' });
  assert.notEqual(missingSso.status, 0);
  assert.match(missingSso.stderr, /AUTH_MODE hybrid requires the SSO_CONFIG secret/);
});

test('release check ignores local tooling and worktrees but validates application manifests', () => {
  const fixture = mkdtempSync(join(tmpdir(), 'aidlc-release-local-folders-'));
  const version = '2.0.0';
  try {
    mkdirSync(join(fixture, 'scripts'));
    cpSync(join(root, 'scripts/release.mjs'), join(fixture, 'scripts/release.mjs'));
    writeJson(join(fixture, 'package.json'), { name: 'aidlc', version, private: true });
    writeJson(join(fixture, 'package-lock.json'), {
      version,
      packages: { '': { version } },
    });
    writeFileSync(join(fixture, 'CHANGELOG.md'), `# Changelog\n\n## [${version}] - TBD\n`);
    for (const directory of ['.opencode', '.playwright-mcp', '.worktrees/other-branch']) {
      mkdirSync(join(fixture, directory), { recursive: true });
      writeJson(join(fixture, directory, 'package.json'), {
        name: 'local-tool',
        version: '1.0.0',
      });
    }
    mkdirSync(join(fixture, 'frontend'));
    writeJson(join(fixture, 'frontend/package.json'), { name: 'frontend', private: true });

    const checked = run('node', ['scripts/release.mjs', 'check', version], { cwd: fixture });
    assert.equal(checked.status, 0, checked.stderr);

    writeJson(join(fixture, 'frontend/package.json'), { name: 'frontend', version: '1.0.0' });
    const invalid = run('node', ['scripts/release.mjs', 'check', version], { cwd: fixture });
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, /frontend\/package\.json must not define a version/);
    assert.match(invalid.stderr, /frontend\/package\.json must set private: true/);
    assert.doesNotMatch(invalid.stderr, /\.opencode|\.playwright-mcp|\.worktrees/);
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});

test('release and main deployments use isolated protected environments and GitHub OIDC', () => {
  const release = readFileSync(releaseWorkflow, 'utf8');
  const deployment = readFileSync(demoWorkflow, 'utf8');
  const mainDeployment = readFileSync(mainDemoWorkflow, 'utf8');

  assert.match(release, /uses: \.\/\.github\/workflows\/deploy-demo\.yml/);
  assert.match(release, /ref: v\$\{\{ inputs\.version \}\}/);
  assert.doesNotMatch(release, /apply:/);

  assert.match(mainDeployment, /push:\n    branches:\n      - main/);
  assert.match(mainDeployment, /uses: \.\/\.github\/workflows\/deploy-demo\.yml/);
  assert.match(mainDeployment, /ref: \$\{\{ github\.sha \}\}/);
  assert.match(mainDeployment, /ref_type: commit/);
  assert.match(mainDeployment, /deployment_target: main/);
  assert.match(mainDeployment, /github_environment: demo-main/);
  assert.match(mainDeployment, /terraform_project_name: collaborative-ai-dlc-main/);
  assert.doesNotMatch(mainDeployment, /apply:/);

  assert.match(deployment, /github_environment:[\s\S]*?default: demo-release/);
  assert.match(deployment, /name: \$\{\{ inputs\.github_environment \|\| 'demo-release' \}\}/);
  assert.match(deployment, /id-token: write/);
  assert.match(deployment, /TF_ENVIRONMENT: prod/);
  assert.match(
    deployment,
    /TF_PROJECT_NAME: \$\{\{ inputs\.terraform_project_name \|\| 'collaborative-ai-dlc' \}\}/,
  );
  assert.match(deployment, /printf 'project_name  = %s\\n'/);
  assert.doesNotMatch(deployment, /TF_RECREATE_MISSING_LAMBDA_PACKAGE/);
  assert.match(deployment, /role-to-assume: \$\{\{ vars\.AWS_ROLE_ARN \}\}/);
  assert.match(deployment, /TF_STATE_BUCKET: \$\{\{ vars\.TF_STATE_BUCKET \}\}/);
  assert.match(deployment, /docker\/setup-qemu-action@[0-9a-f]{40}/);
  assert.match(deployment, /platforms: arm64/);
  assert.match(deployment, /AUTH_DOMAIN: \$\{\{ secrets\.AUTH_DOMAIN \}\}/);
  assert.match(deployment, /AUTH_MODE: \$\{\{ vars\.AUTH_MODE \}\}/);
  assert.match(deployment, /SSO_CONFIG: \$\{\{ secrets\.SSO_CONFIG \}\}/);
  assert.match(deployment, /printf 'auth_domain {10}= %s\\n'/);
  assert.match(deployment, /node scripts\/sso-config\.mjs "\$sso_input" "\$AUTH_MODE"/);
  assert.match(deployment, /\$TF_ENVIRONMENT\.sso\.tfvars\.json/);
  assert.match(deployment, /MCP_GATEWAY_CONFIG: \$\{\{ vars\.MCP_GATEWAY_CONFIG \}\}/);
  assert.match(
    deployment,
    /node scripts\/gateway-config\.mjs "\$gateway_input" \\\n\s+> "\$config_dir\/environments\/\$TF_ENVIRONMENT\.gateway\.tfvars\.json"/,
  );
  assert.match(deployment, /deploy-terraform\.sh "\$TF_ENVIRONMENT"/);
  assert.match(deployment, /deploy-frontend\.sh "\$TF_ENVIRONMENT"/);
  assert.match(deployment, /case "\$DEPLOY_REF_TYPE" in/);
  assert.match(deployment, /release-tag\)/);
  assert.match(deployment, /commit\)/);
  assert.match(deployment, /git merge-base --is-ancestor "\$deploy_commit" "\$main_commit"/);
  assert.doesNotMatch(deployment, /--phase|package\.py|require-lambda-packages/);
  assert.doesNotMatch(deployment, /inputs\.apply|plan-only/);
  assert.doesNotMatch(deployment, /AWS_ACCESS_KEY_ID|AWS_SECRET_ACCESS_KEY/);
  assert.ok(
    deployment.indexOf('git merge-base --is-ancestor') <
      deployment.indexOf('aws-actions/configure-aws-credentials'),
    'source ancestry must be verified before AWS credentials are configured',
  );
  assert.ok(
    deployment.indexOf('docker/setup-qemu-action') <
      deployment.indexOf('deploy-terraform.sh "$TF_ENVIRONMENT"'),
    'ARM64 emulation must be configured before Terraform builds the AgentCore image',
  );
  assert.ok(
    deployment.indexOf('- name: Deploy infrastructure') <
      deployment.indexOf('- name: Deploy frontend'),
    'frontend deployment must follow the infrastructure script',
  );
});

// How releasing and bug fixing works, in plain words:
//
// Every minor or major release lives on its own branch. Running the "Prepare Release
// Branch" workflow from main creates release/X.Y.x (for example release/2.5.x) from the
// current main. The changelog and version bump land on that branch through a normal PR,
// and the "Publish Release" workflow is then run from the branch itself — it creates the
// vX.Y.Z tag and deploys. main itself is never tagged or published directly.
//
// Bug fixes go to the release branch first: branch off release/X.Y.x, fix, PR back into
// release/X.Y.x, and publish the patch (for example v2.5.1) from there. Afterwards the
// release branch is merged back into main with a real merge commit (never squashed), so
// main carries every fix that customers already have.
//
// The safety net: "Prepare Release Branch" refuses to start a new line while any
// release/X.Y.x line branch still has commits that main lacks. A fix shipped in 2.5.1 can
// therefore not quietly disappear again in 2.6.0 because someone forgot the back-merge.
//
// This test pins the workflow wiring that keeps all of the above true.
test('releases publish only from line branches that the prepare workflow creates', () => {
  const release = readFileSync(releaseWorkflow, 'utf8');
  const prepareText = readFileSync(prepareWorkflow, 'utf8');
  const prepare = yaml.load(prepareText);

  // Publishing accepts no ref besides release/X.Y.x and pins the version to the branch line.
  assert.match(release, /case "\$GITHUB_REF" in/);
  assert.match(release, /refs\/heads\/release\/\*\.x\)/);
  assert.doesNotMatch(release, /refs\/heads\/main/);
  assert.match(release, /"\$VERSION" != "\$line"\.\*/);

  // Line branches are created from main by the prepare workflow, with the publish permissions model.
  assert.ok(
    prepare.on.workflow_dispatch.inputs.line.required,
    'the release line input is required',
  );
  assert.equal(prepare.permissions.contents, 'read');
  assert.equal(prepare.jobs.prepare.permissions.contents, 'write');
  assert.equal(prepare.concurrency.group, 'release', 'branch creation must not race a publish');
  assert.match(prepareText, /"\$GITHUB_REF" != refs\/heads\/main/);
  assert.match(prepareText, /\^\[0-9\]\+\\\.\[0-9\]\+\$/);
  assert.match(prepareText, /git ls-remote --exit-code origin "refs\/heads\/release\/\$LINE\.x"/);
  assert.match(prepareText, /git push origin "\$GITHUB_SHA:refs\/heads\/release\/\$LINE\.x"/);
  assert.doesNotMatch(prepareText, /git tag -a|gh release create/);

  // A new line must not start while a fix sits un-back-merged on any release branch.
  assert.match(
    prepareText,
    /git merge-base --is-ancestor "refs\/remotes\/origin\/\$branch" "\$GITHUB_SHA"/,
  );

  // The demo guard trusts a release tag on its own protected line branch and
  // keeps the main fallback only for releases that predate line branches.
  const demo = readFileSync(demoWorkflow, 'utf8');
  assert.match(demo, /line_ref="refs\/remotes\/origin\/release\/\$line\.x"/);
  assert.match(demo, /git merge-base --is-ancestor "\$deploy_commit" "\$line_ref"/);
  assert.match(demo, /git merge-base --is-ancestor "\$deploy_commit" "\$main_commit"/);
});

// Only X.Y.x line branches take part in back-merges. Other release/* names —
// the frozen release/1.x maintenance line (v1 fixes never merge into v2 main)
// and preparation branches from the previous naming, such as release/2.1.0 —
// must not block new lines, or the first dispatch would fail forever.
test('the new-line guard ignores release branches that are not X.Y.x lines', () => {
  const prepare = yaml.load(readFileSync(prepareWorkflow, 'utf8'));
  const validate = prepare.jobs.prepare.steps.find(
    (step) => step.name === 'Validate the new release line',
  ).run;

  const fixture = mkdtempSync(join(tmpdir(), 'aidlc-prepare-guard-'));
  const gitEnv = {
    GIT_AUTHOR_NAME: 'release-tools-test',
    GIT_AUTHOR_EMAIL: 'release-tools-test@example.com',
    GIT_COMMITTER_NAME: 'release-tools-test',
    GIT_COMMITTER_EMAIL: 'release-tools-test@example.com',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
  };
  const git = (cwd, ...args) =>
    execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...gitEnv } }).trim();

  // The origin repository: main carries v2.4.0 and has moved on, release/2.4.x
  // is fully back-merged, and release/2.1.0 (an old preparation branch) and the
  // frozen release/1.x both hold commits that main lacks.
  const origin = join(fixture, 'origin');
  mkdirSync(origin);
  git(origin, 'init', '-q', '-b', 'main');
  git(origin, 'commit', '--allow-empty', '-q', '-m', 'base');
  git(origin, 'branch', 'release/2.1.0');
  git(origin, 'branch', 'release/1.x');
  git(origin, 'commit', '--allow-empty', '-q', '-m', 'release 2.4.0');
  git(origin, 'tag', 'v2.4.0');
  git(origin, 'branch', 'release/2.4.x');
  git(origin, 'commit', '--allow-empty', '-q', '-m', 'main moves on');
  for (const branch of ['release/2.1.0', 'release/1.x']) {
    git(origin, 'switch', '-q', branch);
    git(origin, 'commit', '--allow-empty', '-q', '-m', `only on ${branch}`);
  }
  git(origin, 'switch', '-q', 'main');

  const clone = join(fixture, 'clone');
  git(fixture, 'clone', '-q', origin, clone);
  const guardEnv = {
    ...gitEnv,
    GITHUB_REF: 'refs/heads/main',
    GITHUB_SHA: git(clone, 'rev-parse', 'HEAD'),
    LINE: '2.5',
  };

  // Neither the stale preparation branch nor frozen release/1.x block the line.
  const accepted = run('bash', ['-e', '-o', 'pipefail', '-c', validate], {
    cwd: clone,
    env: guardEnv,
  });
  assert.equal(accepted.status, 0, accepted.stderr);

  // A real line branch with a commit that main lacks still blocks, and the
  // error names only that branch.
  git(origin, 'switch', '-q', '-c', 'release/2.3.x', 'v2.4.0^');
  git(origin, 'commit', '--allow-empty', '-q', '-m', 'fix only on release/2.3.x');
  git(origin, 'switch', '-q', 'main');
  git(clone, 'fetch', '-q', 'origin');
  const blocked = run('bash', ['-e', '-o', 'pipefail', '-c', validate], {
    cwd: clone,
    env: guardEnv,
  });
  assert.notEqual(blocked.status, 0, 'an unmerged line branch must block a new line');
  assert.match(blocked.stderr, /Back-merge these release branches into main .*release\/2\.3\.x/);
  assert.doesNotMatch(blocked.stderr, /release\/2\.1\.0|release\/1\.x/);

  rmSync(fixture, { recursive: true, force: true });
});

test('demo deployments use the resolved backend for both concurrency and Terraform', () => {
  const deployment = readFileSync(demoWorkflow, 'utf8');
  assert.doesNotMatch(deployment, /^concurrency:/m);
  assert.match(deployment, /  resolve-backend:[\s\S]*?permissions: \{\}/);
  assert.match(deployment, /  resolve-backend:[\s\S]*?deployment: false/);
  assert.match(deployment, /  deploy:\n    needs: resolve-backend/);
  assert.match(
    deployment,
    /concurrency:\n      group: \$\{\{ needs\.resolve-backend\.outputs\.concurrency_group \}\}\n      cancel-in-progress: false/,
  );
  for (const [name, field] of [
    ['TF_STATE_BUCKET', 'bucket'],
    ['TF_STATE_KEY', 'key'],
    ['TF_STATE_REGION', 'region'],
  ]) {
    assert.ok(
      deployment.includes(
        `      ${name}: \${{ fromJSON(needs.resolve-backend.outputs.backend).${field} }}`,
      ),
      `Terraform must use the captured ${field}`,
    );
  }
  assert.match(deployment, /printf 'use_lockfile = true\\n'/);
});

test('demo concurrency follows state identity independently of caller labels and region', () => {
  const baseline = resolveDemoBackend();
  assert.equal(baseline.status, 0, baseline.stderr);
  assert.match(baseline.outputs.concurrency_group, /^deploy-demo-[0-9a-f]{64}$/);
  assert.deepEqual(JSON.parse(baseline.outputs.backend), {
    bucket: 'demo-state-bucket',
    key: 'terraform.tfstate',
    region: 'us-east-1',
  });

  const renamedCaller = resolveDemoBackend({
    DEPLOY_TARGET: 'another-caller',
    TF_PROJECT_NAME: 'another-project',
    TF_STATE_REGION: 'eu-central-1',
  });
  assert.equal(renamedCaller.status, 0, renamedCaller.stderr);
  assert.equal(renamedCaller.outputs.concurrency_group, baseline.outputs.concurrency_group);
  assert.equal(JSON.parse(renamedCaller.outputs.backend).region, 'eu-central-1');

  for (const env of [
    { TF_STATE_BUCKET: 'other-state-bucket' },
    { TF_STATE_KEY: 'main/terraform.tfstate' },
    { TF_STATE_KEY: 'Terraform.tfstate' },
  ]) {
    const differentState = resolveDemoBackend(env);
    assert.equal(differentState.status, 0, differentState.stderr);
    assert.notEqual(differentState.outputs.concurrency_group, baseline.outputs.concurrency_group);
  }
});

test('demo backend outputs preserve special keys and distinguish ambiguous bucket/key joins', () => {
  const key = 'state/"quoted"\\key\nconcurrency_group=injected.tfstate';
  const specialKey = resolveDemoBackend({ TF_STATE_KEY: key });
  assert.equal(specialKey.status, 0, specialKey.stderr);
  assert.deepEqual(Object.keys(specialKey.outputs).toSorted(), ['backend', 'concurrency_group']);
  assert.equal(JSON.parse(specialKey.outputs.backend).key, key);
  assert.match(specialKey.outputs.concurrency_group, /^deploy-demo-[0-9a-f]{64}$/);

  const first = resolveDemoBackend({
    TF_STATE_BUCKET: 'demo-state',
    TF_STATE_KEY: 'one-terraform.tfstate',
  });
  const second = resolveDemoBackend({
    TF_STATE_BUCKET: 'demo-state-one',
    TF_STATE_KEY: 'terraform.tfstate',
  });
  assert.equal(first.status, 0, first.stderr);
  assert.equal(second.status, 0, second.stderr);
  assert.notEqual(first.outputs.concurrency_group, second.outputs.concurrency_group);
});

test('demo backend resolution rejects missing configuration before publishing outputs', () => {
  for (const name of ['TF_STATE_BUCKET', 'TF_STATE_KEY', 'TF_STATE_REGION']) {
    const result = resolveDemoBackend({ [name]: '' });
    assert.notEqual(result.status, 0);
    assert.ok(result.stderr.includes(`GitHub Environment variable ${name} is required.`));
    assert.deepEqual(result.outputs, {});
  }
});

test('deployment scripts enforce locked dependencies without install hooks', () => {
  const terraformDeployment = readFileSync(join(root, deployTerraform), 'utf8');
  const frontendDeployment = readFileSync(join(root, deployFrontend), 'utf8');

  assert.match(terraformDeployment, /npm ci --ignore-scripts/);
  assert.match(terraformDeployment, /terraform init \S* ?-lockfile=readonly/);
  assert.match(frontendDeployment, /npm ci --ignore-scripts/);
});

test('the installer keeps the same copy of the scripts/lib/ui.sh functions it uses', () => {
  // install.sh runs downloaded on its own and cannot source the library.
  const library = readFileSync(join(scriptsLib, 'ui.sh'), 'utf8');
  const installScript = readFileSync(join(root, installer), 'utf8');
  const definition = (text, name) => {
    const start = text.indexOf(`\n${name}() {\n`);
    return start < 0 ? `${name} is missing` : text.slice(start, text.indexOf('\n}\n', start) + 3);
  };
  const copied = ['ui_color_decide', 'ui_style', 'ui_phase'];
  assert.deepEqual(
    copied.map((name) => definition(installScript, name)),
    copied.map((name) => definition(library, name)),
  );
});

// Runs destroy.sh from a copy of the scripts with a fake Terraform that
// records the init arguments and fails the next command, so the run stops
// right after init. Returns the init arguments.
const destroyInitArgs = (env) => {
  const dir = mkdtempSync(join(tmpdir(), 'aidlc-destroy-init-'));
  mkdirSync(join(dir, 'terraform'));
  mkdirSync(join(dir, 'config/environments'), { recursive: true });
  mkdirSync(join(dir, 'bin'));
  cpSync(join(root, 'scripts/lib'), join(dir, 'scripts/lib'), { recursive: true });
  cpSync(join(root, destroyTerraform), join(dir, 'scripts/destroy.sh'));
  writeFileSync(join(dir, 'config/environments/dev.tfvars'), 'environment = "dev"\n');
  writeFileSync(join(dir, 'config/environments/dev.s3.tfbackend'), 'bucket = "state"\n');
  writeFileSync(
    join(dir, 'bin/terraform'),
    `#!/usr/bin/env bash\n[[ "$2" == init ]] || exit 1\nprintf '%s\\n' "$*" > "${dir}/init"\n`,
    { mode: 0o755 },
  );
  run('bash', [join(dir, 'scripts/destroy.sh'), 'dev', '--yes'], {
    env: {
      PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
      AIDLC_CONFIG_DIR: join(dir, 'config'),
      AIDLC_MANAGED_INSTALL: '',
      GITHUB_ACTIONS: '',
      ...env,
    },
  });
  return readFileSync(join(dir, 'init'), 'utf8').trim().split(' ');
};

test("a developer's destroy keeps the modules of terraform/tests in its init", () => {
  assert.equal(destroyInitArgs({}).includes('-test-directory=.terraform/no-tests'), false);
});

test('a managed destroy skips the modules of terraform/tests in its init', () => {
  assert.ok(
    destroyInitArgs({ AIDLC_MANAGED_INSTALL: '1' }).includes('-test-directory=.terraform/no-tests'),
  );
});

test('the filtered destroy init asks for no input, so a prompt cannot hide behind the filter', () => {
  assert.ok(destroyInitArgs({}).includes('-input=false'));
});

test('a destroy in GitHub Actions skips the modules of terraform/tests in its init', () => {
  assert.ok(
    destroyInitArgs({ GITHUB_ACTIONS: 'true' }).includes('-test-directory=.terraform/no-tests'),
  );
});

test('the installer init skips the modules of terraform/tests, whose empty folder stays empty', () => {
  const read = (name) => readFileSync(join(root, 'scripts', name), 'utf8');
  // A managed checkout is never a developer's: the installer always skips
  // them, and runs destroy.sh as a managed install.
  const installScript = read('install.sh');
  assert.match(
    installScript,
    /mkdir -p "\$checkout\/terraform\/\.terraform\/no-tests"\n\s*terraform -chdir="\$checkout\/terraform" init -reconfigure -test-directory=\.terraform\/no-tests \\\n/,
  );
  assert.match(
    installScript,
    /AIDLC_MANAGED_INSTALL=1 \\\n\s*AIDLC_YES=1 \\\n\s*bash "\$destroy_script"/,
  );
  // Init would load whatever is in the folder, so it stays empty: nothing in
  // the repository may put a test there.
  const skipped = join(root, 'terraform', '.terraform', 'no-tests');
  assert.deepEqual(existsSync(skipped) ? readdirSync(skipped) : [], []);
});

test('Yjs image ships its shared authorization modules and Cedar policy for its non-root runtime', () => {
  const dockerfile = readFileSync(yjsDockerfile, 'utf8');
  assert.match(
    dockerfile,
    /COPY --chown=node:node --chmod=0644 yjs-server\/package\.json yjs-server\/package-lock\.json \.\//,
  );
  assert.match(
    dockerfile,
    /COPY --chown=node:node --chmod=0644 yjs-server\/\*\.js \.\/yjs-server\//,
  );
  const shared = dockerfile.match(
    /^COPY --chown=node:node --chmod=0644 (shared\/.+) \.\/shared\/$/m,
  );
  assert.ok(shared, 'canonical membership and policy sources must be in the image');
  const files = new Set(shared[1].split(/\s+/));
  for (const file of files) {
    const source = readFileSync(join(dirname(yjsDockerfile), '..', file), 'utf8');
    for (const [, dependency] of source.matchAll(/['"]\.\/([^'"]+\.(?:js|json))['"]/g)) {
      assert.ok(files.has(`shared/${dependency}`), `${file} imports unpackaged ${dependency}`);
    }
  }
  assert.match(
    dockerfile,
    /RUN chmod 0755 \/app\/shared \/app\/shared\/policies \/app\/yjs-server/,
  );
  assert.match(
    dockerfile,
    /^COPY --chown=node:node --chmod=0644 shared\/policies\/space\.cedar \.\/shared\/policies\/$/m,
  );
  assert.ok(files.has('shared/space-permissions.js'));
  assert.ok(files.has('shared/space-membership.js'));
  assert.ok(files.has('shared/realtime-token.js'));
  assert.ok(dockerfile.indexOf('--chmod=0644 yjs-server/*.js') < dockerfile.indexOf('USER node'));
});

test('baseline seeding waits for Lambda without retrying the invocation', () => {
  const terraformDeployment = readFileSync(join(root, deployTerraform), 'utf8');

  assert.match(terraformDeployment, /AWS_MAX_ATTEMPTS=1 aws lambda invoke/);
  assert.match(terraformDeployment, /--cli-read-timeout 0/);
  assert.match(terraformDeployment, /--skip-seed/);
  assert.match(terraformDeployment, /Skipping AI-DLC default workflow/);
});

test('release check accepts prerelease metadata but final mode requires a date', () => {
  const fixture = mkdtempSync(join(tmpdir(), 'aidlc-release-check-'));
  const version = '2.0.0-preview0';
  mkdirSync(join(fixture, 'scripts'));
  cpSync(join(root, 'scripts/release.mjs'), join(fixture, 'scripts/release.mjs'));
  writeJson(join(fixture, 'package.json'), { name: 'aidlc', version, private: true });
  writeJson(join(fixture, 'package-lock.json'), {
    name: 'aidlc',
    version,
    lockfileVersion: 3,
    packages: { '': { name: 'aidlc', version } },
  });
  writeFileSync(
    join(fixture, 'CHANGELOG.md'),
    `# Changelog\n\n## [Unreleased]\n\n## [${version}] - TBD\n`,
  );

  const prepared = run('node', ['scripts/release.mjs', 'check', version], { cwd: fixture });
  assert.equal(prepared.status, 0, prepared.stderr);

  const final = run('node', ['scripts/release.mjs', 'check', version, '--final'], { cwd: fixture });
  assert.equal(final.status, 1);
  assert.match(final.stderr, /still has a TBD date/);
});

test('release check reports a missing changelog heading with the other errors', () => {
  const fixture = mkdtempSync(join(tmpdir(), 'aidlc-release-check-heading-'));
  try {
    const version = '2.0.0';
    mkdirSync(join(fixture, 'scripts'));
    cpSync(join(root, 'scripts/release.mjs'), join(fixture, 'scripts/release.mjs'));
    writeJson(join(fixture, 'package.json'), { name: 'aidlc', version, private: true });
    writeJson(join(fixture, 'package-lock.json'), {
      name: 'aidlc',
      version: '1.9.0',
      lockfileVersion: 3,
      packages: { '': { name: 'aidlc', version: '1.9.0' } },
    });
    writeFileSync(join(fixture, 'CHANGELOG.md'), '# Changelog\n\n## [Unreleased]\n');

    for (const flags of [[], ['--final']]) {
      const checked = run('node', ['scripts/release.mjs', 'check', version, ...flags], {
        cwd: fixture,
      });
      assert.equal(checked.status, 1, checked.stderr);
      assert.match(checked.stderr, /ERROR: package-lock\.json root versions do not match/);
      assert.match(checked.stderr, /ERROR: CHANGELOG\.md needs "## \[2\.0\.0\] - TBD"/);
      assert.doesNotMatch(checked.stderr, /TypeError|invalid date|still has a TBD date/);
    }
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});

test('release preparation promotes preview metadata without losing changelog notes', () => {
  const fixture = mkdtempSync(join(tmpdir(), 'aidlc-release-'));
  mkdirSync(join(fixture, 'scripts'));
  cpSync(join(root, 'scripts/release.mjs'), join(fixture, 'scripts/release.mjs'));
  writeJson(join(fixture, 'package.json'), {
    name: 'aidlc',
    version: '2.0.0-preview0',
    private: true,
  });
  writeJson(join(fixture, 'package-lock.json'), {
    name: 'aidlc',
    version: '2.0.0-preview0',
    lockfileVersion: 3,
    packages: { '': { name: 'aidlc', version: '2.0.0-preview0' } },
  });
  writeFileSync(
    join(fixture, 'CHANGELOG.md'),
    '# Changelog\n\n## [Unreleased]\n\n## [2.0.0-preview0] - 2026-07-14\n\n- Preview notes.\n',
  );

  execFileSync('node', ['scripts/release.mjs', 'prepare', '2.0.0'], { cwd: fixture });

  assert.equal(JSON.parse(readFileSync(join(fixture, 'package.json'))).version, '2.0.0');
  const changelog = readFileSync(join(fixture, 'CHANGELOG.md'), 'utf8');
  assert.match(changelog, /## \[2\.0\.0\] - TBD\n\n- Preview notes\./);
  assert.doesNotMatch(changelog, /2\.0\.0-preview0/);
});

test('frontend env generation requires a domain and uses application_url', () => {
  const fixture = mkdtempSync(join(tmpdir(), 'aidlc-generate-env-'));
  const bin = join(fixture, 'bin');
  const script = join(fixture, 'scripts/generate-env.sh');
  const config = join(fixture, 'config');
  mkdirSync(bin, { recursive: true });
  mkdirSync(join(fixture, 'scripts'), { recursive: true });
  mkdirSync(join(fixture, 'terraform'), { recursive: true });
  mkdirSync(join(fixture, 'frontend'), { recursive: true });
  mkdirSync(join(config, 'environments'), { recursive: true });
  cpSync(join(root, generateEnv), script);
  cpSync(scriptsLib, join(fixture, 'scripts/lib'), { recursive: true });
  writeFileSync(join(config, 'environments/dev.tfvars'), 'environment = "dev"\n');
  writeFileSync(
    join(bin, 'terraform'),
    `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$AIDLC_TERRAFORM_LOG"
case "$*" in
${fakeTerraformOutputs({
  environment: 'dev',
  aws_region: 'eu-central-1',
  user_pool_id: 'eu-central-1_pool-1',
  user_pool_client_id: 'client-1',
  application_url: { env: 'AIDLC_FAKE_APP_URL', fallback: '' },
  application_domain: { env: 'AIDLC_FAKE_APP_DOMAIN', fallback: '' },
  cloudfront_domain_name: { env: 'AIDLC_FAKE_CLOUDFRONT_DOMAIN', fallback: '' },
})}
esac
`,
    { mode: 0o755 },
  );
  const terraformLog = join(fixture, 'terraform.log');
  const env = {
    PATH: `${bin}:${process.env.PATH}`,
    AIDLC_CONFIG_DIR: config,
    AIDLC_TERRAFORM_LOG: terraformLog,
  };

  const missing = run('bash', [script, 'dev'], { cwd: fixture, env });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /Terraform application domain not available/);
  assert.equal(existsSync(join(fixture, 'frontend/.env')), false);

  const generated = run('bash', [script, 'dev'], {
    cwd: fixture,
    env: {
      ...env,
      AIDLC_FAKE_APP_DOMAIN: 'app.example.com',
      AIDLC_FAKE_APP_URL: 'https://canonical.example.com',
    },
  });
  assert.equal(generated.status, 0, generated.stderr);
  const contents = readFileSync(join(fixture, 'frontend/.env'), 'utf8');
  assert.match(contents, /^VITE_APP_ORIGIN="https:\/\/canonical\.example\.com"$/m);
  assert.match(contents, /^VITE_WEBSOCKET_URL=wss:\/\/app\.example\.com\/ws$/m);
  // Outputs the state does not have keep their fallbacks.
  assert.match(contents, /^VITE_AUTH_MODE=local$/m);
  assert.match(contents, /^VITE_COGNITO_HOSTED_UI_DOMAIN=""$/m);
  // Each run reads every output with one call.
  assert.deepEqual(readFileSync(terraformLog, 'utf8').trim().split('\n'), [
    'output -json',
    'output -json',
  ]);
});

test('frontend env generation stops as before when Terraform cannot read the state', () => {
  const fixture = mkdtempSync(join(tmpdir(), 'aidlc-generate-env-no-state-'));
  const bin = join(fixture, 'bin');
  for (const path of ['bin', 'scripts/lib', 'terraform', 'frontend', 'config/environments']) {
    mkdirSync(join(fixture, path), { recursive: true });
  }
  cpSync(join(root, generateEnv), join(fixture, 'scripts/generate-env.sh'));
  cpSync(scriptsLib, join(fixture, 'scripts/lib'), { recursive: true });
  writeFileSync(join(fixture, 'config/environments/dev.tfvars'), 'environment = "dev"\n');
  writeFileSync(
    join(bin, 'terraform'),
    '#!/usr/bin/env bash\nprintf "Error: Backend initialization required\\n" >&2\nexit 1\n',
    { mode: 0o755 },
  );
  const result = run('bash', [join(fixture, 'scripts/generate-env.sh'), 'dev'], {
    cwd: fixture,
    env: { PATH: `${bin}:${process.env.PATH}`, AIDLC_CONFIG_DIR: join(fixture, 'config') },
  });
  assert.equal(result.status, 1);
  assert.equal(
    result.stderr,
    'Error: Terraform outputs not available. Deploy infrastructure first.\n',
  );
  assert.equal(existsSync(join(fixture, 'frontend/.env')), false);
});

test('frontend deployment refuses outputs from another environment before uploading', () => {
  const fixture = mkdtempSync(join(tmpdir(), 'aidlc-deploy-frontend-env-'));
  const bin = join(fixture, 'bin');
  const log = join(fixture, 'commands.log');
  for (const path of ['bin', 'scripts/lib', 'terraform', 'frontend', 'config/environments']) {
    mkdirSync(join(fixture, path), { recursive: true });
  }
  cpSync(join(root, deployFrontend), join(fixture, 'scripts/deploy-frontend.sh'));
  cpSync(scriptsLib, join(fixture, 'scripts/lib'), { recursive: true });
  writeFileSync(join(fixture, 'scripts/generate-env.sh'), '#!/usr/bin/env bash\nexit 0\n', {
    mode: 0o755,
  });
  writeFileSync(join(fixture, 'config/environments/dev.tfvars'), 'environment = "dev"\n');
  writeFileSync(
    join(bin, 'terraform'),
    `#!/usr/bin/env bash
printf 'terraform %s\\n' "$*" >> "$AIDLC_COMMAND_LOG"
case "$*" in
${fakeTerraformOutputs({ environment: 'prod', s3_bucket_name: 'prod-frontend' })}
esac
`,
    { mode: 0o755 },
  );
  for (const command of ['aws', 'npm']) {
    writeFileSync(
      join(bin, command),
      `#!/usr/bin/env bash\nprintf '${command} %s\\n' "$*" >> "$AIDLC_COMMAND_LOG"\n`,
      { mode: 0o755 },
    );
  }
  const result = run('bash', [join(fixture, 'scripts/deploy-frontend.sh'), 'dev'], {
    cwd: fixture,
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      AIDLC_CONFIG_DIR: join(fixture, 'config'),
      AIDLC_COMMAND_LOG: log,
    },
  });
  assert.equal(result.status, 1);
  assert.match(result.stdout, /terraform is initialized for 'prod' but you requested 'dev'/);
  assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n'), ['terraform output -json']);
});

test('Terraform plan inspection rejects protected deletion and allows the retired agent pool', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aidlc-plan-'));
  const protectedPlan = join(dir, 'protected.json');
  const retiredPlan = join(dir, 'retired.json');
  writeJson(protectedPlan, {
    resource_changes: [
      {
        address: 'module.auth.aws_cognito_user_pool.main',
        type: 'aws_cognito_user_pool',
        change: { actions: ['delete', 'create'] },
      },
    ],
  });
  writeJson(retiredPlan, {
    resource_changes: [
      {
        address: 'module.agents.aws_dynamodb_table.agent_pool',
        type: 'aws_dynamodb_table',
        change: { actions: ['delete'] },
      },
    ],
  });

  const rejected = run('node', [inspector, protectedPlan]);
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /protected persistent resources/);

  const accepted = run('node', [inspector, retiredPlan]);
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.match(accepted.stdout, /Allowed retired v1 resource removal/);
});

test('Terraform plan inspection destroys protected resources only when the operator names them', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aidlc-plan-'));
  const plan = join(dir, 'protected.json');
  const pool = 'module.auth.aws_cognito_user_pool.main';
  const table = 'module.dynamodb.aws_dynamodb_table.sessions';
  writeJson(plan, {
    resource_changes: [
      { address: pool, type: 'aws_cognito_user_pool', change: { actions: ['delete', 'create'] } },
      { address: table, type: 'aws_dynamodb_table', change: { actions: ['delete'] } },
    ],
  });
  const inspect = (value, ...mode) =>
    run('node', [inspector, plan, ...mode], { env: { AIDLC_ALLOW_DESTROY: value } });
  const hint = `set AIDLC_ALLOW_DESTROY='${pool},${table}' for this run`;

  // A general switch names no resource, so it allows none.
  for (const value of ['', '0', '1', 'true']) {
    const rejected = inspect(value);
    assert.equal(rejected.status, 1, `AIDLC_ALLOW_DESTROY=${value}`);
    assert.match(rejected.stderr, /protected persistent resources would be destroyed/);
    assert.ok(rejected.stderr.includes(hint), rejected.stderr);
  }
  assert.doesNotMatch(inspect('').stderr, /not named/);

  // The plan destroys one more resource than the operator named.
  const grown = inspect(table);
  assert.equal(grown.status, 1);
  assert.ok(grown.stderr.includes(`${pool} (delete, create, not named in AIDLC_ALLOW_DESTROY)`));
  assert.ok(grown.stderr.includes(`${table} (delete)\n`));
  assert.ok(grown.stderr.includes(hint), grown.stderr);

  // The printed value is accepted. A name the plan does not destroy changes nothing.
  for (const value of [`${pool},${table}`, `${table}, ${pool},module.s3.aws_s3_bucket.artifacts`]) {
    const allowed = inspect(value);
    assert.equal(allowed.status, 0, allowed.stderr);
    assert.match(allowed.stdout, /AIDLC_ALLOW_DESTROY names these protected persistent resources/);
    assert.ok(allowed.stdout.includes(`${pool} (delete, create)\n`));
    assert.ok(allowed.stdout.includes(`${table} (delete)\n`));
    assert.doesNotMatch(allowed.stdout, /check passed/);
  }

  // Teardown preparation is a separate mode and stays as strict as before.
  assert.equal(inspect(`${pool},${table}`, '--deletion-protection-only').status, 1);
});

test('the v1 installer deploy honors the destruction override like the v2 inspector', () => {
  // deploy_v1 carries its own inline copy of the plan inspection; run that
  // exact script so the documented AIDLC_ALLOW_DESTROY contract covers
  // explicit v1 installs, downgrades, and reapplies too.
  const inline = readFileSync(join(root, installer), 'utf8').match(
    /deploy_v1\(\)[\s\S]*?node -e '([\s\S]+?)'\s+"\$plan_json"/,
  );
  assert.ok(inline, 'deploy_v1 inline plan inspector not found in scripts/install.sh');

  const dir = mkdtempSync(join(tmpdir(), 'aidlc-v1-plan-'));
  const plan = join(dir, 'plan.json');
  const pool = 'module.auth.aws_cognito_user_pool.main';
  const bucket = 'module.s3.aws_s3_bucket.artifacts';
  writeJson(plan, {
    resource_changes: [
      { address: pool, type: 'aws_cognito_user_pool', change: { actions: ['delete'] } },
      { address: bucket, type: 'aws_s3_bucket', change: { actions: ['delete'] } },
      {
        address: 'module.dynamodb.aws_dynamodb_table.agent_pool',
        type: 'aws_dynamodb_table',
        change: { actions: ['delete'] },
      },
    ],
  });
  const inspect = (value) =>
    run('node', ['-e', inline[1], plan], { env: { AIDLC_ALLOW_DESTROY: value } });
  const hint = `set AIDLC_ALLOW_DESTROY='${pool},${bucket}' for this run`;

  for (const value of ['', '0', '1', 'true']) {
    const rejected = inspect(value);
    assert.equal(rejected.status, 1, `AIDLC_ALLOW_DESTROY=${value}`);
    assert.match(rejected.stderr, /protected persistent resources would be destroyed/);
    assert.ok(rejected.stderr.includes(hint), rejected.stderr);
  }
  assert.doesNotMatch(inspect('').stderr, /not named/);

  // The plan destroys one more resource than the operator named.
  const grown = inspect(pool);
  assert.equal(grown.status, 1);
  assert.ok(grown.stderr.includes(`${pool} (delete)\n`));
  assert.ok(grown.stderr.includes(`${bucket} (delete, not named in AIDLC_ALLOW_DESTROY)`));
  assert.ok(grown.stderr.includes(hint), grown.stderr);

  const allowed = inspect(`${pool},${bucket}`);
  assert.equal(allowed.status, 0, allowed.stderr);
  assert.match(allowed.stdout, /AIDLC_ALLOW_DESTROY names these protected persistent resources/);
  assert.ok(allowed.stdout.includes(`${pool} (delete)\n`));
  assert.ok(allowed.stdout.includes(`${bucket} (delete)\n`));
  // The retired-pool exemption stays independent of the override.
  assert.doesNotMatch(allowed.stdout + grown.stderr, /agent_pool/);
});

test('Terraform plan inspection allows deleting the Gateway grant retirement table, not replacing it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aidlc-plan-'));
  const address = 'module.agentcore.aws_dynamodb_table.gateway_grant_retirements[0]';
  const offPlan = join(dir, 'off.json');
  const replacePlan = join(dir, 'replace.json');
  writeJson(offPlan, {
    resource_changes: [{ address, type: 'aws_dynamodb_table', change: { actions: ['delete'] } }],
  });
  writeJson(replacePlan, {
    resource_changes: [
      { address, type: 'aws_dynamodb_table', change: { actions: ['delete', 'create'] } },
    ],
  });

  const accepted = run('node', [inspector, offPlan]);
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.match(accepted.stdout, /Allowed Gateway grant retirement table removal/);

  const rejected = run('node', [inspector, replacePlan]);
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /protected persistent resources/);
});

test('Terraform plan inspection warns when the Neptune instance class changes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aidlc-neptune-class-plan-'));
  const planWith = (name, before, after, afterUnknown = {}) => {
    const path = join(dir, `${name}.json`);
    writeJson(path, {
      resource_changes: [
        {
          address: 'module.neptune.aws_neptune_cluster_instance.main',
          type: 'aws_neptune_cluster_instance',
          change: { actions: ['update'], before, after, after_unknown: afterUnknown },
        },
      ],
    });
    return path;
  };

  const queued = run('node', [
    inspector,
    planWith(
      'queued',
      { instance_class: 'db.t3.medium', apply_immediately: false },
      { instance_class: 'db.r7g.large', apply_immediately: false },
    ),
  ]);
  assert.equal(queued.status, 0, queued.stderr);
  assert.match(
    queued.stderr,
    /changes from db\.t3\.medium to db\.r7g\.large; the graph database restarts at the next maintenance window/,
  );

  const immediate = run('node', [
    inspector,
    planWith(
      'immediate',
      { instance_class: 'db.t3.medium', apply_immediately: false },
      { instance_class: 'db.t4g.medium', apply_immediately: true },
    ),
  ]);
  assert.equal(immediate.status, 0, immediate.stderr);
  assert.match(immediate.stderr, /restarts during this apply/);

  const unknown = run('node', [
    inspector,
    planWith(
      'unknown',
      { instance_class: 'db.t3.medium', apply_immediately: false },
      { apply_immediately: false },
      { instance_class: true },
    ),
  ]);
  assert.equal(unknown.status, 0, unknown.stderr);
  assert.match(unknown.stderr, /to a class known after apply; the graph database restarts/);

  const unchanged = run('node', [
    inspector,
    planWith(
      'unchanged',
      { instance_class: 'db.t3.medium', apply_immediately: false },
      { instance_class: 'db.t3.medium', apply_immediately: true },
    ),
  ]);
  assert.equal(unchanged.status, 0, unchanged.stderr);
  assert.doesNotMatch(unchanged.stderr, /graph database restarts/);
});

test('Terraform teardown preparation only permits existing-resource protection updates', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aidlc-teardown-plan-'));
  const address = 'module.dynamodb.aws_dynamodb_table.sessions';
  const allowedPlan = join(dir, 'allowed.json');
  const createPlan = join(dir, 'create.json');
  const unrelatedUpdatePlan = join(dir, 'unrelated-update.json');
  writeJson(allowedPlan, {
    resource_changes: [
      {
        address,
        type: 'aws_dynamodb_table',
        change: {
          actions: ['update'],
          before: {
            deletion_protection_enabled: true,
            name: 'sessions',
            billing_mode: 'PAY_PER_REQUEST',
          },
          after: {
            deletion_protection_enabled: false,
            name: 'sessions',
            billing_mode: 'PAY_PER_REQUEST',
          },
        },
      },
    ],
  });
  writeJson(createPlan, {
    resource_changes: [
      {
        address,
        type: 'aws_dynamodb_table',
        change: { actions: ['create'], before: null, after: { name: 'sessions' } },
      },
    ],
  });
  writeJson(unrelatedUpdatePlan, {
    resource_changes: [
      {
        address,
        type: 'aws_dynamodb_table',
        change: {
          actions: ['update'],
          before: {
            deletion_protection_enabled: true,
            name: 'sessions',
            billing_mode: 'PROVISIONED',
          },
          after: {
            deletion_protection_enabled: false,
            name: 'sessions',
            billing_mode: 'PAY_PER_REQUEST',
          },
        },
      },
    ],
  });

  const accepted = run('node', [inspector, allowedPlan, '--deletion-protection-only']);
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.match(accepted.stdout, /deletion-protection-only check passed/);

  for (const plan of [createPlan, unrelatedUpdatePlan]) {
    const rejected = run('node', [inspector, plan, '--deletion-protection-only']);
    assert.equal(rejected.status, 1);
    assert.match(rejected.stderr, /changes other than disabling deletion protection/);
  }
});

test('Terraform teardown preparation disables Cognito user pool protection only', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aidlc-teardown-cognito-'));
  const address = 'module.auth.aws_cognito_user_pool.main';
  const pool = (deletionProtection, extra = {}) => ({
    deletion_protection: deletionProtection,
    name: 'aidlc-dev-user-pool',
    mfa_configuration: 'OFF',
    ...extra,
  });
  const planWith = (name, change) => {
    const path = join(dir, `${name}.json`);
    writeJson(path, {
      resource_changes: [{ address, type: 'aws_cognito_user_pool', change }],
    });
    return path;
  };

  const disable = planWith('disable', {
    actions: ['update'],
    before: pool('ACTIVE'),
    after: pool('INACTIVE'),
  });
  // Already INACTIVE: Terraform plans a no-op, which needs no preparation.
  const alreadyInactive = planWith('already-inactive', {
    actions: ['no-op'],
    before: pool('INACTIVE'),
    after: pool('INACTIVE'),
  });
  for (const plan of [disable, alreadyInactive]) {
    const accepted = run('node', [inspector, plan, '--deletion-protection-only']);
    assert.equal(accepted.status, 0, accepted.stderr);
    assert.match(accepted.stdout, /deletion-protection-only check passed/);
  }

  const unsafe = [
    planWith('unrelated-update', {
      actions: ['update'],
      before: pool('ACTIVE'),
      after: pool('INACTIVE', { mfa_configuration: 'ON' }),
    }),
    planWith('enable', {
      actions: ['update'],
      before: pool('INACTIVE'),
      after: pool('ACTIVE'),
    }),
    planWith('boolean-value', {
      actions: ['update'],
      before: pool(true),
      after: pool(false),
    }),
    planWith('replace', {
      actions: ['delete', 'create'],
      before: pool('ACTIVE'),
      after: pool('INACTIVE'),
    }),
    planWith('delete', { actions: ['delete'], before: pool('ACTIVE'), after: null }),
    planWith('create', { actions: ['create'], before: null, after: pool('INACTIVE') }),
  ];
  for (const plan of unsafe) {
    const rejected = run('node', [inspector, plan, '--deletion-protection-only']);
    assert.equal(rejected.status, 1, plan);
    assert.match(rejected.stderr, /changes other than disabling deletion protection/);
  }
});

test('standalone Terraform deployment ends with the application URL', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aidlc-deploy-summary-'));
  const bin = join(dir, 'bin');
  const config = join(dir, 'config/environments');
  mkdirSync(bin, { recursive: true });
  mkdirSync(config, { recursive: true });
  writeFileSync(
    join(config, 'summary.tfvars'),
    'environment = "summary"\nproject_name = "aidlc"\naws_region = "eu-west-1"\n',
  );
  writeFileSync(join(config, 'summary.s3.tfbackend'), 'bucket = "state"\nkey = "state"\n');
  writeFileSync(
    join(bin, 'terraform'),
    `#!/usr/bin/env bash
case "$*" in
  *"plan "*)
    for arg in "$@"; do
      [[ "$arg" == -out=* ]] && : > "\${arg#-out=}"
    done
    ;;
  *"show -json "*) printf '{"resource_changes":[]}\\n' ;;
${fakeTerraformOutputs({
  application_url: 'https://app.example.invalid',
  aws_region: 'eu-west-1',
  v2_executions_table_name: 'auth-summary',
  environment: 'summary',
  seed_blocks_lambda_name: 'seed-summary',
})}
esac
`,
    { mode: 0o755 },
  );
  writeFileSync(
    join(bin, 'aws'),
    `#!/usr/bin/env bash
if [[ "$1" == --version ]]; then
  printf 'aws-cli/2.27.53 Python/3.13.4 Linux/6.8 exe/x86_64\\n'
  exit 0
fi
if [[ "$*" == *"ecs describe-clusters"* ]]; then
  printf 'None\\n'
  exit 0
fi
if [[ "$*" == *"lambda invoke"* ]]; then
  for arg in "$@"; do
    [[ "$arg" == */aidlc-seed.* ]] && printf '{}\\n' > "$arg"
  done
  printf 'None\\n'
fi
`,
    { mode: 0o755 },
  );

  writeFileSync(
    join(bin, 'node'),
    `#!/usr/bin/env bash
if [[ "$1" == */verify-deployed-code.mjs ]]; then
  exit 0
fi
if [[ "$1" == */initialize-agent-auth-inventory.mjs ]]; then
  exit 0
fi
if [[ "$1" == */prepare-aidlc-releases.mjs ]]; then
  exit 0
fi
exec '${process.execPath}' "$@"
`,
    { mode: 0o755 },
  );

  stubPublicEcr(bin);
  const deployed = run(
    'bash',
    [deployTerraform, 'summary', '--plan-file', join(dir, 'summary.tfplan')],
    {
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        DOCKER_CONFIG: join(dir, 'docker'),
        AIDLC_CONFIG_DIR: join(dir, 'config'),
        AIDLC_SKIP_NPM_CI: '1',
      },
    },
  );

  assert.equal(deployed.status, 0, deployed.stderr);
  assert.match(deployed.stdout, /Infrastructure deployment complete/);
  assert.match(deployed.stdout, /Environment:\s+summary/);
  assert.match(deployed.stdout, /Region:\s+eu-west-1/);
  assert.match(deployed.stdout, /Application URL:\s+https:\/\/app\.example\.invalid/);
  assert.match(deployed.stdout, /Next step:.*deploy-frontend\.sh summary/);
});

// Mocked terraform + aws for standalone deploy runs. Records every terraform
// invocation so argument passthrough can be asserted, and answers the outputs
// the deployment summary reads.
const standaloneDeployEnv = (dir, { customDomain = false } = {}) => {
  const bin = join(dir, 'bin');
  const config = join(dir, 'config/environments');
  const terraformLog = join(dir, 'terraform.log');
  const awsLog = join(dir, 'aws.log');
  mkdirSync(bin, { recursive: true });
  mkdirSync(config, { recursive: true });
  writeFileSync(
    join(config, 'summary.tfvars'),
    [
      'environment = "summary"',
      'project_name = "aidlc"',
      'aws_region = "eu-west-1"',
      'app_domain = ""',
      '',
    ].join('\n'),
  );
  writeFileSync(join(config, 'summary.s3.tfbackend'), 'bucket = "state"\nkey = "state"\n');
  writeFileSync(
    join(bin, 'terraform'),
    `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$AIDLC_TERRAFORM_LOG"
case "$*" in
  "apply "*)
    # Progress, a warning and Terraform's coloured output list, as a real apply prints them.
    printf 'module.api.aws_lambda_function.this: Modifications complete after 2s\\n'
    printf 'Warning: Argument is deprecated\\n'
    [[ -z "\${AIDLC_FAKE_APPLY_EXIT:-}" ]] || exit "$AIDLC_FAKE_APPLY_EXIT"
    printf '\\033[0m\\033[1m\\033[32m\\nApply complete! Resources: 0 added, 1 changed, 0 destroyed.\\033[0m\\n'
    printf '\\033[0m\\033[1m\\033[32m\\nOutputs:\\n\\n'
    printf '\\033[0mmarker_arn = "arn:aws:iam::000000000000:role/marker"\\n'
    ;;
  *"plan "*)
    # The refresh lines with resource IDs, a warning and the plan line, coloured as Terraform prints them.
    printf '\\033[0m\\033[1mmodule.api.aws_api_gateway_rest_api.this: Refreshing state... [id=api-0example]\\033[0m\\n'
    printf '\\033[0m\\033[1mdata.aws_caller_identity.current: Read complete after 0s [id=000000000000]\\033[0m\\n'
    printf '\\nWarning: Argument is deprecated\\n'
    [[ -z "\${AIDLC_FAKE_PLAN_EXIT:-}" ]] || exit "$AIDLC_FAKE_PLAN_EXIT"
    printf '\\033[1mPlan:\\033[0m 0 to add, 1 to change, 0 to destroy.\\n'
    for arg in "$@"; do
      [[ "$arg" == -out=* ]] && : > "\${arg#-out=}"
    done
    ;;
  *"show -json "*) printf '{"resource_changes":[]}\\n' ;;
${fakeTerraformOutputs({
  application_aliases: { env: 'AIDLC_FAKE_ALIASES', fallback: '[]', json: true },
  application_url: { env: 'AIDLC_FAKE_APP_URL', fallback: 'https://app.example.invalid' },
  application_domain: { env: 'AIDLC_FAKE_APP_DOMAIN', fallback: 'app.example.invalid' },
  custom_domain_enabled: { env: 'AIDLC_FAKE_CUSTOM_DOMAIN', fallback: 'false' },
  dns_managed_by_terraform: { env: 'AIDLC_FAKE_DNS_MANAGED', fallback: 'false' },
  dns_target: { env: 'AIDLC_FAKE_DNS_TARGET', fallback: 'd111111abcdef8.cloudfront.net' },
  auth_mode: { env: 'AIDLC_FAKE_AUTH_MODE', fallback: 'local' },
  sso_providers: { env: 'AIDLC_FAKE_SSO_PROVIDERS', fallback: '[]', json: true },
  oidc_idp_callback_url: 'https://broker.example.invalid/oauth2/idpresponse',
  saml_acs_url: 'https://broker.example.invalid/saml2/idpresponse',
  saml_entity_id: 'urn:amazon:cognito:sp:eu-west-1_pool',
  nat_egress_public_ips: { env: 'AIDLC_FAKE_NAT_IPS', fallback: '["192.0.2.20"]', json: true },
  aws_region: 'eu-west-1',
  v2_executions_table_name: 'auth-summary',
  environment: 'summary',
  seed_blocks_lambda_name: 'seed-summary',
})}
esac
`,
    { mode: 0o755 },
  );
  writeFileSync(
    join(bin, 'aws'),
    `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$AIDLC_AWS_LOG"
if [[ "$1" == --version ]]; then
  printf '%s\\n' "\${AIDLC_FAKE_AWS_VERSION:-aws-cli/2.27.53 Python/3.13.4 Linux/6.8 exe/x86_64}"
  exit 0
fi
if [[ "$*" == *"ecs describe-clusters"* ]]; then
  printf 'None\\n'
  exit 0
fi
if [[ "$*" == *"lambda invoke"* ]]; then
  for arg in "$@"; do
    [[ "$arg" == */aidlc-seed.* ]] && printf '{}\\n' > "$arg"
  done
  printf 'None\\n'
fi
`,
    { mode: 0o755 },
  );

  writeFileSync(
    join(bin, 'node'),
    `#!/usr/bin/env bash
if [[ "$1" == */initialize-agent-auth-inventory.mjs ]]; then
  printf 'initialize-inventory %s %s\\n' "$AWS_REGION" "$V2_PROCESS_TABLE" >> "$AIDLC_TERRAFORM_LOG"
  exit "\${AIDLC_FAKE_INVENTORY_EXIT:-0}"
fi
if [[ "$1" == */prepare-aidlc-releases.mjs ]]; then
  printf 'prepare-releases %s %s\\n' "$AWS_REGION" "$SEED_BLOCKS_FUNCTION" >> "$AIDLC_TERRAFORM_LOG"
  exit "\${AIDLC_FAKE_RELEASE_PREP_EXIT:-0}"
fi
if [[ "$1" == */verify-deployed-code.mjs ]]; then
  cat > /dev/null
  printf 'verify-deployed-code %s\\n' "$AWS_REGION" >> "$AIDLC_TERRAFORM_LOG"
  exit "\${AIDLC_FAKE_VERIFY_EXIT:-0}"
fi
exec '${process.execPath}' "$@"
`,
    { mode: 0o755 },
  );

  stubPublicEcr(bin);
  return {
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      DOCKER_CONFIG: join(dir, 'docker'),
      AIDLC_CONFIG_DIR: join(dir, 'config'),
      AIDLC_SKIP_NPM_CI: '1',
      AIDLC_TERRAFORM_LOG: terraformLog,
      AIDLC_AWS_LOG: awsLog,
      ...(customDomain
        ? {
            AIDLC_FAKE_CUSTOM_DOMAIN: 'true',
            AIDLC_FAKE_APP_DOMAIN: 'aidlc.example.com',
            AIDLC_FAKE_APP_URL: 'https://aidlc.example.com',
            AIDLC_FAKE_ALIASES: '["aidlc.example.com","www.aidlc.example.com"]',
          }
        : {}),
    },
    terraformLog,
    awsLog,
    planFile: join(dir, 'summary.tfplan'),
  };
};

test('standalone all/apply fails Public ECR authentication before Terraform or retired-task mutations', (t) => {
  for (const phase of ['all', 'apply']) {
    const dir = mkdtempSync(join(tmpdir(), 'aidlc-deploy-ecr-denied-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const { env, terraformLog, awsLog, planFile } = standaloneDeployEnv(dir);
    writeFileSync(planFile, 'saved plan');
    const result = run(
      'bash',
      [deployTerraform, 'summary', '--phase', phase, '--plan-file', planFile],
      {
        env: { ...env, ECR_TEST_LOGIN_FAIL: '1' },
      },
    );
    assert.equal(result.status, 1);
    assert.match(
      result.stderr,
      /ecr-public:GetAuthorizationToken and sts:GetServiceBearerToken in us-east-1/,
    );
    assert.ok(!existsSync(terraformLog));
    assert.ok(!existsSync(awsLog));
  }
});

const outputCalls = (terraformLog) =>
  readFileSync(terraformLog, 'utf8')
    .split('\n')
    .filter((line) => /(^| )output( |$)/.test(line))
    .map((line) => line.replace(/^-chdir=\S+ /, ''));

test('standalone deployment reads every output with one call after the apply', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aidlc-deploy-outputs-'));
  const { env, terraformLog, planFile } = standaloneDeployEnv(dir);

  const deployed = run('bash', [deployTerraform, 'summary', '--plan-file', planFile], { env });
  assert.equal(deployed.status, 0, deployed.stderr);
  // Before the plan, only the deployed OS package epoch is read.
  assert.deepEqual(outputCalls(terraformLog), ['output -raw os_packages_epoch', 'output -json']);
  const commands = readFileSync(terraformLog, 'utf8').trim().split('\n');
  const applied = commands.findIndex((line) => line.startsWith('apply '));
  const loaded = commands.findIndex((line) => line.endsWith(' output -json'));
  assert.ok(applied >= 0 && loaded === applied + 1, commands.join('\n'));
  assert.ok(commands.includes('initialize-inventory eu-west-1 auth-summary'));
  assert.ok(commands.includes('prepare-releases eu-west-1 seed-summary'));
  assert.match(deployed.stdout, /Application URL:\s+https:\/\/app\.example\.invalid/);
});

test('standalone deployment hides the output list Terraform prints after the apply', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aidlc-deploy-hidden-outputs-'));
  const { env, planFile } = standaloneDeployEnv(dir);

  const deployed = run('bash', [deployTerraform, 'summary', '--plan-file', planFile], { env });
  assert.equal(deployed.status, 0, deployed.stderr);
  assert.match(deployed.stdout, /^Apply complete! Resources: 0 added, 1 changed, 0 destroyed\./m);
  assert.match(deployed.stdout, /^module\.api\.aws_lambda_function\.this: Modifications complete/m);
  assert.match(deployed.stdout, /^Warning: Argument is deprecated$/m);
  assert.doesNotMatch(deployed.stdout, /marker_arn|000000000000|^Outputs:/m);
  // The filter resets the colour Terraform leaves open before the hint.
  assert.match(
    deployed.stdout.replaceAll('\u001b[0m', ''),
    /^Terraform outputs are not printed; list them with: terraform -chdir=\S+\/terraform output$/m,
  );
  assert.match(deployed.stdout, /Infrastructure deployment complete/);
});

test('standalone deployment prints the plan without its refresh lines', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aidlc-deploy-plan-refresh-'));
  const { env, planFile } = standaloneDeployEnv(dir);

  const planned = run(
    'bash',
    [deployTerraform, 'summary', '--phase', 'plan', '--plan-file', planFile],
    { env },
  );
  assert.equal(planned.status, 0, planned.stderr);
  assert.doesNotMatch(planned.stdout, /Refreshing state|Read complete|api-0example|000000000000/);
  assert.match(planned.stdout, /^Refreshed 1 resources and read 1 data sources\.$/m);
  assert.match(planned.stdout, /^Warning: Argument is deprecated$/m);
  assert.match(planned.stdout, /Plan:.* 0 to add, 1 to change, 0 to destroy\./);
  assert.match(planned.stdout, /^Terraform plan ready: /m);
});

test('standalone deployment keeps the exit code of a failed plan behind the refresh filter', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aidlc-deploy-plan-fails-'));
  const { env, terraformLog, planFile } = standaloneDeployEnv(dir);

  const planned = run('bash', [deployTerraform, 'summary', '--plan-file', planFile], {
    env: { ...env, AIDLC_FAKE_PLAN_EXIT: '1' },
  });
  assert.equal(planned.status, 1);
  assert.match(planned.stdout, /^Refreshed 1 resources and read 1 data sources\.$/m);
  assert.match(planned.stdout, /^Warning: Argument is deprecated$/m);
  assert.doesNotMatch(readFileSync(terraformLog, 'utf8'), /^show |^apply /m);
});

test('standalone deployment keeps the exit code of a failed apply behind the output filter', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aidlc-deploy-apply-fails-'));
  const { env, terraformLog, planFile } = standaloneDeployEnv(dir);

  const deployed = run('bash', [deployTerraform, 'summary', '--plan-file', planFile], {
    env: { ...env, AIDLC_FAKE_APPLY_EXIT: '1' },
  });
  assert.equal(deployed.status, 1);
  assert.match(deployed.stdout, /Modifications complete/);
  assert.doesNotMatch(deployed.stdout, /Terraform outputs are not printed|deployment complete/);
  assert.doesNotMatch(readFileSync(terraformLog, 'utf8'), /output -json|initialize-inventory/);
});

test('standalone deployment summary starts with the application URL', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aidlc-deploy-summary-url-'));
  const { env, planFile } = standaloneDeployEnv(dir);

  const deployed = run('bash', [deployTerraform, 'summary', '--plan-file', planFile], { env });
  assert.equal(deployed.status, 0, deployed.stderr);
  const lines = deployed.stdout.split('\n');
  assert.equal(
    lines[lines.indexOf('Infrastructure deployment complete') + 1],
    '  Application URL: https://app.example.invalid',
  );
});

// Replaces the fake's answer to every `terraform output` form.
const withOutputsAnswer = (terraform, answer) =>
  writeFileSync(
    terraform,
    readFileSync(terraform, 'utf8').replace(
      'case "$*" in',
      `case "$*" in\n  *"output "*|*" output") ${answer} ;;`,
    ),
  );
// A state without outputs: `-json` prints {} and a named read fails.
const noOutputsAnswer =
  '[[ "$*" == *"output -json" ]] && printf "{}" || { printf "Error: Output \\"%s\\" not found\\n" "${@: -1}" >&2; exit 1; }';
const stateLockAnswer = 'echo "Error: Error acquiring the state lock" >&2; exit 1';

// These two keep the failures of the per-output reads.
test('standalone deployment stops after the apply when the state has no inventory output', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aidlc-deploy-no-outputs-'));
  const { env, terraformLog, planFile } = standaloneDeployEnv(dir);
  withOutputsAnswer(join(dir, 'bin/terraform'), noOutputsAnswer);

  const deployed = run('bash', [deployTerraform, 'summary', '--plan-file', planFile], { env });
  assert.equal(deployed.status, 1);
  assert.match(deployed.stderr, /^Error: Output "aws_region" not found$/m);
  assert.doesNotMatch(readFileSync(terraformLog, 'utf8'), /initialize-inventory/);
});

test('standalone deployment stops with Terraform error when the outputs cannot be read', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aidlc-deploy-outputs-error-'));
  const { env, terraformLog, planFile } = standaloneDeployEnv(dir);
  withOutputsAnswer(join(dir, 'bin/terraform'), stateLockAnswer);

  const deployed = run('bash', [deployTerraform, 'summary', '--plan-file', planFile], { env });
  assert.equal(deployed.status, 1);
  assert.match(deployed.stderr, /^Error: Error acquiring the state lock$/m);
  assert.doesNotMatch(readFileSync(terraformLog, 'utf8'), /initialize-inventory/);
});

test('standalone deployment forwards --var overrides to terraform plan', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aidlc-deploy-var-'));
  const { env, terraformLog, planFile } = standaloneDeployEnv(dir);

  const deployed = run(
    'bash',
    [
      deployTerraform,
      'summary',
      '--plan-file',
      planFile,
      '--var',
      'app_domain=aidlc.example.com',
      '--var',
      'route53_zone_id=Z1234567890ABC',
      '--var',
      'aidlc_release_pinning=off',
    ],
    { env },
  );
  assert.equal(deployed.status, 0, deployed.stderr);

  // -var must reach the plan; terraform ranks it above -var-file, which is why
  // it can override a key the tfvars already sets.
  const planLine = readFileSync(terraformLog, 'utf8')
    .split('\n')
    .find((line) => line.startsWith('plan '));
  assert.ok(planLine, 'expected a terraform plan invocation');
  assert.match(planLine, /-var-file=\S+summary\.tfvars/);
  assert.match(planLine, /-var app_domain=aidlc\.example\.com/);
  assert.match(planLine, /-var route53_zone_id=Z1234567890ABC/);
  assert.match(planLine, /-var aidlc_release_pinning=off/);
});

test('standalone deployment omits --var entirely when none are given', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aidlc-deploy-novar-'));
  const { env, terraformLog, planFile } = standaloneDeployEnv(dir);

  const deployed = run('bash', [deployTerraform, 'summary', '--plan-file', planFile], { env });
  assert.equal(deployed.status, 0, deployed.stderr);

  const planLine = readFileSync(terraformLog, 'utf8')
    .split('\n')
    .find((line) => line.startsWith('plan '));
  assert.doesNotMatch(planLine, /-var /);
});

test('standalone deployment can skip the post-apply baseline seed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aidlc-deploy-skip-seed-'));
  const { env, awsLog, planFile } = standaloneDeployEnv(dir);

  const deployed = run(
    'bash',
    [deployTerraform, 'summary', '--plan-file', planFile, '--skip-seed'],
    { env },
  );

  assert.equal(deployed.status, 0, deployed.stderr);
  assert.match(deployed.stdout, /Skipping AI-DLC default workflow/);
  assert.doesNotMatch(readFileSync(awsLog, 'utf8'), /lambda invoke/);
});

test('standalone deployment checks the deployed code right after apply', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'aidlc-deploy-verify-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { env, terraformLog, planFile } = standaloneDeployEnv(dir);

  const deployed = run('bash', [deployTerraform, 'summary', '--plan-file', planFile], { env });

  assert.equal(deployed.status, 0, deployed.stderr);
  const log = readFileSync(terraformLog, 'utf8');
  assert.ok(log.indexOf('apply ') < log.indexOf('verify-deployed-code eu-west-1'), log);
  assert.ok(
    log.indexOf('verify-deployed-code eu-west-1') < log.indexOf('initialize-inventory'),
    log,
  );
  assert.match(log, /^show -json$/m);
  // Its duration is printed like the installer's phases, so updates can be compared.
  assert.match(deployed.stdout, /^Deployed code check took \d+m\d{2}s\.$/m);
});

test('standalone deployment stops before the data steps when the deployed code differs', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'aidlc-deploy-verify-fail-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { env, terraformLog, awsLog, planFile } = standaloneDeployEnv(dir);

  const deployed = run('bash', [deployTerraform, 'summary', '--plan-file', planFile], {
    env: { ...env, AIDLC_FAKE_VERIFY_EXIT: '1' },
  });

  assert.equal(deployed.status, 1);
  assert.match(
    deployed.stderr,
    /Terraform applied the plan, but AWS does not run what this deployment built/,
  );
  assert.doesNotMatch(readFileSync(terraformLog, 'utf8'), /initialize-inventory|prepare-releases/);
  assert.doesNotMatch(readFileSync(awsLog, 'utf8'), /lambda invoke/);
});

test('standalone deployment warns when the deployed code check is skipped', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'aidlc-deploy-verify-skip-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { env, terraformLog, planFile } = standaloneDeployEnv(dir);

  const deployed = run('bash', [deployTerraform, 'summary', '--plan-file', planFile], {
    env: { ...env, AIDLC_SKIP_DEPLOY_VERIFY: '1', AIDLC_FAKE_VERIFY_EXIT: '1' },
  });

  assert.equal(deployed.status, 0, deployed.stderr);
  assert.match(
    deployed.stderr,
    /WARNING: AIDLC_SKIP_DEPLOY_VERIFY=1: the deployed Lambda code and container images were NOT checked/,
  );
  assert.doesNotMatch(readFileSync(terraformLog, 'utf8'), /^verify-deployed-code /m);
});

test('standalone deployment stops before Terraform when the AWS CLI is too old for the check', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'aidlc-deploy-verify-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { env, terraformLog, planFile } = standaloneDeployEnv(dir);

  // 2.9 sorts after 2.27 as text; the version must compare as numbers.
  const deployed = run('bash', [deployTerraform, 'summary', '--plan-file', planFile], {
    env: { ...env, AIDLC_FAKE_AWS_VERSION: 'aws-cli/2.9.60 Python/3.11.6 Linux/6.8 exe/x86_64' },
  });

  assert.equal(deployed.status, 1);
  assert.match(
    deployed.stderr,
    /Error: the deployed code check needs AWS CLI 2\.27\.53 or later; found: aws-cli\/2\.9\.60 /,
  );
  assert.match(deployed.stderr, /Upgrade the AWS CLI/);
  assert.equal(existsSync(terraformLog), false, 'Terraform ran with an AWS CLI that is too old');
});

test('standalone deployment accepts an older AWS CLI when the check is skipped', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'aidlc-deploy-verify-cli-skip-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { env, planFile } = standaloneDeployEnv(dir);

  const deployed = run('bash', [deployTerraform, 'summary', '--plan-file', planFile], {
    env: {
      ...env,
      AIDLC_SKIP_DEPLOY_VERIFY: '1',
      AIDLC_FAKE_AWS_VERSION: 'aws-cli/2.9.60 Python/3.11.6 Linux/6.8 exe/x86_64',
    },
  });

  assert.equal(deployed.status, 0, deployed.stderr);
});

test('deployment prepares supported catalogs after apply even when baseline reseeding is skipped', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aidlc-deploy-releases-'));
  const { env, terraformLog, planFile } = standaloneDeployEnv(dir);
  const result = run('bash', [deployTerraform, 'summary', '--plan-file', planFile, '--skip-seed'], {
    env,
  });
  assert.equal(result.status, 0, result.stderr);
  const log = readFileSync(terraformLog, 'utf8');
  assert.match(log, /prepare-releases eu-west-1 seed-summary/);
  assert.ok(log.indexOf('apply ') < log.indexOf('prepare-releases '));
});

test('deployment fails visibly if a supported catalog cannot be prepared', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aidlc-deploy-releases-fail-'));
  const { env, planFile } = standaloneDeployEnv(dir);
  const result = run('bash', [deployTerraform, 'summary', '--plan-file', planFile], {
    env: { ...env, AIDLC_FAKE_RELEASE_PREP_EXIT: '42' },
  });
  assert.equal(result.status, 42);
  assert.doesNotMatch(result.stdout, /Infrastructure deployment complete/);
  assert.match(result.stdout, /AI-DLC default workflow and building blocks applied/);
  assert.match(result.stderr, /prepare-aidlc-releases\.mjs/);
});

test('deployment initializes inventory after apply even when baseline seeding is skipped', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aidlc-deploy-inventory-'));
  const { env, terraformLog, planFile } = standaloneDeployEnv(dir);
  const planned = run(
    'bash',
    [deployTerraform, 'summary', '--phase', 'plan', '--plan-file', planFile],
    { env },
  );
  assert.equal(planned.status, 0, planned.stderr);
  assert.doesNotMatch(readFileSync(terraformLog, 'utf8'), /initialize-inventory/);
  const applied = run(
    'bash',
    [deployTerraform, 'summary', '--phase', 'apply', '--plan-file', planFile, '--skip-seed'],
    { env },
  );
  assert.equal(applied.status, 0, applied.stderr);
  const log = readFileSync(terraformLog, 'utf8');
  assert.match(log, /initialize-inventory eu-west-1 auth-summary/);
  assert.ok(log.indexOf(`apply ${planFile}`) < log.indexOf('initialize-inventory'));
});

test('deployment fails and retains the plan when inventory initialization fails', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aidlc-deploy-inventory-failed-'));
  const { env, awsLog, planFile } = standaloneDeployEnv(dir);
  const result = run('bash', [deployTerraform, 'summary', '--plan-file', planFile], {
    env: { ...env, AIDLC_FAKE_INVENTORY_EXIT: '1' },
  });
  assert.equal(result.status, 1);
  assert.ok(existsSync(planFile));
  assert.doesNotMatch(result.stdout, /Infrastructure deployment complete/);
  assert.doesNotMatch(readFileSync(awsLog, 'utf8'), /lambda invoke/);
});

test('standalone deployment rejects malformed and misplaced --var', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aidlc-deploy-badvar-'));
  const { env, planFile } = standaloneDeployEnv(dir);

  const malformed = run('bash', [deployTerraform, 'summary', '--var', 'notakeyvalue'], { env });
  assert.equal(malformed.status, 2);
  assert.match(malformed.stderr, /--var expects KEY=VALUE/);

  // A saved plan already has its variables baked in; terraform refuses -var there.
  const onApply = run(
    'bash',
    [
      deployTerraform,
      'summary',
      '--phase',
      'apply',
      '--plan-file',
      planFile,
      '--var',
      'app_domain=x',
    ],
    { env },
  );
  assert.equal(onApply.status, 2);
  assert.match(onApply.stderr, /--var applies at plan time/);
});

test('standalone deployment accepts SSO flags and embeds normalized providers in the plan', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aidlc-deploy-sso-'));
  const { env, terraformLog, planFile } = standaloneDeployEnv(dir);
  const ssoConfig = join(dir, 'sso.json');
  writeJson(ssoConfig, {
    providers: [
      {
        name: 'CorporateOIDC',
        displayName: 'Corporate identity',
        type: 'oidc',
        issuerUrl: 'https://idp.example.com',
        clientId: 'client-id',
        clientSecretArn: 'arn:aws:secretsmanager:eu-west-1:111122223333:secret:aidlc/oidc-AbCdEf',
        claims: { email: 'email', name: 'name', roles: 'groups' },
        roleMappings: { 'platform-admin': ['aidlc-admin'] },
        requiredClaimValues: ['aidlc-user'],
      },
    ],
  });

  const deployed = run(
    'bash',
    [
      deployTerraform,
      'summary',
      '--plan-file',
      planFile,
      '--auth-mode',
      'hybrid',
      '--sso-config',
      ssoConfig,
    ],
    {
      env: {
        ...env,
        AIDLC_FAKE_AUTH_MODE: 'hybrid',
        AIDLC_FAKE_SSO_PROVIDERS:
          '[{"name":"CorporateOIDC","displayName":"Corporate identity","type":"oidc"}]',
      },
    },
  );
  assert.equal(deployed.status, 0, deployed.stderr);

  const planLine = readFileSync(terraformLog, 'utf8')
    .split('\n')
    .find((line) => line.startsWith('plan '));
  assert.match(planLine, /-var auth_mode=hybrid/);
  assert.match(planLine, /-var sso_providers=.*CorporateOIDC/);
  assert.match(planLine, /role_mappings.*platform-admin/);
  assert.match(deployed.stdout, /Authentication:\s+hybrid/);
  assert.match(deployed.stdout, /SSO providers:\s+Corporate identity/);
  assert.match(deployed.stdout, /OIDC callback:\s+https:\/\/broker\.example\.invalid/);
  assert.match(deployed.stdout, /SAML entity ID:\s+urn:amazon:cognito:sp:eu-west-1_pool/);
});

test('standalone deployment reads managed SSO tfvars and rejects SSO flags on saved-plan apply', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aidlc-deploy-sso-tfvars-'));
  const { env, terraformLog, planFile } = standaloneDeployEnv(dir);
  writeJson(join(dir, 'config/environments/summary.sso.tfvars.json'), {
    auth_mode: 'hybrid',
    sso_providers: {},
  });

  const planned = run(
    'bash',
    [deployTerraform, 'summary', '--phase', 'plan', '--plan-file', planFile],
    { env },
  );
  assert.equal(planned.status, 0, planned.stderr);
  const planLine = readFileSync(terraformLog, 'utf8')
    .split('\n')
    .find((line) => line.startsWith('plan '));
  assert.match(planLine, /-var-file=\S+summary\.sso\.tfvars\.json/);
  assert.doesNotMatch(planLine, /gateway\.tfvars\.json/);

  const rejected = run(
    'bash',
    [
      deployTerraform,
      'summary',
      '--phase',
      'apply',
      '--plan-file',
      planFile,
      '--auth-mode',
      'local',
    ],
    { env },
  );
  assert.equal(rejected.status, 2);
  assert.match(rejected.stderr, /apply at plan time/);
});

test('standalone deployment plans with the generated MCP Gateway variable file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aidlc-deploy-gateway-tfvars-'));
  const { env, terraformLog, planFile } = standaloneDeployEnv(dir);
  writeJson(join(dir, 'config/environments/summary.gateway.tfvars.json'), {
    enable_mcp_gateway: true,
  });

  const planned = run(
    'bash',
    [deployTerraform, 'summary', '--phase', 'plan', '--plan-file', planFile],
    { env },
  );
  assert.equal(planned.status, 0, planned.stderr);
  const planLine = readFileSync(terraformLog, 'utf8')
    .split('\n')
    .find((line) => line.startsWith('plan '));
  assert.match(
    planLine,
    /-var-file=\S+summary\.tfvars -var-file=\S+summary\.gateway\.tfvars\.json/,
  );
});

test('frontend environment generation preserves enterprise provider labels', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aidlc-generate-env-sso-'));
  const bin = join(dir, 'bin');
  const scripts = join(dir, 'scripts');
  const config = join(dir, 'config/environments');
  mkdirSync(bin, { recursive: true });
  mkdirSync(scripts, { recursive: true });
  mkdirSync(config, { recursive: true });
  mkdirSync(join(dir, 'terraform'));
  mkdirSync(join(dir, 'frontend'));
  cpSync(join(root, generateEnv), join(scripts, 'generate-env.sh'));
  mkdirSync(join(scripts, 'lib'));
  cpSync(scriptsLib, join(scripts, 'lib'), { recursive: true });
  writeFileSync(join(config, 'summary.tfvars'), 'environment = "summary"\n');
  writeFileSync(
    join(bin, 'terraform'),
    `#!/usr/bin/env bash
case "$*" in
${fakeTerraformOutputs({
  environment: 'summary',
  aws_region: 'eu-west-1',
  user_pool_id: 'eu-west-1_pool',
  user_pool_client_id: 'client-id',
  auth_mode: 'hybrid',
  cognito_hosted_ui_domain: 'https://broker.example.invalid',
  auth_callback_url: 'https://app.example.invalid/auth/callback',
  sso_providers: { env: 'AIDLC_FAKE_SSO_PROVIDERS', fallback: '[]', json: true },
  application_domain: 'app.example.invalid',
})}
esac
`,
    { mode: 0o755 },
  );
  const providers = [
    {
      name: 'CorporateOIDC',
      displayName: "Company's identity",
      type: 'oidc',
    },
  ];

  const generated = run('bash', [join(scripts, 'generate-env.sh'), 'summary'], {
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      AIDLC_CONFIG_DIR: join(dir, 'config'),
      AIDLC_FAKE_SSO_PROVIDERS: JSON.stringify(providers),
    },
  });
  assert.equal(generated.status, 0, generated.stderr);

  const envText = readFileSync(join(dir, 'frontend/.env'), 'utf8');
  const encoded = envText.match(/^VITE_SSO_PROVIDERS=(.+)$/m)?.[1];
  assert.ok(encoded?.startsWith('uri:'));
  assert.deepEqual(JSON.parse(decodeURIComponent(encoded.slice(4))), providers);
  assert.match(envText, /^VITE_AUTH_MODE=hybrid$/m);
  assert.match(
    envText,
    /^VITE_AUTH_CALLBACK_URL="https:\/\/app\.example\.invalid\/auth\/callback"$/m,
  );
});

// Each value has its ::add-mask:: line before the first other line that shows it.
const assertMaskedBeforeShown = (stdout, values) => {
  const lines = stdout.split('\n');
  for (const value of values) {
    const masked = lines.indexOf(`::add-mask::${value}`);
    const shown = lines.findIndex(
      (line) => !line.startsWith('::add-mask::') && line.includes(value),
    );
    assert.ok(masked >= 0, `${value} is not masked`);
    assert.ok(shown > masked, `${value} is shown at line ${shown}, masked at line ${masked}`);
  }
};

test('standalone deployment summary reports the custom domain and external DNS records', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aidlc-deploy-domain-'));
  const { env, planFile } = standaloneDeployEnv(dir, { customDomain: true });

  const deployed = run('bash', [deployTerraform, 'summary', '--plan-file', planFile], { env });
  assert.equal(deployed.status, 0, deployed.stderr);
  assert.match(deployed.stdout, /Application URL:\s+https:\/\/aidlc\.example\.com/);
  assert.match(deployed.stdout, /Custom domain:\s+aidlc\.example\.com/);
  assert.match(deployed.stdout, /DNS is managed outside this deployment/);
  assert.match(deployed.stdout, /aidlc\.example\.com\s+A\s+-> d111111abcdef8\.cloudfront\.net/);
  assert.match(deployed.stdout, /aidlc\.example\.com\s+AAAA\s+-> d111111abcdef8\.cloudfront\.net/);
  assert.match(
    deployed.stdout,
    /www\.aidlc\.example\.com\s+A\s+-> d111111abcdef8\.cloudfront\.net/,
  );
  // Outside GitHub Actions nothing is masked.
  assert.doesNotMatch(deployed.stdout, /::add-mask::/);
});

test('standalone deployment in GitHub Actions masks the summary values before it prints them', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aidlc-deploy-masks-'));
  const { env, terraformLog, planFile } = standaloneDeployEnv(dir, { customDomain: true });

  const deployed = run('bash', [deployTerraform, 'summary', '--plan-file', planFile], {
    env: { ...env, GITHUB_ACTIONS: 'true' },
  });
  assert.equal(deployed.status, 0, deployed.stderr);
  assertMaskedBeforeShown(deployed.stdout, [
    'https://broker.example.invalid/oauth2/idpresponse',
    'https://broker.example.invalid/saml2/idpresponse',
    'urn:amazon:cognito:sp:eu-west-1_pool',
    'd111111abcdef8.cloudfront.net',
    '192.0.2.20',
  ]);
  // The deployed values are masked before the plan can print them.
  const lines = deployed.stdout.split('\n');
  assert.ok(
    lines.indexOf('::add-mask::d111111abcdef8.cloudfront.net') <
      lines.indexOf('Planning deployment...'),
  );
  assert.deepEqual(outputCalls(terraformLog), [
    'output -json',
    'output -raw os_packages_epoch',
    'output -json',
  ]);
});

test('standalone deployment summary stays quiet about DNS when Terraform manages it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aidlc-deploy-domain-r53-'));
  const { env, planFile } = standaloneDeployEnv(dir, { customDomain: true });

  const deployed = run('bash', [deployTerraform, 'summary', '--plan-file', planFile], {
    env: { ...env, AIDLC_FAKE_DNS_MANAGED: 'true' },
  });
  assert.equal(deployed.status, 0, deployed.stderr);
  assert.match(deployed.stdout, /Custom domain:\s+aidlc\.example\.com/);
  assert.doesNotMatch(deployed.stdout, /DNS is managed outside/);
});

test('standalone deployment summary lists the NAT egress addresses for the default VPC scope', () => {
  // The apply no longer prints its output list, so the summary is where they show.
  const dir = mkdtempSync(join(tmpdir(), 'aidlc-deploy-nat-'));
  const { env, planFile } = standaloneDeployEnv(dir);

  const deployed = run('bash', [deployTerraform, 'summary', '--plan-file', planFile], { env });
  assert.equal(deployed.status, 0, deployed.stderr);
  assert.match(deployed.stdout, /^ {2}NAT egress IPs: {2}\["192\.0\.2\.20"\]$/m);
});

test('standalone deployment summary has no NAT line for a deployment without NAT gateways', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aidlc-deploy-no-nat-'));
  const { env, planFile } = standaloneDeployEnv(dir);

  const deployed = run('bash', [deployTerraform, 'summary', '--plan-file', planFile], {
    env: { ...env, AIDLC_FAKE_NAT_IPS: '[]' },
  });
  assert.equal(deployed.status, 0, deployed.stderr);
  assert.doesNotMatch(deployed.stdout, /NAT egress/);
});

test('standalone destroy supports custom local environments and backs up state', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aidlc-destroy-'));
  const bin = join(dir, 'bin');
  const config = join(dir, 'config/environments');
  const backups = join(dir, 'backups');
  const terraformLog = join(dir, 'terraform.log');
  mkdirSync(bin, { recursive: true });
  mkdirSync(config, { recursive: true });
  writeFileSync(join(config, 'local-test.tfvars'), 'environment = "local-test"\n');
  writeFileSync(
    join(config, 'local-test.s3.tfbackend'),
    'bucket = "local-test-state"\nkey = "state"\n',
  );
  writeFileSync(
    join(bin, 'terraform'),
    `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$TERRAFORM_LOG"
case "$*" in
  *" console "*) printf 'false\\n' ;;
  *" state pull"*) printf '%s\\n' '{"version":4,"serial":3,"lineage":"test-lineage","resources":[]}' ;;
  *" state list"*)
    printf '%s\\n' \\
      module.neptune.aws_neptune_cluster.main \\
      module.dynamodb.aws_dynamodb_table.yjs_documents \\
      module.agentcore.aws_dynamodb_table.v2_executions
    ;;
  *" plan "*)
    for arg in "$@"; do
      [[ "$arg" == -out=* ]] && : > "\${arg#-out=}"
    done
    ;;
  *" show -json "*) printf '{"resource_changes":[]}\\n' ;;
esac
exit 0
`,
    { mode: 0o755 },
  );
  writeFileSync(
    join(bin, 'npm'),
    `#!/usr/bin/env bash
printf 'npm %s in %s\\n' "$*" "$PWD" >> "$TERRAFORM_LOG"
`,
    { mode: 0o755 },
  );

  const destroyed = run('bash', [destroyTerraform, 'local-test', '--yes'], {
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      AIDLC_CONFIG_DIR: join(dir, 'config'),
      AIDLC_BACKUP_DIR: backups,
      AIDLC_SKIP_NPM_CI: '',
      TERRAFORM_LOG: terraformLog,
    },
  });

  assert.equal(destroyed.status, 0, destroyed.stderr);
  // The destroy plan builds the Lambda packages, which need the root dependencies.
  const installed = readFileSync(terraformLog, 'utf8').indexOf(
    `npm ci --ignore-scripts --no-fund in ${root}\n`,
  );
  assert.notEqual(installed, -1);
  assert.ok(installed < readFileSync(terraformLog, 'utf8').indexOf('plan '));
  assert.match(destroyed.stdout, /Environment destruction complete/);
  assert.match(destroyed.stdout, /State bucket:\s+s3:\/\/local-test-state \(retained\)/);
  assert.equal(readdirSync(backups).length, 1);
  assert.match(readFileSync(join(backups, readdirSync(backups)[0]), 'utf8'), /"version":4/);
  const commands = readFileSync(terraformLog, 'utf8');
  // A standalone destroy in a developer's checkout keeps the test modules.
  // Its output is a pipe here, so Terraform runs without colour.
  assert.match(commands, /init -no-color -reconfigure -backend-config=/);
  assert.match(commands, /apply -no-color -auto-approve /);
  assert.match(commands, /destroy -no-color /);
  assert.match(commands, /state pull/);
  assert.match(
    commands,
    /plan .*local-test\.tfvars -var=deletion_protection=false .*module\.neptune\.aws_neptune_cluster\.main .*module\.dynamodb\.aws_dynamodb_table\.yjs_documents .*module\.agentcore\.aws_dynamodb_table\.v2_executions -out=.*teardown-preparation\.tfplan/,
  );
  assert.match(commands, /show -json .*teardown-preparation\.tfplan/);
  assert.match(commands, /apply .*-auto-approve .*teardown-preparation\.tfplan/);
  assert.match(
    commands,
    /destroy .*local-test\.tfvars -var=deletion_protection=false -auto-approve/,
  );
  // The user pool is not in this state (partial teardown), so it is not targeted.
  assert.doesNotMatch(commands, /aws_cognito_user_pool/);
});

test('standalone destroy disables user pool protection when the pool is in state', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aidlc-destroy-cognito-'));
  const bin = join(dir, 'bin');
  const config = join(dir, 'config/environments');
  const terraformLog = join(dir, 'terraform.log');
  mkdirSync(bin, { recursive: true });
  mkdirSync(config, { recursive: true });
  writeFileSync(join(config, 'local-test.tfvars'), 'environment = "local-test"\n');
  writeFileSync(
    join(config, 'local-test.s3.tfbackend'),
    'bucket = "local-test-state"\nkey = "state"\n',
  );
  writeFileSync(
    join(bin, 'terraform'),
    `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$TERRAFORM_LOG"
case "$*" in
  *" console "*) printf 'false\\n' ;;
  *" state pull"*) printf '%s\\n' '{"version":4,"serial":3,"lineage":"test-lineage","resources":[]}' ;;
  *" state list"*)
    printf '%s\\n' \\
      module.auth.aws_cognito_user_pool.main \\
      module.neptune.aws_neptune_cluster.main
    ;;
  *" plan "*)
    for arg in "$@"; do
      [[ "$arg" == -out=* ]] && : > "\${arg#-out=}"
    done
    ;;
  *" show -json "*) printf '{"resource_changes":[]}\\n' ;;
esac
exit 0
`,
    { mode: 0o755 },
  );

  const destroyed = run('bash', [destroyTerraform, 'local-test', '--yes'], {
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      AIDLC_CONFIG_DIR: join(dir, 'config'),
      AIDLC_BACKUP_DIR: join(dir, 'backups'),
      AIDLC_SKIP_NPM_CI: '1',
      TERRAFORM_LOG: terraformLog,
    },
  });

  assert.equal(destroyed.status, 0, destroyed.stderr);
  const commands = readFileSync(terraformLog, 'utf8');
  assert.match(
    commands,
    /plan .*-var=deletion_protection=false .*module\.auth\.aws_cognito_user_pool\.main .*module\.neptune\.aws_neptune_cluster\.main -out=.*teardown-preparation\.tfplan/,
  );
  // Protection is cleared before the destroy runs.
  assert.ok(
    commands.indexOf('apply -no-color -auto-approve') < commands.indexOf('destroy '),
    commands,
  );
});

test('standalone destroy refuses production even when confirmation is bypassed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aidlc-destroy-prod-'));
  const bin = join(dir, 'bin');
  const config = join(dir, 'config/environments');
  const terraformLog = join(dir, 'terraform.log');
  mkdirSync(bin, { recursive: true });
  mkdirSync(config, { recursive: true });
  writeFileSync(join(config, 'prod.tfvars'), 'environment = "prod"\n');
  writeFileSync(join(config, 'prod.s3.tfbackend'), 'bucket = "prod-state"\n');
  writeFileSync(join(config, 'production-alias.tfvars'), 'environment = "prod"\n');
  writeFileSync(
    join(config, 'production-alias.s3.tfbackend'),
    'bucket = "production-alias-state"\n',
  );
  writeFileSync(join(config, 'slash-comment.tfvars'), 'environment = "prod" // production\n');
  writeFileSync(join(config, 'slash-comment.s3.tfbackend'), 'bucket = "slash-state"\n');
  writeFileSync(
    join(config, 'block-comment.tfvars'),
    '/*\nenvironment = "dev"\n*/\nenvironment = "prod"\n',
  );
  writeFileSync(join(config, 'block-comment.s3.tfbackend'), 'bucket = "block-state"\n');
  writeFileSync(
    join(bin, 'terraform'),
    `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$TERRAFORM_LOG"
if [[ "$*" == *" console "* ]]; then
  cat >/dev/null
  printf 'true\\n'
fi
exit 0
`,
    { mode: 0o755 },
  );

  for (const environment of ['prod', 'production-alias', 'slash-comment', 'block-comment']) {
    const destroyed = run('bash', [destroyTerraform, environment, '--yes'], {
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        AIDLC_CONFIG_DIR: join(dir, 'config'),
        AIDLC_YES: '1',
        TERRAFORM_LOG: terraformLog,
      },
    });
    assert.equal(destroyed.status, 1);
    assert.match(destroyed.stderr, /Refusing automated destruction of a production environment/);
  }
  const commands = readFileSync(terraformLog, 'utf8');
  const commandLines = commands.trim().split('\n');
  assert.equal(commandLines.length, 8);
  for (let index = 0; index < commandLines.length; index += 2) {
    assert.match(commandLines[index], / init -no-color -reconfigure /);
    assert.match(commandLines[index + 1], / console /);
  }
  assert.doesNotMatch(commands, / plan | apply | destroy | state /);
});

test('standalone destroy initializes its backend before loading production from auto tfvars', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aidlc-destroy-auto-tfvars-'));
  const scripts = join(dir, 'scripts');
  const terraformDir = join(dir, 'terraform');
  const environments = join(terraformDir, 'environments');
  const fixtureDestroy = join(scripts, 'destroy.sh');
  mkdirSync(scripts, { recursive: true });
  mkdirSync(environments, { recursive: true });
  cpSync(join(root, destroyTerraform), fixtureDestroy);
  cpSync(scriptsLib, join(scripts, 'lib'), { recursive: true });
  cpSync(join(root, 'terraform/variables.tf'), join(terraformDir, 'variables.tf'));
  writeFileSync(join(terraformDir, 'backend.tf'), 'terraform {\n  backend "local" {}\n}\n');
  writeFileSync(join(terraformDir, 'production.auto.tfvars'), 'environment = "prod"\n');
  writeFileSync(join(environments, 'live.tfvars'), 'aws_region = "us-east-1"\n');
  writeFileSync(
    join(environments, 'live.s3.tfbackend'),
    `path = ${JSON.stringify(join(dir, 'live.tfstate'))}\n`,
  );

  try {
    const destroyed = run('bash', [fixtureDestroy, 'live', '--yes'], {
      env: {
        TF_CLI_ARGS: '',
        TF_CLI_ARGS_console: '',
        TF_CLI_ARGS_plan: '',
        TF_CLI_ARGS_destroy: '',
        TF_DATA_DIR: join(dir, '.terraform-data'),
        TF_IN_AUTOMATION: '1',
      },
    });

    assert.equal(destroyed.status, 1, destroyed.stderr);
    assert.match(destroyed.stderr, /Refusing automated destruction of a production environment/);
    assert.match(destroyed.stdout, /Initializing Terraform for environment: live/);
    assert.doesNotMatch(destroyed.stderr, /Backend initialization required/);
    assert.equal(existsSync(join(dir, '.terraform-data/terraform.tfstate')), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('standalone destroy normalizes command-specific Terraform variable inputs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aidlc-destroy-command-vars-'));
  const scripts = join(dir, 'scripts');
  const terraformDir = join(dir, 'terraform');
  const environments = join(terraformDir, 'environments');
  const fixtureDestroy = join(scripts, 'destroy.sh');
  const backendFile = join(environments, 'live.s3.tfbackend');
  const autoTfvarsFile = join(terraformDir, 'production.auto.tfvars');
  const terraformEnv = {
    ...process.env,
    TF_CLI_ARGS: '',
    TF_CLI_ARGS_console: '',
    TF_CLI_ARGS_plan: '',
    TF_CLI_ARGS_destroy: '',
    TF_DATA_DIR: join(dir, '.terraform-data'),
    TF_IN_AUTOMATION: '1',
    AIDLC_BACKUP_DIR: join(dir, 'backups'),
    AIDLC_SKIP_NPM_CI: '1',
  };
  mkdirSync(scripts, { recursive: true });
  mkdirSync(environments, { recursive: true });
  cpSync(join(root, destroyTerraform), fixtureDestroy);
  cpSync(scriptsLib, join(scripts, 'lib'), { recursive: true });
  cpSync(join(root, inspector), join(scripts, 'inspect-terraform-plan.mjs'));
  writeFileSync(
    fixtureDestroy,
    readFileSync(fixtureDestroy, 'utf8').replace(
      '-target=module.neptune.aws_neptune_cluster.main',
      '-target=terraform_data.marker',
    ),
  );
  writeFileSync(
    join(terraformDir, 'main.tf'),
    [
      'terraform {',
      '  backend "local" {}',
      '}',
      'variable "environment" {',
      '  type    = string',
      '  default = "dev"',
      '}',
      'variable "deletion_protection" {',
      '  type    = bool',
      '  default = true',
      '}',
      'resource "terraform_data" "marker" {',
      '  input = var.environment',
      '  lifecycle {',
      '    precondition {',
      '      condition     = var.environment != "prod"',
      '      error_message = "production input reached destructive command"',
      '    }',
      '  }',
      '}',
      '',
    ].join('\n'),
  );
  writeFileSync(join(environments, 'live.tfvars'), '# environment intentionally omitted\n');
  writeFileSync(backendFile, `path = ${JSON.stringify(join(dir, 'live.tfstate'))}\n`);

  try {
    execFileSync(
      'terraform',
      [`-chdir=${terraformDir}`, 'init', '-reconfigure', `-backend-config=${backendFile}`],
      { env: terraformEnv, stdio: 'pipe' },
    );
    execFileSync(
      'terraform',
      [`-chdir=${terraformDir}`, 'apply', '-auto-approve', '-var=environment=dev'],
      { env: terraformEnv, stdio: 'pipe' },
    );

    writeFileSync(autoTfvarsFile, 'environment = "prod"\n');
    const consoleOverride = run('bash', [fixtureDestroy, 'live', '--yes'], {
      env: { ...terraformEnv, TF_CLI_ARGS_console: '-var=environment=dev' },
    });
    assert.equal(consoleOverride.status, 1, consoleOverride.stderr);
    assert.match(
      consoleOverride.stderr,
      /Refusing automated destruction of a production environment/,
    );
    assert.doesNotMatch(consoleOverride.stderr, /production input reached destructive command/);
    rmSync(autoTfvarsFile);

    const quotedOverrides = run('bash', [fixtureDestroy, 'live', '--yes'], {
      env: {
        ...terraformEnv,
        TF_CLI_ARGS_plan: '-v"ar"=environment=prod',
        TF_CLI_ARGS_destroy: '-v"ar"=environment=prod',
      },
    });
    assert.equal(quotedOverrides.status, 0, quotedOverrides.stderr);
    assert.match(quotedOverrides.stdout, /Environment destruction complete/);
    assert.doesNotMatch(quotedOverrides.stderr, /production input reached destructive command/);

    const state = execFileSync('terraform', [`-chdir=${terraformDir}`, 'state', 'list'], {
      encoding: 'utf8',
      env: terraformEnv,
    });
    assert.equal(state, '');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('standalone destroy skips protection targets already removed from state', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aidlc-destroy-retry-'));
  const bin = join(dir, 'bin');
  const config = join(dir, 'config/environments');
  const terraformLog = join(dir, 'terraform.log');
  mkdirSync(bin, { recursive: true });
  mkdirSync(config, { recursive: true });
  writeFileSync(join(config, 'retry.tfvars'), 'environment = "retry"\n');
  writeFileSync(join(config, 'retry.s3.tfbackend'), 'bucket = "retry-state"\n');
  writeFileSync(
    join(bin, 'terraform'),
    `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$TERRAFORM_LOG"
case "$*" in
  *" console "*) printf 'false\\n' ;;
  *" state pull"*) printf '%s\\n' '{"version":4,"serial":3,"lineage":"test-lineage","resources":[]}' ;;
  *" state list"*) printf 'module.dynamodb.aws_dynamodb_table.notifications\\n' ;;
  *" plan "*)
    for arg in "$@"; do
      [[ "$arg" == -out=* ]] && : > "\${arg#-out=}"
    done
    ;;
  *" show -json "*)
    printf '{"resource_changes":[{"address":"module.dynamodb.aws_dynamodb_table.notifications","type":"aws_dynamodb_table","change":{"actions":["update"],"before":{"deletion_protection_enabled":true},"after":{"deletion_protection_enabled":false}}}]}\\n'
    ;;
esac
exit 0
`,
    { mode: 0o755 },
  );

  writeFileSync(join(bin, 'npm'), '#!/usr/bin/env bash\necho "npm $*" >> "$TERRAFORM_LOG"\n', {
    mode: 0o755,
  });

  const destroyed = run('bash', [destroyTerraform, 'retry', '--yes'], {
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      AIDLC_CONFIG_DIR: join(dir, 'config'),
      AIDLC_BACKUP_DIR: join(dir, 'backups'),
      AIDLC_SKIP_NPM_CI: '1',
      TERRAFORM_LOG: terraformLog,
    },
  });

  assert.equal(destroyed.status, 0, destroyed.stderr);
  assert.match(destroyed.stdout, /Environment destruction complete/);
  const commands = readFileSync(terraformLog, 'utf8');
  // AIDLC_SKIP_NPM_CI=1 keeps the installed dependencies, as in deploy-terraform.sh.
  assert.doesNotMatch(commands, /^npm /m);
  assert.match(commands, / state list/);
  assert.match(commands, /plan .*module\.dynamodb\.aws_dynamodb_table\.notifications/);
  assert.doesNotMatch(commands, /plan .*module\.dynamodb\.aws_dynamodb_table\.sessions/);
  assert.match(commands, / show -json /);
  assert.match(commands, / apply /);
  assert.match(commands, / destroy /);
});

// A standalone destroy of local-test whose fake terraform pulls the state the
// way FAKE_STATE_PULL says. Returns the paths and the env for destroy.sh.
const destroyBackupFixture = (pull) => {
  const dir = mkdtempSync(join(tmpdir(), 'aidlc-destroy-backup-'));
  const bin = join(dir, 'bin');
  const config = join(dir, 'config/environments');
  const backups = join(dir, 'backups');
  const terraformLog = join(dir, 'terraform.log');
  mkdirSync(bin, { recursive: true });
  mkdirSync(config, { recursive: true });
  writeFileSync(join(config, 'local-test.tfvars'), 'environment = "local-test"\n');
  writeFileSync(join(config, 'local-test.s3.tfbackend'), 'bucket = "local-test-state"\n');
  writeFileSync(
    join(bin, 'terraform'),
    `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$TERRAFORM_LOG"
case "$*" in
  *" console "*) printf 'false\\n' ;;
  *" state pull"*)
    case "$FAKE_STATE_PULL" in
      truncated) printf '{"version":4,"partial'; exit 1 ;;
      interrupted) printf '{"version":4,"lineage":"secret-part'; kill -TERM "$PPID"; exit 0 ;;
      *) printf '{}\\n' ;;
    esac
    ;;
esac
exit 0
`,
    { mode: 0o755 },
  );
  const env = {
    PATH: `${bin}:${process.env.PATH}`,
    AIDLC_CONFIG_DIR: join(dir, 'config'),
    AIDLC_BACKUP_DIR: backups,
    TERRAFORM_LOG: terraformLog,
    FAKE_STATE_PULL: pull,
    // destroy.sh runs npm ci in the checkout first; keep the installed dependencies.
    AIDLC_SKIP_NPM_CI: '1',
  };
  return { bin, backups, terraformLog, env };
};

test('standalone destroy changes nothing when the state backup is incomplete', () => {
  for (const [pull, message] of [
    ['truncated', /terraform state pull failed; nothing was destroyed/],
    ['empty-object', /returned an empty or incomplete state; nothing was destroyed/],
  ]) {
    const { backups, terraformLog, env } = destroyBackupFixture(pull);

    const destroyed = run('bash', [destroyTerraform, 'local-test', '--yes'], { env });

    assert.equal(destroyed.status, 1, `${pull}: ${destroyed.stdout}`);
    assert.match(destroyed.stderr, message);
    assert.deepEqual(readdirSync(backups), [], pull);
    const commands = readFileSync(terraformLog, 'utf8');
    assert.doesNotMatch(commands, /(^|\s)(state list|plan|apply|destroy)(\s|$)/m, pull);
  }
});

test('standalone destroy removes the partial state copy when it is interrupted', () => {
  const { backups, terraformLog, env } = destroyBackupFixture('interrupted');

  const destroyed = run('bash', [destroyTerraform, 'local-test', '--yes'], { env });

  assert.equal(destroyed.signal, 'SIGTERM', destroyed.stderr);
  assert.deepEqual(readdirSync(backups), []);
  const commands = readFileSync(terraformLog, 'utf8');
  assert.doesNotMatch(commands, /(^|\s)(state list|plan|apply|destroy)(\s|$)/m);
});

test('standalone destroy needs node before it changes anything', () => {
  const { terraformLog, env } = destroyBackupFixture('complete');
  // Only the fixture's bin with bash and dirname linked in, as the managed
  // destroy tests do: filtering the host PATH would also drop bash where
  // node sits next to it in /usr/bin.
  const path = isolatedInstallerPath(env);
  rmSync(join(path, 'node'));

  const destroyed = run('bash', [destroyTerraform, 'local-test', '--yes'], {
    env: { ...env, PATH: path },
  });

  assert.equal(destroyed.status, 1, destroyed.stdout);
  assert.match(
    destroyed.stderr,
    /node is required to check the state backup; nothing was destroyed/,
  );
  assert.equal(existsSync(terraformLog), false);
});

test('managed destroy refuses production before command or AWS preflight', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aidlc-managed-destroy-prod-'));
  const configRoot = join(dir, 'config/collaborative-ai-dlc');
  mkdirSync(configRoot, { recursive: true });
  writeFileSync(
    join(configRoot, 'install.conf'),
    'AIDLC_ENVIRONMENT=prod\nAIDLC_REGION=us-east-1\n',
  );

  const destroyed = run('bash', [installer, 'destroy', '--yes'], {
    env: {
      PATH: '/usr/bin:/bin',
      XDG_CONFIG_HOME: join(dir, 'config'),
      XDG_DATA_HOME: join(dir, 'data'),
    },
  });
  assert.equal(destroyed.status, 1);
  assert.match(destroyed.stderr, /Refusing automated destruction of a production environment/);
  assert.doesNotMatch(destroyed.stderr, /Missing required command/);
});

test('installer lists prereleases by default in SemVer order', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aidlc-tags-'));
  const tags = join(dir, 'tags');
  writeFileSync(tags, 'v2.0.0-preview1\nv1.1.0\nv2.0.0-preview0\nv2.0.0\ninvalid\n');
  const listed = run('bash', [installer, 'versions'], { env: { AIDLC_TAGS_FILE: tags } });
  assert.equal(listed.status, 0, listed.stderr);
  assert.equal(listed.stdout.trim(), '1.1.0\n2.0.0-preview0\n2.0.0-preview1\n2.0.0');

  const compatibilityFlag = run('bash', [installer, 'versions', '--include-prereleases'], {
    env: { AIDLC_TAGS_FILE: tags },
  });
  assert.equal(compatibilityFlag.status, 0, compatibilityFlag.stderr);
  assert.equal(compatibilityFlag.stdout, listed.stdout);
});

test('installer rejects --no-domain combined with domain configuration flags', () => {
  const certificate = 'arn:aws:acm:us-east-1:111122223333:certificate/abc-123';
  const conflicts = [
    ['--no-domain', '--certificate-arn', certificate],
    ['--domain', 'aidlc.example.com', '--hosted-zone-id', 'Z1', '--no-domain'],
  ];

  for (const args of conflicts) {
    const result = run('bash', [installer, 'install', ...args]);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /--no-domain cannot be combined/);
  }
});

// Fake commands append their environment to AIDLC_CHILD_ENV_LOG when a test
// sets it, to show which child processes inherit a secret.
const recordChildEnv = '[[ -z "${AIDLC_CHILD_ENV_LOG:-}" ]] || env >> "$AIDLC_CHILD_ENV_LOG"';

const createReleaseRepository = () => {
  const repository = mkdtempSync(join(tmpdir(), 'aidlc-releases-'));
  execFileSync('git', ['init', '-q'], { cwd: repository });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repository });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repository });
  // Lightweight fixture tags and commits, whatever the developer's signing setup.
  execFileSync('git', ['config', 'tag.gpgsign', 'false'], { cwd: repository });
  execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: repository });
  mkdirSync(join(repository, 'terraform/environments'), { recursive: true });
  mkdirSync(join(repository, 'scripts'), { recursive: true });
  mkdirSync(join(repository, 'config'), { recursive: true });
  mkdirSync(join(repository, 'frontend'), { recursive: true });
  mkdirSync(join(repository, 'lambda/yjs-server'), { recursive: true });
  cpSync(join(root, 'scripts/sso-config.mjs'), join(repository, 'scripts/sso-config.mjs'));
  cpSync(join(root, 'config/platform-roles.json'), join(repository, 'config/platform-roles.json'));
  mkdirSync(join(repository, 'lambda/shared'), { recursive: true });
  cpSync(
    join(root, 'lambda/shared/business-role-catalog.json'),
    join(repository, 'lambda/shared/business-role-catalog.json'),
  );
  writeJson(join(repository, 'frontend/package.json'), { name: 'frontend', private: true });
  writeFileSync(join(repository, 'lambda/yjs-server/server.js'), 'console.log("ready");\n');
  writeFileSync(
    join(repository, 'terraform/environments/dev.tfvars.example'),
    [
      'environment = "dev"',
      'aws_region = "us-east-1"',
      'app_domain          = ""',
      'app_domain_aliases  = []',
      'acm_certificate_arn = ""',
      'route53_zone_id     = ""',
      '',
    ].join('\n'),
  );
  writeFileSync(join(repository, 'scripts/bootstrap.sh'), '#!/usr/bin/env bash\nexit 99\n', {
    mode: 0o755,
  });
  writeFileSync(
    join(repository, 'scripts/deploy-terraform.sh'),
    `#!/usr/bin/env bash\n${recordChildEnv}\nexit 0\n`,
    { mode: 0o755 },
  );
  writeFileSync(
    join(repository, 'scripts/deploy-frontend.sh'),
    `#!/usr/bin/env bash\n${recordChildEnv}\nexit 0\n`,
    { mode: 0o755 },
  );
  writeFileSync(
    join(repository, 'scripts/destroy.sh'),
    '#!/usr/bin/env bash\nprintf "%s\\n" "$*" >> "$AIDLC_DESTROY_LOG"\nexit "${AIDLC_DESTROY_EXIT:-0}"\n',
    { mode: 0o755 },
  );
  writeJson(join(repository, 'package.json'), { name: 'aidlc', private: true });
  execFileSync('git', ['add', '.'], { cwd: repository });
  execFileSync('git', ['commit', '-qm', 'v1'], { cwd: repository });
  execFileSync('git', ['tag', 'v1.1.0'], { cwd: repository });

  writeJson(join(repository, 'package.json'), { name: 'aidlc', version: '2.0.0', private: true });
  execFileSync('git', ['add', 'package.json'], { cwd: repository });
  execFileSync('git', ['commit', '-qm', 'v2'], { cwd: repository });
  execFileSync('git', ['branch', 'aidlc-v2'], { cwd: repository });
  execFileSync('git', ['tag', 'v2.0.0'], { cwd: repository });
  execFileSync('git', ['tag', 'v2.0.1'], { cwd: repository });
  return repository;
};

const managedEnv = (dir, repository) => {
  const data = join(dir, 'data');
  const config = join(dir, 'config');
  mkdirSync(join(config, 'collaborative-ai-dlc/terraform/environments'), { recursive: true });
  writeFileSync(
    join(config, 'collaborative-ai-dlc/terraform/environments/dev.tfvars'),
    'environment = "dev"\naws_region = "us-east-1"\n',
  );
  writeFileSync(
    join(config, 'collaborative-ai-dlc/terraform/environments/dev.s3.tfbackend'),
    'bucket = "test-state"\nkey    = "terraform.tfstate"\nregion = "eu-central-1"\n',
  );
  return {
    XDG_DATA_HOME: data,
    XDG_CONFIG_HOME: config,
    AIDLC_REPOSITORY_URL: repository,
    AIDLC_TEST_MODE: '1',
    AIDLC_YES: '1',
    AIDLC_ADMIN_USERNAME: 'admin@example.com',
    AIDLC_ADMIN_PASSWORD: 'NotStored123!',
  };
};

const passwordCases = JSON.parse(
  readFileSync(join(root, 'frontend/src/lib/passwordPolicyCases.json'), 'utf8'),
);

test('installer password check matches the UI policy cases in any locale', () => {
  const validator = readFileSync(join(root, installer), 'utf8').match(
    /^validate_password\(\) \([\s\S]*?^\)$/m,
  )?.[0];
  assert.ok(validator, 'validate_password must be a subshell function in install.sh');
  // A missing locale falls back to C silently, which would not test the pin.
  const normalize = (name) => name.toLowerCase().replace(/[-_.]/g, '');
  const available = new Set(
    execFileSync('locale', ['-a'], { encoding: 'utf8' }).split('\n').map(normalize),
  );
  const locales = ['C', 'C.UTF-8', 'en_US.UTF-8'].filter((name) => available.has(normalize(name)));
  assert.ok(
    locales.some((name) => name !== 'C'),
    'a UTF-8 locale is required for this test',
  );
  for (const locale of locales) {
    for (const { password, valid, case: name } of passwordCases) {
      const result = run('bash', ['-c', `${validator}\nvalidate_password "$1"`, 'bash', password], {
        env: { LC_ALL: locale },
      });
      assert.equal(
        result.status === 0,
        valid,
        `${name} (${JSON.stringify(password)}, LC_ALL=${locale})`,
      );
    }
  }
});

test('installer refuses a password the user pool would reject before planning', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aidlc-password-'));
  try {
    const env = {
      ...managedEnv(dir, createReleaseRepository()),
      AIDLC_ADMIN_PASSWORD: 'Password1234€',
    };
    const result = run('bash', [installer, 'install', '--version', '2.0.0'], { env });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /AIDLC_ADMIN_PASSWORD does not meet the Cognito password policy/);
    assert.equal(existsSync(join(env.XDG_DATA_HOME, 'collaborative-ai-dlc/current')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('installer says why it stops when the confirmation is not yes', () => {
  const repository = createReleaseRepository();
  for (const [input, proceeds] of [
    ['yy\n', false],
    ['no\n', false],
    ['\n', false],
    ['', false],
    ['yes\n', true],
    ['Y\n', true],
  ]) {
    const dir = mkdtempSync(join(tmpdir(), 'aidlc-confirm-'));
    try {
      const env = { ...managedEnv(dir, repository), AIDLC_YES: '0' };
      const result = run('bash', [installer, 'install', '--version', '2.0.0'], { env, input });
      const label = JSON.stringify(input);
      assert.equal(result.status, proceeds ? 0 : 1, `${label}: ${result.stderr}`);
      assert.equal(
        /Cancelled \(answer y or yes to continue\)\./.test(result.stderr),
        !proceeds,
        label,
      );
      assert.equal(
        existsSync(join(env.XDG_DATA_HOME, 'collaborative-ai-dlc/current')),
        proceeds,
        label,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('installer selects a newer preview release by default', () => {
  const repository = createReleaseRepository();
  writeJson(join(repository, 'package.json'), {
    name: 'aidlc',
    version: '2.1.0-preview0',
    private: true,
  });
  execFileSync('git', ['add', 'package.json'], { cwd: repository });
  execFileSync('git', ['commit', '-qm', 'v2.1 preview'], { cwd: repository });
  execFileSync('git', ['tag', 'v2.1.0-preview0'], { cwd: repository });

  const dir = mkdtempSync(join(tmpdir(), 'aidlc-preview-'));
  const env = managedEnv(dir, repository);
  const installed = run('bash', [installer, 'install'], { env });
  assert.equal(installed.status, 0, installed.stderr);
  assert.match(
    readlinkSync(join(env.XDG_DATA_HOME, 'collaborative-ai-dlc/current')),
    /releases\/v2\.1\.0-preview0$/,
  );
});

test('installer supports fresh install, v1 adoption, v1-to-v2 update, and recovery', () => {
  const repository = createReleaseRepository();

  const freshDir = mkdtempSync(join(tmpdir(), 'aidlc-fresh-'));
  const freshEnv = managedEnv(freshDir, repository);
  const fresh = run('bash', [installer, 'install', '--version', '2.0.0'], { env: freshEnv });
  assert.equal(fresh.status, 0, fresh.stderr);
  const freshCurrent = readlinkSync(join(freshEnv.XDG_DATA_HOME, 'collaborative-ai-dlc/current'));
  assert.match(freshCurrent, /releases\/v2\.0\.0$/);
  assert.equal(statSync(join(freshCurrent, 'lambda/yjs-server/server.js')).mode & 0o777, 0o644);
  const configText = readFileSync(
    join(freshEnv.XDG_CONFIG_HOME, 'collaborative-ai-dlc/install.conf'),
    'utf8',
  );
  assert.doesNotMatch(configText, /NotStored123/);

  const adoptDir = mkdtempSync(join(tmpdir(), 'aidlc-adopt-'));
  const adoptEnv = managedEnv(adoptDir, repository);
  const source = join(adoptDir, 'source');
  mkdirSync(join(source, 'terraform/environments'), { recursive: true });
  cpSync(
    join(adoptEnv.XDG_CONFIG_HOME, 'collaborative-ai-dlc/terraform/environments/dev.tfvars'),
    join(source, 'terraform/environments/dev.tfvars'),
  );
  cpSync(
    join(adoptEnv.XDG_CONFIG_HOME, 'collaborative-ai-dlc/terraform/environments/dev.s3.tfbackend'),
    join(source, 'terraform/environments/dev.s3.tfbackend'),
  );
  const adopted = run('bash', [installer, 'adopt', '--source', source, '--version', '1.1.0'], {
    env: adoptEnv,
  });
  assert.equal(adopted.status, 0, adopted.stderr);

  const updated = run('bash', [installer, 'update', '--version', '2.0.0'], { env: adoptEnv });
  assert.equal(updated.status, 0, updated.stderr);
  const updatedCurrent = readlinkSync(join(adoptEnv.XDG_DATA_HOME, 'collaborative-ai-dlc/current'));
  assert.match(updatedCurrent, /releases\/v2\.0\.0$/);

  const failed = run('bash', [installer, 'update', '--version', '2.0.1'], { env: adoptEnv });
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /contains package version 2\.0\.0/);
  assert.equal(
    readlinkSync(join(adoptEnv.XDG_DATA_HOME, 'collaborative-ai-dlc/current')),
    updatedCurrent,
  );
});

test('installer refuses downgrades unless explicitly overridden', () => {
  const repository = createReleaseRepository();
  const dir = mkdtempSync(join(tmpdir(), 'aidlc-downgrade-'));
  const env = managedEnv(dir, repository);
  const installed = run('bash', [installer, 'install', '--version', '2.0.0'], { env });
  assert.equal(installed.status, 0, installed.stderr);

  const downgrade = run('bash', [installer, 'update', '--version', '1.1.0'], { env });
  assert.equal(downgrade.status, 1);
  assert.match(downgrade.stderr, /Refusing downgrade/);
});

test('installer tracks an explicitly selected branch by immutable commit', () => {
  const repository = createReleaseRepository();
  const dir = mkdtempSync(join(tmpdir(), 'aidlc-ref-'));
  const env = managedEnv(dir, repository);

  const installed = run('bash', [installer, 'install', '--ref', 'aidlc-v2'], { env });
  assert.equal(installed.status, 0, installed.stderr);
  const currentLink = join(env.XDG_DATA_HOME, 'collaborative-ai-dlc/current');
  const firstCheckout = readlinkSync(currentLink);
  assert.match(firstCheckout, /checkouts\/[0-9a-f]{40}$/);
  assert.equal(statSync(join(firstCheckout, 'lambda/yjs-server/server.js')).mode & 0o777, 0o644);

  writeFileSync(join(repository, 'branch-update.txt'), 'next\n');
  execFileSync('git', ['add', 'branch-update.txt'], { cwd: repository });
  execFileSync('git', ['commit', '-qm', 'branch update'], { cwd: repository });
  execFileSync('git', ['branch', '-f', 'aidlc-v2', 'HEAD'], { cwd: repository });

  const updated = run('bash', [installer, 'update'], { env });
  assert.equal(updated.status, 0, updated.stderr);
  const secondCheckout = readlinkSync(currentLink);
  assert.notEqual(secondCheckout, firstCheckout);
  assert.match(secondCheckout, /checkouts\/[0-9a-f]{40}$/);

  const status = run('bash', [installer, 'status'], { env });
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, /Source:\s+aidlc-v2@[0-9a-f]{12} \(non-release\)/);
});

test('installer keeps Terraform providers in a plugin cache shared by its checkouts', () => {
  const repository = createReleaseRepository();
  const dir = mkdtempSync(join(tmpdir(), 'aidlc-plugin-cache-'));
  // An empty value is unset for the installer, so an exported cache is ignored.
  const env = { ...managedEnv(dir, repository), TF_PLUGIN_CACHE_DIR: '' };
  const installed = run('bash', [installer, 'install', '--ref', 'aidlc-v2'], { env });
  assert.equal(installed.status, 0, installed.stderr);
  assert.ok(
    statSync(join(env.XDG_DATA_HOME, 'collaborative-ai-dlc/terraform-plugin-cache')).isDirectory(),
  );

  // Every command that runs Terraform exports the cache before it starts.
  const source = readFileSync(join(root, installer), 'utf8');
  for (const command of ['install_command', 'adopt_command', 'update_command', 'destroy_command']) {
    const body = source.match(new RegExp(`^${command}\\(\\) \\{[\\s\\S]*?^\\}`, 'm'))?.[0];
    assert.match(body ?? '', /^ {4}aws_environment\n {4}use_terraform_plugin_cache$/m, command);
  }
  const helper = source.match(/^use_terraform_plugin_cache\(\) \{[\s\S]*?^\}$/m)?.[0];
  const exported = (extra) =>
    run(
      'bash',
      ['-c', `${helper}\nuse_terraform_plugin_cache\nprintf '%s' "$TF_PLUGIN_CACHE_DIR"`],
      {
        env: { DATA_ROOT: join(dir, 'root'), TF_PLUGIN_CACHE_DIR: '', ...extra },
      },
    );
  assert.equal(exported({}).stdout, join(dir, 'root/terraform-plugin-cache'));
  // An operator's own cache is kept.
  const own = join(dir, 'own-cache');
  assert.equal(exported({ TF_PLUGIN_CACHE_DIR: own }).stdout, own);
  assert.ok(statSync(own).isDirectory());
});

test('installer applies configuration changes on an unchanged tracked branch', () => {
  const repository = createReleaseRepository();
  const dir = mkdtempSync(join(tmpdir(), 'aidlc-ref-config-'));
  const env = managedEnv(dir, repository);
  const installed = run('bash', [installer, 'install', '--ref', 'aidlc-v2'], { env });
  assert.equal(installed.status, 0, installed.stderr);
  const currentLink = join(env.XDG_DATA_HOME, 'collaborative-ai-dlc/current');
  const checkout = readlinkSync(currentLink);

  // Without changes the update is still a no-op.
  const unchanged = run('bash', [installer, 'update'], { env });
  assert.equal(unchanged.status, 0, unchanged.stderr);
  assert.match(unchanged.stdout, /Already on AI-DLC v[^ ]+ from aidlc-v2@/);

  // Authentication options are applied although the branch did not move.
  const ssoConfig = join(dir, 'sso.json');
  writeJson(ssoConfig, {
    providers: [
      {
        name: 'CorporateOIDC',
        displayName: 'Corporate identity',
        type: 'oidc',
        issuerUrl: 'https://idp.example.com',
        clientId: 'client-id',
        clientSecretArn:
          'arn:aws:secretsmanager:eu-central-1:111122223333:secret:aidlc/oidc-AbCdEf',
        claims: { email: 'email' },
      },
    ],
  });
  const hybrid = run(
    'bash',
    [installer, 'update', '--auth-mode', 'hybrid', '--sso-config', ssoConfig],
    { env },
  );
  assert.equal(hybrid.status, 0, hybrid.stderr);
  assert.doesNotMatch(hybrid.stdout, /Already on/);
  assert.equal(ssoTfvarsOf(env).auth_mode, 'hybrid');
  assert.equal(ssoTfvarsOf(env).sso_providers.CorporateOIDC.display_name, 'Corporate identity');
  assert.match(configOf(env), /AIDLC_AUTH_MODE=hybrid/);
  assert.match(configOf(env), /AIDLC_REF=aidlc-v2/);
  assert.equal(readlinkSync(currentLink), checkout);
});

const mockedCommandEnv = (dir, repository) => {
  const env = managedEnv(dir, repository);
  const bin = join(dir, 'bin');
  const awsLog = join(dir, 'aws.log');
  mkdirSync(bin, { recursive: true });
  writeFileSync(
    join(bin, 'terraform'),
    `#!/usr/bin/env bash
${recordChildEnv}
printf '%s\\n' "$*" >> "\${AIDLC_TERRAFORM_LOG:-/dev/null}"
case "$*" in
  "version -json") printf '{"terraform_version":"%s"}\\n' "\${AIDLC_FAKE_TERRAFORM_VERSION:-1.14.0}" ;;
  *" show -json "*) printf '{"resource_changes":[]}\\n' ;;
  *" state pull"*)
    case "\${AIDLC_FAKE_STATE_PULL:-}" in
      truncated) printf '{"version":4,"partial'; exit 1 ;;
      empty-object) printf '{}\\n' ;;
      *) printf '%s\\n' '{"version":4,"serial":3,"lineage":"test-lineage","resources":[]}' ;;
    esac
    ;;
${fakeTerraformOutputs({
  application_url: 'https://example.invalid',
  user_pool_id: 'eu-central-1_pool-1',
  aws_region: 'eu-central-1',
  cloudfront_domain_name: 'example.invalid',
  dns_target: 'd111111abcdef8.cloudfront.net',
  oidc_idp_callback_url: 'https://broker.example.invalid/oauth2/idpresponse',
  saml_acs_url: 'https://broker.example.invalid/saml2/idpresponse',
  saml_entity_id: 'urn:amazon:cognito:sp:eu-central-1_pool-1',
  user_pool_client_id: 'client-1',
  s3_bucket_name: 'bucket-1',
  cloudfront_distribution_id: 'distribution-1',
  application_domain: 'example.invalid',
  nat_egress_public_ips: {
    env: 'AIDLC_FAKE_NAT_IPS',
    fallback: '["192.0.2.10","192.0.2.11"]',
    json: true,
  },
  os_packages_epoch: { env: 'AIDLC_FAKE_OS_EPOCH', fallback: '' },
})}
esac
`,
    { mode: 0o755 },
  );
  writeFileSync(
    join(bin, 'aws'),
    `#!/usr/bin/env bash
printf 'profile=%s region=%s %s\\n' "\${AWS_PROFILE:-}" "\${AWS_REGION:-}" "$*" >> "$AIDLC_AWS_LOG"
${recordChildEnv}
# Like the AWS CLI, read a parameter given as file:///dev/stdin.
if [[ "$*" == *"file:///dev/stdin"* ]]; then
  { cat; printf '\\n'; } >> "$AIDLC_AWS_STDIN_LOG"
fi
[[ -n "\${AIDLC_FAKE_AWS_FAIL:-}" && "$*" == *"$AIDLC_FAKE_AWS_FAIL"* ]] && exit 1
case "$*" in
  *"acm describe-certificate"*)
    printf '{"Certificate":{"Status":"%s","DomainName":"%s","SubjectAlternativeNames":%s}}\\n' \\
      "\${AIDLC_FAKE_CERT_STATUS:-ISSUED}" \\
      "\${AIDLC_FAKE_CERT_DOMAIN:-aidlc.example.com}" \\
      "\${AIDLC_FAKE_CERT_SANS:-[\\"aidlc.example.com\\"]}"
    exit 0
    ;;
  *"route53 get-hosted-zone"*) printf '%s\\n' "\${AIDLC_FAKE_ZONE_NAME:-example.com.}"; exit 0 ;;
  *"s3api get-bucket-versioning"*)
    [[ -n "\${AIDLC_FAKE_STATE_VERSIONING_DENIED:-}" ]] && { echo 'An error occurred (AccessDenied) when calling the GetBucketVersioning operation: User: test-caller is not authorized to perform: s3:GetBucketVersioning' >&2; exit 254; }
    printf '%s\\n' "\${AIDLC_FAKE_STATE_VERSIONING-Enabled}"
    exit 0
    ;;
  *"s3api head-object"*)
    [[ -n "\${AIDLC_FAKE_HEAD_OBJECT_DENIED:-}" ]] && { echo 'An error occurred (403) when calling the HeadObject operation: Forbidden' >&2; exit 254; }
    [[ -n "\${AIDLC_FAKE_HEAD_OBJECT_NO_VERSION:-}" ]] && { printf '{"ETag":"etag-1"}\\n'; exit 0; }
    printf '{"VersionId":"state-version-1","ETag":"etag-1","ContentLength":123,"LastModified":"2026-12-13T00:00:00+00:00"}\\n'
    exit 0
    ;;
  *"cloudfront list-distributions"*)
    [[ -n "\${AIDLC_FAKE_NO_DISTRIBUTIONS:-}" ]] && exit 0
    printf '{"DistributionList":{"Items":%s}}\\n' "\${AIDLC_FAKE_DISTRIBUTIONS:-[]}"
    exit 0
    ;;
esac
[[ "$*" == *"admin-get-user"* ]] && exit 1
exit 0
`,
    { mode: 0o755 },
  );
  writeFileSync(join(bin, 'npm'), `#!/usr/bin/env bash\n${recordChildEnv}\nexit 0\n`, {
    mode: 0o755,
  });
  return {
    ...env,
    PATH: `${bin}:${process.env.PATH}`,
    AIDLC_AWS_LOG: awsLog,
    AIDLC_AWS_STDIN_LOG: join(dir, 'aws-stdin.log'),
    AIDLC_TERRAFORM_LOG: join(dir, 'terraform.log'),
    AIDLC_TEST_MODE: '',
  };
};

const isolatedInstallerPath = (env) => {
  const bin = env.PATH.split(delimiter)[0];
  const commands = {
    bash: '/bin/bash',
    dirname: '/usr/bin/dirname',
    git: '/usr/bin/git',
    node: process.execPath,
  };
  for (const [command, source] of Object.entries(commands)) {
    const destination = join(bin, command);
    if (existsSync(destination)) continue;
    symlinkSync(source, destination);
  }
  return bin;
};

test('installer accepts a non-default DOCKER_HOST without a container CLI on PATH', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aidlc-container-socket-'));
  const env = mockedCommandEnv(dir, join(dir, 'unused-repository'));
  const path = isolatedInstallerPath(env);
  const runtimeEnv = {
    ...env,
    PATH: path,
    DOCKER_HOST: 'unix:///tmp/podman.sock',
  };
  const dataRoot = join(env.XDG_DATA_HOME, 'collaborative-ai-dlc');
  mkdirSync(dataRoot, { recursive: true });
  symlinkSync(dir, join(dataRoot, 'current'));

  // Keep this fixed shell expression separate from the script/argument helper.
  const dockerLookup = spawnSync('bash', ['-c', 'command -v docker'], {
    env: { ...process.env, ...runtimeEnv },
    encoding: 'utf8',
    shell: false,
  });
  assert.notEqual(dockerLookup.status, 0, 'docker must not be available in the controlled PATH');

  const installed = run('bash', [installer, 'install', '--version', '2.0.0'], {
    env: runtimeEnv,
  });
  assert.equal(installed.status, 1);
  assert.match(installed.stderr, /A managed installation already exists/);
  assert.doesNotMatch(installed.stderr, /Missing required command: docker/);
});

// The destroy plan builds the Lambda packages, so a destroy needs node and npm.
for (const command of ['node', 'npm']) {
  test(`managed destroy requires ${command} before it touches the installation`, () => {
    const dir = mkdtempSync(join(tmpdir(), `aidlc-destroy-needs-${command}-`));
    const env = mockedCommandEnv(dir, join(dir, 'unused-repository'));
    const path = isolatedInstallerPath(env);
    rmSync(join(path, command));

    const destroyed = run('bash', [installer, 'destroy', '--yes'], {
      env: { ...env, PATH: path },
    });
    assert.equal(destroyed.status, 1);
    assert.match(destroyed.stderr, new RegExp(`Missing required command: ${command}\\n`));
    assert.doesNotMatch(destroyed.stderr, /No managed installation/);
  });
}

test('installer rejects Terraform without S3 native locking during preflight', () => {
  const repository = createReleaseRepository();
  const dir = mkdtempSync(join(tmpdir(), 'aidlc-old-terraform-'));
  const env = mockedCommandEnv(dir, repository);
  const installed = run('bash', [installer, 'install', '--version', '2.0.0'], {
    env: { ...env, AIDLC_FAKE_TERRAFORM_VERSION: '1.10.5' },
  });

  assert.equal(installed.status, 1);
  assert.match(
    installed.stderr,
    /Terraform 1\.11 or later is required \(terraform\/tests use override_during, and the S3 state backend uses native locking\); found 1\.10\.5/,
  );
  assert.equal(existsSync(join(env.XDG_DATA_HOME, 'collaborative-ai-dlc/current')), false);
});

test('installer accepts the minimum Terraform version', () => {
  const repository = createReleaseRepository();
  const dir = mkdtempSync(join(tmpdir(), 'aidlc-minimum-terraform-'));
  const env = mockedCommandEnv(dir, repository);
  const installed = run('bash', [installer, 'install', '--version', '2.0.0'], {
    env: { ...env, AIDLC_FAKE_TERRAFORM_VERSION: '1.11.0' },
  });

  assert.equal(installed.status, 0, installed.stderr);
  assert.doesNotMatch(installed.stderr, /or later is required/);
  assert.equal(existsSync(join(env.XDG_DATA_HOME, 'collaborative-ai-dlc/current')), true);
});

test('managed destroy checks the Terraform version before asking for confirmation', () => {
  const repository = createReleaseRepository();
  const dir = mkdtempSync(join(tmpdir(), 'aidlc-destroy-old-terraform-'));
  const env = mockedCommandEnv(dir, repository);
  const installed = run('bash', [installer, 'install', '--version', '2.0.0'], { env });
  assert.equal(installed.status, 0, installed.stderr);

  // No --yes and no terminal: without the version check first, the destroy
  // would stop at the confirmation instead.
  const destroyed = run('bash', [installer, 'destroy'], {
    env: { ...env, AIDLC_FAKE_TERRAFORM_VERSION: '1.10.5' },
  });
  assert.equal(destroyed.status, 1);
  assert.match(destroyed.stderr, /Terraform 1\.11 or later is required .*; found 1\.10\.5/);
  assert.doesNotMatch(destroyed.stderr, /interactive terminal/);
  assert.doesNotMatch(destroyed.stdout, /WARNING: This permanently destroys/);
  assert.equal(existsSync(join(env.XDG_DATA_HOME, 'collaborative-ai-dlc/current')), true);
});

test('the Terraform minimum version matches the configuration, docs and CI pins', () => {
  const declared = /^TERRAFORM_MINIMUM_VERSION="(\d+)\.(\d+)\.0"$/m.exec(
    readFileSync(join(root, installer), 'utf8'),
  );
  assert.ok(declared, 'install.sh must declare TERRAFORM_MINIMUM_VERSION="<major>.<minor>.0"');
  const [, major, minor] = declared;
  const minimum = `${major}.${minor}`;
  // Every tracked Terraform file that declares required_version, so a new
  // module or fixture cannot keep an older minimum.
  const declaring = execFileSync('git', ['ls-files', '-z', '--', '*.tf'], {
    cwd: root,
    encoding: 'utf8',
  })
    .split('\0')
    .filter((file) => file && /required_version/.test(readFileSync(join(root, file), 'utf8')));
  for (const file of [
    'terraform/main.tf',
    'terraform/modules/domain/versions.tf',
    'terraform/modules/security/waf/versions.tf',
  ]) {
    assert.ok(declaring.includes(file), `${file} must declare required_version`);
  }
  for (const file of declaring) {
    const constraints = [
      ...readFileSync(join(root, file), 'utf8').matchAll(/^\s*required_version\s*=\s*(.*)$/gm),
    ].map((match) => match[1].trim());
    assert.deepEqual(
      constraints,
      constraints.map(() => `">= ${minimum}"`),
      file,
    );
  }
  assert.match(
    readFileSync(join(root, 'README.md'), 'utf8'),
    new RegExp(`\\| Terraform \\| ${major}\\.${minor}\\+ `),
  );
  const prerequisites = readFileSync(join(root, 'docs/getting-started/prerequisites.md'), 'utf8');
  assert.match(
    prerequisites,
    new RegExp(`\\| ${major}\\.${minor} or later +\\| Infrastructure provisioning`),
  );
  assert.match(prerequisites, new RegExp(`# Expected output: v${major}\\.${minor} or later`));

  // The reader accepts any YAML quoting and reports a pin it cannot read.
  assert.deepEqual(
    terraformVersionPins(
      [
        'a:',
        "  - with: { terraform_version: '1.15.0' }",
        '  - with: { terraform_version: "1.12.1" }',
        '  - with: { terraform_version: 1.11.0 }',
        '  - with: { terraform_version: ~1.15 }',
      ].join('\n'),
    ),
    [[1, 15], [1, 12], [1, 11], '~1.15'],
  );

  const workflows = join(root, '.github/workflows');
  const pins = readdirSync(workflows)
    .filter((name) => /\.ya?ml$/.test(name))
    .flatMap((name) =>
      terraformVersionPins(readFileSync(join(workflows, name), 'utf8')).map((version) => ({
        name,
        version,
      })),
    );
  assert.ok(pins.length > 0, 'expected CI to pin a Terraform version');
  for (const { name, version } of pins) {
    assert.ok(
      Array.isArray(version),
      `${name} pins Terraform '${version}'; pin an exact <major>.<minor>.<patch> version`,
    );
    assert.ok(
      version[0] > Number(major) || (version[0] === Number(major) && version[1] >= Number(minor)),
      `${name} pins Terraform ${version.join('.')}, below the minimum ${minimum}`,
    );
  }
});

// Every terraform_version value in a workflow file, as [major, minor], or as
// the raw value when it is not an exact <major>.<minor>.<patch> version.
function terraformVersionPins(text) {
  const pins = [];
  const visit = (node) => {
    if (Array.isArray(node)) {
      node.forEach(visit);
    } else if (node && typeof node === 'object') {
      for (const [key, value] of Object.entries(node)) {
        if (key === 'terraform_version') {
          const exact = /^(\d+)\.(\d+)\.\d+$/.exec(String(value));
          pins.push(exact ? [Number(exact[1]), Number(exact[2])] : String(value));
        } else {
          visit(value);
        }
      }
    }
  };
  visit(yaml.load(text));
  return pins;
}
// The summary detail lines that follow its "... complete" header.
const summaryDetails = (stdout, header) => {
  const lines = stdout.split('\n');
  return lines.slice(lines.indexOf(header) + 1);
};

test('installer summary starts with the application URL', () => {
  const env = mockedCommandEnv(
    mkdtempSync(join(tmpdir(), 'aidlc-summary-url-')),
    createReleaseRepository(),
  );
  const installed = run('bash', [installer, 'install', '--version', '2.0.0'], { env });
  assert.equal(installed.status, 0, installed.stderr);
  assert.equal(
    summaryDetails(installed.stdout, 'Installation complete')[0],
    '  Application URL: https://example.invalid',
  );

  const status = run('bash', [installer, 'status'], { env });
  assert.equal(status.status, 0, status.stderr);
  assert.equal(status.stdout.split('\n')[0], 'URL:         https://example.invalid');
});

test('an update says what it fetches before the checkout, and a failed clone shows under that line', () => {
  // The clone is quiet and the phase list only follows it.
  const env = mockedCommandEnv(
    mkdtempSync(join(tmpdir(), 'aidlc-update-fetch-')),
    createReleaseRepository(),
  );
  const installed = run('bash', [installer, 'install', '--version', '2.0.0'], { env });
  assert.equal(installed.status, 0, installed.stderr);
  assert.match(installed.stdout, /^Fetching AI-DLC v2\.0\.0\.\.\.$/m);

  const updated = run('bash', [installer, 'update', '--version', '2.0.0', '--reapply'], { env });
  assert.equal(updated.status, 0, updated.stderr);
  const lines = updated.stdout.split('\n');
  assert.ok(lines.indexOf('Fetching AI-DLC v2.0.0...') >= 0, updated.stdout);
  assert.ok(
    lines.indexOf('Fetching AI-DLC v2.0.0...') <
      lines.findIndex((line) => line.startsWith('Steps: ')),
    updated.stdout,
  );

  const missing = run('bash', [installer, 'update', '--version', '9.9.9'], { env });
  assert.notEqual(missing.status, 0);
  assert.match(missing.stdout, /^Fetching AI-DLC v9\.9\.9\.\.\.$/m);
  assert.doesNotMatch(missing.stdout, /^Steps: /m);
  assert.notEqual(missing.stderr, '');
});

test('installer summary repeats the deployed OS package epoch, with the refresh command when it is old', () => {
  // deploy-terraform.sh notes an old epoch before the plan, where it scrolls away.
  const env = mockedCommandEnv(
    mkdtempSync(join(tmpdir(), 'aidlc-summary-os-')),
    createReleaseRepository(),
  );
  const old = run('bash', [installer, 'install', '--version', '2.0.0'], {
    env: { ...env, AIDLC_FAKE_OS_EPOCH: '2026-W01' },
  });
  assert.equal(old.status, 0, old.stderr);
  assert.match(
    old.stdout,
    /^  OS packages: +last refreshed 2026-W01; refresh with: XDG_CONFIG_HOME=\S+ XDG_DATA_HOME=\S+ bash \S+\/scripts\/install\.sh update --refresh-os-packages --version 2\.0\.0( --profile \S+)?$/m,
  );

  const current = run('bash', [installer, 'update', '--version', '2.0.0', '--reapply'], {
    env: { ...env, AIDLC_FAKE_OS_EPOCH: '2999-W01' },
  });
  assert.equal(current.status, 0, current.stderr);
  assert.match(current.stdout, /^  OS packages: +last refreshed 2999-W01$/m);
});

test('installer summary and status list the NAT egress addresses for the default VPC scope', () => {
  // With lambda_vpc_scope "required", source-control, trackers and the
  // AgentCore runtime still go out through the NAT gateways.
  const env = mockedCommandEnv(
    mkdtempSync(join(tmpdir(), 'aidlc-summary-nat-')),
    createReleaseRepository(),
  );
  const installed = run('bash', [installer, 'install', '--version', '2.0.0'], { env });
  assert.equal(installed.status, 0, installed.stderr);
  assert.match(installed.stdout, /^ {2}NAT egress IPs: {2}192\.0\.2\.10, 192\.0\.2\.11$/m);
  assert.doesNotMatch(installed.stdout, /::add-mask::/);

  const status = run('bash', [installer, 'status'], { env });
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, /^NAT egress IPs: 192\.0\.2\.10, 192\.0\.2\.11$/m);
});

test('installer summary and status in GitHub Actions mask the values before they print them', () => {
  const env = {
    ...mockedCommandEnv(
      mkdtempSync(join(tmpdir(), 'aidlc-summary-masks-')),
      createReleaseRepository(),
    ),
    GITHUB_ACTIONS: 'true',
  };
  const values = [
    'https://broker.example.invalid/oauth2/idpresponse',
    'https://broker.example.invalid/saml2/idpresponse',
    'urn:amazon:cognito:sp:eu-central-1_pool-1',
    '192.0.2.10',
    '192.0.2.11',
  ];
  const installed = run('bash', [installer, 'install', '--version', '2.0.0'], { env });
  assert.equal(installed.status, 0, installed.stderr);
  assertMaskedBeforeShown(installed.stdout, values);

  const status = run('bash', [installer, 'status'], { env });
  assert.equal(status.status, 0, status.stderr);
  assertMaskedBeforeShown(status.stdout, values);
});

test('installer summary and status leave out NAT addresses when the deployment has none', () => {
  const env = {
    ...mockedCommandEnv(
      mkdtempSync(join(tmpdir(), 'aidlc-summary-no-nat-')),
      createReleaseRepository(),
    ),
    AIDLC_FAKE_NAT_IPS: '[]',
  };
  const installed = run('bash', [installer, 'install', '--version', '2.0.0'], { env });
  assert.equal(installed.status, 0, installed.stderr);
  assert.doesNotMatch(installed.stdout, /NAT egress|192\.0\.2\./);

  const status = run('bash', [installer, 'status'], { env });
  assert.equal(status.status, 0, status.stderr);
  assert.doesNotMatch(status.stdout, /NAT egress|192\.0\.2\./);
});

test('installer update reads the Terraform outputs with one call after the deployment', () => {
  const repository = createReleaseRepository();
  const env = mockedCommandEnv(mkdtempSync(join(tmpdir(), 'aidlc-update-outputs-')), repository);
  const installed = run('bash', [installer, 'install', '--version', '2.0.0'], { env });
  assert.equal(installed.status, 0, installed.stderr);
  writeFileSync(env.AIDLC_TERRAFORM_LOG, '');

  const update = run('bash', [installer, 'update', '--version', '2.0.0', '--reapply'], { env });
  assert.equal(update.status, 0, update.stderr);
  // The administrator setup and the summary share the call.
  assert.deepEqual(outputCalls(env.AIDLC_TERRAFORM_LOG), ['output -json']);
  assert.match(
    readFileSync(env.AIDLC_AWS_LOG, 'utf8'),
    /describe-user-pool --user-pool-id eu-central-1_pool-1 --region eu-central-1/,
  );
  assert.match(update.stdout, /Application URL:\s+https:\/\/example\.invalid/);
  assert.match(update.stdout, /SAML entity ID:\s+urn:amazon:cognito:sp:eu-central-1_pool-1/);
});

test('installer administrator setup stops with Terraform error when the outputs cannot be read', () => {
  const repository = createReleaseRepository();
  const dir = mkdtempSync(join(tmpdir(), 'aidlc-admin-outputs-error-'));
  const env = mockedCommandEnv(dir, repository);
  withOutputsAnswer(join(dir, 'bin/terraform'), stateLockAnswer);

  const installed = run('bash', [installer, 'install', '--version', '2.0.0'], { env });
  assert.equal(installed.status, 1);
  assert.match(installed.stderr, /^Error: Error acquiring the state lock$/m);
  // No Cognito call with an empty user pool.
  assert.equal(existsSync(env.AIDLC_AWS_LOG), false);
});

test('installer creates permanent administrators with v1 and v2 roles', () => {
  const repository = createReleaseRepository();

  const v2Dir = mkdtempSync(join(tmpdir(), 'aidlc-v2-admin-'));
  const v2Env = mockedCommandEnv(v2Dir, repository);
  const v2 = run('bash', [installer, 'install', '--version', '2.0.0'], { env: v2Env });
  assert.equal(v2.status, 0, v2.stderr);
  assert.match(v2.stdout, /Application URL:\s+https:\/\/example\.invalid/);
  const v2Aws = readFileSync(v2Env.AIDLC_AWS_LOG, 'utf8');
  assert.match(v2Aws, /admin-create-user/);
  assert.match(v2Aws, /admin-set-user-password.*--permanent/);
  assert.match(
    v2Aws,
    /admin-add-user-to-group.*--group-name platform-admin.*--region eu-central-1/,
  );

  const currentLink = join(v2Env.XDG_DATA_HOME, 'collaborative-ai-dlc/current');
  const destroyLog = join(v2Dir, 'destroy.log');
  const failedDestroy = run('bash', [installer, 'destroy', '--yes'], {
    env: { ...v2Env, AIDLC_DESTROY_LOG: destroyLog, AIDLC_DESTROY_EXIT: '1' },
  });
  assert.equal(failedDestroy.status, 1);
  assert.equal(existsSync(currentLink), true);

  const destroyed = run('bash', [installer, 'destroy', '--yes'], {
    env: { ...v2Env, AIDLC_DESTROY_LOG: destroyLog },
  });
  assert.equal(destroyed.status, 0, destroyed.stderr);
  assert.match(destroyed.stdout, /Managed environment destroyed/);
  assert.equal(existsSync(currentLink), false);
  assert.match(readFileSync(destroyLog, 'utf8'), /dev --yes/);

  const upgradeDir = mkdtempSync(join(tmpdir(), 'aidlc-v1-admin-'));
  const upgradeEnv = mockedCommandEnv(upgradeDir, repository);
  upgradeEnv.AIDLC_AWS_PROFILE = 'saved-profile';
  upgradeEnv.AIDLC_REGION = 'eu-central-1';
  const v1 = run('bash', [installer, 'install', '--version', '1.1.0'], { env: upgradeEnv });
  assert.equal(v1.status, 0, v1.stderr);
  let upgradeAws = readFileSync(upgradeEnv.AIDLC_AWS_LOG, 'utf8');

  writeFileSync(upgradeEnv.AIDLC_AWS_LOG, '');
  const update = run('bash', [installer, 'update', '--version', '2.0.0'], { env: upgradeEnv });
  assert.equal(update.status, 0, update.stderr);
  assert.match(update.stdout, /Application URL:\s+https:\/\/example\.invalid/);
  assert.deepEqual(
    update.stdout.match(/^Phase .+ took \d+m\d{2}s\.$/gm)?.map((line) => line.split(' took')[0]),
    [
      'Phase checkout',
      'Phase state backup',
      'Phase plan',
      'Phase apply',
      'Phase administrator',
      'Phase frontend',
    ],
  );
  upgradeAws = readFileSync(upgradeEnv.AIDLC_AWS_LOG, 'utf8');
  assert.match(
    upgradeAws,
    /admin-add-user-to-group.*--group-name platform-admin.*--region eu-central-1/,
  );
  assert.doesNotMatch(upgradeAws, /admin-set-user-password/);

  execFileSync('git', ['checkout', '-q', 'aidlc-v2'], { cwd: repository });
  writeFileSync(join(repository, 'branch-update'), 'next\n');
  execFileSync('git', ['add', 'branch-update'], { cwd: repository });
  execFileSync('git', ['commit', '-qm', 'advance branch'], { cwd: repository });

  writeFileSync(upgradeEnv.AIDLC_AWS_LOG, '');
  const ambientEnv = { ...upgradeEnv };
  delete ambientEnv.AIDLC_AWS_PROFILE;
  delete ambientEnv.AIDLC_REGION;
  const ambientOverride = run('bash', [installer, 'update', '--ref', 'aidlc-v2'], {
    env: {
      ...ambientEnv,
      AWS_PROFILE: 'wrong-ambient-profile',
      AWS_REGION: 'us-west-2',
    },
  });
  assert.equal(ambientOverride.status, 0, ambientOverride.stderr);
  upgradeAws = readFileSync(upgradeEnv.AIDLC_AWS_LOG, 'utf8');
  assert.match(upgradeAws, /--region eu-central-1/);
});

const filesContaining = (dir, text) =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((path) => readFileSync(path).includes(text));

// Quotes, a backslash and a dollar sign check that the value reaches the
// AWS CLI unchanged.
const adminPassword = 'Pw-1 "quoted" \\back$HOME';

const adminSecretEnv = (dir) => ({
  ...mockedCommandEnv(dir, createReleaseRepository()),
  AIDLC_ADMIN_PASSWORD: adminPassword,
  // A caller that exported a variable with the installer's internal name
  // must not make the installer export the real password to its children.
  ADMIN_PASSWORD: 'exported-by-caller',
  AIDLC_CHILD_ENV_LOG: join(dir, 'child-env.log'),
  TMPDIR: dir,
});

test('installer keeps the administrator password out of argv, child environments and files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aidlc-admin-secret-'));
  const env = adminSecretEnv(dir);

  const installed = run('bash', [installer, 'install', '--version', '2.0.0'], { env });

  assert.equal(installed.status, 0, installed.stderr);
  assert.equal(`${installed.stdout}${installed.stderr}`.includes(adminPassword), false);
  // aws.log holds every AWS CLI argv and child-env.log every child environment.
  assert.deepEqual(filesContaining(dir, adminPassword), [env.AIDLC_AWS_STDIN_LOG]);
  assert.match(readFileSync(env.AIDLC_CHILD_ENV_LOG, 'utf8'), /^AIDLC_CHILD_ENV_LOG=/m);
  const awsLog = readFileSync(env.AIDLC_AWS_LOG, 'utf8');
  assert.match(awsLog, /admin-create-user .*--temporary-password file:\/\/\/dev\/stdin/);
  assert.match(awsLog, /admin-set-user-password .*--password file:\/\/\/dev\/stdin/);
  assert.equal(
    readFileSync(env.AIDLC_AWS_STDIN_LOG, 'utf8'),
    `${adminPassword}\n${adminPassword}\n`,
  );
  rmSync(dir, { recursive: true, force: true });
});

test('installer leaves no copy of the administrator password when Cognito rejects it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aidlc-admin-secret-failure-'));
  const env = { ...adminSecretEnv(dir), AIDLC_FAKE_AWS_FAIL: 'admin-set-user-password' };

  const installed = run('bash', [installer, 'install', '--version', '2.0.0'], { env });

  assert.equal(installed.status, 1);
  assert.equal(`${installed.stdout}${installed.stderr}`.includes(adminPassword), false);
  assert.deepEqual(filesContaining(dir, adminPassword), [env.AIDLC_AWS_STDIN_LOG]);
  assert.equal(existsSync(join(env.XDG_DATA_HOME, 'collaborative-ai-dlc/current')), false);
  rmSync(dir, { recursive: true, force: true });
});

const STATE_BACKUP_NAME = /^terraform-\d{8}T\d{6}Z\.(json|tfstate)$/;

// An installed v1.1.0 with empty command logs, ready for an update to v2.0.0.
const installedForStateBackup = () => {
  const repository = createReleaseRepository();
  const dir = mkdtempSync(join(tmpdir(), 'aidlc-state-backup-'));
  const env = {
    ...mockedCommandEnv(dir, repository),
    AIDLC_TERRAFORM_LOG: join(dir, 'terraform.log'),
  };
  const installed = run('bash', [installer, 'install', '--version', '1.1.0'], { env });
  assert.equal(installed.status, 0, installed.stderr);
  writeFileSync(env.AIDLC_AWS_LOG, '');
  writeFileSync(env.AIDLC_TERRAFORM_LOG, '');
  return { env, backups: join(env.XDG_DATA_HOME, 'collaborative-ai-dlc/backups') };
};

const stateUpdate = (env, extra = {}, args = ['--version', '2.0.0']) =>
  run('bash', [installer, 'update', ...args], { env: { ...env, ...extra } });

test('managed update records the state object version without a second terraform init', () => {
  const { env, backups } = installedForStateBackup();
  const updated = stateUpdate(env);

  assert.equal(updated.status, 0, updated.stderr);
  const terraform = readFileSync(env.AIDLC_TERRAFORM_LOG, 'utf8');
  assert.doesNotMatch(terraform, /(^|\s)init(\s|$)/m);
  assert.doesNotMatch(terraform, /state pull/);
  const aws = readFileSync(env.AIDLC_AWS_LOG, 'utf8');
  assert.match(aws, /s3api get-bucket-versioning --bucket test-state --region eu-central-1/);
  assert.match(
    aws,
    /s3api head-object --bucket test-state --key terraform\.tfstate --region eu-central-1/,
  );

  const files = readdirSync(backups);
  assert.equal(files.length, 1, files.join(', '));
  assert.match(files[0], /^terraform-\d{8}T\d{6}Z\.json$/);
  const record = join(backups, files[0]);
  assert.equal(statSync(record).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(readFileSync(record, 'utf8')), {
    bucket: 'test-state',
    key: 'terraform.tfstate',
    region: 'eu-central-1',
    versionId: 'state-version-1',
    eTag: 'etag-1',
    contentLength: 123,
    lastModified: '2026-12-13T00:00:00+00:00',
  });
  assert.match(
    updated.stdout,
    /aws s3api get-object --bucket test-state --key terraform\.tfstate --region eu-central-1 --version-id state-version-1/,
  );
  assert.match(updated.stdout, /^Phase state backup took/m);
});

test('managed update keeps a validated local state copy when no state version can be recorded', () => {
  for (const [versioning, extra] of [
    ['Suspended', {}],
    ['None', {}],
    ['Enabled', { AIDLC_FAKE_HEAD_OBJECT_DENIED: '1' }],
    ['Enabled', { AIDLC_FAKE_HEAD_OBJECT_NO_VERSION: '1' }],
  ]) {
    const { env, backups } = installedForStateBackup();
    const updated = stateUpdate(env, { AIDLC_FAKE_STATE_VERSIONING: versioning, ...extra });

    assert.equal(updated.status, 0, updated.stderr);
    assert.match(
      updated.stderr,
      new RegExp(`bucket versioning: ${versioning}\\); saving a local copy instead`),
    );
    const terraform = readFileSync(env.AIDLC_TERRAFORM_LOG, 'utf8');
    assert.match(terraform, /init -reconfigure/);
    assert.match(terraform, /state pull/);
    assert.equal(
      /head-object/.test(readFileSync(env.AIDLC_AWS_LOG, 'utf8')),
      versioning === 'Enabled',
    );
    const files = readdirSync(backups);
    assert.equal(files.length, 1, files.join(', '));
    assert.match(files[0], /^terraform-\d{8}T\d{6}Z\.tfstate$/);
    const copy = join(backups, files[0]);
    assert.equal(statSync(copy).mode & 0o777, 0o600);
    assert.equal(JSON.parse(readFileSync(copy, 'utf8')).lineage, 'test-lineage');
    assert.match(updated.stdout, new RegExp(`Terraform state backup: .*${files[0]}`));
  }
});

const stateBackendFile = (env) =>
  join(env.XDG_CONFIG_HOME, 'collaborative-ai-dlc/terraform/environments/dev.s3.tfbackend');

test('managed update keeps a local state copy without calling AWS when the backend has no key', () => {
  const { env, backups } = installedForStateBackup();
  writeFileSync(stateBackendFile(env), 'bucket = "test-state"\n');

  const updated = stateUpdate(env);

  assert.equal(updated.status, 0, updated.stderr);
  assert.match(
    updated.stderr,
    /s3:\/\/test-state\/\? \(bucket versioning: unknown\); saving a local copy instead/,
  );
  assert.doesNotMatch(readFileSync(env.AIDLC_AWS_LOG, 'utf8'), /s3api/);
  assert.match(readdirSync(backups).join(','), /^terraform-\d{8}T\d{6}Z\.tfstate$/);
});

test('managed update says why the bucket versioning could not be read, without the caller', () => {
  const { env, backups } = installedForStateBackup();

  const updated = stateUpdate(env, { AIDLC_FAKE_STATE_VERSIONING_DENIED: '1' });

  assert.equal(updated.status, 0, updated.stderr);
  assert.match(
    updated.stderr,
    /bucket versioning: unknown: An error occurred \(AccessDenied\) when calling the GetBucketVersioning operation\); saving a local copy instead/,
  );
  assert.doesNotMatch(updated.stderr, /test-caller/);
  assert.match(readdirSync(backups).join(','), /^terraform-\d{8}T\d{6}Z\.tfstate$/);
});

test('managed update prints a restore command that pastes safely', () => {
  const { env } = installedForStateBackup();
  writeFileSync(
    stateBackendFile(env),
    'bucket = "test-state"\nkey    = "dev/my state.tfstate"\nregion = "eu-central-1"\n',
  );

  const updated = stateUpdate(env);

  assert.equal(updated.status, 0, updated.stderr);
  assert.ok(
    updated.stdout.includes(
      'aws s3api get-object --bucket test-state --key dev/my\\ state.tfstate --region eu-central-1 --version-id state-version-1 <file>',
    ),
    updated.stdout,
  );
});

test('managed update stops before the plan when the local state copy is incomplete', () => {
  for (const [pull, message] of [
    ['truncated', /terraform state pull failed; no state backup was written/],
    ['empty-object', /returned an empty or incomplete state; no state backup was written/],
  ]) {
    const { env, backups } = installedForStateBackup();
    const current = join(env.XDG_DATA_HOME, 'collaborative-ai-dlc/current');
    const before = readlinkSync(current);
    const updated = stateUpdate(env, {
      AIDLC_FAKE_STATE_VERSIONING: 'Suspended',
      AIDLC_FAKE_STATE_PULL: pull,
    });

    assert.notEqual(updated.status, 0, `${pull}: ${updated.stdout}`);
    assert.match(updated.stderr, message);
    assert.deepEqual(readdirSync(backups), [], pull);
    assert.doesNotMatch(updated.stdout, /^Phase plan/m);
    assert.equal(readlinkSync(current), before);
  }
});

test('managed update keeps the newest backups of each kind and every pre-destroy copy', () => {
  const { env, backups } = installedForStateBackup();
  const day = (n) => `202001${String(n).padStart(2, '0')}T000000Z`;
  for (let n = 1; n <= 12; n += 1) {
    writeFileSync(join(backups, `terraform-${day(n)}.json`), '{}\n');
    writeFileSync(join(backups, `terraform-${day(n)}.tfstate`), '{}\n');
  }
  writeFileSync(join(backups, 'terraform-dev-pre-destroy-20190101T000000Z.tfstate'), '{}\n');
  writeFileSync(join(backups, 'notes.txt'), 'kept\n');

  const updated = stateUpdate(env);
  assert.equal(updated.status, 0, updated.stderr);
  const kind = (suffix) =>
    readdirSync(backups)
      .filter((name) => STATE_BACKUP_NAME.test(name) && name.endsWith(suffix))
      .toSorted();
  // Ten kept per kind: the new version record plus the nine newest records,
  // and the ten newest local copies.
  assert.equal(kind('.json').length, 10);
  assert.equal(kind('.json')[0], `terraform-${day(4)}.json`);
  assert.equal(kind('.json').filter((name) => !name.startsWith('terraform-2020')).length, 1);
  assert.deepEqual(
    kind('.tfstate'),
    Array.from({ length: 10 }, (_, i) => `terraform-${day(i + 3)}.tfstate`),
  );
  assert.ok(existsSync(join(backups, 'terraform-dev-pre-destroy-20190101T000000Z.tfstate')));
  assert.ok(existsSync(join(backups, 'notes.txt')));

  const fewer = stateUpdate(env, { AIDLC_BACKUP_KEEP: '3' }, ['--version', '2.0.0', '--reapply']);
  assert.equal(fewer.status, 0, fewer.stderr);
  assert.equal(kind('.json').length, 3);
  assert.deepEqual(
    kind('.tfstate'),
    [10, 11, 12].map((n) => `terraform-${day(n)}.tfstate`),
  );
  assert.ok(existsSync(join(backups, 'terraform-dev-pre-destroy-20190101T000000Z.tfstate')));

  const entries = readdirSync(backups).toSorted();
  // A number too large for shell arithmetic would overflow in the pruning loop.
  for (const keep of ['0', 'ten', '99999999999999999999']) {
    const invalid = stateUpdate(env, { AIDLC_BACKUP_KEEP: keep }, [
      '--version',
      '2.0.0',
      '--reapply',
    ]);
    assert.notEqual(invalid.status, 0, keep);
    assert.ok(
      invalid.stderr.includes(
        `AIDLC_BACKUP_KEEP must be a whole number from 1 to 9999; found '${keep}'`,
      ),
      invalid.stderr,
    );
    assert.deepEqual(readdirSync(backups).toSorted(), entries, keep);
    assert.doesNotMatch(invalid.stdout, /^Phase plan/m, keep);
  }
});

test('managed update refuses an invalid AIDLC_BACKUP_KEEP before it changes anything', () => {
  const { env } = installedForStateBackup();
  const ssoTfvars = join(
    env.XDG_CONFIG_HOME,
    'collaborative-ai-dlc/terraform/environments/dev.sso.tfvars.json',
  );
  rmSync(ssoTfvars, { force: true });

  const updated = stateUpdate(env, { AIDLC_BACKUP_KEEP: 'ten' });

  assert.equal(updated.status, 1, updated.stdout);
  assert.match(
    updated.stderr,
    /AIDLC_BACKUP_KEEP must be a whole number from 1 to 9999; found 'ten'/,
  );
  assert.equal(existsSync(ssoTfvars), false);
  assert.equal(readFileSync(env.AIDLC_AWS_LOG, 'utf8'), '');
});

test('managed update removes partial state copies left by an interrupted run', () => {
  const { env, backups } = installedForStateBackup();
  writeFileSync(join(backups, 'terraform-20200101T000000Z.tfstate.partial'), '{"version":4');
  writeFileSync(
    join(backups, 'terraform-dev-pre-destroy-20200101T000000Z.tfstate.partial'),
    '{"version":4',
  );

  const updated = stateUpdate(env);

  assert.equal(updated.status, 0, updated.stderr);
  assert.deepEqual(
    readdirSync(backups).filter((name) => name.endsWith('.partial')),
    [],
  );
});

const tfvarsOf = (env, environment = 'dev') =>
  readFileSync(
    join(env.XDG_CONFIG_HOME, `collaborative-ai-dlc/terraform/environments/${environment}.tfvars`),
    'utf8',
  );

const configOf = (env) =>
  readFileSync(join(env.XDG_CONFIG_HOME, 'collaborative-ai-dlc/install.conf'), 'utf8');

const ssoTfvarsOf = (env, environment = 'dev') =>
  JSON.parse(
    readFileSync(
      join(
        env.XDG_CONFIG_HOME,
        `collaborative-ai-dlc/terraform/environments/${environment}.sso.tfvars.json`,
      ),
      'utf8',
    ),
  );

test('installer supports SSO-only and can create a local admin when reconfigured', () => {
  const repository = createReleaseRepository();
  const dir = mkdtempSync(join(tmpdir(), 'aidlc-installer-sso-'));
  const env = mockedCommandEnv(dir, repository);
  const ssoConfig = join(dir, 'sso.json');
  writeJson(ssoConfig, {
    providers: [
      {
        name: 'CorporateOIDC',
        displayName: 'Corporate identity',
        type: 'oidc',
        issuerUrl: 'https://idp.example.com',
        clientId: 'client-id',
        clientSecretArn:
          'arn:aws:secretsmanager:eu-central-1:111122223333:secret:aidlc/oidc-AbCdEf',
        claims: { email: 'email', name: 'name', roles: 'groups' },
        roleMappings: { 'platform-admin': ['aidlc-admin'] },
        requiredClaimValues: ['aidlc-user'],
      },
    ],
  });

  const installed = run(
    'bash',
    [
      installer,
      'install',
      '--version',
      '2.0.0',
      '--auth-mode',
      'sso-only',
      '--sso-config',
      ssoConfig,
    ],
    { env },
  );
  assert.equal(installed.status, 0, installed.stderr);
  assert.match(installed.stdout, /Authentication:\s+sso-only/);
  assert.match(installed.stdout, /SSO providers:\s+Corporate identity/);
  assert.match(installed.stdout, /OIDC callback:\s+https:\/\/broker\.example\.invalid/);
  assert.match(installed.stdout, /SAML entity ID:\s+urn:amazon:cognito:sp:eu-central-1_pool-1/);

  const authVars = ssoTfvarsOf(env);
  assert.equal(authVars.auth_mode, 'sso-only');
  assert.equal(authVars.sso_providers.CorporateOIDC.display_name, 'Corporate identity');
  assert.match(authVars.sso_providers.CorporateOIDC.client_secret_arn, /:secretsmanager:/);
  const initialAws = existsSync(env.AIDLC_AWS_LOG) ? readFileSync(env.AIDLC_AWS_LOG, 'utf8') : '';
  assert.doesNotMatch(initialAws, /admin-create-user|admin-add-user-to-group/);
  assert.doesNotMatch(configOf(env), /NotStored123/);

  const status = run('bash', [installer, 'status'], { env });
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, /Auth:\s+sso-only/);
  assert.match(status.stdout, /SSO:\s+Corporate identity/);
  assert.match(status.stdout, /OIDC callback:\s+https:\/\/broker\.example\.invalid/);

  // Without local users the update has no administrator phase.
  const reapplied = run('bash', [installer, 'update', '--version', '2.0.0', '--reapply'], {
    env,
  });
  assert.equal(reapplied.status, 0, reapplied.stderr);
  assert.match(
    reapplied.stdout,
    /^Steps: checkout, state backup, plan, apply, frontend\n\[1\/5\] Checkout$/m,
  );
  assert.match(reapplied.stdout, /^\[5\/5\] Frontend$/m);

  if (existsSync(env.AIDLC_AWS_LOG)) writeFileSync(env.AIDLC_AWS_LOG, '');
  const childEnvLog = join(dir, 'child-env.log');
  const local = run('bash', [installer, 'update', '--version', '2.0.0', '--no-sso'], {
    env: { ...env, AIDLC_CHILD_ENV_LOG: childEnvLog },
  });
  assert.equal(local.status, 0, local.stderr);
  assert.match(readFileSync(childEnvLog, 'utf8'), /^AIDLC_CHILD_ENV_LOG=/m);
  assert.deepEqual(filesContaining(dir, 'NotStored123!'), [env.AIDLC_AWS_STDIN_LOG]);
  assert.equal(ssoTfvarsOf(env).auth_mode, 'local');
  assert.deepEqual(ssoTfvarsOf(env).sso_providers, {});
  const updateAws = readFileSync(env.AIDLC_AWS_LOG, 'utf8');
  assert.match(updateAws, /admin-create-user/);
  assert.match(updateAws, /admin-set-user-password.*--permanent/);
  assert.match(updateAws, /admin-add-user-to-group.*--group-name platform-admin/);
});

test('installer leaves the custom domain unset by default', () => {
  const repository = createReleaseRepository();
  const dir = mkdtempSync(join(tmpdir(), 'aidlc-nodomain-'));
  const env = managedEnv(dir, repository);
  const tfvarsPath = join(
    env.XDG_CONFIG_HOME,
    'collaborative-ai-dlc/terraform/environments/dev.tfvars',
  );
  // Fresh install: the tfvars is templated from dev.tfvars.example.
  rmSync(tfvarsPath);

  const installed = run('bash', [installer, 'install', '--version', '2.0.0'], { env });
  assert.equal(installed.status, 0, installed.stderr);

  const tfvars = tfvarsOf(env);
  assert.match(tfvars, /^app_domain = ""$/m);
  assert.match(tfvars, /^app_domain_aliases = \[\]$/m);
  assert.match(tfvars, /^acm_certificate_arn = ""$/m);
  assert.match(tfvars, /^route53_zone_id = ""$/m);

  const status = run('bash', [installer, 'status'], { env });
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, /Domain:\s+CloudFront default \(no custom domain\)/);
});

test('installer leaves a domain-free tfvars untouched when no domain is requested', () => {
  const repository = createReleaseRepository();
  const dir = mkdtempSync(join(tmpdir(), 'aidlc-nodomain-legacy-'));
  // managedEnv seeds a tfvars predating the custom domain variables.
  const env = managedEnv(dir, repository);

  const installed = run('bash', [installer, 'install', '--version', '2.0.0'], { env });
  assert.equal(installed.status, 0, installed.stderr);
  assert.doesNotMatch(tfvarsOf(env), /app_domain|acm_certificate_arn|route53_zone_id/);
});

test('installer records a custom domain with a supplied certificate', () => {
  const repository = createReleaseRepository();
  const dir = mkdtempSync(join(tmpdir(), 'aidlc-domain-cert-'));
  const env = managedEnv(dir, repository);

  const installed = run(
    'bash',
    [
      installer,
      'install',
      '--version',
      '2.0.0',
      '--domain',
      'aidlc.example.com',
      '--domain-alias',
      'www.aidlc.example.com',
      '--domain-alias',
      'aidlc-alt.example.com',
      '--certificate-arn',
      'arn:aws:acm:us-east-1:111122223333:certificate/abc-123',
    ],
    { env },
  );
  assert.equal(installed.status, 0, installed.stderr);

  const tfvars = tfvarsOf(env);
  assert.match(tfvars, /^app_domain = "aidlc\.example\.com"$/m);
  assert.match(
    tfvars,
    /^app_domain_aliases = \["www\.aidlc\.example\.com", "aidlc-alt\.example\.com"\]$/m,
  );
  assert.match(
    tfvars,
    /^acm_certificate_arn = "arn:aws:acm:us-east-1:111122223333:certificate\/abc-123"$/m,
  );
  assert.match(tfvars, /^route53_zone_id = ""$/m);

  const config = configOf(env);
  assert.match(config, /AIDLC_APP_DOMAIN=aidlc\.example\.com/);
  // write_config shell-escapes values, so the separator may be quoted.
  assert.match(
    config,
    /AIDLC_APP_DOMAIN_ALIASES=www\.aidlc\.example\.com\\?,aidlc-alt\.example\.com/,
  );

  const status = run('bash', [installer, 'status'], { env });
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, /Domain:\s+aidlc\.example\.com/);
  assert.match(status.stdout, /Aliases:\s+www\.aidlc\.example\.com, aidlc-alt\.example\.com/);
  assert.match(status.stdout, /DNS:\s+managed externally/);
});

test('installer records a Route53-managed custom domain', () => {
  const repository = createReleaseRepository();
  const dir = mkdtempSync(join(tmpdir(), 'aidlc-domain-zone-'));
  const env = managedEnv(dir, repository);

  const installed = run(
    'bash',
    [
      installer,
      'install',
      '--version',
      '2.0.0',
      '--domain',
      'aidlc.example.com',
      '--hosted-zone-id',
      'Z1234567890ABC',
    ],
    { env },
  );
  assert.equal(installed.status, 0, installed.stderr);
  assert.match(tfvarsOf(env), /^route53_zone_id = "Z1234567890ABC"$/m);

  const status = run('bash', [installer, 'status'], { env });
  assert.match(status.stdout, /DNS:\s+Route53 zone Z1234567890ABC \(managed by Terraform\)/);
});

test('installer rewrites existing custom domain assignments in place', () => {
  const repository = createReleaseRepository();
  const dir = mkdtempSync(join(tmpdir(), 'aidlc-domain-rewrite-'));
  const env = managedEnv(dir, repository);
  const tfvarsPath = join(
    env.XDG_CONFIG_HOME,
    'collaborative-ai-dlc/terraform/environments/dev.tfvars',
  );
  writeFileSync(
    tfvarsPath,
    [
      'environment = "dev"',
      'aws_region = "us-east-1"',
      'app_domain          = "old.example.com"',
      'app_domain_aliases  = ["stale.example.com"]',
      'acm_certificate_arn = "arn:aws:acm:us-east-1:111122223333:certificate/old"',
      'route53_zone_id     = "ZOLD"',
      '',
    ].join('\n'),
  );

  const installed = run(
    'bash',
    [
      installer,
      'install',
      '--version',
      '2.0.0',
      '--domain',
      'new.example.com',
      '--hosted-zone-id',
      'ZNEW',
    ],
    { env },
  );
  assert.equal(installed.status, 0, installed.stderr);

  const tfvars = tfvarsOf(env);
  assert.match(tfvars, /^app_domain = "new\.example\.com"$/m);
  assert.match(tfvars, /^app_domain_aliases = \[\]$/m);
  assert.match(tfvars, /^acm_certificate_arn = ""$/m);
  assert.match(tfvars, /^route53_zone_id = "ZNEW"$/m);
  assert.doesNotMatch(tfvars, /old\.example\.com|stale\.example\.com|ZOLD/);
  // Substituted rather than appended, so each key appears exactly once.
  assert.equal(tfvars.match(/^app_domain = /gm).length, 1);
});

test('installer safely rewrites sed-sensitive managed tfvars values', () => {
  const repository = createReleaseRepository();
  const dir = mkdtempSync(join(tmpdir(), 'aidlc-tfvars-escaping-'));
  const env = managedEnv(dir, repository);
  const environment = String.raw`dev&blue\west`;
  const region = String.raw`us-east-1&edge\test|blue`;
  const environmentsDir = join(env.XDG_CONFIG_HOME, 'collaborative-ai-dlc/terraform/environments');
  const tfvarsPath = join(environmentsDir, `${environment}.tfvars`);
  writeFileSync(tfvarsPath, 'environment = "old"\naws_region = "old"\n');
  writeFileSync(join(environmentsDir, `${environment}.s3.tfbackend`), 'bucket = "test"\n');

  const installed = run(
    'bash',
    [installer, 'install', '--version', '2.0.0', '--environment', environment, '--region', region],
    { env },
  );
  assert.equal(installed.status, 0, installed.stderr);

  const tfvars = readFileSync(tfvarsPath, 'utf8');
  assert.ok(tfvars.includes(`environment = ${JSON.stringify(environment)}`));
  assert.ok(tfvars.includes(`aws_region = ${JSON.stringify(region)}`));
  assert.match(installed.stderr, /updating 'environment'.*to match installer configuration/);
  assert.match(installed.stderr, /updating 'aws_region'.*to match installer configuration/);
  assert.equal(existsSync(`${tfvarsPath}.bak`), false);
});

test('installer deploys an unchanged release again only with --reapply', () => {
  const repository = createReleaseRepository();
  // Record every deployment and whether it read the edited variables file.
  writeFileSync(
    join(repository, 'scripts/deploy-terraform.sh'),
    [
      '#!/usr/bin/env bash',
      'printf "%s %s\\n" "$3" "$(grep -c bedrock_gateway_url "$AIDLC_CONFIG_DIR/environments/$1.tfvars")" >> "$AIDLC_DEPLOY_LOG"',
      'if [[ "$3" == apply ]]; then exit "${AIDLC_FAKE_APPLY_EXIT:-0}"; fi',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  writeJson(join(repository, 'package.json'), { name: 'aidlc', version: '2.2.0', private: true });
  execFileSync('git', ['add', '.'], { cwd: repository });
  execFileSync('git', ['commit', '-qm', 'v2.2'], { cwd: repository });
  execFileSync('git', ['tag', 'v2.2.0'], { cwd: repository });

  const dir = mkdtempSync(join(tmpdir(), 'aidlc-reapply-'));
  const env = { ...mockedCommandEnv(dir, repository), AIDLC_DEPLOY_LOG: join(dir, 'deploy.log') };
  const deployments = () => readFileSync(env.AIDLC_DEPLOY_LOG, 'utf8').trim().split('\n');
  const currentLink = join(env.XDG_DATA_HOME, 'collaborative-ai-dlc/current');

  const installed = run('bash', [installer, 'install'], { env });
  assert.equal(installed.status, 0, installed.stderr);
  const checkout = readlinkSync(currentLink);
  assert.match(checkout, /releases\/v2\.2\.0$/);
  assert.deepEqual(deployments(), ['plan 0', 'apply 0']);
  // An install times the administrator and frontend steps too, so its
  // Duration line covers the whole deployment.
  assert.deepEqual(installed.stdout.match(/^Phase \w+ took/gm), [
    'Phase plan took',
    'Phase apply took',
    'Phase administrator took',
    'Phase frontend took',
  ]);
  assert.match(
    installed.stdout,
    /^  Phase times: +plan \d+s, apply \d+s, administrator \d+s, frontend \d+s$/m,
  );

  appendFileSync(
    join(env.XDG_CONFIG_HOME, 'collaborative-ai-dlc/terraform/environments/dev.tfvars'),
    'bedrock_gateway_url = "https://gateway.example.com"\n',
  );

  const unchanged = run('bash', [installer, 'update'], { env });
  assert.equal(unchanged.status, 0, unchanged.stderr);
  assert.match(unchanged.stdout, /Already on AI-DLC v2\.2\.0\. .*update --reapply/);
  // An update that does not run lists no phases and numbers none.
  assert.doesNotMatch(unchanged.stdout, /^(Steps: |\[\d\/\d\] )/m);
  assert.deepEqual(deployments(), ['plan 0', 'apply 0']);

  const reapplied = run('bash', [installer, 'update', '--reapply'], { env });
  assert.equal(reapplied.status, 0, reapplied.stderr);
  assert.match(reapplied.stdout, /Update from AI-DLC v2\.2\.0 complete/);
  assert.deepEqual(deployments(), ['plan 0', 'apply 0', 'plan 1', 'apply 1']);
  // The update lists its phases, numbers each header and adds up their time.
  assert.deepEqual(reapplied.stdout.match(/^(Steps: .*|\[\d\/\d\] .*)$/gm), [
    'Steps: checkout, state backup, plan, apply, administrator, frontend',
    '[1/6] Checkout',
    '[2/6] State backup',
    '[3/6] Plan',
    '[4/6] Apply',
    '[5/6] Administrator',
    '[6/6] Frontend',
  ]);
  assert.match(reapplied.stdout, /^  Duration: +\d+m\d{2}s \(the phases above, /m);
  assert.match(
    reapplied.stdout,
    /^  Phase times: +checkout \d+s, state backup \d+s, plan \d+s, apply \d+s, administrator \d+s, frontend \d+s$/m,
  );
  // No deployed epoch, no OS packages line.
  assert.doesNotMatch(reapplied.stdout, /OS packages:/);
  assert.equal(reapplied.stdout.includes('\u001b['), false);

  // FORCE_COLOR keeps colour in a pipe (tee): the header prefix, the summary
  // title and the URL, never whole lines of text.
  const coloured = run('bash', [installer, 'update', '--reapply'], {
    env: { ...env, FORCE_COLOR: '1' },
  });
  assert.equal(coloured.status, 0, coloured.stderr);
  const colouredLines = coloured.stdout.split('\n');
  assert.ok(
    colouredLines.includes('\u001b[1;36m[3/6]\u001b[0m \u001b[1mPlan\u001b[0m'),
    coloured.stdout,
  );
  assert.ok(
    colouredLines.includes('\u001b[1;32mUpdate from AI-DLC v2.2.0 complete\u001b[0m'),
    coloured.stdout,
  );
  assert.match(coloured.stdout, /^Phase plan took \d+m\d{2}s\.$/m);
  const noColor = run('bash', [installer, 'update', '--reapply'], {
    env: { ...env, FORCE_COLOR: '1', NO_COLOR: '1' },
  });
  assert.equal(noColor.stdout.includes('\u001b['), false);
  assert.equal(readlinkSync(currentLink), checkout);

  // A failed phase stops the update with its own status and prints no time for it.
  const failedApply = run('bash', [installer, 'update', '--reapply'], {
    env: { ...env, AIDLC_FAKE_APPLY_EXIT: '3' },
  });
  assert.equal(failedApply.status, 3, failedApply.stderr);
  assert.match(failedApply.stdout, /^Phase plan took/m);
  assert.doesNotMatch(failedApply.stdout, /^Phase (apply|frontend) took/m);
  assert.doesNotMatch(failedApply.stdout, /Update from AI-DLC v2\.2\.0 complete/);

  // A tracked branch whose commit has not moved behaves the same way.
  const refEnv = managedEnv(mkdtempSync(join(tmpdir(), 'aidlc-reapply-ref-')), repository);
  const tracked = run('bash', [installer, 'install', '--ref', 'aidlc-v2'], { env: refEnv });
  assert.equal(tracked.status, 0, tracked.stderr);
  const sameCommit = run('bash', [installer, 'update'], { env: refEnv });
  assert.equal(sameCommit.status, 0, sameCommit.stderr);
  assert.match(
    sameCommit.stdout,
    /Already on AI-DLC v2\.0\.0 from aidlc-v2@[0-9a-f]{12}\. .*update --reapply/,
  );
  const reappliedRef = run('bash', [installer, 'update', '--reapply'], { env: refEnv });
  assert.equal(reappliedRef.status, 0, reappliedRef.stderr);
  assert.match(reappliedRef.stdout, /Update from AI-DLC v2\.0\.0 complete/);
});

// Answers only the ISO week format the scripts must use (%G-W%V, not
// %Y-W%U), with a fixed week; other date calls go to the real date.
const stubIsoWeek = (bin) =>
  writeFileSync(
    join(bin, 'date'),
    [
      '#!/usr/bin/env bash',
      'if [[ "$*" == "-u +%G-W%V" ]]; then printf "%s\\n" "$AIDLC_FAKE_ISO_WEEK"; exit 0; fi',
      '[[ "$*" == *%V* || "$*" == *%U* || "$*" == *%W* ]] && exit 98',
      'exec /bin/date "$@"',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );

// A v2.2.0 release whose deploy-terraform.sh logs the phase, the epoch in the
// tfvars file and the refresh command the installer passes to it.
const osRefreshFixture = () => {
  const repository = createReleaseRepository();
  writeFileSync(
    join(repository, 'scripts/deploy-terraform.sh'),
    [
      '#!/usr/bin/env bash',
      'tfvars="$AIDLC_CONFIG_DIR/environments/$1.tfvars"',
      'epoch="$(sed -nE \'s/^os_packages_epoch = "(.*)"$/\\1/p\' "$tfvars")"',
      'printf "%s %s\\n" "$3" "${epoch:-none}" >> "$AIDLC_DEPLOY_LOG"',
      'printf "%s\\n" "${AIDLC_OS_PACKAGES_REFRESH_COMMAND:-}" > "$AIDLC_DEPLOY_LOG.command"',
      '[[ "$3" == "${AIDLC_FAIL_PHASE:-}" ]] && exit 42',
      'exit 0',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  writeFileSync(
    join(repository, 'terraform/variables.tf'),
    'variable "os_packages_epoch" {\n  type    = string\n  default = ""\n}\n',
  );
  writeJson(join(repository, 'package.json'), { name: 'aidlc', version: '2.2.0', private: true });
  execFileSync('git', ['add', '.'], { cwd: repository });
  execFileSync('git', ['commit', '-qm', 'v2.2'], { cwd: repository });
  execFileSync('git', ['tag', 'v2.2.0'], { cwd: repository });

  const dir = mkdtempSync(join(tmpdir(), 'aidlc-os-refresh-'));
  const base = mockedCommandEnv(dir, repository);
  stubIsoWeek(join(dir, 'bin'));
  const env = {
    ...base,
    AIDLC_DEPLOY_LOG: join(dir, 'deploy.log'),
    AIDLC_FAKE_ISO_WEEK: '2026-W53',
  };
  const tfvars = join(
    env.XDG_CONFIG_HOME,
    'collaborative-ai-dlc/terraform/environments/dev.tfvars',
  );
  const pending = join(env.XDG_DATA_HOME, 'collaborative-ai-dlc/os-packages-refresh.pending');
  const deployments = () => readFileSync(env.AIDLC_DEPLOY_LOG, 'utf8').trim().split('\n');
  const update = (args, extra = {}) =>
    run('bash', [installer, 'update', ...args], { env: { ...env, ...extra } });
  return { env, tfvars, pending, deployments, update };
};

test('installer refreshes OS packages only on request and persists the epoch', () => {
  const { env, tfvars, pending, deployments, update } = osRefreshFixture();
  const installed = run('bash', [installer, 'install'], { env });
  assert.equal(installed.status, 0, installed.stderr);
  assert.deepEqual(deployments(), ['plan none', 'apply none']);

  // A plain update of an unchanged release stays a no-op and sets no epoch.
  const unchanged = update([]);
  assert.equal(unchanged.status, 0, unchanged.stderr);
  assert.match(unchanged.stdout, /Already on AI-DLC v2\.2\.0\./);
  assert.doesNotMatch(readFileSync(tfvars, 'utf8'), /os_packages_epoch/);

  const refreshed = update(['--refresh-os-packages']);
  assert.equal(refreshed.status, 0, refreshed.stderr);
  assert.match(refreshed.stdout, /Update from AI-DLC v2\.2\.0 complete/);
  assert.deepEqual(deployments().slice(2), ['plan 2026-W53', 'apply 2026-W53']);
  assert.match(readFileSync(tfvars, 'utf8'), /^os_packages_epoch = "2026-W53"$/m);
  assert.equal(existsSync(pending), false);

  // The same week keeps the same epoch, so the images are not built again.
  const sameWeek = update(['--refresh-os-packages']);
  assert.equal(sameWeek.status, 0, sameWeek.stderr);
  assert.deepEqual(deployments().slice(4), ['plan 2026-W53', 'apply 2026-W53']);

  // A plain reapply in a later week deploys the persisted epoch untouched.
  const reapplied = update(['--reapply'], { AIDLC_FAKE_ISO_WEEK: '2027-W01' });
  assert.equal(reapplied.status, 0, reapplied.stderr);
  assert.deepEqual(deployments().slice(6), ['plan 2026-W53', 'apply 2026-W53']);

  // A failed refresh is retried with its own epoch after the week changes.
  const failed = update(['--refresh-os-packages'], {
    AIDLC_FAKE_ISO_WEEK: '2027-W01',
    AIDLC_FAIL_PHASE: 'apply',
  });
  assert.notEqual(failed.status, 0);
  assert.match(readFileSync(pending, 'utf8'), /^2027-W01\n\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z\n$/);
  const retried = update(['--refresh-os-packages'], { AIDLC_FAKE_ISO_WEEK: '2027-W02' });
  assert.equal(retried.status, 0, retried.stderr);
  assert.match(
    retried.stdout,
    /Resuming the unfinished OS package refresh for epoch 2027-W01, started \d{4}-/,
  );
  assert.ok(retried.stdout.includes(`delete ${pending}`), retried.stdout);
  assert.deepEqual(deployments().slice(8), [
    'plan 2027-W01',
    'apply 2027-W01',
    'plan 2027-W01',
    'apply 2027-W01',
  ]);
  assert.equal(existsSync(pending), false);

  // A corrupted marker is discarded instead of reaching the tfvars file.
  writeFileSync(pending, 'not a valid epoch; rm -rf /\n');
  const invalid = update(['--refresh-os-packages'], { AIDLC_FAKE_ISO_WEEK: '2027-W03' });
  assert.equal(invalid.status, 0, invalid.stderr);
  assert.match(invalid.stderr, /ignoring the invalid OS package refresh marker/);
  assert.deepEqual(deployments().slice(-2), ['plan 2027-W03', 'apply 2027-W03']);
  assert.doesNotMatch(invalid.stderr, /pinned images/);

  // Pinned tags are not rebuilt, so the refresh says so before deploying.
  writeFileSync(
    tfvars,
    `${readFileSync(tfvars, 'utf8')}agentcore_image_tag = "1.2.3"\nyjs_image_tag = null\n`,
  );
  const pinned = update(['--refresh-os-packages'], { AIDLC_FAKE_ISO_WEEK: '2027-W04' });
  assert.equal(pinned.status, 0, pinned.stderr);
  assert.ok(
    pinned.stderr.includes(`does not rebuild pinned images (agentcore in ${tfvars})`),
    pinned.stderr,
  );
});

// Runs the installer with a terminal on stdin and stdout, as an operator's
// shell has, and types each answer once its prompt appears. stdout holds
// stdout and stderr together, with \r\n line ends. A prompt nobody answers
// would wait forever, so the run is killed after 30 s without output. Python
// itself runs with this process's environment: a python3 shim, such as
// mise's, reads its own folders from the XDG variables the installer gets.
const installerOnTerminal = (args, env, answers = []) => {
  const program = `
import json, os, pty, select, sys
answers = json.loads(sys.argv[1])
child_env = json.loads(sys.argv[2])
pid, fd = pty.fork()
if pid == 0:
    os.execvpe("bash", ["bash", *sys.argv[3:]], child_env)
out, seen = b"", 0
while True:
    ready, _, _ = select.select([fd], [], [], 30)
    if not ready:
        os.kill(pid, 9)
        break
    try:
        chunk = os.read(fd, 4096)
    except OSError:
        break
    if not chunk:
        break
    out += chunk
    if answers and answers[0][0].encode() in out[seen:]:
        seen = out.index(answers[0][0].encode(), seen) + len(answers[0][0])
        os.write(fd, answers.pop(0)[1].encode())
_, status = os.waitpid(pid, 0)
sys.stdout.write(out.decode())
sys.exit(os.waitstatus_to_exitcode(status))
`;
  const childEnv = JSON.stringify({ ...process.env, ...env, PWD: root });
  return spawnSync(
    'python3',
    ['-c', program, JSON.stringify(answers), childEnv, installer, ...args],
    {
      cwd: root,
      encoding: 'utf8',
    },
  );
};

const refreshPrompt =
  'OS packages were last refreshed in 2026-W40. Refresh them now? This rebuilds the AgentCore and Yjs images and creates a new AgentCore runtime version. [y/N]';

// An installation whose tfvars file holds the given epoch, in week 2026-W53,
// updated by an operator who answers the prompts.
const installedWithEpoch = (epoch) => {
  const fixture = osRefreshFixture();
  const installed = run('bash', [installer, 'install'], { env: fixture.env });
  assert.equal(installed.status, 0, installed.stderr);
  appendFileSync(fixture.tfvars, `os_packages_epoch = "${epoch}"\n`);
  return { ...fixture, env: { ...fixture.env, AIDLC_YES: '0' } };
};

test('an interactive update offers to refresh old OS packages, and yes refreshes them', () => {
  const { env, tfvars, deployments } = installedWithEpoch('2026-W40');
  const result = installerOnTerminal(['update'], env, [
    ['Refresh them now?', 'y\n'],
    ['again? [y/N]', 'y\n'],
  ]);
  assert.equal(result.status, 0, result.stdout);
  assert.ok(result.stdout.includes(refreshPrompt), result.stdout);
  assert.deepEqual(deployments().slice(2), ['plan 2026-W53', 'apply 2026-W53']);
  assert.match(readFileSync(tfvars, 'utf8'), /^os_packages_epoch = "2026-W53"$/m);
});

for (const [label, answer] of [
  ['n', 'n\n'],
  ['Enter', '\n'],
]) {
  test(`an interactive update keeps the OS packages when the answer is ${label}`, () => {
    const { env, tfvars, deployments } = installedWithEpoch('2026-W40');
    const result = installerOnTerminal(['update'], env, [['Refresh them now?', answer]]);
    assert.equal(result.status, 0, result.stdout);
    assert.ok(result.stdout.includes(refreshPrompt), result.stdout);
    assert.match(result.stdout, /Already on AI-DLC v2\.2\.0\./);
    assert.deepEqual(deployments(), ['plan none', 'apply none']);
    assert.match(readFileSync(tfvars, 'utf8'), /^os_packages_epoch = "2026-W40"$/m);
  });
}

test('an update with --yes does not offer the OS package refresh', () => {
  const { env } = installedWithEpoch('2026-W40');
  const result = installerOnTerminal(['update', '--yes'], env);
  assert.equal(result.status, 0, result.stdout);
  assert.doesNotMatch(result.stdout, /Refresh them now\?/);
  assert.match(result.stdout, /Already on AI-DLC v2\.2\.0\./);
});

test('an update without a terminal does not offer the OS package refresh', () => {
  const { update } = installedWithEpoch('2026-W40');
  const result = update([], { AIDLC_YES: '0' });
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(`${result.stdout}${result.stderr}`, /Refresh them now\?/);
  assert.match(result.stdout, /Already on AI-DLC v2\.2\.0\./);
});

test('an update with --refresh-os-packages does not ask again', () => {
  const { env, deployments } = installedWithEpoch('2026-W40');
  const result = installerOnTerminal(['update', '--refresh-os-packages'], env, [
    ['again? [y/N]', 'y\n'],
  ]);
  assert.equal(result.status, 0, result.stdout);
  assert.doesNotMatch(result.stdout, /Refresh them now\?/);
  assert.deepEqual(deployments().slice(2), ['plan 2026-W53', 'apply 2026-W53']);
});

test('an update in the week of the last refresh does not offer it', () => {
  const { env } = installedWithEpoch('2026-W53');
  const result = installerOnTerminal(['update'], env);
  assert.equal(result.status, 0, result.stdout);
  assert.doesNotMatch(result.stdout, /Refresh them now\?/);
  assert.match(result.stdout, /Already on AI-DLC v2\.2\.0\./);
});

test('an update with a custom OS package epoch does not offer the refresh', () => {
  const { env } = installedWithEpoch('2026-W40.2');
  const result = installerOnTerminal(['update'], env);
  assert.equal(result.status, 0, result.stdout);
  assert.doesNotMatch(result.stdout, /Refresh them now\?/);
});

test('a downloaded copy of the installer names its own file in the refresh command', () => {
  const { env } = osRefreshFixture();
  const copy = join(mkdtempSync(join(tmpdir(), 'aidlc-download-')), 'aidlc-install.sh');
  copyFileSync(join(root, installer), copy);
  const installed = run('bash', [copy, 'install', '--profile', 'aidlc-test'], { env });
  assert.equal(installed.status, 0, installed.stderr);

  const reapplied = run('bash', [copy, 'update', '--reapply'], { env });

  assert.equal(reapplied.status, 0, reapplied.stderr);
  const command = readFileSync(`${env.AIDLC_DEPLOY_LOG}.command`, 'utf8').trim();
  assert.ok(command.includes(` bash ${copy} update --refresh-os-packages `), command);
  assert.match(
    reapplied.stdout,
    /^  Status: +XDG_CONFIG_HOME=\S+ XDG_DATA_HOME=\S+ bash \S+\/aidlc-install\.sh status --profile aidlc-test$/m,
  );
});

test('the installer hands deploy-terraform.sh the command that refreshes this installation', () => {
  const { env, deployments, update } = osRefreshFixture();
  const installed = run('bash', [installer, 'install', '--profile', 'aidlc-test'], { env });
  assert.equal(installed.status, 0, installed.stderr);
  const reapplied = update(['--reapply']);
  assert.equal(reapplied.status, 0, reapplied.stderr);
  const command = readFileSync(`${env.AIDLC_DEPLOY_LOG}.command`, 'utf8').trim();
  assert.equal(
    command,
    `XDG_CONFIG_HOME=${env.XDG_CONFIG_HOME} XDG_DATA_HOME=${env.XDG_DATA_HOME} ` +
      `bash ${join(root, installer)} update --refresh-os-packages --version 2.2.0 --profile aidlc-test`,
  );

  // Pasted into a shell whose XDG folders name another place, it refreshes
  // this installation.
  const elsewhere = mkdtempSync(join(tmpdir(), 'aidlc-elsewhere-'));
  const pasted = run('bash', ['-c', command], {
    env: { ...env, XDG_CONFIG_HOME: elsewhere, XDG_DATA_HOME: elsewhere },
  });
  assert.equal(pasted.status, 0, pasted.stderr);
  assert.deepEqual(deployments().slice(-2), ['plan 2026-W53', 'apply 2026-W53']);
  assert.match(readFileSync(join(env.AIDLC_AWS_LOG), 'utf8'), /^profile=aidlc-test /m);
});

test('tfvars_upsert appends on a new line when the file lacks a final newline', () => {
  const upsert = readFileSync(join(root, installer), 'utf8').match(
    /^tfvars_upsert\(\) \{[\s\S]*?^\}$/m,
  )?.[0];
  assert.ok(upsert, 'tfvars_upsert must be a function in install.sh');
  const dir = mkdtempSync(join(tmpdir(), 'aidlc-upsert-'));
  const file = join(dir, 'dev.tfvars');
  for (const [initial, expected] of [
    ['region = "a"', 'region = "a"\nos_packages_epoch = "2026-W48"\n'],
    ['region = "a"\n', 'region = "a"\nos_packages_epoch = "2026-W48"\n'],
    ['', 'os_packages_epoch = "2026-W48"\n'],
  ]) {
    writeFileSync(file, initial);
    const result = run('bash', [
      '-c',
      `${upsert}\ntfvars_upsert "$1" os_packages_epoch '"2026-W48"'`,
      'upsert',
      file,
    ]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(file, 'utf8'), expected);
  }
});

test('installer refuses an OS package refresh the release cannot apply', () => {
  const repository = createReleaseRepository();
  const dir = mkdtempSync(join(tmpdir(), 'aidlc-os-refresh-old-'));
  const env = { ...managedEnv(dir, repository), AIDLC_FAKE_ISO_WEEK: '2026-W48' };
  const installed = run('bash', [installer, 'install', '--version', '2.0.0'], { env });
  assert.equal(installed.status, 0, installed.stderr);
  const refused = run(
    'bash',
    [installer, 'update', '--version', '2.0.0', '--refresh-os-packages'],
    {
      env,
    },
  );
  assert.equal(refused.status, 2, refused.stderr);
  assert.match(refused.stderr, /does not support --refresh-os-packages/);
  const onInstall = run('bash', [installer, 'install', '--refresh-os-packages'], { env });
  assert.equal(onInstall.status, 2);
  assert.match(onInstall.stderr, /only supported with update/);
});

test('installer carries the custom domain across an update and can remove it', () => {
  const repository = createReleaseRepository();
  writeJson(join(repository, 'package.json'), { name: 'aidlc', version: '2.2.0', private: true });
  execFileSync('git', ['add', 'package.json'], { cwd: repository });
  execFileSync('git', ['commit', '-qm', 'v2.2'], { cwd: repository });
  execFileSync('git', ['tag', 'v2.2.0'], { cwd: repository });

  const dir = mkdtempSync(join(tmpdir(), 'aidlc-domain-update-'));
  const env = managedEnv(dir, repository);

  const installed = run(
    'bash',
    [
      installer,
      'install',
      '--version',
      '2.0.0',
      '--domain',
      'aidlc.example.com',
      '--hosted-zone-id',
      'Z1234567890ABC',
    ],
    { env },
  );
  assert.equal(installed.status, 0, installed.stderr);

  // No domain flags: the persisted configuration must survive.
  const updated = run('bash', [installer, 'update', '--version', '2.2.0'], { env });
  assert.equal(updated.status, 0, updated.stderr);
  assert.match(tfvarsOf(env), /^app_domain = "aidlc\.example\.com"$/m);
  assert.match(configOf(env), /AIDLC_ROUTE53_ZONE_ID=Z1234567890ABC/);

  const removed = run(
    'bash',
    [installer, 'update', '--version', '2.0.0', '--allow-downgrade', '--no-domain'],
    { env },
  );
  assert.equal(removed.status, 0, removed.stderr);

  const tfvars = tfvarsOf(env);
  assert.match(tfvars, /^app_domain = ""$/m);
  assert.match(tfvars, /^app_domain_aliases = \[\]$/m);
  assert.match(tfvars, /^route53_zone_id = ""$/m);
  assert.match(configOf(env), /AIDLC_APP_DOMAIN=''/);

  const status = run('bash', [installer, 'status'], { env });
  assert.match(status.stdout, /Domain:\s+CloudFront default/);
});

test('installer rejects unusable custom domain configurations', () => {
  const repository = createReleaseRepository();
  const dir = mkdtempSync(join(tmpdir(), 'aidlc-domain-invalid-'));
  const env = managedEnv(dir, repository);

  const noCertificate = run(
    'bash',
    [installer, 'install', '--version', '2.0.0', '--domain', 'aidlc.example.com'],
    { env },
  );
  assert.equal(noCertificate.status, 2);
  assert.match(noCertificate.stderr, /needs a certificate/);
  assert.match(noCertificate.stderr, /--certificate-arn/);
  assert.match(noCertificate.stderr, /--hosted-zone-id/);

  const withScheme = run(
    'bash',
    [
      installer,
      'install',
      '--version',
      '2.0.0',
      '--domain',
      'https://aidlc.example.com',
      '--hosted-zone-id',
      'Z1',
    ],
    { env },
  );
  assert.equal(withScheme.status, 2);
  assert.match(withScheme.stderr, /Invalid hostname/);

  const badAlias = run(
    'bash',
    [
      installer,
      'install',
      '--version',
      '2.0.0',
      '--domain',
      'aidlc.example.com',
      '--domain-alias',
      'WWW.example.com',
      '--hosted-zone-id',
      'Z1',
    ],
    { env },
  );
  assert.equal(badAlias.status, 2);
  assert.match(badAlias.stderr, /Invalid hostname 'WWW\.example\.com'/);

  const onV1 = run(
    'bash',
    [
      installer,
      'install',
      '--version',
      '1.1.0',
      '--domain',
      'aidlc.example.com',
      '--hosted-zone-id',
      'Z1',
    ],
    { env },
  );
  assert.equal(onV1.status, 2);
  assert.match(onV1.stderr, /require AI-DLC v2 or newer/);

  // A failed preflight must not leave a managed installation behind.
  assert.equal(existsSync(join(env.XDG_DATA_HOME, 'collaborative-ai-dlc/current')), false);
});

test('installer preflight validates the certificate, zone and hostname availability', () => {
  const repository = createReleaseRepository();
  const dir = mkdtempSync(join(tmpdir(), 'aidlc-domain-preflight-'));
  const env = mockedCommandEnv(dir, repository);
  const domainArgs = [
    '--domain',
    'aidlc.example.com',
    '--certificate-arn',
    'arn:aws:acm:us-east-1:111122223333:certificate/abc-123',
    '--hosted-zone-id',
    'Z1234567890ABC',
  ];

  const wrongRegion = run(
    'bash',
    [
      installer,
      'install',
      '--version',
      '2.0.0',
      '--domain',
      'aidlc.example.com',
      '--certificate-arn',
      'arn:aws:acm:eu-west-1:111122223333:certificate/abc-123',
    ],
    { env },
  );
  assert.equal(wrongRegion.status, 2);
  assert.match(wrongRegion.stderr, /not in us-east-1/);

  const pending = run('bash', [installer, 'install', '--version', '2.0.0', ...domainArgs], {
    env: { ...env, AIDLC_FAKE_CERT_STATUS: 'PENDING_VALIDATION' },
  });
  assert.equal(pending.status, 2);
  assert.match(pending.stderr, /is PENDING_VALIDATION, not ISSUED/);

  const notCovered = run('bash', [installer, 'install', '--version', '2.0.0', ...domainArgs], {
    env: {
      ...env,
      AIDLC_FAKE_CERT_DOMAIN: 'other.example.com',
      AIDLC_FAKE_CERT_SANS: '["other.example.com"]',
    },
  });
  assert.equal(notCovered.status, 2);
  assert.match(notCovered.stderr, /does not cover 'aidlc\.example\.com'/);

  const outsideZone = run('bash', [installer, 'install', '--version', '2.0.0', ...domainArgs], {
    env: { ...env, AIDLC_FAKE_ZONE_NAME: 'elsewhere.test.' },
  });
  assert.equal(outsideZone.status, 2);
  assert.match(outsideZone.stderr, /is not inside hosted zone 'elsewhere\.test'/);

  const taken = run('bash', [installer, 'install', '--version', '2.0.0', ...domainArgs], {
    env: {
      ...env,
      AIDLC_FAKE_DISTRIBUTIONS: '[{"Id":"OTHERDIST","Aliases":{"Items":["aidlc.example.com"]}}]',
    },
  });
  assert.equal(taken.status, 2);
  assert.match(taken.stderr, /already an alias of CloudFront distribution OTHERDIST/);

  // Nothing was installed while the preflight kept rejecting.
  assert.equal(existsSync(join(env.XDG_DATA_HOME, 'collaborative-ai-dlc/current')), false);

  // A wildcard certificate covers the hostname.
  const wildcardEnv = {
    ...env,
    AIDLC_FAKE_CERT_DOMAIN: '*.example.com',
    AIDLC_FAKE_CERT_SANS: '["*.example.com"]',
  };
  const accepted = run('bash', [installer, 'install', '--version', '2.0.0', ...domainArgs], {
    env: wildcardEnv,
  });
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.match(accepted.stdout, /Custom domain:\s+aidlc\.example\.com/);

  // Re-running against the deployment's own distribution is not a collision.
  const readopted = run('bash', [installer, 'update', '--ref', 'aidlc-v2'], {
    env: {
      ...wildcardEnv,
      AIDLC_FAKE_DISTRIBUTIONS:
        '[{"Id":"distribution-1","Aliases":{"Items":["aidlc.example.com"]}}]',
    },
  });
  assert.equal(readopted.status, 0, readopted.stderr);
});

test('installer preflight accepts an account without CloudFront distributions', () => {
  const repository = createReleaseRepository();
  const dir = mkdtempSync(join(tmpdir(), 'aidlc-domain-no-distributions-'));
  const env = mockedCommandEnv(dir, repository);
  // AWS CLI v2 pagination prints nothing at all when the list is empty.
  const installed = run(
    'bash',
    [
      installer,
      'install',
      '--version',
      '2.0.0',
      '--domain',
      'aidlc.example.com',
      '--hosted-zone-id',
      'Z1234567890ABC',
    ],
    { env: { ...env, AIDLC_FAKE_NO_DISTRIBUTIONS: '1' } },
  );
  assert.equal(installed.status, 0, installed.stderr);
  assert.match(installed.stdout, /Custom domain:\s+aidlc\.example\.com/);
  assert.match(readFileSync(env.AIDLC_AWS_LOG, 'utf8'), /cloudfront list-distributions/);
});

test('installer prints external DNS records when Route53 is not managed', () => {
  const repository = createReleaseRepository();
  const dir = mkdtempSync(join(tmpdir(), 'aidlc-domain-dns-'));
  const env = mockedCommandEnv(dir, repository);

  const installed = run(
    'bash',
    [
      installer,
      'install',
      '--version',
      '2.0.0',
      '--domain',
      'aidlc.example.com',
      '--domain-alias',
      'www.aidlc.example.com',
      '--certificate-arn',
      'arn:aws:acm:us-east-1:111122223333:certificate/abc-123',
    ],
    {
      env: {
        ...env,
        AIDLC_FAKE_CERT_DOMAIN: '*.example.com',
        AIDLC_FAKE_CERT_SANS: '["*.example.com","*.aidlc.example.com"]',
      },
    },
  );
  assert.equal(installed.status, 0, installed.stderr);
  assert.match(installed.stdout, /DNS is managed outside this deployment/);
  assert.match(installed.stdout, /aidlc\.example\.com\s+A\s+-> d111111abcdef8\.cloudfront\.net/);
  assert.match(installed.stdout, /aidlc\.example\.com\s+AAAA\s+-> d111111abcdef8\.cloudfront\.net/);
  assert.match(
    installed.stdout,
    /www\.aidlc\.example\.com\s+A\s+-> d111111abcdef8\.cloudfront\.net/,
  );
});

test('installer in GitHub Actions masks the DNS target before the external DNS records', () => {
  const env = mockedCommandEnv(
    mkdtempSync(join(tmpdir(), 'aidlc-domain-dns-masks-')),
    createReleaseRepository(),
  );

  const installed = run(
    'bash',
    [
      installer,
      'install',
      '--version',
      '2.0.0',
      '--domain',
      'aidlc.example.com',
      '--certificate-arn',
      'arn:aws:acm:us-east-1:111122223333:certificate/abc-123',
    ],
    {
      env: {
        ...env,
        AIDLC_FAKE_CERT_DOMAIN: '*.example.com',
        GITHUB_ACTIONS: 'true',
      },
    },
  );
  assert.equal(installed.status, 0, installed.stderr);
  assert.match(installed.stdout, /DNS is managed outside this deployment/);
  assertMaskedBeforeShown(installed.stdout, ['d111111abcdef8.cloudfront.net']);
});

test('scripts started from a checkout reached through a symlink see root as their folder', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'aidlc-link-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const link = join(directory, 'checkout');
  symlinkSync(root, link);

  // The same lookup the scripts do for SCRIPT_DIR, with the PWD a shell in the link passes on.
  const result = run('bash', ['-c', 'cd scripts && pwd'], { env: { PWD: link } });

  assert.equal(result.stdout.trim(), join(root, 'scripts'));
});
