// How a registry's verification status and a connection test result read.
// Status is always text (the pill's colour only repeats it), and a test
// result always carries its cause and its fix in plain words.

import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { RelativeTime } from '@/components/ui/relative-time';
import { ConfigStatusBadge } from '@/components/settings/ConfigStatusBadge';
import { formatAbsolute } from '@/lib/timeAgo';
import type {
  RegistryCaCertificate,
  RegistryTestResult,
  RegistryVerification,
} from '@/services/packageRegistries';
import { VERIFICATION_LABELS } from './registryText';

const STATUS_KEYS = {
  verified: 'configured',
  not_verified: 'incomplete',
  failed: 'error',
} as const;

export function RegistryVerificationBadge({ status }: { status: RegistryVerification['status'] }) {
  return <ConfigStatusBadge status={STATUS_KEYS[status]} label={VERIFICATION_LABELS[status]} />;
}

/**
 * Status as text, the time of the last test, who saved without a passed test,
 * and the cause and fix of a last test that did not pass.
 */
export function RegistryVerificationStatus({
  verification,
}: {
  verification: RegistryVerification;
}) {
  const lastTest =
    verification.status !== 'verified' && verification.result && !verification.result.passed
      ? verification.result
      : null;
  return (
    <div className="space-y-1 text-xs text-muted-foreground">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <RegistryVerificationBadge status={verification.status} />
        {verification.testedAt ? (
          <RelativeTime value={verification.testedAt} prefix="Last tested" />
        ) : (
          <span>Never tested</span>
        )}
        {verification.status === 'not_verified' && verification.override ? (
          <span>
            Saved without a passed test by {verification.override.by}{' '}
            <RelativeTime value={verification.override.at} />
          </span>
        ) : null}
      </div>
      {lastTest ? <RegistryCauseAndFix test={lastTest} /> : null}
    </div>
  );
}

export const testOutcomeTitle = (test: RegistryTestResult) => {
  if (test.passed) return 'The connection test passed';
  return test.couldNotRun ? 'The connection test could not run' : 'The connection test failed';
};

/** Cause and fix of a test, as plain text (for use inside dialogs and lists). */
export function RegistryCauseAndFix({ test }: { test: RegistryTestResult }) {
  return (
    <>
      <p>
        <span className="font-medium text-foreground">Cause:</span> {test.cause}
      </p>
      {test.fix ? (
        <p>
          <span className="font-medium text-foreground">Fix:</span> {test.fix}
        </p>
      ) : null}
    </>
  );
}

/** A test result as an announced notice: outcome, cause and fix. */
export function RegistryTestOutcome({
  test,
  testId,
}: {
  test: RegistryTestResult;
  testId?: string;
}) {
  const tone = test.passed ? 'success' : test.couldNotRun ? 'warning' : 'danger';
  return (
    <Alert tone={tone} title={testOutcomeTitle(test)} data-testid={testId}>
      <AlertDescription className="space-y-1">
        {test.passed ? <p>{test.cause}</p> : <RegistryCauseAndFix test={test} />}
      </AlertDescription>
    </Alert>
  );
}

/** Subject and expiry of each CA certificate, with a warning in words. */
export function RegistryCertificateList({
  certificates,
}: {
  certificates: RegistryCaCertificate[];
}) {
  if (certificates.length === 0) return null;
  return (
    <ul className="space-y-1 text-xs" aria-label="CA certificates">
      {certificates.map((certificate, index) => (
        <li
          key={`${certificate.subject}-${index}`}
          className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-md border px-2 py-1.5"
        >
          <span className="min-w-0 break-all font-medium">{certificate.subject}</span>
          <span className="text-muted-foreground">
            {certificate.expired ? 'Expired on' : 'Expires on'}{' '}
            {formatAbsolute(certificate.notAfter, { includeTime: false })}
          </span>
          {certificate.expired ? (
            <Badge variant="destructive" size="sm">
              Expired
            </Badge>
          ) : certificate.expiresSoon ? (
            <Badge variant="warning" size="sm">
              Expires within 30 days
            </Badge>
          ) : null}
        </li>
      ))}
    </ul>
  );
}
