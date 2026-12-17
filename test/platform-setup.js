import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { DynamoDBClient, ListTablesCommand } from '@aws-sdk/client-dynamodb';
import { BlobServiceClient } from '@azure/storage-blob';
import { createDatabase, migrateDatabase } from '../lambda/shared/platform/postgres/database.js';

const exec = promisify(execFile);
const containers = [];
const docker = async (args) => (await exec('docker', args, { timeout: 180_000 })).stdout.trim();
const start = async (kind, image, port, options = [], command = []) => {
  const name = `aidlc-platform-test-${kind}-${randomUUID()}`;
  await docker([
    'run',
    '--detach',
    '--rm',
    '--name',
    name,
    '--label',
    'aidlc.platform-test=true',
    '--publish',
    `127.0.0.1::${port}`,
    ...options,
    image,
    ...command,
  ]);
  containers.push(name);
  const published = await docker(['port', name, `${port}/tcp`]);
  const match = /^127\.0\.0\.1:(\d+)$/.exec(published);
  if (!match) throw new Error('Platform tests require loopback container ports');
  return match[1];
};

export async function setup() {
  const context = await docker(['context', 'show']);
  const endpoint =
    (!process.env.DOCKER_CONTEXT && process.env.DOCKER_HOST) ||
    (await docker(['context', 'inspect', context, '--format', '{{.Endpoints.docker.Host}}']));
  if (!endpoint.startsWith('unix://'))
    throw new Error('Platform tests require a local Docker engine');
  try {
    const password = randomUUID();
    const port = await start('postgres', 'postgres:17.7-alpine', 5432, [
      '--env',
      `POSTGRES_PASSWORD=${password}`,
      '--env',
      'POSTGRES_DB=aidlc_test',
    ]);
    const databaseUrl = new URL('postgresql://127.0.0.1/aidlc_test');
    databaseUrl.port = port;
    databaseUrl.username = 'postgres';
    databaseUrl.password = password;
    process.env.PLATFORM_TEST_DATABASE = databaseUrl.href;
    const db = createDatabase({
      provider: 'local',
      connectionString: process.env.PLATFORM_TEST_DATABASE,
    });
    try {
      const deadline = Date.now() + 90_000;
      for (;;) {
        try {
          await db.query('SELECT 1');
          break;
        } catch (error) {
          if (
            Date.now() >= deadline ||
            (!['ECONNREFUSED', '57P03', 'ECONNRESET'].includes(error.code) &&
              error.message !== 'Connection terminated unexpectedly')
          )
            throw error;
          await sleep(500);
        }
      }
      await migrateDatabase(db);
    } finally {
      await db.end();
    }
    const dynamo = await start('dynamodb', 'amazon/dynamodb-local:2.5.2', 8000);
    process.env.DYNAMODB_LOCAL_ENDPOINT = `http://127.0.0.1:${dynamo}`;
    const ddb = new DynamoDBClient({
      endpoint: process.env.DYNAMODB_LOCAL_ENDPOINT,
      region: 'us-east-1',
      credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
      maxAttempts: 1,
    });
    try {
      const deadline = Date.now() + 90_000;
      for (;;) {
        try {
          await ddb.send(new ListTablesCommand({ Limit: 1 }));
          break;
        } catch (error) {
          if (
            Date.now() >= deadline ||
            !['ECONNREFUSED', 'ECONNRESET', 'TimeoutError'].includes(error.code ?? error.name)
          )
            throw error;
          await sleep(500);
        }
      }
    } finally {
      ddb.destroy();
    }
    const azuriteKey = Buffer.from('disposable-local-platform-test-key').toString('base64');
    const blobPort = await start(
      'azurite',
      'mcr.microsoft.com/azure-storage/azurite:3.35.0',
      10000,
      ['--env', `AZURITE_ACCOUNTS=platformtest:${azuriteKey}`],
      ['azurite-blob', '--blobHost', '0.0.0.0', '--skipApiVersionCheck', '--silent'],
    );
    process.env.PLATFORM_TEST_BLOB_CONNECTION = `DefaultEndpointsProtocol=http;AccountName=platformtest;AccountKey=${azuriteKey};BlobEndpoint=http://127.0.0.1:${blobPort}/platformtest`;
    const blobs = BlobServiceClient.fromConnectionString(
      process.env.PLATFORM_TEST_BLOB_CONNECTION,
      { retryOptions: { maxTries: 1 } },
    );
    const blobDeadline = Date.now() + 90_000;
    for (;;) {
      try {
        await blobs.getAccountInfo();
        break;
      } catch (error) {
        if (Date.now() >= blobDeadline || !['ECONNREFUSED', 'ECONNRESET'].includes(error.code))
          throw error;
        await sleep(500);
      }
    }
  } catch (error) {
    await teardown();
    throw error;
  }
}

export async function teardown() {
  const failures = [];
  for (const name of containers.splice(0).toReversed()) {
    try {
      await docker(['stop', '--timeout', '10', name]);
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length)
    throw new AggregateError(failures, 'Could not stop task-owned platform test containers');
}
