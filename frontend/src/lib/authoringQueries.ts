// Cached reads for authoring (workflows, the block library). Pages and the
// route registry build their queries here so every reader of one record hits
// one cache entry. The services stay the raw fetchers; their writes invalidate
// these keys.

import { queryOptions, type QueryFunction, type QueryKey } from '@tanstack/react-query';
import { qk } from '@/lib/queryKeys';
import { queryClient } from '@/lib/queryClient';
import { workflowsService } from '@/services/workflows';
import { blocksService, type BlockType } from '@/services/blocks';

// Lists and records are kept 5 min once unused; block contents get the default.
const read = <T, K extends QueryKey>(
  queryKey: K,
  queryFn: QueryFunction<T, K>,
  { staleTime = 30_000, gcTime }: { staleTime?: number; gcTime?: number } = {},
) => queryOptions({ queryKey, queryFn, staleTime, ...(gcTime ? { gcTime } : {}) });

const KEEP = 5 * 60_000;

export const workflowsListQuery = () =>
  read(qk.workflows(), ({ signal }) => workflowsService.list({ signal }).then((d) => d.workflows), {
    gcTime: KEEP,
  });

export const workflowDetailQuery = (workflowId: string, version?: number | null) =>
  read(
    qk.workflowDetail(workflowId, version),
    ({ signal }) => workflowsService.get(workflowId, version ?? undefined, { signal }),
    { gcTime: KEEP },
  );

/** One block type's library list, stored as the array (the shape BlockLibrary keeps). */
export const blocksQuery = (blockType: BlockType) =>
  read(
    qk.blocks(blockType),
    ({ signal }) =>
      blocksService.list(blockType, { signal }).then((d) => {
        // The stage list carries the role catalog; keep it for stageBusinessRolesQuery.
        if (blockType === 'stage') {
          queryClient.setQueryData(qk.stageBusinessRoles(), d.businessRoles ?? []);
        }
        return d.blocks;
      }),
    { staleTime: 60_000, gcTime: KEEP },
  );

/** The business roles served with the stage list; seeded by blocksQuery('stage'). */
export const stageBusinessRolesQuery = () =>
  read(
    qk.stageBusinessRoles(),
    ({ signal }) => blocksService.list('stage', { signal }).then((d) => d.businessRoles ?? []),
    { staleTime: 60_000, gcTime: KEEP },
  );
