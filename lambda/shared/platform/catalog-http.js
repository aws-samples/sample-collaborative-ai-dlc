import { BUSINESS_ROLES } from '../business-roles.js';
import { normalizeType, sha256 } from '../blocks.js';
import { DEFAULT_TENANT, SYSTEM_TENANT } from '../tenant.js';
import {
  blockToApi,
  workflowMetaToApi,
  workflowCompositionToApi,
  placementToApi,
  scopeRefToApi,
  ruleRefToApi,
} from '../catalog-dto.js';
import { compileWorkflow } from '../compile.js';
import { buildExecutionPlan, catalogAuthorsAidlcSettings } from '../v2-execution-plan.js';
import { normalizeComposedGrid } from '../composed-grid.js';
import { releasePinFromRecord } from '../release-registry-contract.js';
import { PlatformError, requireFields, requirePlatformAdminIdentity } from './contracts.js';
import { readHttpJson } from './http.js';

const owners = [DEFAULT_TENANT, SYSTEM_TENANT];
const decode = (value) => {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new PlatformError('INVALID_PATH', 'Malformed catalog path');
  }
};
const versionOf = (raw) => {
  if (raw == null || raw === '') return null;
  const version = Number(raw);
  if (!Number.isSafeInteger(version) || version < 1 || version > 2147483647)
    throw new PlatformError('INVALID_CATALOG_VERSION', 'version must be a positive 32-bit integer');
  return version;
};
const metadata = (workflow, owner) => ({
  ...workflow,
  workflowId: workflow.workflowId ?? workflow.id,
  name: workflow.name ?? workflow.workflowId ?? workflow.id,
  tenantId: owner,
  version: workflow.workflowVersion,
});
const workflowMutation = (method, id, parts) => {
  if (!id) return method === 'POST' ? { action: 'create', status: 201 } : null;
  if (!parts.length)
    return method === 'PUT'
      ? { action: 'update', status: 200 }
      : method === 'DELETE'
        ? { action: 'delete', status: 204 }
        : null;
  if (parts[0] === 'phases' && parts.length === 1 && method === 'PUT')
    return { action: 'phases', status: 200 };
  if (parts[0] === 'placements') {
    if (parts.length === 1 && method === 'POST') return { action: 'add-placement', status: 201 };
    if (parts.length === 2 && ['PUT', 'DELETE'].includes(method))
      return {
        action: method === 'PUT' ? 'update-placement' : 'remove-placement',
        status: method === 'PUT' ? 200 : 204,
        targetId: parts[1],
      };
  }
  if (parts[0] === 'scopes') {
    if (parts.length === 1 && method === 'POST') return { action: 'add-scope', status: 201 };
    if (parts.length === 2 && method === 'DELETE')
      return { action: 'remove-scope', status: 204, targetId: parts[1] };
    if (parts.length === 3 && parts[2] === 'membership' && method === 'PUT')
      return { action: 'scope-membership', status: 200, targetId: parts[1] };
  }
  if (parts[0] === 'rules') {
    if (parts.length === 1 && method === 'POST') return { action: 'add-rule', status: 201 };
    if (parts.length === 3 && method === 'DELETE')
      return { action: 'remove-rule', status: 204, layer: parts[1], targetId: parts[2] };
  }
  return null;
};

