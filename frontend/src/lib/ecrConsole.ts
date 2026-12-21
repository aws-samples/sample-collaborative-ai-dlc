import { uiI18n } from '@/lib/i18n';
// The ECR console page of one image, where its complete scan findings are
// listed. Null when the image URI is not a private ECR repository URI.
export const ecrImageConsoleUrl = (imageUri?: string | null, imageDigest?: string | null) => {
  const match = imageUri?.match(
    /^(?<account>\d{12})\.dkr\.ecr\.(?<region>[a-z0-9-]+)\.amazonaws\.com\/(?<repository>[^:@]+)/,
  );
  if (!match?.groups || !imageDigest) return null;
  const { account, region, repository } = match.groups;
  return `https://${region}.console.aws.amazon.com/ecr/repositories/private/${account}/${repository}/_/image/${encodeURIComponent(imageDigest)}/details?region=${region}`;
};

// What the evidence says about the scan results it lists. An incomplete scan
// stopped at the platform's read bound, so its counts are partial.
export const scanFindingsNote = (
  scanFindings?: { incomplete?: boolean; findingsTruncated?: boolean; findings?: unknown[] } | null,
  accepted = false,
) => {
  if (scanFindings?.incomplete) {
    const partial = uiI18n.t('ecrConsole.theScanHasMoreFindingsThanThe');
    return accepted
      ? uiI18n.t('ecrConsole.partialAnAdministratorAcceptedThemWithoutA', { partial })
      : uiI18n.t('ecrConsole.partialReviewTheCompleteFindingsInECR', { partial });
  }
  if (scanFindings?.findingsTruncated && scanFindings.findings?.length) {
    return uiI18n.t('ecrConsole.thisListMayNotHoldEveryFinding');
  }
  return null;
};

// Finding links come from vulnerability feeds: render only https links,
// including those stored before the scan read filtered them.
export const httpsHref = (value?: string | null) => {
  try {
    return value && new URL(value).protocol === 'https:' ? value : null;
  } catch {
    return null;
  }
};

export const SEVERITIES = [
  ['CRITICAL', 'environmentRevisionWorkspace.critical'],
  ['HIGH', 'environmentRevisionWorkspace.high'],
  ['MEDIUM', 'environmentRevisionWorkspace.medium'],
  ['LOW', 'environmentRevisionWorkspace.low'],
  ['INFORMATIONAL', 'environmentRevisionWorkspace.informational'],
  ['UNTRIAGED', 'environmentRevisionWorkspace.untriaged'],
  ['UNDEFINED', 'environmentRevisionWorkspace.undefined'],
] as const;

export function scanSeverityLabel(severity: string, rawEnglish = false) {
  if (rawEnglish && uiI18n.resolvedLanguage !== 'ja') return severity;
  const label = SEVERITIES.find(([known]) => known === severity)?.[1];
  return label ? uiI18n.t(label) : severity;
}
