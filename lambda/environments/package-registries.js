// Admin API of package registries (internal npm, Maven and Python registries).
//
//   /environments/settings/registries              list, create
//   /environments/settings/registries/test         test the values of a form
//   /environments/settings/registries/{id}         read, change, delete
//   /environments/settings/registries/{id}/test    test a saved definition
//   /environments/{environmentId}/registries       the selection of an environment
//
// Every route requires a platform administrator, checked before anything is
// read, written or probed. The one exception is the GET of a published
// environment's selection, which gives other signed-in users the name and the
// tool family of each registry and nothing else.
//
// A definition is saved only when the test of exactly its connection values
// passed in this call, or when the administrator confirms "Save anyway".

import { QueryCommand } from '@aws-sdk/lib-dynamodb';
import { requirePlatformAdmin } from '../shared/authz.js';
import { STANDARD_ENVIRONMENT_ID } from '../shared/environment-default.js';
import {
  MAX_REGISTRIES,
  MAX_REGISTRIES_PER_ENVIRONMENT,
  NOT_RUN_REASON,
  TEST_CATEGORY,
  compareRegistries,
  connectionDigest,
  describeCaCertificates,
  describeTestResult,
  findRegistryConflicts,
  hasRecentPass,
  nextVerification,
  overrideHolds,
  registryAdminView,
  registryError,
  registryHost,
  registryNameKey,
  registryPublicView,
  sandboxBlocksHost,
  testCouldNotRun,
  testPassed,
  validateRegistryInput,
} from '../shared/package-registries.js';
import { readSandboxSettings } from '../shared/sandbox-settings.js';
import { ACTIVE_EXECUTIONS_INDEX_PK } from '../shared/v2-process-keys.js';
import { parseBody } from './request.js';

const TEST_FAILED = 'PACKAGE_REGISTRY_TEST_FAILED';
// The fields a connection test uses. A form can be tested before its name,
// mode and scopes are filled in.
const CONNECTION_FIELDS = new Set([
  'family',
  'url',
  'auth.kind',
  'auth.username',
  'auth.password',
  'auth.token',
  'caPem',
]);

const sameList = (a = [], b = []) => a.length === b.length && a.every((v, i) => v === b[i]);

const usesSecret = (definition) => (definition.auth?.kind ?? 'none') !== 'none';

// A tester that gives no answer for a registry did not run its test.
const resultOf = (results, key) =>
  results?.get(key) ?? {
    category: TEST_CATEGORY.NOT_RUN,
    reason: NOT_RUN_REASON.RUNTIME_UNAVAILABLE,
  };

/** Reads of the process table the registry API needs: both are optional context. */
export const createProcessReads = ({ ddb, tableName = () => process.env.V2_PROCESS_TABLE }) => ({
  readSandbox: () => readSandboxSettings({ ddb, tableName: tableName() }),
  // The index holds only executions that are created, running or waiting.
  listActiveExecutions: async () => {
    if (!tableName()) throw new Error('Running intents require the process table');
    const items = [];
    let ExclusiveStartKey;
    do {
      const page = await ddb.send(
        new QueryCommand({
          TableName: tableName(),
          IndexName: 'GSI3',
          KeyConditionExpression: 'GSI3PK = :pk',
          ExpressionAttributeValues: { ':pk': ACTIVE_EXECUTIONS_INDEX_PK },
          ProjectionExpression: 'packageRegistries',
          ExclusiveStartKey,
        }),
      );
      items.push(...(page.Items ?? []));
      ExclusiveStartKey = page.LastEvaluatedKey;
    } while (ExclusiveStartKey);
    return items;
  },
});

const deny = (event, response) => {
  const denied = requirePlatformAdmin(event);
  return denied ? response(denied.statusCode, { error: denied.error, code: denied.code }) : null;
};

const sandboxWarning = (sandbox, url) => {
  const host = registryHost(url);
  if (!sandboxBlocksHost(sandbox, host)) return null;
  return {
    host,
    message: `Agent sandboxing is on with a strict allowlist that does not contain ${host}. Agents cannot reach this registry until ${host} is added to the allowed domains (network.allowedDomains) of the sandbox configuration under Admin, Agent sandboxing.`,
  };
};

