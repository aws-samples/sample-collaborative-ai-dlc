import { uiI18n } from '@/lib/i18n';
import type { AgentAuthProviderUi } from '../contract';
import { parseBedrockIamConfig } from './api';
import { BedrockIamWizard } from './BedrockIamWizard';

export const bedrockIamUi: AgentAuthProviderUi = Object.freeze({
  mode: 'iam',
  get noun() {
    return uiI18n.t('index.iamRole');
  },
  Setup: BedrockIamWizard,
  // The ExternalId stays out of summaries and reviews; genericSummary would list it.
  summarize: (configuration: Readonly<Record<string, unknown>>) => {
    const config = parseBedrockIamConfig(configuration);
    return config
      ? [
          { label: uiI18n.t('codeCommitSourceControlCard.role'), value: config.roleArn },
          { label: uiI18n.t('codeCommitSourceControlCard.region'), value: config.region },
        ]
      : [];
  },
});