export function createCatalogHttp({ platform, access }) {
  const resolveWorkflow = async (id, version) => {
    for (const owner of owners) {
      if (
        version != null &&
        !(await platform.library.repository.hasWorkflowHistory({
          tenantId: owner,
          workflowId: id,
        }))
      )
        continue;
      const workflow =
        version == null
          ? await platform.library.repository.getWorkflowDefinition({
              tenantId: owner,
              workflowId: id,
            })
          : await platform.library.repository.getWorkflowVersion({
              tenantId: owner,
              workflowId: id,
              workflowVersion: version,
            });
      if (version == null && !workflow) continue;
      if (!workflow)
        throw new PlatformError('WORKFLOW_VERSION_NOT_FOUND', 'Workflow version not found', 404);
      return { workflow, owner };
    }
    throw new PlatformError('WORKFLOW_NOT_FOUND', 'Workflow not found', 404);
  };
  const inputs = async (user, id, version, params) => {
    let selection, loaded;
    const releaseId = params.get('release'),
      libraryRelease = params.get('libraryRelease');
    if (
      (params.has('release') && !releaseId) ||
      (params.has('libraryRelease') && !libraryRelease) ||
      (releaseId && libraryRelease) ||
      (params.has('releaseImporterRevision') && !releaseId && !params.has('intentId'))
    )
      throw new PlatformError(
        'release_selection_invalid',
        'Choose release or libraryRelease; an importer revision requires an explicit release',
      );
    if (params.has('projectId') || params.has('intentId')) {
      const projectId = params.get('projectId'),
        intentId = params.get('intentId');
      if (!projectId || !intentId)
        throw new PlatformError('INTENT_CONTEXT_REQUIRED', 'Provide both projectId and intentId');
      await access(projectId, user);
      const meta = await platform.execution.getExecution(intentId);
      if (!meta || meta.projectId !== projectId)
        throw new PlatformError('INTENT_NOT_FOUND', 'Intent not found in this space', 404);
      if (
        meta.workflowId !== id ||
        (version != null && version !== meta.workflowVersion) ||
        (params.has('release') && params.get('release') !== meta.methodologyRelease?.releaseId) ||
        (params.has('releaseImporterRevision') &&
          versionOf(params.get('releaseImporterRevision')) !==
            meta.methodologyRelease?.importerRevision) ||
        params.has('libraryRelease')
      )
        throw new PlatformError(
          'PINNED_CATALOG_MISMATCH',
          'Catalog request must match the existing intent snapshot',
          409,
        );
      selection = {
        workflowId: meta.workflowId,
        workflowVersion: meta.workflowVersion,
        methodologyRelease: meta.methodologyRelease,
        methodologyPins: meta.methodologyPins,
        aidlcRepoRef: meta.aidlcRepoRef,
      };
    } else {
      const { workflow } = await resolveWorkflow(id, version);
      if (releaseId || libraryRelease) {
        if (!platform.releases)
          throw new PlatformError('CATALOG_UNAVAILABLE', 'Release storage is not configured', 503);
        const record = await platform.releases.readableRelease({
          releaseId: releaseId || libraryRelease,
          importerRevision: versionOf(params.get('releaseImporterRevision')),
          isAdmin: user.groups?.includes('platform-admin') === true,
        });
        const methodologyRelease = releasePinFromRecord(record);
        if (libraryRelease)
          loaded = {
            workflow,
            library: await platform.library.loadAuthoringReleaseLibrary({
              methodologyRelease,
              placements: workflow.placements,
            }),
          };
        else {
          const closure = await platform.library.resolver.loadReleaseClosure({
            methodologyRelease,
          });
          loaded = await platform.library.resolver.resolveMethodologyLibrary({
            closure,
            workflowId: id,
            workflowVersion: version ?? closure.catalog.workflow.workflowVersion ?? 1,
          });
        }
      } else selection = { workflowId: id, workflowVersion: workflow.workflowVersion };
    }
    loaded ??=
      params.has('intentId') || version != null
        ? await platform.library.loadLibrary(selection)
        : await platform.library.loadAuthoringLibrary({ workflowId: id });
    if (!loaded.workflow)
      throw new PlatformError('WORKFLOW_NOT_FOUND', 'Pinned workflow not found', 404);
    const { workflow, library } = loaded;
    const compiled = compileWorkflow(
      workflow.placements,
      workflow.scopeRefs.map((ref) => ref.scopeId),
      library.stagesById,
      library.artifactsById,
      workflow.ruleRefs,
      library.rulesById,
    );
    return { ...loaded, compiled };
  };
  return async (request, user, route) => {
    const block = /^\/blocks\/([^/]+)(?:\/([^/]+)(?:\/(body|script))?)?$/.exec(route);
    const workflowRoute =
      /^\/workflows(?:\/([^/]+)(?:\/(compiled|execution-preview|validate-grid))?)?$/.exec(route);
    const workflowPath = /^\/workflows(?:\/([^/]+)(?:\/(.+))?)?$/.exec(route);
    if (!block && !workflowPath) return null;
    if (workflowPath && request.method !== 'GET' && workflowPath[2] !== 'validate-grid') {
      requirePlatformAdminIdentity(user);
      if (!platform.library)
        throw new PlatformError('CATALOG_UNAVAILABLE', 'Catalog storage is not configured', 503);
      const id = workflowPath[1] ? decode(workflowPath[1]) : null;
      const operation = workflowMutation(
        request.method,
        id,
        (workflowPath[2]?.split('/') ?? []).map(decode),
      );
      if (!operation) return { status: 405, body: { error: 'Method not allowed' } };
      const query = Object.fromEntries(new URL(request.url).searchParams);
      requireFields(query, operation.action === 'add-rule' ? ['libraryRelease'] : []);
      const input =
        request.method === 'DELETE' && !request.body
          ? {}
          : await readHttpJson(request, 1024 * 1024);
      const changed = await platform.library.repository.changeWorkflow({
        ...operation,
        actor: user,
        workflowId: id,
        libraryRelease: query.libraryRelease || null,
        input,
      });
      let body = null;
      if (['create', 'update'].includes(operation.action))
        body = {
          ...workflowMetaToApi(metadata(changed.workflow, DEFAULT_TENANT)),
          authoringSupported: true,
        };
      else if (['phases', 'scope-membership'].includes(operation.action))
        body = {
          ...workflowCompositionToApi(DEFAULT_TENANT, {
            ...changed.workflow,
            meta: metadata(changed.workflow, DEFAULT_TENANT),
          }),
          authoringSupported: true,
        };
      else if (['add-placement', 'update-placement'].includes(operation.action))
        body = placementToApi(changed.item);
      else if (operation.action === 'add-scope') body = scopeRefToApi(changed.item);
      else if (operation.action === 'add-rule') body = ruleRefToApi(changed.item);
      return { status: operation.status, body };
    }
    if (!block && !workflowRoute) return null;
    const blockAction =
      block &&
      !block[3] &&
      ((!block[2] && request.method === 'POST') ||
        (block[2] && ['PUT', 'DELETE'].includes(request.method)));
    if (block && request.method !== 'GET') {
      requirePlatformAdminIdentity(user);
      if (!blockAction) return { status: 405, body: { error: 'Method not allowed' } };
    }
    if (blockAction) {
      if (!platform.library)
        throw new PlatformError('CATALOG_UNAVAILABLE', 'Catalog storage is not configured', 503);
      requireFields(Object.fromEntries(new URL(request.url).searchParams), []);
      const type = normalizeType(decode(block[1]));
      if (!type) throw new PlatformError('BLOCK_TYPE_NOT_FOUND', 'Unknown block type', 404);
      const action =
        request.method === 'POST' ? 'create' : request.method === 'PUT' ? 'update' : 'delete';
      const input =
        action === 'delete' && !request.body ? {} : await readHttpJson(request, 6 * 1024 * 1024);
      const row = await platform.library.repository.changeBlock({
        actor: user,
        action,
        type,
        blockId: block[2] ? decode(block[2]) : null,
        input,
      });
      return {
        status: action === 'delete' ? 204 : action === 'create' ? 201 : 200,
        body:
          action === 'delete'
            ? null
            : {
                ...blockToApi({ ...row, blockId: row.id, blockType: row.type }),
                authoringSupported: true,
              },
      };
    }
    if (workflowRoute?.[2] === 'validate-grid' && request.method !== 'POST') return null;
    if (
      request.method !== 'GET' &&
      !(workflowRoute?.[2] === 'validate-grid' && request.method === 'POST')
    )
      return null;
    if (!platform.library)
      throw new PlatformError('CATALOG_UNAVAILABLE', 'Catalog storage is not configured', 503);
    const params = new URL(request.url).searchParams;
    const result = (body) => ({ status: 200, body });
    if (block) {
      requireFields(Object.fromEntries(params), ['version']);
      const type = normalizeType(decode(block[1]));
      if (!type) throw new PlatformError('BLOCK_TYPE_NOT_FOUND', 'Unknown block type', 404);
      const dto = (row) => ({
        ...blockToApi({ ...row, name: row.name ?? row.id, blockId: row.id, blockType: row.type }),
        authoringSupported: true,
      });
      if (!block[2]) {
        if (params.has('version'))
          throw new PlatformError('BLOCK_ID_REQUIRED', 'A version read requires a block ID');
        const groups = await Promise.all(
          owners.map((tenantId) => platform.library.repository.listBlocks({ tenantId, type })),
        );
        return result({
          blocks: groups.flat().map(dto),
          authoringSupported: true,
          ...(type === 'STAGE' ? { businessRoles: BUSINESS_ROLES } : {}),
        });
      }
      const id = decode(block[2]),
        version = versionOf(params.get('version'));
      let found;
      for (const tenantId of owners) {
        if (version != null) {
          if (!(await platform.library.repository.hasBlockHistory({ tenantId, type, blockId: id })))
            continue;
          found = await platform.library.repository.getBlock({
            tenantId,
            type,
            blockId: id,
            version,
          });
          break;
        }
        const latest = await platform.library.repository.getBlock({ tenantId, type, blockId: id });
        if (!latest) continue;
        found = latest;
        break;
      }
      if (!found) throw new PlatformError('BLOCK_NOT_FOUND', 'Block or version not found', 404);
      if (!block[3]) return result(dto(found));
      const kind = block[3],
        ref = found[`${kind}Ref`];
      if (!ref) return result({ [kind]: '' });
      const text = await platform.library.repository.readText(ref.s3Key);
      if (sha256(text) !== ref.sha256 || Buffer.byteLength(text) !== ref.bytes)
        throw new PlatformError(
          'CATALOG_INTEGRITY_FAILED',
          'Block content does not match its pinned reference',
          502,
        );
      return result({ [kind]: text });
    }
    requireFields(Object.fromEntries(params), [
      'version',
      'scope',
      'skip',
      'projectId',
      'intentId',
      'release',
      'releaseImporterRevision',
      'libraryRelease',
    ]);
    if (!workflowRoute[1]) {
      if (params.size)
        throw new PlatformError(
          'INVALID_CATALOG_QUERY',
          'Workflow list does not accept version selectors',
        );
      const groups = await Promise.all(
        owners.map(async (owner) =>
          (await platform.library.repository.listWorkflows({ tenantId: owner })).map((row) => ({
            ...workflowMetaToApi(metadata(row, owner)),
            authoringSupported: true,
          })),
        ),
      );
      return result({ workflows: groups.flat(), authoringSupported: true });
    }
    const id = decode(workflowRoute[1]),
      action = workflowRoute[2],
      version = versionOf(params.get('version'));
    if (!action) {
      requireFields(Object.fromEntries(params), ['version']);
      const { workflow, owner } = await resolveWorkflow(id, version);
      return result({
        ...workflowCompositionToApi(owner, { ...workflow, meta: metadata(workflow, owner) }),
        authoringSupported: true,
      });
    }
    const loaded = await inputs(user, id, version, params);
    if (action === 'compiled')
      return result({
        ...loaded.compiled,
        phases: loaded.workflow.phases,
        ...(params.has('libraryRelease') ? { libraryRelease: params.get('libraryRelease') } : {}),
      });
    if (action === 'execution-preview') {
      const scope = params.get('scope');
      if (!scope) throw new PlatformError('SCOPE_REQUIRED', 'scope query parameter is required');
      const skipStageIds = [
        ...new Set(
          (params.get('skip') ?? '')
            .split(',')
            .map((stageId) => stageId.trim())
            .filter(Boolean),
        ),
      ];
      return result({
        ...buildExecutionPlan({
          ...loaded,
          scope,
          ...(skipStageIds.length ? { skipStageIds } : {}),
        }),
        executionEnabled: false,
      });
    }
    const data = await readHttpJson(request, 1024 * 1024);
    requireFields(data, ['composedGrid', 'scope', 'policyScope', 'skipStageIds', 'strict']);
    if (
      (data.strict !== undefined && typeof data.strict !== 'boolean') ||
      ['scope', 'policyScope'].some((key) => data[key] != null && typeof data[key] !== 'string') ||
      (data.skipStageIds !== undefined &&
        (!Array.isArray(data.skipStageIds) ||
          data.skipStageIds.some((stageId) => typeof stageId !== 'string')))
    )
      throw new PlatformError(
        'INVALID_GRID_PARAMETERS',
        'Grid scope, skip IDs and strict flag have invalid types',
      );
    const { value: composedGrid, error } = normalizeComposedGrid(data.composedGrid);
    if (error || !composedGrid)
      throw new PlatformError('INVALID_COMPOSED_GRID', error || 'composedGrid is required');
    const policyScope = catalogAuthorsAidlcSettings(loaded.library.scopesById)
      ? typeof data.policyScope === 'string' && data.policyScope
        ? data.policyScope
        : null
      : null;
    if (policyScope && !loaded.library.scopesById[policyScope])
      throw new PlatformError('INVALID_POLICY_SCOPE', 'Unknown policyScope for this workflow');
    const skipStageIds = Array.isArray(data.skipStageIds)
      ? [
          ...new Set(
            data.skipStageIds.filter((stageId) => typeof stageId === 'string' && stageId.trim()),
          ),
        ]
      : [];
    return result({
      ...buildExecutionPlan({
        ...loaded,
        composedGrid,
        scope: typeof data.scope === 'string' && data.scope ? data.scope : 'composed',
        ...(policyScope ? { policyScope } : {}),
        ...(skipStageIds.length ? { skipStageIds } : {}),
        strict: data.strict === true,
      }),
      executionEnabled: false,
    });
  };
}
