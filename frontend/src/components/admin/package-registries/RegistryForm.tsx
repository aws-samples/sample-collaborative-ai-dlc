// Add or edit one package registry definition. The form explains each value
// where it is entered, tests the connection on request, and lets the platform
// test again on save: a test that does not pass is shown with its cause and
// fix, and saving then needs an explicit "Save anyway".

import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { ErrorState, LoadingState } from '@/components/ui/empty-state';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import {
  packageRegistriesService,
  registryFailureOf,
  type RegistryAuthKind,
  type RegistryCaCertificate,
  type RegistryConflict,
  type RegistryDetail,
  type RegistryFamily,
  type RegistryInput,
  type RegistryIssue,
  type RegistryMode,
  type RegistrySandboxWarning,
  type RegistrySaveResult,
  type RegistryTestResult,
} from '@/services/packageRegistries';
import {
  RegistryCauseAndFix,
  RegistryCertificateList,
  RegistryTestOutcome,
  testOutcomeTitle,
} from './RegistryStatus';
import {
  AUTH_LABELS,
  DEPENDENCY_CONFUSION_NOTE,
  FAMILY_LABELS,
  FAMILY_TOOLS,
  MODE_FAMILY_DETAILS,
  MODE_LABELS,
  MODE_SENTENCES,
  PYTHON_TOKEN_NOTE,
  READ_ONLY_ACCOUNT_ADVICE,
  REGISTRY_AUTH_KINDS,
  REGISTRY_FAMILIES,
  REGISTRY_MODES,
  REPLACE_IS_A_DEFAULT_NOTE,
  URL_EXAMPLES,
  countOf,
} from './registryText';

interface Props {
  /** The definition to edit. Absent to add one. */
  registryId?: string;
  onSaved: (result: RegistrySaveResult) => void;
  onCancel: () => void;
}

type FormField =
  | 'name'
  | 'family'
  | 'url'
  | 'mode'
  | 'scopes'
  | 'authKind'
  | 'username'
  | 'secret'
  | 'caPem';

interface FormValues {
  name: string;
  family: RegistryFamily;
  url: string;
  mode: RegistryMode;
  scopes: string;
  authKind: RegistryAuthKind;
  username: string;
  secret: string;
  caPem: string;
}

interface FormProblem {
  message: string;
  // Someone else changed the definition: the form offers to reload it.
  changed?: boolean;
  conflicts?: RegistryConflict[];
  issues?: RegistryIssue[];
}

const EMPTY_VALUES: FormValues = {
  name: '',
  family: 'npm',
  url: '',
  mode: 'replace',
  scopes: '',
  authKind: 'none',
  username: '',
  secret: '',
  caPem: '',
};

// Where the platform reports a problem (`issues[].field`) -> the form field.
const ISSUE_FIELDS: Record<string, FormField> = {
  name: 'name',
  family: 'family',
  url: 'url',
  mode: 'mode',
  scopes: 'scopes',
  'auth.kind': 'authKind',
  'auth.username': 'username',
  'auth.password': 'secret',
  'auth.token': 'secret',
  caPem: 'caPem',
};

const FIELD_ORDER: FormField[] = [
  'name',
  'family',
  'url',
  'mode',
  'scopes',
  'authKind',
  'username',
  'secret',
  'caPem',
];

// The values a connection test covers: a result no longer describes the form
// once one of them is edited.
const CONNECTION_FIELDS = new Set<FormField>([
  'family',
  'url',
  'authKind',
  'username',
  'secret',
  'caPem',
]);

const ID = 'registry-form';

const parseScopes = (text: string) =>
  text
    .split(/[\s,]+/)
    .map((scope) => scope.trim())
    .filter(Boolean);

const usesScopes = (values: FormValues) => values.family === 'npm' && values.mode === 'additional';

const inputOf = (values: FormValues): RegistryInput => {
  const auth: RegistryInput['auth'] = { kind: values.authKind };
  if (values.authKind === 'basic') {
    auth.username = values.username.trim();
    // An empty field is left out: on an edit that keeps the stored password.
    if (values.secret) auth.password = values.secret;
  }
  if (values.authKind === 'token' && values.secret) auth.token = values.secret;
  return {
    name: values.name,
    family: values.family,
    url: values.url.trim(),
    mode: values.mode,
    scopes: usesScopes(values) ? parseScopes(values.scopes) : [],
    auth,
    caPem: values.caPem.trim() ? values.caPem : null,
  };
};

