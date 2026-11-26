import { useCallback, useEffect, useRef, useState } from 'react';
import { Code, Copy, ExternalLink, Plus, Shield, ShieldCheck } from 'lucide-react';
import { agentsService, type AgentSettings, type SandboxSettings } from '@/services/agents';
import { useAgentSettings } from '@/components/settings/useAgentSettings';
import { useUnsavedChangesGuard } from '@/components/UnsavedChangesGuard';
import { ApiError } from '@/services/api';
import { bedrockGatewayHost } from '@/lib/bedrockGateway';
import { cn } from '@/lib/utils';
import { SettingsCard } from '@/components/settings/SettingsCard';
import { ConfigStatusBadge } from '@/components/settings/ConfigStatusBadge';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Disclosure } from '@/components/ui/disclosure';
import { Switch } from '@/components/ui/switch';
import { Skeleton } from '@/components/ui/skeleton';
import { Textarea } from '@/components/ui/textarea';

// With a Bedrock gateway, a Claude Code run that uses a key calls only the gateway.
const harnessDomains = (region: string, gatewayHost: string | null) => [
  {
    name: 'Kiro',
    domains: ['*.kiro.dev', 'q.us-east-1.amazonaws.com', 'codewhisperer.us-east-1.amazonaws.com'],
  },
  {
    name: 'Claude Code',
    domains: [`bedrock-runtime.${region}.amazonaws.com`, `bedrock.${region}.amazonaws.com`],
  },
  ...(gatewayHost ? [{ name: 'Claude Code with a gateway key', domains: [gatewayHost] }] : []),
  {
    name: 'OpenCode',
    domains: [
      `bedrock-runtime.${region}.amazonaws.com`,
      `bedrock.${region}.amazonaws.com`,
      'models.dev',
    ],
  },
  { name: 'Codex', domains: [`bedrock-mantle.${region}.api.aws`] },
];

const format = (config: Record<string, unknown>) => JSON.stringify(config, null, 2);
// SRT validation and storage may reorder object keys without changing the policy.
const comparableJson = (config: unknown) =>
  JSON.stringify(config, (_key, value: unknown) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(
          Object.entries(value).toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
        )
      : value,
  );
const parse = (text: string): Record<string, unknown> => {
  const result = JSON.parse(text);
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    throw new Error('Configuration must be a JSON object.');
  }
  return result;
};
const errorText = (error: unknown) => {
  if (error instanceof ApiError && Array.isArray(error.body?.issues)) {
    return error.body.issues
      .map((issue: { path: string; message: string }) => `${issue.path}: ${issue.message}`)
      .join('\n');
  }
  return error instanceof Error ? error.message : 'Could not save sandbox settings.';
};

// The three network settings administrators actually tune (docs: "Adding
// restrictions"); everything else stays in the JSON editor.
type DomainList = 'allowedDomains' | 'deniedDomains';
const networkOf = (config: Record<string, unknown> | null) =>
  config && typeof config.network === 'object' && config.network && !Array.isArray(config.network)
    ? (config.network as Record<string, unknown>)
    : {};
const domainsOf = (network: Record<string, unknown>, key: DomainList): string[] =>
  Array.isArray(network[key]) ? network[key].filter((d): d is string => typeof d === 'string') : [];
const parseDomains = (value: string) =>
  value
    .split(/[\n,]+/)
    .map((domain) => domain.trim())
    .filter(Boolean);

const UNAVAILABLE = 'Sandbox settings are unavailable. Deploy the updated backend.';
const editorTextOf = (sandbox: SandboxSettings) =>
  format(sandbox.draft ?? sandbox.applied?.settings ?? sandbox.defaultSettings);
const sameConfigText = (a: string, b: string) => {
  try {
    return comparableJson(parse(a)) === comparableJson(parse(b));
  } catch {
    return false;
  }
};

