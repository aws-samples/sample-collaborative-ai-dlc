#!/usr/bin/env node
// Read-only check that runs after `terraform apply`: AWS must run the Lambda
// code and the container images this deployment built. Terraform cannot see
// every gap on its own. A fresh checkout can keep a function's old code while
// the apply reports success, and a code change made outside Terraform never
// shows up in a plan. This script reports each difference and exits 1; it
// never changes anything.
//
// Input: `terraform show -json` of the applied state, on stdin. Run it from
// the Terraform directory, where the state's relative package paths resolve.
// It calls only lambda get-function-configuration and get-alias, ecr
// describe-images, ecs describe-services, describe-task-definition, list-tasks
// and describe-tasks, and bedrock-agentcore-control get-agent-runtime.
// `lambda get-function` is avoided on purpose: it returns a code download URL.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const PARALLEL_CALLS = 8;
const TASKS_PER_DESCRIBE = 100;
const HELP = 'See "Check the deployed code" in docs/getting-started/setup.md.';

function isAwsErrorLine(line) {
  return line.startsWith('aws:') || line.startsWith('An error occurred');
}

// Older AWS CLI v2 releases print the usage text before the error line.
function awsErrorLine(stderr) {
  const lines = String(stderr ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  return lines.find(isAwsErrorLine) ?? lines.at(-1);
}

async function aws(args) {
  let stdout;
  try {
    ({ stdout } = await execFileAsync('aws', [...args, '--output', 'json'], {
      maxBuffer: 16 * 1024 * 1024,
    }));
  } catch (error) {
    throw new Error(awsErrorLine(error.stderr) || error.message, { cause: error });
  }
  return JSON.parse(stdout);
}

// The output lands in public CI logs too, and ARNs and ECR hosts carry the
// account ID.
function withoutAccountId(text) {
  return text.replace(/\b\d{12}\b/g, '<account>');
}

function readState() {
  const input = readFileSync(0, 'utf8').trim();
  const state = input ? JSON.parse(input) : {};
  if (!state.values?.root_module) throw new Error('no Terraform state on stdin');
  return state;
}

function managedResources(module) {
  const own = (module.resources ?? []).filter((resource) => resource.mode === 'managed');
  return own.concat(...(module.child_modules ?? []).map(managedResources));
}

function outputValue(state, name) {
  const output = state.values.outputs?.[name];
  if (!output?.value) throw new Error(`output ${name} is missing from the Terraform state`);
  return output.value;
}

function fileCodeSha256(path) {
  return createHash('sha256').update(readFileSync(path)).digest('base64');
}

function hasLocalPackage(lambda) {
  return Boolean(lambda.values.filename) && existsSync(lambda.values.filename);
}

// A package named after the files it ships has a manifest record next to its
// zip (builds/<content>.manifest.json). Only for such a package does a zip
// with other bytes mean other code: a package named after its inputs can be
// rebuilt with new file times under the same name for identical code, as on
// every new checkout.
function isContentNamed(filename) {
  return existsSync(filename.replace(/\.zip$/, '.manifest.json'));
}

// Functions whose local package has other bytes than the deployed one, but
// whose name does not follow its content, so a rebuild cannot be told apart
// from a missed deployment.
const rebuiltUnderInputName = [];

async function deployedCodeSha256(functionName, qualifier) {
  const args = ['lambda', 'get-function-configuration', '--function-name', functionName];
  if (qualifier) args.push('--qualifier', qualifier);
  return (await aws(args)).CodeSha256;
}

async function checkFunction(lambda) {
  const { address, values } = lambda;
  const problems = [];
  const deployed = await deployedCodeSha256(values.function_name);
  if (deployed !== values.source_code_hash) {
    problems.push(
      `${address}: AWS runs other code than Terraform deployed: expected ${values.source_code_hash}, actual ${deployed}`,
    );
  }
  if (hasLocalPackage(lambda)) {
    const built = fileCodeSha256(values.filename);
    if (built !== values.source_code_hash && !isContentNamed(values.filename)) {
      rebuiltUnderInputName.push(address);
    } else if (built !== values.source_code_hash) {
      problems.push(
        `${address}: the package this run built (${values.filename}) was not deployed: expected ${built}, actual ${values.source_code_hash}`,
      );
    }
  }
  return problems;
}

async function checkAlias(alias, expectedCode) {
  const { address, values } = alias;
  const expected = expectedCode.get(values.function_name);
  if (!expected) return [`${address}: its function ${values.function_name} is not in the state`];
  const live = await aws([
    'lambda',
    'get-alias',
    '--function-name',
    values.function_name,
    '--name',
    values.name,
  ]);
  const deployed = await deployedCodeSha256(values.function_name, live.FunctionVersion);
  if (deployed === expected) return [];
  return [
    `${address}: alias ${values.name} points to version ${live.FunctionVersion}, which runs other code: expected ${expected}, actual ${deployed}`,
  ];
}

// A function is referenced by name or by ARN; both lead to the state's hash.
function expectedCodeByFunction(lambdas) {
  const expected = new Map();
  for (const { values } of lambdas) {
    expected.set(values.function_name, values.source_code_hash);
    expected.set(values.arn, values.source_code_hash);
  }
  return expected;
}

// "<registry>/<repository>:<tag>"; the registry host has no port.
function splitTaggedUri(uri) {
  const path = uri.slice(uri.indexOf('/') + 1);
  const tagStart = path.lastIndexOf(':');
  return { repository: path.slice(0, tagStart), tag: path.slice(tagStart + 1) };
}

async function ecrDigest(uri) {
  const { repository, tag } = splitTaggedUri(uri);
  const images = await aws([
    'ecr',
    'describe-images',
    '--repository-name',
    repository,
    '--image-ids',
    `imageTag=${tag}`,
  ]);
  if (!images.imageDetails?.length) throw new Error(`ECR tag ${tag} not found in ${repository}`);
  return images.imageDetails[0].imageDigest;
}

async function expectedImageDigest(uri) {
  return uri.includes('@') ? uri.slice(uri.indexOf('@') + 1) : ecrDigest(uri);
}

async function checkPushedImage(image) {
  const { address, values } = image;
  const current = await ecrDigest(values.name);
  if (current === values.sha256_digest) return [];
  return [
    `${address}: ECR tag ${values.name} no longer holds the pushed image: expected ${values.sha256_digest}, actual ${current}`,
  ];
}

async function checkAgentCoreRuntime(state) {
  const imageUri = outputValue(state, 'agentcore_image_uri');
  const runtimeId = outputValue(state, 'agentcore_runtime_arn').split('/').pop();
  const expected = await expectedImageDigest(imageUri);
  const runtime = await aws([
    'bedrock-agentcore-control',
    'get-agent-runtime',
    '--agent-runtime-id',
    runtimeId,
  ]);
  const containerUri = runtime.agentRuntimeArtifact.containerConfiguration.containerUri;
  const deployed = containerUri.slice(containerUri.indexOf('@') + 1);
  if (deployed === expected) return [];
  return [
    `AgentCore runtime ${runtimeId}: runs another image than ${imageUri}: expected ${expected}, actual ${deployed}`,
  ];
}

async function currentDefinitionTasks(cluster, service, taskDefinitionArn) {
  const listed = await aws([
    'ecs',
    'list-tasks',
    '--cluster',
    cluster,
    '--service-name',
    service,
    '--desired-status',
    'RUNNING',
  ]);
  const tasks = [];
  for (let start = 0; start < listed.taskArns.length; start += TASKS_PER_DESCRIBE) {
    const batch = listed.taskArns.slice(start, start + TASKS_PER_DESCRIBE);
    const described = await aws([
      'ecs',
      'describe-tasks',
      '--cluster',
      cluster,
      '--tasks',
      ...batch,
    ]);
    tasks.push(...described.tasks);
  }
  return tasks.filter((task) => task.taskDefinitionArn === taskDefinitionArn);
}

// ECS reports an image digest only once a task runs, and never for the
// sidecars it adds itself (the GuardDuty agent, the Service Connect proxy).
// So only the service's own containers of running tasks are compared.
function comparableContainers(tasks, containerNames) {
  const running = tasks.filter((task) => task.lastStatus === 'RUNNING');
  const own = running.flatMap((task) =>
    task.containers.filter((container) => containerNames.includes(container.name)),
  );
  const compared = own.filter((container) => container.imageDigest);
  return {
    compared,
    starting: tasks.length - running.length,
    withoutDigest: own.length - compared.length,
  };
}

async function yjsTaskDefinition(cluster, service) {
  const services = await aws([
    'ecs',
    'describe-services',
    '--cluster',
    cluster,
    '--services',
    service,
  ]);
  if (services.services.length === 0) return undefined;
  const arn = services.services[0].taskDefinition;
  const definition = await aws(['ecs', 'describe-task-definition', '--task-definition', arn]);
  return { arn, containers: definition.taskDefinition.containerDefinitions };
}

async function checkYjsService(state) {
  const cluster = outputValue(state, 'ecs_cluster_name');
  const service = outputValue(state, 'yjs_ecs_service_name');
  const imageUri = outputValue(state, 'yjs_image_uri');
  const expected = await expectedImageDigest(imageUri);
  const definition = await yjsTaskDefinition(cluster, service);
  if (!definition) return [`ECS service ${service}: not found in ${cluster}`];
  const own = definition.containers.filter((container) => container.image === imageUri);
  if (own.length === 0) {
    const images = definition.containers.map((container) => container.image).join(', ');
    return [
      `ECS service ${service}: task definition ${definition.arn} runs ${images}, expected ${imageUri}`,
    ];
  }
  const tasks = await currentDefinitionTasks(cluster, service, definition.arn);
  const names = own.map((container) => container.name);
  const { compared, starting, withoutDigest } = comparableContainers(tasks, names);
  if (starting + withoutDigest > 0) {
    console.log(
      `Yjs service: not compared: ${starting} task(s) still starting, ${withoutDigest} running container(s) without an image digest.`,
    );
  }
  return compared
    .filter((container) => container.imageDigest !== expected)
    .map(
      (container) =>
        `ECS service ${service}: a running task has another image than ${imageUri}: expected ${expected}, actual ${container.imageDigest}`,
    );
}

// The check takes half a minute on a deployed stack, so it reports each
// finished batch. Progress goes to stderr: stdout keeps the one result line.
function progress(text) {
  console.error(`  ${text}`);
}

// An AWS error (access denied, not found) fails the check instead of hiding it.
async function guarded(label, check) {
  try {
    return await check();
  } catch (error) {
    return [`${label}: could not be checked: ${error.message}`];
  }
}

async function checkInBatches(label, items, check) {
  const problems = [];
  for (let start = 0; start < items.length; start += PARALLEL_CALLS) {
    const batch = items.slice(start, start + PARALLEL_CALLS);
    problems.push(
      ...(await Promise.all(batch.map((item) => guarded(item.address, () => check(item))))).flat(),
    );
    progress(`${label}: ${start + batch.length} of ${items.length} checked`);
  }
  return problems;
}

async function checkOne(label, check) {
  const problems = await guarded(label, check);
  progress(`${label}: checked`);
  return problems;
}

async function verify(state) {
  const resources = managedResources(state.values.root_module);
  const lambdas = resources.filter((resource) => resource.type === 'aws_lambda_function');
  if (lambdas.length === 0) throw new Error('the Terraform state has no Lambda functions');
  const aliases = resources.filter((resource) => resource.type === 'aws_lambda_alias');
  const pushedImages = resources.filter((resource) => resource.type === 'docker_registry_image');
  const expectedCode = expectedCodeByFunction(lambdas);
  const scope = `${lambdas.length} Lambda functions, ${aliases.length} aliases, ${pushedImages.length} pushed images, the AgentCore runtime and the Yjs service`;
  progress(`Checking ${scope}...`);
  const problems = [
    ...(await checkInBatches('Lambda functions', lambdas, checkFunction)),
    ...(await checkInBatches('Lambda aliases', aliases, (alias) =>
      checkAlias(alias, expectedCode),
    )),
    ...(await checkInBatches('Pushed images', pushedImages, checkPushedImage)),
    ...(await checkOne('AgentCore runtime', () => checkAgentCoreRuntime(state))),
    ...(await checkOne('Yjs ECS service', () => checkYjsService(state))),
  ];
  const withoutPackage = lambdas.filter((lambda) => !hasLocalPackage(lambda)).length;
  return { problems, scope, withoutPackage, rebuilt: rebuiltUnderInputName.length };
}

async function main() {
  const { problems, scope, withoutPackage, rebuilt } = await verify(readState());
  if (withoutPackage > 0) {
    console.log(
      `${withoutPackage} Lambda functions have no local package here; compared AWS with the Terraform state only.`,
    );
  }
  if (rebuilt > 0) {
    console.log(
      `Warning: ${rebuilt} Lambda packages were rebuilt here with other bytes than the deployed ones, ` +
        'under names that do not follow their content; compared AWS with the Terraform state only for them. ' +
        'A rebuild of identical code (a new checkout) cannot be told apart from a missed deployment ' +
        'until packages are named by their content.',
    );
  }
  if (problems.length === 0) {
    console.log(`Deployed code matches this build: ${scope}.`);
    return;
  }
  for (const problem of problems) console.error(`  ${withoutAccountId(problem)}`);
  console.error(
    `Deployment check failed: ${problems.length} problem(s) in ${scope}. Nothing was changed. ${HELP}`,
  );
  process.exitCode = 1;
}

main().catch((error) => {
  console.error(`Deployment check failed: ${withoutAccountId(error.message)}. ${HELP}`);
  process.exitCode = 1;
});