const valuesOf = ({ registry }: RegistryDetail): FormValues => ({
  name: registry.name,
  family: registry.family,
  url: registry.url,
  mode: registry.mode,
  scopes: registry.scopes.join(', '),
  authKind: registry.auth.kind,
  username: registry.auth.username ?? '',
  secret: '',
  caPem: registry.caPem ?? '',
});

const focusTarget = (field: FormField, values: FormValues) => {
  if (field === 'family') return `${ID}-family-${values.family}`;
  if (field === 'mode') return `${ID}-mode-${values.mode}`;
  if (field === 'authKind') return `${ID}-auth-${values.authKind}`;
  return `${ID}-${field}`;
};

function FieldError({ id, message }: { id: string; message?: string }) {
  if (!message) return null;
  return (
    <p id={id} role="alert" className="text-xs text-destructive">
      {message}
    </p>
  );
}

function Help({ id, children }: { id?: string; children: ReactNode }) {
  return (
    <p id={id} className="text-[11px] leading-relaxed text-muted-foreground">
      {children}
    </p>
  );
}

const describedBy = (...ids: (string | false | null | undefined)[]) =>
  ids.filter(Boolean).join(' ') || undefined;

export function RegistryForm({ registryId, onSaved, onCancel }: Props) {
  const editing = Boolean(registryId);
  const [detail, setDetail] = useState<RegistryDetail | null>(null);
  const [loadState, setLoadState] = useState<'loading' | 'ready' | 'error'>(
    registryId ? 'loading' : 'ready',
  );
  const [loadError, setLoadError] = useState('');
  const [reloadKey, setReloadKey] = useState(0);
  const [values, setValues] = useState<FormValues>(EMPTY_VALUES);
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<FormField, string>>>({});
  const [focusField, setFocusField] = useState<FormField | null>(null);
  const [problem, setProblem] = useState<FormProblem | null>(null);
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testResult, setTestResult] = useState<RegistryTestResult | null>(null);
  const [certificates, setCertificates] = useState<RegistryCaCertificate[]>([]);
  const [sandboxWarning, setSandboxWarning] = useState<RegistrySandboxWarning | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  // State alone lets a second click through before the next render.
  const busyRef = useRef(false);

  useEffect(() => {
    if (!registryId) return undefined;
    let active = true;
    setLoadState('loading');
    packageRegistriesService
      .get(registryId)
      .then((result) => {
        if (!active) return;
        setDetail(result);
        setValues(valuesOf(result));
        setCertificates(result.registry.caCertificates ?? []);
        setSandboxWarning(result.registry.sandboxWarning ?? null);
        setFieldErrors({});
        setProblem(null);
        setTestResult(null);
        setLoadState('ready');
      })
      .catch((error: unknown) => {
        if (!active) return;
        setLoadError(registryFailureOf(error, 'The registry could not be loaded.').message);
        setLoadState('error');
      });
    return () => {
      active = false;
    };
  }, [registryId, reloadKey]);

  // After the platform reported problems, move to the first field that has one.
  useEffect(() => {
    if (!focusField) return;
    document.getElementById(focusTarget(focusField, values))?.focus();
    setFocusField(null);
  }, [focusField, values]);

  const update = <K extends FormField>(field: K, value: FormValues[K]) => {
    setValues((current) => ({ ...current, [field]: value }));
    setFieldErrors((current) => {
      if (!current[field]) return current;
      const next = { ...current };
      delete next[field];
      return next;
    });
    if (CONNECTION_FIELDS.has(field)) {
      setTestResult(null);
      if (field === 'url' || field === 'family') setSandboxWarning(null);
      if (field === 'caPem') setCertificates([]);
    }
  };

  // Shows the reported issues at their fields; returns the ones without a field.
  const showIssues = (issues: RegistryIssue[]) => {
    const errors: Partial<Record<FormField, string>> = {};
    const unplaced: RegistryIssue[] = [];
    for (const issue of issues) {
      const field = ISSUE_FIELDS[issue.field];
      if (!field) {
        unplaced.push(issue);
        continue;
      }
      errors[field] = errors[field] ? `${errors[field]} ${issue.message}` : issue.message;
    }
    setFieldErrors(errors);
    setFocusField(FIELD_ORDER.find((field) => errors[field]) ?? null);
    return unplaced;
  };

  const runTest = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setTesting(true);
    setProblem(null);
    setTestResult(null);
    try {
      const result = await packageRegistriesService.testInput(inputOf(values), registryId);
      setFieldErrors({});
      setTestResult(result.test);
      setCertificates(result.caCertificates ?? []);
      setSandboxWarning(result.sandboxWarning ?? null);
    } catch (error) {
      const failure = registryFailureOf(error, 'The connection test could not be started.');
      const unplaced = showIssues(failure.issues);
      if (failure.issues.length === 0 || unplaced.length > 0) {
        setProblem({ message: failure.message, issues: unplaced });
      } else {
        setProblem({ message: 'Correct the marked fields, then test the connection again.' });
      }
    } finally {
      busyRef.current = false;
      setTesting(false);
    }
  };

  const save = async (saveAnyway: boolean) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setSaving(true);
    setProblem(null);
    try {
      const input = inputOf(values);
      const result =
        registryId && detail
          ? await packageRegistriesService.update(
              registryId,
              { ...input, revision: detail.registry.revision },
              { saveAnyway },
            )
          : await packageRegistriesService.create(input, { saveAnyway });
      onSaved(result);
    } catch (error) {
      const failure = registryFailureOf(error, 'The registry could not be saved.');
      if (failure.code === 'PACKAGE_REGISTRY_TEST_FAILED' && failure.test) {
        setFieldErrors({});
        setTestResult(failure.test);
        setConfirmOpen(true);
      } else if (failure.code === 'PACKAGE_REGISTRY_CHANGED') {
        setProblem({
          message:
            'Someone else changed this registry while you were editing it. Nothing was saved. Reload the registry to see the current values; the values typed here are replaced.',
          changed: true,
        });
      } else if (failure.code === 'PACKAGE_REGISTRY_CONFLICT') {
        setProblem({
          message:
            'Nothing was saved: the change conflicts with another registry that an environment selects.',
          conflicts: failure.conflicts.length > 0 ? failure.conflicts : [failure],
        });
      } else if (failure.issues.length > 0) {
        const unplaced = showIssues(failure.issues);
        setProblem({
          message: 'Nothing was saved. Correct the marked fields, then save again.',
          issues: unplaced,
        });
      } else {
        setProblem({ message: failure.message });
      }
    } finally {
      busyRef.current = false;
      setSaving(false);
    }
  };

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void save(false);
  };

  if (loadState === 'loading') return <LoadingState label="Loading the registry" lines={5} />;
  if (loadState === 'error') {
    return (
      <ErrorState
        size="section"
        title="The registry could not be loaded"
        description={loadError}
        onRetry={() => setReloadKey((key) => key + 1)}
        secondaryAction={
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={onCancel}
            data-testid="registry-form-cancel-button"
          >
            Back to the list
          </Button>
        }
      />
    );
  }

  const busy = testing || saving;
  const stored = detail?.registry;
  const examples = URL_EXAMPLES[values.family];
  const secretLabel = values.authKind === 'token' ? 'Token' : 'Password';
  const secretWord = values.authKind === 'token' ? 'token' : 'password';
  const storedSecretKept =
    stored?.auth.secretSet === true && stored.auth.kind === values.authKind && !values.secret;
  const storedSecretOfOtherKind =
    stored?.auth.secretSet === true && stored.auth.kind !== values.authKind;
  const error = (field: FormField) => fieldErrors[field];
  const errorId = (field: FormField) => `${ID}-${field}-error`;

  return (
    <form
      onSubmit={submit}
      noValidate
      aria-label={editing ? 'Edit package registry' : 'Add package registry'}
      className="space-y-6"
    >
      {stored ? (
        <Alert tone="neutral" data-testid="registry-form-usage">
          <AlertDescription className="space-y-1">
            <p>
              {detail.runningIntents === null
                ? 'The number of running intents that use this registry is unknown.'
                : detail.runningIntents === 0
                  ? 'No running intent uses this registry.'
                  : `${countOf(detail.runningIntents, 'running intent')} ${
                      detail.runningIntents === 1 ? 'uses' : 'use'
                    } this registry.`}{' '}
              A saved change applies from the next stage of running intents. A change of mode or
              scopes that conflicts with another registry of their environment fails their next
              stage.
            </p>
            {detail.environments.length > 0 ? (
              <p>
                Selected by: {detail.environments.map((environment) => environment.name).join(', ')}
                .
              </p>
            ) : null}
          </AlertDescription>
        </Alert>
      ) : null}

      <div className="space-y-1.5">
        <label htmlFor={`${ID}-name`} className="text-xs font-medium">
          Name
        </label>
        <Input
          id={`${ID}-name`}
          value={values.name}
          onChange={(event) => update('name', event.target.value)}
          autoComplete="off"
          aria-invalid={error('name') ? true : undefined}
          aria-describedby={describedBy(`${ID}-name-help`, error('name') && errorId('name'))}
          data-testid="registry-form-name-input"
        />
        <Help id={`${ID}-name-help`}>
          How administrators and space members see this registry, for example “Corp npm”. Names are
          unique.
        </Help>
        <FieldError id={errorId('name')} message={error('name')} />
      </div>

      <fieldset
        role="radiogroup"
        aria-invalid={error('family') ? true : undefined}
        aria-describedby={describedBy(
          editing && `${ID}-family-help`,
          error('family') && errorId('family'),
        )}
        className="space-y-2"
      >
        <legend className="text-xs font-medium">Tool family</legend>
        {REGISTRY_FAMILIES.map((family) => (
          <label key={family} className="flex cursor-pointer items-start gap-2">
            <input
              id={`${ID}-family-${family}`}
              type="radio"
              name={`${ID}-family`}
              checked={values.family === family}
              onChange={() => update('family', family)}
              disabled={editing}
              className="mt-0.5 accent-primary"
              data-testid={`registry-form-family-${family}-radio`}
            />
            <span className="text-xs">
              <span className="font-medium">{FAMILY_LABELS[family]}</span>
              <span className="block text-muted-foreground">{FAMILY_TOOLS[family]}</span>
            </span>
          </label>
        ))}
        {editing ? (
          <Help id={`${ID}-family-help`}>The tool family cannot change after creation.</Help>
        ) : null}
        <FieldError id={errorId('family')} message={error('family')} />
      </fieldset>

      <div className="space-y-1.5">
        <label htmlFor={`${ID}-url`} className="text-xs font-medium">
          Registry URL
        </label>
        <Input
          id={`${ID}-url`}
          type="url"
          value={values.url}
          onChange={(event) => update('url', event.target.value)}
          placeholder={examples.nexus}
          autoComplete="off"
          spellCheck={false}
          aria-invalid={error('url') ? true : undefined}
          aria-describedby={describedBy(`${ID}-url-help`, error('url') && errorId('url'))}
          data-testid="registry-form-url-input"
        />
        <div id={`${ID}-url-help`} className="space-y-0.5">
          <Help>
            The address of the {FAMILY_LABELS[values.family]} repository, without a user name,
            password or query. An http:// address is accepted only without authentication.
          </Help>
          <Help>
            Nexus example: <code className="break-all">{examples.nexus}</code>
          </Help>
          <Help>
            Artifactory example: <code className="break-all">{examples.artifactory}</code>
          </Help>
        </div>
        <FieldError id={errorId('url')} message={error('url')} />
      </div>

      <fieldset
        role="radiogroup"
        aria-invalid={error('mode') ? true : undefined}
        aria-describedby={describedBy(`${ID}-mode-help`, error('mode') && errorId('mode'))}
        className="space-y-2"
      >
        <legend className="text-xs font-medium">Mode</legend>
        {REGISTRY_MODES.map((mode) => (
          <label key={mode} className="flex cursor-pointer items-start gap-2">
            <input
              id={`${ID}-mode-${mode}`}
              type="radio"
              name={`${ID}-mode`}
              checked={values.mode === mode}
              onChange={() => update('mode', mode)}
              className="mt-0.5 accent-primary"
              data-testid={`registry-form-mode-${mode}-radio`}
            />
            <span className="text-xs">
              <span className="font-medium">{MODE_LABELS[mode]}</span>
              <span className="block text-muted-foreground">
                {MODE_SENTENCES[mode]} {MODE_FAMILY_DETAILS[mode][values.family]}
              </span>
            </span>
          </label>
        ))}
        <Help id={`${ID}-mode-help`}>{REPLACE_IS_A_DEFAULT_NOTE}</Help>
        <FieldError id={errorId('mode')} message={error('mode')} />
        {values.mode === 'additional' && values.family !== 'npm' ? (
          <Alert tone="warning" data-testid="registry-form-dependency-confusion-note">
            <AlertDescription>{DEPENDENCY_CONFUSION_NOTE}</AlertDescription>
          </Alert>
        ) : null}
      </fieldset>

      {usesScopes(values) ? (
        <div className="space-y-1.5">
          <label htmlFor={`${ID}-scopes`} className="text-xs font-medium">
            Scopes
          </label>
          <Input
            id={`${ID}-scopes`}
            value={values.scopes}
            onChange={(event) => update('scopes', event.target.value)}
            placeholder="@acme, @acme-internal"
            autoComplete="off"
            spellCheck={false}
            aria-invalid={error('scopes') ? true : undefined}
            aria-describedby={describedBy(
              `${ID}-scopes-help`,
              error('scopes') && errorId('scopes'),
            )}
            data-testid="registry-form-scopes-input"
          />
          <Help id={`${ID}-scopes-help`}>
            The npm scopes this registry serves, separated by commas or spaces. At least one, each
            in the form @name. Packages of every other scope keep using the default registry.
          </Help>
          <FieldError id={errorId('scopes')} message={error('scopes')} />
        </div>
      ) : null}

      <fieldset
        role="radiogroup"
        aria-invalid={error('authKind') ? true : undefined}
        aria-describedby={describedBy(`${ID}-auth-help`, error('authKind') && errorId('authKind'))}
        className="space-y-2"
      >
        <legend className="text-xs font-medium">Authentication</legend>
        {REGISTRY_AUTH_KINDS.map((kind) => (
          <label key={kind} className="flex cursor-pointer items-center gap-2 text-xs">
            <input
              id={`${ID}-auth-${kind}`}
              type="radio"
              name={`${ID}-auth`}
              checked={values.authKind === kind}
              onChange={() => update('authKind', kind)}
              className="accent-primary"
              data-testid={`registry-form-auth-${kind}-radio`}
            />
            <span className="font-medium">{AUTH_LABELS[kind]}</span>
          </label>
        ))}
        <Help id={`${ID}-auth-help`}>
          {values.authKind === 'none'
            ? 'The registry is read without signing in.'
            : READ_ONLY_ACCOUNT_ADVICE}
        </Help>
        <FieldError id={errorId('authKind')} message={error('authKind')} />
        {values.authKind === 'token' && values.family === 'python' ? (
          <Alert tone="info" data-testid="registry-form-python-token-note">
            <AlertDescription>{PYTHON_TOKEN_NOTE}</AlertDescription>
          </Alert>
        ) : null}
      </fieldset>

      {values.authKind === 'basic' ? (
        <div className="space-y-1.5">
          <label htmlFor={`${ID}-username`} className="text-xs font-medium">
            User name
          </label>
          <Input
            id={`${ID}-username`}
            value={values.username}
            onChange={(event) => update('username', event.target.value)}
            autoComplete="off"
            spellCheck={false}
            aria-invalid={error('username') ? true : undefined}
            aria-describedby={describedBy(error('username') && errorId('username'))}
            data-testid="registry-form-username-input"
          />
          <FieldError id={errorId('username')} message={error('username')} />
        </div>
      ) : null}

      {values.authKind === 'none' ? null : (
        <div className="space-y-1.5">
          <label htmlFor={`${ID}-secret`} className="text-xs font-medium">
            {secretLabel}
          </label>
          <Input
            id={`${ID}-secret`}
            type="password"
            value={values.secret}
            onChange={(event) => update('secret', event.target.value)}
            autoComplete="new-password"
            aria-invalid={error('secret') ? true : undefined}
            aria-describedby={describedBy(
              `${ID}-secret-help`,
              error('secret') && errorId('secret'),
            )}
            data-testid="registry-form-secret-input"
          />
          <Help id={`${ID}-secret-help`}>
            {storedSecretKept
              ? `A ${secretWord} is stored. Leave this field empty to keep it, or enter a new one to replace it.`
              : storedSecretOfOtherKind
                ? `Enter the ${secretWord}: the stored secret belongs to the previous kind of authentication and is replaced.`
                : `The ${secretWord} is stored encrypted and is never shown again.`}
          </Help>
          <FieldError id={errorId('secret')} message={error('secret')} />
        </div>
      )}

      <div className="space-y-1.5">
        <label htmlFor={`${ID}-caPem`} className="text-xs font-medium">
          CA certificate (optional)
        </label>
        <Textarea
          id={`${ID}-caPem`}
          value={values.caPem}
          onChange={(event) => update('caPem', event.target.value)}
          rows={5}
          spellCheck={false}
          placeholder={'-----BEGIN CERTIFICATE-----\n…\n-----END CERTIFICATE-----'}
          className="font-mono text-xs"
          aria-invalid={error('caPem') ? true : undefined}
          aria-describedby={describedBy(`${ID}-caPem-help`, error('caPem') && errorId('caPem'))}
          data-testid="registry-form-ca-textarea"
        />
        <Help id={`${ID}-caPem-help`}>
          Needed only when the registry’s certificate is signed by your own certificate authority.
          Paste one or more certificates in PEM form. Subject and expiry of each certificate are
          shown after a connection test.
        </Help>
        <FieldError id={errorId('caPem')} message={error('caPem')} />
        <RegistryCertificateList certificates={certificates} />
      </div>

      <div className="space-y-3">
        {testing ? (
          <p role="status" className="text-xs text-muted-foreground">
            Testing the connection. This can take up to 30 seconds.
          </p>
        ) : null}
        {saving ? (
          <p role="status" className="text-xs text-muted-foreground">
            Saving. The connection is tested first, which can take up to 30 seconds.
          </p>
        ) : null}
        {testResult ? (
          <RegistryTestOutcome test={testResult} testId="registry-form-test-result" />
        ) : null}
        {sandboxWarning ? (
          <Alert tone="warning" data-testid="registry-form-sandbox-warning">
            <AlertDescription>{sandboxWarning.message}</AlertDescription>
          </Alert>
        ) : null}
        {problem ? (
          <Alert
            tone="danger"
            live
            data-testid="registry-form-error"
            action={
              problem.changed ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setReloadKey((key) => key + 1)}
                  data-testid="registry-form-reload-button"
                >
                  Reload registry
                </Button>
              ) : undefined
            }
          >
            <AlertDescription className="space-y-1">
              <p>{problem.message}</p>
              {problem.conflicts || problem.issues?.length ? (
                <ul className="list-disc space-y-0.5 pl-4">
                  {problem.conflicts?.map((conflict, index) => (
                    <li key={`conflict-${index}`}>{conflict.message}</li>
                  ))}
                  {problem.issues?.map((issue, index) => (
                    <li key={`issue-${index}`}>{issue.message}</li>
                  ))}
                </ul>
              ) : null}
            </AlertDescription>
          </Alert>
        ) : null}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="submit"
          loading={saving}
          disabled={busy}
          data-testid="registry-form-submit-button"
        >
          {editing ? 'Save changes' : 'Save registry'}
        </Button>
        <Button
          type="button"
          variant="outline"
          onClick={() => void runTest()}
          loading={testing}
          disabled={busy}
          data-testid="registry-form-test-button"
        >
          Test connection
        </Button>
        <Button
          type="button"
          variant="ghost"
          onClick={onCancel}
          disabled={saving}
          data-testid="registry-form-cancel-button"
        >
          Cancel
        </Button>
      </div>

      <AlertDialog open={confirmOpen} onOpenChange={setConfirmOpen}>
        <AlertDialogContent data-testid="registry-form-save-anyway-dialog">
          <AlertDialogHeader>
            <AlertDialogTitle>Save without a passed connection test?</AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="space-y-2 text-sm text-muted-foreground">
                {testResult ? (
                  <>
                    <p>{testOutcomeTitle(testResult)}. Nothing was saved yet.</p>
                    <RegistryCauseAndFix test={testResult} />
                  </>
                ) : null}
                <p>
                  Saved anyway, the registry is marked “Not verified” and agents may not be able to
                  download packages from it.
                </p>
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel data-testid="registry-form-save-anyway-cancel-button">
              Go back and correct
            </AlertDialogCancel>
            <AlertDialogAction
              onClick={() => void save(true)}
              data-testid="registry-form-save-anyway-confirm-button"
            >
              Save anyway
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </form>
  );
}
