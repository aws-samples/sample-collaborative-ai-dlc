import { agentsSettingsQuery } from '@/lib/settingsQueries';
import { useSettingsQuery } from './useSettingsQuery';

export function useAgentSettings({ enabled = true }: { enabled?: boolean } = {}) {
  return useSettingsQuery(agentsSettingsQuery(), { enabled });
}
