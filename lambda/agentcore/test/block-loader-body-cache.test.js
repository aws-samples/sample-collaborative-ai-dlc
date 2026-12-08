// The runtime keeps the block bodies it already read: bodies live at
// content-addressed keys, and every stage start of an intent reads the same
// knowledge bodies again.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GetObjectCommand } from '@aws-sdk/client-s3';
import { buildBodyRef } from '../../shared/blocks.js';
import { loadBlockBody } from '../block-loader.js';
import { BUCKET, bundleA, installReleaseFixtures, pinA } from './helpers/release-fixture.js';

describe('loadBlockBody — process body cache', () => {
  let fixtures;

  const stageBlock = () => bundleA.catalog.blocks.STAGE[0];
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
});
