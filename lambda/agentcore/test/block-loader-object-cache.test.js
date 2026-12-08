// The runtime keeps the block bodies, sensor scripts and release conductor it
// already read: every stage start of an intent reads the same knowledge bodies
// and conductor again, and every sensor run its script.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GetObjectCommand } from '@aws-sdk/client-s3';
import { buildBodyRef } from '../../shared/blocks.js';
import { legacyConductorKey } from '../../shared/engine-catalog.js';
import { loadBlockBody, loadBlockScript, loadConductor } from '../block-loader.js';
import {
  BUCKET,
  bundleA,
  bundleB,
  conductorEntry,
  installReleaseFixtures,
  pinA,
  pinB,
} from './helpers/release-fixture.js';

describe('block-loader — process object cache', () => {
  let fixtures;

  const stageBlock = () => bundleA.catalog.blocks.STAGE[0];
  const sensorBlock = () => bundleA.catalog.blocks.SENSOR.find((block) => block.scriptRef);
  const s3ReadsOf = (key) =>
    fixtures.s3Mock.commandCalls(GetObjectCommand, { Bucket: BUCKET, Key: key }).length;
  const customBlock = (body) => {
    const bodyRef = buildBodyRef(body);
    fixtures.store.set(bodyRef.s3Key, body);
    return { tenantId: 'default', bodyRef };
  };

  beforeEach(async () => {
    fixtures = await installReleaseFixtures();
    fixtures.s3Mock.resetHistory();
  });

  afterEach(() => {
    fixtures.s3Mock.restore();
    fixtures.ddbMock.restore();
    delete process.env.ARTIFACTS_BUCKET;
    delete process.env.BLOCKS_TABLE;
  });

  it('reads a release body from storage once across repeated stage starts', async () => {
    const stage = stageBlock();

    const first = await loadBlockBody(stage, { methodologyRelease: pinA });
    const second = await loadBlockBody(stage, { methodologyRelease: pinA });

    expect(second).toBe(first);
    expect(s3ReadsOf(stage.bodyRef.s3Key)).toBe(1);
  });

  it('reads a custom body from storage once without a release', async () => {
    const block = customBlock('# Team knowledge');

    await loadBlockBody(block);
    await expect(loadBlockBody(block)).resolves.toBe('# Team knowledge');

    expect(s3ReadsOf(block.bodyRef.s3Key)).toBe(1);
  });

  it('still verifies a release read after an unverified read of the same key', async () => {
    const stage = stageBlock();
    fixtures.store.set(stage.bodyRef.s3Key, '# injected stage instructions');

    await expect(loadBlockBody(stage)).resolves.toBe('# injected stage instructions');

    await expect(loadBlockBody(stage, { methodologyRelease: pinA })).rejects.toMatchObject({
      code: 'release_closure_mismatch',
    });
  });

  it('still verifies a release read of a SYSTEM body after a fork read of the same key', async () => {
    const stage = stageBlock();
    fixtures.store.set(stage.bodyRef.s3Key, '# injected stage instructions');
    const fork = { ...stage, tenantId: 'default' };

    await expect(loadBlockBody(fork, { methodologyRelease: pinA })).resolves.toBe(
      '# injected stage instructions',
    );

    await expect(loadBlockBody(stage, { methodologyRelease: pinA })).rejects.toMatchObject({
      code: 'release_closure_mismatch',
    });
  });

  it('still refuses a ref whose digest disagrees with the release after a verified read', async () => {
    const stage = stageBlock();
    await loadBlockBody(stage, { methodologyRelease: pinA });
    const forged = { ...stage, bodyRef: { ...stage.bodyRef, sha256: '0'.repeat(64) } };

    await expect(loadBlockBody(forged, { methodologyRelease: pinA })).rejects.toMatchObject({
      code: 'release_closure_mismatch',
    });
  });

  it('still refuses a release pin without an identity after an unverified read', async () => {
    const stage = stageBlock();
    await loadBlockBody(stage);

    await expect(loadBlockBody(stage, { methodologyRelease: {} })).rejects.toMatchObject({
      code: 'release_pin_invalid',
    });
  });

  it('does not keep a failed read', async () => {
    const block = customBlock('# Restored knowledge');
    fixtures.store.delete(block.bodyRef.s3Key);
    await expect(loadBlockBody(block)).rejects.toThrow();

    fixtures.store.set(block.bodyRef.s3Key, '# Restored knowledge');

    await expect(loadBlockBody(block)).resolves.toBe('# Restored knowledge');
  });

  it('reads a body again when its key is not content-addressed', async () => {
    const key = 'blocks/bodies/sha256/user-agent-v7';
    fixtures.store.set(key, '# User agent V7');
    const block = { tenantId: 'default', bodyRef: { s3Key: key } };

    await loadBlockBody(block);
    await loadBlockBody(block);

    expect(s3ReadsOf(key)).toBe(2);
  });

  it('drops the oldest body when the cache passes its size budget', async () => {
    const older = customBlock('a'.repeat(9 * 1024 * 1024));
    const newer = customBlock('b'.repeat(9 * 1024 * 1024));

    await loadBlockBody(older);
    await loadBlockBody(newer);
    await loadBlockBody(older);
    await loadBlockBody(newer);

    expect(s3ReadsOf(older.bodyRef.s3Key)).toBe(2);
    expect(s3ReadsOf(newer.bodyRef.s3Key)).toBe(2);
  });

  it('reads a release sensor script from storage once across repeated sensor runs', async () => {
    const sensor = sensorBlock();

    const first = await loadBlockScript(sensor, { methodologyRelease: pinA });
    const second = await loadBlockScript(sensor, { methodologyRelease: pinA });

    expect(second).toBe(first);
    expect(s3ReadsOf(sensor.scriptRef.s3Key)).toBe(1);
  });

  it('still verifies a release script read after an unverified read of the same key', async () => {
    const sensor = sensorBlock();
    fixtures.store.set(sensor.scriptRef.s3Key, 'process.exit(0);');

    await expect(loadBlockScript(sensor)).resolves.toBe('process.exit(0);');

    await expect(loadBlockScript(sensor, { methodologyRelease: pinA })).rejects.toMatchObject({
      code: 'release_closure_mismatch',
    });
  });

  it('reads the release conductor from storage once across repeated stage starts', async () => {
    const entry = conductorEntry(bundleA);

    const first = await loadConductor(null, { methodologyRelease: pinA });
    const second = await loadConductor(null, { methodologyRelease: pinA });

    expect(second).toBe(first);
    expect(s3ReadsOf(entry.key)).toBe(1);
  });

  it('still verifies the conductor of another release after one was kept', async () => {
    await loadConductor(null, { methodologyRelease: pinA });
    fixtures.store.delete(conductorEntry(bundleB).key);

    await expect(loadConductor(null, { methodologyRelease: pinB })).rejects.toMatchObject({
      code: 'runtime_file_missing',
    });
  });

  it('reads the legacy conductor again, since its ref can name a moving branch', async () => {
    const key = legacyConductorKey('main');
    fixtures.store.set(key, '# conductor before the push');
    await loadConductor('main');

    fixtures.store.set(key, '# conductor after the push');

    await expect(loadConductor('main')).resolves.toBe('# conductor after the push');
  });
});
