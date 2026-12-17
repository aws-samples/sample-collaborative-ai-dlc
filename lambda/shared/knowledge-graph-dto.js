import { REGISTRY } from './artifact-extractors.js';
import { jsonListProp } from './graph-rows.js';
import { parseJsonArray } from './discussion-contract.js';

const fieldsByLabel = Object.freeze(
  Object.fromEntries(Object.values(REGISTRY).map((spec) => [spec.label, spec.doc.fields])),
);
const excluded = new Set([
  'id',
  'title',
  'name',
  'priority',
  'status',
  'covers',
  'depends_on',
  'persona',
  'stories',
  'consumers',
  'provider',
  'unit',
]);

function itemFields(row) {
  const fields = [];
  for (const field of fieldsByLabel[row.label] ?? []) {
    if (excluded.has(field.name)) continue;
    const raw = row[field.name];
    if (Array.isArray(field.example)) {
      const value = jsonListProp(raw);
      if (value.length)
        fields.push({ name: field.name, description: field.description, kind: 'list', value });
    } else {
      const value = raw == null ? '' : String(raw);
      if (value)
        fields.push({ name: field.name, description: field.description, kind: 'text', value });
    }
  }
  return fields;
}

export const graphPreview = (content) => {
  const text = String(content ?? '');
  return text.length > 400 ? `${text.slice(0, 400)}\u2026` : text;
};

export const artifactGraphNode = (row) => ({
  id: row.id,
  type: 'Artifact',
  label: row.title || row.id,
  artifactType: row.artifact_type ?? null,
  createdByStageInstanceId: row.created_by_stage_instance_id ?? null,
  createdAt: row.created_at ?? null,
  updatedAt: row.updated_at ?? null,
  contentPreview: graphPreview(row.content),
  contentLength: String(row.content ?? '').length,
});

export const projectKnowledgeGraphNode = (row) => ({
  id: row.id,
  type: row.label,
  label: row.title || row.id,
  ...(row.label === 'TeamKnowledge'
    ? { agentRef: row.agent_ref ?? null }
    : { layer: row.layer ?? null, pairing: row.pairing ?? null }),
  createdByIntentId: row.created_by_intent_id ?? null,
  createdAt: row.created_at ?? null,
  contentPreview: graphPreview(row.content),
  contentLength: String(row.content ?? '').length,
});

export const discussionGraphNode = (row, anchor) => {
  const questionIndex = anchor?.questionIndex ?? row.question_index;
  return {
    id: row.id,
    type: 'Discussion',
    label: anchor?.entityTitle || row.entity_title || 'Discussion',
    ...(questionIndex != null ? { questionIndex } : {}),
    entityType: row.entity_type ?? null,
    status: row.status ?? null,
    createdAt: row.created_at ?? null,
  };
};

export const questionGraphNode = (row) => ({
  id: row.id,
  type: 'Question',
  label: String(parseJsonArray(row.questions)[0]?.text || 'Question'),
  questions: row.questions ?? null,
  answer: row.structured_answer ?? null,
  answeredBy: row.answered_by ?? null,
  answeredByName: row.answered_by_name ?? null,
  answeredAt: row.answered_at ?? null,
  createdAt: row.created_at ?? null,
});

export const steeringGraphNode = (row) => ({
  id: row.id,
  type: 'Steering',
  label: graphPreview(row.message) || 'Course correction',
  kind: row.kind ?? null,
  targetGateId: row.target_gate_id || null,
  targetStageId: row.target_stage_id || null,
  createdBy: row.created_by || null,
  createdByName: row.created_by_name || null,
  createdAt: row.created_at ?? null,
});

export const pullRequestGraphNode = (row) => ({
  id: row.id,
  type: 'PullRequest',
  label: row.pr_number ? `PR #${row.pr_number}` : row.repository || 'Pull Request',
  pr_url: row.pr_url ?? null,
  pr_number: row.pr_number ?? null,
  repository: row.repository ?? null,
  branch: row.branch ?? null,
  base_branch: row.base_branch ?? null,
  createdAt: row.created_at ?? null,
});

export const unitPullRequestGraphNode = (row) => ({
  id: row.id,
  type: 'UnitPullRequest',
  label: `${row.unit_slug || 'Unit'} #${row.pr_number || '?'}`,
  pr_url: row.pr_url ?? null,
  pr_number: row.pr_number ?? null,
  repository: row.repository ?? null,
  provider: row.provider ?? null,
  section_index: row.section_index ?? null,
  unit_slug: row.unit_slug ?? null,
  source_branch: row.source_branch ?? null,
  target_branch: row.target_branch ?? null,
  head_sha: row.head_sha ?? null,
  state: row.state ?? null,
  createdAt: row.created_at ?? null,
});

export const codeFileGraphNode = (row) => ({
  id: row.id,
  type: 'CodeFile',
  graphLayer: 'implementation',
  label: row.file_path || row.id,
  file_path: row.file_path ?? null,
  repository: row.repository ?? null,
  commit_ref: row.commit_ref ?? null,
  summary: row.summary ?? null,
  intent_id: row.intent_id ?? null,
  unit_slug: row.unit_slug ?? null,
  stage_instance_id: row.stage_instance_id ?? null,
  file_kind: row.file_kind ?? null,
  traceability_source: row.traceability_source ?? null,
  createdAt: row.created_at ?? null,
  updatedAt: row.updated_at ?? null,
});

export const derivedItemGraphNode = (row) => ({
  id: row.id,
  type: row.label || 'Item',
  graphLayer: 'derived',
  label: row.title || row.slug || row.id,
  slug: row.slug ?? null,
  artifactId: row.artifact_id ?? null,
  artifactType: row.artifact_type ?? null,
  priority: row.priority ?? null,
  status: row.status ?? null,
  itemFields: itemFields(row),
  createdAt: row.created_at ?? null,
});
