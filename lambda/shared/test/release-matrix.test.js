import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  AIDLC_COMPATIBILITY_PROFILES,
  filesFromCompatibilityFixture,
  normalizeAidlcFrontmatter,
} from '../aidlc-compatibility.js';
import { buildFromFiles } from '../block-mappers.js';
import {
  ENSEMBLE_PROTOCOL_FILE,
  resolveEnsembleTopology,
} from '../../agentcore/ensemble-runner.js';
import { buildStagePrompt, renderScopePolicy } from '../../agentcore/stage-materializer.js';
import { toolsForRole } from '../../agentcore/mcp/server.js';
import {
  buildExecutionPlan,
  planSegments,
  resolveStagePolicy,
  UNIT_DAG_ARTIFACT,
  UNIT_FOR_EACH,
} from '../v2-execution-plan.js';
import { evaluateGatePreconditions } from '../gate-preconditions.js';
import { LOOP_BACK_OPTION, resolveLoopBackOffer } from '../stage-loopback.js';
import { resolveMethodologyLibrary } from '../release-resolver.js';
import {
  evalRequiredSections,
  recordSensorsCoverRunRecords,
  SENSOR_RESULT,
  sensorKind,
  severityGate,
  validateScriptSpec,
} from '../v2-sensor-contract.js';
import { canonicalJson } from '../workflow-checkpoint.js';
import { buildGateOptions } from '../../v2-orchestrator/index.js';

const PROFILE_IDS = Object.keys(AIDLC_COMPATIBILITY_PROFILES);
const LIBRARY_TYPES = ['STAGE', 'AGENT', 'SENSOR', 'RULE', 'ARTIFACT', 'KNOWLEDGE', 'SCOPE'];
const CHECKPOINT_TOOLS = ['confirm_summary', 'request_plan_approval'];
const LEARNING_TOOLS = ['record_team_knowledge', 'record_learning_rule'];
const DOCUMENTED_UNGATED_FAILURES = new Set([
  'summary_confirmation_missing',
  'summary_confirmation_stale',
  'plan_approval_missing',
]);
const ATTEMPT = 0;
const DECIDED_AT = '2026-01-01T00:00:00.000Z';
const STAMPED_AT = '2026-01-01T00:00:01.000Z';

// The golden plan digests are the 2.3.3 baseline captured before release adapters.
const LEGACY_PLAN_DIGESTS = Object.freeze({
  bugfix: '9db9c5796db93e77f5304b8a768ec8a776748e7bc5f52b1fcb2c9b61bd295288',
  enterprise: 'edc690e0e42fc9f954e3b28db69c6116df9a24ccf31d1471cdca523a11e22e4f',
  feature: '171302b22cf8159fe785b8255a461f039c3fcfd0812bc51737f4b1b72b6e191e',
  infra: '015c582c48f0b1fbed59811b96c24f190d86a7f537dc3cdbdfe82d8c28c4abd2',
  mvp: '6e16bb353666ff31c19b1b5e78832188b871c2414422196cac7cc64e0a735da5',
  poc: '0ecd69c9eb42c52558a71812871d2e7936f2b9b8f5767e232aeb7c6502d8bd90',
  refactor: '33ce3a3b72c42893823468339e8e87c8d468ea53038c7cdf3cc5574d2c1d3213',
  'security-patch': '9e0201f3b5051ea669a0012672c196b0f1766dfe06d8ee3a76868e7fbe7344d5',
  workshop: '3e0ceaab383f51e4b8c0ee6d5013b317321cd818ef7ad3adf2138ab6b1d653e6',
});

// Loop-back is offered only from build-and-test, back to the code-generation
// stage immediately before it. Scopes that run code generation per unit (a
// parallel section) have no linear target and are absent here. 2.11.4 adds
// code generation and build-and-test to the infra scope, which 2.11.5 and
// 2.12.0 keep.
const INFRA_LOOP_BACK_RELEASES = new Set(['v2.11.4', 'v2.11.5', 'v2.12.0']);
const EXPECTED_LOOP_BACK_TUPLES = Object.freeze(
  [
    'v2.6.18',
    'v2.7.0',
    'v2.8.2',
    'v2.9.0',
    'v2.11.0',
    'v2.11.1',
    'v2.11.3',
    'v2.11.4',
    'v2.11.5',
    'v2.12.0',
  ].flatMap((profileId) =>
    [
      'bugfix',
      'express',
      ...(INFRA_LOOP_BACK_RELEASES.has(profileId) ? ['infra'] : []),
      'poc',
      'refactor',
      'security-patch',
    ].map((scope) => ({
      profileId,
      scope,
      recommendingStageId: 'build-and-test',
      targetStageId: 'code-generation',
    })),
  ),
);

