// Published importer identities are immutable. Add a revision rather than
// changing the fingerprint of a closure that existing executions can reference.
export const AIDLC_RELEASE_IMPORTER_REVISION = 6;
export const FIRST_FINGERPRINTED_IMPORTER_REVISION = 2;
export const AIDLC_RELEASE_MAPPER_FINGERPRINTS = Object.freeze({
  2: '2f286898897690966ec322ca6a02d96362e765d64e661abe583a9f9acc7bb83e',
  3: '542f0c80fd45edb73ebb3084f075890394b0581fbf4ae2008192a6f74cceb8ea',
  4: '542f0c80fd45edb73ebb3084f075890394b0581fbf4ae2008192a6f74cceb8ea',
  5: '542f0c80fd45edb73ebb3084f075890394b0581fbf4ae2008192a6f74cceb8ea',
  6: '18d428195d5b010f89657b37e4942877c696d03c9e3c9d8406bc3778759d86ac',
});
export const pinnedMapperFingerprint = (importerRevision) =>
  AIDLC_RELEASE_MAPPER_FINGERPRINTS[importerRevision] ?? null;
