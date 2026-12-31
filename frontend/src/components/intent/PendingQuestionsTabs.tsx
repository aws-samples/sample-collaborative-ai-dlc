import { uiI18n } from '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { useEffect, useId, useRef } from 'react';
import { FileCheck, FileQuestion, MoreHorizontal } from 'lucide-react';
import type { IntentGate } from '@/services/intents';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';

const MAX_VISIBLE_TABS = 5;

/** Structured sub-questions in a gate; approval/review/validation gates count as one. */
export function gateQuestionCount(gate: IntentGate): number {
  if (gate.kind !== 'question' || !gate.questions) return 1;
  try {
    const parsed: unknown = JSON.parse(gate.questions);
    return Array.isArray(parsed) && parsed.length > 0 ? parsed.length : 1;
  } catch {
    return 1;
  }
}

function QuestionsHeading({
  id,
  gate,
  questionCount,
}: {
  id?: string;
  gate: IntentGate;
  questionCount: number;
}) {
  const { t } = useTranslation();
  const review = gate.kind === 'validation';
  const Icon = review ? FileCheck : FileQuestion;
  return (
    <h2
      id={id}
      aria-description={
        !review && questionCount
          ? uiI18n.t('quantities.question', { count: questionCount })
          : undefined
      }
      className="flex items-center gap-2 text-sm font-semibold text-foreground"
    >
      <Icon aria-hidden="true" className="size-4 text-agent-waiting-fg" />
      {review ? t('toolsRegistry.reviewRequired') : t('pendingQuestionsTabs.questionsForYou')}
      {!review && questionCount > 0 && (
        <Badge aria-hidden="true" variant="secondary" className="h-4 shrink-0 px-1 text-[9px]">
          {questionCount}
        </Badge>
      )}
    </h2>
  );
}

export function gateTabLabel(gate: IntentGate): string {
  if (gate.prompt) return gate.prompt;
  if (gate.kind === 'question' && gate.questions) {
    try {
      const parsed: { text?: string }[] = JSON.parse(gate.questions);
      if (Array.isArray(parsed) && parsed.length > 0 && parsed[0].text) {
        return parsed[0].text;
      }
    } catch (parseError) {
      void parseError;
    }
  }
  if (gate.kind === 'validation') return uiI18n.t('toolsRegistry.reviewRequired');
  return uiI18n.t('gate.approvalRequired');
}

interface PendingQuestionsTabsProps {
  gates: IntentGate[];
  /**
   * The selected question, owned by the page (it defaults to the run's
   * pending question). An id that is not pending (or null) shows the first
   * question.
   */
  activeGateId: string | null;
  onSelectGate: (humanTaskId: string) => void;
  renderGateCard: (gate: IntentGate) => React.ReactNode;
  /** Stage shown on hover, also used as the label for gates outside unit lanes. */
  gateStageName?: (gate: IntentGate) => string | null;
  /**
   * Bump to bring a validation gate into view: keeps the selected tab when it
   * already is a validation gate, otherwise selects the first one. 0 = never asked.
   */
  revealValidationSignal?: number;
}

/** DOM id of the pending-gates region, so the intent header can scroll to it. */
export const PENDING_GATES_ANCHOR_ID = 'pending-gates';

const OVERFLOW_TRIGGER_ID = 'gate-tabs-overflow-trigger';

/** DOM id of the selected gate's card. */
const gateCardId = (humanTaskId: string) => `gate-card-${humanTaskId}`;

