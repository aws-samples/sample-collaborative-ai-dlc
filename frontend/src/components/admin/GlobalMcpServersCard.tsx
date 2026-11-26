// Platform-wide custom MCP servers card (Admin › Agents). The tab passes the
// loaded settings in and gets the re-read record back after a save, so this
// card never fetches on its own. The editor + validation live in
// CustomMcpServersSection; these servers are merged UNDER each project's own
// set at intent create.

import { useState } from 'react';
import { Plug } from 'lucide-react';
import { agentsService, type AgentSettings } from '@/services/agents';
import { Disclosure } from '@/components/ui/disclosure';
import {
  CustomMcpServersSection,
  countMcpServers,
  mcpServersSummary,
} from '@/components/settings/CustomMcpServersSection';
import { NESTED_DISCLOSURE_CLASS } from './AgentToggleCard';

interface Props {
  settings: AgentSettings;
  onSettingsChange: (settings: AgentSettings) => void;
  defaultOpen?: boolean;
}

export function GlobalMcpServersCard({ settings, onSettingsChange, defaultOpen = false }: Props) {
  const [value, setValue] = useState(settings.customMcpServers ?? '{}');
  const gatewayOnly = settings.runtimeMcpCredentials === 'gateway_only';

  const reread = async () => {
    const fresh = await agentsService.getSettings();
    setValue(fresh.customMcpServers ?? '{}');
    onSettingsChange(fresh);
  };

  const save = async (next: string) => {
    await agentsService.updateSettings({ customMcpServers: next });
    await reread();
  };

  const saveSecrets = async (secrets: Record<string, string>) => {
    await agentsService.updateSettings({ mcpSecrets: secrets });
    await reread();
  };

  return (
    <Disclosure
      variant="card"
      icon={<Plug />}
      title="MCP servers"
      headingLevel={3}
      summary={mcpServersSummary(countMcpServers(settings.customMcpServers))}
      description="Custom MCP servers injected into every agent session across all spaces. A space's own servers are merged on top (space wins when names collide)."
      defaultOpen={defaultOpen}
      className={NESTED_DISCLOSURE_CLASS}
    >
      <CustomMcpServersSection
        value={value}
        onChange={setValue}
        onSave={save}
        canEdit={true}
        embedded
        description=""
        mcpSecretsSet={settings.mcpSecretsSet ?? {}}
        onSaveSecrets={saveSecrets}
        gatewayOnly={gatewayOnly}
      />
    </Disclosure>
  );
}
