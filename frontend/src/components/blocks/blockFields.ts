import { uiI18n } from '@/lib/i18n';
import type { BlockType } from '@/services/blocks';

// Declarative field config driving the generic simple-block form. Each block
// type lists the extra attributes (beyond the common id/name/description/body)
// it exposes as plain inputs. Stages are NOT here — they have a dedicated
// three-compartment editor (StageEditor) — so this covers the simple types.

export interface BlockField {
  key: string;
  label: string;
  // text: single-line input · textarea: multi-line · csv: comma-separated → string[]
  kind: 'text' | 'textarea' | 'csv';
  placeholder?: string;
  help?: string;
}

// Whether this type's body editor is shown, and what to call it.
export interface BlockTypeForm {
  fields: BlockField[];
  bodyLabel?: string; // omit to hide the body editor
  bodyHelp?: string;
  // When set, the type also shows a second editor for the block's executable
  // script (stored separately from the body as scriptRef — e.g. a SENSOR check).
  scriptLabel?: string;
  scriptHelp?: string;
}

export const SIMPLE_BLOCK_FORMS: Partial<Record<BlockType, BlockTypeForm>> = {
  agent: {
    fields: [
      {
        key: 'displayName',
        get label() {
          return uiI18n.t('blockFields.displayName');
        },
        kind: 'text',
        get placeholder() {
          return uiI18n.t('blockFields.architectAgent');
        },
      },
      {
        key: 'tier',
        get label() {
          return uiI18n.t('blockFields.tier');
        },
        kind: 'text',
        placeholder: 'judgment | balanced | templated',
        get help() {
          return uiI18n.t('blockFields.workShapedModelClassV2AgentFrontmatter');
        },
      },
      {
        key: 'modelOverride',
        get label() {
          return uiI18n.t('blockFields.modelOverrideLegacy');
        },
        kind: 'text',
        placeholder: 'opus | sonnet',
        get help() {
          return uiI18n.t('blockFields.rawModelPinFromPreTierBaselines');
        },
      },
      {
        key: 'disallowedTools',
        get label() {
          return uiI18n.t('blockFields.disallowedTools');
        },
        kind: 'text',
        placeholder: 'Task',
      },
      {
        key: 'tools',
        get label() {
          return uiI18n.t('blockFields.toolsAllowlist');
        },
        kind: 'csv',
        placeholder: 'read, shell',
        get help() {
          return uiI18n.t('blockFields.optionalWhenSetRestrictsTheAgentTo');
        },
      },
      {
        key: 'examples',
        get label() {
          return uiI18n.t('blockFields.knowledgeExamples');
        },
        kind: 'csv',
        placeholder: 'tech-stack.md, infrastructure-preferences.md',
        get help() {
          return uiI18n.t('blockFields.exampleTeamKnowledgeFilesThisAgentReads');
        },
      },
    ],
    get bodyLabel() {
      return uiI18n.t('blockFields.persona');
    },
    get bodyHelp() {
      return uiI18n.t('blockFields.responsibilitiesCollaborationAndKnowledgeLoadingOrder');
    },
  },
  scope: {
    fields: [
      {
        key: 'depth',
        get label() {
          return uiI18n.t('blockFields.depth');
        },
        kind: 'text',
        placeholder: 'Minimal | Standard | Comprehensive',
      },
      {
        key: 'testStrategy',
        get label() {
          return uiI18n.t('blockFields.testStrategy');
        },
        kind: 'text',
        placeholder: 'Minimal | Standard | Comprehensive',
        get help() {
          return uiI18n.t('blockFields.testDepthOrthogonalToDepthDefaultsTo');
        },
      },
      {
        key: 'keywords',
        get label() {
          return uiI18n.t('blockFields.keywords');
        },
        kind: 'csv',
        placeholder: 'mvp, minimum viable',
        get help() {
          return uiI18n.t('blockFields.commaSeparatedNaturalLanguageTriggersForAuto');
        },
      },
    ],
    get bodyLabel() {
      return uiI18n.t('blockFields.rationale');
    },
    get bodyHelp() {
      return uiI18n.t('blockFields.whyTheseStagesRunWhyOthersSkip');
    },
  },
  rule: {
    fields: [
      {
        key: 'layer',
        get label() {
          return uiI18n.t('blockFields.layer');
        },
        kind: 'text',
        placeholder: 'org | team | project | phase',
        get help() {
          return uiI18n.t('blockFields.chainOrgTeamTeamLearningsProjectProject');
        },
      },
      {
        key: 'phase',
        get label() {
          return uiI18n.t('blockFields.phaseWhenLayerPhase');
        },
        kind: 'text',
        placeholder: 'ideation | inception | construction | operation',
        get help() {
          return uiI18n.t('blockFields.aPhaseRuleAttachesToEveryStage');
        },
      },
      {
        key: 'pairing',
        get label() {
          return uiI18n.t('blockFields.pairedSensor');
        },
        kind: 'text',
        placeholder: 'required-sections | feedforward-only',
        get help() {
          return uiI18n.t('blockFields.optionalBindsThisRuleFeedforwardToA');
        },
      },
    ],
    get bodyLabel() {
      return uiI18n.t('blockFields.constraint');
    },
    get bodyHelp() {
      return uiI18n.t('blockFields.theConstraintTextAndItsRationale');
    },
  },
  sensor: {
    fields: [
      {
        key: 'command',
        get label() {
          return uiI18n.t('blockFields.command');
        },
        kind: 'text',
        placeholder: 'bun {{HARNESS_DIR}}/tools/aidlc-sensor-linter.ts',
        get help() {
          return uiI18n.t('blockFields.howTheDeterministicCheckIsRunAI');
        },
      },
      {
        key: 'severity',
        get label() {
          return uiI18n.t('blockFields.severity');
        },
        kind: 'text',
        placeholder: 'advisory',
      },
      {
        key: 'runtime',
        get label() {
          return uiI18n.t('settings.runtime');
        },
        kind: 'text',
        placeholder: 'bun',
      },
      {
        key: 'matches',
        get label() {
          return uiI18n.t('blockFields.matchesGlob');
        },
        kind: 'text',
        placeholder: '**/*.{ts,js}',
      },
      {
        key: 'category',
        get label() {
          return uiI18n.t('toolsRegistry.category');
        },
        kind: 'text',
        placeholder: 'code-quality | document-shape',
      },
      {
        key: 'timeoutSeconds',
        get label() {
          return uiI18n.t('blockFields.timeoutSeconds');
        },
        kind: 'text',
        placeholder: '30',
      },
    ],
    get bodyLabel() {
      return uiI18n.t('blockFields.manifest');
    },
    get bodyHelp() {
      return uiI18n.t('blockFields.theSensorManifestProseWhatItChecks');
    },
    get scriptLabel() {
      return uiI18n.t('blockFields.script');
    },
    get scriptHelp() {
      return uiI18n.t('blockFields.theCheckScriptTypeScriptTheCommandAbove');
    },
  },
  knowledge: {
    fields: [
      {
        key: 'tier',
        get label() {
          return uiI18n.t('blockFields.tier');
        },
        kind: 'text',
        placeholder: 'methodology | team',
        get help() {
          return uiI18n.t('blockFields.methodologyShipsInTheBaselineTeamIs');
        },
      },
      {
        key: 'agentRef',
        get label() {
          return uiI18n.t('settings.agent');
        },
        kind: 'text',
        placeholder: 'aidlc-product-agent | shared',
        get help() {
          return uiI18n.t('blockFields.theAgentThisKnowledgeAttachesToOr');
        },
      },
    ],
    get bodyLabel() {
      return uiI18n.t('blockFields.document');
    },
    get bodyHelp() {
      return uiI18n.t('blockFields.markdownReferenceLoadedByAgentsOnActivation');
    },
  },
  artifact: {
    fields: [
      {
        key: 'terminal',
        get label() {
          return uiI18n.t('blockFields.terminal');
        },
        kind: 'text',
        placeholder: 'true | false',
        get help() {
          return uiI18n.t('blockFields.aTerminalArtifactIsADeliberateEnd');
        },
      },
    ],
    get bodyLabel() {
      return uiI18n.t('blockFields.notes');
    },
    get bodyHelp() {
      return uiI18n.t('blockFields.optionalNotesOnTheArtifactAndIts');
    },
  },
  skill: {
    fields: [
      {
        key: 'argumentHint',
        get label() {
          return uiI18n.t('blockFields.argumentHint');
        },
        kind: 'text',
        placeholder: '"" | <stage-slug>',
        get help() {
          return uiI18n.t('blockFields.hintShownForTheSlashCommandArgument');
        },
      },
      {
        key: 'userInvocable',
        get label() {
          return uiI18n.t('blockFields.userInvocable');
        },
        kind: 'text',
        placeholder: 'true | false',
        get help() {
          return uiI18n.t('blockFields.whetherTheUserCanInvokeThisSkill');
        },
      },
      {
        key: 'classification',
        get label() {
          return uiI18n.t('blockFields.classification');
        },
        kind: 'text',
        placeholder: 'read-only',
        get help() {
          return uiI18n.t('blockFields.sideEffectClassEGReadOnly');
        },
      },
    ],
    get bodyLabel() {
      return uiI18n.t('blockFields.instructions');
    },
    get bodyHelp() {
      return uiI18n.t('blockFields.theRunnerPackInstructionsSKILLMdBody');
    },
  },
  template: {
    fields: [],
    get bodyLabel() {
      return uiI18n.t('blockFields.template');
    },
    get bodyHelp() {
      return uiI18n.t('blockFields.theScaffoldTemplateBodyIncludingAnySLOT');
    },
  },
};
