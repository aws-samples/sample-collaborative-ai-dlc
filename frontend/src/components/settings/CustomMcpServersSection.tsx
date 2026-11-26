// Editor for a project's / the platform's custom MCP servers — a JSON object
// keyed by server name (our author format; the runtime transforms it per CLI).
// Parent owns the raw-string state; this component validates JSON locally and
// renders field-level `issues` returned by the API (see lambda/shared/mcp-validator.js).

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Textarea } from '@/components/ui/textarea';
import { Button } from '@/components/ui/button';
import { Disclosure } from '@/components/ui/disclosure';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  Plug,
  AlertCircle,
  CheckCircle2,
  ExternalLink,
  Plus,
  Trash2,
  XCircle,
  Loader2,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { ApiError } from '@/services/api';
import { agentsService, type McpVerifyResult } from '@/services/agents';
import { SettingsCard } from '@/components/settings/SettingsCard';
import { SaveStatusButton, type SaveResult } from '@/components/settings/SaveStatusButton';
import { SecretField } from '@/components/settings/SecretField';

// Collect the distinct `${VAR}` refs in env/headers values of a parsed config.
// Mirrors lambda/shared/mcp-validator.js extractSecretRefs (env + headers only).
const REF_TOKEN = /\$\{([A-Za-z_][A-Za-z0-9_]{0,127})\}/g;
function parseSecretRefs(json: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json || '{}');
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return [];
  const refs = new Set<string>();
  const scan = (obj: unknown) => {
    if (!obj || typeof obj !== 'object') return;
    for (const v of Object.values(obj as Record<string, unknown>)) {
      if (typeof v === 'string') {
        for (const m of v.matchAll(REF_TOKEN)) refs.add(m[1]);
      }
    }
  };
  for (const server of Object.values(parsed as Record<string, unknown>)) {
    if (!server || typeof server !== 'object') continue;
    const s = server as Record<string, unknown>;
    scan(s.env);
    scan(s.headers);
  }
  return [...refs];
}

// Heuristic: does a config carry an INLINE literal that looks like a secret (a
// long, high-entropy string in an env/headers value that is NOT a `${VAR}` ref)?
// Drives the migration warning (§7) — not a hard error.
const looksSecretLike = (v: string) =>
  !v.includes('${') && v.length >= 20 && /[A-Za-z]/.test(v) && /[0-9\-_]/.test(v);
function hasInlineSecretLikeValue(json: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json || '{}');
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  const scan = (obj: unknown): boolean => {
    if (!obj || typeof obj !== 'object') return false;
    return Object.values(obj as Record<string, unknown>).some(
      (v) => typeof v === 'string' && looksSecretLike(v),
    );
  };
  return Object.values(parsed as Record<string, unknown>).some((server) => {
    if (!server || typeof server !== 'object') return false;
    const s = server as Record<string, unknown>;
    return scan(s.env) || scan(s.headers);
  });
}

interface ValidationIssue {
  path: string;
  message: string;
}

// ---- Structured view of the config ------------------------------------------
// The JSON object keyed by server name is the stored format; the list editor
// edits a row per server and keeps every key it does not render (env, headers,
// anything future) untouched inside `config`.

type ServerConfig = Record<string, unknown>;
export interface ServerRow {
  name: string;
  config: ServerConfig;
}
type ServerKind = 'local' | 'http' | 'sse';

const isRecord = (v: unknown): v is ServerConfig =>
  Boolean(v) && typeof v === 'object' && !Array.isArray(v);

export function parseServerRows(json: string): ServerRow[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json || '{}');
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const rows: ServerRow[] = [];
  for (const [name, config] of Object.entries(parsed)) {
    if (!isRecord(config)) return null;
    rows.push({ name, config });
  }
  return rows;
}

export function serializeServerRows(rows: ServerRow[]): string {
  if (rows.length === 0) return '{}';
  return JSON.stringify(Object.fromEntries(rows.map((row) => [row.name, row.config])), null, 2);
}

