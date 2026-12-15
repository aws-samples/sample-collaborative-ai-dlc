// Idempotent additive index backfill for fresh and existing installations.
// deploy-terraform.sh runs this after all credential-selection and process
// writers have been deployed; direct Terraform users run it after apply.
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createAgentConnectionRepository } from '../lambda/shared/agent-connection-repository.js';

// One sentence for the deployment output. The table name stays out of it:
// public CI logs carry this line. initializeInventory reports
// initialized: false when the readiness marker already exists.
export function describeInventory({ initialized, records }) {
  if (!initialized) return 'Agent authentication inventory: already initialized.';
  return `Agent authentication inventory: initialized, ${records} records indexed.`;
}

async function main() {
  const tableName = process.env.V2_PROCESS_TABLE;
  if (!tableName) throw new Error('V2_PROCESS_TABLE is required');
  const client = new DynamoDBClient({});
  try {
    const repository = createAgentConnectionRepository({
      ddb: DynamoDBDocumentClient.from(client),
      tableName,
    });
    console.log(describeInventory(await repository.initializeInventory()));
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
  await main();
}
