import { useTranslation } from 'react-i18next';
import { uiI18n } from '@/lib/i18n';
import { useState, type ReactNode, type RefObject } from 'react';
import { type GraphNode, type GraphEdge } from '@/services/sprintGraph';
import { cn } from '@/lib/utils';
import { humanizeSlug } from '@/lib/displayNames';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Disclosure } from '@/components/ui/disclosure';
import { KeyValueList, type KeyValueItem } from '@/components/ui/key-value-list';
import { ScrollArea } from '@/components/ui/scroll-area';
import { TechnicalDetails, type TechnicalDetailItem } from '@/components/ui/technical-details';
import { SHARED_KNOWLEDGE_TYPES } from './graphTypes';
import { ArtifactMarkdown } from '@/components/intent/ArtifactMarkdown';
import { X, ArrowRight, ArrowLeft, ChevronRight } from 'lucide-react';
import { type LayoutNode, getNodeCfg, EDGE_LABELS } from './graphTypes';

export interface GraphNodePanelProps {
  selectedNodeData: LayoutNode;
  edges: GraphEdge[];
  nodeMap: Map<string, LayoutNode>;
  selectedNode: string;
  onSelectNode: (id: string | null) => void;
  headingRef: RefObject<HTMLHeadingElement | null>;
}

export function GraphNodePanel({
  selectedNodeData,
  edges,
  nodeMap,
  selectedNode,
  onSelectNode,
  headingRef,
}: GraphNodePanelProps) {
  const { t } = useTranslation();
  const cfg = getNodeCfg(selectedNodeData.type);
  const Icon = cfg.icon;
  const nodeEdges = edges.filter((e) => e.source === selectedNode || e.target === selectedNode);

  return (
    <section
      aria-label={t('graphNodePanel.typeDetails', { type: cfg.label })}
      // A sheet from the bottom on a phone. From `md` a card on the canvas: it
      // keeps the 24 px gutter of the app shell free, where the grip of the
      // activity panel stands.
      className="absolute inset-x-0 bottom-0 top-auto z-20 flex max-h-[72%] flex-col overflow-hidden border-t bg-background/95 shadow-2xl backdrop-blur-sm md:inset-y-3 md:left-auto md:right-6 md:w-80 md:max-h-none md:rounded-xl md:border md:shadow-xl"
    >
      <div className="shrink-0 px-4 pt-3 pb-3" style={{ borderBottom: `2px solid ${cfg.color}` }}>
        <div className="flex items-start justify-between gap-2">
          <div className="flex min-w-0 flex-1 items-center gap-1.5 text-2xs font-medium text-muted-foreground">
            <span aria-hidden="true" className="flex" style={{ color: cfg.color }}>
              <Icon className="h-3.5 w-3.5" />
            </span>
            <span>{cfg.label}</span>
          </div>
          <Button
            variant="ghost"
            size="icon"
            className="-mr-2 -mt-1 h-7 w-7 shrink-0"
            onClick={() => onSelectNode(null)}
            aria-label={t('graphNodePanel.closeNodeDetails')}
          >
            <X className="h-3.5 w-3.5" />
          </Button>
        </div>
        <h2
          ref={headingRef}
          tabIndex={-1}
          data-graph-node-panel-heading
          className="mt-1 text-sm font-semibold leading-snug focus:outline-none"
        >
          {selectedNodeData.label}
        </h2>
      </div>

      <ScrollArea className="min-h-0 flex-1">
        <div className="space-y-5 p-4">
          {SHARED_KNOWLEDGE_TYPES.has(selectedNodeData.type) && (
            <p className="rounded-md border border-dashed bg-muted/30 px-3 py-2 text-xs leading-relaxed text-muted-foreground">
              {uiI18n.t('graphNodePanel.sharedTeamKnowledgeNote')}
            </p>
          )}

          <NodeDetailContent node={selectedNodeData} />

          <RelatedRecords
            key={selectedNode}
            selectedId={selectedNode}
            edges={nodeEdges}
            nodeMap={nodeMap}
            onSelect={onSelectNode}
          />

          <TechnicalDetails items={technicalItems(selectedNodeData)} />
        </div>
      </ScrollArea>
    </section>
  );
}

