// engine-data: the server side of the runtime's methodology catalog.
//
// Each catalog call arrives as `{ op: 'catalog.<name>', args: [input], grant }`
// and is authorized on its own:
//   1. the grant is verified and must be an engine grant (execution, stage or
//      conflict). The catalog is global read-only content, so there is no META
//      or pin-equality check: a draft compose reads it before any execution
//      exists, and release integrity stays with the loader's own checks;
//   2. the op must be on the shared allowlist and its input must match the
//      strict schema (tenants SYSTEM|default, catalog key grammar);
//   3. the shared loader then runs over confined clients: every S3 read must be
//      a plain GetObject of a catalog key in the configured bucket, every
//      DynamoDB read a Get/Query of a SYSTEM or default block/workflow row in
//      the blocks table, or a Get of the release record a fork pin's promotion
//      check reads. That covers keys recovered from manifests, catalogs
//      and stored block rows, not only the request.
// A confinement violation anywhere inside the loader is a denial, even when the
// loader wrapped it in a release error.
import { GetObjectCommand } from '@aws-sdk/client-s3';
import { GetCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { createEngineCatalog } from '../shared/engine-catalog.js';
import { createCatalogGateway as createGateway } from '../shared/engine-data/catalog-gateway.js';
import { CATALOG_BLOCK_TYPES, CATALOG_TENANTS, isCatalogKey } from './catalog-schemas.js';
import { MAX_RESPONSE_BYTES, deny } from './gateway-common.js';

const TENANTS = CATALOG_TENANTS.join('|');
const TYPES = CATALOG_BLOCK_TYPES.join('|');
const BLOCK_PK = new RegExp(`^BLOCK#(?:${TENANTS})#(?:${TYPES})#[^#]`);
const BLOCK_SK = /^V#(?:latest|[1-9][0-9]*)$/;
// The release record a fork pin's promotion check reads (release-registry
// getRelease). Channel pointers and every other registry row stay out.
const RELEASE_RECORD_PK = /^AIDLC_RELEASE#[^#]/;
const RELEASE_RECORD_SK = 'META';
const CATALOG_GSI1_PK = new RegExp(`^TENANT#(?:${TENANTS})#(?:${TYPES})$`);
const WORKFLOW_PK = new RegExp(`^WF#(?:${TENANTS})#[^#]`);
const WORKFLOW_VERSION_PREFIX = /^V#[1-9][0-9]*#$/;
// The two key conditions the loader issues (block-loader and release-resolver
// name the version placeholder differently).
const WORKFLOW_CONDITIONS = new Map([
  ['pk = :pk AND begins_with(sk, :vp)', ':vp'],
  ['pk = :pk AND begins_with(sk, :v)', ':v'],
]);

const definedKeys = (input) => Object.keys(input).filter((key) => input[key] !== undefined);
const onlyKeys = (input, allowed) => definedKeys(input).every((key) => allowed.includes(key));

const confinedS3 = (s3, bucket) => ({
  send: async (command, ...rest) => {
    if (!(command instanceof GetObjectCommand)) deny('catalog_read_not_allowed');
    const { input } = command;
    if (
      !onlyKeys(input, ['Bucket', 'Key']) ||
      input.Bucket !== bucket ||
      !isCatalogKey(input.Key)
    ) {
      deny('catalog_key_not_allowed');
    }
    return s3.send(command, ...rest);
  },
});

const allowedQuery = (input) => {
  const values = input.ExpressionAttributeValues ?? {};
  if (input.IndexName === 'GSI1') {
    return (
      input.ConsistentRead === undefined &&
      input.KeyConditionExpression === 'GSI1PK = :pk' &&
      onlyKeys(values, [':pk']) &&
      CATALOG_GSI1_PK.test(String(values[':pk']))
    );
  }
  const versionKey = WORKFLOW_CONDITIONS.get(input.KeyConditionExpression);
  return (
    input.IndexName === undefined &&
    (input.ConsistentRead === undefined || input.ConsistentRead === true) &&
    Boolean(versionKey) &&
    onlyKeys(values, [':pk', versionKey]) &&
    WORKFLOW_PK.test(String(values[':pk'])) &&
    WORKFLOW_VERSION_PREFIX.test(String(values[versionKey]))
  );
};

const allowedRow = ({ pk, sk }) =>
  (BLOCK_PK.test(String(pk)) && BLOCK_SK.test(String(sk))) ||
  (RELEASE_RECORD_PK.test(String(pk)) && sk === RELEASE_RECORD_SK);

const confinedDdb = (ddb, tableName) => ({
  send: async (command, ...rest) => {
    const { input } = command;
    if (command instanceof GetCommand) {
      const key = input.Key ?? {};
      if (
        !onlyKeys(input, ['TableName', 'Key']) ||
        input.TableName !== tableName ||
        !onlyKeys(key, ['pk', 'sk']) ||
        !allowedRow(key)
      ) {
        deny('catalog_row_not_allowed');
      }
    } else if (command instanceof QueryCommand) {
      if (
        !onlyKeys(input, [
          'TableName',
          'IndexName',
          'KeyConditionExpression',
          'ExpressionAttributeValues',
          'ExclusiveStartKey',
          'ConsistentRead',
        ]) ||
        input.TableName !== tableName ||
        !allowedQuery(input)
      ) {
        deny('catalog_row_not_allowed');
      }
    } else {
      deny('catalog_read_not_allowed');
    }
    return ddb.send(command, ...rest);
  },
});

export const createCatalogGateway = ({
  verifyGrant,
  s3,
  ddb,
  bucket,
  blocksTable,
  audit = () => {},
  createCatalog = createEngineCatalog,
  maxResponseBytes = MAX_RESPONSE_BYTES,
}) => {
  const catalog =
    bucket && blocksTable
      ? createCatalog({
          s3: confinedS3(s3, bucket),
          ddb: confinedDdb(ddb, blocksTable),
          bucket,
          blocksTable,
        })
      : null;

  return createGateway({
    verifyGrant,
    catalog,
    audit,
    maxResponseBytes,
    misconfiguredMessage: 'Engine data has no catalog bucket or blocks table',
  });
};
