import { useCallback, useEffect, useRef, useState } from 'react';
import { AgentOutputTranscript } from '@/components/agent-output/AgentOutputTranscript';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { IntentDescriptionFields } from '@/components/intent/IntentDescriptionFields';
import { ArtifactCard } from '@/components/intent/ArtifactCard';
import { LocalGateForm } from './LocalGateForm';
import {
  localCopilotApi,
  type LocalCopilotApi,
  type LocalPhase,
  type LocalState,
} from './local-copilot-api';

const PHASES: Record<LocalPhase, string> = {
  idle: 'Ready',
  starting: 'Preparing local workspace',
  running: 'Copilot is running',
  waiting: 'Waiting for your answer',
  resuming: 'Resuming the saved conversation',
  checking: 'Running isolated checks',
  review: 'Review the changes and test results',
  reviewed: 'Reviewed - worktree kept locally',
  interrupted: 'Interrupted - no work resumed automatically',
  stopping: 'Stopping the run',
  stopped: 'Stopped',
  succeeded: 'Completed',
  failed: 'Run failed',
};
const ACTIVE = new Set<LocalPhase>([
  'starting',
  'running',
  'waiting',
  'resuming',
  'checking',
  'review',
  'interrupted',
  'stopping',
]);
const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : 'The local request failed.';

