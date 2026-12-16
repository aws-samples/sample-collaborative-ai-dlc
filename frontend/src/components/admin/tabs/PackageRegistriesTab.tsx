// Platform Admin → Package registries: the catalogue of internal registries
// (Nexus / Artifactory for npm, Maven and Python) that custom environments
// can select. Each definition shows its verification status in words, can be
// tested again with the stored values, edited and deleted.

import { useCallback, useEffect, useRef, useState } from 'react';
import { Package, Plus } from 'lucide-react';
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
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { EmptyState, ErrorState, LoadingState } from '@/components/ui/empty-state';
import { SettingsCard } from '@/components/settings/SettingsCard';
import { RegistryForm } from '@/components/admin/package-registries/RegistryForm';
import {
  RegistryTestOutcome,
  RegistryVerificationStatus,
} from '@/components/admin/package-registries/RegistryStatus';
import {
  AUTH_LABELS,
  FAMILY_LABELS,
  MODE_LABELS,
  countOf,
} from '@/components/admin/package-registries/registryText';
import {
  packageRegistriesService,
  registryFailureOf,
  type PackageRegistry,
  type RegistryCatalogue,
  type RegistryEnvironmentRef,
  type RegistrySandboxWarning,
  type RegistrySaveResult,
  type RegistryTestResult,
} from '@/services/packageRegistries';

type View = { kind: 'list' } | { kind: 'create' } | { kind: 'edit'; registryId: string };

interface Notice {
  tone: 'success' | 'danger';
  message: string;
  test?: RegistryTestResult;
  sandboxWarning?: RegistrySandboxWarning;
}

interface RowResult {
  test?: RegistryTestResult;
  error?: string;
}

interface DeleteState {
  registry: PackageRegistry;
  // Undefined while the number is read; null when it is unknown.
  runningIntents: number | null | undefined;
  pending: boolean;
  error: string | null;
  environments: RegistryEnvironmentRef[];
}

const runningIntentsSentence = (count: number | null | undefined) => {
  if (count === undefined) return 'Counting the running intents that use it…';
  if (count === null) return 'The number of running intents that use it is unknown.';
  if (count === 0) return 'No running intent uses it.';
  return `${countOf(count, 'running intent')} ${count === 1 ? 'uses' : 'use'} it.`;
};

