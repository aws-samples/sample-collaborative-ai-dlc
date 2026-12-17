// The registry selection of one environment on a mocked service: what it
// explains, what it saves, and how a failed test or a conflict is shown.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';

const service = vi.hoisted(() => ({
  list: vi.fn(),
  getSelection: vi.fn(),
  saveSelection: vi.fn(),
}));
vi.mock('@/services/packageRegistries', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/packageRegistries')>()),
  packageRegistriesService: service,
}));

import {
  FAILED_TEST,
  NOT_RUN_TEST,
  PASSED_TEST,
  catalogueFixture,
  registryApiError,
  registryFixture,
  selectionFixture,
} from '@/test/packageRegistryFixtures';
import { RegistrySelection } from './RegistrySelection';

const WARNING = 'Agents cannot reach this registry until nexus.example.com is allowed.';

const npm = registryFixture();
const maven = registryFixture({
  registryId: 'reg-maven',
  name: 'Corp maven',
  family: 'maven',
  url: 'https://nexus.example.com/repository/maven-public/',
  sandboxWarning: { host: 'nexus.example.com', message: WARNING },
});
const python = registryFixture({
  registryId: 'reg-python',
  name: 'Corp python',
  family: 'python',
  mode: 'additional',
  verification: { status: 'failed', testedAt: null, category: null, override: null },
});

const selectionTest = (
  registry: typeof npm,
  test: typeof PASSED_TEST,
  needsConfirmation = !test.passed,
) => ({
  registryId: registry.registryId,
  name: registry.name,
  family: registry.family,
  needsConfirmation,
  test,
});

const renderSelection = (props: { retired?: boolean } = {}) =>
  render(
    <MemoryRouter>
      <RegistrySelection environmentId="java" environmentName="Java 21" {...props} />
    </MemoryRouter>,
  );

const checkbox = (registryId: string) =>
  screen.getByTestId(`registry-selection-checkbox-${registryId}`);
const saveButton = () => screen.getByTestId('registry-selection-save-button');
const ready = () => screen.findByTestId('registry-selection');

beforeEach(() => {
  vi.clearAllMocks();
  service.list.mockResolvedValue(catalogueFixture([npm, maven, python]));
  service.getSelection.mockResolvedValue(selectionFixture());
});