export function LocalCopilotPanel({ api = localCopilotApi }: { api?: LocalCopilotApi }) {
  const [state, setState] = useState<LocalState | null>(null);
  const [connectionError, setConnectionError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [repository, setRepository] = useState('');
  const [title, setTitle] = useState('');
  const [prompt, setPrompt] = useState('');
  const [checks, setChecks] = useState<'node-test' | 'none'>('node-test');
  const [useCommittedHead, setUseCommittedHead] = useState(false);
  const generation = useRef(0);
  const mounted = useRef(false);
  const refresh = useCallback(
    async (signal?: AbortSignal) => {
      const request = ++generation.current;
      try {
        const next = await api.state(signal);
        if (mounted.current && request === generation.current) {
          setState(next);
          setConnectionError(null);
        }
      } catch (error) {
        if (!signal?.aborted && mounted.current && request === generation.current)
          setConnectionError(errorMessage(error));
      }
    },
    [api],
  );
  useEffect(() => {
    mounted.current = true;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      await refresh(controller.signal);
      if (!controller.signal.aborted) timer = setTimeout(poll, 1000);
    };
    void poll();
    return () => {
      mounted.current = false;
      controller.abort();
      clearTimeout(timer);
    };
  }, [refresh]);

  const perform = async (operation: () => Promise<void>) => {
    setSubmitting(true);
    setActionError(null);
    try {
      await operation();
    } catch (error) {
      if (mounted.current) setActionError(errorMessage(error));
    } finally {
      await refresh();
      if (mounted.current) setSubmitting(false);
    }
  };
  const active = state && !state.archived ? ACTIVE.has(state.phase) : false;
  const waiting = state?.phase === 'waiting' || state?.phase === 'review';
  const unavailable = !state || submitting || Boolean(connectionError);
  const error = connectionError || actionError || state?.error;
  const runId = state?.runId;
  const gate = state?.gate;
  const history = state?.history ?? [];
  const displayedTask = active ? state?.localTask : null;
  const headOnly = displayedTask ? displayedTask.useCommittedHead === true : useCommittedHead;

  return (
    <main className="min-h-screen bg-background text-foreground">
      <div className="mx-auto max-w-5xl space-y-6 px-4 py-8 sm:px-8">
        <header className="space-y-2">
          <p className="text-sm font-medium text-muted-foreground">Local development prototype</p>
          <h1 className="text-2xl font-semibold">Copilot workflow</h1>
          <p className="max-w-3xl text-sm text-muted-foreground">
            Plan a task, approve its file scope, and review changes in an isolated worktree. The
            original checkout is never edited, committed, or pushed by this workflow.
          </p>
          <p className="text-sm">
            Uses your Copilot allowance. No AWS deployment. One active run at a time.
          </p>
        </header>

        <section aria-labelledby="task-heading" className="space-y-5 rounded-lg border p-5">
          <h2 id="task-heading" className="text-lg font-semibold">
            {displayedTask ? 'Current intent' : 'New local intent'}
          </h2>
          <div className="space-y-1.5">
            <Label htmlFor="local-repository">Local repository</Label>
            <Input
              id="local-repository"
              value={displayedTask?.repository ?? repository}
              disabled={unavailable || active}
              placeholder="Absolute path to a local Git checkout"
              onChange={(event) => {
                setRepository(event.target.value);
                setUseCommittedHead(false);
                setActionError(null);
              }}
            />
            <p className="text-xs text-muted-foreground">
              Starts from committed HEAD in a detached worktree. Small repositories only; symlinks,
              submodules, checkout filters, and secret files are not supported.
            </p>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="local-source-policy">Source snapshot</Label>
            <Select
              value={headOnly ? 'head' : 'clean'}
              disabled={unavailable || active}
              onValueChange={(value) => {
                if (value !== 'head' && value !== 'clean')
                  throw new Error('Unsupported source snapshot selection');
                setUseCommittedHead(value === 'head');
                setActionError(null);
              }}
            >
              <SelectTrigger id="local-source-policy" aria-describedby="local-source-policy-help">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="clean">Require a clean checkout (default)</SelectItem>
                <SelectItem value="head">Use committed HEAD only</SelectItem>
              </SelectContent>
            </Select>
            <p id="local-source-policy-help" className="text-xs text-muted-foreground">
              {headOnly
                ? 'Staged, unstaged, and untracked edits are excluded. They stay untouched in the original checkout; only the captured HEAD commit is used.'
                : 'The source checkout must be clean. To leave existing local edits in place and exclude them, explicitly select "Use committed HEAD only".'}
            </p>
          </div>
          <IntentDescriptionFields
            title={displayedTask?.title ?? title}
            prompt={displayedTask?.prompt ?? prompt}
            onTitleChange={setTitle}
            onPromptChange={setPrompt}
            disabled={unavailable || active}
            titleMaxLength={200}
            promptMaxLength={4000}
          />
          <div className="space-y-1.5">
            <Label htmlFor="local-checks">Checks after implementation</Label>
            <Select
              value={displayedTask?.checks ?? checks}
              disabled={unavailable || active}
              onValueChange={(value) => {
                if (value !== 'node-test' && value !== 'none')
                  throw new Error('Unsupported check selection');
                setChecks(value);
              }}
            >
              <SelectTrigger id="local-checks">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="node-test">
                  Node built-in tests (isolated Docker container)
                </SelectItem>
                <SelectItem value="none">Review only - do not run tests</SelectItem>
              </SelectContent>
            </Select>
            <p className="text-xs text-muted-foreground">
              Node checks use node --test with no network, credentials, dependency installation, or
              writable repository mount. Other stacks are review-only for now.
            </p>
          </div>
          <Button
            size="lg"
            variant={gate ? 'outline' : 'default'}
            disabled={
              unavailable || active || !repository.trim() || !title.trim() || !prompt.trim()
            }
            onClick={() =>
              state &&
              void perform(() =>
                api.start(state.token, {
                  repository: repository.trim(),
                  title,
                  prompt,
                  checks,
                  useCommittedHead,
                }),
              )
            }
          >
            Plan task
          </Button>
        </section>

        <section aria-labelledby="run-heading" className="space-y-4 rounded-lg border p-5">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h2 id="run-heading" className="text-lg font-semibold">
                {state?.localTask?.title ?? 'Local run'}
              </h2>
              <p role="status" aria-live="polite" className="mt-1 text-sm">
                {state ? PHASES[state.phase] : 'Connecting to local services'}
              </p>
            </div>
            <p className="text-xs text-muted-foreground">{state?.version}</p>
          </div>
          {history.length > 0 && (
            <div className="space-y-1.5">
              <Label htmlFor="local-history">Run history</Label>
              <Select
                value={runId ?? undefined}
                disabled={submitting || active}
                onValueChange={(id) => {
                  if (state) void perform(() => api.select(state.token, id));
                }}
              >
                <SelectTrigger id="local-history">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {history.map((run) => (
                    <SelectItem key={run.id} value={run.id}>
                      {run.title} - {PHASES[run.phase]} ({run.id.slice(0, 8)})
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          )}
          {state?.localTask && (
            <div className="space-y-1 break-words text-xs text-muted-foreground">
              <p className="whitespace-pre-wrap">Goal: {state.localTask.prompt}</p>
              <p>
                Source: <code>{state.localTask.repository}</code>
              </p>
              <p>
                Worktree: <code>{state.localTask.workspaceDir}</code>
              </p>
              <p>
                Base: <code>{state.localTask.baseSha}</code>
              </p>
              <p>
                Snapshot:{' '}
                {state.localTask.useCommittedHead
                  ? 'Committed HEAD only; local edits excluded.'
                  : 'Committed HEAD; clean checkout required.'}
              </p>
            </div>
          )}
          {state?.archived && <p className="text-sm">Archived snapshot (read-only).</p>}
          <div className="flex flex-wrap gap-3">
            <Button
              size="lg"
              variant="outline"
              className="rounded border-2 text-base font-semibold"
              disabled={unavailable || active}
              onClick={() => state && void perform(() => api.start(state.token))}
            >
              Start sample
            </Button>
            <Button
              size="lg"
              variant="outline"
              className="rounded border-2 text-base font-semibold"
              disabled={!state || submitting || !active || state.phase === 'stopping'}
              onClick={() => state && runId && void perform(() => api.stop(state.token, runId))}
            >
              Stop run
            </Button>
          </div>
          <p className="text-xs text-muted-foreground">
            Each agent leg is limited to three minutes. The CLI applies a 30-AI-credit soft session
            cap; this is not a hard spending guarantee. Reloading this page does not start, answer,
            or stop a run.
          </p>
          {error && (
            <div role="alert" className="rounded border border-destructive p-3 text-sm">
              <p className="font-semibold">Action needed</p>
              <p className="mt-1 break-words">{error}</p>
              {/(ECONNREFUSED|docker|socket)/i.test(error) ? (
                <p className="mt-2 text-muted-foreground">
                  Start Docker Desktop, then restart this local UI. Saved work and database volumes
                  are retained.
                </p>
              ) : /private launcher|local access/i.test(error) ? (
                <p className="mt-2 text-muted-foreground">
                  Open the private launcher printed by{' '}
                  <code>node scripts/copilot-local-ui.mjs --open</code>.
                </p>
              ) : /credential_|copilot.*(sign.?in|auth)/i.test(error) ? (
                <p className="mt-2 text-muted-foreground">
                  For Copilot sign-in problems, run{' '}
                  <code>node scripts/copilot-agent-e2e.mjs --login</code>.
                </p>
              ) : null}
            </div>
          )}
        </section>

        <section aria-labelledby="artifacts-heading" className="space-y-3 rounded-lg border p-5">
          <h2 id="artifacts-heading" className="text-lg font-semibold">
            Plan, changes, and artifacts
          </h2>
          {state?.artifacts.length ? (
            state.artifacts.map((artifact) => (
              <ArtifactCard
                key={artifact.id}
                artifact={artifact}
                heading={<h3 className="font-semibold">{artifact.title}</h3>}
              />
            ))
          ) : (
            <p className="text-sm text-muted-foreground">
              The agent's plan and results will appear here.
            </p>
          )}
          {state?.review && (
            <p className="text-sm">
              Checks: <strong>{state.review.checks.status}</strong>. Keeping this worktree only
              records your review; it does not merge, commit, or push anything.
            </p>
          )}
          {state?.verification?.sessionPreserved && (
            <p className="text-sm">
              The saved Copilot conversation was restored in a fresh process.
            </p>
          )}
        </section>

        <section aria-labelledby="answer-heading" className="space-y-3 rounded-lg border p-5">
          <h2 id="answer-heading" className="text-lg font-semibold">
            Your answer
          </h2>
          {state && gate && runId ? (
            <LocalGateForm
              key={gate.id}
              gate={gate}
              disabled={unavailable || !waiting || state.archived}
              onAnswer={async (answer) => {
                setActionError(null);
                await api.answer(state.token, runId, gate.id, answer);
                await refresh();
              }}
            />
          ) : (
            <p className="text-sm">
              {state?.answer
                ? `${state.answer.text} You answered: ${state.answer.answer}.`
                : "The agent's question will appear here. It will not be answered automatically."}
            </p>
          )}
          <p className="text-xs text-muted-foreground">
            Select the offered option and submit your answer. Approving a plan permits writes only
            to its listed files. Use Stop run if you do not want to continue.
          </p>
        </section>

        <section aria-labelledby="output-heading" className="space-y-3 rounded-lg border p-5">
          <h2 id="output-heading" className="text-lg font-semibold">
            Live output
          </h2>
          <p className="text-xs text-muted-foreground">
            Read from the local process store every second.
          </p>
          <div role="log" aria-label="Agent output" aria-live="polite" aria-relevant="additions">
            {state?.outputs.length ? (
              <AgentOutputTranscript rows={state.outputs} hasRaw={false} />
            ) : (
              <p className="text-sm text-muted-foreground">No agent output yet.</p>
            )}
          </div>
        </section>

        <footer className="text-xs text-muted-foreground">
          This is not the full product dashboard. History, parked questions, and worktrees survive
          normal server restarts. Active work is interrupted, never resumed automatically. Ctrl+C
          stops this server's containers but retains its database volumes and private evidence under{' '}
          <code>test/e2e/artifacts/</code>.
        </footer>
      </div>
    </main>
  );
}
