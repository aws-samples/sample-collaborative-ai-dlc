// How far the workflow of each directory of aidlc-records is, as a turn of
// AI-DLC reports it (aidlc-adapter.js) and as the host passes it on
// (native-turn.js). Written by hand from the section "Stage Progress" of each
// `aidlc-state.md`, and not by the code that reads it. It stands here once,
// for every test that expects it.
//
// The five state files are those of one workflow of AI-DLC 2.11.5 in the scope
// `poc`: five phases with 33 stages, of which the scope runs 8 and leaves 25
// out. Every file holds `[x]` for the three stages of the initialization and
// `[ ] … — SKIP` for the 25. They differ in the markers of the other five
// stages the scope runs. `plan-question` has no workflow, and so no tree.
const pending = 'pending';
const running = 'running';
const waiting = 'waiting';
const done = 'done';

const MARKED = {
  // `[-]` intent-capture, `[ ]` the four after it.
  question: {
    'intent-capture': running,
    'reverse-engineering': pending,
    'requirements-analysis': pending,
    'code-generation': pending,
    'build-and-test': pending,
  },
  // The same markers: the summary is confirmed inside the stage.
  'summary-confirmation': {
    'intent-capture': running,
    'reverse-engineering': pending,
    'requirements-analysis': pending,
    'code-generation': pending,
    'build-and-test': pending,
  },
  // `[?]` intent-capture, `[ ]` the four after it.
  gate: {
    'intent-capture': waiting,
    'reverse-engineering': pending,
    'requirements-analysis': pending,
    'code-generation': pending,
    'build-and-test': pending,
  },
  // `[x]` intent-capture and reverse-engineering, `[-]` requirements-analysis.
  'in-progress': {
    'intent-capture': done,
    'reverse-engineering': done,
    'requirements-analysis': running,
    'code-generation': pending,
    'build-and-test': pending,
  },
  // `[x]` all five.
  completed: {
    'intent-capture': done,
    'reverse-engineering': done,
    'requirements-analysis': done,
    'code-generation': done,
    'build-and-test': done,
  },
};

// The tree of the fixture `name`. `changed` holds the state of each stage
// whose line a test rewrote, by its id: also of one that the file leaves out.
export const progressAt = (name, changed = {}) => {
  const marked = MARKED[name];
  if (!marked) throw new Error(`aidlc-records holds no state file for "${name}"`);
  const rewritten = (id, held) => (id in changed ? { id, state: changed[id] } : held);
  const ran = (id) => rewritten(id, { id, state: done });
  const runs = (id) => rewritten(id, { id, state: marked[id] });
  const leftOut = (id) => rewritten(id, { id, excluded: true });
  return {
    scope: 'poc',
    phases: [
      {
        id: 'initialization',
        name: 'Initialization',
        stages: [ran('workspace-scaffold'), ran('workspace-detection'), ran('state-init')],
      },
      {
        id: 'ideation',
        name: 'Ideation',
        stages: [
          runs('intent-capture'),
          leftOut('market-research'),
          leftOut('feasibility'),
          leftOut('scope-definition'),
          leftOut('team-formation'),
          leftOut('rough-mockups'),
          leftOut('approval-handoff'),
        ],
      },
      {
        id: 'inception',
        name: 'Inception',
        stages: [
          runs('reverse-engineering'),
          leftOut('practices-discovery'),
          runs('requirements-analysis'),
          leftOut('user-stories'),
          leftOut('refined-mockups'),
          leftOut('domain-design'),
          leftOut('units-generation'),
          leftOut('contract-design'),
          leftOut('delivery-planning'),
        ],
      },
      {
        id: 'construction',
        name: 'Construction',
        stages: [
          leftOut('functional-design'),
          leftOut('nfr-requirements'),
          leftOut('nfr-design'),
          leftOut('infrastructure-design'),
          runs('code-generation'),
          runs('build-and-test'),
          leftOut('ci-pipeline'),
        ],
      },
      {
        id: 'operation',
        name: 'Operation',
        stages: [
          leftOut('deployment-pipeline'),
          leftOut('environment-provisioning'),
          leftOut('deployment-execution'),
          leftOut('observability-setup'),
          leftOut('incident-response'),
          leftOut('performance-validation'),
          leftOut('feedback-optimization'),
        ],
      },
    ],
  };
};
