import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const verifier = join(root, 'scripts/verify-deployed-code.mjs');

const registry = '111122223333.dkr.ecr.eu-west-1.amazonaws.com';
const agentcoreImage = `${registry}/aidlc-agentcore-dev:a1b2c3d4e5f60718`;
const yjsImage = `${registry}/aidlc-yjs-server-dev:0f1e2d3c4b5a6978`;
const agentcoreDigest = 'sha256:aaaa';
const yjsDigest = 'sha256:bbbb';
const runtimeArn =
  'arn:aws:bedrock-agentcore:eu-west-1:111122223333:runtime/aidlc_agentcore_dev-AbCdEfGhIj';
const cluster = 'arn:aws:ecs:eu-west-1:111122223333:cluster/aidlc-dev';
const taskDefinition = 'arn:aws:ecs:eu-west-1:111122223333:task-definition/aidlc-yjs-server-dev:7';
const workflowsAddress = 'module.lambda.module.workflows_lambda.aws_lambda_function.this[0]';
const orchestratorAddress =
  'module.lambda.module.v2_orchestrator_lambda.aws_lambda_function.this[0]';
const aliasAddress = 'module.lambda.module.v2_orchestrator_alias.aws_lambda_alias.with_refresh[0]';

const codeSha256 = (bytes) => createHash('sha256').update(bytes).digest('base64');
const workflowsCode = codeSha256('workflows build');
const orchestratorCode = codeSha256('orchestrator build');
const oldCode = codeSha256('previous build');

const lambda = (address, name, filename, code) => ({
  address,
  mode: 'managed',
  type: 'aws_lambda_function',
  values: {
    function_name: name,
    arn: `arn:aws:lambda:eu-west-1:111122223333:function:${name}`,
    filename,
    source_code_hash: code,
  },
});

const pushedImage = (name, digest) => ({
  address: `module.${name.includes('yjs') ? 'yjs' : 'agentcore'}_docker_build[0].docker_registry_image.this`,
  mode: 'managed',
  type: 'docker_registry_image',
  values: { name, sha256_digest: digest },
});

const output = (value) => ({ sensitive: false, value });

// A running Yjs task of the current task definition.
const runningTask = (digest, ...sidecars) => ({
  taskDefinitionArn: taskDefinition,
  lastStatus: 'RUNNING',
  containers: [{ name: 'yjs-server', imageDigest: digest }, ...sidecars],
});

// The check prints the account ID of ARNs and ECR hosts as <account>.
const masked = (text) => text.replaceAll('111122223333', '<account>');

// The applied state of a deployment whose AWS side matches it exactly.
const appliedState = () => ({
  format_version: '1.0',
  values: {
    outputs: {
      agentcore_image_uri: output(agentcoreImage),
      agentcore_runtime_arn: output(runtimeArn),
      ecs_cluster_name: output(cluster),
      yjs_ecs_service_name: output('aidlc-yjs-server'),
      yjs_image_uri: output(yjsImage),
    },
    root_module: {
      child_modules: [
        {
          address: 'module.lambda',
          resources: [
            lambda(workflowsAddress, 'aidlc-workflows-dev', 'builds/workflows.zip', workflowsCode),
            lambda(
              orchestratorAddress,
              'aidlc-v2-orchestrator-dev',
              'builds/orchestrator.zip',
              orchestratorCode,
            ),
            {
              address: aliasAddress,
              mode: 'managed',
              type: 'aws_lambda_alias',
              values: {
                function_name: 'aidlc-v2-orchestrator-dev',
                name: 'live',
                function_version: '12',
              },
            },
          ],
        },
        {
          address: 'module.agentcore',
          resources: [pushedImage(agentcoreImage, agentcoreDigest)],
        },
        {
          address: 'module.yjs_server',
          resources: [pushedImage(yjsImage, yjsDigest)],
        },
        {
          address: 'module.data',
          resources: [
            { address: 'data.aws_region.current', mode: 'data', type: 'aws_region', values: {} },
          ],
        },
      ],
    },
  },
});

