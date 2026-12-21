import { uiI18n } from '@/lib/i18n';
import { useTranslation } from 'react-i18next';
// Project Settings → General tab: the AI-DLC source of the space, which is the
// repository and ref its native intents take AI-DLC from, and the AI-DLC
// plugins composed over it. These are the settings of the AI-DLC methodology:
// a save sends them inside the space's methodology setting
// (`nativeMethodology`), and the General tab renders this card for a space
// whose methodology is AI-DLC. Rendered only while the platform offers native
// execution. Self-contained: owns its form state and saves; the page provides
// the project and a callback to sync the saved setting upward.
//
// A repository of a connected provider is read through a connection the space
// has to that repository. A save makes the connections, each in the way its row
// names, and the card shows the state of the ones the space holds.

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { CheckCircle2, Package, Plus, Trash2 } from 'lucide-react';
import { Alert } from '@/components/ui/alert';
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
import { GitRepoSelect } from '@/components/GitRepoSelect';
import { SettingsCard } from '@/components/settings/SettingsCard';
import { SaveStatusButton, type SaveResult } from '@/components/settings/SaveStatusButton';
import { ApiError } from '@/services/api';
import { gitProviderTerminology, repoDisplayName, type GitProvider } from '@/services/gitProvider';
import {
  projectsService,
  type AidlcSource,
  type AidlcSourceInput,
  type AidlcSourceReference,
  type MethodologyConnection,
  type MethodologyConnectionInput,
  type Project,
} from '@/services/projects';
import {
  SOURCE_CONTROL_AUTH_OPTIONS,
  defaultAuthTypeFor,
  repoListSource,
  sourceControlConnection,
  sourceControlConnections,
  sourceControlService,
  type ProjectSourceControlStatus,
  type SourceControlAuthType,
  type SourceControlConnection,
} from '@/services/sourceControl';

interface Props {
  project: Project;
  // The setting as the space response reports it. A backend that predates the
  // setting reports none, and the General tab then renders no card.
  source: AidlcSource;
  // The connections the space holds for the repositories of the setting, as the
  // space response reports them. A backend that predates them reports none.
  connections?: MethodologyConnection[];
  canEdit: boolean;
  onProjectUpdated: (updates: Partial<Project>) => void;
}

// The server refuses a longer list.
const MAX_PLUGINS = 20;

type ReferenceKind = 'upstream' | 'provider' | 'url';

// One reference as the form holds it. `repository` is a repository id when the
// kind is `provider` and the URL when it is `url`.
interface ReferenceDraft {
  // Identifies the row while the list is edited.
  id: number;
  kind: ReferenceKind;
  // The provider of the space that a `provider` row takes its repository from.
  connection?: SourceControlConnection;
  // The way the repository of a `provider` row is connected: the way of its
  // saved connection, or the one the owner chose. A row without one takes the
  // default of its provider (`authTypeOf`).
  authType?: SourceControlAuthType;
  repository: string;
  ref: string;
}

interface SourceForm {
  source: ReferenceDraft;
  plugins: ReferenceDraft[];
}

let nextDraftId = 0;

// What the form takes of a saved connection: the way it was made.
type SavedWay = Pick<MethodologyConnection, 'provider' | 'repository' | 'authType'>;

// The entry of a repository in a list. A connection belongs to the reference
// that has the same provider and spells the repository the same.
const entryOf = <T extends { provider: GitProvider; repository: string }>(
  entries: T[],
  provider: GitProvider,
  repository: string,
) => entries.find((entry) => entry.provider === provider && entry.repository === repository);

const draftOf = (
  reference: AidlcSourceReference,
  ways: SavedWay[],
  isDefault = false,
): ReferenceDraft => {
  const id = nextDraftId++;
  const { provider, repository, ref } = reference;
  if (provider) {
    const connection = sourceControlConnection(provider, repository);
    const authType = entryOf(ways, provider, repository)?.authType ?? undefined;
    return { id, kind: 'provider', connection, authType, repository, ref };
  }
  if (isDefault) return { id, kind: 'upstream', repository: '', ref: '' };
  // Also upstream pinned to a ref: the API reports it as the upstream URL.
  return { id, kind: 'url', repository, ref };
};