const environmentNames = (list = []) =>
  list.map(({ environmentId, name }) => ({ environmentId, name }));

const invalid = (response, issues) =>
  response(400, {
    error: 'The registry definition is not valid',
    code: 'VALIDATION_ERROR',
    issues,
  });

export const createRegistryApi = ({
  environmentStore,
  registryStore,
  tester,
  readSandbox,
  listActiveExecutions,
  logger,
  now = Date.now,
}) => {
  const timestamp = () => new Date(now()).toISOString();

  const audit = (message, definition, actor, extra = {}) =>
    logger?.info(message, {
      registryId: definition.registryId ?? null,
      registryName: definition.name,
      actor,
      ...extra,
    });

  // The sandbox policy is context for a warning. When it cannot be read the
  // registry API still works, without the warning.
  const loadSandbox = async () => {
    try {
      return await readSandbox();
    } catch (error) {
      logger?.warn('Sandbox settings unavailable for the registry warning', { error });
      return null;
    }
  };

  const withWarning = (view, sandbox) => {
    const warning = sandboxWarning(sandbox, view.url);
    return warning ? { ...view, sandboxWarning: warning } : view;
  };

  // registryId -> the environments that select it. A retired environment
  // cannot be changed or used by a new intent, so it holds no definition.
  const selectingEnvironments = async () => {
    const byRegistry = new Map();
    for (const environment of await environmentStore.listEnvironments()) {
      if (environment.status === 'RETIRED') continue;
      for (const registryId of environment.registryIds ?? []) {
        const list = byRegistry.get(registryId) ?? [];
        list.push({
          environmentId: environment.environmentId,
          name: environment.name,
          registryIds: environment.registryIds,
        });
        byRegistry.set(registryId, list);
      }
    }
    return byRegistry;
  };

  // Null when the number cannot be read: it is advice in a dialog, never a gate.
  const runningIntents = async (registryId) => {
    try {
      const executions = await listActiveExecutions();
      return executions.filter((execution) =>
        (execution.packageRegistries ?? []).some((entry) => entry?.registryId === registryId),
      ).length;
    } catch (error) {
      logger?.warn('Running intents of a package registry could not be counted', { error });
      return null;
    }
  };

  const testFailed = (response, body) =>
    response(422, {
      error:
        'The connection test did not pass. Nothing was saved. Correct the values, or confirm "Save anyway".',
      code: TEST_FAILED,
      ...body,
    });

  // The stored secret of a definition for a test. A definition whose secret
  // cannot be read cannot be tested: the administrator has to enter it again.
  const storedSecret = async (definition) => {
    if (!usesSecret(definition) || definition.secretSet !== true) return null;
    try {
      return await registryStore.readSecret(definition);
    } catch (error) {
      logger?.error('Package registry secret could not be read', {
        registryId: definition.registryId,
        registryName: definition.name,
        errorName: error?.name ?? 'Error',
      });
      throw registryError(
        409,
        'PACKAGE_REGISTRY_SECRET_UNREADABLE',
        `The stored password or token of "${definition.name}" could not be read. Edit the registry and enter it again.`,
      );
    }
  };

  const runTest = async (entry, actor) => {
    const results = await tester.testRegistries([{ key: 'registry', ...entry }], { actor });
    return resultOf(results, 'registry');
  };

  const listRegistries = async ({ response }) => {
    const [definitions, selecting, sandbox] = await Promise.all([
      registryStore.listRegistries(),
      selectingEnvironments(),
      loadSandbox(),
    ]);
    return response(200, {
      registries: definitions.map((definition) => ({
        ...withWarning(registryAdminView(definition, { now: now() }), sandbox),
        environments: environmentNames(selecting.get(definition.registryId)),
      })),
      limits: { max: MAX_REGISTRIES, maxPerEnvironment: MAX_REGISTRIES_PER_ENVIRONMENT },
    });
  };

  const createRegistry = async ({ event, response, actor }) => {
    const body = parseBody(event);
    const { value, secret, issues } = validateRegistryInput(body);
    if (issues.length > 0) return invalid(response, issues);

    // Checked before the test so that a name or a limit problem does not cost
    // a test; the store enforces both again in the write.
    const existing = await registryStore.listRegistries();
    const duplicate = existing.find(
      (definition) => registryNameKey(definition.name) === registryNameKey(value.name),
    );
    if (duplicate) {
      return response(409, {
        error: `A registry named "${duplicate.name}" already exists. Names are unique without regard to upper and lower case.`,
        code: 'PACKAGE_REGISTRY_NAME_TAKEN',
        issues: [{ field: 'name', message: 'This name is already used by another registry' }],
      });
    }
    if (existing.length >= MAX_REGISTRIES) {
      return response(409, {
        error: `The platform can hold at most ${MAX_REGISTRIES} registries. Delete one that is no longer used.`,
        code: 'PACKAGE_REGISTRY_LIMIT_REACHED',
      });
    }

    const result = await runTest({ ...value, secret }, actor);
    const test = describeTestResult(result, value);
    const confirmed = !test.passed && body.saveAnyway === true;
    if (!test.passed && !confirmed) return testFailed(response, { test });

    const digest = connectionDigest({ ...value, secretVersion: secret === null ? 0 : 1 });
    const created = await registryStore.createRegistry({
      value,
      secret,
      verification: nextVerification(null, {
        digest,
        result,
        at: timestamp(),
        confirmedBy: confirmed ? actor : null,
      }),
      actor,
    });
    audit('Package registry created', created, actor, { category: test.category });
    if (confirmed) {
      audit('Package registry saved without a passed test', created, actor, {
        category: test.category,
      });
    }
    return response(201, {
      registry: withWarning(registryAdminView(created, { now: now() }), await loadSandbox()),
      test,
    });
  };

  const testForm = async ({ event, response, actor }) => {
    const body = parseBody(event);
    const existing = body.registryId ? await registryStore.getRegistry(body.registryId) : null;
    if (body.registryId && !existing) return response(404, { error: 'Registry not found' });
    const { value, secret, issues } = validateRegistryInput(body, { existing });
    const blocking = issues.filter((issue) => CONNECTION_FIELDS.has(issue.field));
    if (blocking.length > 0) return invalid(response, blocking);

    const result = await runTest(
      {
        ...value,
        name: value.name || '(unsaved)',
        secret: secret ?? (existing ? await storedSecret({ ...existing, auth: value.auth }) : null),
      },
      actor,
    );
    const warning = sandboxWarning(await loadSandbox(), value.url);
    return response(200, {
      test: describeTestResult(result, value),
      caCertificates: describeCaCertificates(value.caCertificates, now()),
      ...(warning ? { sandboxWarning: warning } : {}),
    });
  };

  const readRegistry = async ({ response, definition }) => {
    const [selecting, sandbox, running] = await Promise.all([
      selectingEnvironments(),
      loadSandbox(),
      runningIntents(definition.registryId),
    ]);
    return response(200, {
      registry: withWarning(
        registryAdminView(definition, { now: now(), includeCa: true }),
        sandbox,
      ),
      environments: environmentNames(selecting.get(definition.registryId)),
      runningIntents: running,
    });
  };

  // A change of mode or scopes must not create a conflict in an environment
  // that already selects the definition.
  const conflictsOfChange = async (existing, value) => {
    const found = [];
    const selecting = (await selectingEnvironments()).get(existing.registryId) ?? [];
    for (const environment of selecting) {
      const others = await registryStore.getRegistries(
        environment.registryIds.filter((id) => id !== existing.registryId),
      );
      const conflict = findRegistryConflicts([{ ...existing, ...value }, ...others]).find(
        ({ names }) => names.includes(value.name),
      );
      if (conflict) {
        const other = conflict.names.find((name) => name !== value.name);
        found.push({
          environmentId: environment.environmentId,
          environmentName: environment.name,
          registryName: other,
          message: `The environment "${environment.name}" also selects "${other}". ${conflict.message}`,
        });
      }
    }
    return found;
  };

  const updateRegistry = async ({ event, response, actor, definition }) => {
    const body = parseBody(event);
    if (body.revision !== definition.revision) {
      return response(409, {
        error: 'The definition changed since you opened it. Reload it and apply your change again.',
        code: 'PACKAGE_REGISTRY_CHANGED',
      });
    }
    const { value, secret, issues } = validateRegistryInput(body, { existing: definition });
    if (issues.length > 0) return invalid(response, issues);

    if (value.mode !== definition.mode || !sameList(value.scopes, definition.scopes ?? [])) {
      const conflicts = await conflictsOfChange(definition, value);
      if (conflicts.length > 0) {
        return response(409, {
          error: conflicts[0].message,
          code: 'PACKAGE_REGISTRY_CONFLICT',
          conflicts,
        });
      }
    }

    const secretVersion = secret === null ? definition.secretVersion : definition.secretVersion + 1;
    const digest = connectionDigest({ ...value, secretVersion });
    if (digest === connectionDigest(definition)) {
      // Name, mode or scopes only: no test, and the verification stays as it is.
      const updated = await registryStore.updateRegistry(definition, { value, actor });
      audit('Package registry changed', updated, actor);
      return response(200, { registry: registryAdminView(updated, { now: now() }) });
    }

    const result = await runTest(
      { ...value, secret: secret ?? (await storedSecret({ ...definition, auth: value.auth })) },
      actor,
    );
    const test = describeTestResult(result, value);
    const confirmed = !test.passed && body.saveAnyway === true;
    if (!test.passed && !confirmed) return testFailed(response, { test });

    const updated = await registryStore.updateRegistry(definition, {
      value,
      secret,
      verification: nextVerification(definition.verification, {
        digest,
        result,
        at: timestamp(),
        confirmedBy: confirmed ? actor : null,
      }),
      actor,
    });
    audit('Package registry changed', updated, actor, { category: test.category });
    if (confirmed) {
      audit('Package registry saved without a passed test', updated, actor, {
        category: test.category,
      });
    }
    return response(200, {
      registry: withWarning(registryAdminView(updated, { now: now() }), await loadSandbox()),
      test,
    });
  };

  const deleteRegistry = async ({ event, response, actor, definition }) => {
    const expected = event.queryStringParameters?.revision;
    if (expected !== undefined && Number(expected) !== definition.revision) {
      return response(409, {
        error: 'The definition changed since you opened it. Reload it and try again.',
        code: 'PACKAGE_REGISTRY_CHANGED',
      });
    }
    const environments = environmentNames(
      (await selectingEnvironments()).get(definition.registryId),
    );
    if (environments.length > 0) {
      return response(409, {
        error: `"${definition.name}" is selected by ${environments
          .map((environment) => `"${environment.name}"`)
          .join(', ')}. Remove it from the registry selection of these environments first.`,
        code: 'PACKAGE_REGISTRY_IN_USE',
        environments,
      });
    }
    await registryStore.deleteRegistry(definition);
    audit('Package registry deleted', definition, actor);
    return response(200, { deleted: true, registryId: definition.registryId });
  };

  const retestRegistry = async ({ response, actor, definition }) => {
    const result = await runTest({ ...definition, secret: await storedSecret(definition) }, actor);
    const test = describeTestResult(result, definition);
    let stored = definition;
    if (!testCouldNotRun(result)) {
      const recorded = await registryStore.recordVerification(
        definition,
        nextVerification(definition.verification, {
          digest: connectionDigest(definition),
          result,
          at: timestamp(),
        }),
      );
      // Null: the definition was edited or deleted while the test ran, so the
      // result belongs to values that are no longer stored.
      stored = recorded ?? (await registryStore.getRegistry(definition.registryId));
      if (!stored) return response(404, { error: 'Registry not found' });
    }
    return response(200, {
      registry: withWarning(registryAdminView(stored, { now: now() }), await loadSandbox()),
      test,
    });
  };

  /** Routes below `/environments/settings/registries`; `rest` is the path after it. */
  const handleRegistries = async ({ event, response, actor, rest }) => {
    const denied = deny(event, response);
    if (denied) return denied;
    const method = event.httpMethod;

    if (rest.length === 0) {
      if (method === 'GET') return await listRegistries({ response });
      if (method === 'POST') return await createRegistry({ event, response, actor });
      return response(405, { error: 'Method not allowed' });
    }
    if (rest.length === 1 && rest[0] === 'test') {
      if (method === 'POST') return await testForm({ event, response, actor });
      return response(405, { error: 'Method not allowed' });
    }
    if (rest.length > 2 || (rest.length === 2 && rest[1] !== 'test')) {
      return response(404, { error: 'Not found' });
    }
    const definition = await registryStore.getRegistry(rest[0]);
    if (!definition) return response(404, { error: 'Registry not found' });
    if (rest.length === 2) {
      if (method === 'POST') return await retestRegistry({ response, actor, definition });
      return response(405, { error: 'Method not allowed' });
    }
    if (method === 'GET') return await readRegistry({ response, definition });
    if (method === 'PUT') return await updateRegistry({ event, response, actor, definition });
    if (method === 'DELETE') return await deleteRegistry({ event, response, actor, definition });
    return response(405, { error: 'Method not allowed' });
  };

  // True when the image new intents of this environment run on can configure
  // registries. An environment without a published revision runs no intent yet.
  const runtimeSupports = async (environment) => {
    if (!environment.publishedRevisionId) return true;
    const revision = await environmentStore.getRevision(
      environment.environmentId,
      environment.publishedRevisionId,
    );
    return revision?.verification?.packageRegistries === true;
  };

  const readSelection = async ({ response, admin, environment }) => {
    const registryIds = Array.isArray(environment.registryIds) ? environment.registryIds : [];
    if (!admin) {
      if (!environment.publishedRevisionId || environment.status === 'RETIRED') {
        return response(404, { error: 'Environment not found' });
      }
      const definitions = await registryStore.getRegistries(registryIds);
      return response(200, {
        registries: definitions.toSorted(compareRegistries).map(registryPublicView),
      });
    }
    const [definitions, sandbox, runtimeSupported] = await Promise.all([
      registryStore.getRegistries(registryIds),
      loadSandbox(),
      runtimeSupports(environment),
    ]);
    const found = new Set(definitions.map((definition) => definition.registryId));
    return response(200, {
      registryIds,
      registries: definitions
        .toSorted(compareRegistries)
        .map((definition) => withWarning(registryAdminView(definition, { now: now() }), sandbox)),
      // Selected ids whose definition no longer exists: intents cannot start
      // until the selection is saved again.
      missingRegistryIds: registryIds.filter((id) => !found.has(id)),
      selectable: environment.environmentId !== STANDARD_ENVIRONMENT_ID,
      runtimeSupported,
      limit: MAX_REGISTRIES_PER_ENVIRONMENT,
    });
  };

  const saveSelection = async ({ event, response, actor, environment }) => {
    const { environmentId } = environment;
    if (environmentId === STANDARD_ENVIRONMENT_ID) {
      return response(409, {
        error:
          'The Standard environment cannot select package registries. Create a custom environment based on Standard to use one.',
        code: 'STANDARD_ENVIRONMENT',
      });
    }
    const body = parseBody(event);
    const registryIds = body.registryIds;
    if (
      !Array.isArray(registryIds) ||
      registryIds.some((id) => typeof id !== 'string' || id === '') ||
      new Set(registryIds).size !== registryIds.length
    ) {
      return response(400, {
        error: 'registryIds must be a list of distinct registry ids',
        code: 'VALIDATION_ERROR',
      });
    }
    if (registryIds.length > MAX_REGISTRIES_PER_ENVIRONMENT) {
      return response(400, {
        error: `An environment can select at most ${MAX_REGISTRIES_PER_ENVIRONMENT} registries.`,
        code: 'PACKAGE_REGISTRY_SELECTION_LIMIT',
      });
    }
    const definitions = await registryStore.getRegistries(registryIds);
    if (definitions.length !== registryIds.length) {
      return response(400, {
        error: 'A selected registry no longer exists. Reload the page and select again.',
        code: 'PACKAGE_REGISTRY_NOT_FOUND',
      });
    }
    const conflicts = findRegistryConflicts(definitions);
    if (conflicts.length > 0) {
      return response(409, {
        error: conflicts[0].message,
        code: 'PACKAGE_REGISTRY_CONFLICT',
        conflicts,
      });
    }
    if (registryIds.length > 0 && !(await runtimeSupports(environment))) {
      return response(409, {
        error:
          'The published image of this environment is too old to configure package registries. Rebuild the environment and publish the new revision, then select registries.',
        code: 'PACKAGE_REGISTRY_RUNTIME_TOO_OLD',
      });
    }

    // Every selected definition without a recent pass is tested, all in one
    // runtime invocation.
    const pending = definitions
      .map((definition) => ({ definition, digest: connectionDigest(definition) }))
      .filter(({ definition, digest }) => !hasRecentPass(definition.verification, digest, now()));
    const entries = [];
    for (const { definition } of pending) {
      entries.push({
        key: definition.registryId,
        ...definition,
        secret: await storedSecret(definition),
      });
    }
    const results = await tester.testRegistries(entries, { actor });
    const at = timestamp();
    const tests = pending.map(({ definition, digest }) => {
      const result = resultOf(results, definition.registryId);
      return {
        definition,
        digest,
        result,
        // An override that holds for these values was confirmed before.
        needsConfirmation: !testPassed(result) && !overrideHolds(definition.verification, digest),
      };
    });
    const confirmed = body.saveAnyway === true;
    for (const { definition, digest, result, needsConfirmation } of tests) {
      const confirmedBy = needsConfirmation && confirmed ? actor : null;
      // A test that could not run and is not confirmed changes nothing. A
      // failure is recorded whether or not the administrator continues.
      if (testCouldNotRun(result) && !confirmedBy) continue;
      await registryStore.recordVerification(
        definition,
        nextVerification(definition.verification, { digest, result, at, confirmedBy }),
      );
      if (confirmedBy) {
        audit('Package registry selected without a passed test', definition, actor, {
          environmentId,
          category: result.category,
        });
      }
    }
    const report = tests.map(({ definition, result, needsConfirmation }) => ({
      registryId: definition.registryId,
      name: definition.name,
      family: definition.family,
      needsConfirmation,
      test: describeTestResult(result, definition),
    }));
    if (!confirmed && report.some((entry) => entry.needsConfirmation)) {
      return response(422, {
        error:
          'The connection test of a selected registry did not pass. The selection was not saved. Correct the registry, or confirm "Save anyway".',
        code: TEST_FAILED,
        tests: report,
      });
    }

    // Refused when a selected definition is no longer the one that was tested.
    await registryStore.saveEnvironmentSelection(environmentId, registryIds, definitions);
    logger?.info('Package registry selection changed', {
      environmentId,
      registryNames: definitions.map((definition) => definition.name),
      actor,
    });
    const [saved, sandbox] = await Promise.all([
      registryStore.getRegistries(registryIds),
      loadSandbox(),
    ]);
    return response(200, {
      registryIds,
      registries: saved
        .toSorted(compareRegistries)
        .map((definition) => withWarning(registryAdminView(definition, { now: now() }), sandbox)),
      tests: report,
    });
  };

  /** `/environments/{environmentId}/registries` for an environment that exists. */
  const handleSelection = async ({ event, response, admin, actor, environment }) => {
    if (event.httpMethod === 'GET') return await readSelection({ response, admin, environment });
    const denied = deny(event, response);
    if (denied) return denied;
    if (event.httpMethod !== 'PUT') return response(405, { error: 'Method not allowed' });
    if (environment.status === 'RETIRED') {
      return response(409, { error: 'Retired environments cannot be changed' });
    }
    return await saveSelection({ event, response, actor, environment });
  };

  return { handleRegistries, handleSelection };
};
