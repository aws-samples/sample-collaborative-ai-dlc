import { AIDLC_RELEASE_IMPORTER_REVISION } from './aidlc-release-version.js';
import { OFFICIAL_AIDLC_REPOSITORY, profileFor } from './aidlc-compatibility-profiles.js';
import { protocolCapabilitiesFromEvidence, unhonouredValues } from './aidlc-capabilities.js';
import { constructionAutonomyApplies } from './construction-autonomy.js';
import { releaseCatalogKey, releaseKeyArgs, releaseManifestKey } from './aidlc-release-contract.js';

export const SUPPORT_STATES = Object.freeze([
  'importable',
  'structurally-valid',
  'certified',
  'selectable',
  'existing-only',
]);
export const SELECTABLE_SUPPORT_STATES = Object.freeze(['selectable', 'certified']);
export const RELEASE_CHANNELS = Object.freeze(['stable', 'candidate', 'preview']);

// Bump when capability evidence changes, not when a storage adapter changes.
// Promotion must re-read stale evidence from the immutable closure.
export const FIDELITY_EVIDENCE_REVISION = 8;

export class ReleaseRegistryError extends Error {
  constructor(code, message, { cause, details = null } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'ReleaseRegistryError';
    this.code = code;
    this.details = details;
  }
}

export const isReleaseRegistryError = (error) => error instanceof ReleaseRegistryError;

export const assertChannel = (channel) => {
  if (!RELEASE_CHANNELS.includes(channel))
    throw new ReleaseRegistryError(
      'release_channel_invalid',
      `release-registry: channel must be one of ${RELEASE_CHANNELS.join(', ')}`,
      { details: { channel: String(channel ?? '') } },
    );
  return channel;
};

export const assertSupportState = (supportState) => {
  if (!SUPPORT_STATES.includes(supportState))
    throw new ReleaseRegistryError(
      'release_state_invalid',
      `release-registry: supportState must be one of ${SUPPORT_STATES.join(', ')}`,
      { details: { supportState: String(supportState ?? '') } },
    );
  return supportState;
};

export const assertRevision = (revision, field) => {
  if (!Number.isInteger(revision) || revision < 1)
    throw new ReleaseRegistryError(
      'release_revision_invalid',
      `release-registry: ${field} must be a positive integer`,
      { details: { [field]: revision ?? null } },
    );
  return revision;
};

export const paddedUpstreamVersion = (upstreamVersion) =>
  String(upstreamVersion ?? '')
    .split('.')
    .map((segment) => (/^\d+$/.test(segment) ? segment.padStart(6, '0') : segment))
    .join('.');

export const profileIsRunnable = (profile) => Boolean(profile) && profile.trustTier !== 'T0';
export const isImporterStale = (item) =>
  Number(item?.importerRevision ?? AIDLC_RELEASE_IMPORTER_REVISION) <
  AIDLC_RELEASE_IMPORTER_REVISION;
export const hasCurrentFidelityEvidence = (release) =>
  Array.isArray(release.fidelityGaps) &&
  Number(release.fidelityEvidenceRevision) >= FIDELITY_EVIDENCE_REVISION;

export const offersConstructionAutonomy = (fidelityGaps) =>
  constructionAutonomyApplies({ capabilities: protocolCapabilitiesFromEvidence(fidelityGaps) });

export const releaseToApi = (item) =>
  item
    ? {
        releaseId: item.releaseId,
        sourceSha: item.sourceSha,
        importerRevision: item.importerRevision,
        closureDigest: item.closureDigest,
        manifestKey: item.manifestKey,
        catalogKey: item.catalogKey,
        profileId: item.profileId,
        sourceRepository: item.sourceRepository ?? null,
        custom: item.custom === true,
        upstreamVersion: item.upstreamVersion ?? null,
        upstreamChannel: item.upstreamChannel ?? null,
        trustTier: item.trustTier ?? null,
        supportState: item.supportState,
        structurallyValid: item.structurallyValid === true,
        visible: item.visible === true,
        runnable: item.runnable === true,
        constructionAutonomy: offersConstructionAutonomy(item.fidelityGaps),
        notes: item.notes ?? null,
        registeredAt: item.registeredAt ?? null,
        registeredBy: item.registeredBy ?? null,
        updatedAt: item.updatedAt ?? null,
        updatedBy: item.updatedBy ?? null,
        certifiedAt: item.certifiedAt ?? null,
        certifiedBy: item.certifiedBy ?? null,
        importerStale: isImporterStale(item),
        importerHistory: item.importerHistory ?? [],
        fidelityGaps: Array.isArray(item.fidelityGaps) ? item.fidelityGaps : null,
        unhonouredValues: Array.isArray(item.fidelityGaps)
          ? unhonouredValues({ fidelityGaps: item.fidelityGaps })
          : null,
        fidelityEvidenceStale: !hasCurrentFidelityEvidence(item),
        revision: item.revision ?? 1,
      }
    : null;

