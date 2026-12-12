import { isCommitSha } from './aidlc-ref.js';
import { CustomSourceError, parseRepositorySlug } from './aidlc-custom-source.js';

const OFFICIAL_AIDLC_REPOSITORY = 'awslabs/aidlc-workflows';

// Exact source commits are the compatibility identity. Tags and human-readable
// versions are labels only and must never be followed dynamically.
//
// `runtimeReleaseTag` names the official release whose runtime asset carries
// this commit's native harness distributions, for releases that no longer
// commit them at `dist/` (2.8.2 onwards). It only locates the asset: a native
// export refuses one whose release was not built from `upstreamRef`.
// `runtimeSha256` is the SHA-256 of that asset (aidlc-runtime-<version>.tar.gz),
// reviewed with the profile: the export refuses any other asset, even one
// whose release checksums.txt was replaced with it.
const AIDLC_COMPATIBILITY_PROFILES = Object.freeze({
  'current-stable': Object.freeze({
    id: 'current-stable',
    releaseId: 'aidlc:83ed7a812c4024904f2c5e4d744e28077e0a5acd',
    fixtureDigest: '7651ff897327b3d92fdea033e52f724686aeb274d144de50dbe034ef53180825',
    label: 'Collaborative stable',
    upstreamVersion: '2.3.3',
    upstreamRef: '83ed7a812c4024904f2c5e4d744e28077e0a5acd',
    upstreamChannel: 'commit',
    compatibilityStatus: 'current-baseline',
    frontmatterDialect: 'legacy',
    trustTier: 'T1',
    currentPlatformBaseline: true,
  }),
  'v2.6.18': Object.freeze({
    id: 'v2.6.18',
    releaseId: 'aidlc:fbb1460c5225657dac7f5a025657785751b41634',
    fixtureDigest: '78481064fda5ed0a6a1a5736182a22d187bb1c29d7b19cbc8715ed433e994e0c',
    label: 'AI-DLC 2.6.18',
    upstreamVersion: '2.6.18',
    upstreamRef: 'fbb1460c5225657dac7f5a025657785751b41634',
    upstreamChannel: 'tag-only',
    compatibilityStatus: 'candidate',
    frontmatterDialect: 'legacy',
    trustTier: 'T1',
    currentPlatformBaseline: false,
  }),
  'v2.7.0': Object.freeze({
    id: 'v2.7.0',
    releaseId: 'aidlc:96b11d39028955d4f92375e783525db5275cdfd8',
    fixtureDigest: 'ab4d05e351a618c3d1af8fa36a39c1c4367349db3f395d6cf079c688d594a186',
    label: 'AI-DLC 2.7.0',
    upstreamVersion: '2.7.0',
    upstreamRef: '96b11d39028955d4f92375e783525db5275cdfd8',
    upstreamChannel: 'stable',
    compatibilityStatus: 'candidate',
    frontmatterDialect: 'legacy',
    trustTier: 'T1',
    currentPlatformBaseline: false,
  }),
  'v2.8.2': Object.freeze({
    id: 'v2.8.2',
    releaseId: 'aidlc:355903d6dc8eb07d3c77180be5d40ed679d6a40f',
    fixtureDigest: '1f6cb7a38493e5640e9686d67670418697b374b3684c0cace745b3d42fe1a19e',
    label: 'AI-DLC 2.8.2',
    upstreamVersion: '2.8.2',
    upstreamRef: '355903d6dc8eb07d3c77180be5d40ed679d6a40f',
    runtimeReleaseTag: 'v2.8.2',
    runtimeSha256: '6d020cd60a66673dd20149e6155c99bba77930e829265e531c11eba6f71eb572',
    upstreamChannel: 'stable',
    compatibilityStatus: 'candidate',
    frontmatterDialect: 'invoke-template-v1',
    trustTier: 'T1',
    currentPlatformBaseline: false,
  }),
  'v2.9.0': Object.freeze({
    id: 'v2.9.0',
    releaseId: 'aidlc:22f5d1b15a064c9ae80046e5b1761d5877e2f69f',
    fixtureDigest: '0f226dae0bb9ad453ecb1f955306883e81a2c930864edc9c572940e6ec783641',
    label: 'AI-DLC 2.9.0',
    upstreamVersion: '2.9.0',
    upstreamRef: '22f5d1b15a064c9ae80046e5b1761d5877e2f69f',
    runtimeReleaseTag: 'v2.9.0',
    runtimeSha256: 'e66e864ac4c29f30024c32cab579eea3e0142a303596d2192b1c88b4ad69b25b',
    upstreamChannel: 'stable',
    compatibilityStatus: 'candidate',
    frontmatterDialect: 'invoke-template-v1',
    trustTier: 'T1',
    currentPlatformBaseline: false,
  }),
  // 2.11.0 promotes exactly like 2.8.2 and 2.9.0: an admin may make it
  // `selectable`, and `certified` if they decide to. It invokes engine commands
  // this runtime answers without reproducing — the same answered-not-reproduced
  // situation those two releases are already in — and what it supports,
  // approximates and refuses is published in
  // docs/concepts/aidlc-release-compatibility.md, which is the table the
  // administrator holds when they make that call. No intermediate release
  // (2.10.0) is admitted — an unknown profile stays `release_profile_unknown`.
  'v2.11.0': Object.freeze({
    id: 'v2.11.0',
    releaseId: 'aidlc:6a378b53c0a4fe0641ed7d8de8dfff94264d5b6a',
    fixtureDigest: '4a77093efb88810b0b4f93dde19c8cb9afe0c2c0955d3946dd1160592f0dc60b',
    label: 'AI-DLC 2.11.0',
    upstreamVersion: '2.11.0',
    upstreamRef: '6a378b53c0a4fe0641ed7d8de8dfff94264d5b6a',
    runtimeReleaseTag: 'v2.11.0',
    runtimeSha256: '68906435223b47d6dfda59d79def78974d7b37e38b5649a56402a0007a41fad4',
    upstreamChannel: 'stable',
    compatibilityStatus: 'candidate',
    frontmatterDialect: 'invoke-template-v1',
    trustTier: 'T1',
    currentPlatformBaseline: false,
  }),
  // 2.11.1 is a patch release on the 2.11 line, promoted exactly like 2.11.0,
  // with the same frontmatter dialect. It adds one engine command:
  // build-and-test's cross-unit coverage gate runs
  // `engine sensor-traceability --stage build-and-test`, a sensor run on
  // request, which this runtime refuses by name (INVOKE_FAMILY_FIDELITY in
  // aidlc-compatibility.js, and the dialect annex).
  'v2.11.1': Object.freeze({
    id: 'v2.11.1',
    releaseId: 'aidlc:895a35d86d20336d9b7bc4aedc9440e4a12c83ab',
    fixtureDigest: '68120a5f56138a4c6ffb09bb5be8748f2f4598687ab92b1e21b0eaef39d7087b',
    label: 'AI-DLC 2.11.1',
    upstreamVersion: '2.11.1',
    upstreamRef: '895a35d86d20336d9b7bc4aedc9440e4a12c83ab',
    runtimeReleaseTag: 'v2.11.1',
    runtimeSha256: '9f213c8254e646123b3f4bcefe347a61c95c72fee9fda4bf9afab42ccb20f44a',
    upstreamChannel: 'stable',
    compatibilityStatus: 'candidate',
    frontmatterDialect: 'invoke-template-v1',
    trustTier: 'T1',
    currentPlatformBaseline: false,
  }),
  // 2.11.3 rolls up the 2.11.2 patch line. Its authored methodology keeps
  // 2.11.1's frontmatter dialect, scope settings and sensor declarations; its
  // sensor-on-request and dispatcher changes are not reproduced (see the
  // compatibility guide). The compatibility matrix verifies its full imported
  // catalog and command fidelity before administrators can promote it. Its
  // runtime is published by the preview release built from this commit; the
  // later v2.11.3 tag names a different commit.
  'v2.11.3': Object.freeze({
    id: 'v2.11.3',
    releaseId: 'aidlc:63fd2901947ece8c5ad0cd831cdf5934a9666d47',
    fixtureDigest: '59636c597c6d96505ca89f94a6c76a9a24d2be48946d7c89b7a37febfb10366a',
    label: 'AI-DLC 2.11.3',
    upstreamVersion: '2.11.3',
    upstreamRef: '63fd2901947ece8c5ad0cd831cdf5934a9666d47',
    runtimeReleaseTag: 'v2.11.3-preview.20261103.1',
    runtimeSha256: 'c45402ec491a9b7b899a5b6082e55f89ee132241e589ecc507f8337550b71d35',
    upstreamChannel: 'stable',
    compatibilityStatus: 'candidate',
    frontmatterDialect: 'invoke-template-v1',
    trustTier: 'T1',
    currentPlatformBaseline: false,
  }),
  // 2.11.4 changes the CLI harnesses and installer; its authored methodology
  // keeps 2.11.3's frontmatter dialect, engine commands and sensors, including
  // the requirements-analysis outputs value that needs quoting.
  'v2.11.4': Object.freeze({
    id: 'v2.11.4',
    releaseId: 'aidlc:61fdb122428d86b56b7e8d598787095f2c97d3e1',
    fixtureDigest: 'a4e5a65596d45e6d2205e0737e5bd24f8785da0022a2f3ff69c1ce3cfb89181c',
    label: 'AI-DLC 2.11.4',
    upstreamVersion: '2.11.4',
    upstreamRef: '61fdb122428d86b56b7e8d598787095f2c97d3e1',
    runtimeReleaseTag: 'v2.11.4',
    runtimeSha256: '7ce9fff012b50a88730bac76d45e8509a269a5385968fdf2f4fcf33f30696335',
    upstreamChannel: 'stable',
    compatibilityStatus: 'candidate',
    frontmatterDialect: 'invoke-template-v1',
    trustTier: 'T1',
    currentPlatformBaseline: false,
  }),
  // 2.11.5 keeps 2.11.4's frontmatter dialect, engine commands and sensors,
  // including the requirements-analysis outputs value that needs quoting; its
  // Units Generation consumes the Refined Mockups artifacts as optional inputs.
  'v2.11.5': Object.freeze({
    id: 'v2.11.5',
    releaseId: 'aidlc:30d674ed196c7051222130ce344bf513c82eff2b',
    fixtureDigest: '869bcb164c0b6e3683106e488529db6bface354cff3dfb68231ad13811fce9ab',
    label: 'AI-DLC 2.11.5',
    upstreamVersion: '2.11.5',
    upstreamRef: '30d674ed196c7051222130ce344bf513c82eff2b',
    runtimeReleaseTag: 'v2.11.5',
    runtimeSha256: '5812f60f263b6b41d555bc57040c33c803100476a8378075bcd1568b48f69bed',
    upstreamChannel: 'stable',
    compatibilityStatus: 'candidate',
    frontmatterDialect: 'invoke-template-v1',
    trustTier: 'T1',
    currentPlatformBaseline: false,
  }),
  // 2.12.0 keeps 2.11.5's frontmatter dialect, engine commands and sensor
  // commands, including the requirements-analysis outputs value that needs
  // quoting; its Units Generation may give each Unit its likely repos in the
  // edge block.
  'v2.12.0': Object.freeze({
    id: 'v2.12.0',
    releaseId: 'aidlc:a278ff752ef08068e491adaebd191767e4e203d9',
    fixtureDigest: 'bb4d6e5306253276384d0f78fe66787a7b607609dbbd5ce7c5644cd34987ad94',
    label: 'AI-DLC 2.12.0',
    upstreamVersion: '2.12.0',
    upstreamRef: 'a278ff752ef08068e491adaebd191767e4e203d9',
    runtimeReleaseTag: 'v2.12.0',
    runtimeSha256: '8d860e5e4bc367d13590442e9a615a2e42016a21eff68d25e5f759c5e34ff2cc',
    upstreamChannel: 'stable',
    compatibilityStatus: 'candidate',
    frontmatterDialect: 'invoke-template-v1',
    trustTier: 'T1',
    currentPlatformBaseline: false,
  }),
});