const RELATIONSHIP_PAGE_SIZE = 5;

function RelatedRecords({
  selectedId,
  edges,
  nodeMap,
  onSelect,
}: {
  selectedId: string;
  edges: GraphEdge[];
  nodeMap: Map<string, LayoutNode>;
  onSelect: (id: string) => void;
}) {
  const [limit, setLimit] = useState(RELATIONSHIP_PAGE_SIZE);
  if (!edges.length) {
    return (
      <div>
        <h3 className="text-xs font-semibold text-muted-foreground">
          {uiI18n.t('graphNodePanel.relations')}
        </h3>
        <p className="mt-1 text-xs text-muted-foreground">
          {uiI18n.t('graphNodePanel.noRelationsInThisView')}
        </p>
      </div>
    );
  }
  const remaining = edges.length - limit;
  return (
    <div>
      <h3 className="text-xs font-semibold text-muted-foreground">
        {uiI18n.t('graphNodePanel.relations')}
      </h3>
      <div className="mt-2 space-y-0.5">
        {edges.slice(0, limit).map((edge, index) => {
          const outgoing = edge.source === selectedId;
          const other = nodeMap.get(outgoing ? edge.target : edge.source);
          if (!other) return null;
          const config = getNodeCfg(other.type);
          const relation = EDGE_LABELS[edge.label] || edge.label;
          const Arrow = outgoing ? ArrowRight : ArrowLeft;
          return (
            <button
              key={index}
              className="group flex w-full items-center gap-2 rounded-lg px-2 py-2 text-left hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => onSelect(other.id)}
              aria-label={uiI18n.t(
                outgoing ? 'graphNodePanel.leadsToRelation' : 'graphNodePanel.comesFromRelation',
                { relation, label: other.label, type: config.label },
              )}
            >
              <span
                className="h-2.5 w-2.5 shrink-0 rounded"
                style={{ backgroundColor: config.color }}
              />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-xs font-medium">{other.label}</span>
                <span className="text-2xs text-muted-foreground">
                  <Arrow aria-hidden="true" className="mr-1 inline h-3 w-3" />
                  {relation} · {config.label}
                </span>
              </span>
              <ChevronRight
                aria-hidden="true"
                className="h-4 w-4 shrink-0 text-muted-foreground/60 opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100"
              />
            </button>
          );
        })}
      </div>
      {remaining > 0 && (
        <Button
          variant="link"
          size="sm"
          className="px-2"
          onClick={() => setLimit((value) => value + 10)}
        >
          {uiI18n.t('graphNodePanel.showMoreRelations', { count: remaining })}
        </Button>
      )}
      {limit > RELATIONSHIP_PAGE_SIZE && (
        <Button
          variant="link"
          size="sm"
          className="px-2"
          onClick={() => setLimit(RELATIONSHIP_PAGE_SIZE)}
        >
          {uiI18n.t('graphNodePanel.showFewer')}
        </Button>
      )}
    </div>
  );
}

function str(node: GraphNode, key: string): string {
  const v = node[key];
  if (v == null || v === '') return '';
  return String(v);
}

