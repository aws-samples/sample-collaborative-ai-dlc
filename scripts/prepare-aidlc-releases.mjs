// Publish and register the official catalogs after the seed Lambda is deployed.
// Registration does not approve a version or change an existing channel.
import { LambdaClient, InvokeCommand } from '@aws-sdk/client-lambda';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { AIDLC_COMPATIBILITY_PROFILES } from '../lambda/shared/aidlc-compatibility-profiles.js';
import { AIDLC_RELEASE_IMPORTER_REVISION } from '../lambda/shared/aidlc-release-importer.js';

const PREPARED = ['registered', 'already-registered', 'upgraded'];
// The registry declined to move this version's record to the new closure, for
// a reason an admin resolves; the closure is published and the record unchanged.
const KEPT_ON_OLDER_CLOSURE = 'upgrade-refused';

export async function prepareSupportedReleases({
  invoke,
  onPrepared = () => {},
  onKept = () => {},
}) {
  const prepared = [];
  const profiles = Object.values(AIDLC_COMPATIBILITY_PROFILES);
  for (const [index, profile] of profiles.entries()) {
    const response = await invoke({
      prepareRelease: true,
      profile: profile.id,
      importerRevision: AIDLC_RELEASE_IMPORTER_REVISION,
    });
    if (response.FunctionError || response.StatusCode !== 200) {
      throw new Error(
        `AI-DLC ${profile.upstreamVersion} preparation failed. Check the seed Lambda logs.`,
      );
    }
    let result;
    try {
      result = JSON.parse(new TextDecoder().decode(response.Payload));
    } catch {
      throw new Error(
        `AI-DLC ${profile.upstreamVersion} preparation returned an invalid response.`,
      );
    }
    if (
      result.mode !== 'prepareRelease' ||
      result.profile !== profile.id ||
      result.releaseId !== profile.releaseId ||
      result.sourceSha !== profile.upstreamRef ||
      result.importerRevision !== AIDLC_RELEASE_IMPORTER_REVISION ||
      ![...PREPARED, KEPT_ON_OLDER_CLOSURE].includes(result.registration)
    ) {
      throw new Error(
        `AI-DLC ${profile.upstreamVersion} was not prepared by the deployed importer.`,
      );
    }
    prepared.push(result);
    const position = { done: index + 1, total: profiles.length };
    if (result.registration === KEPT_ON_OLDER_CLOSURE) onKept(profile, result);
    else onPrepared(profile, position);
  }
  return prepared;
}

// Each version takes a few seconds; the count shows how many are left.
export function preparedMessage(profile, { done, total }) {
  return `Prepared AI-DLC ${profile.upstreamVersion} (${done}/${total}).`;
}

async function main() {
  const functionName = process.env.SEED_BLOCKS_FUNCTION;
  const region = process.env.AWS_REGION;
  if (!functionName || !region)
    throw new Error('SEED_BLOCKS_FUNCTION and AWS_REGION are required.');
  const client = new LambdaClient({ region, maxAttempts: 1 });
  try {
    await prepareSupportedReleases({
      invoke: (event) =>
        client.send(
          new InvokeCommand({
            FunctionName: functionName,
            InvocationType: 'RequestResponse',
            Payload: Buffer.from(JSON.stringify(event)),
          }),
          { abortSignal: AbortSignal.timeout(330_000) },
        ),
      onPrepared: (profile, position) => console.log(preparedMessage(profile, position)),
      onKept: (profile, result) =>
        console.warn(
          `AI-DLC ${profile.upstreamVersion} stays on importer revision ${result.registeredImporterRevision} (${result.upgradeRefusal}). Upgrade it from the admin AI-DLC releases tab.`,
        ),
    });
  } finally {
    client.destroy();
  }
}

// Real paths on both sides: Node runs a module by its real path, so a script
// reached through a symlinked folder would otherwise never run.
if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