const serverKind = (config: ServerConfig): ServerKind => {
  if (typeof config.url === 'string' || config.type === 'http' || config.type === 'sse') {
    return config.type === 'sse' ? 'sse' : 'http';
  }
  return 'local';
};

const KIND_LABELS: Record<ServerKind, string> = {
  local: 'Local command',
  http: 'Remote (HTTP)',
  sse: 'Remote (SSE)',
};

// Arguments are typed as one line; quotes group a value that contains spaces.
const ARG_TOKEN = /"([^"]*)"|'([^']*)'|(\S+)/g;
export function parseArgs(text: string): string[] {
  const args: string[] = [];
  for (const match of text.matchAll(ARG_TOKEN)) {
    args.push(match[1] ?? match[2] ?? match[3] ?? '');
  }
  return args;
}
export function formatArgs(args: unknown): string {
  if (!Array.isArray(args)) return '';
  return args
    .map((arg) => {
      const text = String(arg);
      return /\s/.test(text) ? `"${text}"` : text;
    })
    .join(' ');
}

const withKind = (config: ServerConfig, kind: ServerKind): ServerConfig => {
  const next: ServerConfig = { ...config };
  if (kind === 'local') {
    delete next.url;
    delete next.type;
    if (typeof next.command !== 'string') next.command = '';
    if (!Array.isArray(next.args)) next.args = [];
  } else {
    delete next.command;
    delete next.args;
    next.type = kind;
    if (typeof next.url !== 'string') next.url = '';
  }
  return next;
};

// Environment variables and headers are edited as text; the row says they exist.
const extraKeysSummary = (config: ServerConfig): string | null => {
  const env = isRecord(config.env) && Object.keys(config.env).length > 0;
  const headers = isRecord(config.headers) && Object.keys(config.headers).length > 0;
  if (env && headers) return 'Has environment variables and headers';
  if (env) return 'Has environment variables';
  return headers ? 'Has headers' : null;
};

function Field({ caption, children }: { caption: string; children: ReactNode }) {
  return (
    <div className="min-w-0 space-y-1">
      <span aria-hidden="true" className="block text-2xs text-muted-foreground">
        {caption}
      </span>
      {children}
    </div>
  );
}

const duplicateName = (rows: ServerRow[]): string | null => {
  const seen = new Set<string>();
  for (const row of rows) {
    if (seen.has(row.name)) return row.name;
    seen.add(row.name);
  }
  return null;
};

const newServerName = (rows: ServerRow[]) => {
  const taken = new Set(rows.map((row) => row.name));
  let index = rows.length + 1;
  while (taken.has(`server-${index}`)) index += 1;
  return `server-${index}`;
};

export function countMcpServers(json: string | undefined): number | null {
  if (!json) return 0;
  try {
    const parsed: unknown = JSON.parse(json);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return Object.keys(parsed).length;
  } catch {
    return null;
  }
}

export function mcpServersSummary(count: number | null): string {
  if (count === null) return 'Unreadable';
  if (count === 0) return 'None';
  return count === 1 ? '1 server' : `${count} servers`;
}

interface Props {
  /** Current value (raw JSON string). Parent owns state. */
  value: string;
  onChange: (next: string) => void;
  /** Persists the value. Throws on failure. */
  onSave: (value: string) => Promise<void>;
  /** True when the user may edit (project owner, or platform admin). */
  canEdit: boolean;
  /** One-line description under the title. */
  description: string;
  /** Card title. Defaults to "MCP servers". */
  title?: string;
  /** Render the editor body only; the parent supplies the card/disclosure shell. */
  embedded?: boolean;
  /** Last persisted value; when given, Save stays disabled until the config or a secret changed. */
  savedValue?: string;
  /** Names of servers already provided globally (shown for reference; a project
   *  entry with the same name overrides the global one). Omit at the global tier. */
  globalServerNames?: string[];
  /** Project id when this is a project-scoped editor; omitted at the global tier
   *  (the backend authorizes from the caller's identity + this id). */
  projectId?: string;
  /** Set-state per stored secret `${VAR}` name (true = a value is in SSM). */
  mcpSecretsSet?: Record<string, boolean>;
  /** Persist a batch of secret values ({ VAR: value }); empty value clears. The
   *  parent maps this to the tier's secret endpoint and refreshes set-state. */
  onSaveSecrets?: (secrets: Record<string, string>) => Promise<void>;
  /** The `${VAR}` refs used by each platform-global server, keyed by server name.
   *  Used at the PROJECT tier to compute survivors (a global server this project
   *  overrides by name does NOT survive) and run the same cross-tier collision
   *  check the backend does. Omit at the global tier. */
  globalServerSecretRefs?: Record<string, string[]>;
  /** The deployment serves custom MCP servers only as AgentCore Gateway targets
   *  (runtime_mcp_credentials = gateway_only): saving servers is refused by the
   *  API, whose error the editor shows. */
  gatewayOnly?: boolean;
}