function tryParseJson(raw: string): unknown | null {
  if (!raw || typeof raw !== 'string') return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

const HIDDEN_TECHNICAL_KEYS = new Set([
  'x',
  'y',
  'vx',
  'vy',
  'pinned',
  'label',
  'content',
  'contentPreview',
  'itemFields',
]);
const COPYABLE_KEY = /(^id$|Id$|_id$|slug|sha|ref$)/i;
const TECHNICAL_LABELS: Record<string, string> = {
  get id() {
    return 'ID';
  },
  get type() {
    return uiI18n.t('graphNodePanel.type');
  },
  get artifactType() {
    return uiI18n.t('graphNodePanel.kind');
  },
  get artifactId() {
    return uiI18n.t('graphNodePanel.documentId');
  },
  get graphLayer() {
    return uiI18n.t('graphNodePanel.layer');
  },
  get createdByStageInstanceId() {
    return uiI18n.t('graphNodePanel.stageInstance');
  },
  get stage_instance_id() {
    return uiI18n.t('graphNodePanel.stageInstance');
  },
  get createdByIntentId() {
    return uiI18n.t('graphNodePanel.sourceIntent');
  },
  get intent_id() {
    return uiI18n.t('graphNodePanel.intentId');
  },
  get createdAt() {
    return uiI18n.t('graphNodePanel.created');
  },
  get updatedAt() {
    return uiI18n.t('graphNodePanel.updated');
  },
  get answeredAt() {
    return uiI18n.t('graphNodePanel.answered');
  },
  get answeredBy() {
    return uiI18n.t('graphNodePanel.answeredBy');
  },
  get answeredByName() {
    return uiI18n.t('graphNodePanel.answeredBy');
  },
  get contentLength() {
    return uiI18n.t('graphNodePanel.length');
  },
  get agentRef() {
    return uiI18n.t('graphNodePanel.agentLabel');
  },
  get entityType() {
    return uiI18n.t('graphNodePanel.entity');
  },
  get targetGateId() {
    return uiI18n.t('graphNodePanel.gate');
  },
  get targetStageId() {
    return uiI18n.t('graphNodePanel.stage');
  },
  get createdBy() {
    return uiI18n.t('graphNodePanel.author');
  },
  get createdByName() {
    return uiI18n.t('graphNodePanel.author');
  },
  get file_path() {
    return uiI18n.t('graphNodePanel.path');
  },
  get commit_ref() {
    return uiI18n.t('graphNodePanel.commit');
  },
  get head_sha() {
    return uiI18n.t('graphNodePanel.headSha');
  },
  pr_url: 'URL',
  get pr_number() {
    return uiI18n.t('graphNodePanel.prNumber');
  },
  get unit_slug() {
    return uiI18n.t('graphNodePanel.unit');
  },
  get section_index() {
    return uiI18n.t('graphNodePanel.section');
  },
  get source_branch() {
    return uiI18n.t('graphNodePanel.sourceBranch');
  },
  get target_branch() {
    return uiI18n.t('graphNodePanel.targetBranch');
  },
  get base_branch() {
    return uiI18n.t('graphNodePanel.baseBranch');
  },
  get file_kind() {
    return uiI18n.t('graphNodePanel.kind');
  },
  get traceability_source() {
    return uiI18n.t('graphNodePanel.tracedFrom');
  },
};

function technicalItems(node: GraphNode): TechnicalDetailItem[] {
  return Object.entries(node)
    .filter(([key, value]) => !HIDDEN_TECHNICAL_KEYS.has(key) && value != null && value !== '')
    .map(([key, value]) => ({
      label: TECHNICAL_LABELS[key] ?? humanizeSlug(key),
      value: typeof value === 'object' ? JSON.stringify(value, null, 2) : String(value),
      copy: COPYABLE_KEY.test(key),
    }));
}

function StatusBadge({ status }: { status: string }) {
  return (
    <Badge variant="outline" size="sm">
      {humanizeSlug(status.toLowerCase())}
    </Badge>
  );
}

function Facts({ items }: { items: KeyValueItem[] }) {
  const present = items.filter((item) => item.value !== '' && item.value != null);
  if (present.length === 0) return null;
  return <KeyValueList items={present} className="gap-y-2 [&_dd]:text-xs" />;
}

const PREVIEW_LIMIT = 320;

function LongText({ value }: { value: string }) {
  if (!value) return null;
  if (value.length <= PREVIEW_LIMIT) {
    return <p className="whitespace-pre-wrap text-xs leading-relaxed text-foreground">{value}</p>;
  }
  return (
    <div>
      <p className="whitespace-pre-wrap text-xs leading-relaxed text-foreground">
        {value.slice(0, PREVIEW_LIMIT).trimEnd()}…
      </p>
      <Disclosure variant="inline" title={uiI18n.t('graphNodePanel.showFullText')} className="mt-1">
        <p className="whitespace-pre-wrap text-xs leading-relaxed text-foreground">{value}</p>
      </Disclosure>
    </div>
  );
}

function stripLeadingTitle(markdown: string): string {
  return markdown.replace(/^\s*#\s[^\n]*\n+/, '');
}

const WIKI_LINK = /\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g;
// A preview cut mid-link by the server ("…stories, and [[team…") leaves an
// unterminated `[[` that the full pattern cannot match.
const DANGLING_WIKI_LINK = /\[\[([^\]|\n]*)(?:\|([^\]\n]*))?(…?)$/;

function wikiLinkText(target: string, alias?: string): string {
  const text = (alias ?? target.split('/').at(-1) ?? target).trim();
  return text.replace(/\.md$/i, '');
}

/** `[[path/to/target|alias]]` → "alias" (or the target's last path segment). */
export function renderWikiLinks(markdown: string): string {
  return markdown
    .replace(WIKI_LINK, (_match, target: string, alias?: string) => wikiLinkText(target, alias))
    .replace(
      DANGLING_WIKI_LINK,
      (_match, target: string, alias: string | undefined, ellipsis: string) =>
        `${wikiLinkText(target, alias)}${ellipsis}`,
    );
}

function Excerpt({ node }: { node: GraphNode }) {
  const full = str(node, 'content');
  const preview = full || str(node, 'contentPreview');
  if (!preview) return null;
  const excerpt = renderWikiLinks(stripLeadingTitle(preview));
  const truncated = Boolean(full) && full.length > PREVIEW_LIMIT;
  return (
    <div className="space-y-1">
      <section
        aria-label={uiI18n.t('graphNodePanel.excerpt')}
        className="prose prose-sm dark:prose-invert line-clamp-6 max-w-none text-xs leading-relaxed prose-headings:mb-1 prose-headings:mt-2 prose-headings:text-xs prose-headings:font-semibold prose-p:my-1 prose-li:my-0"
      >
        <ArtifactMarkdown content={truncated ? excerpt.slice(0, PREVIEW_LIMIT * 2) : excerpt} />
      </section>
      {truncated && (
        <Disclosure variant="inline" title={uiI18n.t('graphNodePanel.showFullText')}>
          <div className="prose prose-sm dark:prose-invert max-w-none text-xs leading-relaxed">
            <ArtifactMarkdown content={renderWikiLinks(full)} />
          </div>
        </Disclosure>
      )}
    </div>
  );
}

type RecordContent = (props: { node: GraphNode }) => ReactNode;

/** What the panel shows of a record, by its type. Any other type lists its fields. */
const CONTENT_BY_TYPE: Record<string, RecordContent> = {
  Artifact: DocumentContent,
  TeamKnowledge: DocumentContent,
  LearningRule: DocumentContent,
  GeneralInfo: DocumentContent,
  Requirement: RequirementContent,
  UserStory: UserStoryContent,
  Task: TaskContent,
  CodeFile: CodeFileContent,
  Review: ReviewContent,
  Question: QuestionContent,
  UnitPullRequest: PullRequestContent,
  PullRequest: PullRequestContent,
};

function NodeDetailContent({ node }: { node: GraphNode }) {
  const Content = CONTENT_BY_TYPE[node.type] ?? OtherContent;
  return <Content node={node} />;
}

function DocumentContent({ node }: { node: GraphNode }) {
  const agentRef = str(node, 'agentRef');
  const pairing = str(node, 'pairing');
  const infoType = node.type === 'GeneralInfo' ? str(node, 'type') : '';
  const hasContent = Boolean(str(node, 'content') || str(node, 'contentPreview'));
  return (
    <div className="space-y-3">
      <Excerpt node={node} />
      <Facts
        items={[
          { label: uiI18n.t('graphNodePanel.appliesTo'), value: humanizeSlug(str(node, 'layer')) },
          {
            label: uiI18n.t('graphNodePanel.forLabel'),
            value: agentRef === 'shared' ? uiI18n.t('graphNodePanel.allAgents') : agentRef,
          },
          {
            label: uiI18n.t('graphNodePanel.pairedWith'),
            value: pairing === 'feedforward-only' ? '' : humanizeSlug(pairing),
          },
          {
            label: uiI18n.t('toolsRegistry.category'),
            value: infoType === 'GeneralInfo' ? '' : infoType,
          },
        ]}
      />
      {!hasContent && <EmptyContent />}
    </div>
  );
}

function RequirementContent({ node }: { node: GraphNode }) {
  const description = str(node, 'description');
  const criteria = str(node, 'acceptance_criteria');
  return (
    <div className="space-y-3">
      {description && (
        <Section label={uiI18n.t('common.description')}>{<LongText value={description} />}</Section>
      )}
      {criteria && (
        <Section label={uiI18n.t('graphNodePanel.acceptanceCriteriaLabel')}>
          {<LongText value={criteria} />}
        </Section>
      )}
      {!description && !criteria && <EmptyContent />}
    </div>
  );
}

function UserStoryContent({ node }: { node: GraphNode }) {
  const description = str(node, 'description');
  const points = str(node, 'story_points');
  const estimated = points !== '' && points !== '0';
  return (
    <div className="space-y-3">
      <Facts
        items={[
          {
            label: uiI18n.t('graphNodePanel.estimate'),
            value: estimated ? uiI18n.t('quantities.points', { count: Number(points) }) : '',
          },
        ]}
      />
      {description && (
        <Section label={uiI18n.t('common.description')}>{<LongText value={description} />}</Section>
      )}
      {!description && !estimated && <EmptyContent />}
    </div>
  );
}

function TaskContent({ node }: { node: GraphNode }) {
  const status = str(node, 'status');
  const description = str(node, 'description');
  const depList = tryParseJson(str(node, 'dependencies'));
  const depCount = Array.isArray(depList) ? depList.length : 0;
  return (
    <div className="space-y-3">
      <Facts
        items={[
          {
            label: uiI18n.t('aidlcReleasesTab.status'),
            value: status && <StatusBadge status={status} />,
          },
          {
            label: uiI18n.t('graphNodePanel.dependencies'),
            value:
              depCount > 0
                ? uiI18n.t('graphNodePanel.tasksMustCompleteFirst', { count: depCount })
                : '',
          },
        ]}
      />
      {description && (
        <Section label={uiI18n.t('common.description')}>{<LongText value={description} />}</Section>
      )}
      {!status && !description && <EmptyContent />}
    </div>
  );
}

function CodeFileContent({ node }: { node: GraphNode }) {
  const filePath = str(node, 'file_path');
  const summary = str(node, 'summary');
  const repository = str(node, 'repository');
  const unitSlug = str(node, 'unit_slug');
  const fileKind = str(node, 'file_kind');
  const traceabilitySource = str(node, 'traceability_source');
  const hasFacts = filePath || repository || unitSlug || fileKind || traceabilitySource;
  return (
    <div className="space-y-3">
      {summary && <LongText value={summary} />}
      <Facts
        items={[
          {
            label: uiI18n.t('graphNodePanel.file'),
            value: filePath && <code className="break-all font-mono text-xs">{filePath}</code>,
          },
          { label: uiI18n.t('space.repository'), value: repository },
          { label: uiI18n.t('graphNodePanel.workUnit'), value: humanizeSlug(unitSlug) },
          { label: uiI18n.t('graphNodePanel.kind'), value: humanizeSlug(fileKind) },
          { label: uiI18n.t('graphNodePanel.tracedFrom'), value: humanizeSlug(traceabilitySource) },
        ]}
      />
      {!summary && !hasFacts && <EmptyContent />}
    </div>
  );
}

function ReviewContent({ node }: { node: GraphNode }) {
  const status = str(node, 'status');
  const comments = str(node, 'comments');
  const blindReview = str(node, 'blind_review');
  const fullReview = str(node, 'full_review');
  return (
    <div className="space-y-3">
      <Facts
        items={[
          {
            label: uiI18n.t('aidlcReleasesTab.status'),
            value: status && <StatusBadge status={status} />,
          },
        ]}
      />
      {comments && (
        <Section label={uiI18n.t('graphNodePanel.comments')}>
          {<LongText value={comments} />}
        </Section>
      )}
      {blindReview && (
        <Section label={uiI18n.t('graphNodePanel.technicalReviewLabel')}>
          {<LongText value={blindReview} />}
        </Section>
      )}
      {fullReview && (
        <Section label={uiI18n.t('graphNodePanel.businessReviewLabel')}>
          {<LongText value={fullReview} />}
        </Section>
      )}
      {!status && !comments && !blindReview && !fullReview && <EmptyContent />}
    </div>
  );
}

function BranchFact({ branch, baseBranch }: { branch: string; baseBranch: string }) {
  return (
    <span className="inline-flex flex-wrap items-center gap-1 text-xs">
      <code className="rounded bg-muted/60 px-1.5 py-0.5 font-mono">{branch}</code>
      {baseBranch && (
        <>
          <ArrowRight aria-hidden="true" className="h-3 w-3 text-muted-foreground" />
          <code className="rounded bg-muted/60 px-1.5 py-0.5 font-mono">{baseBranch}</code>
        </>
      )}
    </span>
  );
}

function PullRequestContent({ node }: { node: GraphNode }) {
  const prUrl = str(node, 'pr_url');
  const prNumber = str(node, 'pr_number');
  const numbered = prNumber && `#${prNumber}`;
  const branch = str(node, 'branch') || str(node, 'source_branch');
  const baseBranch = str(node, 'base_branch') || str(node, 'target_branch');
  const unit = humanizeSlug(str(node, 'unit_slug'));
  const sectionIndex = str(node, 'section_index');
  const section = sectionIndex && uiI18n.t('graphNodePanel.sectionValue', { sectionIndex });
  const state = humanizeSlug(str(node, 'state').toLowerCase());
  return (
    <div className="space-y-3">
      {prUrl && (
        <Button asChild size="xs" variant="outline">
          <a href={prUrl} target="_blank" rel="noopener noreferrer">
            {uiI18n.t('graphNodePanel.openPullRequest')}
            {numbered && ` ${numbered}`}
          </a>
        </Button>
      )}
      <Facts
        items={[
          {
            label: uiI18n.t('graphNodePanel.workUnit'),
            value: unit && [unit, section].filter(Boolean).join(' · '),
          },
          {
            label: uiI18n.t('graphNodePanel.reviewState'),
            value: [str(node, 'provider'), state].filter(Boolean).join(' · '),
          },
          { label: uiI18n.t('graphNodePanel.pullRequest'), value: prUrl ? '' : numbered },
          {
            label: uiI18n.t('graphNodePanel.branch'),
            value: branch && <BranchFact branch={branch} baseBranch={baseBranch} />,
          },
        ]}
      />
      {!prNumber && !prUrl && <EmptyContent />}
    </div>
  );
}

const HIDDEN_FIELD_KEYS = new Set([
  'id',
  'type',
  'label',
  'x',
  'y',
  'vx',
  'vy',
  'pinned',
  'sprint_id',
  'graphLayer',
  'artifactId',
  'artifactType',
  'slug',
  'itemFields',
  'createdAt',
  'created_at',
  'updatedAt',
]);

/** A record of a type without a view of its own: its plain fields, one by one. */
function OtherContent({ node }: { node: GraphNode }) {
  const entries = Object.entries(node)
    .filter(([k]) => !HIDDEN_FIELD_KEYS.has(k))
    .filter(([, v]) => v != null && v !== '' && typeof v !== 'object');
  if (entries.length === 0) return <EmptyContent />;
  return (
    <div className="space-y-3">
      {entries.map(([key, value]) => (
        <Section key={key} label={humanizeSlug(key)}>
          <LongText value={String(value)} />
        </Section>
      ))}
    </div>
  );
}

function QuestionContent({ node }: { node: GraphNode }) {
  const agent = str(node, 'agent');
  const parsedQuestions = tryParseJson(str(node, 'questions')) as Array<{
    text?: string;
    question?: string;
    options?: Array<{ label: string; description?: string }>;
  }> | null;
  const parsedAnswer = tryParseJson(str(node, 'answer') || str(node, 'structured_answer')) as {
    answers?: Array<{ selectedOptions?: number[]; freeText?: string }>;
  } | null;
  const answerItems = parsedAnswer?.answers;
  const answeredByName = str(node, 'answeredByName');

  return (
    <div className="space-y-3">
      <Facts
        items={[
          {
            label: uiI18n.t('graphNodePanel.askedBy'),
            value: agent
              ? uiI18n.t('graphNodePanel.agentName', { agent: humanizeSlug(agent) })
              : '',
          },
          { label: uiI18n.t('graphNodePanel.answeredBy'), value: answeredByName },
        ]}
      />
      {Array.isArray(parsedQuestions) && parsedQuestions.length > 0 && (
        <div className="space-y-3">
          {parsedQuestions.map((q, i) => {
            const questionText = q?.text || q?.question || '';
            const options = q?.options;
            const a = Array.isArray(answerItems) ? answerItems[i] : null;
            const selectedIdxs = a?.selectedOptions || [];
            const freeText = a?.freeText || '';
            const hasAnswer = selectedIdxs.length > 0 || !!freeText;

            return (
              <div key={i} className="overflow-hidden rounded-lg border">
                <div className="bg-muted/30 px-3 py-2">
                  <span className="text-2xs font-medium uppercase tracking-wider text-muted-foreground">
                    {uiI18n.t('discussionPanel.question')} {parsedQuestions.length > 1 ? i + 1 : ''}
                  </span>
                  <p className="mt-0.5 text-xs font-medium leading-relaxed">{questionText}</p>
                </div>
                <div className="px-3 py-2">
                  <span
                    className={cn(
                      'text-2xs font-medium uppercase tracking-wider',
                      hasAnswer ? 'text-agent-success-fg' : 'text-muted-foreground',
                    )}
                  >
                    {hasAnswer
                      ? uiI18n.t('graphNodePanel.answer')
                      : uiI18n.t('graphNodePanel.awaitingAnswer')}
                  </span>
                  {selectedIdxs.length > 0 && Array.isArray(options) && (
                    <ul className="mt-1 space-y-0.5">
                      {selectedIdxs.map((idx) => (
                        <li key={idx} className="flex items-start gap-1.5 text-xs">
                          <span
                            aria-hidden="true"
                            className="mt-0.5 shrink-0 text-agent-success-fg"
                          >
                            &#10003;
                          </span>
                          <span>
                            {options[idx]?.label ||
                              uiI18n.t('graphNodePanel.optionValue', { value: idx + 1 })}
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                  {freeText && (
                    <p className="mt-1 text-xs italic leading-relaxed text-foreground/80">
                      {freeText}
                    </p>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
      {!Array.isArray(parsedQuestions) && !agent && <EmptyContent />}
    </div>
  );
}

function Section({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <h3 className="text-xs font-semibold text-muted-foreground">{label}</h3>
      <div className="mt-1">{children}</div>
    </div>
  );
}

function EmptyContent() {
  return (
    <div className="rounded-lg border border-dashed p-3 text-center">
      <p className="text-xs text-muted-foreground">
        {uiI18n.t('graphNodePanel.noDetailsAvailableYet')}
      </p>
    </div>
  );
}
