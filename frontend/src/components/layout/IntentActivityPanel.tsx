import { artifactReference, findArtifactByReference } from '@/contexts/artifactContent';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Bot, Clock, Eye, Maximize2, MessageSquare, X } from 'lucide-react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { cn } from '@/lib/utils';
import { formatTimelineTimestamp } from '@/lib/timeAgo';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { DiscussionsTab } from '@/components/discussion/DiscussionsTab';
import { DiscussionPanel, useDiscussions } from '@/components/discussion';
import { INTENT_OUTPUT_KEY, useIntent } from '@/contexts/IntentContext';
import { artifactAccent } from '@/components/intent/artifactAccent';
import { crossUnitReportForEvent } from '@/components/intent/CrossUnitFindings';
import { focusWorkProduct } from '@/components/intent/workProductsFocus';
import { ArtifactEditControls, ArtifactStaleBadge } from '@/components/intent/ArtifactEditControls';
import { ArtifactContentEditor } from '@/components/intent/ArtifactContentEditor';
import { ArtifactHistoryDrawer } from '@/components/intent/ArtifactHistoryDrawer';
import { ArtifactContent } from '@/components/intent/ArtifactContent';
import { ArtifactBodyStatus } from '@/components/intent/ArtifactBodyStatus';
import { type OpenArtifact } from '@/components/intent/ArtifactMarkdown';
import { scrollToReference } from '@/components/layout/scrollToReference';
import { AgentOutputTranscript } from '@/components/agent-output/AgentOutputTranscript';
import { useIntentGraph, type GraphNeighbor } from '@/hooks/useIntentGraph';
import { nodeTypeBadge, shortNodeType, humanEdgeLabel } from '@/components/graph/nodeStyles';
import type { IntentActivityEvent, IntentArtifact, IntentGraphNode } from '@/services/intents';

// The v2 intent analog of the sprint ActivityPanel: same 3-tab shell (Agent /
// Timeline / Discuss) hosted in AppShell's right slot, but fed entirely from
// the shared IntentProvider — no own fetching, no sprint services.
//
// "auto" follows the run: it shows the RUNNING stage's output as stages
// progress; picking a stage pins it until the user returns to Follow run.
const FOLLOW_KEY = 'auto';

