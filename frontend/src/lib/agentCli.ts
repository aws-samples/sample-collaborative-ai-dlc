import { uiI18n } from '@/lib/i18n';
import type { AgentCapabilities, AgentCredentialSource, ModelListSources } from '@/services/agents';
import type { AgentCli } from '@/services/projects';

export type AgentCredentialProvider = 'bedrock' | 'kiro';

interface AgentCliMetadata {
  label: string;
  modelLabel: string;
  description: string;
  credentialProvider: AgentCredentialProvider;
  modelHelp: {
    label: string;
    url: string;
  };
  modelPlaceholder: string;
}

export const AGENT_CLIS = [
  'kiro',
  'claude',
  'opencode',
  'codex',
] as const satisfies readonly AgentCli[];

export const AGENT_CLI_METADATA = {
  kiro: {
    label: 'Kiro',
    modelLabel: 'Kiro',
    get description() {
      return uiI18n.t('agentCli.awsKiroCLIDeviceFlowSSOAuthentication');
    },
    credentialProvider: 'kiro',
    modelHelp: {
      get label() {
        return uiI18n.t('agentCli.kiroModelIDs');
      },
      url: 'https://kiro.dev/docs/',
    },
    get modelPlaceholder() {
      return uiI18n.t('agentCli.modelID');
    },
  },
  claude: {
    label: 'Claude Code',
    modelLabel: 'Claude',
    get description() {
      return uiI18n.t('agentCli.anthropicClaudeCodeAWSBedrockAuthentication');
    },
    credentialProvider: 'bedrock',
    modelHelp: {
      get label() {
        return uiI18n.t('agentCli.bedrockModelIDs');
      },
      url: 'https://docs.aws.amazon.com/bedrock/latest/userguide/models-supported.html',
    },
    modelPlaceholder: 'us.anthropic.claude-sonnet-4-6',
  },
  opencode: {
    label: 'OpenCode',
    modelLabel: 'OpenCode',
    get description() {
      return uiI18n.t('agentCli.opencodeCLIAWSBedrockAuthentication');
    },
    credentialProvider: 'bedrock',
    modelHelp: {
      get label() {
        return uiI18n.t('agentCli.bedrockModelIDs');
      },
      url: 'https://docs.aws.amazon.com/bedrock/latest/userguide/models-supported.html',
    },
    modelPlaceholder: 'amazon-bedrock/us.anthropic.claude-sonnet-4-6',
  },
  codex: {
    label: 'Codex',
    modelLabel: 'Codex',
    get description() {
      return uiI18n.t('agentCli.openaiCodexCLIAWSBedrockAuthenticationOpenAI');
    },
    credentialProvider: 'bedrock',
    modelHelp: {
      get label() {
        return uiI18n.t('agentCli.codexOnBedrockModelIDs');
      },
      url: 'https://help.openai.com/en/articles/20001252-use-codex-with-amazon-bedrock',
    },
    modelPlaceholder: 'openai.gpt-5.5',
  },
} as const satisfies Record<AgentCli, AgentCliMetadata>;

export const AGENT_CREDENTIAL_SOURCE_LABELS = {
  get user() {
    return uiI18n.t('agentCli.personal');
  },
  get space() {
    return uiI18n.t('space.singular');
  },
  get platform() {
    return uiI18n.t('toolsRegistry.platform');
  },
} as const satisfies Record<AgentCredentialSource, string>;

/** Per-CLI list sources of a capabilities response. A backend that predates
 *  `sources` reports the Codex source only. */
export function modelListSources(models: AgentCapabilities['models']): ModelListSources {
  if (models?.sources) return models.sources;
  return models?.codexSource ? { codex: models.codexSource } : {};
}