// What AWS answers for that deployment, keyed by the CLI arguments.
const matchingAws = () => ({
  'lambda get-function-configuration --function-name aidlc-workflows-dev': {
    CodeSha256: workflowsCode,
  },
  'lambda get-function-configuration --function-name aidlc-v2-orchestrator-dev': {
    CodeSha256: orchestratorCode,
  },
  'lambda get-alias --function-name aidlc-v2-orchestrator-dev --name live': {
    FunctionVersion: '12',
  },
  'lambda get-function-configuration --function-name aidlc-v2-orchestrator-dev --qualifier 12': {
    CodeSha256: orchestratorCode,
  },
  'ecr describe-images --repository-name aidlc-agentcore-dev --image-ids imageTag=a1b2c3d4e5f60718':
    {
      imageDetails: [{ imageDigest: agentcoreDigest }],
    },
  'ecr describe-images --repository-name aidlc-yjs-server-dev --image-ids imageTag=0f1e2d3c4b5a6978':
    {
      imageDetails: [{ imageDigest: yjsDigest }],
    },
  'bedrock-agentcore-control get-agent-runtime --agent-runtime-id aidlc_agentcore_dev-AbCdEfGhIj': {
    agentRuntimeArtifact: {
      containerConfiguration: {
        containerUri: `${registry}/aidlc-agentcore-dev@${agentcoreDigest}`,
      },
    },
  },
  [`ecs describe-services --cluster ${cluster} --services aidlc-yjs-server`]: {
    services: [{ taskDefinition }],
  },
  [`ecs describe-task-definition --task-definition ${taskDefinition}`]: {
    taskDefinition: { containerDefinitions: [{ name: 'yjs-server', image: yjsImage }] },
  },
  [`ecs list-tasks --cluster ${cluster} --service-name aidlc-yjs-server --desired-status RUNNING`]:
    {
      taskArns: ['task-new', 'task-old'],
    },
  [`ecs describe-tasks --cluster ${cluster} --tasks task-new task-old`]: {
    tasks: [
      runningTask(yjsDigest),
      {
        taskDefinitionArn: `${taskDefinition.slice(0, -1)}6`,
        lastStatus: 'RUNNING',
        containers: [{ name: 'yjs-server', imageDigest: 'sha256:draining' }],
      },
    ],
  },
});

const fakeAws = `import { appendFileSync, readFileSync } from 'node:fs';
const call = process.argv.slice(2, -2).join(' ');
appendFileSync(process.env.FAKE_AWS_LOG, call + '\\n');
const responses = JSON.parse(readFileSync(process.env.FAKE_AWS_RESPONSES, 'utf8'));
if (!(call in responses)) {
  process.stderr.write('An error occurred (AccessDeniedException) when calling ' + call + '\\n');
  process.exit(254);
}
if (responses[call].error) {
  process.stderr.write(responses[call].error);
  process.exit(254);
}
process.stdout.write(JSON.stringify(responses[call]));
`;

// A Terraform directory with the two local packages, and an aws CLI that
// answers from `responses` and logs every call.
const deployment = (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'aidlc-verify-deployed-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, 'bin');
  const terraformDir = join(dir, 'terraform');
  mkdirSync(bin);
  mkdirSync(join(terraformDir, 'builds'), { recursive: true });
  writeFileSync(join(terraformDir, 'builds/workflows.zip'), 'workflows build');
  writeFileSync(join(terraformDir, 'builds/orchestrator.zip'), 'orchestrator build');
  writeFileSync(join(dir, 'fake-aws.mjs'), fakeAws);
  writeFileSync(
    join(bin, 'aws'),
    `#!/bin/sh\nexec "${process.execPath}" "${join(dir, 'fake-aws.mjs')}" "$@"\n`,
    {
      mode: 0o755,
    },
  );
  const log = join(dir, 'aws.log');
  const verify = (state, responses) => {
    writeFileSync(join(dir, 'responses.json'), JSON.stringify(responses));
    return spawnSync(process.execPath, [verifier], {
      cwd: terraformDir,
      encoding: 'utf8',
      input: typeof state === 'string' ? state : JSON.stringify(state),
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        FAKE_AWS_LOG: log,
        FAKE_AWS_RESPONSES: join(dir, 'responses.json'),
      },
    });
  };
  const operations = () =>
    [
      ...new Set(
        readFileSync(log, 'utf8')
          .trim()
          .split('\n')
          .map((call) => call.split(' ').slice(0, 2).join(' ')),
      ),
    ].toSorted();
  const calls = () => readFileSync(log, 'utf8').trim().split('\n');
  return { terraformDir, verify, operations, calls };
};

