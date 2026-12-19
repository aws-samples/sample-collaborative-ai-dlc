// A binding is kept for a purpose (source-control-bindings.js): that of a
// repository of the space, or the read connection of a repository of the
// space's methodology. These tests run the module against a table that keeps
// its rows, and hold that the two never replace, remove or stand in for each
// other, and that what invalidates one invalidates the other.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mockClient } from 'aws-sdk-client-mock';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  BatchWriteCommand,
  DynamoDBDocumentClient,
  QueryCommand,
  TransactWriteCommand,
} from '@aws-sdk/lib-dynamodb';
import {
  METHODOLOGY,
  bindingKeyFor,
  credentialBindingKeyFor,
  deleteProjectBindings,
  getBinding,
  invalidateBindingsByCredentialRef,
  invalidateProjectBindingsByDelegator,
  listProjectBindings,
  prepareBinding,
  pruneMethodologyBindings,
  putMethodologyBindings,
  replaceProjectBindings,
} from '../source-control-bindings.js';
import { installBindingsTable } from './helpers/bindings-table.js';

const ddbMock = mockClient(DynamoDBDocumentClient);
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region: 'us-east-1' }));

const SPACE = 'space-1';
const delegated = (repo, userId) => ({
  provider: 'github',
  repo,
  authType: 'github-oauth',
  credentialRef: `oauth#github#${userId}`,
  connectionUserId: userId,
});
// #1210: bound by owner-a's own access, delivered as the platform identity.
// Nothing of owner-a's is stored or used after the bind.
const throughPlatform = (repo, userId) => ({
  provider: 'gitlab',
  repo,
  authType: 'gitlab-platform',
  credentialRef: 'gitlab-platform#gitlab.com',
  boundByUserId: userId,
});
const throughApp = (repo) => ({
  provider: 'github',
  repo,
  authType: 'github-app',
  credentialRef: 'github-app#77',
  installationId: '77',
});