const profileFor = (profileIdOrRef) => {
  const direct = Object.hasOwn(AIDLC_COMPATIBILITY_PROFILES, profileIdOrRef)
    ? AIDLC_COMPATIBILITY_PROFILES[profileIdOrRef]
    : null;
  if (direct) return direct;
  return (
    Object.values(AIDLC_COMPATIBILITY_PROFILES).find(
      (profile) => profile.upstreamRef === profileIdOrRef,
    ) ?? null
  );
};

// The official profile ids a custom fork may borrow a PARSING DIALECT from.
// This is not a trust grant: the base profile only says how to read the fork's
// frontmatter, never that the fork inherits the base's trust tier or support.
const CUSTOM_BASE_PROFILE_IDS = Object.freeze(Object.keys(AIDLC_COMPATIBILITY_PROFILES));

/**
 * Synthesizes the compatibility profile for one custom fork commit.
 *
 * Custom forks are deliberately NOT members of `AIDLC_COMPATIBILITY_PROFILES`:
 * that allowlist is what `profileFor` answers from, and every selection and
 * execution gate treats an unknown profile as fatal. Keeping the allowlist
 * closed means a custom fork can be analyzed and imported by passing this
 * object explicitly, while no id lookup anywhere can ever resurface it.
 *
 * The result is always T0 and `custom: true`, so the fork is registered
 * non-runnable (release-registry `profileIsRunnable`). It becomes runnable only
 * when an admin promotes it and the same fidelity guard as an official release
 * accepts it, and its closure then resolves only through a pin that names it as
 * a fork (release-resolver `release_not_runnable`).
 */
