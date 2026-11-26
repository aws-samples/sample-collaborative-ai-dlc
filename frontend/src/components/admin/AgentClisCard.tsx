// Agent CLIs card — platform-wide enable/disable switch per agent CLI.
//
// A disabled CLI is not offered for new intents (compose page), DRAFT compose
// or discussion assists, or as a space's recommended CLI; the backend rejects
// selecting it with `agent_cli_disabled`. Intents that already pinned a CLI keep
// running on it. At least one CLI must stay enabled.

import { Terminal } from 'lucide-react';
import { Switch } from '@/components/ui/switch';
import { Disclosure } from '@/components/ui/disclosure';
import type { AgentCli } from '@/services/projects';
import { AGENT_CLIS, AGENT_CLI_METADATA } from '@/lib/agentCli';
import { ConfigStatusBadge } from '@/components/settings/ConfigStatusBadge';

export const normalizeDisabledClis = (value: readonly AgentCli[] | undefined): AgentCli[] =>
  AGENT_CLIS.filter((cli) => value?.includes(cli));

export const sameCliSet = (a: readonly AgentCli[], b: readonly AgentCli[]) =>
  a.length === b.length && a.every((cli) => b.includes(cli));

interface Props {
  disabled: readonly AgentCli[];
  onChange: (disabled: AgentCli[]) => void;
  busy?: boolean;
}

export function AgentClisCard({ disabled, onChange, busy = false }: Props) {
  const enabledCount = AGENT_CLIS.length - disabled.length;

  const toggle = (cli: AgentCli, enabled: boolean) =>
    onChange(
      enabled
        ? disabled.filter((c) => c !== cli)
        : disabled.includes(cli)
          ? [...disabled]
          : [...disabled, cli],
    );

  return (
    <Disclosure
      variant="card"
      icon={<Terminal />}
      title="Agent CLIs"
      headingLevel={2}
      // Only a restricted set is worth a word; all enabled is the default.
      status={
        enabledCount < AGENT_CLIS.length ? (
          <ConfigStatusBadge
            ok={enabledCount > 0}
            okLabel={`${enabledCount} of ${AGENT_CLIS.length} enabled`}
            notOkLabel="None enabled"
            notOkTone="warning"
          />
        ) : undefined
      }
      description="Choose which agent CLIs users can select for new intents across the platform."
    >
      <div className="space-y-4">
        <div className="space-y-3">
          {AGENT_CLIS.map((cli) => {
            const enabled = !disabled.includes(cli);
            const isLastEnabled = enabled && enabledCount === 1;
            const id = `agent-cli-enabled-${cli}`;
            return (
              <div key={cli} className="flex items-start justify-between gap-4">
                <div className="space-y-1">
                  <label htmlFor={id} className="text-xs font-medium">
                    {AGENT_CLI_METADATA[cli].label}
                  </label>
                  <p className="text-2xs text-muted-foreground">
                    {AGENT_CLI_METADATA[cli].description}
                    {isLastEnabled ? ' — at least one CLI must stay enabled.' : ''}
                  </p>
                </div>
                <Switch
                  id={id}
                  checked={enabled}
                  disabled={busy || isLastEnabled}
                  onCheckedChange={(checked) => toggle(cli, checked)}
                />
              </div>
            );
          })}
        </div>
        <p className="text-2xs text-muted-foreground">
          Disabled CLIs can&apos;t be selected when starting or composing an intent, or as a
          space&apos;s recommended CLI. Intents that already started keep their CLI.
        </p>
      </div>
    </Disclosure>
  );
}
