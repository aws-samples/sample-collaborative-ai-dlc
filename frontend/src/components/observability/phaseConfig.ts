import { uiI18n } from '@/lib/i18n';
import type { StageStep } from './StepNode';

export interface PhaseConfig {
  key: 'INCEPTION' | 'CONSTRUCTION' | 'REVIEW' | 'OPERATIONS';
  label: string;
  icon: string;
  headerBg: string;
  headerText: string;
  blockBg: string;
  blockBorder: string;
  mandatoryBg: string;
  conditionalBg: string;
  steps: StageStep[];
  mainSteps: StageStep[];
  subSteps: StageStep[];
}

export type PhaseKey = 'INCEPTION' | 'CONSTRUCTION' | 'REVIEW' | 'OPERATIONS';
export const PHASE_ORDER: PhaseKey[] = ['INCEPTION', 'CONSTRUCTION', 'REVIEW', 'OPERATIONS'];

// Inception — deux rangées comme dans le diagramme
// Rangée principale (mandatory) : Workspace Detection → Requirements Analysis → Workflow Planning → Application Design → Units Generation
// Rangée secondaire (conditional, sous la principale) : Reverse Engineering (sous WD), User Stories (sous RA)
export const INCEPTION_MAIN: StageStep[] = [
  {
    key: 'workspace_detection',
    get label() {
      return uiI18n.t('phaseConfig.workspaceDetection');
    },
    mandatory: true,
  },
  {
    key: 'requirements_analysis',
    get label() {
      return uiI18n.t('phaseConfig.requirementsAnalysis');
    },
    mandatory: true,
  },
  {
    key: 'workflow_planning',
    get label() {
      return uiI18n.t('phaseConfig.workflowPlanning');
    },
    mandatory: true,
  },
  {
    key: 'application_design',
    get label() {
      return uiI18n.t('phaseConfig.applicationDesign');
    },
    mandatory: false,
  },
  {
    key: 'units_generation',
    get label() {
      return uiI18n.t('phaseConfig.unitsGeneration');
    },
    mandatory: false,
  },
];

export const INCEPTION_SUB: StageStep[] = [
  {
    key: 'reverse_engineering',
    get label() {
      return uiI18n.t('phaseConfig.reverseEngineering');
    },
    mandatory: false,
  },
  {
    key: 'user_stories',
    get label() {
      return uiI18n.t('phaseConfig.userStories');
    },
    mandatory: false,
  },
];

// Construction — une seule rangée
export const CONSTRUCTION_STEPS: StageStep[] = [
  {
    key: 'functional_design',
    get label() {
      return uiI18n.t('phaseConfig.functionalDesign');
    },
    mandatory: false,
  },
  {
    key: 'nfr_requirements',
    get label() {
      return uiI18n.t('phaseConfig.nFRRequirements');
    },
    mandatory: false,
  },
  {
    key: 'nfr_design',
    get label() {
      return uiI18n.t('phaseConfig.nFRDesign');
    },
    mandatory: false,
  },
  {
    key: 'infrastructure_design',
    get label() {
      return uiI18n.t('phaseConfig.infrastructureDesign');
    },
    mandatory: false,
  },
  {
    key: 'code_generation',
    get label() {
      return uiI18n.t('phaseConfig.codeGeneration');
    },
    mandatory: true,
  },
  {
    key: 'build_and_test',
    get label() {
      return uiI18n.t('phaseConfig.buildandTest');
    },
    mandatory: true,
  },
];

export const REVIEW_STEPS: StageStep[] = [
  {
    key: 'code_review',
    get label() {
      return uiI18n.t('phaseConfig.codeReview');
    },
    mandatory: true,
  },
  {
    key: 'pr_approval',
    get label() {
      return uiI18n.t('phaseConfig.pRApproval');
    },
    mandatory: true,
  },
];

