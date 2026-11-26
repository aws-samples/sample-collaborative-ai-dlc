import { useState, type ReactNode, type RefObject } from 'react';
import { type GraphNode, type GraphEdge } from '@/services/sprintGraph';
import { cn } from '@/lib/utils';
import { humanizeSlug } from '@/lib/displayNames';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Disclosure } from '@/components/ui/disclosure';
import { KeyValueList, type KeyValueItem } from '@/components/ui/key-value-list';
import { RelativeTime } from '@/components/ui/relative-time';
import { ScrollArea } from '@/components/ui/scroll-area';
import { TechnicalDetails, type TechnicalDetailItem } from '@/components/ui/technical-details';
import { ArtifactMarkdown } from '@/components/intent/ArtifactMarkdown';
import { X, ArrowRight, ArrowLeft, ChevronRight, FileText, MessageSquare } from 'lucide-react';
import { type LayoutNode, getNodeCfg, EDGE_LABELS, SHARED_KNOWLEDGE_TYPES } from './graphTypes';
import { useGraphPageChrome } from './GraphPageContext';

export interface GraphNodePanelProps {
  selectedNodeData: LayoutNode;
  edges: GraphEdge[];
  nodeMap: Map<string, LayoutNode>;
  selectedNode: string;
  onSelectNode: (id: string | null) => void;
  headingRef: RefObject<HTMLHeadingElement | null>;
}

const DOCUMENT_TYPES = new Set(['Artifact', 'TeamKnowledge', 'LearningRule', 'GeneralInfo']);

export function GraphNodePanel({
  selectedNodeData,
  edges,
  nodeMap,
  selectedNode,
  onSelectNode,
  headingRef,
}: GraphNodePanelProps) {
  const cfg = getNodeCfg(selectedNodeData.type);
  const Icon = cfg.icon;
  const nodeEdges = edges.filter((e) => e.source === selectedNode || e.target === selectedNode);
  const actions = useGraphPageChrome()?.nodeActions;
  const documents = actions?.openDocuments?.(selectedNodeData) ?? [];
  const discuss = actions?.discuss?.(selectedNodeData) ?? null;
  const producedBy = actions?.producedBy?.(selectedNodeData) ?? null;

  return (
    <section
      aria-label={`${cfg.label} details`}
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
            aria-label="Close node details"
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
        {(documents.length > 0 || discuss) && (
          <div className="mt-2.5 flex flex-wrap items-center gap-2">
            {documents.map((action, index) => (
              <Button key={index} size="xs" onClick={action.open}>
                <FileText aria-hidden="true" />
                {action.label ? `Open document · ${action.label}` : 'Open document'}
              </Button>
            ))}
            {discuss && (
              <Button size="xs" variant="outline" onClick={discuss}>
                <MessageSquare aria-hidden="true" />
                Discuss
              </Button>
            )}
          </div>
        )}
      </div>

      <ScrollArea className="min-h-0 flex-1">
        <div className="space-y-5 p-4">
          {SHARED_KNOWLEDGE_TYPES.has(selectedNodeData.type) && (
            <p className="rounded-md border border-dashed bg-muted/30 px-3 py-2 text-xs leading-relaxed text-muted-foreground">
              Shared team knowledge, available to this intent. Availability does not mean the intent
              recorded a relationship to it.
            </p>
          )}

          <NodeDetailContent node={selectedNodeData} />

          {producedBy && (producedBy.stage || producedBy.at) && (
            <p className="text-xs text-muted-foreground">
              {producedBy.stage ? `Produced by ${producedBy.stage}` : 'Produced'}
              {producedBy.at ? (
                <>
                  {' · '}
                  <RelativeTime value={producedBy.at} />
                </>
              ) : null}
            </p>
          )}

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
        <h3 className="text-xs font-semibold text-muted-foreground">Relations</h3>
        <p className="mt-1 text-xs text-muted-foreground">No relations in this view.</p>
      </div>
    );
  }
  const remaining = edges.length - limit;
  return (
    <div>
      <h3 className="text-xs font-semibold text-muted-foreground">Relations</h3>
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
              aria-label={`${outgoing ? 'Leads to' : 'Comes from'}: ${relation}: ${other.label} (${config.label})`}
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
          Show {remaining} more {remaining === 1 ? 'relation' : 'relations'}
        </Button>
      )}
      {limit > RELATIONSHIP_PAGE_SIZE && (
        <Button
          variant="link"
          size="sm"
          className="px-2"
          onClick={() => setLimit(RELATIONSHIP_PAGE_SIZE)}
        >
          Show fewer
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
  id: 'ID',
  type: 'Type',
  artifactType: 'Kind',
  artifactId: 'Document ID',
  graphLayer: 'Layer',
  createdByStageInstanceId: 'Stage instance',
  stage_instance_id: 'Stage instance',
  createdByIntentId: 'Source intent',
  intent_id: 'Intent ID',
  createdAt: 'Created',
  updatedAt: 'Updated',
  answeredAt: 'Answered',
  answeredBy: 'Answered by',
  answeredByName: 'Answered by',
  contentLength: 'Length',
  agentRef: 'Agent',
  entityType: 'Entity',
  targetGateId: 'Gate',
  targetStageId: 'Stage',
  createdBy: 'Author',
  createdByName: 'Author',
  file_path: 'Path',
  commit_ref: 'Commit',
  head_sha: 'Head SHA',
  pr_url: 'URL',
  pr_number: 'PR number',
  unit_slug: 'Unit',
  section_index: 'Section',
  source_branch: 'Source branch',
  target_branch: 'Target branch',
  base_branch: 'Base branch',
  file_kind: 'File kind',
  traceability_source: 'Traced from',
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
      <Disclosure variant="inline" title="Show full text" className="mt-1">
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
        aria-label="Excerpt"
        className="prose prose-sm dark:prose-invert line-clamp-6 max-w-none text-xs leading-relaxed prose-headings:mb-1 prose-headings:mt-2 prose-headings:text-xs prose-headings:font-semibold prose-p:my-1 prose-li:my-0"
      >
        <ArtifactMarkdown content={truncated ? excerpt.slice(0, PREVIEW_LIMIT * 2) : excerpt} />
      </section>
      {truncated && (
        <Disclosure variant="inline" title="Show full text">
          <div className="prose prose-sm dark:prose-invert max-w-none text-xs leading-relaxed">
            <ArtifactMarkdown content={renderWikiLinks(full)} />
          </div>
        </Disclosure>
      )}
    </div>
  );
}

