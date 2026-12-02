// Project Settings → General tab: the AI-DLC source of the space, which is the
// repository and ref its native intents take AI-DLC from, and the AI-DLC
// plugins composed over it. These are the settings of the AI-DLC methodology:
// a save sends them inside the space's methodology setting
// (`nativeMethodology`), and the General tab renders this card for a space
// whose methodology is AI-DLC. Rendered only while the platform offers native
// execution. Self-contained: owns its form state and saves; the page provides
// the project and a callback to sync the saved setting upward.

import { useMemo, useRef, useState } from 'react';
import { Package, Plus, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { GitRepoSelect, type GitRepoSelectProps } from '@/components/GitRepoSelect';
import { SettingsCard } from '@/components/settings/SettingsCard';
import { SaveStatusButton, type SaveResult } from '@/components/settings/SaveStatusButton';
import { ApiError } from '@/services/api';
import { gitProviderTerminology, repoDisplayName } from '@/services/gitProvider';
import {
  projectsService,
  type AidlcSource,
  type AidlcSourceInput,
  type AidlcSourceReference,
  type Project,
} from '@/services/projects';
import {
  repoListSource,
  sourceControlConnection,
  sourceControlConnections,
  sourceControlService,
  type SourceControlConnection,
} from '@/services/sourceControl';

interface Props {
  project: Project;
  // The setting as the space response reports it. A backend that predates the
  // setting reports none, and the General tab then renders no card.
  source: AidlcSource;
  canEdit: boolean;
  onProjectUpdated: (updates: Partial<Project>) => void;
}

// The server refuses a longer list.
const MAX_PLUGINS = 20;

type RepoSource = NonNullable<GitRepoSelectProps['repoSource']>;
type ReferenceKind = 'upstream' | 'provider' | 'url';

// One reference as the form holds it. `repository` is a repository id when the
// kind is `provider` and the URL when it is `url`.
interface ReferenceDraft {
  // Identifies the row while the list is edited.
  id: number;
  kind: ReferenceKind;
  connection?: SourceControlConnection;
  repository: string;
  ref: string;
}

interface SourceForm {
  source: ReferenceDraft;
  plugins: ReferenceDraft[];
}

let nextDraftId = 0;

const draftOf = (reference: AidlcSourceReference, isDefault = false): ReferenceDraft => {
  const id = nextDraftId++;
  const { provider, repository, ref } = reference;
  if (provider) {
    const connection = sourceControlConnection(provider, repository);
    return { id, kind: 'provider', connection, repository, ref };
  }
  if (isDefault) return { id, kind: 'upstream', repository: '', ref: '' };
  // Also upstream pinned to a ref: the API reports it as the upstream URL.
  return { id, kind: 'url', repository, ref };
};

const formOf = (saved: AidlcSource): SourceForm => ({
  source: draftOf(saved, saved.isDefault),
  plugins: saved.plugins.map((plugin) => draftOf(plugin)),
});

const referenceOf = (draft: ReferenceDraft): AidlcSourceReference =>
  draft.kind === 'provider' && draft.connection
    ? { provider: draft.connection.provider, repository: draft.repository, ref: draft.ref.trim() }
    : { repository: draft.repository.trim(), ref: draft.ref.trim() };

// What a save sends. Upstream is the absence of a repository, a provider and a
// ref; the plugins are always sent.
const inputOf = (form: SourceForm): AidlcSourceInput => ({
  ...(form.source.kind === 'upstream' ? {} : referenceOf(form.source)),
  plugins: form.plugins.map(referenceOf),
});

const isComplete = (draft: ReferenceDraft) =>
  draft.kind === 'upstream' ||
  (draft.kind === 'provider'
    ? Boolean(draft.connection && draft.repository)
    : draft.repository.trim() !== '');

const connectionLabel = ({ provider, instance }: SourceControlConnection) => {
  const { label } = gitProviderTerminology(provider);
  return instance ? `${label} (${instance})` : label;
};

// The server names a refused field by its path in the methodology setting,
// counting plugins from 0 ("settings.plugins[1].repository"). The card edits
// the settings, and the form counts from 1, so the path is put in the form's
// words ("Plugin 2 repository").
const issueText = (issue: unknown) => {
  const { path, message } = (issue ?? {}) as { path?: unknown; message?: unknown };
  const at = typeof path === 'string' ? path.replace(/^settings\.?/, '') : '';
  const plugin = /^plugins\[(\d+)\]\.?(.*)$/.exec(at);
  const label = plugin
    ? `Plugin ${Number(plugin[1]) + 1} ${plugin[2]}`.trim()
    : at === 'plugins'
      ? 'Plugins'
      : `Source ${at}`.trim();
  return `${label}: ${typeof message === 'string' ? message : 'Not accepted.'}`;
};

const saveErrorText = (err: unknown) => {
  const issues = err instanceof ApiError ? err.body?.issues : undefined;
  if (Array.isArray(issues) && issues.length > 0) return issues.map(issueText).join(' ');
  return err instanceof Error ? err.message : 'Failed to save';
};

interface ReferenceInputsProps {
  // "Source" or "Plugin 2": the label of the row and the start of every
  // accessible name in it, so the rows can be told apart.
  name: string;
  draft: ReferenceDraft;
  onChange: (next: ReferenceDraft) => void;
  // AI-DLC itself may come from upstream; a plugin has no default repository.
  allowUpstream?: boolean;
  connections: SourceControlConnection[];
  disabled: boolean;
  // Which list a GitHub picker reads; null until the space's binding is known.
  githubRepoSource: RepoSource | null;
  onGithubPickerOpen: () => void;
}

// The inputs of one reference: where the repository is, which one, and the ref.
function ReferenceInputs({
  name,
  draft,
  onChange,
  allowUpstream,
  connections,
  disabled,
  githubRepoSource,
  onGithubPickerOpen,
}: ReferenceInputsProps) {
  const [picking, setPicking] = useState(false);
  const id = `aidlc-reference-${draft.id}`;
  const { connection } = draft;
  // A saved connection the space no longer has is still listed: a select whose
  // value is not among its options would look empty.
  const options =
    connection && !connections.some((known) => known.key === connection.key)
      ? [...connections, connection]
      : connections;
  const repoSource = connection?.provider === 'github' ? githubRepoSource : 'oauth';
  // The list stays open after a pick: the pick shows above it, and closing the
  // list under a keyboard user would drop the focus.
  const repositoryAction = picking
    ? 'Close repository list'
    : draft.repository
      ? 'Change repository'
      : 'Choose repository';

  const setKind = (kind: ReferenceKind) => {
    setPicking(false);
    onChange({
      id: draft.id,
      kind,
      connection: kind === 'provider' ? options[0] : undefined,
      repository: '',
      ref: kind === 'upstream' ? '' : draft.ref,
    });
  };

  const setConnection = (key: string) => {
    setPicking(false);
    onChange({
      ...draft,
      connection: options.find((option) => option.key === key),
      repository: '',
    });
  };

  const togglePicker = () => {
    if (!picking && connection?.provider === 'github') onGithubPickerOpen();
    setPicking(!picking);
  };

  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <div className="space-y-1.5">
        <Label htmlFor={`${id}-kind`} className="text-xs">
          {name}
        </Label>
        <Select
          value={draft.kind}
          onValueChange={(value) => setKind(value as ReferenceKind)}
          disabled={disabled}
        >
          <SelectTrigger id={`${id}-kind`} className="h-9 text-sm">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {allowUpstream && <SelectItem value="upstream">AI-DLC upstream</SelectItem>}
            <SelectItem value="provider" disabled={options.length === 0}>
              Repository of a connected provider
            </SelectItem>
            <SelectItem value="url">Public HTTPS URL</SelectItem>
          </SelectContent>
        </Select>
        {draft.kind === 'upstream' && (
          <p className="text-2xs text-muted-foreground">
            <span className="font-mono">awslabs/aidlc-workflows</span> at its newest stable release
            tag.
          </p>
        )}
      </div>

      {draft.kind === 'provider' && connection && (
        <>
          <div className="space-y-1.5">
            <Label htmlFor={`${id}-provider`} className="text-xs">
              Provider
            </Label>
            <Select value={connection.key} onValueChange={setConnection} disabled={disabled}>
              <SelectTrigger
                id={`${id}-provider`}
                aria-label={`${name} provider`}
                className="h-9 text-sm"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {options.map((option) => (
                  <SelectItem key={option.key} value={option.key}>
                    {connectionLabel(option)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5 sm:col-span-2">
            <p className="text-xs font-medium leading-none">Repository</p>
            <div className="flex flex-wrap items-center gap-2">
              {draft.repository ? (
                <span className="min-w-0 truncate font-mono text-sm" title={draft.repository}>
                  {repoDisplayName(connection.provider, draft.repository)}
                </span>
              ) : (
                <span className="text-sm text-muted-foreground">No repository chosen</span>
              )}
              <Button
                type="button"
                variant="outline"
                size="sm"
                aria-label={`${repositoryAction} for ${name.toLowerCase()}`}
                aria-expanded={picking}
                onClick={togglePicker}
                disabled={disabled}
              >
                {repositoryAction}
              </Button>
            </div>
            {picking &&
              !disabled &&
              (repoSource ? (
                <div role="group" aria-label={`${name} repository`}>
                  <GitRepoSelect
                    provider={connection.provider}
                    instance={connection.instance}
                    value={draft.repository}
                    onChange={(repo) => onChange({ ...draft, repository: repo.fullName })}
                    repoSource={repoSource}
                  />
                </div>
              ) : (
                <p className="text-xs text-muted-foreground">Loading repositories...</p>
              ))}
          </div>
        </>
      )}

      {draft.kind === 'url' && (
        <div className="space-y-1.5">
          <Label htmlFor={`${id}-url`} className="text-xs">
            Repository URL
          </Label>
          <Input
            id={`${id}-url`}
            aria-label={`${name} repository URL`}
            aria-describedby={`${id}-url-help`}
            value={draft.repository}
            onChange={(e) => onChange({ ...draft, repository: e.target.value })}
            placeholder="https://github.com/owner/repository"
            className="h-9 font-mono text-sm placeholder:font-sans disabled:cursor-default"
            disabled={disabled}
          />
          <p id={`${id}-url-help`} className="text-2xs text-muted-foreground">
            An https:// URL of a public repository, without a user name, a password or a token.
          </p>
        </div>
      )}

      {draft.kind !== 'upstream' && (
        <div className="space-y-1.5">
          <Label htmlFor={`${id}-ref`} className="text-xs">
            Ref
          </Label>
          <Input
            id={`${id}-ref`}
            aria-label={`${name} ref`}
            aria-describedby={`${id}-ref-help`}
            value={draft.ref}
            onChange={(e) => onChange({ ...draft, ref: e.target.value })}
            placeholder="Newest stable release tag"
            className="h-9 font-mono text-sm placeholder:font-sans disabled:cursor-default"
            disabled={disabled}
          />
          <p id={`${id}-ref-help`} className="text-2xs text-muted-foreground">
            A tag, a branch or a commit. Empty means the newest stable release tag.
          </p>
        </div>
      )}
    </div>
  );
}

// One reference as text, for a reader who may not change the setting.
function ReferenceText({ reference }: { reference: AidlcSourceReference }) {
  const { provider, repository, ref } = reference;
  return (
    <p className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
      <span className="min-w-0 break-all font-mono text-sm text-foreground" title={repository}>
        {provider ? repoDisplayName(provider, repository) : repository}
      </span>
      {provider && <span>{gitProviderTerminology(provider).label}</span>}
      {ref ? <span className="font-mono">{ref}</span> : <span>newest stable release tag</span>}
    </p>
  );
}

export function AidlcSourceCard({ project, source: saved, canEdit, onProjectUpdated }: Props) {
  // The form shows the saved setting until the owner edits it. The page renders
  // a cached space first and the fresh one after it, so a form that copied the
  // setting once would keep the stale copy. An edit belongs to the setting it
  // started from: a save replaces the whole setting, so an edit made on a stale
  // copy is dropped when the setting turns out to be another one, instead of
  // being saved over it. A refresh that brings the same setting keeps the edit.
  const savedKey = JSON.stringify(saved);
  const savedForm = useMemo(() => formOf(JSON.parse(savedKey) as AidlcSource), [savedKey]);
  const [edited, setEdited] = useState<{ base: string; form: SourceForm } | null>(null);
  const form = edited?.base === savedKey ? edited.form : savedForm;
  const [saving, setSaving] = useState(false);
  const [result, setResult] = useState<SaveResult>(null);
  const [error, setError] = useState<string | null>(null);

  const connections = useMemo(
    () => sourceControlConnections(project.repos, project.gitProvider),
    [project.gitProvider, project.repos],
  );

  // The GitHub App has its own repository list, so a GitHub picker has to know
  // the space's binding. It is asked for once, when the first such picker opens.
  const [githubRepoSource, setGithubRepoSource] = useState<RepoSource | null>(null);
  const bindingRequested = useRef(false);
  const loadGithubRepoSource = () => {
    if (bindingRequested.current) return;
    bindingRequested.current = true;
    sourceControlService.getStatus(project.id).then(
      (status) => setGithubRepoSource(repoListSource(status, 'github')),
      () => {
        // The member's own list for now; the next picker that opens asks again.
        bindingRequested.current = false;
        setGithubRepoSource('oauth');
      },
    );
  };

  const input = inputOf(form);
  const changed = JSON.stringify(input) !== JSON.stringify(inputOf(savedForm));
  const complete = [form.source, ...form.plugins].every(isComplete);

  // A refusal names rows by their number, which an edit can change.
  const edit = (next: SourceForm) => {
    setEdited({ base: savedKey, form: next });
    setResult((prev) => (prev === 'error' ? null : prev));
  };
  const setPlugin = (plugin: ReferenceDraft) =>
    edit({ ...form, plugins: form.plugins.map((row) => (row.id === plugin.id ? plugin : row)) });
  const addPlugin = () =>
    edit({
      ...form,
      plugins: [...form.plugins, { id: nextDraftId++, kind: 'url', repository: '', ref: '' }],
    });

  const save = async () => {
    setSaving(true);
    setResult(null);
    try {
      const { nativeMethodology } = await projectsService.update(project.id, {
        nativeMethodology: { id: 'aidlc', settings: input },
      });
      onProjectUpdated({ nativeMethodology });
      setEdited(null);
      setResult('saved');
    } catch (err) {
      setError(saveErrorText(err));
      setResult('error');
    } finally {
      setSaving(false);
      setTimeout(() => setResult((prev) => (prev === 'saved' ? null : prev)), 4000);
    }
  };

  return (
    <SettingsCard
      icon={<Package />}
      title="AI-DLC source"
      badge={
        saved.isDefault && (
          <span className="inline-flex items-center rounded-full bg-muted px-2 py-0.5 text-2xs font-medium leading-4 text-muted-foreground">
            Default
          </span>
        )
      }
      description="Where this space's native intents take AI-DLC from. An intent keeps the AI-DLC it started with."
    >
      {canEdit ? (
        <div className="space-y-4">
          <ReferenceInputs
            key={form.source.id}
            name="Source"
            allowUpstream
            draft={form.source}
            onChange={(source) => edit({ ...form, source })}
            connections={connections}
            disabled={saving}
            githubRepoSource={githubRepoSource}
            onGithubPickerOpen={loadGithubRepoSource}
          />
          {connections.length === 0 && (
            <p className="text-xs text-muted-foreground">
              No provider is connected, because this space has no repositories. Add a repository on
              the Source Control tab.
            </p>
          )}

          <div className="space-y-3">
            <div className="space-y-1">
              <p className="text-xs font-medium">Plugins</p>
              <p className="text-2xs text-muted-foreground">
                AI-DLC plugins composed over the source, in this order.
              </p>
            </div>
            {form.plugins.length > 0 && (
              <ol className="space-y-3">
                {form.plugins.map((plugin, index) => (
                  <li key={plugin.id} className="space-y-3 rounded-lg border p-3">
                    <ReferenceInputs
                      name={`Plugin ${index + 1}`}
                      draft={plugin}
                      onChange={setPlugin}
                      connections={connections}
                      disabled={saving}
                      githubRepoSource={githubRepoSource}
                      onGithubPickerOpen={loadGithubRepoSource}
                    />
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-7 gap-1.5 px-2 text-muted-foreground hover:text-destructive"
                      aria-label={`Remove plugin ${index + 1}`}
                      onClick={() =>
                        edit({
                          ...form,
                          plugins: form.plugins.filter((row) => row.id !== plugin.id),
                        })
                      }
                      disabled={saving}
                    >
                      <Trash2 className="h-3.5 w-3.5" /> Remove plugin
                    </Button>
                  </li>
                ))}
              </ol>
            )}
            <div className="flex flex-wrap items-center gap-3">
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="gap-1.5"
                onClick={addPlugin}
                disabled={saving || form.plugins.length >= MAX_PLUGINS}
              >
                <Plus className="h-3.5 w-3.5" /> Add plugin
              </Button>
              {form.plugins.length >= MAX_PLUGINS && (
                <span className="text-2xs text-muted-foreground">
                  A space has at most {MAX_PLUGINS} plugins.
                </span>
              )}
            </div>
          </div>

          <SaveStatusButton
            onClick={save}
            disabled={!changed || !complete}
            saving={saving}
            label="Save AI-DLC source"
            result={result}
            errorMessage={error}
          />
        </div>
      ) : (
        <div className="space-y-4">
          <div className="space-y-1.5">
            <p className="text-xs font-medium">Source</p>
            <ReferenceText reference={saved} />
          </div>
          <div className="space-y-1.5">
            <p className="text-xs font-medium">Plugins</p>
            {saved.plugins.length === 0 ? (
              <p className="text-xs text-muted-foreground">No plugins</p>
            ) : (
              <ol className="space-y-1">
                {saved.plugins.map((plugin) => (
                  <li key={`${plugin.provider ?? ''}:${plugin.repository}`}>
                    <ReferenceText reference={plugin} />
                  </li>
                ))}
              </ol>
            )}
          </div>
        </div>
      )}
    </SettingsCard>
  );
}