export function IntentActivityPanel({ onClose }: { onClose: () => void }) {
  const { detail, stageRows, agentFocus, previewSeq } = useIntent();
  const [activeTab, setActiveTab] = useState('timeline');
  const discussionsCtx = useDiscussions();
  const totalUnread = (discussionsCtx?.discussions ?? []).reduce(
    (sum, d) => sum + (d.unreadCount ?? 0),
    0,
  );

  // Opening a thread (from any entry point) jumps to the Discuss tab, where
  // it swaps in for the list. Other tabs stay reachable while it's open.
  const discussionOpen = !!discussionsCtx?.isOpen;
  const activeDiscussionId = discussionsCtx?.activeDiscussion?.id ?? null;
  useEffect(() => {
    if (discussionOpen) setActiveTab('discussions');
  }, [discussionOpen, activeDiscussionId]);

  // "View output" on a stage focuses the Agent tab on that stage's buffer.
  const [selectedKey, setSelectedKey] = useState<string>(FOLLOW_KEY);
  useEffect(() => {
    if (!agentFocus) return;
    setActiveTab('agent');
    setSelectedKey(agentFocus.key);
  }, [agentFocus]);

  useEffect(() => {
    if (previewSeq > 0) setActiveTab('preview');
  }, [previewSeq]);

  // Reset pinned selection when the intent changes.
  const intentKey = detail?.intent.id ?? null;
  useEffect(() => {
    setSelectedKey(FOLLOW_KEY);
  }, [intentKey]);

  const running = stageRows.some((s) => s.state === 'RUNNING');
  const events = detail?.events ?? [];

  return (
    <div className="flex h-full w-full flex-col bg-sidebar border-l border-border">
      {/* Header */}
      <div className="flex h-10 items-center gap-1 px-3 border-b border-border bg-background/60 shrink-0">
        <div className="min-w-0 flex-1 overflow-x-auto [scrollbar-width:none] [-webkit-overflow-scrolling:touch] [&::-webkit-scrollbar]:hidden">
          <Tabs value={activeTab} onValueChange={setActiveTab}>
            <TabsList className="h-7 p-0.5 flex-nowrap">
              <TabsTrigger value="agent" className="h-6 px-2 text-xs gap-1">
                <Bot className="h-3 w-3 shrink-0" />
                Agent
                {running && (
                  <span className="relative flex h-1.5 w-1.5 ml-0.5">
                    <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-agent-running opacity-75" />
                    <span className="relative inline-flex rounded-full h-1.5 w-1.5 bg-agent-running" />
                  </span>
                )}
              </TabsTrigger>
              <TabsTrigger value="timeline" className="h-6 px-2 text-xs gap-1">
                <Clock className="h-3 w-3 shrink-0" />
                Timeline
                {events.length > 0 && (
                  <Badge variant="secondary" className="h-4 px-1 text-[9px] ml-0.5">
                    {events.length}
                  </Badge>
                )}
              </TabsTrigger>
              <TabsTrigger value="discussions" className="h-6 px-2 text-xs gap-1">
                <MessageSquare className="h-3 w-3 shrink-0" />
                Discuss
                {totalUnread > 0 && (
                  <Badge className="h-4 px-1 text-[9px] ml-0.5">
                    {totalUnread > 99 ? '99+' : totalUnread}
                  </Badge>
                )}
              </TabsTrigger>
              <TabsTrigger value="preview" className="h-6 px-2 text-xs gap-1">
                <Eye className="h-3 w-3 shrink-0" />
                Preview
              </TabsTrigger>
            </TabsList>
          </Tabs>
        </div>
        <Button
          variant="ghost"
          size="icon"
          className="h-6 w-6 shrink-0"
          onClick={onClose}
          aria-label="Close activity panel"
        >
          <X className="h-3 w-3" />
        </Button>
      </div>

      {/* Content. The Discuss tab swaps between the thread list and the open
          thread; the Agent tab manages its own scrolling (stick-to-bottom), so
          both render outside the shared ScrollArea. */}
      {activeTab === 'discussions' && discussionsCtx?.isOpen ? (
        <DiscussionPanel key={discussionsCtx?.activeDiscussion?.id} />
      ) : activeTab === 'agent' ? (
        <AgentTab selectedKey={selectedKey} onSelectKey={setSelectedKey} />
      ) : activeTab === 'preview' ? (
        <PreviewTab />
      ) : (
        <ScrollArea className="flex-1">
          {activeTab === 'discussions' ? <DiscussionsTab /> : <TimelineTab events={events} />}
        </ScrollArea>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Agent tab — streamed output per stage instance, following the run by default
// ---------------------------------------------------------------------------

function AgentTab({
  selectedKey,
  onSelectKey,
}: {
  selectedKey: string;
  onSelectKey: (key: string) => void;
}) {
  const {
    outputBuffers,
    outputRows,
    outputVersion,
    stageRows,
    stageNameOf,
    ensureOutputs,
    outputPaneStatus,
    setPaneVisible,
    hasEarlierOutput,
  } = useIntent();
  const [viewMode, setViewMode] = useState<'progress' | 'raw'>('progress');

  // Pane keys ordered like the pipeline: workspace setup first, then every
  // STARTED stage instance in plan order (transcripts load lazily, so a pane
  // is offered for any stage that ran — not just ones with a filled buffer),
  // then any unrecognized buffer keys. Recomputed per render — the panel
  // re-renders on every outputVersion bump anyway, and the maps are tiny.
  const startedKeys = stageRows
    .filter((row) => row.stageInstanceId)
    .map((row) => row.stageInstanceId as string);
  const orderedKeys: string[] = [];
  if (startedKeys.length > 0 || outputBuffers.has(INTENT_OUTPUT_KEY)) {
    orderedKeys.push(INTENT_OUTPUT_KEY);
  }
  orderedKeys.push(...startedKeys);
  for (const k of outputBuffers.keys()) {
    if (!orderedKeys.includes(k) && (outputBuffers.get(k) ?? '').trim().length > 0) {
      orderedKeys.push(k);
    }
  }

  // Follow mode: the RUNNING stage's buffer, else the last started stage (the
  // most recently active). Follow the running stage even before its buffer has
  // content — otherwise, during the gap between a stage going RUNNING and its
  // first streamed token, we'd fall back to the previous stage's output and
  // never advance to the live one. `findLast` picks the most-advanced running
  // row when a prior stage's terminal transition hasn't landed yet (both
  // briefly read RUNNING).
  const runningRow = stageRows.findLast((s) => s.state === 'RUNNING' && s.stageInstanceId);
  const followKey = runningRow?.stageInstanceId ?? orderedKeys[orderedKeys.length - 1] ?? null;

  const displayKey = selectedKey === FOLLOW_KEY ? followKey : selectedKey;
  const content = displayKey ? (outputBuffers.get(displayKey) ?? '') : '';
  const rows = displayKey ? (outputRows.get(displayKey) ?? []) : [];

  // Lazy transcript: seed the displayed pane's durable history on first show
  // (covers manual selection AND follow-mode advancing to a new stage), and
  // keep it declared visible while shown so it keeps catching up.
  useEffect(() => {
    if (!displayKey) return;
    ensureOutputs(displayKey);
    setPaneVisible(displayKey, true);
    return () => setPaneVisible(displayKey, false);
  }, [displayKey, ensureOutputs, setPaneVisible]);
  const paneLoading = displayKey ? outputPaneStatus(displayKey) === 'loading' : false;
  const earlierTrimmed = displayKey ? hasEarlierOutput(displayKey) : false;

  // Stick-to-bottom auto-scroll: follow appends unless the user scrolled up.
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);
  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
  }, []);
  useEffect(() => {
    const el = scrollRef.current;
    if (el && stickRef.current) el.scrollTop = el.scrollHeight;
  }, [outputVersion, displayKey]);
  useEffect(() => {
    // A new selection always starts pinned to the bottom.
    stickRef.current = true;
  }, [displayKey]);

  if (orderedKeys.length === 0) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center px-3 py-12 text-center">
        <div className="flex h-10 w-10 items-center justify-center rounded-full bg-muted mb-3">
          <Bot className="h-5 w-5 text-muted-foreground" />
        </div>
        <p className="text-sm text-muted-foreground">No agent output yet</p>
        <p className="text-xs text-muted-foreground/60 mt-1">
          Stage output streams here while the run is active
        </p>
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="shrink-0 border-b px-3 py-2">
        <div className="flex items-center gap-2">
          <Select value={selectedKey} onValueChange={onSelectKey}>
            <SelectTrigger className="h-7 min-w-0 flex-1 text-xs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={FOLLOW_KEY} className="text-xs">
                Follow run{followKey ? ` — ${stageNameOf(followKey)}` : ''}
              </SelectItem>
              {orderedKeys.map((key) => (
                <SelectItem key={key} value={key} className="text-xs">
                  {stageNameOf(key)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <div className="flex h-7 shrink-0 items-center rounded-md border bg-background p-0.5">
            <button
              type="button"
              onClick={() => setViewMode('progress')}
              className={cn(
                'h-6 rounded-sm px-2 text-[11px] font-medium',
                viewMode === 'progress'
                  ? 'bg-primary text-primary-foreground'
                  : 'text-muted-foreground hover:text-foreground',
              )}
            >
              Progress
            </button>
            <button
              type="button"
              onClick={() => setViewMode('raw')}
              className={cn(
                'h-6 rounded-sm px-2 text-[11px] font-medium',
                viewMode === 'raw'
                  ? 'bg-primary text-primary-foreground'
                  : 'text-muted-foreground hover:text-foreground',
              )}
            >
              Raw
            </button>
          </div>
        </div>
      </div>
      <div ref={scrollRef} onScroll={handleScroll} className="min-h-0 flex-1 overflow-auto p-3">
        {earlierTrimmed && (
          <div className="mb-3 rounded-md border bg-muted/40 px-2 py-1.5">
            <p className="text-xs text-muted-foreground">
              Earlier output was trimmed to keep this page fast
            </p>
          </div>
        )}
        {viewMode === 'progress' ? (
          <AgentOutputTranscript
            rows={rows}
            loading={paneLoading}
            hasRaw={content.trim().length > 0}
          />
        ) : content.trim() ? (
          <pre className="whitespace-pre-wrap break-words font-mono text-xs leading-relaxed">
            {content}
          </pre>
        ) : (
          <p className="text-xs text-muted-foreground">
            {paneLoading ? 'Loading output…' : 'Waiting for output…'}
          </p>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Timeline tab — the intent's lifecycle events (init-ws, stage transitions,
// questions, completion/failure), newest first
// ---------------------------------------------------------------------------

function TimelineTab({ events }: { events: IntentActivityEvent[] }) {
  if (events.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center py-12 px-3 text-center">
        <div className="flex h-10 w-10 items-center justify-center rounded-full bg-muted mb-3">
          <Clock className="h-5 w-5 text-muted-foreground" />
        </div>
        <p className="text-sm text-muted-foreground">No events yet</p>
        <p className="text-xs text-muted-foreground/60 mt-1">
          Run activity will appear here as it happens
        </p>
      </div>
    );
  }
  return (
    <div className="px-3 py-2">
      {events.toReversed().map((ev) => (
        <IntentTimelineItem key={ev.eventId} event={ev} />
      ))}
    </div>
  );
}

// The release-semantics event families. Their outcome is
// classified from the SUFFIX rather than enumerated per type, so a later stream
// only has to EMIT `v2.<family>.<outcome>` and the feed colours it correctly
// without a frontend change.
const RELEASE_EVENT_FAMILIES = [
  'v2.summary.',
  'v2.persona.',
  'v2.change.',
  'v2.loopback.',
  'v2.review.',
  'v2.sensor.',
  'v2.gate.',
  'v2.plan.',
  'v2.learning.',
  'v2.units.',
];
const RELEASE_OUTCOME_FAILED = /(failed|blocked|halt|invalid|expired)$/;
const RELEASE_OUTCOME_ATTENTION =
  /(requested|noncompliant|waived|gap|recommended|advisory|withheld|changed|gate|dissent|warnings|override|cross_unit)$/;

// Persona events get a readable role label in addition to their outcome color.
const PERSONA_EVENT_LABELS: Record<string, string> = {
  'v2.persona.contribution': 'Contribution',
  'v2.persona.link_completed': 'Pipeline link',
  'v2.persona.dissent': 'Maintained dissent',
  'v2.persona.gap': 'No evidence recorded',
  'v2.persona.question_withdrawn': 'Question withdrawn',
};

const PERSONA_EXCERPT_LIMIT = 240;

function dissentRoundSuffix(event: IntentActivityEvent): string {
  if (event.type !== 'v2.persona.dissent') return '';
  const round = event.detail?.round;
  if (typeof round !== 'number' || !Number.isFinite(round) || round < 1) return '';
  const max = event.detail?.maxRounds;
  return typeof max === 'number' && Number.isFinite(max) && max >= round
    ? ` (round ${round}/${max})`
    : ` (round ${round})`;
}

// Gate-plane sensor families. `v2.sensor.gate` is the per-gate summary ("Gate
// sensors: X passed, Y flagged") — the ONLY record that the gate plane ran at all
// when every sensor passed, so it gets a headline of its own rather than being
// read as just another flagged verdict.
const SENSOR_EVENT_LABELS: Record<string, string> = {
  'v2.sensor.gate': 'Gate sensors',
  'v2.sensor.flagged': 'Sensor flagged',
  // The advisory reviewer's summary is its whole Markdown report; it reads as a
  // headline plus a bounded, markup-free excerpt instead of a raw dump.
  'v2.review.advisory': 'Advisory review',
  // A lane reviewer's findings for other units or a shared contract: work for
  // the human to route, not counted towards the verdict, so it reads as an
  // attention item. The entry expands to the full report from the sensor run,
  // which the stage details also show in full.
  'v2.review.cross_unit': 'Findings for other units',
};

function sensorEventLabel(event: IntentActivityEvent): string | null {
  return SENSOR_EVENT_LABELS[event.type] ?? null;
}

function personaEventLabel(event: IntentActivityEvent): string | null {
  if (!event.type.startsWith('v2.persona.')) return null;
  const label = `${PERSONA_EVENT_LABELS[event.type] ?? 'Persona session'}${dissentRoundSuffix(event)}`;
  return event.actor && event.actor !== 'agentcore' ? `${label} — ${event.actor}` : label;
}

function personaExcerpt(summary: string | null): string {
  const text = (summary ?? '')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/^\|?[\s:|-]+\|[\s:|-]*$/gm, '')
    .replace(/\n{2,}/g, '\n')
    .trim();
  return text.length > PERSONA_EXCERPT_LIMIT
    ? `${text.slice(0, PERSONA_EXCERPT_LIMIT).trimEnd()}…`
    : text;
}

function releaseEventDotColor(type: string): string | null {
  if (!RELEASE_EVENT_FAMILIES.some((family) => type.startsWith(family))) return null;
  if (RELEASE_OUTCOME_FAILED.test(type)) return 'bg-agent-error';
  if (RELEASE_OUTCOME_ATTENTION.test(type)) return 'bg-agent-waiting';
  return 'bg-agent-success';
}

// A gate pass whose summary reports nothing flagged is a clean pass, not an
// attention item; every other event keeps its type-derived colour.
function timelineDotColor(event: IntentActivityEvent): string {
  if (event.type === 'v2.sensor.gate' && /\b0 flagged\b/.test(event.summary ?? '')) {
    return 'bg-agent-success';
  }
  return eventDotColor(event.type);
}

// v2 event type → dot color (mirrors v1's TimelineEventItem visual, which is
// typed to sprint events and can't be reused directly).
function eventDotColor(type: string): string {
  if (type === 'v2.execution.failed') return 'bg-agent-error';
  if (type === 'v2.execution.succeeded' || type === 'v2.stage.succeeded') {
    return 'bg-agent-success';
  }
  if (type === 'v2.question.answered') return 'bg-agent-success';
  // Artifact create/update notes (broadcast by the MCP layer so artifacts
  // appear in realtime) — green like v1's artifact_created events.
  if (type.startsWith('v2.artifact.')) return 'bg-agent-success';
  if (type === 'v2.question.asked' || type === 'v2.stage.parked') return 'bg-agent-waiting';
  // A non-PASS sensor verdict (advisory or blocking) — flag it like a wait so a
  // gap (e.g. a required artifact "missing") is scannable in the feed.
  if (type === 'v2.sensor.flagged') return 'bg-agent-waiting';
  if (type === 'v2.stage.resumed') return 'bg-agent-running';
  if (type === 'v2.pr.opened' || type === 'v2.pr.recorded') return 'bg-agent-success';
  if (
    type === 'v2.tracker.commented' ||
    type === 'v2.tracker.merged_commented' ||
    type === 'v2.tracker.closed'
  ) {
    return 'bg-agent-success';
  }
  if (type === 'v2.tracker.failed') return 'bg-agent-error';
  if (type === 'v2.tracker.blocked') return 'bg-agent-waiting';
  if (type === 'v2.pr.failed' || type === 'v2.pr.record_failed') return 'bg-agent-error';
  if (type === 'v2.pr.skipped') return 'bg-agent-waiting';
  if (type.startsWith('v2.workspace.')) return 'bg-phase-inception';
  // A gate answer that could not resume its run is a wait the human must clear,
  // not a failure of the work — the answer itself is safely recorded.
  if (type === 'v2.gate.resume_failed') return 'bg-agent-waiting';
  return releaseEventDotColor(type) ?? 'bg-muted-foreground';
}

function parseQuestions(
  raw: string | null | undefined,
): { text?: string; options?: { label?: string }[] }[] {
  try {
    const parsed = JSON.parse(raw ?? '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function answerSummary(
  answer: unknown,
  questions: { text?: string; options?: { label?: string }[] }[],
): string {
  if (answer == null) return '';
  if (typeof answer === 'string') return answer;
  if (typeof answer !== 'object') return String(answer);
  const structured = answer as { answers?: { selectedOptions?: unknown[]; freeText?: string }[] };
  if (Array.isArray(structured.answers)) {
    return structured.answers
      .map((a, idx) => {
        const selected = Array.isArray(a.selectedOptions)
          ? a.selectedOptions
              .map((opt) => {
                const optionIndex = typeof opt === 'number' ? opt : Number(opt);
                return Number.isInteger(optionIndex)
                  ? (questions[idx]?.options?.[optionIndex]?.label ?? String(opt))
                  : String(opt);
              })
              .join(', ')
          : '';
        const free = a.freeText?.trim() ?? '';
        return [selected, free].filter(Boolean).join(' · ') || `Answer ${idx + 1}`;
      })
      .filter(Boolean)
      .join('\n');
  }
  return JSON.stringify(answer);
}

function IntentTimelineItem({ event }: { event: IntentActivityEvent }) {
  const { detail, stageNameOf } = useIntent();
  // The event carries a bounded excerpt; the reviewer's sensor run holds the
  // complete cross-unit report, so the entry can expand to it.
  const fullReport = crossUnitReportForEvent(event, detail?.sensorRuns ?? []);
  const [expanded, setExpanded] = useState(false);
  const isAnswer = event.type === 'v2.question.answered';
  const questions = isAnswer ? parseQuestions(event.questions) : [];
  const questionTexts = questions.map((q) => String(q.text ?? '')).filter(Boolean);
  const answer = isAnswer ? answerSummary(event.answer, questions) : '';
  // A headline label replaces the raw summary; the summary then rides underneath
  // as a bounded excerpt. Sensor-plane events use the same treatment so a gate
  // pass reads as "Gate sensors" with the counts below it.
  const headlineLabel = personaEventLabel(event) ?? sensorEventLabel(event);
  const excerpt = headlineLabel ? personaExcerpt(event.summary) : '';
  return (
    <div className="flex gap-3 py-2">
      <div className="flex flex-col items-center">
        <div className={cn('h-2 w-2 rounded-full mt-1.5 shrink-0', timelineDotColor(event))} />
        <div className="w-px flex-1 bg-border mt-1" />
      </div>
      <div className="flex-1 min-w-0 pb-2">
        <p className="text-xs font-medium leading-tight">
          {headlineLabel ?? (event.summary || event.type)}
        </p>
        {headlineLabel && excerpt && !(fullReport && expanded) && (
          <p className="mt-1 line-clamp-3 whitespace-pre-wrap break-words text-[11px] text-muted-foreground">
            {excerpt}
          </p>
        )}
        {fullReport && expanded && (
          <div
            className="prose prose-sm mt-1 max-w-none text-xs dark:prose-invert"
            data-testid={`timeline-full-report-${event.eventId}`}
          >
            <ReactMarkdown remarkPlugins={[remarkGfm]}>{fullReport}</ReactMarkdown>
          </div>
        )}
        {fullReport && (
          <button
            type="button"
            aria-expanded={expanded}
            className="mt-1 text-[11px] font-medium text-muted-foreground hover:text-foreground hover:underline"
            onClick={() => setExpanded((open) => !open)}
          >
            {expanded ? 'Show less' : 'Show full report'}
          </button>
        )}
        {isAnswer && (
          <div className="mt-1 space-y-1 rounded border bg-muted/20 px-2 py-1.5 text-[11px]">
            {questionTexts.length > 0 && (
              <p className="line-clamp-3 whitespace-pre-wrap text-muted-foreground">
                {questionTexts.join('\n')}
              </p>
            )}
            {answer && <p className="whitespace-pre-wrap font-medium">{answer}</p>}
            {event.artifacts && event.artifacts.length > 0 && (
              <div className="flex flex-wrap gap-1 pt-0.5">
                {event.artifacts.map((artifact) => (
                  <button
                    key={artifactReference(artifact)}
                    type="button"
                    className="rounded border px-1.5 py-0.5 text-[10px] text-muted-foreground hover:text-foreground"
                    onClick={() =>
                      focusWorkProduct({ kind: 'artifact', id: artifactReference(artifact) })
                    }
                  >
                    {artifact.title || artifact.id}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
        <div className="flex items-center gap-2 mt-0.5">
          {event.stageInstanceId && (
            <span className="text-[10px] text-muted-foreground">
              {stageNameOf(event.stageInstanceId)}
            </span>
          )}
          {event.timestamp && (
            <span className="text-[10px] text-muted-foreground/60">
              {formatTimelineTimestamp(event.timestamp)}
            </span>
          )}
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Preview tab — renders the selected artifact's markdown content
// ---------------------------------------------------------------------------

function PreviewTab() {
  const {
    detail,
    projectId,
    intentId,
    previewArtifactId,
    previewItemId,
    previewSeq,
    previewAnchor,
    clearPreviewAnchor,
    openArtifactPreview,
    openItemPreview,
    reload,
  } = useIntent();
  const retryContent = reload ? () => void reload() : undefined;
  const discussions = useDiscussions();
  const previewRef = useRef<HTMLDivElement>(null);
  const overlayRef = useRef<HTMLDivElement>(null);
  // Shared module-level SWR cache + in-flight dedup → no extra fetch.
  const { derivedItems, getNeighbors } = useIntentGraph(projectId, intentId);
  const artifact = findArtifactByReference(detail?.artifacts ?? [], previewArtifactId);
  const item = previewItemId ? (derivedItems.find((n) => n.id === previewItemId) ?? null) : null;
  const [editingId, setEditingId] = useState<string | null>(null);
  const [overlayOpen, setOverlayOpen] = useState(false);
  const editing = artifact != null && editingId === artifactReference(artifact);
  // A link to an identifier's definition opens its document at that row or
  // heading, in whichever view of the preview is showing. Once per click: the
  // anchor is cleared afterwards, so edits, refreshes and opening the overlay
  // don't pull the reader back to it.
  useEffect(() => {
    if (!previewAnchor) return;
    scrollToReference(
      () => overlayRef.current ?? previewRef.current,
      previewAnchor,
      clearPreviewAnchor,
    );
  }, [previewAnchor, previewSeq, clearPreviewAnchor]);

  if (item) {
    return (
      <ScrollArea className="flex-1">
        <ItemPreviewContent
          item={item}
          neighbors={getNeighbors(item.id)}
          onOpenArtifact={openArtifactPreview}
          onOpenItem={openItemPreview}
          discussions={discussions}
        />
      </ScrollArea>
    );
  }

  if (!artifact) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center px-3 py-12 text-center">
        <div className="flex h-10 w-10 items-center justify-center rounded-full bg-muted mb-3">
          <Eye className="h-5 w-5 text-muted-foreground" />
        </div>
        <p className="text-sm text-muted-foreground">Select a document to preview</p>
      </div>
    );
  }

  return (
    <>
      <ScrollArea className="flex-1">
        <div ref={previewRef}>
          <ArtifactPreviewContent
            key={artifactReference(artifact)}
            artifact={artifact}
            artifacts={detail?.artifacts ?? []}
            derivedItems={derivedItems}
            onOpenArtifact={openArtifactPreview}
            onOpenItem={openItemPreview}
            editing={editing}
            onDoneEditing={() => setEditingId(null)}
            onStartEdit={() => setEditingId(artifactReference(artifact))}
            onOpenOverlay={() => setOverlayOpen(true)}
            onRetryContent={retryContent}
            discussions={discussions}
          />
        </div>
      </ScrollArea>
      <Dialog open={overlayOpen} onOpenChange={setOverlayOpen}>
        <DialogContent className="grid h-[92vh] w-[96vw] max-w-none grid-rows-[auto_minmax(0,1fr)] gap-0 overflow-hidden p-0">
          <DialogHeader className="border-b px-6 py-4 pr-14">
            <DialogTitle className="truncate text-base">
              {artifact.title || artifact.id}
            </DialogTitle>
            <DialogDescription className="sr-only">
              Expanded artifact preview for {artifact.title || artifact.id}
            </DialogDescription>
          </DialogHeader>
          <ScrollArea className="min-h-0">
            <div ref={overlayRef}>
              <ArtifactPreviewContent
                key={artifactReference(artifact)}
                artifact={artifact}
                artifacts={detail?.artifacts ?? []}
                derivedItems={derivedItems}
                onOpenArtifact={openArtifactPreview}
                onOpenItem={openItemPreview}
                editing={editing}
                onDoneEditing={() => setEditingId(null)}
                onStartEdit={() => setEditingId(artifactReference(artifact))}
                onRetryContent={retryContent}
                discussions={discussions}
                className="px-6 py-5"
                contentClassName="prose-base"
              />
            </div>
          </ScrollArea>
        </DialogContent>
      </Dialog>
    </>
  );
}

function ArtifactPreviewContent({
  artifact,
  artifacts,
  derivedItems,
  onOpenArtifact,
  onOpenItem,
  editing,
  onDoneEditing,
  onStartEdit,
  discussions,
  onOpenOverlay,
  onRetryContent,
  className,
  contentClassName,
}: {
  artifact: IntentArtifact;
  artifacts: IntentArtifact[];
  derivedItems: ReturnType<typeof useIntentGraph>['derivedItems'];
  onOpenArtifact: OpenArtifact;
  onOpenItem: (itemId: string) => void;
  editing: boolean;
  onDoneEditing: () => void;
  onStartEdit: () => void;
  discussions: ReturnType<typeof useDiscussions>;
  onOpenOverlay?: () => void;
  onRetryContent?: () => void;
  className?: string;
  contentClassName?: string;
}) {
  const accent = artifactAccent(artifact.artifactType);
  const title = artifact.title || artifact.id;

  return (
    <div className={cn('px-4 py-3', className)}>
      <div className="flex items-center gap-2 mb-2">
        <span className={cn('h-2 w-2 rounded-full shrink-0', accent.dot)} />
        {artifact.artifactType && (
          <span className="text-[10px] font-bold uppercase tracking-wider text-muted-foreground/60">
            {artifact.artifactType}
          </span>
        )}
        <ArtifactStaleBadge artifact={artifact} />
      </div>
      <div className="flex items-center gap-2 mb-3">
        <h3 className="text-sm font-semibold min-w-0 flex-1">{title}</h3>
        {onOpenOverlay && (
          <Button
            variant="ghost"
            size="icon"
            className="h-7 w-7 shrink-0"
            onClick={onOpenOverlay}
            title="Open preview overlay"
          >
            <Maximize2 className="h-3 w-3" />
            <span className="sr-only">Open preview overlay</span>
          </Button>
        )}
        {!editing && <ArtifactEditControls artifact={artifact} onStartEdit={onStartEdit} />}
        <ArtifactHistoryDrawer artifact={artifact} />
        {discussions && (
          <Button
            variant="ghost"
            className="h-7 px-2 gap-1.5 shrink-0 text-xs"
            onClick={() =>
              discussions.openDiscussion({
                entityType: 'artifact',
                entityId: artifact.id,
                entityTitle: title,
              })
            }
          >
            <MessageSquare className="h-3 w-3" />
            Discuss
          </Button>
        )}
      </div>
      {editing ? (
        <ArtifactContentEditor artifact={artifact} onDone={onDoneEditing} />
      ) : artifact.content ? (
        <div className={cn('prose prose-sm dark:prose-invert max-w-none', contentClassName)}>
          <ArtifactContent
            artifactType={artifact.artifactType}
            content={artifact.content}
            artifactId={artifactReference(artifact)}
            title={title}
            artifacts={artifacts}
            derivedItems={derivedItems}
            onOpenArtifact={onOpenArtifact}
            onOpenItem={onOpenItem}
          />
        </div>
      ) : (
        <ArtifactBodyStatus artifact={artifact} onRetry={onRetryContent} />
      )}
    </div>
  );
}

// snake_case field name → Title Case label (acceptance_criteria → "Acceptance Criteria").
function humanizeFieldName(name: string): string {
  return name
    .split('_')
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

// Derived-item types that have a previewable node (units are excluded from
// useIntentGraph.derivedItems, so opening a unit preview would find nothing).
// Mirrors IntentGraphPopover's navigable split.
const PREVIEWABLE_ITEM_TYPES = new Set([
  'Story',
  'Persona',
  'Requirement',
  'Component',
  'Decision',
  'StoryMapEntry',
  'Contract',
]);

// Type-agnostic preview for a derived typed item. Renders whatever descriptive
// fields the item carries (from the schema-driven itemFields projection) plus
// its relationships (from graph edges, clickable). No per-type layout.
function ItemPreviewContent({
  item,
  neighbors,
  onOpenArtifact,
  onOpenItem,
  discussions,
}: {
  item: IntentGraphNode;
  neighbors: GraphNeighbor[];
  onOpenArtifact: (artifactId: string) => void;
  onOpenItem: (itemId: string) => void;
  discussions: ReturnType<typeof useDiscussions>;
}) {
  const fields = item.itemFields ?? [];

  // Group relationships by direction + edge label, mirroring the popover. The
  // incoming HAS_ITEM edge (source artifact → item) is skipped: it's the parent
  // doc, already surfaced by the dedicated "Open source artifact" button below.
  const grouped = new Map<string, GraphNeighbor[]>();
  for (const n of neighbors) {
    if (n.edgeLabel === 'HAS_ITEM') continue;
    const key = `${n.direction}:${n.edgeLabel}`;
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key)!.push(n);
  }

  const openNeighbor = (n: GraphNeighbor) => {
    if (n.type === 'Artifact') {
      onOpenArtifact(n.id);
    } else if (PREVIEWABLE_ITEM_TYPES.has(n.type)) {
      onOpenItem(n.id);
    }
  };
  const isClickable = (n: GraphNeighbor): boolean =>
    n.type === 'Artifact' || PREVIEWABLE_ITEM_TYPES.has(n.type);

  return (
    <div className="px-4 py-3">
      <div className="flex items-center gap-2 mb-2">
        <Badge
          variant="outline"
          className={cn(
            'h-5 px-1.5 text-[10px] uppercase tracking-wider',
            nodeTypeBadge(item.type),
          )}
        >
          {shortNodeType(item.type)}
        </Badge>
      </div>
      <div className="flex items-start gap-2 mb-3">
        <h3 className="text-base font-semibold min-w-0 flex-1">{item.label}</h3>
        {discussions && (
          <Button
            variant="ghost"
            className="h-7 px-2 gap-1.5 shrink-0 text-xs"
            onClick={() =>
              discussions.openDiscussion({
                entityType: 'item',
                entityId: item.id,
                entityTitle: item.label,
              })
            }
          >
            <MessageSquare className="h-3 w-3" />
            Discuss
          </Button>
        )}
      </div>

      {(item.priority || item.status) && (
        <div className="flex flex-wrap items-center gap-1.5 mb-4">
          {item.priority && (
            <Badge variant="secondary" className="h-5 px-1.5 text-xs">
              {item.priority}
            </Badge>
          )}
          {item.status && (
            <Badge variant="secondary" className="h-5 px-1.5 text-xs">
              {item.status}
            </Badge>
          )}
        </div>
      )}

      {fields.length > 0 && (
        <div className="space-y-4 mb-5">
          {fields.map((field) => (
            <div key={field.name}>
              <div className="text-[11px] uppercase font-semibold tracking-wider text-muted-foreground mb-1">
                {humanizeFieldName(field.name)}
              </div>
              {field.kind === 'list' && Array.isArray(field.value) ? (
                <ul className="list-disc pl-5 space-y-1">
                  {field.value.map((entry, i) => (
                    <li key={`${field.name}-${i}`} className="text-sm text-foreground">
                      {entry}
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-sm text-foreground whitespace-pre-wrap">{String(field.value)}</p>
              )}
            </div>
          ))}
        </div>
      )}

      {grouped.size > 0 && (
        <div className="space-y-3 mb-5">
          <div className="text-[11px] uppercase font-semibold tracking-wider text-muted-foreground">
            Relationships
          </div>
          {Array.from(grouped.entries()).map(([key, items]) => {
            const edgeLabel = key.slice(key.indexOf(':') + 1);
            return (
              <div key={key}>
                <div className="text-[11px] uppercase tracking-wider text-muted-foreground/60 mb-1">
                  {humanEdgeLabel(edgeLabel)}
                </div>
                <div className="space-y-0.5 ml-2">
                  {items.map((neighbor) => {
                    const rowKey = `${neighbor.id}:${neighbor.edgeLabel}:${neighbor.direction}`;
                    const badge = (
                      <Badge
                        variant="outline"
                        className={cn(
                          'h-5 px-1.5 text-[9px] shrink-0',
                          nodeTypeBadge(neighbor.type),
                        )}
                      >
                        {shortNodeType(neighbor.type)}
                      </Badge>
                    );
                    return isClickable(neighbor) ? (
                      <button
                        key={rowKey}
                        type="button"
                        className="flex w-full items-center gap-2 rounded px-1 py-1 text-left hover:bg-muted/60 transition-colors"
                        title={neighbor.label}
                        onClick={() => openNeighbor(neighbor)}
                      >
                        {badge}
                        <span className="text-sm text-foreground truncate">{neighbor.label}</span>
                      </button>
                    ) : (
                      <div
                        key={rowKey}
                        className="flex items-center gap-2 px-1 py-1"
                        title={neighbor.label}
                      >
                        {badge}
                        <span className="text-sm text-muted-foreground truncate">
                          {neighbor.label}
                        </span>
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {item.artifactId && (
        <Button
          variant="outline"
          size="sm"
          className="h-8 px-3 gap-1.5 text-sm"
          onClick={() => onOpenArtifact(item.artifactId as string)}
        >
          <Eye className="h-3.5 w-3.5" />
          Open source artifact
        </Button>
      )}
    </div>
  );
}
