import { artifactImpactView } from '../artifact-impact.js';
import { buildExecutionPlan } from '../v2-execution-plan.js';
import { planProjectionOptions } from '../intent-projection.js';
import { isExecutionReadOnly, PlatformError, requireFields } from './contracts.js';
import { readHttpJson } from './http.js';

export function createArtifactHttp({ platform, log = console }) {
  return async (request, user, scope, artifactId, action) => {
    if (action === 'content' && request.method === 'PUT') {
      const input = await readHttpJson(request, 6 * 1024 * 1024);
      requireFields(input, ['content', 'ifEditRevision', 'collaborationEpoch']);
      return {
        status: 200,
        body: await platform.knowledge.editArtifact(scope, { ...input, artifactId, actor: user }),
      };
    }
    if (action === 'verify' && request.method === 'POST') {
      const input = await readHttpJson(request);
      requireFields(input, ['note']);
      return {
        status: 200,
        body: await platform.knowledge.verifyArtifact(scope, { ...input, artifactId, actor: user }),
      };
    }
    if (action !== 'impact' || request.method !== 'GET') return null;
    const records = await platform.execution.getExecutionRecords(scope.intentId, {
      includeOutputs: false,
    });
    if (!records.meta || records.meta.projectId !== scope.projectId)
      throw new PlatformError('INTENT_NOT_FOUND', 'Intent not found in this space', 404);
    const artifact = await platform.knowledge.getArtifactContent(scope, { artifactId });
    if (!artifact) throw new PlatformError('ARTIFACT_NOT_FOUND', 'Artifact not found', 404);
    const downstream = await platform.knowledge.fetchDownstreamClosure(scope, { artifactId });
    let plan = null;
    if (platform.library && records.meta.workflowId && records.meta.workflowVersion) {
      try {
        const resolved = await platform.library.loadLibrary({
          workflowId: records.meta.workflowId,
          workflowVersion: records.meta.workflowVersion,
          methodologyRelease: records.meta.methodologyRelease,
          methodologyPins: records.meta.methodologyPins,
          aidlcRepoRef: records.meta.aidlcRepoRef,
        });
        const result = buildExecutionPlan({
          ...resolved,
          ...planProjectionOptions(records.meta, {}),
        });
        if (result.valid) plan = result.plan;
        else
          log.warn('Declared artifact impact is unavailable', {
            intentId: scope.intentId,
            code: 'PLAN_INVALID',
          });
      } catch (error) {
        log.warn('Declared artifact impact is unavailable', {
          intentId: scope.intentId,
          code: error.code ?? error.name,
        });
      }
    }
    const body = artifactImpactView({
      artifact: { ...artifact, reference: artifact.logicalKey },
      downstream,
      plan,
      records,
    });
    if (isExecutionReadOnly(records.meta, platform.binding)) {
      body.editBlocked = true;
      body.blockReason = 'platform_read_only';
    }
    return { status: 200, body: { ...body, declaredEvidenceAvailable: plan !== null } };
  };
}