const readOnlyOperations = [
  'lambda get-function-configuration',
  'lambda get-alias',
  'ecr describe-images',
  'bedrock-agentcore-control get-agent-runtime',
  'ecs describe-services',
  'ecs describe-task-definition',
  'ecs list-tasks',
  'ecs describe-tasks',
].toSorted();

test('deployment check passes when AWS runs exactly what this run built', (t) => {
  const { verify, operations } = deployment(t);

  const result = verify(appliedState(), matchingAws());

  assert.equal(result.status, 0, result.stderr);
  assert.match(
    result.stdout,
    /Deployed code matches this build: 2 Lambda functions, 1 aliases, 2 pushed images, the AgentCore runtime and the Yjs service\./,
  );
  assert.deepEqual(operations(), readOnlyOperations);
});

test('deployment check reports its progress on stderr and keeps stdout to the result', (t) => {
  const { verify } = deployment(t);

  const result = verify(appliedState(), matchingAws());

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stderr.trim().split('\n'), [
    'Checking 2 Lambda functions, 1 aliases, 2 pushed images, the AgentCore runtime and the Yjs service...',
    '  Lambda functions: 2 of 2 checked',
    '  Lambda aliases: 1 of 1 checked',
    '  Pushed images: 2 of 2 checked',
    '  AgentCore runtime: checked',
    '  Yjs ECS service: checked',
  ]);
  assert.equal(result.stdout.trim().split('\n').length, 1);
});

test('deployment check fails when AWS runs other code than Terraform deployed', (t) => {
  const { verify } = deployment(t);
  const responses = matchingAws();
  responses['lambda get-function-configuration --function-name aidlc-workflows-dev'] = {
    CodeSha256: oldCode,
  };

  const result = verify(appliedState(), responses);

  assert.equal(result.status, 1);
  assert.ok(
    result.stderr.includes(
      `${workflowsAddress}: AWS runs other code than Terraform deployed: expected ${workflowsCode}, actual ${oldCode}`,
    ),
    result.stderr,
  );
  assert.match(result.stderr, /Deployment check failed: 1 problem\(s\) in 2 Lambda functions/);
});

test('deployment check fails when the apply kept the old code of a rebuilt package', (t) => {
  const { terraformDir, verify } = deployment(t);
  // A fresh checkout had no package at plan time: Terraform kept the old hash,
  // AWS kept the old code, and the package built during the apply never shipped.
  // The package is named after the files it ships (it has a manifest record),
  // so other bytes mean other code.
  writeFileSync(join(terraformDir, 'builds/workflows.manifest.json'), '{}');
  const state = appliedState();
  state.values.root_module.child_modules[0].resources[0].values.source_code_hash = oldCode;
  const responses = matchingAws();
  responses['lambda get-function-configuration --function-name aidlc-workflows-dev'] = {
    CodeSha256: oldCode,
  };

  const result = verify(state, responses);

  assert.equal(result.status, 1);
  assert.ok(
    result.stderr.includes(
      `${workflowsAddress}: the package this run built (builds/workflows.zip) was not deployed: expected ${workflowsCode}, actual ${oldCode}`,
    ),
    result.stderr,
  );
});

test('deployment check passes, with a warning, when a new checkout rebuilt an input-named package', (t) => {
  const { verify } = deployment(t);
  // Package names that hash their inputs do not change on a new checkout, and
  // the module rebuilds the missing zip during the apply with new file times:
  // other bytes for identical code. Terraform keeps the old hash, which AWS
  // runs. Without a content name, that cannot be told from a missed deployment.
  const state = appliedState();
  state.values.root_module.child_modules[0].resources[0].values.source_code_hash = oldCode;
  const responses = matchingAws();
  responses['lambda get-function-configuration --function-name aidlc-workflows-dev'] = {
    CodeSha256: oldCode,
  };

  const result = verify(state, responses);

  assert.equal(result.status, 0, result.stderr);
  assert.match(
    result.stdout,
    /Warning: 1 Lambda packages were rebuilt here with other bytes than the deployed ones, under names that do not follow their content/,
  );
  assert.match(result.stdout, /Deployed code matches this build: 2 Lambda functions/);
});

