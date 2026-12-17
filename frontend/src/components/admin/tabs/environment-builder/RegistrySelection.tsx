// The package registries one environment selects. The selection belongs to the
// environment, not to a revision: saving it builds no image, so it has its own
// Save button. Every selected definition is tested by the platform on save; a
// test that does not pass is shown with cause and fix and needs "Save anyway".

import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import { Package } from 'lucide-react';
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
import {
  RegistryCauseAndFix,
  RegistryVerificationStatus,
  testOutcomeTitle,
} from '@/components/admin/package-registries/RegistryStatus';
import {
  ENVIRONMENT_REGISTRY_STATEMENTS,
  FAMILY_LABELS,
  MODE_LABELS,
  PACKAGE_REGISTRIES_ADMIN_PATH,
  STANDARD_ENVIRONMENT_STATEMENT,
  countOf,
} from '@/components/admin/package-registries/registryText';
import {
  packageRegistriesService,
  registryFailureOf,
  type EnvironmentRegistrySelection,
  type PackageRegistry,
  type RegistryConflict,
  type RegistrySelectionTest,
} from '@/services/packageRegistries';

interface Props {
  environmentId: string;
  environmentName: string;
  /** The published revision: its image decides whether registries can be configured. */
  publishedRevisionId?: string | null;
  /** A retired environment cannot be changed. */
  retired?: boolean;
}

interface Problem {
  message: string;
  conflicts?: RegistryConflict[];
}

const sameSelection = (a: string[], b: string[]) =>
  a.length === b.length && a.toSorted().join('\n') === b.toSorted().join('\n');

function Statements({ withStandard }: { withStandard: boolean }) {
  return (
    <ul className="list-disc space-y-0.5 pl-4 text-xs text-muted-foreground">
      {ENVIRONMENT_REGISTRY_STATEMENTS.map((statement) => (
        <li key={statement}>{statement}</li>
      ))}
      {withStandard ? <li>{STANDARD_ENVIRONMENT_STATEMENT}</li> : null}
    </ul>
  );
}

function FailedTests({ tests }: { tests: RegistrySelectionTest[] }) {
  return (
    <ul className="space-y-2">
      {tests.map((entry) => (
        <li key={entry.registryId} className="space-y-0.5">
          <p className="font-medium text-foreground">
            {entry.name} ({FAMILY_LABELS[entry.family]}): {testOutcomeTitle(entry.test)}
          </p>
          <RegistryCauseAndFix test={entry.test} />
        </li>
      ))}
    </ul>
  );
}