// steps = toutes les steps (pour comptage), mainSteps/subSteps pour le rendu 2D
export const PHASE_CONFIGS: PhaseConfig[] = [
  {
    key: 'INCEPTION',
    get label() {
      return uiI18n.t('phaseConfig.inceptionPHASE');
    },
    icon: '🔵',
    headerBg: 'bg-blue-100/80 dark:bg-blue-950/70',
    headerText: 'text-blue-900 dark:text-blue-100',
    blockBg: 'bg-blue-50/60 dark:bg-blue-950/40',
    blockBorder: 'border-blue-300 dark:border-blue-700',
    mandatoryBg: 'bg-green-200 dark:bg-green-900/60 border-green-400 dark:border-green-600',
    conditionalBg:
      'bg-yellow-100 dark:bg-yellow-900/40 border-yellow-400 dark:border-yellow-600 border-dashed',
    steps: [...INCEPTION_MAIN, ...INCEPTION_SUB],
    mainSteps: INCEPTION_MAIN,
    subSteps: INCEPTION_SUB,
  },
  {
    key: 'CONSTRUCTION',
    get label() {
      return uiI18n.t('phaseConfig.constructionPHASE');
    },
    icon: '🟢',
    headerBg: 'bg-emerald-100/80 dark:bg-emerald-950/70',
    headerText: 'text-emerald-900 dark:text-emerald-100',
    blockBg: 'bg-emerald-50/60 dark:bg-emerald-950/40',
    blockBorder: 'border-emerald-300 dark:border-emerald-700',
    mandatoryBg: 'bg-green-200 dark:bg-green-900/60 border-green-400 dark:border-green-600',
    conditionalBg:
      'bg-yellow-100 dark:bg-yellow-900/40 border-yellow-400 dark:border-yellow-600 border-dashed',
    steps: CONSTRUCTION_STEPS,
    mainSteps: CONSTRUCTION_STEPS,
    subSteps: [],
  },
  {
    key: 'REVIEW',
    get label() {
      return uiI18n.t('phaseConfig.reviewPHASE');
    },
    icon: '🟣',
    headerBg: 'bg-violet-100/80 dark:bg-violet-950/70',
    headerText: 'text-violet-900 dark:text-violet-100',
    blockBg: 'bg-violet-50/60 dark:bg-violet-950/40',
    blockBorder: 'border-violet-300 dark:border-violet-700',
    mandatoryBg: 'bg-green-200 dark:bg-green-900/60 border-green-400 dark:border-green-600',
    conditionalBg:
      'bg-yellow-100 dark:bg-yellow-900/40 border-yellow-400 dark:border-yellow-600 border-dashed',
    steps: REVIEW_STEPS,
    mainSteps: REVIEW_STEPS,
    subSteps: [],
  },
  {
    key: 'OPERATIONS',
    get label() {
      return uiI18n.t('phaseConfig.operationsPHASE');
    },
    icon: '🟠',
    headerBg: 'bg-amber-100/80 dark:bg-amber-950/70',
    headerText: 'text-amber-900 dark:text-amber-100',
    blockBg: 'bg-amber-50/60 dark:bg-amber-950/40',
    blockBorder: 'border-amber-300 dark:border-amber-700',
    mandatoryBg: 'bg-green-200 dark:bg-green-900/60 border-green-400 dark:border-green-600',
    conditionalBg:
      'bg-yellow-100 dark:bg-yellow-900/40 border-yellow-400 dark:border-yellow-600 border-dashed',
    steps: [],
    mainSteps: [],
    subSteps: [],
  },
];

export function phaseColorAt(index: number) {
  const cfg = PHASE_CONFIGS[index % PHASE_CONFIGS.length];
  return {
    headerBg: cfg.headerBg,
    headerText: cfg.headerText,
    blockBg: cfg.blockBg,
    blockBorder: cfg.blockBorder,
    mandatoryBg: cfg.mandatoryBg,
    conditionalBg: cfg.conditionalBg,
  };
}