export function AgentSandboxingCard() {
  // The cached record renders in the first frame. A background refresh
  // replaces the editor only while it holds no unsaved edit.
  const agentSettings = useAgentSettings();
  const response = agentSettings.data;
  const [settings, setSettings] = useState<SandboxSettings | null>(() => response?.sandbox ?? null);
  const [text, setText] = useState(() => (response?.sandbox ? editorTextOf(response.sandbox) : ''));
  const [pending, setPending] = useState<string | null>(null);
  const [editorError, setEditorError] = useState<{ text: string; message: string } | null>(null);
  const [requestError, setRequestError] = useState('');
  const [conflict, setConflict] = useState(false);
  const [bedrockRegion, setBedrockRegion] = useState<string | null>(
    () => response?.bedrockRegion ?? null,
  );
  const [gatewayHost, setGatewayHost] = useState<string | null>(() =>
    bedrockGatewayHost(response?.bedrockGatewayUrl),
  );
  const [helpOpen, setHelpOpen] = useState(false);
  const [jsonOpen, setJsonOpen] = useState(false);
  // What is being typed in a domain field, before it is normalised into the JSON.
  const [domainDraft, setDomainDraft] = useState<Partial<Record<DomainList, string>>>({});
  const current = useRef(settings);
  const inFlight = useRef(false);
  const attemptedDraft = useRef<string | null>(null);
  const alive = useRef(true);
  const shown = useRef(response?.sandbox ? response : undefined);
  const unsaved = useRef(false);

  const loadError = settings
    ? ''
    : response && !response.sandbox
      ? UNAVAILABLE
      : response === undefined && agentSettings.error
        ? errorText(agentSettings.error)
        : '';
  const loading = !settings && !loadError;

  const show = useCallback((next: AgentSettings, { keepText }: { keepText: boolean }) => {
    const result = next.sandbox;
    if (!result) return;
    shown.current = next;
    current.current = result;
    setSettings(result);
    setBedrockRegion(next.bedrockRegion ?? null);
    setGatewayHost(bedrockGatewayHost(next.bedrockGatewayUrl));
    const fresh = editorTextOf(result);
    setText((previous) => (keepText && sameConfigText(previous, fresh) ? previous : fresh));
    setDomainDraft({});
    setEditorError(null);
    setConflict(false);
    attemptedDraft.current = null;
  }, []);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  useEffect(() => {
    if (!response?.sandbox || shown.current === response) return;
    if (current.current && (unsaved.current || inFlight.current)) return;
    show(response, { keepText: current.current !== null });
  }, [response, show]);

  // Explicit reload (after a conflict): the latest record wins over the edit.
  const load = async () => {
    setRequestError('');
    const next = await agentSettings.reload();
    if (!alive.current) return;
    if (!next) return;
    if (!next.sandbox) {
      setRequestError(UNAVAILABLE);
      return;
    }
    show(next, { keepText: false });
  };

  const save = useCallback(
    async (action: 'draft' | 'apply' | 'toggle', editorText = '') => {
      if (!current.current || inFlight.current || conflict) return;
      inFlight.current = true;
      setPending(action);
      setRequestError('');
      if (action !== 'toggle') attemptedDraft.current = editorText;
      try {
        const request = { expectedRevision: current.current.revision };
        const result = await agentsService.updateSandbox(
          action === 'toggle'
            ? { ...request, action, enabled: !current.current.enabled }
            : { ...request, action, config: editorText },
        );
        if (!alive.current) return;
        current.current = result;
        setSettings(result);
        if (action !== 'toggle') setEditorError(null);
      } catch (error) {
        if (!alive.current) return;
        if (error instanceof ApiError && error.status === 409) {
          setConflict(true);
          setRequestError(
            'Another administrator changed these settings. Copy your edits, then reload.',
          );
        } else if (action !== 'toggle' && error instanceof ApiError && error.status === 400) {
          setEditorError({ text: editorText, message: errorText(error) });
          setJsonOpen(true);
        } else {
          setRequestError(errorText(error));
        }
      } finally {
        inFlight.current = false;
        if (alive.current) setPending(null);
      }
    },
    [conflict],
  );

  let syntaxError = '';
  let parsed: Record<string, unknown> | null = null;
  try {
    parsed = parse(text);
  } catch (error) {
    syntaxError = errorText(error);
  }
  const appliedSettings = settings?.applied?.settings ?? settings?.defaultSettings;
  const parsedJson = comparableJson(parsed);
  const sameDraft = parsed !== null && parsedJson === comparableJson(settings?.draft);
  const sameApplied = parsed !== null && parsedJson === comparableJson(appliedSettings);
  const validationError = syntaxError || (editorError?.text === text ? editorError.message : '');
  const hasUnsavedEdit =
    settings !== null &&
    (Object.keys(domainDraft).length > 0 || !(sameDraft || (!settings.draft && sameApplied)));
  unsaved.current = hasUnsavedEdit;
  useUnsavedChangesGuard(hasUnsavedEdit, { guardSearchParams: ['tab', 'subtab'] });

  // Syntax is local. After typing pauses, the backend validates the SRT schema
  // and saves only valid configs. Serialize writes to preserve revision checks.
  useEffect(() => {
    if (
      !settings ||
      loading ||
      pending ||
      conflict ||
      syntaxError ||
      sameDraft ||
      (!settings.draft && sameApplied) ||
      attemptedDraft.current === text
    ) {
      return;
    }
    const timer = setTimeout(() => void save('draft', text), 800);
    return () => clearTimeout(timer);
  }, [text, settings, loading, pending, conflict, syntaxError, sameDraft, sameApplied, save]);

  const restore = () => {
    if (!appliedSettings) return;
    setText(format(appliedSettings));
    setDomainDraft({});
    setEditorError(null);
    attemptedDraft.current = null;
  };

  const network = networkOf(parsed);
  const strictAllowlist = network.strictAllowlist === true;
  const fieldsLocked = Boolean(syntaxError) || conflict;
  // The allow list only matters with the strict switch on; it stays visible
  // while it holds domains so nothing configured disappears.
  const showAllowedDomains = strictAllowlist || domainsOf(network, 'allowedDomains').length > 0;
  const applyReason = conflict
    ? 'Reload the settings before applying.'
    : validationError
      ? 'Fix the configuration to apply it.'
      : sameApplied
        ? settings?.applied
          ? 'No changes to apply. Changes apply to new runs.'
          : 'Nothing to apply yet. Changes apply to new runs.'
        : 'Changes apply to new runs. Running intents keep their settings.';
  const updateNetwork = (patch: Record<string, unknown>) => {
    if (!parsed) return;
    setText(format({ ...parsed, network: { ...network, ...patch } }));
  };

  const copyExample = async (example: string) => {
    try {
      await navigator.clipboard.writeText(example);
    } catch {
      setRequestError('Copy unavailable. Select the example and copy it manually.');
    }
  };

  const saveStatus =
    validationError || conflict
      ? 'Not saved'
      : pending === 'draft'
        ? 'Validating and saving…'
        : sameApplied
          ? settings?.applied
            ? 'Applied configuration'
            : 'Starter configuration'
          : sameDraft
            ? 'Draft autosaved · not applied'
            : 'Not saved yet';

  const domainField = (key: DomainList, label: string, hint: string) => {
    const id = `sandbox-${key}`;
    return (
      <div className="space-y-1.5">
        <label htmlFor={id} className="block text-xs font-medium">
          {label}
        </label>
        <Textarea
          id={id}
          aria-describedby={`${id}-hint`}
          rows={3}
          spellCheck={false}
          placeholder="One domain per line"
          className="min-h-0 font-mono text-xs leading-5"
          value={domainDraft[key] ?? domainsOf(network, key).join('\n')}
          disabled={fieldsLocked}
          onChange={(event) => {
            setDomainDraft((draft) => ({ ...draft, [key]: event.target.value }));
            updateNetwork({ [key]: parseDomains(event.target.value) });
          }}
          onBlur={() => setDomainDraft((draft) => ({ ...draft, [key]: undefined }))}
        />
        <p id={`${id}-hint`} className="text-2xs text-muted-foreground">
          {hint}
        </p>
      </div>
    );
  };

  return (
    <SettingsCard
      icon={settings?.enabled ? <ShieldCheck /> : <Shield />}
      title="Agent sandboxing"
      badge={
        <>
          <Badge
            variant="secondary"
            size="sm"
            title="Sandbox Runtime is a beta research preview. Behavior and configuration may change."
          >
            Beta
          </Badge>
          {settings && (
            <ConfigStatusBadge
              status={settings.enabled ? 'configured' : 'none'}
              label={settings.enabled ? 'Active' : 'Inactive'}
            />
          )}
        </>
      }
      description={
        <>
          Uses{' '}
          <a
            className="underline underline-offset-2"
            href="https://github.com/anthropics/sandbox-runtime"
            target="_blank"
            rel="noopener noreferrer"
          >
            Sandbox Runtime (SRT)
          </a>{' '}
          to run agent harnesses and their commands in a sandbox with configurable file and network
          restrictions.
        </>
      }
    >
      {loading ? (
        <Skeleton label="Loading sandbox settings" className="h-40 w-full" />
      ) : (
        <div className="space-y-5">
          {settings && (
            <>
              <div className="flex items-start justify-between gap-4">
                <div>
                  <label htmlFor="sandbox-enabled" className="text-xs font-medium">
                    Enable sandboxing for new runs
                  </label>
                  <p className="mt-1 text-2xs text-muted-foreground">
                    {settings.applied
                      ? 'Uses the applied configuration. Draft edits do not change it.'
                      : 'Uses the starter configuration until you apply changes.'}
                  </p>
                </div>
                <Switch
                  id="sandbox-enabled"
                  checked={settings.enabled}
                  disabled={Boolean(pending) || conflict}
                  onCheckedChange={() => void save('toggle')}
                />
              </div>

              {!settings.enabled ? (
                <p className="text-2xs text-muted-foreground">
                  Turn on sandboxing to configure network restrictions.
                </p>
              ) : (
                <section aria-labelledby="sandbox-network-heading" className="space-y-4">
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <h4 id="sandbox-network-heading" className="text-xs font-semibold">
                      Network restrictions
                    </h4>
                    {fieldsLocked && !conflict && (
                      <p className="text-2xs text-muted-foreground">
                        Fix the JSON to edit these fields.
                      </p>
                    )}
                  </div>
                  <div className="flex items-start justify-between gap-4">
                    <div>
                      <label htmlFor="sandbox-strict" className="text-xs font-medium">
                        Only allow the domains listed below
                      </label>
                      <p className="mt-1 text-2xs text-muted-foreground">
                        {strictAllowlist
                          ? 'Every other destination is blocked, including model providers — list them under Allowed domains.'
                          : 'Agents can reach any destination except the denied domains.'}
                      </p>
                    </div>
                    <Switch
                      id="sandbox-strict"
                      checked={strictAllowlist}
                      disabled={fieldsLocked}
                      onCheckedChange={(checked) => updateNetwork({ strictAllowlist: checked })}
                    />
                  </div>
                  <div className={cn('grid gap-4', showAllowedDomains && 'sm:grid-cols-2')}>
                    {showAllowedDomains &&
                      domainField(
                        'allowedDomains',
                        'Allowed domains',
                        strictAllowlist
                          ? 'Model providers, package registries and the services your tools call.'
                          : 'Kept for when the switch above is turned on.',
                      )}
                    {domainField(
                      'deniedDomains',
                      'Denied domains',
                      'Always blocked, even when listed as allowed.',
                    )}
                  </div>
                  <Disclosure
                    variant="inline"
                    title="Network access help"
                    open={helpOpen}
                    onOpenChange={setHelpOpen}
                    className="block"
                  >
                    <div className="space-y-3 text-xs text-muted-foreground">
                      <p>
                        With the switch on, each harness needs its model provider in Allowed
                        domains. Add the ones you use.
                      </p>
                      <div className="grid min-w-0 gap-3 md:grid-cols-2">
                        {harnessDomains(bedrockRegion ?? '<bedrock_region>', gatewayHost).map(
                          ({ name, domains }) => {
                            const example = `"allowedDomains": ${JSON.stringify(domains, null, 2)}`;
                            const allowed = domainsOf(network, 'allowedDomains');
                            const missing = domains.filter((domain) => !allowed.includes(domain));
                            const needsRegion = domains.some((domain) =>
                              domain.includes('<bedrock_region>'),
                            );
                            return (
                              <div key={name} className="min-w-0 overflow-hidden rounded-md border">
                                <div className="flex items-center justify-between gap-2 border-b bg-muted/30 px-3 py-1">
                                  <span className="font-medium text-foreground">{name}</span>
                                  {needsRegion ? (
                                    <Button
                                      type="button"
                                      variant="ghost"
                                      size="sm"
                                      aria-label={`Copy ${name} allowedDomains`}
                                      onClick={() => void copyExample(example)}
                                    >
                                      <Copy className="mr-1 h-3 w-3" aria-hidden="true" />
                                      Copy
                                    </Button>
                                  ) : (
                                    <Button
                                      type="button"
                                      variant="ghost"
                                      size="sm"
                                      aria-label={`Add ${name} domains to the allowed list`}
                                      disabled={fieldsLocked || missing.length === 0}
                                      onClick={() =>
                                        updateNetwork({ allowedDomains: [...allowed, ...missing] })
                                      }
                                    >
                                      <Plus className="mr-1 h-3 w-3" aria-hidden="true" />
                                      {missing.length === 0 ? 'Added' : 'Add to allowed'}
                                    </Button>
                                  )}
                                </div>
                                <pre className="whitespace-pre-wrap break-all p-3 font-mono text-2xs leading-5 text-foreground">
                                  <code className="select-text">{example}</code>
                                </pre>
                              </div>
                            );
                          },
                        )}
                      </div>
                      {!bedrockRegion && (
                        <p>
                          Replace <code>{'<bedrock_region>'}</code> with your inference region.
                        </p>
                      )}
                      <p>
                        Add any domains your agents need to access: package registries (e.g.{' '}
                        <code>registry.npmjs.org</code>, <code>pypi.org</code>,{' '}
                        <code>repo.maven.apache.org</code>, …), documentation sites (e.g.{' '}
                        <code>docs.aws.amazon.com</code>), APIs (e.g. <code>api.github.com</code>),
                        remote MCP servers (e.g. <code>aws-mcp.eu-central-1.api.aws</code>), …
                      </p>
                      <a
                        href="https://aws-samples.github.io/sample-collaborative-ai-dlc/using-the-platform/agent-sandboxing/#domains-for-each-harness"
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 underline underline-offset-2 hover:text-foreground"
                      >
                        Configuration guide and tested limitations{' '}
                        <ExternalLink className="h-3 w-3" aria-hidden="true" />
                      </a>
                    </div>
                  </Disclosure>
                </section>
              )}

              <Disclosure
                variant="section"
                title="Edit JSON"
                summary={jsonOpen ? undefined : saveStatus}
                description="File restrictions and every other SRT setting."
                open={jsonOpen}
                onOpenChange={setJsonOpen}
              >
                <div className="space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <label htmlFor="sandbox-config" className="text-xs font-medium">
                      Sandbox configuration · JSON
                    </label>
                    <a
                      href="https://github.com/anthropics/sandbox-runtime#configuration"
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 text-2xs text-muted-foreground underline underline-offset-2 hover:text-foreground"
                    >
                      SRT configuration reference{' '}
                      <ExternalLink className="h-3 w-3" aria-hidden="true" />
                    </a>
                  </div>
                  <div className="overflow-hidden rounded-lg border">
                    <div className="flex flex-wrap items-center justify-between gap-2 border-b bg-muted/30 px-2 py-1">
                      <span className="inline-flex items-center gap-2 text-xs text-muted-foreground">
                        <Code className="h-3.5 w-3.5" aria-hidden="true" />
                        SRT settings
                      </span>
                      <div className="flex gap-1">
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={sameApplied || Boolean(pending) || conflict}
                          onClick={restore}
                        >
                          {settings.applied ? 'Restore applied' : 'Restore starter'}
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={Boolean(syntaxError)}
                          onClick={() => parsed && setText(format(parsed))}
                        >
                          Format JSON
                        </Button>
                      </div>
                    </div>
                    <textarea
                      id="sandbox-config"
                      aria-describedby="sandbox-validation"
                      aria-invalid={Boolean(validationError)}
                      spellCheck={false}
                      className="block min-h-[280px] w-full resize-y bg-background p-4 font-mono text-xs leading-6 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                      value={text}
                      onChange={(event) => {
                        setDomainDraft({});
                        setText(event.target.value);
                      }}
                    />
                    <div className="flex flex-wrap justify-between gap-2 border-t bg-muted/20 px-3 py-2 text-2xs">
                      <span
                        id="sandbox-validation"
                        className={
                          validationError
                            ? 'whitespace-pre-wrap text-destructive'
                            : 'text-muted-foreground'
                        }
                      >
                        {validationError ||
                          (sameDraft || sameApplied
                            ? 'SRT configuration is valid'
                            : 'JSON syntax is valid')}
                      </span>
                      <span role="status" className="text-muted-foreground">
                        {saveStatus}
                      </span>
                    </div>
                  </div>
                </div>
              </Disclosure>

              <div className="flex flex-wrap items-center justify-between gap-3">
                <p id="sandbox-apply-reason" className="text-2xs text-muted-foreground">
                  {applyReason}
                </p>
                <Button
                  size="sm"
                  disabled={Boolean(validationError) || sameApplied || Boolean(pending) || conflict}
                  aria-describedby="sandbox-apply-reason"
                  onClick={() => void save('apply', text)}
                >
                  {pending === 'apply' ? 'Applying…' : 'Apply configuration'}
                </Button>
              </div>
            </>
          )}
          {(requestError || loadError) && (
            <div role="alert" className="space-y-2 text-xs text-destructive">
              <p>{requestError || loadError}</p>
              {(conflict || !settings) && (
                <Button variant="outline" size="sm" onClick={() => void load()}>
                  Reload settings
                </Button>
              )}
            </div>
          )}
        </div>
      )}
    </SettingsCard>
  );
}