function NodeDetailContent({ node }: { node: GraphNode }) {
  const type = node.type;

  if (DOCUMENT_TYPES.has(type)) {
    const layer = str(node, 'layer');
    const agentRef = str(node, 'agentRef');
    const pairing = str(node, 'pairing');
    const infoType = type === 'GeneralInfo' ? str(node, 'type') : '';
    const hasContent = Boolean(str(node, 'content') || str(node, 'contentPreview'));
    return (
      <div className="space-y-3">
        <Excerpt node={node} />
        <Facts
          items={[
            { label: 'Applies to', value: layer ? humanizeSlug(layer) : '' },
            {
              label: 'For',
              value: agentRef ? (agentRef === 'shared' ? 'All agents' : agentRef) : '',
            },
            {
              label: 'Paired with',
              value: pairing && pairing !== 'feedforward-only' ? humanizeSlug(pairing) : '',
            },
            { label: 'Category', value: infoType && infoType !== 'GeneralInfo' ? infoType : '' },
          ]}
        />
        {!hasContent && <EmptyContent />}
      </div>
    );
  }

  switch (type) {
    case 'Requirement': {
      const description = str(node, 'description');
      const criteria = str(node, 'acceptance_criteria');
      return (
        <div className="space-y-3">
          {description && <Section label="Description">{<LongText value={description} />}</Section>}
          {criteria && (
            <Section label="Acceptance criteria">{<LongText value={criteria} />}</Section>
          )}
          {!description && !criteria && <EmptyContent />}
        </div>
      );
    }

    case 'UserStory': {
      const description = str(node, 'description');
      const points = str(node, 'story_points');
      return (
        <div className="space-y-3">
          <Facts
            items={[
              {
                label: 'Estimate',
                value:
                  points && points !== '0' ? `${points} point${points !== '1' ? 's' : ''}` : '',
              },
            ]}
          />
          {description && <Section label="Description">{<LongText value={description} />}</Section>}
          {!description && (!points || points === '0') && <EmptyContent />}
        </div>
      );
    }

    case 'Task': {
      const status = str(node, 'status');
      const description = str(node, 'description');
      const depList = tryParseJson(str(node, 'dependencies'));
      const depCount = Array.isArray(depList) ? depList.length : 0;
      return (
        <div className="space-y-3">
          <Facts
            items={[
              { label: 'Status', value: status ? <StatusBadge status={status} /> : '' },
              {
                label: 'Dependencies',
                value:
                  depCount > 0
                    ? `${depCount} task${depCount !== 1 ? 's' : ''} must complete first`
                    : '',
              },
            ]}
          />
          {description && <Section label="Description">{<LongText value={description} />}</Section>}
          {!status && !description && <EmptyContent />}
        </div>
      );
    }

    case 'CodeFile': {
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
                label: 'File',
                value: filePath ? (
                  <code className="break-all font-mono text-xs">{filePath}</code>
                ) : (
                  ''
                ),
              },
              { label: 'Repository', value: repository },
              { label: 'Work unit', value: unitSlug ? humanizeSlug(unitSlug) : '' },
              { label: 'Kind', value: fileKind ? humanizeSlug(fileKind) : '' },
              {
                label: 'Traced from',
                value: traceabilitySource ? humanizeSlug(traceabilitySource) : '',
              },
            ]}
          />
          {!summary && !hasFacts && <EmptyContent />}
        </div>
      );
    }

    case 'Review': {
      const status = str(node, 'status');
      const comments = str(node, 'comments');
      const blindReview = str(node, 'blind_review');
      const fullReview = str(node, 'full_review');
      return (
        <div className="space-y-3">
          <Facts
            items={[{ label: 'Status', value: status ? <StatusBadge status={status} /> : '' }]}
          />
          {comments && <Section label="Comments">{<LongText value={comments} />}</Section>}
          {blindReview && (
            <Section label="Technical review">{<LongText value={blindReview} />}</Section>
          )}
          {fullReview && (
            <Section label="Business review">{<LongText value={fullReview} />}</Section>
          )}
          {!status && !comments && !blindReview && !fullReview && <EmptyContent />}
        </div>
      );
    }

    case 'Question':
      return <QuestionContent node={node} />;

    case 'UnitPullRequest':
    case 'PullRequest': {
      const prUrl = str(node, 'pr_url');
      const prNumber = str(node, 'pr_number');
      const branch = str(node, 'branch') || str(node, 'source_branch');
      const baseBranch = str(node, 'base_branch') || str(node, 'target_branch');
      const unitSlug = str(node, 'unit_slug');
      const sectionIndex = str(node, 'section_index');
      const provider = str(node, 'provider');
      const state = str(node, 'state');
      return (
        <div className="space-y-3">
          {prUrl && (
            <Button asChild size="xs" variant="outline">
              <a href={prUrl} target="_blank" rel="noopener noreferrer">
                Open pull request{prNumber ? ` #${prNumber}` : ''}
              </a>
            </Button>
          )}
          <Facts
            items={[
              {
                label: 'Work unit',
                value: unitSlug
                  ? `${humanizeSlug(unitSlug)}${sectionIndex ? ` · section ${sectionIndex}` : ''}`
                  : '',
              },
              {
                label: 'Review state',
                value: [provider, state ? humanizeSlug(state.toLowerCase()) : '']
                  .filter(Boolean)
                  .join(' · '),
              },
              { label: 'Pull request', value: prNumber && !prUrl ? `#${prNumber}` : '' },
              {
                label: 'Branch',
                value: branch ? (
                  <span className="inline-flex flex-wrap items-center gap-1 text-xs">
                    <code className="rounded bg-muted/60 px-1.5 py-0.5 font-mono">{branch}</code>
                    {baseBranch && (
                      <>
                        <ArrowRight aria-hidden="true" className="h-3 w-3 text-muted-foreground" />
                        <code className="rounded bg-muted/60 px-1.5 py-0.5 font-mono">
                          {baseBranch}
                        </code>
                      </>
                    )}
                  </span>
                ) : (
                  ''
                ),
              },
            ]}
          />
          {!prNumber && !prUrl && <EmptyContent />}
        </div>
      );
    }

    default: {
      const internalKeys = new Set([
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
      const entries = Object.entries(node)
        .filter(([k]) => !internalKeys.has(k))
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
  }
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
          { label: 'Asked by', value: agent ? `${humanizeSlug(agent)} agent` : '' },
          { label: 'Answered by', value: answeredByName },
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
                    Question {parsedQuestions.length > 1 ? i + 1 : ''}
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
                    {hasAnswer ? 'Answer' : 'Awaiting answer'}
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
                          <span>{options[idx]?.label || `Option ${idx + 1}`}</span>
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
      <p className="text-xs text-muted-foreground">No details available yet</p>
    </div>
  );
}