export function PackageRegistriesTab() {
  const [catalogue, setCatalogue] = useState<RegistryCatalogue | null>(null);
  const [loadState, setLoadState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [loadError, setLoadError] = useState('');
  const [view, setView] = useState<View>({ kind: 'list' });
  const [notice, setNotice] = useState<Notice | null>(null);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [rowResults, setRowResults] = useState<Record<string, RowResult>>({});
  const [deleting, setDeleting] = useState<DeleteState | null>(null);
  // Only the answer to the latest request is shown.
  const requestRef = useRef(0);
  const deletePendingRef = useRef(false);

  const load = useCallback(async () => {
    const request = ++requestRef.current;
    try {
      const result = await packageRegistriesService.list();
      if (request !== requestRef.current) return;
      setCatalogue(result);
      setLoadState('ready');
    } catch (error) {
      if (request !== requestRef.current) return;
      setLoadError(registryFailureOf(error, 'The package registries could not be loaded.').message);
      setLoadState('error');
    }
  }, []);

  useEffect(() => {
    void load();
    return () => {
      requestRef.current += 1;
    };
  }, [load]);

  const retry = () => {
    setLoadState('loading');
    void load();
  };

  const saved = ({ registry, test }: RegistrySaveResult) => {
    setView({ kind: 'list' });
    setRowResults({});
    setNotice({
      tone: 'success',
      message: `“${registry.name}” was saved.`,
      test,
      sandboxWarning: registry.sandboxWarning,
    });
    void load();
  };

  const retest = async (registry: PackageRegistry) => {
    if (testingId) return;
    setTestingId(registry.registryId);
    setRowResults((current) => ({ ...current, [registry.registryId]: {} }));
    try {
      const result = await packageRegistriesService.retest(registry.registryId);
      setCatalogue((current) =>
        current
          ? {
              ...current,
              registries: current.registries.map((entry) =>
                entry.registryId === registry.registryId
                  ? // The answer has no list of environments: keep the one shown.
                    { ...result.registry, environments: entry.environments }
                  : entry,
              ),
            }
          : current,
      );
      setRowResults((current) => ({ ...current, [registry.registryId]: { test: result.test } }));
    } catch (error) {
      setRowResults((current) => ({
        ...current,
        [registry.registryId]: {
          error: registryFailureOf(error, 'The connection test could not be started.').message,
        },
      }));
    } finally {
      setTestingId(null);
    }
  };

  const askDelete = (registry: PackageRegistry) => {
    setDeleting({
      registry,
      runningIntents: undefined,
      pending: false,
      error: null,
      environments: [],
    });
    const setCount = (runningIntents: number | null) =>
      setDeleting((current) =>
        current?.registry.registryId === registry.registryId
          ? { ...current, runningIntents }
          : current,
      );
    packageRegistriesService
      .get(registry.registryId)
      .then((detail) => setCount(detail.runningIntents))
      // The number is advice in the dialog, never a reason to block the delete.
      .catch(() => setCount(null));
  };

  const confirmDelete = async () => {
    if (!deleting || deletePendingRef.current) return;
    deletePendingRef.current = true;
    const { registry } = deleting;
    setDeleting({ ...deleting, pending: true, error: null, environments: [] });
    try {
      await packageRegistriesService.remove(registry.registryId, registry.revision);
      setDeleting(null);
      setRowResults({});
      setNotice({ tone: 'success', message: `“${registry.name}” was deleted.` });
      void load();
    } catch (error) {
      const failure = registryFailureOf(error, 'The registry could not be deleted.');
      if (failure.code === 'PACKAGE_REGISTRY_CHANGED') {
        setDeleting(null);
        setNotice({
          tone: 'danger',
          message: `“${registry.name}” was not deleted: someone else changed it since this list was loaded. The list was reloaded. Check the registry, then delete it again.`,
        });
        void load();
        return;
      }
      setDeleting((current) =>
        current
          ? {
              ...current,
              pending: false,
              error:
                failure.code === 'PACKAGE_REGISTRY_IN_USE'
                  ? `“${registry.name}” cannot be deleted while an environment selects it. Remove it from the package registries of these environments first:`
                  : failure.message,
              environments: failure.environments,
            }
          : current,
      );
    } finally {
      deletePendingRef.current = false;
    }
  };

  if (view.kind !== 'list') {
    return (
      <SettingsCard
        icon={<Package />}
        title={view.kind === 'edit' ? 'Edit package registry' : 'Add package registry'}
        description="An internal registry that agents download packages from during intents. The connection is tested before the definition is saved."
      >
        <RegistryForm
          key={view.kind === 'edit' ? view.registryId : 'create'}
          registryId={view.kind === 'edit' ? view.registryId : undefined}
          onSaved={saved}
          onCancel={() => setView({ kind: 'list' })}
        />
      </SettingsCard>
    );
  }

  const registries = catalogue?.registries ?? [];
  const max = catalogue?.limits.max ?? 0;
  const atLimit = catalogue !== null && registries.length >= max;

  return (
    <SettingsCard
      icon={<Package />}
      title="Package registries"
      description="Internal registries (for example Nexus or Artifactory) for npm, Maven and Python. A custom environment selects the registries its agents use; select them under Environments."
      headerAction={
        <Button
          type="button"
          size="sm"
          onClick={() => {
            setNotice(null);
            setView({ kind: 'create' });
          }}
          disabled={loadState !== 'ready' || atLimit}
          aria-describedby={atLimit ? 'package-registries-limit' : undefined}
          data-testid="package-registries-add-button"
        >
          <Plus aria-hidden="true" /> Add registry
        </Button>
      }
    >
      <div className="space-y-4">
        {atLimit ? (
          <p id="package-registries-limit" className="text-xs text-muted-foreground">
            The limit of {countOf(max, 'registry', 'registries')} is reached. Delete a registry to
            add another.
          </p>
        ) : null}

        {notice ? (
          <div className="space-y-2" data-testid="package-registries-notice">
            <Alert tone={notice.tone} live={notice.tone === 'danger'}>
              <AlertDescription>{notice.message}</AlertDescription>
            </Alert>
            {notice.test ? <RegistryTestOutcome test={notice.test} /> : null}
            {notice.sandboxWarning ? (
              <Alert tone="warning">
                <AlertDescription>{notice.sandboxWarning.message}</AlertDescription>
              </Alert>
            ) : null}
          </div>
        ) : null}

        {loadState === 'loading' ? <LoadingState label="Loading package registries" /> : null}

        {loadState === 'error' ? (
          <ErrorState
            size="section"
            live
            title="The package registries could not be loaded"
            description={loadError}
            onRetry={retry}
          />
        ) : null}

        {loadState === 'ready' && registries.length === 0 ? (
          <EmptyState
            size="section"
            icon={Package}
            title="No package registries yet"
            description="Add the internal registry your teams download packages from. Afterwards select it in a custom environment."
          />
        ) : null}

        {loadState === 'ready' && registries.length > 0 ? (
          <ul aria-label="Package registries" className="space-y-3">
            {registries.map((registry) => {
              const result = rowResults[registry.registryId];
              const environments = registry.environments ?? [];
              const testing = testingId === registry.registryId;
              return (
                <li
                  key={registry.registryId}
                  className="space-y-2 rounded-lg border p-4"
                  data-testid={`package-registries-item-${registry.registryId}`}
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <h3 className="text-sm font-semibold">{registry.name}</h3>
                        <Badge variant="outline" size="sm">
                          {FAMILY_LABELS[registry.family]}
                        </Badge>
                        <Badge variant="secondary" size="sm">
                          {MODE_LABELS[registry.mode]}
                        </Badge>
                      </div>
                      <p className="break-all font-mono text-xs text-muted-foreground">
                        {registry.url}
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Button
                        type="button"
                        variant="outline"
                        size="xs"
                        onClick={() => void retest(registry)}
                        loading={testing}
                        disabled={testingId !== null}
                        aria-label={`Test ${registry.name}`}
                        data-testid={`package-registries-test-button-${registry.registryId}`}
                      >
                        Test
                      </Button>
                      <Button
                        type="button"
                        variant="outline"
                        size="xs"
                        onClick={() => {
                          setNotice(null);
                          setView({ kind: 'edit', registryId: registry.registryId });
                        }}
                        aria-label={`Edit ${registry.name}`}
                        data-testid={`package-registries-edit-button-${registry.registryId}`}
                      >
                        Edit
                      </Button>
                      <Button
                        type="button"
                        variant="outline"
                        size="xs"
                        onClick={() => askDelete(registry)}
                        aria-label={`Delete ${registry.name}`}
                        data-testid={`package-registries-delete-button-${registry.registryId}`}
                      >
                        Delete
                      </Button>
                    </div>
                  </div>

                  <dl className="grid gap-x-6 gap-y-1 text-xs sm:grid-cols-2">
                    <div className="flex gap-1.5">
                      <dt className="text-muted-foreground">Authentication:</dt>
                      <dd>
                        {AUTH_LABELS[registry.auth.kind]}
                        {registry.auth.kind === 'basic' && registry.auth.username
                          ? ` (${registry.auth.username})`
                          : ''}
                      </dd>
                    </div>
                    <div className="flex gap-1.5">
                      <dt className="text-muted-foreground">CA certificate:</dt>
                      <dd>{registry.caSet ? 'Set' : 'Not set'}</dd>
                    </div>
                    {registry.scopes.length > 0 ? (
                      <div className="flex gap-1.5">
                        <dt className="text-muted-foreground">Scopes:</dt>
                        <dd>{registry.scopes.join(', ')}</dd>
                      </div>
                    ) : null}
                    <div className="flex gap-1.5">
                      <dt className="text-muted-foreground">Environments:</dt>
                      <dd>
                        {environments.length > 0
                          ? environments.map((environment) => environment.name).join(', ')
                          : 'Not selected by any environment'}
                      </dd>
                    </div>
                  </dl>

                  <RegistryVerificationStatus verification={registry.verification} />

                  {registry.sandboxWarning ? (
                    <Alert tone="warning">
                      <AlertDescription>{registry.sandboxWarning.message}</AlertDescription>
                    </Alert>
                  ) : null}

                  {testing ? (
                    <p role="status" className="text-xs text-muted-foreground">
                      Testing the connection of {registry.name}. This can take up to 30 seconds.
                    </p>
                  ) : null}
                  {result?.test ? (
                    <RegistryTestOutcome
                      test={result.test}
                      testId={`package-registries-test-result-${registry.registryId}`}
                    />
                  ) : null}
                  {result?.error ? (
                    <Alert tone="danger" live>
                      <AlertDescription>{result.error}</AlertDescription>
                    </Alert>
                  ) : null}
                </li>
              );
            })}
          </ul>
        ) : null}
      </div>

      <AlertDialog
        open={deleting !== null}
        onOpenChange={(open) => {
          if (!open && !deleting?.pending) setDeleting(null);
        }}
      >
        <AlertDialogContent data-testid="registry-delete-dialog">
          {deleting ? (
            <>
              <AlertDialogHeader>
                <AlertDialogTitle>Delete “{deleting.registry.name}”?</AlertDialogTitle>
                <AlertDialogDescription asChild>
                  <div className="space-y-2 text-sm text-muted-foreground">
                    <p>
                      The {FAMILY_LABELS[deleting.registry.family]} registry “
                      {deleting.registry.name}” is removed from the catalogue. This cannot be
                      undone.
                    </p>
                    <p role="status" data-testid="registry-delete-running-intents">
                      {runningIntentsSentence(deleting.runningIntents)}
                    </p>
                    {deleting.error ? (
                      <div role="alert" className="space-y-1 text-destructive">
                        <p>{deleting.error}</p>
                        {deleting.environments.length > 0 ? (
                          <ul className="list-disc pl-4">
                            {deleting.environments.map((environment) => (
                              <li key={environment.environmentId}>{environment.name}</li>
                            ))}
                          </ul>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel
                  disabled={deleting.pending}
                  data-testid="registry-delete-cancel-button"
                >
                  Cancel
                </AlertDialogCancel>
                <AlertDialogAction
                  variant="destructive"
                  disabled={deleting.pending}
                  aria-busy={deleting.pending || undefined}
                  onClick={(event) => {
                    // Stays open until the platform answered: a refusal is shown here.
                    event.preventDefault();
                    void confirmDelete();
                  }}
                  data-testid="registry-delete-confirm-button"
                >
                  {deleting.pending ? 'Deleting…' : 'Delete registry'}
                </AlertDialogAction>
              </AlertDialogFooter>
            </>
          ) : null}
        </AlertDialogContent>
      </AlertDialog>
    </SettingsCard>
  );
}