const PLACEHOLDER =
  '{"my-tool":{"command":"npx","args":["-y","my-mcp-server"],"env":{"API_KEY":"..."}}}';

export function CustomMcpServersSection({
  value,
  onChange,
  onSave,
  canEdit,
  description,
  title = 'MCP servers',
  embedded = false,
  savedValue,
  globalServerNames,
  projectId,
  mcpSecretsSet = {},
  onSaveSecrets,
  globalServerSecretRefs = {},
  gatewayOnly = false,
}: Props) {
  const [saving, setSaving] = useState(false);
  const [result, setResult] = useState<SaveResult>(null);
  const [error, setError] = useState('');
  const [issues, setIssues] = useState<ValidationIssue[]>([]);
  const [verifying, setVerifying] = useState(false);
  const [verifyResults, setVerifyResults] = useState<Record<string, McpVerifyResult> | null>(null);
  const [verifyError, setVerifyError] = useState('');
  // Just-typed secret values, keyed by `${VAR}` name. Written on Save (or via the
  // per-field Save action) and passed to verify as `unsavedSecrets` so a user can
  // Test before saving. Never populated from any server response.
  const [secretDrafts, setSecretDrafts] = useState<Record<string, string>>({});
  const [savingSecrets, setSavingSecrets] = useState(false);

  // The list is the primary editor; the JSON text sits behind "Edit as text".
  // Rows are local state so a transient duplicate name while typing never
  // collapses two servers in the serialized object. External value changes
  // (load, text edits) re-derive the rows.
  const [rows, setRows] = useState<ServerRow[] | null>(() => parseServerRows(value));
  const lastEmitted = useRef(value);
  useEffect(() => {
    if (value === lastEmitted.current) return;
    lastEmitted.current = value;
    setRows(parseServerRows(value));
  }, [value]);
  const [textOpen, setTextOpen] = useState(false);
  const textOnly = rows === null;
  const duplicate = rows ? duplicateName(rows) : null;

  const emitRows = (next: ServerRow[]) => {
    setRows(next);
    const serialized = serializeServerRows(next);
    lastEmitted.current = serialized;
    onChange(serialized);
    clearErrors();
  };
  const patchRow = (index: number, patch: Partial<ServerRow>) =>
    rows && emitRows(rows.map((row, i) => (i === index ? { ...row, ...patch } : row)));
  const patchConfig = (index: number, patch: ServerConfig) =>
    rows && patchRow(index, { config: { ...rows[index].config, ...patch } });

  // Distinct `${VAR}` refs detected in the current config text.
  const secretRefs = useMemo(() => parseSecretRefs(value), [value]);
  const showMigrationWarning = useMemo(() => hasInlineSecretLikeValue(value), [value]);

  // Client-side cross-tier collision check (project tier). Mirrors the backend:
  // compute SURVIVING global servers (those this project does NOT override by
  // name), then flag a `${VAR}` used by BOTH a surviving global server and this
  // config. A same-name override is correctly NOT a collision (the overridden
  // global server doesn't survive). Fast feedback; the backend re-checks.
  const collidingRef = useMemo(() => {
    const globalNames = Object.keys(globalServerSecretRefs);
    if (!globalNames.length || !secretRefs.length) return null;
    let projectServerNames: string[] = [];
    try {
      const parsed = JSON.parse(value || '{}');
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        projectServerNames = Object.keys(parsed);
      }
    } catch {
      return null; // invalid JSON — the save-path validator surfaces it
    }
    const overridden = new Set(projectServerNames);
    const survivingGlobalRefs = new Set<string>();
    for (const [serverName, refs] of Object.entries(globalServerSecretRefs)) {
      if (overridden.has(serverName)) continue; // overridden → does not survive
      for (const r of refs) survivingGlobalRefs.add(r);
    }
    return secretRefs.find((v) => survivingGlobalRefs.has(v)) ?? null;
  }, [secretRefs, globalServerSecretRefs, value]);

  const clearErrors = () => {
    setError('');
    setIssues([]);
    setVerifyResults(null);
    setVerifyError('');
  };

  const handleVerify = async () => {
    setError('');
    setIssues([]);
    setVerifyResults(null);
    setVerifyError('');
    try {
      JSON.parse(value || '{}');
    } catch {
      setVerifyError('Must be a valid JSON object');
      return;
    }
    setVerifying(true);
    try {
      const unsaved = Object.fromEntries(Object.entries(secretDrafts).filter(([, v]) => v !== ''));
      const resp = await agentsService.verifyMcpServers(value || '{}', projectId, unsaved);
      if (resp.results) {
        setVerifyResults(resp.results);
      } else {
        if (Array.isArray(resp.issues)) setIssues(resp.issues as ValidationIssue[]);
        setVerifyError(resp.error || 'Verification failed');
      }
    } catch (err) {
      if (err instanceof ApiError && Array.isArray(err.body?.issues)) {
        setIssues(err.body.issues as ValidationIssue[]);
        setVerifyError(
          (typeof err.body?.error === 'string' && err.body.error) || 'Invalid MCP configuration',
        );
      } else {
        setVerifyError(err instanceof Error ? err.message : 'Verification failed');
      }
    } finally {
      setVerifying(false);
    }
  };

  const handleSave = async () => {
    clearErrors();
    setResult(null);
    try {
      JSON.parse(value || '{}');
    } catch {
      setError('Must be a valid JSON object');
      setResult('error');
      return;
    }
    if (duplicate) {
      setError(`Two servers are named "${duplicate}". Give each server a unique name.`);
      setResult('error');
      return;
    }
    if (collidingRef) {
      setError(
        `\${${collidingRef}} is already used by a platform-wide server — rename your variable, ` +
          `or override that server by name.`,
      );
      setResult('error');
      return;
    }
    setSaving(true);
    try {
      await onSave(value);
      // Persist any typed secret values alongside the config (only non-empty).
      const toWrite = Object.fromEntries(Object.entries(secretDrafts).filter(([, v]) => v !== ''));
      if (onSaveSecrets && Object.keys(toWrite).length) {
        await onSaveSecrets(toWrite);
        setSecretDrafts({});
      }
      setResult('saved');
      setTimeout(() => setResult((prev) => (prev === 'saved' ? null : prev)), 4000);
    } catch (err) {
      if (err instanceof ApiError && Array.isArray(err.body?.issues)) {
        setIssues(err.body.issues as ValidationIssue[]);
        setError(
          (typeof err.body?.error === 'string' && err.body.error) ||
            'Invalid MCP servers configuration',
        );
      } else {
        setError(err instanceof Error ? err.message : 'Failed to save MCP servers');
      }
      setResult('error');
    } finally {
      setSaving(false);
    }
  };

  // Clear a single secret immediately (per-field Clear action).
  const handleClearSecret = async (varName: string) => {
    if (!onSaveSecrets) return;
    setSavingSecrets(true);
    try {
      await onSaveSecrets({ [varName]: '' });
      setSecretDrafts((prev) => {
        const next = { ...prev };
        delete next[varName];
        return next;
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to clear secret');
    } finally {
      setSavingSecrets(false);
    }
  };

  const hasErrors = !!error || issues.length > 0;
  const mcpDirty =
    savedValue === undefined ||
    value !== savedValue ||
    Object.values(secretDrafts).some((draft) => draft !== '');

  // At the project tier (globalServerNames provided) append the merge note with
  // the inline list of globally-provided servers. At the global tier the prop is
  // omitted, so just the base description shows.
  const fullDescription = globalServerNames ? (
    <>
      {description} Merged with the platform-wide servers
      {globalServerNames.length > 0 ? (
        <>
          {' ('}
          {globalServerNames.map((name, i) => (
            <span key={name}>
              {i > 0 && ', '}
              <code className="bg-muted px-1 rounded">{name}</code>
            </span>
          ))}
          {')'}
        </>
      ) : null}
      . When names collide, the space entry wins.
    </>
  ) : (
    description
  );

  const body = (
    <div className="space-y-3">
      {gatewayOnly && (
        <p className="text-[11px] text-muted-foreground flex items-start gap-1" role="note">
          <AlertCircle className="h-3 w-3 shrink-0 mt-0.5" />
          <span>
            This deployment serves custom MCP servers only through the AgentCore Gateway. Servers
            cannot be added here; a platform administrator adds them as Gateway targets. Existing
            entries can be removed.
          </span>
        </p>
      )}
      {textOnly ? (
        <p className="flex items-start gap-1 text-xs text-destructive" role="alert">
          <XCircle className="mt-0.5 h-3 w-3 shrink-0" />
          <span>The text below is not a valid JSON object. Fix it to edit servers as a list.</span>
        </p>
      ) : (
        <div className="space-y-2">
          {rows.length === 0 ? (
            <p className="text-xs text-muted-foreground">No servers yet.</p>
          ) : (
            <ul aria-label="MCP servers" className="divide-y rounded-md border">
              {rows.map((row, index) => {
                const kind = serverKind(row.config);
                const position = index + 1;
                const extras = extraKeysSummary(row.config);
                return (
                  <li key={index} className="space-y-2 p-3">
                    <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_auto_auto]">
                      <Field caption="Name">
                        <Input
                          aria-label={`Server ${position} name`}
                          value={row.name}
                          placeholder="my-tool"
                          spellCheck={false}
                          disabled={!canEdit || saving}
                          aria-invalid={duplicate === row.name || undefined}
                          onChange={(e) => patchRow(index, { name: e.target.value })}
                          className="h-8 text-xs"
                        />
                      </Field>
                      <Field caption="Type">
                        <Select
                          value={kind}
                          onValueChange={(next) =>
                            patchRow(index, { config: withKind(row.config, next as ServerKind) })
                          }
                          disabled={!canEdit || saving}
                        >
                          <SelectTrigger
                            aria-label={`Server ${position} type`}
                            className="h-8 w-full text-xs sm:w-40"
                          >
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            {(Object.keys(KIND_LABELS) as ServerKind[]).map((option) => (
                              <SelectItem key={option} value={option}>
                                {KIND_LABELS[option]}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </Field>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="h-8 w-8 justify-self-end self-end text-muted-foreground hover:text-destructive"
                        aria-label={`Remove ${row.name || `server ${position}`}`}
                        disabled={!canEdit || saving}
                        onClick={() => emitRows(rows.filter((_, i) => i !== index))}
                      >
                        <Trash2 aria-hidden="true" className="h-3.5 w-3.5" />
                      </Button>
                    </div>
                    {kind === 'local' ? (
                      <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
                        <Field caption="Command">
                          <Input
                            aria-label={`Server ${position} command`}
                            value={typeof row.config.command === 'string' ? row.config.command : ''}
                            placeholder="npx"
                            spellCheck={false}
                            disabled={!canEdit || saving}
                            onChange={(e) => patchConfig(index, { command: e.target.value })}
                            className="h-8 font-mono text-xs"
                          />
                        </Field>
                        <Field caption="Arguments">
                          <Input
                            aria-label={`Server ${position} arguments`}
                            defaultValue={formatArgs(row.config.args)}
                            key={`${index}-${formatArgs(row.config.args)}`}
                            placeholder="-y my-mcp-server"
                            spellCheck={false}
                            disabled={!canEdit || saving}
                            onBlur={(e) => {
                              const next = parseArgs(e.target.value);
                              if (formatArgs(next) !== formatArgs(row.config.args))
                                patchConfig(index, { args: next });
                            }}
                            className="h-8 font-mono text-xs"
                          />
                        </Field>
                      </div>
                    ) : (
                      <Field caption="URL">
                        <Input
                          aria-label={`Server ${position} URL`}
                          type="url"
                          value={typeof row.config.url === 'string' ? row.config.url : ''}
                          placeholder="https://mcp.example.com/sse"
                          spellCheck={false}
                          disabled={!canEdit || saving}
                          onChange={(e) => patchConfig(index, { url: e.target.value })}
                          className="h-8 font-mono text-xs"
                        />
                      </Field>
                    )}
                    {extras && (
                      <p className="text-2xs text-muted-foreground">
                        {extras} — edit them as text below.
                      </p>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
          {duplicate && (
            <p className="flex items-start gap-1 text-xs text-destructive" role="alert">
              <XCircle className="mt-0.5 h-3 w-3 shrink-0" />
              <span>Two servers are named “{duplicate}”. Give each server a unique name.</span>
            </p>
          )}
          {canEdit && !gatewayOnly && (
            <Button
              type="button"
              variant="outline"
              size="xs"
              disabled={saving}
              onClick={() =>
                emitRows([
                  ...rows,
                  { name: newServerName(rows), config: { command: 'npx', args: [] } },
                ])
              }
            >
              <Plus aria-hidden="true" />
              Add server
            </Button>
          )}
        </div>
      )}
      <Disclosure
        variant="inline"
        title="Edit as text"
        open={textOpen || textOnly}
        onOpenChange={setTextOpen}
      >
        <Textarea
          aria-label="MCP servers JSON"
          value={value}
          onChange={(e) => {
            onChange(e.target.value);
            clearErrors();
          }}
          className={cn(
            'min-h-[120px] w-full resize-y font-mono text-xs sm:min-w-[32rem]',
            hasErrors && 'border-destructive focus-visible:ring-destructive',
          )}
          spellCheck={false}
          disabled={!canEdit || saving}
          placeholder={PLACEHOLDER}
        />
      </Disclosure>
      {issues.length > 0 && (
        <ul className="text-[11px] text-destructive space-y-0.5 pl-5 list-disc">
          {issues.map((issue, i) => (
            <li key={`${issue.path}-${i}`}>
              {issue.path && (
                <code className="font-mono text-2xs bg-destructive/10 px-1 rounded mr-1">
                  {issue.path}
                </code>
              )}
              {issue.message}
            </li>
          ))}
        </ul>
      )}
      {collidingRef && (
        <p className="text-[11px] text-destructive flex items-start gap-1">
          <XCircle className="h-3 w-3 shrink-0 mt-0.5" />
          <span>
            <code className="font-mono">${`{${collidingRef}}`}</code> is already used by a
            platform-wide server. Rename your variable, or override that server by name.
          </span>
        </p>
      )}
      {showMigrationWarning && (
        <p className="text-2xs text-warning-fg flex items-start gap-1">
          <AlertCircle className="h-3 w-3 shrink-0 mt-0.5" />
          <span>
            A value in <code>env</code>/<code>headers</code> looks like an inline secret. Replace it
            with a <code className="font-mono">{'${VAR}'}</code> reference and enter the value in
            the secret field below — inline secrets are stored in cleartext and readable by the
            agent.
          </span>
        </p>
      )}
      {canEdit && secretRefs.length > 0 && (
        <div className="space-y-2 rounded-md border bg-muted/20 p-3">
          <p className="text-[11px] font-medium text-foreground">
            Secret values for the <code className="font-mono">{'${VAR}'}</code> references above
          </p>
          {secretRefs.map((varName) => (
            <SecretField
              key={varName}
              id={`mcp-secret-${projectId ?? 'global'}-${varName}`}
              label={varName}
              isSet={!!mcpSecretsSet[varName]}
              value={secretDrafts[varName] ?? ''}
              onChange={(v) => setSecretDrafts((prev) => ({ ...prev, [varName]: v }))}
              emptyPlaceholder={`Enter the value for ${varName}`}
              onClear={onSaveSecrets ? () => handleClearSecret(varName) : undefined}
              clearing={savingSecrets}
              disabled={saving || savingSecrets}
            />
          ))}
          <p className="text-xs text-muted-foreground">
            Values are stored encrypted and never written to the agent's config file or shown here
            again. Typing a value and Saving rotates it; Test uses the typed value even before you
            Save.
          </p>
        </div>
      )}
      {!hasErrors && (
        <div className="space-y-1 text-xs text-muted-foreground">
          <p>
            One entry per server, under the name agents will see it by. Agents get these servers in
            their own configuration.
          </p>
          <Disclosure variant="inline" title="Format reference">
            <div className="space-y-1.5 text-xs text-muted-foreground">
              <p>
                A JSON object keyed by server name, merged into the agent's config for the selected
                CLI.
              </p>
              <p>
                Local servers use <code>command</code>, <code>args</code> and <code>env</code>. Bare
                commands must be one of <code>node</code>, <code>npx</code>, <code>bun</code>,{' '}
                <code>bunx</code>, <code>uv</code>, <code>uvx</code>, <code>python</code>,{' '}
                <code>python3</code> (or an absolute path).
              </p>
              <p>
                Remote servers use <code>type</code> (<code>http</code> or <code>sse</code>),{' '}
                <code>url</code> and <code>headers</code>. Remote URLs must use{' '}
                <code>https://</code>.
              </p>
              <p>
                Write secrets as <code>{'${VAR}'}</code> references, never inline; a field for each
                value appears below.{' '}
                <a
                  href="https://modelcontextprotocol.io/"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 underline underline-offset-4 hover:text-foreground"
                >
                  Model Context Protocol documentation
                  <ExternalLink aria-hidden="true" className="h-3 w-3" />
                </a>
              </p>
            </div>
          </Disclosure>
        </div>
      )}
      {verifyError && (
        <p className="text-[11px] text-destructive flex items-start gap-1">
          <XCircle className="h-3 w-3 shrink-0 mt-0.5" />
          <span>{verifyError}</span>
        </p>
      )}
      {verifyResults && (
        <ul className="text-[11px] space-y-1 rounded-md border bg-muted/30 p-2">
          {Object.entries(verifyResults).map(([name, r]) => (
            <li key={name} className="flex items-start gap-1.5">
              {r.ok ? (
                <CheckCircle2 className="h-3.5 w-3.5 shrink-0 mt-px text-agent-success" />
              ) : (
                <XCircle className="h-3.5 w-3.5 shrink-0 mt-px text-destructive" />
              )}
              <span>
                <code className="font-mono">{name}</code>
                {r.ok ? (
                  <span className="text-muted-foreground">
                    {' '}
                    — {r.tools?.length ?? 0} tool{(r.tools?.length ?? 0) === 1 ? '' : 's'}
                    {r.tools?.length ? `: ${r.tools.join(', ')}` : ''}
                  </span>
                ) : (
                  <span className="text-destructive"> — {r.error}</span>
                )}
              </span>
            </li>
          ))}
        </ul>
      )}
      {canEdit ? (
        <div className="flex flex-wrap items-end gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={handleVerify}
            disabled={verifying || saving}
            className="gap-1.5"
          >
            {verifying && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            {verifying ? 'Testing…' : 'Test MCP servers'}
          </Button>
          {mcpDirty ? (
            <SaveStatusButton
              onClick={handleSave}
              saving={saving}
              label="Save MCP servers"
              result={result}
              errorMessage={error}
            />
          ) : result === 'saved' ? (
            <span role="status" className="flex items-center gap-1 text-xs text-agent-success">
              <CheckCircle2 className="h-3.5 w-3.5" /> Saved
            </span>
          ) : null}
        </div>
      ) : (
        <p className="text-2xs text-muted-foreground">Only Space Owners can change MCP servers.</p>
      )}
    </div>
  );

  if (embedded) return body;

  return (
    <SettingsCard icon={<Plug />} title={title} description={fullDescription}>
      {body}
    </SettingsCard>
  );
}
