import { uiI18n } from '@/lib/i18n';
// A deployment can send API-key inference to a Bedrock gateway instead of Amazon Bedrock
// (Terraform `bedrock_gateway_url`). Bedrock keys are then gateway keys, and only Claude Code
// can use them: OpenCode and Codex always call AWS endpoints.

/** Host of the Bedrock gateway for display and network allowlists; null without a gateway. */
export function bedrockGatewayHost(url?: string | null): string | null {
  if (!url) return null;
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/**
 * Wording of the field that holds a Bedrock key: an Amazon Bedrock API key, or with a gateway
 * the key of that gateway.
 */
export function bedrockKeyFieldCopy(gatewayHost: string | null) {
  if (gatewayHost) {
    return {
      label: uiI18n.t('bedrockGateway.bedrockGatewayKey'),
      emptyPlaceholder: uiI18n.t('bedrockGateway.enterTheGatewayKey'),
      rotatePlaceholder: uiI18n.t('bedrockGateway.enterANewKeyToRotateOr'),
      helpText: uiI18n.t('bedrockGateway.sentToTheBedrockGatewayAtGatewayHost', { gatewayHost }),
    };
  }
  return {
    label: uiI18n.t('bedrockGateway.bedrockBearerToken'),
    emptyPlaceholder: uiI18n.t('bedrockGateway.enterAWSBEARERTOKENBEDROCKValue'),
    rotatePlaceholder: uiI18n.t('bedrockGateway.enterANewTokenToRotateOr'),
    helpText: uiI18n.t('bedrockGateway.enablesClaudeCodeOpenCodeAndCodex'),
  };
}

/** Why the runtime reports an installed, authenticated CLI as unavailable. */
export const bedrockGatewayUnavailable = () =>
  uiI18n.t('bedrockGateway.notSupportedByTheBedrockGateway');