// Storage addresses and operator identities never belong in a user's picker.
export const releaseToSelectionApi = (item) =>
  item
    ? {
        releaseId: item.releaseId,
        upstreamVersion: item.upstreamVersion ?? null,
        upstreamChannel: item.upstreamChannel ?? null,
        profileId: item.profileId,
        supportState: item.supportState,
        trustTier: item.trustTier ?? null,
        visible: item.visible === true,
        runnable: item.runnable === true,
        constructionAutonomy: offersConstructionAutonomy(item.fidelityGaps),
        ...(item.certifiedAt ? { certifiedAt: item.certifiedAt } : {}),
      }
    : null;

export const channelToApi = (item) =>
  item
    ? {
        channel: item.channel,
        releaseId: item.releaseId,
        revision: item.revision ?? 1,
        updatedAt: item.updatedAt ?? null,
        updatedBy: item.updatedBy ?? null,
      }
    : null;
export const channelToSelectionApi = (item) =>
  item ? { channel: item.channel, releaseId: item.releaseId, revision: item.revision ?? 1 } : null;

export const releasePinFromRecord = (release) => ({
  releaseId: release.releaseId,
  sourceSha: release.sourceSha,
  importerRevision: release.importerRevision,
  closureDigest: release.closureDigest,
  catalogKey: release.catalogKey,
  manifestKey: release.manifestKey,
  ...(release.custom === true
    ? { custom: true, sourceRepository: release.sourceRepository ?? null }
    : {}),
});

export const assertManifestMatchesProfile = ({ manifest, profile }) => {
  if (manifest.releaseId !== profile.releaseId)
    throw new ReleaseRegistryError(
      'release_conflict',
      `release-registry: the manifest published for profile ${profile.id} names release ${String(manifest.releaseId)}, not ${profile.releaseId}`,
      {
        details: {
          profileId: profile.id,
          profileReleaseId: profile.releaseId,
          manifestReleaseId: manifest.releaseId ?? null,
        },
      },
    );
  return manifest;
};

export const initialReleaseRecord = ({ manifest, profile, fidelityGaps, actor, now }) => {
  assertManifestMatchesProfile({ manifest, profile });
  const structurallyValid = manifest.compatibility?.structurallyValid === true;
  const keyArgs = releaseKeyArgs(manifest);
  return {
    releaseId: manifest.releaseId,
    sourceSha: manifest.sourceSha,
    importerRevision: manifest.importerRevision,
    closureDigest: manifest.closureDigest,
    manifestKey: releaseManifestKey(keyArgs),
    catalogKey: releaseCatalogKey(keyArgs),
    profileId: profile.id,
    sourceRepository: manifest.sourceRepository ?? null,
    custom: profile.custom === true,
    upstreamVersion: profile.upstreamVersion ?? null,
    upstreamChannel: profile.upstreamChannel ?? null,
    trustTier: profile.trustTier ?? null,
    supportState: structurallyValid ? 'structurally-valid' : 'importable',
    structurallyValid,
    fidelityGaps,
    fidelityEvidenceRevision: FIDELITY_EVIDENCE_REVISION,
    visible: false,
    runnable: profileIsRunnable(profile),
    notes: null,
    registeredAt: now,
    registeredBy: actor,
    updatedAt: now,
    updatedBy: actor,
    certifiedAt: null,
    certifiedBy: null,
    revision: 1,
  };
};

export const assertFidelityGapsHonoured = ({ release, fidelityGaps }) => {
  const gaps = unhonouredValues({ fidelityGaps });
  if (gaps.length > 0)
    throw new ReleaseRegistryError(
      'release_capability_unhandled',
      `release-registry: ${release.releaseId} authors behavior this build cannot honour`,
      { details: { gaps } },
    );
  return fidelityGaps;
};

export const isSelectableRecord = (release) =>
  release?.runnable === true &&
  release?.visible === true &&
  SELECTABLE_SUPPORT_STATES.includes(release?.supportState);
export const isStableEligible = (release) =>
  release?.supportState === 'certified' ||
  profileFor(release?.profileId)?.currentPlatformBaseline === true;
export const satisfiesChannel = (release, channel) =>
  isSelectableRecord(release) && (channel !== 'stable' || isStableEligible(release));

// Refuse only worsening a satisfied pointer; already-stranded rows must remain repairable.
export const channelsBrokenBy = (next, channelsByName, current = null) =>
  Object.entries(channelsByName ?? {})
    .filter(([channel, pointer]) => {
      if (pointer?.releaseId !== next.releaseId) return false;
      if (current && !satisfiesChannel(current, channel)) return false;
      return !satisfiesChannel(next, channel);
    })
    .map(([channel]) => channel);

export const assertSelectableRecord = (release) => {
  if (!isSelectableRecord(release))
    throw new ReleaseRegistryError(
      'release_not_selectable',
      `release-registry: release ${release.releaseId} is not selectable for new intents`,
      {
        details: {
          releaseId: release.releaseId,
          supportState: release.supportState,
          visible: release.visible === true,
          runnable: release.runnable === true,
        },
      },
    );
  return release;
};