test('deployment check fails when an alias points to a version with old code', (t) => {
  const { verify } = deployment(t);
  const responses = matchingAws();
  responses['lambda get-alias --function-name aidlc-v2-orchestrator-dev --name live'] = {
    FunctionVersion: '11',
  };
  responses[
    'lambda get-function-configuration --function-name aidlc-v2-orchestrator-dev --qualifier 11'
  ] = {
    CodeSha256: oldCode,
  };

  const result = verify(appliedState(), responses);

  assert.equal(result.status, 1);
  assert.ok(
    result.stderr.includes(
      `${aliasAddress}: alias live points to version 11, which runs other code: expected ${orchestratorCode}, actual ${oldCode}`,
    ),
    result.stderr,
  );
});

test('deployment check fails when the AgentCore runtime runs another image digest', (t) => {
  const { verify } = deployment(t);
  const responses = matchingAws();
  responses[
    'bedrock-agentcore-control get-agent-runtime --agent-runtime-id aidlc_agentcore_dev-AbCdEfGhIj'
  ] = {
    agentRuntimeArtifact: {
      containerConfiguration: { containerUri: `${registry}/aidlc-agentcore-dev@sha256:old` },
    },
  };

  const result = verify(appliedState(), responses);

  assert.equal(result.status, 1);
  assert.ok(
    result.stderr.includes(
      `AgentCore runtime aidlc_agentcore_dev-AbCdEfGhIj: runs another image than ${masked(agentcoreImage)}: expected ${agentcoreDigest}, actual sha256:old`,
    ),
    result.stderr,
  );
});

test('deployment check fails when the ECR tag no longer holds the pushed image', (t) => {
  const { verify } = deployment(t);
  const responses = matchingAws();
  responses[
    'ecr describe-images --repository-name aidlc-yjs-server-dev --image-ids imageTag=0f1e2d3c4b5a6978'
  ] = {
    imageDetails: [{ imageDigest: 'sha256:moved' }],
  };
  responses[`ecs describe-tasks --cluster ${cluster} --tasks task-new task-old`] = {
    tasks: [runningTask('sha256:moved')],
  };

  const result = verify(appliedState(), responses);

  assert.equal(result.status, 1);
  assert.ok(
    result.stderr.includes(
      `ECR tag ${masked(yjsImage)} no longer holds the pushed image: expected ${yjsDigest}, actual sha256:moved`,
    ),
    result.stderr,
  );
});

test('deployment check fails when a running Yjs task has another image digest', (t) => {
  const { verify } = deployment(t);
  const responses = matchingAws();
  responses[`ecs describe-tasks --cluster ${cluster} --tasks task-new task-old`] = {
    tasks: [runningTask('sha256:other')],
  };

  const result = verify(appliedState(), responses);

  assert.equal(result.status, 1);
  assert.ok(
    result.stderr.includes(
      `ECS service aidlc-yjs-server: a running task has another image than ${masked(yjsImage)}: expected ${yjsDigest}, actual sha256:other`,
    ),
    result.stderr,
  );
});

test('deployment check fails when the Yjs service runs another task definition image', (t) => {
  const { verify } = deployment(t);
  const responses = matchingAws();
  responses[`ecs describe-task-definition --task-definition ${taskDefinition}`] = {
    taskDefinition: {
      containerDefinitions: [{ name: 'yjs-server', image: `${registry}/aidlc-yjs-server-dev:old` }],
    },
  };

  const result = verify(appliedState(), responses);

  assert.equal(result.status, 1);
  assert.ok(
    result.stderr.includes(
      masked(
        `ECS service aidlc-yjs-server: task definition ${taskDefinition} runs ${registry}/aidlc-yjs-server-dev:old, expected ${yjsImage}`,
      ),
    ),
    result.stderr,
  );
});

test('deployment check compares AWS with the state when a local package is missing', (t) => {
  const { terraformDir, verify } = deployment(t);
  rmSync(join(terraformDir, 'builds/workflows.zip'));

  const result = verify(appliedState(), matchingAws());

  assert.equal(result.status, 0, result.stderr);
  assert.match(
    result.stdout,
    /1 Lambda functions have no local package here; compared AWS with the Terraform state only\./,
  );
});

test('deployment check still compares AWS with the state when a local package is missing', (t) => {
  const { terraformDir, verify } = deployment(t);
  rmSync(join(terraformDir, 'builds/workflows.zip'));
  const responses = matchingAws();
  responses['lambda get-function-configuration --function-name aidlc-workflows-dev'] = {
    CodeSha256: oldCode,
  };

  const result = verify(appliedState(), responses);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /AWS runs other code than Terraform deployed/);
});