describe('the purpose of a source-control binding', () => {
  let table;
  const keys = (projectId = SPACE) =>
    table
      .rowsOf(projectId)
      .map((row) => row.bindingKey)
      .sort();

  beforeEach(() => {
    ddbMock.reset();
    vi.stubEnv('SOURCE_CONTROL_BINDINGS_TABLE', 'bindings');
    table = installBindingsTable(ddbMock, 'bindings');
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('keys a connection of the methodology apart from the binding of the same repository', () => {
    expect(bindingKeyFor('github', 'Acme/Fork.git')).toBe('github#acme/fork');
    expect(bindingKeyFor('github', 'Acme/Fork.git', METHODOLOGY)).toBe(
      'methodology#github#acme/fork',
    );
    expect(credentialBindingKeyFor(SPACE, 'github', 'acme/fork')).toBe('space-1#github#acme/fork');
    expect(credentialBindingKeyFor(SPACE, 'github', 'acme/fork', METHODOLOGY)).toBe(
      'space-1#methodology#github#acme/fork',
    );
  });

  it('prepares a binding with its purpose, and refuses a purpose it does not know', () => {
    const plain = prepareBinding({ ...throughApp('acme/fork'), projectId: SPACE });
    expect(plain).not.toHaveProperty('purpose');
    expect(plain.bindingKey).toBe('github#acme/fork');

    const connection = prepareBinding({
      ...throughApp('acme/fork'),
      projectId: SPACE,
      purpose: METHODOLOGY,
    });
    expect(connection).toMatchObject({
      purpose: 'methodology',
      bindingKey: 'methodology#github#acme/fork',
      credentialBindingKey: 'space-1#methodology#github#acme/fork',
      status: 'active',
    });

    expect(() =>
      prepareBinding({ ...throughApp('acme/fork'), projectId: SPACE, purpose: 'delivery' }),
    ).toThrow('Unsupported source-control binding purpose');
  });

  it('holds both for one repository, and reads each by its purpose', async () => {
    await replaceProjectBindings(ddb, SPACE, [delegated('acme/fork', 'owner-a')]);
    await putMethodologyBindings(ddb, SPACE, [throughApp('acme/fork')]);

    expect(keys()).toEqual(['github#acme/fork', 'methodology#github#acme/fork']);
    expect(await getBinding(ddb, SPACE, 'github', 'acme/fork')).toMatchObject({
      authType: 'github-oauth',
    });
    expect(
      await getBinding(ddb, SPACE, 'github', 'acme/fork', { purpose: METHODOLOGY }),
    ).toMatchObject({ authType: 'github-app', purpose: 'methodology' });
    // A repository that has only the one is not found as the other.
    await putMethodologyBindings(ddb, SPACE, [throughApp('acme/plugin')]);
    expect(await getBinding(ddb, SPACE, 'github', 'acme/plugin')).toBeNull();
    await replaceProjectBindings(ddb, SPACE, [
      delegated('acme/fork', 'owner-a'),
      delegated('acme/api', 'owner-a'),
    ]);
    expect(await getBinding(ddb, SPACE, 'github', 'acme/api', { purpose: METHODOLOGY })).toBeNull();
  });

  it('lists the bindings of the repositories unless the methodology is asked for', async () => {
    await replaceProjectBindings(ddb, SPACE, [delegated('acme/api', 'owner-a')]);
    await putMethodologyBindings(ddb, SPACE, [throughApp('acme/fork')]);
    await putMethodologyBindings(ddb, 'space-2', [throughApp('acme/other')]);

    expect((await listProjectBindings(ddb, SPACE)).map((row) => row.bindingKey)).toEqual([
      'github#acme/api',
    ]);
    expect(
      (await listProjectBindings(ddb, SPACE, { purpose: METHODOLOGY })).map(
        (row) => row.bindingKey,
      ),
    ).toEqual(['methodology#github#acme/fork']);
  });

  it('takes what a row is for from its key, also for a row that holds little else', async () => {
    await replaceProjectBindings(ddb, SPACE, [delegated('acme/api', 'owner-a')]);
    // What an invalidation leaves when it arrives after its row was removed.
    table.put({
      projectId: SPACE,
      bindingKey: 'methodology#github#acme/gone',
      status: 'invalid',
      invalidReason: 'delegator_removed',
    });
    table.put({ projectId: SPACE, bindingKey: 'github#acme/gone', status: 'invalid' });

    expect((await listProjectBindings(ddb, SPACE)).map((row) => row.bindingKey).sort()).toEqual([
      'github#acme/api',
      'github#acme/gone',
    ]);
    expect(
      (await listProjectBindings(ddb, SPACE, { purpose: METHODOLOGY })).map(
        (row) => row.bindingKey,
      ),
    ).toEqual(['methodology#github#acme/gone']);
    // The next save of the setting takes the leftover away, and a bind does not.
    await replaceProjectBindings(ddb, SPACE, [delegated('acme/api', 'owner-a')]);
    expect(keys()).toEqual(['github#acme/api', 'methodology#github#acme/gone']);
    expect(await pruneMethodologyBindings(ddb, SPACE, [])).toBe(1);
    expect(keys()).toEqual(['github#acme/api']);
  });

  it('reads consistently only where it is asked to', async () => {
    await listProjectBindings(ddb, SPACE);
    await listProjectBindings(ddb, SPACE, { purpose: METHODOLOGY, consistent: true });

    expect(ddbMock.commandCalls(QueryCommand).map((call) => call.args[0].input)).toEqual([
      expect.not.objectContaining({ ConsistentRead: expect.anything() }),
      expect.objectContaining({ ConsistentRead: true }),
    ]);
  });

  it('keeps the connections of the methodology when the repositories are bound again', async () => {
    await putMethodologyBindings(ddb, SPACE, [throughApp('acme/fork'), throughApp('acme/plugin')]);
    await replaceProjectBindings(ddb, SPACE, [delegated('acme/api', 'owner-a')]);

    // A bind that no longer has the repository removes its binding, and only that.
    await replaceProjectBindings(ddb, SPACE, [delegated('acme/web', 'owner-a')]);
    expect(keys()).toEqual([
      'github#acme/web',
      'methodology#github#acme/fork',
      'methodology#github#acme/plugin',
    ]);

    // A space without repositories, and the removal of every binding.
    await replaceProjectBindings(ddb, SPACE, []);
    expect(keys()).toEqual(['methodology#github#acme/fork', 'methodology#github#acme/plugin']);
    await replaceProjectBindings(ddb, SPACE, [delegated('acme/web', 'owner-a')]);
    expect(await deleteProjectBindings(ddb, SPACE)).toBe(1);
    expect(keys()).toEqual(['methodology#github#acme/fork', 'methodology#github#acme/plugin']);
  });

  it('stores the connections of a save together and removes none', async () => {
    await replaceProjectBindings(ddb, SPACE, [delegated('acme/fork', 'owner-a')]);
    await putMethodologyBindings(ddb, SPACE, [throughApp('acme/fork')]);
    ddbMock.resetHistory();

    const stored = await putMethodologyBindings(
      ddb,
      SPACE,
      [delegated('acme/plugin', 'owner-b'), throughApp('acme/rules')],
      { actor: 'owner-b', now: '2026-12-03T10:00:00.000Z' },
    );

    expect(stored.map((row) => row.bindingKey)).toEqual([
      'methodology#github#acme/plugin',
      'methodology#github#acme/rules',
    ]);
    expect(stored[0]).toMatchObject({
      projectId: SPACE,
      purpose: 'methodology',
      createdBy: 'owner-b',
      verifiedAt: '2026-12-03T10:00:00.000Z',
    });
    // One transaction, so all of them or none.
    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(1);
    expect(keys()).toEqual([
      'github#acme/fork',
      'methodology#github#acme/fork',
      'methodology#github#acme/plugin',
      'methodology#github#acme/rules',
    ]);
    // Nothing to store is no transaction.
    ddbMock.resetHistory();
    expect(await putMethodologyBindings(ddb, SPACE, [])).toEqual([]);
    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(0);
  });

  it('prunes the connections the setting no longer names, and nothing else', async () => {
    await replaceProjectBindings(ddb, SPACE, [
      delegated('acme/fork', 'owner-a'),
      delegated('acme/plugin', 'owner-a'),
    ]);
    await putMethodologyBindings(ddb, SPACE, [
      throughApp('acme/fork'),
      throughApp('acme/plugin'),
      throughApp('acme/rules'),
    ]);
    await putMethodologyBindings(ddb, 'space-2', [throughApp('acme/plugin')]);

    // Named in another spelling: it is the same repository.
    const removed = await pruneMethodologyBindings(ddb, SPACE, [
      { provider: 'github', repo: 'Acme/Fork' },
    ]);

    expect(removed).toBe(2);
    expect(keys()).toEqual([
      'github#acme/fork',
      'github#acme/plugin',
      'methodology#github#acme/fork',
    ]);
    expect(keys('space-2')).toEqual(['methodology#github#acme/plugin']);

    expect(await pruneMethodologyBindings(ddb, SPACE, [])).toBe(1);
    expect(keys()).toEqual(['github#acme/fork', 'github#acme/plugin']);
  });

  describe('a removal that DynamoDB carries out only in part', () => {
    // A batch answers without an error and returns what it left.
    const sentKeys = () =>
      ddbMock
        .commandCalls(BatchWriteCommand)
        .map(({ args: [{ input }] }) =>
          input.RequestItems.bindings.map(({ DeleteRequest }) => DeleteRequest.Key.bindingKey),
        );
    const onlyThe = (repo) => (requests) =>
      requests.filter(({ DeleteRequest }) => DeleteRequest.Key.bindingKey.endsWith(repo));

    it('is sent again for what was left, for connections and for the bindings of the repositories', async () => {
      await replaceProjectBindings(ddb, SPACE, [
        delegated('acme/fork', 'owner-a'),
        delegated('acme/plugin', 'owner-a'),
      ]);
      await putMethodologyBindings(ddb, SPACE, [
        throughApp('acme/fork'),
        throughApp('acme/plugin'),
      ]);

      table.leaveUnprocessed(onlyThe('acme/plugin'));
      expect(await pruneMethodologyBindings(ddb, SPACE, [])).toBe(2);
      expect(keys()).toEqual(['github#acme/fork', 'github#acme/plugin']);

      table.leaveUnprocessed(onlyThe('acme/plugin'), onlyThe('acme/plugin'));
      expect(await deleteProjectBindings(ddb, SPACE)).toBe(2);
      expect(keys()).toEqual([]);

      expect(sentKeys()).toEqual([
        ['methodology#github#acme/fork', 'methodology#github#acme/plugin'],
        ['methodology#github#acme/plugin'],
        ['github#acme/fork', 'github#acme/plugin'],
        ['github#acme/plugin'],
        ['github#acme/plugin'],
      ]);
    });

    it('waits twice as long before each new try, and fails when something is still left', async () => {
      await putMethodologyBindings(ddb, SPACE, [
        throughApp('acme/fork'),
        throughApp('acme/plugin'),
      ]);
      const sends = () => ddbMock.commandCalls(BatchWriteCommand).length;
      table.leaveUnprocessed(...Array.from({ length: 6 }, () => onlyThe('acme/plugin')));
      vi.useFakeTimers();

      const removal = pruneMethodologyBindings(ddb, SPACE, []);
      const failed = expect(removal).rejects.toMatchObject({
        code: 'BINDING_REMOVAL_INCOMPLETE',
        message: 'Source-control bindings could not be removed',
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(sends()).toBe(1);
      for (const pause of [100, 200, 400, 800, 1600]) {
        const before = sends();
        await vi.advanceTimersByTimeAsync(pause - 1);
        expect(sends()).toBe(before);
        await vi.advanceTimersByTimeAsync(1);
        expect(sends()).toBe(before + 1);
      }
      await failed;

      // Six sends and no seventh. What the batch did carry out is gone.
      await vi.runAllTimersAsync();
      expect(sends()).toBe(6);
      expect(keys()).toEqual(['methodology#github#acme/plugin']);
    });

    it('goes on with the next batch only when the one before is carried out', async () => {
      const repos = Array.from({ length: 30 }, (_, index) => `acme/repo-${index}`);
      await replaceProjectBindings(
        ddb,
        SPACE,
        repos.map((repo) => delegated(repo, 'owner-a')),
      );
      // The first batch of 25 is never carried out in full.
      table.leaveUnprocessed(...Array.from({ length: 6 }, () => onlyThe('acme/repo-0')));
      vi.useFakeTimers();

      const failed = expect(deleteProjectBindings(ddb, SPACE)).rejects.toMatchObject({
        code: 'BINDING_REMOVAL_INCOMPLETE',
      });
      await vi.runAllTimersAsync();
      await failed;

      expect(sentKeys().map((batch) => batch.length)).toEqual([25, 1, 1, 1, 1, 1]);
      expect(keys()).toHaveLength(6);
    });
  });

  it('invalidates the connections of a member who leaves the space, whatever they are for', async () => {
    await replaceProjectBindings(ddb, SPACE, [
      delegated('acme/api', 'owner-a'),
      delegated('acme/web', 'owner-b'),
    ]);
    await putMethodologyBindings(ddb, SPACE, [
      delegated('acme/fork', 'owner-a'),
      delegated('acme/plugin', 'owner-b'),
      throughApp('acme/rules'),
    ]);

    const count = await invalidateProjectBindingsByDelegator(ddb, SPACE, 'owner-a');

    expect(count).toBe(2);
    const states = Object.fromEntries(
      table.rowsOf(SPACE).map((row) => [row.bindingKey, [row.status, row.invalidReason]]),
    );
    expect(states).toEqual({
      'github#acme/api': ['invalid', 'delegator_removed'],
      'github#acme/web': ['active', null],
      'methodology#github#acme/fork': ['invalid', 'delegator_removed'],
      'methodology#github#acme/plugin': ['active', null],
      'methodology#github#acme/rules': ['active', null],
    });
  });

  it('invalidates the connections of a credential that is disconnected, whatever they are for', async () => {
    await replaceProjectBindings(ddb, SPACE, [delegated('acme/api', 'owner-a')]);
    await putMethodologyBindings(ddb, SPACE, [
      delegated('acme/fork', 'owner-a'),
      throughApp('acme/rules'),
    ]);

    const count = await invalidateBindingsByCredentialRef(
      ddb,
      'oauth#github#owner-a',
      'oauth_disconnected',
    );

    expect(count).toBe(2);
    expect(
      await getBinding(ddb, SPACE, 'github', 'acme/fork', { purpose: METHODOLOGY }),
    ).toMatchObject({ status: 'invalid', invalidReason: 'oauth_disconnected' });
    expect(
      await getBinding(ddb, SPACE, 'github', 'acme/rules', { purpose: METHODOLOGY }),
    ).toMatchObject({ status: 'active' });
  });

  it('leaves a GitLab platform identity binding alone when the member who bound it leaves or disconnects', async () => {
    await replaceProjectBindings(ddb, SPACE, [
      delegated('acme/api', 'owner-a'),
      throughPlatform('group/web', 'owner-a'),
    ]);

    expect(await invalidateProjectBindingsByDelegator(ddb, SPACE, 'owner-a')).toBe(1);
    expect(
      await invalidateBindingsByCredentialRef(ddb, 'oauth#gitlab#owner-a', 'oauth_disconnected'),
    ).toBe(0);
    expect(await getBinding(ddb, SPACE, 'gitlab', 'group/web')).toMatchObject({
      status: 'active',
    });
  });
});
