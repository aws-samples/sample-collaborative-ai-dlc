import { ENGINE_DATA_CATALOG_OPS, ENGINE_DATA_CATALOG_PREFIX } from '../engine-data-ops.js';
import { CATALOG_OPS } from './catalog-schemas.js';
import {
  ENGINE_GRANT_MODES,
  EngineDataAccessDenied,
  MAX_RESPONSE_BYTES,
  denialResponse,
  deny,
  grantAudit,
  hasPrototypeKey,
  issuePaths,
  serializeError,
  verifyGrantOrDeny,
} from './gateway-common.js';

const ALLOWED_OPS = new Set(ENGINE_DATA_CATALOG_OPS);
const DENIAL_CAUSE_DEPTH = 5;

const denialIn = (error) => {
  let current = error;
  for (let depth = 0; current && depth <= DENIAL_CAUSE_DEPTH; depth += 1) {
    if (current instanceof EngineDataAccessDenied) return current;
    current = current.cause;
  }
  return null;
};

const blockFor = ({ tenantId, ref }, refField) => ({
  ...(tenantId ? { tenantId } : {}),
  [refField]: ref ?? null,
});

const RUN = Object.freeze({
  loadLibrary: (catalog, input) => catalog.loadLibrary(input),
  listMergedBlocks: (catalog, { type }) => catalog.listMergedBlocks(type),
  listReleaseBlocks: (catalog, { type, methodologyRelease, methodologyPins }) =>
    catalog.listReleaseBlocks(type, methodologyRelease, methodologyPins ?? null),
  loadBlockBody: (catalog, input) =>
    catalog.loadBlockBody(blockFor(input, 'bodyRef'), {
      methodologyRelease: input.methodologyRelease ?? null,
    }),
  loadBlockScript: (catalog, input) =>
    catalog.loadBlockScript(blockFor(input, 'scriptRef'), {
      methodologyRelease: input.methodologyRelease ?? null,
    }),
  loadConductor: (catalog, { ref, methodologyRelease }) =>
    catalog.loadConductor(ref ?? null, { methodologyRelease: methodologyRelease ?? null }),
  loadScriptClosure: (catalog, input) => catalog.loadScriptClosure(input),
});

/**
 * Grant and wire policy for the shared read-only methodology catalog.
 * Providers confine storage reads; no query language or SDK object crosses this boundary.
 */
export const createCatalogGateway = ({
  verifyGrant,
  catalog,
  audit = () => {},
  maxResponseBytes = MAX_RESPONSE_BYTES,
  misconfiguredMessage = 'Engine data has no configured catalog',
}) => {
  const authorize = async (event, record) => {
    const grant = await verifyGrantOrDeny(verifyGrant, event?.grant);
    Object.assign(record, grantAudit(grant));
    if (!ENGINE_GRANT_MODES.has(grant.mode)) deny('grant_mode_not_allowed');

    const op = typeof event.op === 'string' ? event.op : '';
    const name = op.startsWith(ENGINE_DATA_CATALOG_PREFIX)
      ? op.slice(ENGINE_DATA_CATALOG_PREFIX.length)
      : null;
    if (!name || !ALLOWED_OPS.has(name) || !Object.hasOwn(CATALOG_OPS, name)) {
      deny('op_not_allowed');
    }
    const { args } = event;
    if (!Array.isArray(args) || args.length !== 1 || hasPrototypeKey(args)) {
      deny('invalid_arguments');
    }
    const result = CATALOG_OPS[name].safeParse(args[0]);
    if (!result.success) deny('invalid_arguments', { issues: issuePaths(0, result.error) });
    return { name, input: result.data };
  };

  const denied = (record, startedAt, error) => {
    audit({
      ...record,
      ...error.detail,
      decision: 'deny',
      reason: error.reason,
      ms: Date.now() - startedAt,
    });
    return denialResponse(error);
  };

  const failed = (record, startedAt, outcome, error) => {
    audit({
      ...record,
      decision: outcome.decision,
      outcome: outcome.name,
      error: error?.name ?? 'Error',
      ms: Date.now() - startedAt,
    });
    return { error: serializeError(error) };
  };

  return async (event) => {
    const startedAt = Date.now();
    const record = { op: typeof event?.op === 'string' ? event.op : null };
    let authorized;
    try {
      authorized = await authorize(event, record);
    } catch (error) {
      if (error instanceof EngineDataAccessDenied) return denied(record, startedAt, error);
      return failed(record, startedAt, { decision: 'error', name: 'error' }, error);
    }
    if (!catalog) {
      audit({ ...record, decision: 'error', outcome: 'misconfigured', ms: Date.now() - startedAt });
      return {
        error: {
          name: 'EngineCatalogError',
          code: 'catalog_misconfigured',
          message: misconfiguredMessage,
          conflict: false,
        },
      };
    }

    let result;
    try {
      result = await RUN[authorized.name](catalog, authorized.input);
    } catch (error) {
      const denial = denialIn(error);
      if (denial) return denied(record, startedAt, denial);
      return failed(record, startedAt, { decision: 'allow', name: 'catalog_error' }, error);
    }
    const bytes = Buffer.byteLength(JSON.stringify(result ?? null), 'utf8');
    if (bytes > maxResponseBytes) {
      audit({
        ...record,
        decision: 'allow',
        outcome: 'response_too_large',
        bytes,
        ms: Date.now() - startedAt,
      });
      return {
        error: {
          name: 'EngineCatalogError',
          code: 'response_too_large',
          message: 'Catalog result is too large to return',
          conflict: false,
        },
      };
    }
    audit({ ...record, decision: 'allow', outcome: 'ok', ms: Date.now() - startedAt });
    return { ok: true, result };
  };
};
