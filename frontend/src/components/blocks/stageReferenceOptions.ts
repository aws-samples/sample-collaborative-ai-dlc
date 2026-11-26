import type { Block } from '@/services/blocks';
import { blocksQuery, stageBusinessRolesQuery } from '@/lib/authoringQueries';
import { queryClient } from '@/lib/queryClient';
import { displayBlockLabel } from '@/lib/displayNames';
import {
  aidlcReleasesService,
  releaseDisplayLabel,
  type ReleaseBlock,
} from '@/services/aidlcReleases';
import type { ReferenceOption, StageReferenceOptions } from './StageEditor';
import type { BusinessRole } from '@/services/projects';

// The stage editor's picker options: the mutable library plus, when release
// pinning is on, the stable release's catalog (issue #607).
//
// One entry per id, in the precedence a pinned intent resolves them: the user
// library (`default`) shadows the release, and the release replaces the SYSTEM
// baseline entirely. A pinned intent never reads the SYSTEM rows, so with a
// release in play a block only SYSTEM has is not offered: it could not run.
// Each option names its source when a release is in play, so an author can
// tell a release agent from a library copy of it.

export interface StageReferenceRelease {
  releaseId: string;
  label: string;
}

const toOption = (block: Block, source?: string): ReferenceOption => {
  const label = displayBlockLabel(block.id, block.name);
  return {
    id: block.id,
    label: label.name,
    description: typeof block.description === 'string' ? block.description : undefined,
    ...(label.variant ? { variant: label.variant } : {}),
    ...(source ? { source } : {}),
  };
};

export const mergeReferenceBlocks = (
  library: Block[],
  release: ReleaseBlock[] | null = null,
  releaseLabel = 'release',
): ReferenceOption[] => {
  if (!release) return library.map((block) => toOption(block));
  const byId = new Map<string, ReferenceOption>();
  const add = (block: Block, source: string) => {
    if (!byId.has(block.id)) byId.set(block.id, toOption(block, source));
  };
  for (const block of library) if (block.tenantId !== 'SYSTEM') add(block, 'library');
  for (const block of release) add(block, releaseLabel);
  return [...byId.values()];
};

export const mergeReleaseLibraryBlocks = (
  library: Block[],
  release: ReleaseBlock[] | null = null,
): Block[] => {
  if (!release) return library;
  const byId = new Map<string, Block>();
  for (const block of library) {
    if (block.tenantId !== 'SYSTEM') byId.set(block.id, block);
  }
  for (const block of release) {
    if (!byId.has(block.id)) byId.set(block.id, { ...block, tenantId: 'SYSTEM', readOnly: true });
  }
  // A SYSTEM-only block stays so a workflow that already places it can still
  // show it, marked because the selected release cannot resolve it.
  for (const block of library) {
    if (block.tenantId === 'SYSTEM' && !byId.has(block.id)) {
      byId.set(block.id, { ...block, notInRelease: true });
    }
  }
  return [...byId.values()];
};

export const loadStageReferenceOptions = async (
  excludeStageId?: string,
  releaseId?: string | null,
): Promise<{
  options: StageReferenceOptions;
  release: StageReferenceRelease | null;
  businessRoles: BusinessRole[];
}> => {
  const [agents, artifacts, sensors, stages, selected] = await Promise.all([
    // The cached library lists (blocksQuery), shared with the library page.
    queryClient.fetchQuery(blocksQuery('agent')),
    queryClient.fetchQuery(blocksQuery('artifact')),
    queryClient.fetchQuery(blocksQuery('sensor')),
    queryClient.fetchQuery(blocksQuery('stage')),
    releaseId
      ? aidlcReleasesService.catalog(releaseId, ['agent', 'artifact', 'sensor', 'stage'])
      : aidlcReleasesService.stableCatalog(['agent', 'artifact', 'sensor', 'stage']),
  ]);
  // Read after the stage list, which seeds it: no second request.
  const businessRoles = await queryClient.fetchQuery(stageBusinessRolesQuery());
  const label = selected ? releaseDisplayLabel(selected.release) : 'release';
  const merge = (library: Block[], type: 'agent' | 'artifact' | 'sensor' | 'stage') =>
    mergeReferenceBlocks(library, selected ? (selected.contents.blocks[type] ?? []) : null, label);
  return {
    businessRoles,
    options: {
      agents: merge(agents, 'agent'),
      artifacts: merge(artifacts, 'artifact'),
      sensors: merge(sensors, 'sensor'),
      stages: merge(stages, 'stage').filter((stage) => stage.id !== excludeStageId),
    },
    release: selected ? { releaseId: selected.releaseId, label } : null,
  };
};
