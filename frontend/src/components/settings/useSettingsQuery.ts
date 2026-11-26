import { useCallback } from 'react';
import {
  useQuery,
  useQueryClient,
  type UseQueryOptions,
  type QueryKey,
} from '@tanstack/react-query';

export function useSettingsQuery<T, K extends QueryKey>(
  options: UseQueryOptions<T, Error, T, K>,
  { enabled = true } = {},
) {
  const client = useQueryClient();
  const query = useQuery({ ...options, enabled });
  const { refetch } = query;
  const reload = useCallback(async () => (await refetch({ cancelRefetch: false })).data, [refetch]);
  const setData = (updater: (previous: T) => T) => {
    void client.cancelQueries({ queryKey: options.queryKey, exact: true });
    client.setQueryData<T>(options.queryKey, (previous) =>
      previous === undefined ? previous : updater(previous),
    );
  };
  return {
    data: query.data,
    loading: enabled && query.isPending,
    error: query.error,
    refreshing: query.isFetching && !query.isPending,
    reload,
    setData,
  };
}