const sha256 = (value) => createHash('sha256').update(value).digest('hex');

const fixtureFor = (profileId) =>
  JSON.parse(
    readFileSync(
      new URL(`./fixtures/aidlc-compatibility/${profileId}.json`, import.meta.url),
      'utf8',
    ),
  );

const keyById = (blocks) =>
  Object.fromEntries(blocks.filter((block) => block.id).map((block) => [block.id, block]));

const libraryFromBlocks = (blocks) =>
  Object.fromEntries(
    LIBRARY_TYPES.map((type) => [
      `${type.toLowerCase()}sById`,
      keyById(
        blocks.filter((block) => block.type === type).map((block) => ({ ...block, version: 1 })),
      ),
    ]),
  );

const fixtureContext = async (profileId) => {
  const fixture = fixtureFor(profileId);
  const files = filesFromCompatibilityFixture({ profileId, fixture });
  const normalizedFiles = new Map(
    [...files].map(([path, content]) => [
      path,
      normalizeAidlcFrontmatter({ profileId, path, content }).content,
    ]),
  );
  const built = buildFromFiles(normalizedFiles);
  const blocksByType = Object.fromEntries(
    LIBRARY_TYPES.map((type) => [
      type,
      built.blocks
        .filter((block) => block.type === type)
        .map((block) => ({ ...block, version: 1 })),
    ]),
  );
  const catalogWorkflow = { ...built.workflow, workflowVersion: 1, version: 1 };
  const closure = {
    releaseId: AIDLC_COMPATIBILITY_PROFILES[profileId].releaseId,
    catalog: { workflow: catalogWorkflow },
    blocksByType,
    runtimeFiles: new Map(
      fixture.runtimeFiles.map((runtimeFile) => [runtimeFile.path, runtimeFile]),
    ),
  };
  const resolved = await resolveMethodologyLibrary({
    closure,
    // No user overlay is present in these immutable fixtures; any DDB access
    // would mean the synthetic closure stopped following the release path.
    ddb: { send: () => Promise.reject(new Error('unexpected fixture DDB read')) },
    tableName: 'synthetic-fixture-table',
    workflowId: built.workflow.id,
    workflowVersion: 1,
  });

  return {
    fixture,
    built,
    workflow: { ...resolved.workflow, version: 1 },
    releaseLibrary: resolved.library,
    legacyLibrary: libraryFromBlocks(built.blocks),
  };
};

const toolAndPromptContract = (plan, library) =>
  plan.stages.map((stage) => {
    const stageBlock = library.stagesById[stage.stageId];
    const lead = library.agentsById[stage.agentRef];
    const supportAgents = (stage.supportAgentRefs ?? [])
      .map((ref) => library.agentsById[ref])
      .filter(Boolean)
      .map((agent) => ({ ref: agent.id, displayName: agent.displayName, persona: agent.body }));
    return {
      tools: toolsForRole('author', stage.stageId, stage.policy ?? null),
      prompt: buildStagePrompt({
        stage,
        stageBody: stageBlock?.body ?? '',
        agentPersona: lead?.body ?? '',
        supportAgents,
      }),
    };
  });

const makeReceipt = (kind, stage, detail = {}) => ({
  sk: `RECEIPT#${kind}#${stage.stageInstanceId}#${ATTEMPT}`,
  kind,
  stageInstanceId: stage.stageInstanceId,
  attempt: ATTEMPT,
  decidedAt: DECIDED_AT,
  detail,
});

const ensembleEvidenceFor = (topology, { compliant }) => {
  if (!topology) return null;
  const supports = topology.mode === 'pipeline' ? [] : topology.supports.map(({ ref }) => ref);
  return {
    supports,
    links: topology.mode === 'pipeline' ? topology.links : [],
    ...(!compliant
      ? { budgetExhausted: topology.mode === 'pipeline' ? topology.links : supports }
      : {}),
  };
};

