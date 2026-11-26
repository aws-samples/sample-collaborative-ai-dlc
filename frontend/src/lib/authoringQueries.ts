// Cached reads for authoring (workflows, the block library). Pages and the
// route registry build their queries here so every reader of one record hits
// one cache entry. The services stay the raw fetchers; their writes invalidate
// these keys.

import { queryOptions, type QueryFunction, type QueryKey } from '@tanstack/react-query';
import { qk } from '@/lib/queryKeys';
import { queryClient } from '@/lib/queryClient';
import { workflowsService, type CompiledWorkflow } from '@/services/workflows';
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

/**
 * The live draft compiled over `libraryRelease` (the release new intents would
 * run), or over the library alone when null. An implicit (stable) release that
 * cannot be compiled falls back to the library, so the composer still gets a
 * check; an explicitly selected version never does. The resolution mode is
 * part of the key: an explicit reader never sees an implicit read's fallback.
 * Every workflow write drops the entry (workflowsService).
 */
export function workflowCompiledQuery(
  workflowId: string,
  libraryRelease: string | null,
  { explicit = false }: { explicit?: boolean } = {},
) {
  return read(
    [...qk.compiled(workflowId, { libraryRelease }), libraryRelease ? explicit : null] as const,
    ({ signal }): Promise<CompiledWorkflow> => {
      const compile = (release: string | null) =>
        workflowsService.compiled(workflowId, undefined, undefined, undefined, undefined, release, {
          signal,
        });
      if (!libraryRelease) return compile(null);
      const request = compile(libraryRelease);
      if (explicit) return request;
      // A cancelled read stays cancelled: the fallback would be a second
      // request nobody waits for.
      return request.catch((error: unknown) => {
        if (signal.aborted) throw error;
        return compile(null);
      });
    },
    { staleTime: 60_000 },
  );
}

/**
 * The composer's plan check for one scope of the live draft (`draftVersion`),
 * with the same release fallback rule as workflowCompiledQuery. Foreground
 * only (never prefetched); workflow writes invalidate it with the workflow.
 */
export function workflowPreviewQuery(
  workflowId: string,
  scope: string,
  draftVersion: number | null | undefined,
  libraryRelease: string | null,
  { explicit = false }: { explicit?: boolean } = {},
) {
  return read(
    ['workflow', workflowId, 'preview', scope, draftVersion ?? null, libraryRelease, explicit],
    () => {
      const preview = (release: string | null) =>
        workflowsService.executionPreview(
          workflowId,
          scope,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          release,
        );
      if (!libraryRelease || explicit) return preview(libraryRelease);
      return preview(libraryRelease).catch(() => preview(null));
    },
  );
}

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

export const blockQuery = (blockType: BlockType, blockId: string) =>
  read(qk.block(blockType, blockId), ({ signal }) =>
    blocksService.get(blockType, blockId, { signal }),
  );

export const blockBodyQuery = (blockType: BlockType, blockId: string) =>
  read(qk.blockBody(blockType, blockId), ({ signal }) =>
    blocksService.getBody(blockType, blockId, { signal }).then((d) => d.body),
  );

export const blockScriptQuery = (blockType: BlockType, blockId: string) =>
  read(qk.blockScript(blockType, blockId), ({ signal }) =>
    blocksService.getScript(blockType, blockId, { signal }).then((d) => d.script),
  );