const customProfile = ({ repository, sha, baseProfileId }) => {
  const { repository: slug } = parseRepositorySlug(repository);
  if (slug === OFFICIAL_AIDLC_REPOSITORY) {
    throw new CustomSourceError(
      'custom_repository_official',
      `aidlc-compatibility-profiles: ${OFFICIAL_AIDLC_REPOSITORY} is the official repository — use its allowlisted profile instead of a custom source`,
      { details: { repository: slug } },
    );
  }
  if (!isCommitSha(sha)) {
    throw new CustomSourceError(
      'custom_sha_invalid',
      `aidlc-compatibility-profiles: a custom source requires a full 40-hex commit SHA, got "${String(sha)}"`,
      { details: { sha: String(sha ?? '') } },
    );
  }
  const baseProfile = Object.hasOwn(AIDLC_COMPATIBILITY_PROFILES, baseProfileId)
    ? AIDLC_COMPATIBILITY_PROFILES[baseProfileId]
    : null;
  if (!baseProfile) {
    throw new CustomSourceError(
      'custom_base_profile_unknown',
      `aidlc-compatibility-profiles: base dialect profile must be one of ${CUSTOM_BASE_PROFILE_IDS.join(', ')}, got "${String(baseProfileId)}"`,
      { details: { baseProfileId: String(baseProfileId ?? '') } },
    );
  }
  const upstreamRef = String(sha).toLowerCase();
  const identity = `${slug}@${upstreamRef}`;
  return Object.freeze({
    id: `custom:${identity}`,
    releaseId: `aidlc-custom:${identity}`,
    upstreamRef,
    upstreamVersion: `custom (${baseProfile.upstreamVersion} dialect)`,
    upstreamChannel: 'custom',
    baseProfileId: baseProfile.id,
    frontmatterDialect: baseProfile.frontmatterDialect,
    trustTier: 'T0',
    currentPlatformBaseline: false,
    custom: true,
    sourceRepository: slug,
  });
};

const isCustomProfile = (profile) => profile?.custom === true;

export {
  AIDLC_COMPATIBILITY_PROFILES,
  CUSTOM_BASE_PROFILE_IDS,
  CustomSourceError,
  OFFICIAL_AIDLC_REPOSITORY,
  customProfile,
  isCustomProfile,
  profileFor,
};
export default {
  AIDLC_COMPATIBILITY_PROFILES,
  CUSTOM_BASE_PROFILE_IDS,
  CustomSourceError,
  OFFICIAL_AIDLC_REPOSITORY,
  customProfile,
  isCustomProfile,
  profileFor,
};