test('deployment check fails closed when AWS denies a read', (t) => {
  const { verify } = deployment(t);
  const responses = matchingAws();
  delete responses[
    'bedrock-agentcore-control get-agent-runtime --agent-runtime-id aidlc_agentcore_dev-AbCdEfGhIj'
  ];

  const result = verify(appliedState(), responses);

  assert.equal(result.status, 1);
  assert.match(
    result.stderr,
    /AgentCore runtime: could not be checked: An error occurred \(AccessDeniedException\)/,
  );
});

test('deployment check fails when stdin holds no Terraform state', (t) => {
  const { verify } = deployment(t);

  const result = verify('', matchingAws());

  assert.equal(result.status, 1);
  assert.match(result.stderr, /Deployment check failed: no Terraform state on stdin/);
});

test('deployment check fails when the state has no Lambda functions', (t) => {
  const { verify } = deployment(t);
  const state = appliedState();
  state.values.root_module.child_modules[0].resources = [];

  const result = verify(state, matchingAws());

  assert.equal(result.status, 1);
  assert.match(
    result.stderr,
    /Deployment check failed: the Terraform state has no Lambda functions/,
  );
});

const describeTasksCall = (arns) =>
  `ecs describe-tasks --cluster ${cluster} --tasks ${arns.join(' ')}`;
const listTasksCall = `ecs list-tasks --cluster ${cluster} --service-name aidlc-yjs-server --desired-status RUNNING`;

test('deployment check ignores ECS-managed sidecars, which report no image digest', (t) => {
  const { verify } = deployment(t);
  const responses = matchingAws();
  responses[describeTasksCall(['task-new', 'task-old'])] = {
    tasks: [runningTask(yjsDigest, { name: 'aws-guardduty-agent-AbCdEf' })],
  };

  const result = verify(appliedState(), responses);

  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /not compared/);
});

test('deployment check does not compare Yjs tasks that are still starting', (t) => {
  const { verify } = deployment(t);
  const responses = matchingAws();
  responses[describeTasksCall(['task-new', 'task-old'])] = {
    tasks: [
      runningTask(yjsDigest),
      {
        taskDefinitionArn: taskDefinition,
        lastStatus: 'PROVISIONING',
        containers: [{ name: 'yjs-server', imageDigest: 'sha256:not-resolved-yet' }],
      },
    ],
  };

  const result = verify(appliedState(), responses);

  assert.equal(result.status, 0, result.stderr);
  assert.match(
    result.stdout,
    /Yjs service: not compared: 1 task\(s\) still starting, 0 running container\(s\) without an image digest\./,
  );
});

test('deployment check skips a running Yjs container that reports no image digest yet', (t) => {
  const { verify } = deployment(t);
  const responses = matchingAws();
  responses[describeTasksCall(['task-new', 'task-old'])] = {
    tasks: [runningTask(yjsDigest), runningTask(undefined)],
  };

  const result = verify(appliedState(), responses);

  assert.equal(result.status, 0, result.stderr);
  assert.match(
    result.stdout,
    /Yjs service: not compared: 0 task\(s\) still starting, 1 running container\(s\) without an image digest\./,
  );
});

test('deployment check reads every Yjs task beyond the first 100', (t) => {
  const { verify } = deployment(t);
  const taskArns = Array.from({ length: 101 }, (_, index) => `task-${index}`);
  const responses = matchingAws();
  responses[listTasksCall] = { taskArns };
  responses[describeTasksCall(taskArns.slice(0, 100))] = { tasks: [runningTask(yjsDigest)] };
  responses[describeTasksCall(taskArns.slice(100))] = { tasks: [runningTask('sha256:other')] };

  const result = verify(appliedState(), responses);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /a running task has another image .*actual sha256:other/);
});

test('deployment check prints no account ID', (t) => {
  const { verify } = deployment(t);
  const responses = matchingAws();
  responses[`ecs describe-services --cluster ${cluster} --services aidlc-yjs-server`] = {
    error:
      'An error occurred (AccessDeniedException) when calling the DescribeServices operation: User: arn:aws:sts::111122223333:assumed-role/deploy/session is not authorized to perform: ecs:DescribeServices\n',
  };

  const result = verify(appliedState(), responses);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /User: arn:aws:sts::<account>:assumed-role\/deploy\/session/);
  assert.doesNotMatch(result.stderr, /111122223333/);
});

