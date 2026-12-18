import { Navigate, useNavigate, useParams } from 'react-router';
import { useAuth } from '@/contexts/AuthContext';
import { useIntent } from '@/contexts/IntentContext';
import type { IntentGate } from '@/services/intents';
import { DiscussButton } from '@/components/discussion/DiscussButton';
import { GateCard } from '@/components/intent/GateCard';
import { IntentNotFoundState } from '@/components/intent/IntentNotFoundState';
import { gateQuestionCount } from '@/components/intent/PendingQuestionsTabs';
import { ResumeRunAlert } from '@/components/intent/ResumeRunAlert';
import { StageReview } from '@/components/intent/StageReview';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { ErrorState } from '@/components/ui/empty-state';
import { PageHeader } from '@/components/ui/page-header';
import { Skeleton } from '@/components/ui/skeleton';
import { StatusPill } from '@/components/ui/status-pill';
import { displayStageName } from '@/lib/displayNames';
import { isNativeIntent } from '@/lib/nativeIntent';

// One decision, on a page of its own: the review of a stage, or a question,
// an approval or a reviewer verdict reached through its link (a notification,
// the Execution page, "Review stage" on the intent). The page is about that
// gate only. What belongs to the intent as a whole (its actions menu, the
// pipeline, recovery) stays on the intent page, one step back.

// What is asked of the reader, per kind of gate. No count: the card numbers
// its questions ("Q1 / 2").
const GATE_INTRO: Record<
  IntentGate['kind'],
  { title: (stage: string, count: number) => string; needs: string }
> = {
  validation: {
    title: (stage) => `Review: ${stage}`,
    needs: 'Review what the agent produced, then approve it or send it back with feedback.',
  },
  question: {
    title: (stage, count) => `${stage} — ${count === 1 ? 'question' : 'questions'}`,
    needs: 'The agent needs an answer before this stage can continue.',
  },
  approval: {
    title: (stage) => `${stage} — approval`,
    needs: 'This stage needs your approval to continue.',
  },
  'review-verdict': {
    title: (stage) => `${stage} — reviewer verdict`,
    needs: 'A reviewer verdict is needed before this stage can continue.',
  },
};

// A gate of a native intent has no stage, and it is always a question: the
// title is the noun alone and the reason speaks of the run.
const NATIVE_GATE_INTRO = {
  title: (count: number) => (count === 1 ? 'Question' : 'Questions'),
  needs: 'The agent needs an answer before the run can continue.',
};

export default function IntentReviewPage() {
  const { projectId, intentId, detail, loading, notFound, gates, reload, answerGate } = useIntent();
  const { humanTaskId } = useParams<{ humanTaskId: string }>();
  const navigate = useNavigate();
  const { user } = useAuth();
  const userName = user?.displayName || user?.email || '';

  if (!projectId || !intentId) return <IntentNotFoundState spacePath="/dashboard" />;
  const spacePath = `/space/${projectId}`;
  const workPath = `${spacePath}/intent/${intentId}`;
  if (loading && !detail) {
    return (
      <div className="space-y-6">
        <Skeleton label="Loading review" className="h-9 w-72 rounded-md" />
        <Skeleton className="h-24 rounded-lg" />
        <Skeleton className="h-64 rounded-lg" />
      </div>
    );
  }
  if (!detail && notFound) return <IntentNotFoundState spacePath={spacePath} />;
  if (!detail) {
    return (
      <ErrorState
        className="mx-auto mt-8 w-full max-w-lg"
        title="Couldn't load this review"
        description="The intent could not be retrieved. Check your connection and try again."
        headingLevel={1}
        onRetry={() => void reload()}
        secondaryAction={
          <Button variant="outline" size="sm" onClick={() => navigate(spacePath)}>
            Back to space
          </Button>
        }
      />
    );
  }
  // A draft has no gates: its one page is the compose page.
  if (detail.intent.status === 'DRAFT') return <Navigate to={`${workPath}/compose`} replace />;

  const backToIntent = () => navigate(workPath);
  const gate = gates.find((candidate) => candidate.humanTaskId === humanTaskId) ?? null;
  const pending = gate?.status === 'pending';
  const native = isNativeIntent(detail.intent);
  const intro = gate ? (GATE_INTRO[gate.kind] ?? GATE_INTRO.question) : null;
  // The stage as its row names it; a gate without a stage row falls back to its id.
  const stageId = gate
    ? detail.stages.find((row) => row.stageInstanceId === gate.stageInstanceId)?.stageId
    : null;
  const stageName = gate
    ? `${displayStageName(stageId ?? gate.stageInstanceId ?? gate.humanTaskId)}${gate.unitSlug ? ` · ${gate.unitSlug}` : ''}`
    : '';
  const title = !gate
    ? 'Review'
    : native && gate.kind !== 'validation'
      ? NATIVE_GATE_INTRO.title(gateQuestionCount(gate))
      : intro!.title(stageName, gateQuestionCount(gate));
  const review = pending && gate.kind === 'validation';

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        backTo={{ href: workPath, label: 'Back to intent' }}
        eyebrow={detail.intent.title?.trim() || undefined}
        title={title}
        status={
          gate ? (
            <StatusPill
              kind="gate"
              status={gate.status}
              since={pending ? gate.createdAt : null}
              size="md"
              hint
            />
          ) : undefined
        }
        subtitle={
          pending
            ? native && gate.kind !== 'validation'
              ? NATIVE_GATE_INTRO.needs
              : intro!.needs
            : undefined
        }
        primaryAction={
          review ? (
            <DiscussButton
              entityType="review"
              entityId={gate.humanTaskId}
              entityTitle={`Review ${stageName}`}
            />
          ) : undefined
        }
      />

      {/* A recorded answer whose callback failed is resumed from here too: the
          link of an answered gate leads to this page. */}
      <ResumeRunAlert />

      {review ? (
        <StageReview
          gate={gate}
          detail={detail}
          projectId={projectId}
          intentId={intentId}
          userName={userName}
          onAnswer={answerGate}
          onDecided={backToIntent}
        />
      ) : pending ? (
        // A question, an approval or a reviewer verdict: the same card as on
        // the intent page, never the review of a stage.
        <Card className="border-agent-waiting/30">
          <CardContent className="py-4">
            <GateCard
              gate={gate}
              projectId={projectId}
              intentId={intentId}
              userName={userName}
              // Once answered, the gate is no longer this page's: back to the intent.
              onAnswer={async (target, input) => {
                await answerGate(target, input);
                backToIntent();
              }}
            />
          </CardContent>
        </Card>
      ) : (
        // A warning, not an error: nothing failed. Somebody else answered, or
        // the run moved on, and a notification of the gate still leads here.
        // The way back is the header's link, as on every state of this page.
        <Alert tone="warning" title="This review is no longer pending">
          <AlertDescription>
            {gate?.status === 'superseded'
              ? 'It was retired without an answer when the run was cancelled or rewound. The intent page shows where the work stands now.'
              : gate
                ? `It was answered${gate.answeredByName || gate.answeredBy ? ` by ${gate.answeredByName || gate.answeredBy}` : ''}. The intent page shows where the work stands now.`
                : 'It may have been retired by a cancel or rewind, or it belongs to another intent run.'}
          </AlertDescription>
        </Alert>
      )}
    </div>
  );
}