export function RegistrySelection({
  environmentId,
  environmentName,
  publishedRevisionId = null,
  retired = false,
}: Props) {
  const [loadState, setLoadState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [loadError, setLoadError] = useState('');
  const [selection, setSelection] = useState<EnvironmentRegistrySelection | null>(null);
  const [catalogue, setCatalogue] = useState<PackageRegistry[]>([]);
  const [checked, setChecked] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [failedTests, setFailedTests] = useState<RegistrySelectionTest[]>([]);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [savedTests, setSavedTests] = useState<RegistrySelectionTest[] | null>(null);
  const requestRef = useRef(0);
  // State alone lets a second click through before the next render.
  const busyRef = useRef(false);
  const loadedRef = useRef(false);
  const publishedRef = useRef(publishedRevisionId);

  const load = useCallback(async () => {
    const request = ++requestRef.current;
    try {
      const [current, all] = await Promise.all([
        packageRegistriesService.getSelection(environmentId),
        packageRegistriesService.list(),
      ]);
      if (request !== requestRef.current) return;
      const known = new Set(all.registries.map((registry) => registry.registryId));
      // The answer about the selection carries the sandbox warning of each
      // selected definition; keep it when the catalogue has none.
      const selected = new Map(
        current.registries.map((registry) => [registry.registryId, registry]),
      );
      setSelection(current);
      setCatalogue(
        all.registries.map((registry) => ({
          ...registry,
          sandboxWarning:
            registry.sandboxWarning ?? selected.get(registry.registryId)?.sandboxWarning,
        })),
      );
      setChecked(current.registryIds.filter((id) => known.has(id)));
      loadedRef.current = true;
      setLoadState('ready');
    } catch (error) {
      if (request !== requestRef.current) return;
      setLoadError(
        registryFailureOf(error, 'The package registries of this environment could not be loaded.')
          .message,
      );
      setLoadState('error');
    }
  }, [environmentId]);

  useEffect(() => {
    setLoadState('loading');
    void load();
    return () => {
      requestRef.current += 1;
    };
  }, [load]);

  // This tab stays mounted while revisions are built and published. When
  // another revision is published, only the answer about its image is read
  // again, so that choices that are not saved yet stay as they are.
  useEffect(() => {
    if (publishedRef.current === publishedRevisionId) return undefined;
    publishedRef.current = publishedRevisionId;
    if (!loadedRef.current) {
      // Nothing is shown yet: read everything for the new revision.
      void load();
      return undefined;
    }
    let superseded = false;
    packageRegistriesService.getSelection(environmentId).then(
      (fresh) => {
        if (superseded) return;
        setSelection(
          (current) => current && { ...current, runtimeSupported: fresh.runtimeSupported },
        );
      },
      (error: unknown) => {
        if (superseded) return;
        const reason = registryFailureOf(error, '').message;
        setProblem({
          message: `Another revision was published, and it could not be read whether its image can configure package registries. Reload the page.${reason ? ` Reason: ${reason}` : ''}`,
        });
      },
    );
    return () => {
      superseded = true;
    };
  }, [environmentId, publishedRevisionId, load]);

  const save = async (saveAnyway: boolean) => {
    if (busyRef.current || !selection) return;
    busyRef.current = true;
    setSaving(true);
    setProblem(null);
    setSavedTests(null);
    try {
      const result = await packageRegistriesService.saveSelection(environmentId, checked, {
        saveAnyway,
      });
      const saved = new Map(result.registries.map((registry) => [registry.registryId, registry]));
      setSelection({
        ...selection,
        registryIds: result.registryIds,
        registries: result.registries,
        missingRegistryIds: [],
      });
      // The save tested the selected definitions: show their new status.
      setCatalogue((current) =>
        current.map((registry) => {
          const fresh = saved.get(registry.registryId);
          return fresh ? { ...fresh, environments: registry.environments } : registry;
        }),
      );
      setChecked(result.registryIds);
      setFailedTests([]);
      setSavedTests(result.tests ?? []);
    } catch (error) {
      const failure = registryFailureOf(error, 'The selection could not be saved.');
      const needConfirmation = failure.tests.filter((entry) => entry.needsConfirmation);
      if (failure.code === 'PACKAGE_REGISTRY_TEST_FAILED' && needConfirmation.length > 0) {
        setFailedTests(needConfirmation);
        setConfirmOpen(true);
      } else if (failure.code === 'PACKAGE_REGISTRY_CONFLICT') {
        setFailedTests([]);
        setProblem({
          message: 'The selection was not saved: these registries cannot be selected together.',
          conflicts: failure.conflicts.length > 0 ? failure.conflicts : [failure],
        });
      } else {
        setFailedTests([]);
        setProblem({ message: failure.message });
      }
    } finally {
      busyRef.current = false;
      setSaving(false);
    }
  };

  const toggle = (registryId: string, on: boolean) => {
    setSavedTests(null);
    setProblem(null);
    setFailedTests([]);
    setChecked((current) =>
      on
        ? current.includes(registryId)
          ? current
          : [...current, registryId]
        : current.filter((id) => id !== registryId),
    );
  };

  const heading = (
    <div className="space-y-1">
      <h3 className="text-sm font-semibold">Package registries</h3>
      <p className="text-xs text-muted-foreground">
        The internal registries that agents of “{environmentName}” download packages from.
      </p>
    </div>
  );

  if (loadState === 'loading') {
    return (
      <div className="space-y-4">
        {heading}
        <LoadingState label="Loading package registries" />
      </div>
    );
  }
  if (loadState === 'error' || !selection) {
    return (
      <div className="space-y-4">
        {heading}
        <ErrorState
          size="section"
          title="The package registries could not be loaded"
          description={loadError}
          onRetry={() => {
            setLoadState('loading');
            void load();
          }}
        />
      </div>
    );
  }

  if (!selection.selectable) {
    return (
      <div className="space-y-4" data-testid="registry-selection">
        {heading}
        <Alert tone="neutral" data-testid="registry-selection-read-only">
          <AlertDescription>{STANDARD_ENVIRONMENT_STATEMENT}</AlertDescription>
        </Alert>
        <Statements withStandard={false} />
      </div>
    );
  }

  const limit = selection.limit;
  const atLimit = checked.length >= limit;
  const dirty = !sameSelection(checked, selection.registryIds);
  const missing = selection.missingRegistryIds.length;
  const unconfirmedSaves = (savedTests ?? []).filter((entry) => !entry.test.passed);

  return (
    <div className="space-y-4" data-testid="registry-selection">
      {heading}
      <Statements withStandard />

      {retired ? (
        <Alert tone="neutral" data-testid="registry-selection-read-only">
          <AlertDescription>
            This environment is retired. Its package registries cannot be changed.
          </AlertDescription>
        </Alert>
      ) : null}

      {selection.runtimeSupported ? null : (
        <Alert tone="warning" data-testid="registry-selection-runtime-warning">
          <AlertDescription>
            The published image of this environment is too old to configure package registries.
            Rebuild the environment and publish the new revision before a selection can be saved.
          </AlertDescription>
        </Alert>
      )}

      {missing > 0 ? (
        <Alert tone="warning" data-testid="registry-selection-missing-warning">
          <AlertDescription>
            {countOf(missing, 'selected registry', 'selected registries')} no longer{' '}
            {missing === 1 ? 'exists' : 'exist'} in the catalogue. Intents of this environment
            cannot start until the selection is saved again. Save to remove{' '}
            {missing === 1 ? 'it' : 'them'} from this environment.
          </AlertDescription>
        </Alert>
      ) : null}

      {catalogue.length === 0 ? (
        <EmptyState
          size="section"
          icon={Package}
          title="No package registries are defined yet"
          description="A platform administrator adds registries on the Package registries tab of Platform Admin. Afterwards they can be selected here."
          action={
            <Button asChild variant="outline" size="sm">
              <Link
                to={PACKAGE_REGISTRIES_ADMIN_PATH}
                data-testid="registry-selection-catalogue-link"
              >
                Open Package registries
              </Link>
            </Button>
          }
        />
      ) : (
        <fieldset className="space-y-2" aria-describedby="registry-selection-count">
          <legend className="text-xs font-medium">Registries of this environment</legend>
          <p id="registry-selection-count" className="text-xs text-muted-foreground">
            {checked.length} of {limit} selected.
            {atLimit
              ? ` The limit of ${countOf(limit, 'registry', 'registries')} per environment is reached. Clear a registry to select another.`
              : ''}
          </p>
          <ul className="space-y-2">
            {catalogue.map((registry) => {
              const isChecked = checked.includes(registry.registryId);
              const inputId = `registry-selection-${registry.registryId}`;
              return (
                <li key={registry.registryId} className="space-y-2 rounded-lg border p-3">
                  <div className="flex items-start gap-2">
                    <input
                      id={inputId}
                      type="checkbox"
                      checked={isChecked}
                      onChange={(event) => toggle(registry.registryId, event.target.checked)}
                      disabled={
                        retired ||
                        saving ||
                        (!isChecked && (atLimit || !selection.runtimeSupported))
                      }
                      className="mt-0.5 h-4 w-4 accent-primary"
                      data-testid={`registry-selection-checkbox-${registry.registryId}`}
                    />
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <label htmlFor={inputId} className="cursor-pointer text-xs font-medium">
                          {registry.name}
                        </label>
                        <Badge variant="outline" size="sm">
                          {FAMILY_LABELS[registry.family]}
                        </Badge>
                        <Badge variant="secondary" size="sm">
                          {MODE_LABELS[registry.mode]}
                        </Badge>
                      </div>
                      <RegistryVerificationStatus verification={registry.verification} />
                    </div>
                  </div>
                  {registry.sandboxWarning && isChecked ? (
                    <Alert tone="warning">
                      <AlertDescription>{registry.sandboxWarning.message}</AlertDescription>
                    </Alert>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </fieldset>
      )}

      {saving ? (
        <p role="status" className="text-xs text-muted-foreground">
          Saving. The selected registries are tested first, which can take up to 30 seconds.
        </p>
      ) : null}

      {failedTests.length > 0 ? (
        <Alert
          tone="danger"
          live
          title="The selection was not saved"
          data-testid="registry-selection-test-failures"
        >
          <AlertDescription className="space-y-2">
            <p>
              The connection test of{' '}
              {countOf(failedTests.length, 'selected registry', 'selected registries')} did not
              pass. Correct the registry, or save anyway.
            </p>
            <FailedTests tests={failedTests} />
          </AlertDescription>
        </Alert>
      ) : null}

      {problem ? (
        <Alert tone="danger" live data-testid="registry-selection-error">
          <AlertDescription className="space-y-1">
            <p>{problem.message}</p>
            {problem.conflicts ? (
              <ul className="list-disc space-y-0.5 pl-4">
                {problem.conflicts.map((conflict, index) => (
                  <li key={index}>{conflict.message}</li>
                ))}
              </ul>
            ) : null}
          </AlertDescription>
        </Alert>
      ) : null}

      {savedTests ? (
        <Alert tone="success" data-testid="registry-selection-saved">
          <AlertDescription className="space-y-1">
            <p>The selection was saved. It applies to intents started from now on.</p>
            {unconfirmedSaves.length > 0 ? (
              <p>
                Saved without a passed connection test:{' '}
                {unconfirmedSaves.map((entry) => entry.name).join(', ')}.
              </p>
            ) : null}
          </AlertDescription>
        </Alert>
      ) : null}

      {retired || (catalogue.length === 0 && !dirty) ? null : (
        <Button
          type="button"
          size="sm"
          onClick={() => void save(false)}
          loading={saving}
          disabled={saving || !dirty}
          data-testid="registry-selection-save-button"
        >
          Save selection
        </Button>
      )}

      <AlertDialog open={confirmOpen} onOpenChange={setConfirmOpen}>
        <AlertDialogContent data-testid="registry-selection-save-anyway-dialog">
          <AlertDialogHeader>
            <AlertDialogTitle>
              Save the selection without a passed connection test?
            </AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="space-y-2 text-sm text-muted-foreground">
                <p>Nothing was saved yet.</p>
                <FailedTests tests={failedTests} />
                <p>
                  Saved anyway, agents of this environment may not be able to download packages from{' '}
                  {failedTests.length === 1 ? 'this registry' : 'these registries'}.
                </p>
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel data-testid="registry-selection-save-anyway-cancel-button">
              Go back
            </AlertDialogCancel>
            <AlertDialogAction
              onClick={() => void save(true)}
              data-testid="registry-selection-save-anyway-confirm-button"
            >
              Save anyway
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