test('deployment check reports the error line of an AWS CLI that prints its usage first', (t) => {
  const { verify } = deployment(t);
  const responses = matchingAws();
  responses[
    'bedrock-agentcore-control get-agent-runtime --agent-runtime-id aidlc_agentcore_dev-AbCdEfGhIj'
  ] = {
    error:
      'usage: aws [options] <command> <subcommand> [<subcommand> ...] [parameters]\nTo see help text, you can run:\n\n  aws help\n\naws: error: argument command: Invalid choice, valid choices are:\n',
  };

  const result = verify(appliedState(), responses);

  assert.equal(result.status, 1);
  assert.match(
    result.stderr,
    /AgentCore runtime: could not be checked: aws: error: argument command: Invalid choice/,
  );
});

test('deployment check names the ECR tag it cannot find', (t) => {
  const { verify } = deployment(t);
  const responses = matchingAws();
  responses[
    'ecr describe-images --repository-name aidlc-agentcore-dev --image-ids imageTag=a1b2c3d4e5f60718'
  ] = { imageDetails: [] };

  const result = verify(appliedState(), responses);

  assert.equal(result.status, 1);
  assert.match(
    result.stderr,
    /could not be checked: ECR tag a1b2c3d4e5f60718 not found in aidlc-agentcore-dev/,
  );
});

test('deployment check fails closed when AWS throttles a read past its retries', (t) => {
  const { verify } = deployment(t);
  const responses = matchingAws();
  responses['lambda get-function-configuration --function-name aidlc-workflows-dev'] = {
    error:
      'An error occurred (ThrottlingException) when calling the GetFunctionConfiguration operation (reached max retries: 2): Rate exceeded\n',
  };

  const result = verify(appliedState(), responses);

  assert.equal(result.status, 1);
  assert.ok(
    result.stderr.includes(
      `${workflowsAddress}: could not be checked: An error occurred (ThrottlingException)`,
    ),
    result.stderr,
  );
});

test('deployment check fails when a function was deleted outside Terraform', (t) => {
  const { verify } = deployment(t);
  const responses = matchingAws();
  responses['lambda get-function-configuration --function-name aidlc-workflows-dev'] = {
    error:
      'An error occurred (ResourceNotFoundException) when calling the GetFunctionConfiguration operation: Function not found: aidlc-workflows-dev\n',
  };

  const result = verify(appliedState(), responses);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /could not be checked: .*ResourceNotFoundException/);
});

test('deployment check reads an alias that points to $LATEST', (t) => {
  const { verify } = deployment(t);
  const responses = matchingAws();
  responses['lambda get-alias --function-name aidlc-v2-orchestrator-dev --name live'] = {
    FunctionVersion: '$LATEST',
  };
  responses[
    'lambda get-function-configuration --function-name aidlc-v2-orchestrator-dev --qualifier $LATEST'
  ] = { CodeSha256: orchestratorCode };

  const result = verify(appliedState(), responses);

  assert.equal(result.status, 0, result.stderr);
});

// A state with `count` more functions than one batch of parallel calls holds,
// and AWS answers in which only the last one runs old code.
const stateWithExtraFunctions = (count) => {
  const state = appliedState();
  const responses = matchingAws();
  const names = Array.from({ length: count }, (_, index) => `aidlc-extra-${index}-dev`);
  const extra = names.map((name) =>
    lambda(`module.lambda.module.${name}.aws_lambda_function.this[0]`, name, null, workflowsCode),
  );
  state.values.root_module.child_modules[0].resources.push(...extra);
  for (const name of names) {
    responses[`lambda get-function-configuration --function-name ${name}`] = {
      CodeSha256: workflowsCode,
    };
  }
  responses[`lambda get-function-configuration --function-name ${names.at(-1)}`] = {
    CodeSha256: oldCode,
  };
  return { state, responses, lastAddress: extra.at(-1).address };
};

test('deployment check compares every function beyond the first batch', (t) => {
  const { verify } = deployment(t);
  const { state, responses, lastAddress } = stateWithExtraFunctions(10);

  const result = verify(state, responses);

  assert.equal(result.status, 1);
  assert.ok(
    result.stderr.includes(`${lastAddress}: AWS runs other code than Terraform deployed`),
    result.stderr,
  );
  assert.match(result.stderr, /1 problem\(s\) in 12 Lambda functions/);
});
