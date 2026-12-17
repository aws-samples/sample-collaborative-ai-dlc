import { beforeEach, describe, expect, it } from 'vitest';
import { MAX_REGISTRIES } from '../package-registries.js';
import {
  createPackageRegistryStore,
  packageRegistrySecretName,
} from '../package-registry-store.js';
import {
  createFakeRegistryTable,
  createFakeSecretStore,
  registryValue,
} from './helpers/package-registry-fakes.js';

const BASE = '/aidlc/test';
const SECRET = 'registry-secret-value';

describe('package registry store', () => {
  let ddb;
  let ssm;
  let store;
  let tick;

  beforeEach(() => {
    ddb = createFakeRegistryTable();
    ssm = createFakeSecretStore();
    tick = 0;
    let id = 0;
    store = createPackageRegistryStore({
      ddb,
      ssm,
      tableName: 'registry',
      ssmBase: BASE,
      clock: () => new Date(Date.UTC(2026, 11, 16, 10, 0, tick++)),
      ids: () => `reg-${++id}`,
    });
  });

  const create = (overrides = {}, secret = SECRET) =>
    store.createRegistry({ value: registryValue(overrides), secret, actor: 'admin@example.com' });

  it('stores the secret in the secret store and never on the definition', async () => {
    const created = await create();

    expect(created).toMatchObject({ registryId: 'reg-1', secretSet: true, secretVersion: 1 });
    expect(ssm.parameters.get(`${BASE}/package-registries/reg-1/v1`)).toBe(SECRET);
    expect(JSON.stringify([...ddb.items.values()])).not.toContain(SECRET);
    expect(await store.readSecret(created)).toBe(SECRET);
  });

  it('lists by name without regard to case, then by creation time', async () => {
    await create({ name: 'beta' });
    await create({ name: 'Alpha' });
    await create({ name: 'gamma' });

    expect((await store.listRegistries()).map((entry) => entry.name)).toEqual([
      'Alpha',
      'beta',
      'gamma',
    ]);
  });

  it('rejects a name that differs only in case and names the existing definition', async () => {
    await create({ name: 'Corp NPM' });

    await expect(create({ name: 'corp npm' })).rejects.toMatchObject({
      statusCode: 409,
      code: 'PACKAGE_REGISTRY_NAME_TAKEN',
      message: expect.stringContaining('"Corp NPM"'),
    });
    expect(await store.listRegistries()).toHaveLength(1);
    // The secret written for the rejected definition is removed again.
    expect([...ssm.parameters.keys()]).toEqual([`${BASE}/package-registries/reg-1/v1`]);
  });

  it('accepts 50 definitions and rejects the 51st', async () => {
    for (let index = 0; index < MAX_REGISTRIES; index += 1) {
      await create({ name: `registry-${index}`, auth: { kind: 'none', username: null } }, null);
    }
    expect(await store.listRegistries()).toHaveLength(50);

    await expect(
      create({ name: 'registry-50', auth: { kind: 'none', username: null } }, null),
    ).rejects.toMatchObject({ statusCode: 409, code: 'PACKAGE_REGISTRY_LIMIT_REACHED' });
    expect(await store.listRegistries()).toHaveLength(50);

    const [first] = await store.listRegistries();
    await store.deleteRegistry(first);
    await expect(
      create({ name: 'registry-50', auth: { kind: 'none', username: null } }, null),
    ).resolves.toMatchObject({ name: 'registry-50' });
  });

  it('rejects the second of two concurrent edits', async () => {
    const created = await create();
    const first = await store.updateRegistry(created, {
      value: registryValue({ mode: 'additional', scopes: ['@acme'] }),
      actor: 'a',
    });
    expect(first.revision).toBe(2);

    await expect(
      store.updateRegistry(created, { value: registryValue({ name: 'Other' }), actor: 'b' }),
    ).rejects.toMatchObject({ statusCode: 409, code: 'PACKAGE_REGISTRY_CHANGED' });
    expect((await store.getRegistry('reg-1')).name).toBe('Corp npm');
  });

  it('keeps the stored secret on an edit without a new one', async () => {
    const created = await create();
    const updated = await store.updateRegistry(created, {
      value: registryValue({ url: 'https://nexus.example.com/repository/other' }),
      secret: null,
      actor: 'a',
    });

    expect(updated).toMatchObject({ secretSet: true, secretVersion: 1 });
    expect(await store.readSecret(updated)).toBe(SECRET);
  });

  it('switches to a new secret version and removes the old secret', async () => {
    const created = await create();
    const updated = await store.updateRegistry(created, {
      value: registryValue(),
      secret: 'rotated-secret-value',
      actor: 'a',
    });

    // The secret of the creation has no key; every later one has its own.
    expect(updated).toMatchObject({ secretVersion: 2, secretKey: 'reg-2' });
    expect([...ssm.parameters.entries()]).toEqual([
      [`${BASE}/package-registries/reg-1/v2-reg-2`, 'rotated-secret-value'],
    ]);

    const again = await store.updateRegistry(updated, {
      value: registryValue(),
      secret: 'second-rotated-value',
      actor: 'a',
    });
    expect([...ssm.parameters.entries()]).toEqual([
      [`${BASE}/package-registries/reg-1/v3-reg-3`, 'second-rotated-value'],
    ]);
    expect(await store.readSecret(again)).toBe('second-rotated-value');
  });

  it('keeps the secret of the accepted update when two updates bring a new secret at once', async () => {
    const created = await create();
    const update = (secret) =>
      store.updateRegistry(created, { value: registryValue(), secret, actor: 'a' });

    const [first, second] = await Promise.allSettled([
      update('secret-of-the-first'),
      update('secret-of-the-second'),
    ]);

    expect(first.status).toBe('fulfilled');
    expect(second).toMatchObject({
      status: 'rejected',
      reason: { statusCode: 409, code: 'PACKAGE_REGISTRY_CHANGED' },
    });
    // The rejected update removed its own secret and not the one in use.
    expect([...ssm.parameters.values()]).toEqual(['secret-of-the-first']);
    await expect(
      store.resolveRegistry({ registryId: created.registryId, name: 'Corp npm' }),
    ).resolves.toMatchObject({ secret: 'secret-of-the-first' });
  });

  it('keeps the key of the secret on an edit without a new one', async () => {
    const created = await create();
    const rotated = await store.updateRegistry(created, {
      value: registryValue(),
      secret: 'rotated-secret-value',
      actor: 'a',
    });
    const renamed = await store.updateRegistry(rotated, {
      value: registryValue({ name: 'Renamed' }),
      actor: 'a',
    });

    expect(renamed.secretKey).toBe(rotated.secretKey);
    expect(await store.readSecret(await store.getRegistry('reg-1'))).toBe('rotated-secret-value');
  });

  it('removes the secret when authentication is switched off', async () => {
    const created = await create();
    const updated = await store.updateRegistry(created, {
      value: registryValue({ auth: { kind: 'none', username: null } }),
      actor: 'a',
    });

    expect(updated.secretSet).toBe(false);
    expect(ssm.parameters.size).toBe(0);
    expect(await store.readSecret(updated)).toBeNull();
  });

  it('frees the name on rename and on delete, and removes the secret on delete', async () => {
    const created = await create({ name: 'Old name' });
    const renamed = await store.updateRegistry(created, {
      value: registryValue({ name: 'New name' }),
      actor: 'a',
    });
    await expect(create({ name: 'old NAME' })).resolves.toMatchObject({ registryId: 'reg-2' });

    await store.deleteRegistry(renamed);
    expect(await store.getRegistry('reg-1')).toBeNull();
    expect([...ssm.parameters.keys()]).toEqual([`${BASE}/package-registries/reg-2/v1`]);
    await expect(create({ name: 'new name' })).resolves.toMatchObject({ registryId: 'reg-3' });
  });

  it('records a test result only for the revision that was tested', async () => {
    const created = await create();
    const verification = { status: 'verified', connectionDigest: 'd', passedAt: 't' };

    expect(await store.recordVerification(created, verification)).toMatchObject({
      verification,
      revision: 1,
    });
    // An edit of the name keeps the result, even one recorded after the read.
    await store.updateRegistry(created, { value: registryValue({ name: 'Renamed' }), actor: 'a' });
    expect((await store.getRegistry('reg-1')).verification).toEqual(verification);
    expect(await store.recordVerification(created, { status: 'failed' })).toBeNull();
    expect((await store.getRegistry('reg-1')).verification).toEqual(verification);
  });

  describe('the selection of an environment', () => {
    const selectionOf = (environmentId) => ddb.get(`ENV#${environmentId}`)?.registryIds;

    it('is saved with the definitions that were read', async () => {
      const a = await create({ name: 'a' });
      const b = await create({ name: 'b' });
      ddb.put({ pk: 'ENV#java', sk: 'META', status: 'READY', registryIds: [] });

      await store.saveEnvironmentSelection('java', ['reg-2', 'reg-1'], [a, b]);

      expect(ddb.get('ENV#java')).toMatchObject({
        status: 'READY',
        registryIds: ['reg-2', 'reg-1'],
        updatedAt: expect.any(String),
      });
      expect(await store.readEnvironmentSelection('java')).toEqual(['reg-2', 'reg-1']);
    });

    it('is cleared without a definition to check', async () => {
      ddb.put({ pk: 'ENV#java', sk: 'META', status: 'READY', registryIds: ['reg-1'] });

      await store.saveEnvironmentSelection('java', [], []);

      expect(selectionOf('java')).toEqual([]);
    });

    it.each([
      ['deleted', (definition) => store.deleteRegistry(definition)],
      [
        'changed',
        (definition) =>
          store.updateRegistry(definition, {
            value: registryValue({ url: 'https://other.example.com/npm' }),
            actor: 'a',
          }),
      ],
    ])('is not saved when a definition was %s after it was read', async (_, change) => {
      const kept = await create({ name: 'kept' });
      const other = await create({ name: 'other' });
      ddb.put({ pk: 'ENV#java', sk: 'META', status: 'READY', registryIds: [] });
      await change(other);

      await expect(
        store.saveEnvironmentSelection('java', ['reg-1', 'reg-2'], [kept, other]),
      ).rejects.toMatchObject({ statusCode: 409, code: 'PACKAGE_REGISTRY_CHANGED' });
      expect(selectionOf('java')).toEqual([]);
    });

    it('is saved when only a test result was recorded after the read', async () => {
      const created = await create();
      ddb.put({ pk: 'ENV#java', sk: 'META', status: 'READY' });
      await store.recordVerification(created, { status: 'verified' });

      await store.saveEnvironmentSelection('java', ['reg-1'], [created]);

      expect(selectionOf('java')).toEqual(['reg-1']);
    });

    it('is not saved for a retired or unknown environment', async () => {
      const created = await create();
      ddb.put({ pk: 'ENV#old', sk: 'META', status: 'RETIRED', registryIds: [] });

      await expect(
        store.saveEnvironmentSelection('old', ['reg-1'], [created]),
      ).rejects.toMatchObject({ statusCode: 409 });
      await expect(
        store.saveEnvironmentSelection('unknown', ['reg-1'], [created]),
      ).rejects.toMatchObject({ statusCode: 409 });
      expect(selectionOf('old')).toEqual([]);
      expect(ddb.get('ENV#unknown')).toBeUndefined();
    });
  });

  describe('for an intent', () => {
    it('captures the references of the definitions an environment selects', async () => {
      const b = await create({ name: 'b-maven', family: 'maven' });
      const a = await create({ name: 'A-npm' });
      ddb.put({ pk: 'ENV#java', sk: 'META', registryIds: [b.registryId, a.registryId] });
      ddb.put({ pk: 'ENV#plain', sk: 'META' });

      expect(await store.captureEnvironmentRegistries('java')).toEqual([
        { registryId: 'reg-2', name: 'A-npm', family: 'npm' },
        { registryId: 'reg-1', name: 'b-maven', family: 'maven' },
      ]);
      expect(await store.captureEnvironmentRegistries('plain')).toEqual([]);
      expect(await store.captureEnvironmentRegistries('standard')).toEqual([]);
    });

    it('refuses a selection that names a deleted definition', async () => {
      ddb.put({ pk: 'ENV#java', sk: 'META', registryIds: ['reg-9'] });

      await expect(store.captureEnvironmentRegistries('java')).rejects.toMatchObject({
        statusCode: 409,
        code: 'PACKAGE_REGISTRY_SELECTION_STALE',
      });
    });

    it('reads definition and secret together for a stage', async () => {
      const created = await create({
        auth: { kind: 'basic', username: 'reader' },
        mode: 'additional',
        scopes: ['@acme'],
      });

      expect(await store.resolveRegistry({ registryId: created.registryId, name: 'x' })).toEqual({
        registryId: 'reg-1',
        name: 'Corp npm',
        family: 'npm',
        url: 'https://nexus.example.com/repository/npm-group',
        mode: 'additional',
        scopes: ['@acme'],
        auth: { kind: 'basic', username: 'reader' },
        secret: SECRET,
        caPem: null,
      });
    });

    it('names the definition when it was deleted or its secret cannot be read', async () => {
      const created = await create();
      const reference = { registryId: created.registryId, name: 'Corp npm' };

      ssm.parameters.clear();
      await expect(store.resolveRegistry(reference)).rejects.toMatchObject({
        code: 'PACKAGE_REGISTRY_SECRET_UNREADABLE',
        registry: 'Corp npm',
      });

      ssm.failWith(Object.assign(new Error('denied'), { name: 'AccessDeniedException' }));
      await expect(store.resolveRegistry(reference)).rejects.toMatchObject({
        code: 'PACKAGE_REGISTRY_SECRET_UNREADABLE',
      });

      await expect(
        store.resolveRegistry({ registryId: 'reg-404', name: 'Gone' }),
      ).rejects.toMatchObject({ code: 'PACKAGE_REGISTRY_NOT_FOUND', registry: 'Gone' });
    });
  });

  it('builds secret names only under a valid base path', () => {
    expect(packageRegistrySecretName({ base: '/a/b/', registryId: 'r1', secretVersion: 2 })).toBe(
      '/a/b/package-registries/r1/v2',
    );
    expect(
      packageRegistrySecretName({
        base: '/a/b',
        registryId: 'r1',
        secretVersion: 2,
        secretKey: 'k-9',
      }),
    ).toBe('/a/b/package-registries/r1/v2-k-9');
    expect(() => packageRegistrySecretName({ base: '', registryId: 'r1' })).toThrow();
    expect(() => packageRegistrySecretName({ base: '/a', registryId: '../x' })).toThrow();
    expect(() =>
      packageRegistrySecretName({ base: '/a', registryId: 'r1', secretKey: '../x' }),
    ).toThrow();
  });
});
