import { api, type ApiGetOptions } from './api';
import { queryClient } from '../lib/queryClient';
import { afterWrite } from '../lib/afterWrite';
import { qk } from '../lib/queryKeys';
import type { BusinessRole } from './projects';
import type { StagePermissions } from './workflows';

// The reusable building-blocks library. The backend key calls the owner a
// tenant, but the product model is simpler: SYSTEM is the read-only imported
// baseline, and default is the shared user-created/forked catalog. Each block is
// versioned (V#latest + immutable snapshots) and may carry a markdown body
// stored in S3 and fetched lazily.
// Mirrors the backend in lambda/building-blocks. Workflows/artifacts are
// separate concerns and not part of this set.

// The library block types, named to match AI-DLC V2, lowercased for use as
// `/blocks/{type}` path parts. Phases are not a block type (defined inline on a
// workflow); a Stage is the atomic unit, a Sensor a check, a Rule a guardrail,
// an Artifact a named output that wires stages, Knowledge the per-agent corpus.
export const BLOCK_TYPES = [
  'stage',
  'agent',
  'scope',
  'rule',
  'sensor',
  'artifact',
  'knowledge',
  'skill',
  'template',
] as const;

export type BlockType = (typeof BLOCK_TYPES)[number];

// Human labels for each type (singular / plural) for headings and tabs.
export const BLOCK_TYPE_LABELS: Record<BlockType, { singular: string; plural: string }> = {
  stage: { singular: 'Stage', plural: 'Stages' },
  agent: { singular: 'Agent', plural: 'Agents' },
  scope: { singular: 'Scope', plural: 'Scopes' },
  rule: { singular: 'Rule', plural: 'Rules' },
  sensor: { singular: 'Sensor', plural: 'Sensors' },
  artifact: { singular: 'Artifact', plural: 'Artifacts' },
  knowledge: { singular: 'Knowledge', plural: 'Knowledge' },
  skill: { singular: 'Skill', plural: 'Skills' },
  template: { singular: 'Template', plural: 'Templates' },
};

// The metadata returned for a block (the body is fetched separately). Block
// types carry extra type-specific attributes, so this is an open shape.
export interface Block {
  id: string;
  blockId: string;
  blockType: string;
  tenantId: string;
  name: string;
  description?: string;
  permissions?: StagePermissions | null;
  version: number;
  readOnly: boolean;
  hasBody: boolean;
  bodyBytes: number;
  // A SENSOR's executable check rides in scriptRef, separate from its body.
  hasScript: boolean;
  scriptBytes: number;
  createdAt: string;
  updatedAt: string;
  // Type-specific attributes (leadAgent, produces, sensors, reviewer, …).
  [key: string]: unknown;
}

// Create/update payload. `id` is required on create (kebab-case); `body`, when
// present, is stored in S3. Extra type-specific attributes pass through.
export interface BlockInput {
  id?: string;
  name: string;
  description?: string;
  permissions?: StagePermissions | null;
  body?: string;
  // Optional executable script (SENSOR check). Stored in S3, separate from body.
  script?: string;
  [key: string]: unknown;
}

// Compiled workflow views resolve stage and scope blocks by id and show their
// names, so a write to either type also makes every cached workflow view stale.
const WORKFLOW_INPUT_TYPES: readonly BlockType[] = ['stage', 'scope'];

/** Runs a block write, then marks that type's list and items (and dependent workflow views) stale. */
const blockWrite = <T>(type: BlockType, request: Promise<T>): Promise<T> =>
  afterWrite(
    request,
    qk.blocks(type),
    ...(WORKFLOW_INPUT_TYPES.includes(type) ? [['workflow']] : []),
  );

export const blocksService = {
  // Raw reads: cached callers go through lib/authoringQueries.ts, which uses
  // these as fetchers (a cached read here would deadlock a same-key fetcher).
  list: (type: BlockType, options?: ApiGetOptions) =>
    api.get<{ blocks: Block[]; businessRoles?: BusinessRole[] }>(`/blocks/${type}`, options),
  get: (type: BlockType, id: string, options?: ApiGetOptions) =>
    api.get<Block>(`/blocks/${type}/${id}`, options),
  getBody: (type: BlockType, id: string, options?: ApiGetOptions) =>
    api.get<{ body: string }>(`/blocks/${type}/${id}/body`, options),
  getScript: (type: BlockType, id: string, options?: ApiGetOptions) =>
    api.get<{ script: string }>(`/blocks/${type}/${id}/script`, options),
  create: (type: BlockType, input: BlockInput) =>
    blockWrite(type, api.post<Block>(`/blocks/${type}`, input)),
  update: (type: BlockType, id: string, input: BlockInput) =>
    blockWrite(type, api.put<Block>(`/blocks/${type}/${id}`, input)),
  delete: (type: BlockType, id: string) =>
    blockWrite(
      type,
      api.delete(`/blocks/${type}/${id}`).then((result) => {
        queryClient.removeQueries({ queryKey: ['blocks', type, id] });
        return result;
      }),
    ),
};