const gateInputs = ({ stage, topology, tools, compliant }) => {
  const receipts = [];
  const events = [];
  const outputTypes = (stage.outputArtifacts ?? [])
    .map((item) => item.artifact ?? item)
    .filter(Boolean);
  const ensembleEvidence = ensembleEvidenceFor(topology, { compliant });
  let authorizationId = null;

  if (compliant && tools.includes('confirm_summary')) {
    const receipt = makeReceipt('summary-confirmation', stage);
    authorizationId = receipt.sk;
    receipts.push(receipt);
  }
  if (compliant && tools.includes('request_plan_approval')) {
    receipts.push(makeReceipt('plan-approval', stage));
  }
  if (compliant) {
    for (const artifactType of outputTypes) {
      events.push({
        eventType: 'v2.artifact.stamped',
        timestamp: STAMPED_AT,
        stageInstanceId: stage.stageInstanceId,
        detail: { artifactType, authorizationId, attempt: ATTEMPT },
      });
    }
    for (const agentRef of ensembleEvidence?.supports ?? []) {
      receipts.push(makeReceipt('persona-contribution', stage, { agentRef }));
    }
    for (const [ordinal] of (ensembleEvidence?.links ?? []).entries()) {
      receipts.push(makeReceipt('pipeline-link', stage, { ordinal }));
    }
  }

  return {
    stage,
    policy: stage.policy ?? null,
    attempt: ATTEMPT,
    receipts,
    events: compliant ? events : [],
    producedArtifacts: compliant ? outputTypes : [],
    sensorVerdicts: compliant
      ? (stage.sensors ?? []).map((sensor) => ({
          sensorId: sensor.sensorId,
          result: 'PASS',
          severity: sensor.severity ?? 'blocking',
        }))
      : [{ sensorId: 'synthetic-gate-sensor', result: 'FAIL', severity: 'blocking' }],
    ensembleEvidence,
  };
};

const resolveTopology = (stage, library, releaseId) =>
  resolveEnsembleTopology({
    stage,
    library,
    loadBlockBody: async (block) => block.body ?? '',
    methodologyRelease: { releaseId },
    env: {},
  });

const loopBackOfferFor = ({ stage, stages, profileId, skippedStageIds = [] }) => {
  const segment = planSegments(stages).find((item) =>
    item.stages.some((candidate) => candidate.stageId === stage.stageId),
  );
  if (!segment || segment.kind !== 'stages') return { offered: false };
  const currentIndex = segment.stages.findIndex((candidate) => candidate.stageId === stage.stageId);
  return resolveLoopBackOffer({
    stage,
    segmentStages: segment.stages,
    currentIndex,
    skippedStageIds,
    recommendation: `synthetic recommendation for ${profileId}`,
    loopBackCount: 0,
  });
};

// Which support personas the collaborators switch withdrew from one stage, read
// off the plan's policy effects — the audit record that makes a lead-only run a
// stated downgrade rather than a silently shorter roster.
const withdrawnSupportAgentsFor = (plan, stageId) =>
  (plan.policyEffects ?? [])
    .filter((effect) => effect.stageId === stageId)
    .flatMap((effect) => effect.withdrawnSupportAgents ?? []);

const matrixRow = ({ profileId, scope, plan, gateStats, checkpoints, ensembles, loopBacks }) => ({
  profile: profileId,
  scope,
  stages: plan?.stages.length ?? 0,
  gates: gateStats,
  checkpoints,
  ensembles: ensembles.length ? ensembles.join(',') : '—',
  loopBack: loopBacks.length ? loopBacks.join(',') : '—',
});

