import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const root = new URL('../../../', import.meta.url);
const appId = `Collaborative_AI-DLC-${JSON.parse(readFileSync(new URL('package.json', root))).version}`;

// Powertools mutates the environment at import time. A fresh process exercises
// the installed packages without sharing module caches or Vitest's SDK mocks.
const probe = `
  await import('@aws-lambda-powertools/logger');
  const { DynamoDBClient, ListTablesCommand } = await import('@aws-sdk/client-dynamodb');
  const warnings = [];
  const headers = [];
  const client = new DynamoDBClient({
    region: 'us-east-1',
    credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
    logger: { warn: (message) => warnings.push(message), debug() {}, info() {}, error() {} },
    requestHandler: {
      async handle(request) {
        headers.push(request.headers['user-agent']);
        return { response: {
          statusCode: 200,
          headers: { 'content-type': 'application/x-amz-json-1.0' },
          body: Buffer.from('{"TableNames":[]}')
        } };
      }
    }
  });
  for (let i = 0; i < 3; i++) await client.send(new ListTablesCommand({}));
  client.destroy();
  console.log(JSON.stringify({ appId: process.env.AWS_SDK_UA_APP_ID, warnings, headers }));
`;

describe.each([
  ['Lambda workspaces', root],
  ['Yjs container dependencies', new URL('lambda/yjs-server/', root)],
])('AWS SDK application ID: %s', (_name, cwd) => {
  it.each([true, false])('Powertools opt-out=%s controls import-time mutation', (disabled) => {
    const result = spawnSync(process.execPath, ['--input-type=module', '--eval', probe], {
      cwd,
      encoding: 'utf8',
      timeout: 15_000,
      env: {
        ...process.env,
        AWS_EXECUTION_ENV: 'AWS_Lambda_nodejs22.x',
        AWS_SDK_UA_APP_ID: appId,
        POWERTOOLS_SDK_UA_APP_ID_DISABLED: String(disabled),
      },
    });
    expect(result.status, result.stderr || result.error?.message).toBe(0);
    const actual = JSON.parse(result.stdout);
    expect(actual.headers).toHaveLength(3);
    if (disabled) {
      expect(actual.appId).toBe(appId);
      expect(actual.appId.length).toBeLessThanOrEqual(50);
      expect(actual.warnings).toEqual([]);
      for (const header of actual.headers) {
        expect(header).toContain(`app/${appId}`);
        expect(header).not.toContain('PTEnv');
      }
    } else {
      // Control: the same real SDK still detects the original failure without
      // the opt-out, so the success case cannot silently pass on an old release.
      expect(actual.appId.length).toBeGreaterThan(50);
      expect(actual.warnings.filter((message) => message.includes('50 characters'))).toHaveLength(
        3,
      );
    }
  });
});
