import {
  AIDLC_COMPATIBILITY_PROFILES,
  customProfile,
  profileFor,
} from '../../aidlc-compatibility-profiles.js';
import { AIDLC_RELEASE_IMPORTER_REVISION } from '../../aidlc-release-version.js';
import { releaseKeyArgs, releaseManifestKey } from '../../aidlc-release-contract.js';
import { readReleaseFidelityGaps } from '../../aidlc-release-fidelity.js';
import { releaseSourceInfo } from '../../aidlc-release-source-info.js';
import {
  RELEASE_CHANNELS,
  FIDELITY_EVIDENCE_REVISION,
  ReleaseRegistryError,
  assertChannel,
  assertRevision,
  assertSelectableRecord,
  assertFidelityGapsHonoured,
  initialReleaseRecord,
  prepareReleaseUpdate,
  prepareReleaseUpgrade,
  assertReleaseUpgradeProvenance,
  isSelectableRecord,
  isStableEligible,
  isImporterStale,
  channelsBrokenBy,
  releaseToApi,
  releaseToSelectionApi,
  channelToApi,
  channelToSelectionApi,
  paddedUpstreamVersion,
  profileIsRunnable,
} from '../../release-registry-contract.js';
import { transaction } from './database.js';
import {
  CATALOG_JSON_LIMIT,
  catalogVersion,
  catalogDigest,
  checkedCatalogRecord,
  catalogRows,
  requireCatalogAuthor,
} from './catalog-records.js';
import { requireFields, requireIdentifier, requirePlatformAdminIdentity } from '../contracts.js';

const notFound = (releaseId) =>
  new ReleaseRegistryError('release_not_found', 'Release not found', { details: { releaseId } });
const conflict = () =>
  new ReleaseRegistryError(
    'release_revision_conflict',
    'The release or channel changed; reload its current revision before retrying',
  );
const orderKey = (record) => `${paddedUpstreamVersion(record.upstreamVersion)}#${record.releaseId}`;
const manifestArgs = (record, importerRevision = record.importerRevision) => ({
  sha: record.sourceSha,
  importerRevision,
  ...(record.custom ? { custom: true, sourceRepository: record.sourceRepository } : {}),
});
const channels = async (db) => {
  const { rows } = await db.query(
    `SELECT DISTINCT ON (channel) channel,data,digest FROM release_channel_versions
     WHERE historical_only=false ORDER BY channel,revision DESC`,
  );
  const byName = new Map(rows.map((row) => [row.channel, checkedCatalogRecord(row)]));
  return Object.fromEntries(
    RELEASE_CHANNELS.map((name) => {
      const record = byName.get(name);
      return [name, record?.releaseId ? record : null];
    }),
  );
};
const writeRelease = async (db, record) => {
  catalogVersion(record.revision);
  await db.query(
    `INSERT INTO release_registry_versions(release_id,revision,manifest_key,data,digest)
     VALUES($1,$2,$3,$4,$5)`,
    [record.releaseId, record.revision, record.manifestKey, record, catalogDigest(record)],
  );
  return releaseToApi(record);
};
const writeChannel = async (db, record) => {
  const { rows } = await db.query(
    'SELECT COALESCE(max(revision),0) AS revision FROM release_channel_versions WHERE channel=$1',
    [record.channel],
  );
  const next = { ...record, revision: catalogVersion(Number(rows[0].revision) + 1) };
  await db.query(
    'INSERT INTO release_channel_versions(channel,revision,data,digest) VALUES($1,$2,$3,$4)',
    [next.channel, next.revision, next, catalogDigest(next)],
  );
  return channelToApi(next);
};

export async function readRegisteredRelease(db, releaseId) {
  const { rows } = await db.query(
    `SELECT data,digest FROM release_registry_versions
     WHERE release_id=$1 AND historical_only=false ORDER BY revision DESC LIMIT 1`,
    [requireIdentifier(releaseId, 'releaseId')],
  );
  return checkedCatalogRecord(rows[0]);
}