describe('release coexistence matrix', () => {
  it('takes every pinned profile and offered scope from the first stage to the last', async () => {
    const rows = [];
    const failures = [];
    const loopBackTuples = [];
    const loopBackUnavailable = [];

    for (const profileId of PROFILE_IDS) {
      const context = await fixtureContext(profileId);
      const { workflow, releaseLibrary, legacyLibrary } = context;
      const expectedScopeCount = profileId === 'current-stable' ? 9 : 11;
      const scopes = [
        ...new Set(
          workflow.placements.flatMap((placement) => Object.keys(placement.scopeMembership ?? {})),
        ),
      ].toSorted();
      expect(scopes).toHaveLength(expectedScopeCount);

      for (const scope of scopes) {
        let plan = null;
        let gates = 0;
        let checkpoints = 0;
        const ensembles = [];
        const loopBacks = [];

        try {
          const releaseResult = buildExecutionPlan({ workflow, scope, library: releaseLibrary });
          const legacyResult = buildExecutionPlan({ workflow, scope, library: legacyLibrary });
          plan = releaseResult.plan;
          const expectedStages = workflow.placements.filter(
            (placement) => placement.scopeMembership?.[scope] === 'EXECUTE',
          ).length;

          expect(
            releaseResult.valid,
            `${profileId}/${scope} plan errors: ${JSON.stringify(releaseResult.errors)}`,
          ).toBe(true);
          expect(releaseResult.errors).toEqual([]);
          expect(releaseResult.errors.map(({ code }) => code)).not.toContain(
            'capability_unhandled',
          );
          expect(plan.stages).toHaveLength(expectedStages);
          expect(plan.stages.length).toBeGreaterThan(0);
          expect(plan.stages[0].dependencyStageIds).toEqual([]);
          expect(plan.stages.at(-1)).toBeDefined();

          const positionById = new Map(plan.stages.map((stage, index) => [stage.stageId, index]));
          for (const stage of plan.stages) {
            expect(stage.notImplemented).not.toBe(true);
            expect(stage.runtimeError).not.toBe('not_implemented');
            for (const dependencyId of stage.dependencyStageIds) {
              expect(positionById.get(dependencyId)).toBeLessThan(positionById.get(stage.stageId));
            }

            const policyErrors = [];
            const resolvedPolicy = resolveStagePolicy({
              scopeBlock: releaseLibrary.scopesById[scope] ?? null,
              stage: releaseLibrary.stagesById[stage.stageId],
              stageId: stage.stageId,
              errors: policyErrors,
              capabilities: plan.capabilities ?? {},
            });
            expect(policyErrors, `${profileId}/${scope}/${stage.stageId} policy`).toEqual([]);
            expect(stage.policy ?? null).toEqual(resolvedPolicy);
            expect(() => renderScopePolicy(stage.policy ?? null)).not.toThrow();
            expect(typeof renderScopePolicy(stage.policy ?? null)).toBe('string');

            const tools = toolsForRole('author', stage.stageId, stage.policy ?? null);
            for (const tool of CHECKPOINT_TOOLS) {
              const needed =
                tool === 'confirm_summary'
                  ? ['required', 'if-present'].includes(stage.policy?.summaryConfirmation)
                  : stage.policy?.planApproval === 'required';
              expect(tools.includes(tool)).toBe(needed);
            }
            for (const tool of LEARNING_TOOLS) {
              expect(tools.includes(tool)).toBe(stage.policy?.learnings !== 'off');
            }

            const topology = await resolveTopology(stage, releaseLibrary, releaseLibrary.releaseId);
            const supports = (stage.supportAgentRefs ?? []).filter(
              (ref) => ref && ref !== stage.agentRef && releaseLibrary.agentsById[ref],
            );
            // A release whose scope switches collaborators off resolves NO
            // topology: the lead produces every declared output in one session.
            // The stage keeps its authored mode and roster on the plan — the
            // withdrawal is a policy effect, so a human reading the plan sees
            // both what the methodology declared and what the policy removed.
            const collaboratorsOff = stage.policy?.collaborators === 'off';
            const wouldHaveSeparateSessions =
              supports.length > 0 &&
              (stage.mode === 'pipeline' ||
                stage.mode === 'mob' ||
                (stage.mode === 'subagent' &&
                  releaseLibrary.runtimeFilePaths.includes(ENSEMBLE_PROTOCOL_FILE)));
            const expectedSeparateSessions = wouldHaveSeparateSessions && !collaboratorsOff;
            expect(Boolean(topology), `${profileId}/${scope}/${stage.stageId} topology`).toBe(
              expectedSeparateSessions,
            );
            if (collaboratorsOff && wouldHaveSeparateSessions) {
              // The authored roster stays on the plan, and every persona the
              // switch withdrew is named on the policy effects — so the
              // downgrade is an audit record, not a shorter roster nobody can
              // see.
              expect(stage.supportAgentRefs ?? []).toEqual(
                releaseLibrary.stagesById[stage.stageId].supportAgents ?? [],
              );
              for (const ref of supports) {
                expect(withdrawnSupportAgentsFor(plan, stage.stageId)).toContain(ref);
              }
            }
            if (topology) {
              expect(topology.mode).toBe(stage.mode);
              ensembles.push(stage.stageId);
            }

            if (stage.humanValidation !== 'required') {
              const ungated = evaluateGatePreconditions({
                stage,
                policy: stage.policy ?? null,
                attempt: ATTEMPT,
                receipts: [],
                events: [],
                sensorVerdicts: [],
                producedArtifacts: null,
              });
              for (const finding of ungated.findings.filter(
                (item) => item.severity === 'blocking',
              )) {
                expect(DOCUMENTED_UNGATED_FAILURES.has(finding.code)).toBe(true);
              }
              continue;
            }

            gates += 1;
            checkpoints += CHECKPOINT_TOOLS.filter((tool) => tools.includes(tool)).length;

            const compliant = evaluateGatePreconditions(
              gateInputs({ stage, topology, tools, compliant: true }),
            );
            expect(compliant.ok, `${profileId}/${scope}/${stage.stageId} compliant`).toBe(true);
            expect(compliant.findings.filter((item) => item.severity === 'blocking')).toEqual([]);
            const compliantLoopBack = loopBackOfferFor({ stage, stages: plan.stages, profileId });
            const compliantOptions = buildGateOptions({
              findings: compliant.findings,
              loopBackOffered: compliantLoopBack.offered,
            });
            expect(compliantOptions).toContain('approve');
            expect(compliantOptions).toContain('request-changes');
            if (compliantLoopBack.offered) expect(compliantOptions).toContain(LOOP_BACK_OPTION);

            const noEvidence = evaluateGatePreconditions(
              gateInputs({ stage, topology, tools, compliant: false }),
            );
            const blocking = noEvidence.findings.filter((item) => item.severity === 'blocking');
            expect(
              blocking.every((item) => item.overridable),
              `${profileId}/${scope}/${stage.stageId} blocking findings`,
            ).toBe(true);
            const noEvidenceLoopBack = loopBackOfferFor({ stage, stages: plan.stages, profileId });
            const noEvidenceOptions = buildGateOptions({
              findings: noEvidence.findings,
              loopBackOffered: noEvidenceLoopBack.offered,
            });
            expect(noEvidenceOptions).toContain('request-changes');
            if (blocking.length > 0) {
              expect(noEvidenceOptions).toEqual([
                'request-changes',
                'override-and-approve',
                ...(noEvidenceLoopBack.offered ? [LOOP_BACK_OPTION] : []),
              ]);
              expect(noEvidenceOptions).not.toContain('approve');
            } else {
              expect(noEvidenceOptions).toEqual([
                'approve',
                'request-changes',
                ...(noEvidenceLoopBack.offered ? [LOOP_BACK_OPTION] : []),
              ]);
            }
            if (noEvidenceLoopBack.unavailable) {
              loopBackUnavailable.push(`${profileId}/${scope}/${stage.stageId}`);
            }
            if (noEvidenceLoopBack.offered) {
              loopBacks.push(`${stage.stageId}→${noEvidenceLoopBack.target.stageId}`);
              loopBackTuples.push({
                profileId,
                scope,
                recommendingStageId: stage.stageId,
                targetStageId: noEvidenceLoopBack.target.stageId,
              });
            }
          }

          const hasUnitDag = plan.stages.some((stage) => stage.stageId === 'units-generation');
          const unitStages = plan.stages.filter((stage) => stage.forEach === UNIT_FOR_EACH);
          expect(releaseResult.errors.map(({ code }) => code)).not.toContain(
            'no_unit_dag_producer',
          );
          expect(releaseResult.errors.map(({ code }) => code)).not.toContain('unit_required');
          expect(releaseResult.warnings.map(({ code }) => code)).not.toContain('unit_required');
          if (!hasUnitDag) {
            for (const stage of unitStages) {
              expect(stage.forEachDegraded).toBe(true);
              expect(stage.parallelSection).toBeNull();
            }
            expect(
              releaseResult.warnings.some(({ code }) => code === 'scope_absent_unit_dag'),
            ).toBe(unitStages.length > 0);
          } else {
            expect(unitStages.every((stage) => !stage.forEachDegraded)).toBe(true);
            expect(
              plan.stages.some((stage) =>
                stage.outputArtifacts.some(
                  (output) => (output.artifact ?? output) === UNIT_DAG_ARTIFACT,
                ),
              ),
            ).toBe(true);
          }

          if (profileId === 'current-stable') {
            expect(sha256(canonicalJson(legacyResult.plan))).toBe(LEGACY_PLAN_DIGESTS[scope]);
            const releasePlanWithoutClosureCapabilities = { ...releaseResult.plan };
            delete releasePlanWithoutClosureCapabilities.capabilities;
            expect(releasePlanWithoutClosureCapabilities).toEqual(legacyResult.plan);
            const releasePromptTools = toolAndPromptContract(plan, releaseLibrary);
            const legacyPromptTools = toolAndPromptContract(legacyResult.plan, legacyLibrary);
            expect(sha256(canonicalJson(releasePromptTools))).toBe(
              sha256(canonicalJson(legacyPromptTools)),
            );
            expect(releasePromptTools).toEqual(legacyPromptTools);
          }

          rows.push(
            matrixRow({
              profileId,
              scope,
              plan,
              gateStats: gates,
              checkpoints,
              ensembles,
              loopBacks,
            }),
          );
        } catch (error) {
          rows.push(
            matrixRow({
              profileId,
              scope,
              plan,
              gateStats: gates,
              checkpoints,
              ensembles,
              loopBacks,
            }),
          );
          failures.push({ profileId, scope, error });
        }
      }
    }

    if (failures.length > 0 || process.env.AIDLC_RELEASE_MATRIX === '1') {
      console.table(rows);
    }
    expect(loopBackTuples).toEqual(EXPECTED_LOOP_BACK_TUPLES);
    // Every other scope that runs build-and-test runs code generation per unit,
    // so its gate shows the recommendation as a note instead of the option.
    expect(loopBackUnavailable.filter((cell) => cell.endsWith('/build-and-test'))).toEqual(
      [
        'v2.6.18',
        'v2.7.0',
        'v2.8.2',
        'v2.9.0',
        'v2.11.0',
        'v2.11.1',
        'v2.11.3',
        'v2.11.4',
        'v2.11.5',
        'v2.12.0',
      ].flatMap((profileId) =>
        ['classic', 'enterprise', 'feature', 'mvp', 'workshop'].map(
          (scope) => `${profileId}/${scope}/build-and-test`,
        ),
      ),
    );
    expect(
      failures.map(({ profileId, scope, error }) => `${profileId}/${scope}: ${error.message}`),
    ).toEqual([]);
  });

  // Skipping build-and-test used to hand its offer to whatever stage then became
  // the one after code generation: the rule read stage ORDER and never asked which
  // stage was recommending. The release declares the recommender (the stage that
  // authors `build-test-results`), so no later stage inherits the jump.
  it('offers the loop-back only from the stage the release declares, never from its successor', async () => {
    const profileId = 'v2.9.0';
    const { workflow, releaseLibrary } = await fixtureContext(profileId);
    const skippedStageIds = ['build-and-test'];
    const inherited = [];
    const declaredWithoutPolicy = [];

    for (const scope of ['bugfix', 'express', 'refactor', 'security-patch']) {
      const { plan, valid } = buildExecutionPlan({ workflow, scope, library: releaseLibrary });
      expect(valid, `${profileId}/${scope} plan is invalid`).toBe(true);
      const recommenders = plan.stages.filter(
        (stage) => stage.policy?.loopBack === 'human-offered',
      );
      // The policy key is what opens the gate option AND what puts
      // `loopBackRecommended` on the agent's `emit_stage_note`, so exactly one
      // stage may carry it.
      expect(recommenders.map((stage) => stage.stageId)).toEqual(['build-and-test']);
      if (!plan.stages.some((stage) => stage.stageId === 'build-and-test')) {
        declaredWithoutPolicy.push(`${profileId}/${scope}`);
      }

      for (const stage of plan.stages) {
        if (stage.stageId === 'build-and-test') continue;
        const offer = loopBackOfferFor({ stage, stages: plan.stages, profileId, skippedStageIds });
        if (offer.offered) {
          inherited.push(`${profileId}/${scope}/${stage.stageId}→${offer.target.stageId}`);
        }
        // Forcing the policy on proves the refusal is the recommender rule and
        // not just the policy's absence: a plan written by an older build, or a
        // stage whose policy was resolved before this rule, must still be refused.
        const forced = loopBackOfferFor({
          stage: { ...stage, policy: { ...stage.policy, loopBack: 'human-offered' } },
          stages: plan.stages,
          profileId,
          skippedStageIds,
        });
        expect(forced, `${profileId}/${scope}/${stage.stageId} forced policy`).toEqual({
          offered: false,
        });
      }
    }

    expect(inherited).toEqual([]);
    expect(declaredWithoutPolicy).toEqual([]);
  });

  // Only a release that widens its record-sensor glob to the knowledge base
  // turns the run-record exemption on. 2.11.0 is the first that does (and 2.11.1
  // keeps it), so a
  // one-line timestamp record passes there at the heading floor, and keeps
  // reporting two missing headings on every earlier pin.
  const RUN_RECORD_RELEASES = new Set([
    'v2.11.0',
    'v2.11.1',
    'v2.11.3',
    'v2.11.4',
    'v2.11.5',
    'v2.12.0',
  ]);
  it('turns the run-record exemption on only for a release whose record sensor covers run records', async () => {
    const TIMESTAMP_BODY = 'Discovered: 2026-10-08T00:00:00Z\n';
    const exemptBySensor = {};

    for (const profileId of PROFILE_IDS) {
      const { workflow, releaseLibrary } = await fixtureContext(profileId);
      const covers = RUN_RECORD_RELEASES.has(profileId);
      expect(recordSensorsCoverRunRecords(releaseLibrary.sensorsById), profileId).toBe(covers);
      const scopes = [
        ...new Set(
          workflow.placements.flatMap((placement) => Object.keys(placement.scopeMembership ?? {})),
        ),
      ].toSorted();

      for (const scope of scopes) {
        const { plan } = buildExecutionPlan({ workflow, scope, library: releaseLibrary });
        for (const stage of plan?.stages ?? []) {
          for (const sensor of stage.sensors ?? []) {
            if (sensor.sensorId !== 'required-sections') continue;
            exemptBySensor[`${profileId}/${scope}/${stage.stageId}`] = Boolean(
              sensor.recordTimestampExempt,
            );
            expect(
              evalRequiredSections(TIMESTAMP_BODY, 'practices-discovery-timestamp', {
                recordTimestampExempt: Boolean(sensor.recordTimestampExempt),
              }),
              `${profileId}/${scope}/${stage.stageId}`,
            ).toMatchObject(
              covers ? { pass: true } : { pass: false, detail: { h2_count: 0, findings_count: 2 } },
            );
          }
        }
      }
    }

    const exempt = Object.entries(exemptBySensor);
    expect(exempt.length).toBeGreaterThan(0);
    const onRelease = (key) => RUN_RECORD_RELEASES.has(key.split('/')[0]);
    expect(exempt.filter(([key, on]) => on !== onRelease(key))).toEqual([]);
    for (const profileId of RUN_RECORD_RELEASES) {
      expect(
        exempt.some(([key]) => key.startsWith(`${profileId}/`)),
        profileId,
      ).toBe(true);
    }
  });

  // 2.11.2 dropped the two-heading floor, so of the allowlisted releases only
  // 2.11.3 and later run without it. An intent pinned to 2.11.0 or 2.11.1 keeps
  // the verdict it had: a one-heading document still reports a missing heading.
  const NO_HEADING_FLOOR_RELEASES = new Set(['v2.11.3', 'v2.11.4', 'v2.11.5', 'v2.12.0']);
  it('drops the heading floor only for a release whose own sensor dropped it', async () => {
    const ONE_HEADING = '## Coverage\n| FR-1 | ok |\n';
    const floorBySensor = {};

    for (const profileId of PROFILE_IDS) {
      const { workflow, releaseLibrary, legacyLibrary } = await fixtureContext(profileId);
      const dropped = NO_HEADING_FLOOR_RELEASES.has(profileId);
      const { plan } = buildExecutionPlan({ workflow, scope: 'poc', library: releaseLibrary });
      const legacy = buildExecutionPlan({ workflow, scope: 'poc', library: legacyLibrary }).plan;
      expect(
        legacy.stages.flatMap((stage) => stage.sensors ?? []).filter((s) => s.noHeadingFloor),
        `${profileId} unpinned`,
      ).toEqual([]);
      for (const stage of plan?.stages ?? []) {
        const sensor = stage.sensors?.find((s) => s.sensorId === 'required-sections');
        if (!sensor) continue;
        floorBySensor[`${profileId}/${stage.stageId}`] = !sensor.noHeadingFloor;
        expect(
          evalRequiredSections(ONE_HEADING, 'traceability', {
            noHeadingFloor: Boolean(sensor.noHeadingFloor),
          }),
          `${profileId}/${stage.stageId}`,
        ).toMatchObject(dropped ? { pass: true } : { pass: false, detail: { findings_count: 1 } });
      }
    }

    const entries = Object.entries(floorBySensor);
    expect(entries.length).toBeGreaterThan(0);
    const keepsFloor = (key) => !NO_HEADING_FLOOR_RELEASES.has(key.split('/')[0]);
    expect(entries.filter(([key, floor]) => floor !== keepsFloor(key))).toEqual([]);
    for (const profileId of PROFILE_IDS) {
      expect(
        entries.some(([key]) => key.startsWith(`${profileId}/`)),
        profileId,
      ).toBe(true);
    }
  });

  // Every release from 2.6.18 judges upstream coverage over the stage's whole
  // output; 2.3.3 judges each file alone, and so does every unpinned plan.
  it('judges upstream coverage across the stage deliverables from 2.6.18 on', async () => {
    const acrossByProfile = {};

    for (const profileId of PROFILE_IDS) {
      const { workflow, releaseLibrary, legacyLibrary } = await fixtureContext(profileId);
      const release = buildExecutionPlan({ workflow, scope: 'poc', library: releaseLibrary }).plan;
      const legacy = buildExecutionPlan({ workflow, scope: 'poc', library: legacyLibrary }).plan;
      const coverageOf = (plan) =>
        (plan?.stages ?? [])
          .flatMap((stage) => stage.sensors ?? [])
          .filter((sensor) => sensor.sensorId === 'upstream-coverage');
      expect(coverageOf(release).length, profileId).toBeGreaterThan(0);
      acrossByProfile[profileId] = [
        ...new Set(coverageOf(release).map((sensor) => Boolean(sensor.coversStageDeliverables))),
      ];
      expect(
        coverageOf(legacy).filter((sensor) => sensor.coversStageDeliverables),
        profileId,
      ).toEqual([]);
    }

    expect(acrossByProfile).toEqual(
      Object.fromEntries(PROFILE_IDS.map((id) => [id, [id !== 'current-stable']])),
    );
  });

  // Every script sensor every allowlisted release runs, with the flag it is
  // spawned on and the budget it gets. A release that authors no input contract
  // keeps `--file-path`, and every authored budget is honoured as authored up to
  // the ceiling — no release at or below 2.9.0 reaches it, and 2.11.0's
  // 1200-second code sensors are clamped to it.
  it('spawns every release script sensor on its declared flag within its authored budget', async () => {
    const specsByProfile = {};

    for (const profileId of PROFILE_IDS) {
      const { workflow, releaseLibrary } = await fixtureContext(profileId);
      const scopes = [
        ...new Set(
          workflow.placements.flatMap((placement) => Object.keys(placement.scopeMembership ?? {})),
        ),
      ].toSorted();
      const specs = new Set();

      for (const scope of scopes) {
        const { plan } = buildExecutionPlan({ workflow, scope, library: releaseLibrary });
        for (const stage of plan?.stages ?? []) {
          for (const sensor of stage.sensors ?? []) {
            if (sensorKind(sensor) !== 'script') continue;
            const { ok, spec } = validateScriptSpec(sensor);
            expect(ok, `${profileId}/${scope}/${sensor.sensorId}`).toBe(true);
            specs.add(`${sensor.sensorId} ${spec.pathFlag} ${spec.timeoutMs} ${spec.boundedBy}`);
            // A sensor whose flag this change moves must be advisory, or the
            // verdict it can now reach would move a gate outcome.
            if (spec.pathFlag !== '--file-path') {
              expect(
                severityGate(SENSOR_RESULT.FAIL, sensor.severity),
                `${profileId}/${scope}/${sensor.sensorId}`,
              ).toEqual({ continues: true, held: false });
            }
          }
        }
      }
      specsByProfile[profileId] = [...specs].toSorted();
    }

    const documentSensors = [
      'claim-sources --output-path 5000 authored',
      'traceability --output-path 5000 authored',
    ];
    const codeSensors = [
      'linter --file-path 30000 authored',
      'type-check --file-path 60000 authored',
    ];
    // 2.11.1, 2.11.3, 2.11.4, 2.11.5 and 2.12.0 author the same sensors and
    // budgets as 2.11.0.
    const release211Sensors = [
      'claim-sources --output-path 300000 authored',
      'linter --file-path 600000 ceiling',
      'traceability --output-path 300000 authored',
      'type-check --file-path 600000 ceiling',
    ];
    expect(specsByProfile).toEqual({
      'current-stable': codeSensors,
      'v2.6.18': [...documentSensors, ...codeSensors].toSorted(),
      'v2.7.0': [...documentSensors, ...codeSensors].toSorted(),
      'v2.8.2': [...documentSensors, ...codeSensors].toSorted(),
      'v2.9.0': [...documentSensors, ...codeSensors].toSorted(),
      'v2.11.0': release211Sensors,
      'v2.11.1': release211Sensors,
      'v2.11.3': release211Sensors,
      'v2.11.4': release211Sensors,
      'v2.11.5': release211Sensors,
      'v2.12.0': release211Sensors,
    });
  });
});