describe('RegistrySelection', () => {
  it('lists the catalogue, marks the saved selection and states what a selection means', async () => {
    service.getSelection.mockResolvedValue(
      selectionFixture({ registryIds: ['reg-npm'], registries: [npm] }),
    );
    renderSelection();

    await ready();
    expect(service.getSelection).toHaveBeenCalledWith('java');
    expect(checkbox('reg-npm')).toBeChecked();
    expect(checkbox('reg-maven')).not.toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Corp maven' })).toBe(checkbox('reg-maven'));
    expect(screen.getByText('1 of 10 selected.')).toBeInTheDocument();
    expect(screen.getByText(/“Java 21”/)).toBeInTheDocument();

    // Status in words on every row.
    const pythonRow = checkbox('reg-python').closest('li') as HTMLElement;
    expect(within(pythonRow).getByText('Python')).toBeInTheDocument();
    expect(within(pythonRow).getByText('Additional')).toBeInTheDocument();
    expect(within(pythonRow).getByText('Failed')).toBeInTheDocument();
    expect(within(pythonRow).getByText('Never tested')).toBeInTheDocument();

    const statements = screen.getByTestId('registry-selection').querySelector('ul');
    expect(statements?.querySelectorAll('li').length).toBeGreaterThanOrEqual(5);

    // Nothing changed yet: there is nothing to save.
    expect(saveButton()).toBeDisabled();
    expect(service.saveSelection).not.toHaveBeenCalled();
  });

  it('saves the checked registries and confirms it', async () => {
    const user = userEvent.setup();
    service.saveSelection.mockResolvedValue({
      registryIds: ['reg-npm', 'reg-maven'],
      registries: [maven, npm],
      tests: [selectionTest(npm, PASSED_TEST), selectionTest(maven, PASSED_TEST)],
    });
    renderSelection();
    await ready();

    await user.click(checkbox('reg-npm'));
    await user.click(checkbox('reg-maven'));
    expect(screen.getByText('2 of 10 selected.')).toBeInTheDocument();
    await user.click(saveButton());

    expect(await screen.findByTestId('registry-selection-saved')).toHaveTextContent(
      'The selection was saved. It applies to intents started from now on.',
    );
    expect(service.saveSelection).toHaveBeenCalledTimes(1);
    expect(service.saveSelection).toHaveBeenCalledWith('java', ['reg-npm', 'reg-maven'], {
      saveAnyway: false,
    });
    expect(checkbox('reg-npm')).toBeChecked();
    expect(checkbox('reg-maven')).toBeChecked();
    expect(checkbox('reg-python')).not.toBeChecked();
    expect(saveButton()).toBeDisabled();
    expect(screen.queryByTestId('registry-selection-save-anyway-dialog')).not.toBeInTheDocument();
  });

  it('shows cause and fix of each failed test and saves only after "Save anyway"', async () => {
    const user = userEvent.setup();
    service.saveSelection
      .mockRejectedValueOnce(
        registryApiError(422, {
          error: 'The connection test of a selected registry did not pass.',
          code: 'PACKAGE_REGISTRY_TEST_FAILED',
          tests: [
            selectionTest(npm, PASSED_TEST),
            selectionTest(maven, FAILED_TEST),
            selectionTest(python, NOT_RUN_TEST),
          ],
        }),
      )
      .mockResolvedValueOnce({
        registryIds: ['reg-npm', 'reg-maven', 'reg-python'],
        registries: [maven, npm, python],
        tests: [
          selectionTest(npm, PASSED_TEST),
          selectionTest(maven, FAILED_TEST),
          selectionTest(python, NOT_RUN_TEST),
        ],
      });
    renderSelection();
    await ready();

    await user.click(checkbox('reg-npm'));
    await user.click(checkbox('reg-maven'));
    await user.click(checkbox('reg-python'));
    await user.click(saveButton());

    const dialog = await screen.findByTestId('registry-selection-save-anyway-dialog');
    expect(dialog).toHaveTextContent('Nothing was saved yet.');
    expect(dialog).toHaveTextContent('Corp maven (Maven): The connection test failed');
    expect(dialog).toHaveTextContent(`Cause: ${FAILED_TEST.cause}`);
    expect(dialog).toHaveTextContent(`Fix: ${FAILED_TEST.fix}`);
    expect(dialog).toHaveTextContent('Corp python (Python): The connection test could not run');
    expect(dialog).toHaveTextContent(`Fix: ${NOT_RUN_TEST.fix}`);
    // The registry whose test passed needs no confirmation.
    expect(dialog).not.toHaveTextContent('Corp npm');
    expect(screen.queryByTestId('registry-selection-saved')).not.toBeInTheDocument();

    await user.click(within(dialog).getByTestId('registry-selection-save-anyway-confirm-button'));

    const saved = await screen.findByTestId('registry-selection-saved');
    expect(saved).toHaveTextContent(
      'Saved without a passed connection test: Corp maven, Corp python.',
    );
    expect(service.saveSelection).toHaveBeenCalledTimes(2);
    expect(service.saveSelection).toHaveBeenNthCalledWith(
      1,
      'java',
      ['reg-npm', 'reg-maven', 'reg-python'],
      { saveAnyway: false },
    );
    expect(service.saveSelection).toHaveBeenNthCalledWith(
      2,
      'java',
      ['reg-npm', 'reg-maven', 'reg-python'],
      { saveAnyway: true },
    );
    expect(screen.queryByTestId('registry-selection-test-failures')).not.toBeInTheDocument();
  });

  it('keeps the choice and saves nothing when "Save anyway" is declined', async () => {
    const user = userEvent.setup();
    service.saveSelection.mockRejectedValue(
      registryApiError(422, {
        code: 'PACKAGE_REGISTRY_TEST_FAILED',
        tests: [selectionTest(maven, FAILED_TEST)],
      }),
    );
    renderSelection();
    await ready();

    await user.click(checkbox('reg-maven'));
    await user.click(saveButton());
    await user.click(await screen.findByTestId('registry-selection-save-anyway-cancel-button'));

    await waitFor(() =>
      expect(screen.queryByTestId('registry-selection-save-anyway-dialog')).not.toBeInTheDocument(),
    );
    expect(service.saveSelection).toHaveBeenCalledTimes(1);
    const failures = screen.getByTestId('registry-selection-test-failures');
    expect(failures).toHaveAttribute('role', 'alert');
    expect(failures).toHaveTextContent('The selection was not saved');
    expect(failures).toHaveTextContent(`Cause: ${FAILED_TEST.cause}`);
    expect(checkbox('reg-maven')).toBeChecked();
    expect(saveButton()).toBeEnabled();
    expect(screen.queryByTestId('registry-selection-saved')).not.toBeInTheDocument();

    // A new choice makes the old failure stale.
    await user.click(checkbox('reg-maven'));
    expect(screen.queryByTestId('registry-selection-test-failures')).not.toBeInTheDocument();
  });

  it('refuses an eleventh registry and says why', async () => {
    const user = userEvent.setup();
    const eleven = Array.from({ length: 11 }, (_, index) =>
      registryFixture({ registryId: `reg-${index + 1}`, name: `Registry ${index + 1}` }),
    );
    service.list.mockResolvedValue(catalogueFixture(eleven));
    service.getSelection.mockResolvedValue(
      selectionFixture({
        registryIds: eleven.slice(0, 9).map((registry) => registry.registryId),
        registries: eleven.slice(0, 9),
      }),
    );
    renderSelection();
    await ready();

    expect(screen.getByText('9 of 10 selected.')).toBeInTheDocument();
    expect(checkbox('reg-10')).toBeEnabled();
    expect(checkbox('reg-11')).toBeEnabled();

    await user.click(checkbox('reg-10'));

    expect(
      screen.getByText(
        '10 of 10 selected. The limit of 10 registries per environment is reached. Clear a registry to select another.',
      ),
    ).toBeInTheDocument();
    expect(checkbox('reg-11')).toBeDisabled();
    await user.click(checkbox('reg-11'));
    expect(checkbox('reg-11')).not.toBeChecked();
    // A selected one can still be cleared, which frees a place.
    expect(checkbox('reg-1')).toBeEnabled();
    await user.click(checkbox('reg-1'));
    expect(checkbox('reg-11')).toBeEnabled();
  });

  it('is read-only for the Standard environment', async () => {
    service.getSelection.mockResolvedValue(selectionFixture({ selectable: false }));
    renderSelection();
    await ready();

    expect(screen.getByTestId('registry-selection-read-only')).toHaveTextContent(
      /Standard environment/,
    );
    expect(screen.queryAllByRole('checkbox')).toHaveLength(0);
    expect(screen.queryByTestId('registry-selection-save-button')).not.toBeInTheDocument();
    expect(service.saveSelection).not.toHaveBeenCalled();
  });

  it('shows a retired environment without a way to change it', async () => {
    service.getSelection.mockResolvedValue(
      selectionFixture({ registryIds: ['reg-npm'], registries: [npm] }),
    );
    renderSelection({ retired: true });
    await ready();

    expect(screen.getByTestId('registry-selection-read-only')).toHaveTextContent(
      'This environment is retired. Its package registries cannot be changed.',
    );
    expect(checkbox('reg-npm')).toBeChecked();
    expect(checkbox('reg-npm')).toBeDisabled();
    expect(checkbox('reg-maven')).toBeDisabled();
    expect(screen.queryByTestId('registry-selection-save-button')).not.toBeInTheDocument();
  });

  it('shows the sandbox warning of a registry once it is selected', async () => {
    const user = userEvent.setup();
    renderSelection();
    await ready();

    expect(screen.queryByText(WARNING)).not.toBeInTheDocument();
    await user.click(checkbox('reg-maven'));
    expect(screen.getByText(WARNING)).toBeInTheDocument();
    await user.click(checkbox('reg-maven'));
    expect(screen.queryByText(WARNING)).not.toBeInTheDocument();
  });

  it('names the conflict when two registries cannot be selected together', async () => {
    const user = userEvent.setup();
    service.saveSelection.mockRejectedValue(
      registryApiError(409, {
        error: 'Conflict',
        code: 'PACKAGE_REGISTRY_CONFLICT',
        conflicts: [
          {
            family: 'npm',
            message: '"Corp npm" and "Other npm" are both the default npm registry.',
          },
        ],
      }),
    );
    renderSelection();
    await ready();

    await user.click(checkbox('reg-npm'));
    await user.click(saveButton());

    const problem = await screen.findByTestId('registry-selection-error');
    expect(problem).toHaveAttribute('role', 'alert');
    expect(problem).toHaveTextContent(
      'The selection was not saved: these registries cannot be selected together.',
    );
    expect(problem).toHaveTextContent(
      '"Corp npm" and "Other npm" are both the default npm registry.',
    );
    expect(screen.queryByTestId('registry-selection-save-anyway-dialog')).not.toBeInTheDocument();
    expect(checkbox('reg-npm')).toBeChecked();
    expect(saveButton()).toBeEnabled();
  });

  it('says that the image is too old and lets nothing new be selected', async () => {
    service.getSelection.mockResolvedValue(selectionFixture({ runtimeSupported: false }));
    renderSelection();
    await ready();

    expect(screen.getByTestId('registry-selection-runtime-warning')).toHaveTextContent(
      'The published image of this environment is too old to configure package registries.',
    );
    expect(checkbox('reg-npm')).toBeDisabled();
    expect(checkbox('reg-maven')).toBeDisabled();
    expect(saveButton()).toBeDisabled();
  });

  describe('when another revision is published while it is shown', () => {
    const selectionOf = (publishedRevisionId: string) => (
      <MemoryRouter>
        <RegistrySelection
          environmentId="java"
          environmentName="Java 21"
          publishedRevisionId={publishedRevisionId}
        />
      </MemoryRouter>
    );

    it('reads again whether the image can configure registries', async () => {
      service.getSelection.mockResolvedValue(selectionFixture({ runtimeSupported: false }));
      const view = render(selectionOf('r-old'));
      await ready();
      expect(checkbox('reg-npm')).toBeDisabled();

      service.getSelection.mockResolvedValue(selectionFixture({ runtimeSupported: true }));
      view.rerender(selectionOf('r-new'));

      await waitFor(() => expect(checkbox('reg-npm')).toBeEnabled());
      expect(screen.queryByTestId('registry-selection-runtime-warning')).not.toBeInTheDocument();
      expect(service.getSelection).toHaveBeenCalledTimes(2);
      expect(service.list).toHaveBeenCalledTimes(1);
    });

    it('keeps a choice that is not saved yet', async () => {
      const user = userEvent.setup();
      const view = render(selectionOf('r-old'));
      await ready();
      await user.click(checkbox('reg-npm'));

      // The answer about the new image names no selection: nothing is saved.
      service.getSelection.mockResolvedValue(selectionFixture({ runtimeSupported: false }));
      view.rerender(selectionOf('r-new'));

      expect(await screen.findByTestId('registry-selection-runtime-warning')).toBeInTheDocument();
      expect(checkbox('reg-npm')).toBeChecked();
      expect(saveButton()).toBeEnabled();
    });

    it('says so when the answer cannot be read and keeps what is shown', async () => {
      const view = render(selectionOf('r-old'));
      await ready();

      service.getSelection.mockRejectedValue(new Error('offline'));
      view.rerender(selectionOf('r-new'));

      expect(await screen.findByTestId('registry-selection-error')).toHaveTextContent(
        'Another revision was published, and it could not be read whether its image can configure package registries. Reload the page. Reason: offline',
      );
      expect(checkbox('reg-npm')).toBeEnabled();
    });

    it('reads nothing again while the same revision stays published', async () => {
      const view = render(selectionOf('r-old'));
      await ready();

      view.rerender(selectionOf('r-old'));

      expect(service.getSelection).toHaveBeenCalledTimes(1);
    });
  });

  it('notes selected registries that no longer exist and removes them on save', async () => {
    const user = userEvent.setup();
    service.getSelection.mockResolvedValue(
      selectionFixture({
        registryIds: ['reg-npm', 'reg-gone'],
        registries: [npm],
        missingRegistryIds: ['reg-gone'],
      }),
    );
    service.saveSelection.mockResolvedValue({
      registryIds: ['reg-npm'],
      registries: [npm],
      tests: [selectionTest(npm, PASSED_TEST)],
    });
    renderSelection();
    await ready();

    expect(screen.getByTestId('registry-selection-missing-warning')).toHaveTextContent(
      '1 selected registry no longer exists in the catalogue. Intents of this environment cannot start until the selection is saved again.',
    );
    expect(checkbox('reg-npm')).toBeChecked();
    expect(saveButton()).toBeEnabled();

    await user.click(saveButton());

    await screen.findByTestId('registry-selection-saved');
    expect(service.saveSelection).toHaveBeenCalledWith('java', ['reg-npm'], { saveAnyway: false });
    expect(screen.queryByTestId('registry-selection-missing-warning')).not.toBeInTheDocument();
  });

  it('links to the Package registries tab when the catalogue is empty', async () => {
    service.list.mockResolvedValue(catalogueFixture([]));
    renderSelection();
    await ready();

    expect(screen.getByText('No package registries are defined yet')).toBeInTheDocument();
    expect(screen.getByTestId('registry-selection-catalogue-link')).toHaveAttribute(
      'href',
      '/admin?tab=package-registries',
    );
    expect(screen.queryAllByRole('checkbox')).toHaveLength(0);
    expect(screen.queryByTestId('registry-selection-save-button')).not.toBeInTheDocument();
  });

  it('shows a load failure with a retry', async () => {
    const user = userEvent.setup();
    service.getSelection
      .mockRejectedValueOnce(registryApiError(403, { error: 'Platform administrators only' }))
      .mockResolvedValueOnce(selectionFixture());
    renderSelection();

    expect(
      await screen.findByText('The package registries could not be loaded'),
    ).toBeInTheDocument();
    expect(screen.getByText('Platform administrators only')).toBeInTheDocument();
    expect(screen.queryAllByRole('checkbox')).toHaveLength(0);

    await user.click(screen.getByRole('button', { name: 'Retry' }));

    await ready();
    expect(checkbox('reg-npm')).toBeInTheDocument();
  });

  it('sends one save when Save is used twice while pending', async () => {
    const user = userEvent.setup();
    let finish: (value: unknown) => void = () => {};
    service.saveSelection.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    renderSelection();
    await ready();

    await user.click(checkbox('reg-npm'));
    await user.dblClick(saveButton());

    expect(service.saveSelection).toHaveBeenCalledTimes(1);
    expect(saveButton()).toBeDisabled();
    expect(checkbox('reg-maven')).toBeDisabled();
    expect(screen.getByRole('status')).toHaveTextContent(
      'Saving. The selected registries are tested first, which can take up to 30 seconds.',
    );

    finish({
      registryIds: ['reg-npm'],
      registries: [npm],
      tests: [selectionTest(npm, PASSED_TEST)],
    });
    await screen.findByTestId('registry-selection-saved');
    expect(service.saveSelection).toHaveBeenCalledTimes(1);
  });
});