// Returns a proposed state, never a promotion. The storage owner must verify
// immutable closure evidence before making a needsFidelity decision durable.
export const prepareReleaseUpdate = ({ current, patch, actor, now }) => {
  const next = { ...current };
  if (patch.supportState !== undefined) {
    next.supportState = assertSupportState(patch.supportState);
    if (next.supportState === 'certified') {
      next.certifiedAt = now;
      next.certifiedBy = actor;
    } else if (current.supportState === 'certified') {
      next.certifiedAt = null;
      next.certifiedBy = null;
    }
  }
  if (patch.visible !== undefined) {
    if (typeof patch.visible !== 'boolean')
      throw new ReleaseRegistryError(
        'release_state_invalid',
        'release-registry: visible must be a boolean',
      );
    next.visible = patch.visible;
  }
  if (patch.notes !== undefined) {
    if (patch.notes !== null && typeof patch.notes !== 'string')
      throw new ReleaseRegistryError(
        'release_state_invalid',
        'release-registry: notes must be a string or null',
      );
    next.notes = patch.notes;
  }
  const needsFidelity =
    (patch.supportState !== undefined && SELECTABLE_SUPPORT_STATES.includes(next.supportState)) ||
    (patch.visible === true &&
      current.visible !== true &&
      SELECTABLE_SUPPORT_STATES.includes(next.supportState));
  if (needsFidelity) {
    const runnable = next.runnable === true || current.custom === true;
    if (!runnable || next.structurallyValid !== true)
      throw new ReleaseRegistryError(
        'release_not_selectable',
        `release-registry: ${current.releaseId} cannot become selectable — it is not a runnable, structurally-valid release`,
        {
          details: {
            releaseId: current.releaseId,
            runnable,
            structurallyValid: next.structurallyValid === true,
          },
        },
      );
  }
  return { next, needsFidelity };
};

export const closurePointer = (item) => ({
  importerRevision: item.importerRevision,
  closureDigest: item.closureDigest,
  manifestKey: item.manifestKey,
  catalogKey: item.catalogKey,
});

export const assertReleaseUpgradeProvenance = ({ current, manifest }) => {
  const custom = current.custom === true;
  const registeredRepository =
    current.sourceRepository ?? (custom ? null : OFFICIAL_AIDLC_REPOSITORY);
  const mismatched = [
    ['releaseId', manifest.releaseId, current.releaseId],
    ['profileId', manifest.profileId, current.profileId],
    ['trustTier', manifest.trustTier ?? null, current.trustTier ?? null],
    [
      'sourceRepository',
      manifest.sourceRepository ?? (custom ? null : OFFICIAL_AIDLC_REPOSITORY),
      registeredRepository,
    ],
    ['custom', manifest.custom === true, custom],
  ].filter(([, published, registered]) => published !== registered);
  if (mismatched.length)
    throw new ReleaseRegistryError(
      'release_conflict',
      `release-registry: the importer revision ${manifest.importerRevision} manifest does not describe ${current.releaseId} (${mismatched.map(([field]) => field).join(', ')})`,
      {
        details: {
          releaseId: current.releaseId,
          importerRevision: manifest.importerRevision,
          fields: mismatched.map(([field]) => field),
        },
      },
    );
  return registeredRepository;
};

export const prepareReleaseUpgrade = ({ current, manifest, fidelityGaps, actor, now }) => {
  const registeredRepository = assertReleaseUpgradeProvenance({ current, manifest });
  const structurallyValid = manifest.compatibility?.structurallyValid === true;
  if (isSelectableRecord(current)) assertFidelityGapsHonoured({ release: current, fidelityGaps });
  if (current.structurallyValid === true && !structurallyValid)
    throw new ReleaseRegistryError(
      'release_not_selectable',
      `release-registry: the importer revision ${manifest.importerRevision} closure of ${current.releaseId} is not structurally valid; the registered one is`,
      { details: { releaseId: current.releaseId, importerRevision: manifest.importerRevision } },
    );
  const pointer = {
    importerRevision: manifest.importerRevision,
    closureDigest: manifest.closureDigest,
    manifestKey: releaseManifestKey(releaseKeyArgs(manifest)),
    catalogKey: releaseCatalogKey(releaseKeyArgs(manifest)),
  };
  return {
    ...current,
    ...pointer,
    sourceRepository: registeredRepository,
    structurallyValid,
    fidelityGaps,
    fidelityEvidenceRevision: FIDELITY_EVIDENCE_REVISION,
    importerHistory: [
      ...(current.importerHistory ?? []),
      {
        from: closurePointer(current),
        to: closurePointer(pointer),
        upgradedAt: now,
        upgradedBy: actor,
      },
    ],
    revision: Number(current.revision ?? 1) + 1,
    updatedAt: now,
    updatedBy: actor,
  };
};