export function PendingQuestionsTabs({
  gates,
  activeGateId,
  onSelectGate: setSelectedId,
  renderGateCard,
  gateStageName,
  revealValidationSignal = 0,
}: PendingQuestionsTabsProps) {
  const { t } = useTranslation();
  const headingId = useId();
  const selectedGate = gates.find((g) => g.humanTaskId === activeGateId) ?? gates[0] ?? null;
  const revealTarget = useRef({ gates, selectedGate, setSelectedId });
  revealTarget.current = { gates, selectedGate, setSelectedId };
  useEffect(() => {
    if (!revealValidationSignal) return;
    const current = revealTarget.current;
    if (current.selectedGate?.kind === 'validation') return;
    const validation = current.gates.find((gate) => gate.kind === 'validation');
    if (validation) current.setSelectedId(validation.humanTaskId);
  }, [revealValidationSignal]);

  if (!selectedGate) return null;
  const selectedId = selectedGate.humanTaskId;

  const totalQuestions = gates.reduce(
    (count, gate) => count + (gate.kind === 'question' ? gateQuestionCount(gate) : 0),
    0,
  );
  const heading = (
    <QuestionsHeading id={headingId} gate={selectedGate} questionCount={totalQuestions} />
  );
  const regionProps = {
    id: PENDING_GATES_ANCHOR_ID,
    role: 'region' as const,
    'aria-label': t('pendingQuestionsTabs.pendingQuestions'),
  };

  if (gates.length === 1) {
    return (
      <div {...regionProps} className="space-y-2">
        {heading}
        <div id={gateCardId(selectedGate.humanTaskId)} className="scroll-mt-4">
          {renderGateCard(selectedGate)}
        </div>
      </div>
    );
  }

  const needsOverflow = gates.length > MAX_VISIBLE_TABS;
  const visibleGates = needsOverflow ? computeVisibleTabs(gates, selectedId) : gates;
  const overflowGates = needsOverflow ? gates.filter((g) => !visibleGates.includes(g)) : [];

  return (
    <Tabs
      {...regionProps}
      value={selectedId}
      onValueChange={setSelectedId}
      activationMode="manual"
      className="space-y-2"
    >
      {heading}

      <TabsList
        aria-label={t('pendingQuestionsTabs.pendingQuestions')}
        className="h-10 max-w-full justify-start gap-1 overflow-x-auto bg-muted/60 p-1"
      >
        {visibleGates.map((gate) => {
          const stageName = gateStageName?.(gate) ?? null;
          return (
            <TabsTrigger
              key={gate.humanTaskId}
              value={gate.humanTaskId}
              id={`gate-tab-${gate.humanTaskId}`}
              aria-controls={`gate-tabpanel-${gate.humanTaskId}`}
              tabIndex={gate.humanTaskId === selectedId ? 0 : -1}
              className="max-w-[220px] shrink-0 gap-1.5 px-3.5"
              title={stageName ?? undefined}
              onKeyDown={(e) =>
                handleTabKeyboard(e, visibleGates, selectedId, setSelectedId, needsOverflow)
              }
            >
              <span className="truncate">{gate.unitSlug || stageName || gateTabLabel(gate)}</span>
            </TabsTrigger>
          );
        })}

        {overflowGates.length > 0 && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="sm"
                id={OVERFLOW_TRIGGER_ID}
                className="h-8 shrink-0 gap-1 px-2 text-muted-foreground"
                aria-label={uiI18n.t('pendingQuestionsTabs.lengthMoreQuestions', {
                  length: overflowGates.length,
                })}
                onKeyDown={(e) => {
                  if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
                    e.preventDefault();
                    const last = visibleGates[visibleGates.length - 1];
                    if (last) document.getElementById(`gate-tab-${last.humanTaskId}`)?.focus();
                  }
                }}
              >
                <MoreHorizontal className="h-3.5 w-3.5" />+{overflowGates.length}
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="max-h-60 overflow-y-auto">
              {overflowGates.map((gate) => {
                const stageName = gateStageName?.(gate) ?? null;
                return (
                  <DropdownMenuItem
                    key={gate.humanTaskId}
                    onClick={() => setSelectedId(gate.humanTaskId)}
                    className="max-w-[280px]"
                    title={stageName ?? undefined}
                  >
                    <span className="truncate">
                      {gate.unitSlug || stageName || gateTabLabel(gate)}
                    </span>
                  </DropdownMenuItem>
                );
              })}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </TabsList>

      <TabsContent
        value={selectedId}
        id={`gate-tabpanel-${selectedId}`}
        aria-labelledby={`gate-tab-${selectedId}`}
        data-testid={`gate-panel-${selectedId}`}
      >
        <div id={gateCardId(selectedGate.humanTaskId)} className="scroll-mt-4">
          {renderGateCard(selectedGate)}
        </div>
      </TabsContent>
    </Tabs>
  );
}

function computeVisibleTabs(gates: IntentGate[], selectedId: string): IntentGate[] {
  const selectedIdx = gates.findIndex((g) => g.humanTaskId === selectedId);
  if (selectedIdx < 0 || selectedIdx < MAX_VISIBLE_TABS) {
    return gates.slice(0, MAX_VISIBLE_TABS);
  }
  const visible = gates.slice(0, MAX_VISIBLE_TABS - 1);
  visible.push(gates[selectedIdx]);
  return visible;
}

function handleTabKeyboard(
  e: React.KeyboardEvent,
  visibleGates: IntentGate[],
  selectedId: string,
  setSelectedId: (id: string) => void,
  hasOverflow: boolean,
) {
  const currentIdx = visibleGates.findIndex((g) => g.humanTaskId === selectedId);
  if (currentIdx < 0) return;
  let nextIdx: number | null = null;

  if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
    // Past the last tab, hand focus to the overflow trigger (WCAG 2.1.1 —
    // overflow questions must be keyboard-reachable from the strip).
    if (hasOverflow && currentIdx === visibleGates.length - 1) {
      e.preventDefault();
      document.getElementById(OVERFLOW_TRIGGER_ID)?.focus();
      return;
    }
    nextIdx = (currentIdx + 1) % visibleGates.length;
  } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
    nextIdx = (currentIdx - 1 + visibleGates.length) % visibleGates.length;
  } else if (e.key === 'Home') {
    nextIdx = 0;
  } else if (e.key === 'End') {
    nextIdx = visibleGates.length - 1;
  }

  if (nextIdx !== null) {
    e.preventDefault();
    setSelectedId(visibleGates[nextIdx].humanTaskId);
    const tabEl = document.getElementById(`gate-tab-${visibleGates[nextIdx].humanTaskId}`);
    tabEl?.focus();
  }
}