/** Selection decisions are versioned separately from immutable published closures. */
export function createPostgresReleaseRegistry(
  pool,
  { repository, clock = () => new Date().toISOString() },
) {
  const getRelease = (releaseId) => readRegisteredRelease(pool, releaseId);
  const currentRelease = async (db, releaseId, expectedRevision) => {
    const current = await readRegisteredRelease(db, releaseId);
    if (!current) throw notFound(releaseId);
    if (current.revision !== expectedRevision) throw conflict();
    return current;
  };
  const change = (actor, operation) => {
    requirePlatformAdminIdentity(actor);
    return transaction(pool, async (db) => {
      const userId = await requireCatalogAuthor(db, actor);
      // One low-volume registry lock fences both absent channel rows and release
      // decisions, so a concurrent promotion/demotion cannot strand a pointer.
      await db.query("SELECT pg_advisory_xact_lock(hashtextextended('aidlc.release-registry',0))");
      return operation(db, userId);
    });
  };
  const assertChannels = async (db, current, next) => {
    const broken = channelsBrokenBy(next, await channels(db), current);
    if (broken.length)
      throw new ReleaseRegistryError(
        'release_channel_pinned',
        `Clear or move the ${broken.join(', ')} channel before changing this release`,
        { details: { releaseId: current.releaseId, channels: broken } },
      );
  };
  const publishedManifest = async (args) => {
    let manifest;
    try {
      manifest = await repository.readManifest(args);
    } catch (error) {
      if (!['AidlcReleaseError', 'ReleaseResolverError'].includes(error.name)) throw error;
      throw new ReleaseRegistryError(
        'release_conflict',
        'The published release manifest failed integrity verification',
        { cause: error, details: { verificationCode: error.code } },
      );
    }
    if (!manifest)
      throw new ReleaseRegistryError(
        'release_not_published',
        'The requested immutable release has not been published',
      );
    return manifest;
  };
  const evidence = async (manifest) => {
    try {
      return await readReleaseFidelityGaps({ manifest, readText: repository.readText });
    } catch (error) {
      if (error.name !== 'AidlcReleaseError') throw error;
      throw new ReleaseRegistryError(
        'release_conflict',
        'The published release capability evidence failed integrity verification',
        { cause: error, details: { verificationCode: error.code } },
      );
    }
  };
  const verifiedEvidence = async (record) => {
    const manifest = await publishedManifest(manifestArgs(record));
    if (
      manifest.releaseId !== record.releaseId ||
      manifest.closureDigest !== record.closureDigest ||
      manifest.catalog.key !== record.catalogKey ||
      releaseManifestKey(releaseKeyArgs(manifest)) !== record.manifestKey
    )
      throw new ReleaseRegistryError(
        'release_conflict',
        'The registered release does not match its immutable publication',
      );
    return assertFidelityGapsHonoured({
      release: record,
      fidelityGaps: await evidence(manifest),
    });
  };

  return Object.freeze({
    getRelease,
    async listReleases({ visibleOnly = false } = {}) {
      const records = catalogRows(
        await pool.query(
          `WITH latest AS (
             SELECT DISTINCT ON (release_id) release_id,data,digest FROM release_registry_versions
             WHERE historical_only=false ORDER BY release_id,revision DESC
           ), selected AS (
             SELECT * FROM latest WHERE NOT $1::boolean OR (
               data->'visible'='true'::jsonb AND data->'runnable'='true'::jsonb
               AND data->>'supportState' IN ('selectable','certified')
             )
           ), bounded AS (
             SELECT *,count(*) OVER() AS record_count,
               sum(octet_length(data::text)) OVER() AS byte_count FROM selected
           ) SELECT CASE WHEN record_count<=5000 AND byte_count<=${CATALOG_JSON_LIMIT} THEN data END AS data,
               digest,record_count,byte_count FROM bounded ORDER BY release_id LIMIT 5001`,
          [visibleOnly],
        ),
      );
      return records
        .toSorted((left, right) => orderKey(left).localeCompare(orderKey(right)))
        .map(visibleOnly ? releaseToSelectionApi : releaseToApi);
    },
    async getChannels({ selectionOnly = false } = {}) {
      const project = selectionOnly ? channelToSelectionApi : channelToApi;
      return Object.fromEntries(
        Object.entries(await channels(pool)).map(([name, pointer]) => [name, project(pointer)]),
      );
    },
    async listRegistrableProfiles() {
      const profiles = await Promise.all(
        Object.values(AIDLC_COMPATIBILITY_PROFILES).map(async (profile) => {
          const [manifest, registered] = await Promise.all([
            repository.readManifest({
              sha: profile.upstreamRef,
              importerRevision: AIDLC_RELEASE_IMPORTER_REVISION,
            }),
            getRelease(profile.releaseId),
          ]);
          return {
            profileId: profile.id,
            sourceInfo: releaseSourceInfo(profile.id),
            releaseId: profile.releaseId,
            label: profile.label ?? null,
            upstreamVersion: profile.upstreamVersion ?? null,
            upstreamChannel: profile.upstreamChannel ?? null,
            upstreamRef: profile.upstreamRef,
            trustTier: profile.trustTier ?? null,
            currentPlatformBaseline: profile.currentPlatformBaseline === true,
            runnable: profileIsRunnable(profile),
            published: Boolean(manifest),
            importerRevision: AIDLC_RELEASE_IMPORTER_REVISION,
            registered: Boolean(registered),
            registeredImporterRevision: registered?.importerRevision ?? null,
            importerStale: registered ? isImporterStale(registered) : false,
            supportState: registered?.supportState ?? null,
            revision: registered?.revision ?? null,
          };
        }),
      );
      return profiles.toSorted((left, right) => orderKey(left).localeCompare(orderKey(right)));
    },
    async registerRelease({ actor, profileId, custom = null }) {
      const userId = await requireCatalogAuthor(pool, actor);
      let profile;
      if (custom) {
        requireFields(custom, ['repository', 'sha', 'baseProfile']);
        try {
          profile = customProfile({
            repository: custom.repository,
            sha: custom.sha,
            baseProfileId: custom.baseProfile,
          });
        } catch (error) {
          throw new ReleaseRegistryError(
            error.code ?? 'release_custom_source_invalid',
            error.message,
            { cause: error, details: error.details },
          );
        }
      } else {
        profile = profileFor(profileId);
        if (!profile)
          throw new ReleaseRegistryError(
            'release_profile_unknown',
            'Unknown compatibility profile',
          );
      }
      const manifest = await publishedManifest({
        sha: profile.upstreamRef,
        importerRevision: AIDLC_RELEASE_IMPORTER_REVISION,
        ...(custom ? { custom: true, sourceRepository: profile.sourceRepository } : {}),
      });
      const record = initialReleaseRecord({
        manifest,
        profile,
        actor: userId,
        now: clock(),
        fidelityGaps: await evidence(manifest),
      });
      return change(actor, async (db) => {
        const existing = await readRegisteredRelease(db, record.releaseId);
        if (existing) {
          if (existing.closureDigest !== record.closureDigest)
            throw new ReleaseRegistryError(
              'release_conflict',
              'This release is already registered with another closure; use a closure upgrade',
            );
          return { status: 'already-registered', release: releaseToApi(existing) };
        }
        const { rows } = await db.query(
          'SELECT COALESCE(max(revision),0) AS revision FROM release_registry_versions WHERE release_id=$1',
          [record.releaseId],
        );
        record.revision = Number(rows[0].revision) + 1;
        return { status: 'registered', release: await writeRelease(db, record) };
      });
    },
    async updateRelease({ actor, releaseId, expectedRevision, patch }) {
      const userId = await requireCatalogAuthor(pool, actor);
      assertRevision(expectedRevision, 'expectedRevision');
      requireFields(patch, ['supportState', 'visible', 'notes']);
      const current = await currentRelease(pool, releaseId, expectedRevision);
      const { next, needsFidelity } = prepareReleaseUpdate({
        current,
        patch,
        actor: userId,
        now: clock(),
      });
      if (needsFidelity) {
        next.fidelityGaps = await verifiedEvidence(current);
        next.fidelityEvidenceRevision = FIDELITY_EVIDENCE_REVISION;
        next.runnable = true;
      }
      return change(actor, async (db) => {
        await currentRelease(db, releaseId, expectedRevision);
        await assertChannels(db, current, next);
        return writeRelease(db, {
          ...next,
          revision: expectedRevision + 1,
          updatedAt: clock(),
          updatedBy: userId,
        });
      });
    },
    async upgradeReleaseClosure({ actor, releaseId, expectedRevision, importerRevision }) {
      const userId = await requireCatalogAuthor(pool, actor);
      assertRevision(expectedRevision, 'expectedRevision');
      if (!Number.isInteger(importerRevision) || importerRevision < 1)
        throw new ReleaseRegistryError(
          'release_importer_revision_invalid',
          'importerRevision must be a positive integer',
        );
      const current = await getRelease(releaseId);
      if (!current) throw notFound(releaseId);
      if (importerRevision === current.importerRevision)
        return change(actor, async (db) => {
          const actual = await readRegisteredRelease(db, releaseId);
          if (actual?.importerRevision !== importerRevision) throw conflict();
          return { status: 'already-current', release: releaseToApi(actual) };
        });
      if (
        importerRevision < current.importerRevision ||
        importerRevision > AIDLC_RELEASE_IMPORTER_REVISION
      )
        throw new ReleaseRegistryError(
          'release_importer_revision_invalid',
          'A release can only move forward to a supported importer revision',
        );
      if (current.revision !== expectedRevision) throw conflict();
      const manifest = await publishedManifest(manifestArgs(current, importerRevision));
      assertReleaseUpgradeProvenance({ current, manifest });
      const next = prepareReleaseUpgrade({
        current,
        manifest,
        actor: userId,
        now: clock(),
        fidelityGaps: await evidence(manifest),
      });
      return change(actor, async (db) => {
        await currentRelease(db, releaseId, expectedRevision);
        await assertChannels(db, current, next);
        return { status: 'upgraded', release: await writeRelease(db, next) };
      });
    },
    async setChannel({ actor, channel, releaseId, expectedRevision }) {
      const userId = await requireCatalogAuthor(pool, actor);
      assertChannel(channel);
      if (expectedRevision !== null) assertRevision(expectedRevision, 'expectedRevision');
      const target = await getRelease(releaseId);
      if (!target) throw notFound(releaseId);
      assertSelectableRecord(target);
      if (!(channel === 'stable' && profileFor(target.profileId)?.currentPlatformBaseline))
        await verifiedEvidence(target);
      if (channel === 'stable' && !isStableEligible(target))
        throw new ReleaseRegistryError(
          'release_not_selectable',
          'The stable channel requires a certified release or the current platform baseline',
        );
      return change(actor, async (db) => {
        await currentRelease(db, releaseId, target.revision);
        const pointer = (await channels(db))[channel];
        if ((pointer?.revision ?? null) !== expectedRevision) throw conflict();
        return writeChannel(db, {
          channel,
          releaseId,
          updatedAt: clock(),
          updatedBy: userId,
        });
      });
    },
    async clearChannel({ actor, channel, expectedRevision }) {
      const userId = await requireCatalogAuthor(pool, actor);
      assertChannel(channel);
      assertRevision(expectedRevision, 'expectedRevision');
      return change(actor, async (db) => {
        const pointer = (await channels(db))[channel];
        if (pointer?.revision !== expectedRevision) throw conflict();
        await writeChannel(db, {
          channel,
          releaseId: null,
          updatedAt: clock(),
          updatedBy: userId,
        });
        return { cleared: true, channel };
      });
    },
    async readableRelease({ releaseId, isAdmin = false, importerRevision = null }) {
      const record = await getRelease(releaseId);
      if (!record || (!isAdmin && !isSelectableRecord(record))) throw notFound(releaseId);
      if (importerRevision === null || importerRevision === record.importerRevision) return record;
      if (!Number.isSafeInteger(importerRevision) || importerRevision < 1)
        throw new ReleaseRegistryError(
          'release_importer_revision_invalid',
          'importerRevision must be a positive integer',
        );
      const previous = (record.importerHistory ?? []).find(
        (entry) => entry.from.importerRevision === importerRevision,
      );
      if (!previous) throw notFound(releaseId);
      return { ...record, ...previous.from };
    },
  });
}
