import { useState } from 'react';
import { Play, TriangleAlert, XCircle } from 'lucide-react';
import { useIntent } from '@/contexts/IntentContext';
import { useSpacePermissions } from '@/contexts/SpacePermissionsContext';
import { resumeOrExplain, type ResumeNotice } from '@/lib/intentActions';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';

/**
 * A recorded answer whose callback failed: a parked intent, a lane question of
 * a running intent, or an answered review alike. The server decides whether an
 * answer still needs its callback re-sent (`resumeAvailable`): the run is live
 * and still parked on that gate, through META for an engine gate or through
 * the asking stage for a question, which covers a unit lane while the intent
 * keeps running. Resume's expired (409) and retryable (503) outcomes are
 * explained by `resumeOrExplain`. Renders nothing when no answer is stuck and
 * nothing is left to say about the last attempt.
 */
export function ResumeRunAlert() {
  const { gates, resumeIntent, reload } = useIntent();
  const { readOnly } = useSpacePermissions();
  const [resuming, setResuming] = useState(false);
  const [notice, setNotice] = useState<ResumeNotice | null>(null);
  const [error, setError] = useState<string | null>(null);
  const resumeRequired = gates.some((gate) => gate.resumeAvailable === true);

  const resume = async () => {
    setResuming(true);
    setError(null);
    setNotice(null);
    try {
      setNotice(await resumeOrExplain(resumeIntent, reload));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to resume intent');
    } finally {
      setResuming(false);
    }
  };

  return (
    <>
      {resumeRequired && (
        <Alert
          tone="warning"
          title="Your answer was saved but the run did not continue"
          action={
            <Button
              type="button"
              size="sm"
              variant="outline"
              loading={resuming}
              disabled={readOnly}
              onClick={() => void resume()}
            >
              <Play aria-hidden="true" />
              Resume run
            </Button>
          }
        >
          <AlertDescription>
            Resume re-sends the recorded answer. No decision is asked again.
          </AlertDescription>
        </Alert>
      )}

      {notice && (
        <Alert
          tone={notice.kind === 'expired' ? 'danger' : 'warning'}
          icon={notice.kind === 'expired' ? <XCircle /> : <TriangleAlert />}
          title={notice.title}
          action={
            <Button type="button" size="sm" variant="ghost" onClick={() => setNotice(null)}>
              Dismiss
            </Button>
          }
        >
          <AlertDescription>{notice.message}</AlertDescription>
        </Alert>
      )}

      {error && (
        <Alert
          tone="danger"
          live
          title="The run could not be resumed"
          action={
            <Button type="button" size="sm" variant="ghost" onClick={() => setError(null)}>
              Dismiss
            </Button>
          }
        >
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
    </>
  );
}