const formOf = (saved: AidlcSource, ways: SavedWay[]): SourceForm => ({
  source: draftOf(saved, ways, saved.isDefault),
  plugins: saved.plugins.map((plugin) => draftOf(plugin, ways)),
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

// The way a row is connected: its own, or the default of its provider. A
// provider with one way has that default. On GitHub, the only provider with a
// choice, it is the way of the space's repositories on the same host, and null
// until the card has asked for it.
const authTypeOf = (draft: ReferenceDraft, githubStatus: ProjectSourceControlStatus | null) => {
  if (draft.kind !== 'provider' || !draft.connection) return null;
  if (draft.authType) return draft.authType;
  const { provider, instance } = draft.connection;
  if (provider !== 'github') return defaultAuthTypeFor(provider);
  if (!githubStatus) return null;
  return repoListSource(githubStatus, provider, instance) === 'github-app'
    ? 'github-app'
    : 'github-oauth';
};

// The connections a save asks for: one for each repository of a provider, in
// the order of the settings. A row without a repository, or whose way is not
// known yet, has none; a form with such a row is not complete and is not saved.
const connectionsOf = (
  form: SourceForm,
  githubStatus: ProjectSourceControlStatus | null,
): MethodologyConnectionInput[] =>
  [form.source, ...form.plugins].flatMap((draft) => {
    const authType = authTypeOf(draft, githubStatus);
    return draft.connection && draft.repository && authType
      ? [{ provider: draft.connection.provider, repository: draft.repository, authType }]
      : [];
  });

const isComplete = (draft: ReferenceDraft, authType: SourceControlAuthType | null) =>
  draft.kind === 'upstream' ||
  (draft.kind === 'provider'
    ? Boolean(draft.connection && draft.repository && authType)
    : draft.repository.trim() !== '');

const connectionLabel = ({ provider, instance }: SourceControlConnection) => {
  const { label } = gitProviderTerminology(provider);
  return instance ? `${label} (${instance})` : label;
};

// The server names a refused field by its path in the methodology setting,
// counting plugins from 0 ("settings.plugins[1].repository"). The card edits
// the settings, and the form counts from 1, so the path is put in the form's
// words ("Plugin 2 repository"). The ways of a save are listed beside the
// settings ("connections[0].authType"), and the form has no such list.
const issueText = (issue: unknown) => {
  const { path, message } = (issue ?? {}) as { path?: unknown; message?: unknown };
  const at = typeof path === 'string' ? path.replace(/^settings\.?/, '') : '';
  const plugin = /^plugins\[(\d+)\]\.?(.*)$/.exec(at);
  const label = plugin
    ? uiI18n
        .t('aidlcSourceCard.pluginValueValueNext', {
          value: Number(plugin[1]) + 1,
          valueNext: plugin[2],
        })
        .trim()
    : at === 'plugins'
      ? uiI18n.t('aidlcSourceCard.plugins')
      : /^connections\b/.test(at)
        ? uiI18n.t('aidlcSourceCard.connections')
        : uiI18n.t('aidlcSourceCard.sourceAt', { at }).trim();
  return `${label}: ${typeof message === 'string' ? message : uiI18n.t('aidlcSourceCard.notAccepted')}`;
};

const saveErrorText = (err: unknown) => {
  const issues = err instanceof ApiError ? err.body?.issues : undefined;
  if (Array.isArray(issues) && issues.length > 0) return issues.map(issueText).join(' ');
  return err instanceof Error ? err.message : uiI18n.t('settings.saveError');
};

// A save the server refused because a repository of the setting got no
// connection.
const refusedForConnection = (err: unknown) =>
  err instanceof ApiError &&
  err.status === 409 &&
  err.body?.code === 'native_methodology_source_not_connected';

// Why a connection is no longer valid, to follow "Connection no longer valid:".
const INVALID_REASONS: Record<string, string> = {
  get delegator_removed() {
    return uiI18n.t('aidlcSourceCard.theMemberWhoDelegatedTheirIdentityLeft');
  },
  get oauth_disconnected() {
    return uiI18n.t('aidlcSourceCard.theMemberDisconnectedTheProvider');
  },
  get oauth_scopes_missing() {
    return uiI18n.t('aidlcSourceCard.theConnectionLacksRequiredScopes');
  },
  get oauth_refresh_failed() {
    return uiI18n.t('aidlcSourceCard.theDelegatedIdentityCanNoLongerBe');
  },
  get oauth_connection_unavailable() {
    return uiI18n.t('aidlcSourceCard.theDelegatedIdentityCanNoLongerBe');
  },
  get github_app_uninstalled() {
    return uiI18n.t('aidlcSourceCard.theGitHubAppIsNoLongerInstalled');
  },
  get repository_access_revoked() {
    return uiI18n.t('aidlcSourceCard.theConnectionCanNoLongerReadThe');
  },
  get codecommit_role_denied() {
    return uiI18n.t('aidlcSourceCard.theCodeCommitRoleWasRefused');
  },
};

// Any other reason, also one this version does not know, is a refusal by the
// provider.
const invalidReasonText = (reason: string | null) =>
  typeof reason === 'string' && Object.hasOwn(INVALID_REASONS, reason)
    ? INVALID_REASONS[reason]
    : uiI18n.t('aidlcSourceCard.theProviderRefusedTheConnection');

// A valid connection in words. Only an Owner is told whose identity or which
// installation stands behind it.
const activeText = ({ authType, delegatedBy, installationAccount }: MethodologyConnection) => {
  if (authType === 'github-app') {
    return installationAccount
      ? uiI18n.t('aidlcSourceCard.connectedThroughTheGitHubAppInstallationOf', {
          installationAccount,
        })
      : uiI18n.t('aidlcSourceCard.connectedThroughTheGitHubApp');
  }
  if (authType === 'codecommit-role')
    return uiI18n.t('aidlcSourceCard.connectedThroughTheCodeCommitRole');
  return delegatedBy
    ? uiI18n.t('aidlcSourceCard.connectedWithTheIdentityOfDelegatedBy', { delegatedBy })
    : uiI18n.t('aidlcSourceCard.connectedWithADelegatedIdentity');
};

// The state of the connection of one saved reference, on one line. A reference
// the space holds no connection for is not connected. `editable` adds what the
// owner can do about a connection that does not work.
function ConnectionState({
  connection,
  editable,
}: {
  connection: MethodologyConnection | undefined;
  editable: boolean;
}) {
  const { t: translate } = useTranslation();
  if (connection?.status === 'active') {
    return (
      <p className="flex items-start gap-1.5 text-xs text-muted-foreground">
        <CheckCircle2
          aria-hidden="true"
          className="mt-0.5 size-3.5 shrink-0 text-agent-success-fg"
        />
        {activeText(connection)}
      </p>
    );
  }
  return (
    <Alert tone="warning" className="gap-2 px-3 py-1.5 text-xs leading-5">
      {connection?.status === 'invalid'
        ? translate('aidlcSourceCard.connectionNoLongerValidValueValueNext', {
            value: invalidReasonText(connection.invalidReason),
            valueNext: editable ? translate('aidlcSourceCard.saveToConnectItAgain') : '',
          })
        : translate('aidlcSourceCard.notConnectedValue', {
            value: editable ? translate('aidlcSourceCard.saveToConnectIt') : '',
          })}
    </Alert>
  );
}

interface ReferenceInputsProps {
  // "Source" or "Plugin 2": the label of the row and the start of every
  // accessible name in it, so the rows can be told apart.
  name: string;
  draft: ReferenceDraft;
  onChange: (next: ReferenceDraft) => void;
  // AI-DLC itself may come from upstream; a plugin has no default repository.
  allowUpstream?: boolean;
  // The providers the space reaches repositories through.
  providers: SourceControlConnection[];
  disabled: boolean;
  // The way a `provider` row is connected (`authTypeOf`); null until it is known.
  authType: SourceControlAuthType | null;
  onGithubPickerOpen: () => void;
  beforeConnect: () => void;
  // The state of the connection the space holds for the row, while the row is
  // what is saved.
  connectionState: ReactNode;
}

// The inputs of one reference: where the repository is, which one, and the ref.
function ReferenceInputs({
  name,
  draft,
  onChange,
  allowUpstream,
  providers,
  disabled,
  authType,
  onGithubPickerOpen,
  beforeConnect,
  connectionState,
}: ReferenceInputsProps) {
  const { t } = useTranslation();
  const [picking, setPicking] = useState(false);
  const id = `aidlc-reference-${draft.id}`;
  const { connection } = draft;
  // A saved provider the space no longer has is still listed: a select whose
  // value is not among its options would look empty.
  const options =
    connection && !providers.some((known) => known.key === connection.key)
      ? [...providers, connection]
      : providers;
  // A provider with one way offers no choice.
  const authOptions = connection ? SOURCE_CONTROL_AUTH_OPTIONS[connection.provider] : [];
  // The GitHub App has a repository list of its own; every other way lists what
  // the member can reach. Null until the way is known.
  const repoSource = authType && (authType === 'github-app' ? 'github-app' : 'oauth');
  // The list stays open after a pick: the pick shows above it, and closing the
  // list under a keyboard user would drop the focus.
  const repositoryAction = picking
    ? t('aidlcSourceCard.closeRepositoryList')
    : draft.repository
      ? t('aidlcSourceCard.changeRepository')
      : t('aidlcSourceCard.chooseRepository');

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

  // The way belongs to the provider, so a change of provider drops it as well.
  const setProvider = (key: string) => {
    setPicking(false);
    onChange({
      ...draft,
      connection: options.find((option) => option.key === key),
      authType: undefined,
      repository: '',
    });
  };

  const togglePicker = () => {
    // A GitHub row without a way of its own lists what the way of the space lists.
    if (!picking && connection?.provider === 'github' && !draft.authType) onGithubPickerOpen();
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
            {allowUpstream && (
              <SelectItem value="upstream">{t('aidlcSourceCard.aiDLCUpstream')}</SelectItem>
            )}
            <SelectItem value="provider" disabled={options.length === 0}>
              {t('aidlcSourceCard.repositoryOfAConnectedProvider')}
            </SelectItem>
            <SelectItem value="url">{t('aidlcSourceCard.publicHTTPSURL')}</SelectItem>
          </SelectContent>
        </Select>
        {draft.kind === 'upstream' && (
          <p className="text-2xs text-muted-foreground">
            <span className="font-mono">awslabs/aidlc-workflows</span>{' '}
            {t('aidlcSourceCard.atItsNewestStableReleaseTag')}
          </p>
        )}
      </div>

      {draft.kind === 'provider' && connection && (
        <>
          <div className="space-y-1.5">
            <Label htmlFor={`${id}-provider`} className="text-xs">
              {t('aidlcSourceCard.provider')}
            </Label>
            <Select value={connection.key} onValueChange={setProvider} disabled={disabled}>
              <SelectTrigger
                id={`${id}-provider`}
                aria-label={uiI18n.t('aidlcSourceCard.nameProvider', { name })}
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
          {authOptions.length > 1 && (
            <div className="space-y-1.5">
              <Label htmlFor={`${id}-connection`} className="text-xs">
                {t('aidlcSourceCard.connection')}
              </Label>
              {/* Changing the way keeps the repository: the save tells whether
                  the new way reaches it. */}
              <Select
                value={authType ?? ''}
                onValueChange={(value) =>
                  onChange({ ...draft, authType: value as SourceControlAuthType })
                }
                disabled={disabled}
              >
                <SelectTrigger
                  id={`${id}-connection`}
                  aria-label={uiI18n.t('aidlcSourceCard.nameConnection', { name })}
                  className="h-9 text-sm"
                >
                  <SelectValue placeholder={t('aidlcSourceCard.spaceDefault')} />
                </SelectTrigger>
                <SelectContent>
                  {authOptions.map((option) => (
                    <SelectItem key={option.authType} value={option.authType}>
                      {option.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          )}
          <div className="space-y-1.5 sm:col-span-2">
            <p className="text-xs font-medium leading-none">{t('space.repository')}</p>
            <div className="flex flex-wrap items-center gap-2">
              {draft.repository ? (
                <span className="min-w-0 truncate font-mono text-sm" title={draft.repository}>
                  {repoDisplayName(connection.provider, draft.repository)}
                </span>
              ) : (
                <span className="text-sm text-muted-foreground">
                  {t('aidlcSourceCard.noRepositoryChosen')}
                </span>
              )}
              <Button
                type="button"
                variant="outline"
                size="sm"
                aria-label={uiI18n.t('aidlcSourceCard.repositoryactionForValue', {
                  repositoryAction,
                  value: name.toLowerCase(),
                })}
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
                <div role="group" aria-label={uiI18n.t('aidlcSourceCard.nameRepository', { name })}>
                  <GitRepoSelect
                    provider={connection.provider}
                    instance={connection.instance}
                    value={draft.repository}
                    onChange={(repo) => onChange({ ...draft, repository: repo.fullName })}
                    repoSource={repoSource}
                    beforeConnect={beforeConnect}
                  />
                </div>
              ) : (
                <p className="text-xs text-muted-foreground">{t('git.loadingList')}</p>
              ))}
          </div>
        </>
      )}

      {draft.kind === 'url' && (
        <div className="space-y-1.5">
          <Label htmlFor={`${id}-url`} className="text-xs">
            {t('aidlcSourceCard.repositoryURL')}
          </Label>
          <Input
            id={`${id}-url`}
            aria-label={uiI18n.t('aidlcSourceCard.nameRepositoryURL', { name })}
            aria-describedby={`${id}-url-help`}
            value={draft.repository}
            onChange={(e) => onChange({ ...draft, repository: e.target.value })}
            placeholder="https://github.com/owner/repository"
            className="h-9 font-mono text-sm placeholder:font-sans disabled:cursor-default"
            disabled={disabled}
          />
          <p id={`${id}-url-help`} className="text-2xs text-muted-foreground">
            {t('aidlcSourceCard.anHttpsURLOfAPublicRepository')}
          </p>
        </div>
      )}

      {draft.kind !== 'upstream' && (
        <div className="space-y-1.5">
          <Label htmlFor={`${id}-ref`} className="text-xs">
            {t('aidlcSourceCard.ref')}
          </Label>
          <Input
            id={`${id}-ref`}
            aria-label={uiI18n.t('aidlcSourceCard.nameRef', { name })}
            aria-describedby={`${id}-ref-help`}
            value={draft.ref}
            onChange={(e) => onChange({ ...draft, ref: e.target.value })}
            placeholder={t('aidlcSourceCard.newestStableReleaseTagOrDefaultBranch')}
            className="h-9 font-mono text-sm placeholder:font-sans disabled:cursor-default"
            disabled={disabled}
          />
          <p id={`${id}-ref-help`} className="text-2xs text-muted-foreground">
            {t('aidlcSourceCard.aTagABranchOrACommit')}
          </p>
        </div>
      )}

      {connectionState && <div className="sm:col-span-2">{connectionState}</div>}
    </div>
  );
}

// One reference as text, for a reader who may not change the setting, with the
// state of its connection when it is a repository of a provider.
function ReferenceText({
  reference,
  connections,
}: {
  reference: AidlcSourceReference;
  connections: MethodologyConnection[];
}) {
  const { t } = useTranslation();
  const { provider, repository, ref } = reference;
  return (
    <div className="space-y-1">
      <p className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
        <span className="min-w-0 break-all font-mono text-sm text-foreground" title={repository}>
          {provider ? repoDisplayName(provider, repository) : repository}
        </span>
        {provider && <span>{gitProviderTerminology(provider).label}</span>}
        {ref ? (
          <span className="font-mono">{ref}</span>
        ) : (
          <span>{t('aidlcSourceCard.newestStableReleaseTagOrTheDefault')}</span>
        )}
      </p>
      {provider && (
        <ConnectionState connection={entryOf(connections, provider, repository)} editable={false} />
      )}
    </div>
  );
}

export function AidlcSourceCard({
  project,
  source: saved,
  connections: savedConnections = [],
  canEdit,
  onProjectUpdated,
}: Props) {
  const { t } = useTranslation();
  // The form shows the saved setting until the owner edits it. The page renders
  // a cached space first and the fresh one after it, so a form that copied the
  // setting once would keep the stale copy. An edit belongs to the setting it
  // started from: a save replaces the whole setting, so an edit made on a stale
  // copy is dropped when the setting turns out to be another one, instead of
  // being saved over it. A refresh that brings the same setting keeps the edit.
  // The way of a saved connection is part of the setting the form shows. The
  // state of a connection is not: it is shown beside the form and may change
  // under an edit.
  const savedKey = JSON.stringify({
    source: saved,
    ways: savedConnections.map(({ provider, repository, authType }) => ({
      provider,
      repository,
      authType,
    })),
  });
  const savedForm = useMemo(() => {
    const { source, ways } = JSON.parse(savedKey) as { source: AidlcSource; ways: SavedWay[] };
    return formOf(source, ways);
  }, [savedKey]);
  const [edited, setEdited] = useState<{ base: string; form: SourceForm } | null>(null);
  const form = edited?.base === savedKey ? edited.form : savedForm;
  const rows = [form.source, ...form.plugins];
  const [saving, setSaving] = useState(false);
  const [result, setResult] = useState<SaveResult>(null);
  const [error, setError] = useState<string | null>(null);
  const beforeConnect = () =>
    sessionStorage.setItem('oauth_return_to', `/space/${project.id}/settings?tab=general`);

  const providers = useMemo(
    () => sourceControlConnections(project.repos, project.gitProvider),
    [project.gitProvider, project.repos],
  );

  // A GitHub row that names no way of its own is connected the way the space's
  // own repositories are, which is also the list its picker reads. The space's
  // binding is asked for once, when the first row needs it.
  const [githubStatus, setGithubStatus] = useState<ProjectSourceControlStatus | null>(null);
  const bindingRequested = useRef(false);
  const loadGithubAuthType = useCallback(() => {
    if (bindingRequested.current) return;
    bindingRequested.current = true;
    sourceControlService.getStatus(project.id).then(setGithubStatus, () => {
      // The member's own identity for now; the next picker that opens asks again.
      bindingRequested.current = false;
      setGithubStatus({ ready: false, repositories: [] });
    });
  }, [project.id]);
  // A new row gets its repository from a picker, which asks. A saved row that
  // has no way yet can be saved without one, and its way decides whether the
  // owner has to confirm, so the card asks for it.
  const awaitsGithubAuthType =
    canEdit &&
    githubStatus === null &&
    rows.some(
      (row) => row.connection?.provider === 'github' && !row.authType && row.repository !== '',
    );
  useEffect(() => {
    if (awaitsGithubAuthType) loadGithubAuthType();
  }, [awaitsGithubAuthType, loadGithubAuthType]);

  const input = inputOf(form);
  const connectionInputs = connectionsOf(form, githubStatus);
  const changed =
    JSON.stringify([input, connectionInputs]) !==
    JSON.stringify([inputOf(savedForm), connectionsOf(savedForm, githubStatus)]);
  const complete = rows.every((row) => isComplete(row, authTypeOf(row, githubStatus)));

  // A save connects again every saved repository that has no valid connection,
  // so the unchanged form can be saved while there is one.
  const savedRepositories = [saved, ...saved.plugins].flatMap(({ provider, repository }) =>
    provider ? [{ provider, repository }] : [],
  );
  const reconnects = savedRepositories.some(
    ({ provider, repository }) =>
      entryOf(savedConnections, provider, repository)?.status !== 'active',
  );

  // The repositories this save connects with the identity of the member who
  // saves: the ones connected through OAuth, without those that already have a
  // valid connection made that way. The save keeps such a connection, whoever
  // delegated it. The member confirms the delegation for exactly these.
  const delegated = connectionInputs.filter(({ provider, repository, authType }) => {
    if (!authType.endsWith('-oauth')) return false;
    const held = entryOf(savedConnections, provider, repository);
    return !(held?.status === 'active' && held.authType === authType);
  });
  const delegationKey = JSON.stringify(
    delegated.map(({ provider, repository }) => [provider, repository]),
  );
  // The repositories the confirmation was given for. It does not carry over to
  // another set, and it is not back when the form returns to this one.
  const [confirmedFor, setConfirmedFor] = useState<string | null>(null);
  if (confirmedFor !== null && confirmedFor !== delegationKey) setConfirmedFor(null);
  const confirmed = confirmedFor === delegationKey;

  // The state of a row's connection, shown while the row is what is saved: a
  // saved repository, connected the way it was saved. A row the owner changed
  // gets its connection from the save.
  const connectionStateOf = (draft: ReferenceDraft) => {
    const provider = draft.connection?.provider;
    if (!provider || !entryOf(savedRepositories, provider, draft.repository)) return null;
    const held = entryOf(savedConnections, provider, draft.repository);
    if (held?.authType && held.authType !== authTypeOf(draft, githubStatus)) return null;
    return <ConnectionState connection={held} editable />;
  };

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

  // The setting and its connections as the space holds them now. A read that
  // fails, or that reports no setting, changes nothing.
  const rereadMethodology = async () => {
    try {
      const { nativeMethodology } = await projectsService.get(project.id);
      if (nativeMethodology) onProjectUpdated({ nativeMethodology });
    } catch {
      // The refusal of the save is what the owner is told.
    }
  };

  const save = async () => {
    setSaving(true);
    setResult(null);
    try {
      const { nativeMethodology } = await projectsService.update(project.id, {
        nativeMethodology: {
          id: 'aidlc',
          settings: input,
          connections: connectionInputs,
          ...(confirmed ? { confirmDelegation: true } : {}),
        },
      });
      onProjectUpdated({ nativeMethodology });
      setEdited(null);
      setConfirmedFor(null);
      setResult('saved');
    } catch (err) {
      // A connection that was valid when the page loaded may not be any more,
      // and the save then needs a confirmation the form did not ask for. The
      // space is read again before the refusal is shown, so the form has the
      // connections as they are. The edit stays: the state of a connection is
      // no part of the setting the edit started from. The form is still saving
      // meanwhile, so no later save is answered before this read.
      if (refusedForConnection(err)) await rereadMethodology();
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
      title={t('aidlcSourceCard.aiDLCSource')}
      badge={
        saved.isDefault && (
          <span className="inline-flex items-center rounded-full bg-muted px-2 py-0.5 text-2xs font-medium leading-4 text-muted-foreground">
            {t('intentConfigurationDialog.default')}
          </span>
        )
      }
      description={t('aidlcSourceCard.whereThisSpaceSNativeIntentsTake')}
    >
      {canEdit ? (
        <div className="space-y-4">
          <ReferenceInputs
            key={form.source.id}
            name="Source"
            allowUpstream
            draft={form.source}
            onChange={(source) => edit({ ...form, source })}
            providers={providers}
            disabled={saving}
            authType={authTypeOf(form.source, githubStatus)}
            onGithubPickerOpen={loadGithubAuthType}
            beforeConnect={beforeConnect}
            connectionState={connectionStateOf(form.source)}
          />
          {providers.length === 0 && (
            <p className="text-xs text-muted-foreground">
              {t('aidlcSourceCard.noProviderIsConnectedBecauseThisSpace')}
            </p>
          )}

          <div className="space-y-3">
            <div className="space-y-1">
              <p className="text-xs font-medium">{t('aidlcSourceCard.plugins')}</p>
              <p className="text-2xs text-muted-foreground">
                {t('aidlcSourceCard.aiDLCPluginsComposedOverTheSource')}
              </p>
            </div>
            {form.plugins.length > 0 && (
              <ol className="space-y-3">
                {form.plugins.map((plugin, index) => (
                  <li key={plugin.id} className="space-y-3 rounded-lg border p-3">
                    <ReferenceInputs
                      name={t('aidlcSourceCard.pluginValue', { value: index + 1 })}
                      draft={plugin}
                      onChange={setPlugin}
                      providers={providers}
                      disabled={saving}
                      authType={authTypeOf(plugin, githubStatus)}
                      onGithubPickerOpen={loadGithubAuthType}
                      beforeConnect={beforeConnect}
                      connectionState={connectionStateOf(plugin)}
                    />
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-7 gap-1.5 px-2 text-muted-foreground hover:text-destructive"
                      aria-label={t('aidlcSourceCard.removePluginValue', { value: index + 1 })}
                      onClick={() =>
                        edit({
                          ...form,
                          plugins: form.plugins.filter((row) => row.id !== plugin.id),
                        })
                      }
                      disabled={saving}
                    >
                      <Trash2 className="h-3.5 w-3.5" /> {t('aidlcSourceCard.removePlugin')}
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
                <Plus className="h-3.5 w-3.5" /> {t('aidlcSourceCard.addPlugin')}
              </Button>
              {form.plugins.length >= MAX_PLUGINS && (
                <span className="text-2xs text-muted-foreground">
                  {t('aidlcSourceCard.aSpaceHasAtMost')} {MAX_PLUGINS}{' '}
                  {t('aidlcSourceCard.plugins2')}
                </span>
              )}
            </div>
          </div>

          {delegated.length > 0 && (
            <label className="flex items-start gap-2 text-xs">
              <input
                type="checkbox"
                checked={confirmed}
                onChange={(event) => setConfirmedFor(event.target.checked ? delegationKey : null)}
                disabled={saving}
                className="mt-0.5 size-4 shrink-0 accent-primary"
              />
              <span>
                {t('aidlcSourceCard.iConfirmThatThisSpaceMayRead')}{' '}
                {delegated
                  .map(({ provider, repository }) => repoDisplayName(provider, repository))
                  .join(', ')}
                {uiI18n.t('aidlcSourceCard.itIsUsedOnlyToInstallThe')}
              </span>
            </label>
          )}

          <SaveStatusButton
            onClick={save}
            disabled={!complete || !(changed || reconnects) || (delegated.length > 0 && !confirmed)}
            saving={saving}
            label={t('aidlcSourceCard.saveAIDLCSource')}
            result={result}
            errorMessage={error}
          />
        </div>
      ) : (
        <div className="space-y-4">
          <div className="space-y-1.5">
            <p className="text-xs font-medium">{t('toolsRegistry.source')}</p>
            <ReferenceText reference={saved} connections={savedConnections} />
          </div>
          <div className="space-y-1.5">
            <p className="text-xs font-medium">{t('aidlcSourceCard.plugins')}</p>
            {saved.plugins.length === 0 ? (
              <p className="text-xs text-muted-foreground">{t('aidlcSourceCard.noPlugins')}</p>
            ) : (
              <ol className="space-y-2">
                {saved.plugins.map((plugin) => (
                  <li key={`${plugin.provider ?? ''}:${plugin.repository}`}>
                    <ReferenceText reference={plugin} connections={savedConnections} />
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
