// The Package registries tab on a mocked service: the catalogue with its status
// in words, the loading / empty / error views, the limit, and the per-row
// test, edit and delete.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const service = vi.hoisted(() => ({
  list: vi.fn(),
  get: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  remove: vi.fn(),
  testInput: vi.fn(),
  retest: vi.fn(),
}));
vi.mock('@/services/packageRegistries', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/packageRegistries')>()),
  packageRegistriesService: service,
}));

import {
  FAILED_TEST,
  PASSED_TEST,
  catalogueFixture,
  detailFixture,
  registryApiError,
  registryFixture,
} from '@/test/packageRegistryFixtures';
import { PackageRegistriesTab } from './PackageRegistriesTab';

const npm = registryFixture({
  environments: [{ environmentId: 'node', name: 'Node 22' }],
});
const maven = registryFixture({
  registryId: 'reg-maven',
  name: 'Corp maven',
  family: 'maven',
  url: 'https://nexus.example.com/repository/maven-public/',
  mode: 'additional',
  auth: { kind: 'basic', username: 'reader', secretSet: true },
  caSet: true,
  verification: {
    status: 'failed',
    testedAt: '2026-12-10T10:00:00.000Z',
    category: 'credentials_rejected',
    result: FAILED_TEST,
    override: null,
  },
  revision: 7,
});
const python = registryFixture({
  registryId: 'reg-python',
  name: 'Corp python',
  family: 'python',
  url: 'https://nexus.example.com/repository/pypi-group/simple',
  auth: { kind: 'token', username: null, secretSet: true },
  verification: {
    status: 'not_verified',
    testedAt: null,
    category: null,
    override: { by: 'ada@example.com', at: '2026-12-11T10:00:00.000Z' },
  },
  sandboxWarning: {
    host: 'nexus.example.com',
    message: 'Agents cannot reach this registry until nexus.example.com is allowed.',
  },
});

const row = (registryId: string) => screen.getByTestId(`package-registries-item-${registryId}`);
const addButton = () => screen.getByTestId('package-registries-add-button');

beforeEach(() => {
  vi.clearAllMocks();
  service.list.mockResolvedValue(catalogueFixture([npm, maven, python]));
  service.get.mockResolvedValue(detailFixture(npm));
});

describe('PackageRegistriesTab list', () => {
  it('lists each registry with its family, mode, address and status in words', async () => {
    render(<PackageRegistriesTab />);

    expect(screen.getByRole('status', { name: 'Loading package registries' })).toBeInTheDocument();
    expect(addButton()).toBeDisabled();

    const list = await screen.findByRole('list', { name: 'Package registries' });
    expect(
      within(list)
        .getAllByRole('heading', { level: 3 })
        .map((h) => h.textContent),
    ).toEqual(['Corp npm', 'Corp maven', 'Corp python']);

    const first = within(row('reg-npm'));
    expect(first.getByText('npm')).toBeInTheDocument();
    expect(first.getByText('Replace')).toBeInTheDocument();
    expect(first.getByText('https://nexus.example.com/repository/npm-group/')).toBeInTheDocument();
    expect(first.getByText('Verified')).toBeInTheDocument();
    expect(row('reg-npm')).toHaveTextContent(/Last tested/);
    expect(row('reg-npm')).toHaveTextContent('Authentication:None');
    expect(row('reg-npm')).toHaveTextContent('CA certificate:Not set');
    expect(row('reg-npm')).toHaveTextContent('Environments:Node 22');

    const second = within(row('reg-maven'));
    expect(second.getByText('Maven')).toBeInTheDocument();
    expect(second.getByText('Additional')).toBeInTheDocument();
    expect(second.getByText('Failed')).toBeInTheDocument();
    // A status that is not "Verified" says why, and what to do.
    expect(row('reg-maven')).toHaveTextContent(`Cause: ${FAILED_TEST.cause}`);
    expect(row('reg-maven')).toHaveTextContent(`Fix: ${FAILED_TEST.fix}`);
    expect(row('reg-npm')).not.toHaveTextContent('Cause:');
    expect(row('reg-maven')).toHaveTextContent('Authentication:User name and password (reader)');
    expect(row('reg-maven')).toHaveTextContent('CA certificate:Set');
    expect(row('reg-maven')).toHaveTextContent('Not selected by any environment');

    const third = within(row('reg-python'));
    expect(third.getByText('Not verified')).toBeInTheDocument();
    expect(third.getByText('Never tested')).toBeInTheDocument();
    expect(row('reg-python')).toHaveTextContent('Saved without a passed test by ada@example.com');
    expect(row('reg-python')).toHaveTextContent(
      'Agents cannot reach this registry until nexus.example.com is allowed.',
    );
    // The stored secret is never part of what the list shows.
    expect(row('reg-python')).toHaveTextContent('Authentication:Token');

    expect(addButton()).toBeEnabled();
    expect(addButton()).not.toHaveAttribute('aria-describedby');
  });

  it('shows the empty view with the next step when no registry exists', async () => {
    service.list.mockResolvedValue(catalogueFixture([]));
    render(<PackageRegistriesTab />);

    expect(await screen.findByText('No package registries yet')).toBeInTheDocument();
    expect(
      screen.getByText(/Add the internal registry your teams download packages from/),
    ).toBeInTheDocument();
    expect(screen.queryByRole('list', { name: 'Package registries' })).not.toBeInTheDocument();
    expect(addButton()).toBeEnabled();
  });

  it('shows the error view and loads again on Retry', async () => {
    const user = userEvent.setup();
    service.list
      .mockRejectedValueOnce(registryApiError(500, { error: 'The catalogue is unavailable' }))
      .mockResolvedValueOnce(catalogueFixture([npm]));
    render(<PackageRegistriesTab />);

    const problem = await screen.findByRole('alert');
    expect(problem).toHaveTextContent('The package registries could not be loaded');
    expect(problem).toHaveTextContent('The catalogue is unavailable');
    expect(addButton()).toBeDisabled();
    expect(screen.queryByText('No package registries yet')).not.toBeInTheDocument();

    await user.click(within(problem).getByRole('button', { name: 'Retry' }));

    expect(await screen.findByTestId('package-registries-item-reg-npm')).toBeInTheDocument();
    expect(service.list).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('disables Add at the limit and says why in text', async () => {
    service.list.mockResolvedValue(catalogueFixture([npm, maven], { max: 2 }));
    render(<PackageRegistriesTab />);
    await screen.findByRole('list', { name: 'Package registries' });

    expect(addButton()).toBeDisabled();
    const reason = document.getElementById(addButton().getAttribute('aria-describedby') ?? '');
    expect(reason).toHaveTextContent(
      'The limit of 2 registries is reached. Delete a registry to add another.',
    );
  });
});

describe('PackageRegistriesTab test again', () => {
  it('reaches Add and the actions of a row with the keyboard alone', async () => {
    const user = userEvent.setup();
    service.retest.mockResolvedValue({
      test: PASSED_TEST,
      registry: { ...npm, environments: undefined },
    });
    render(<PackageRegistriesTab />);
    await screen.findByRole('list', { name: 'Package registries' });

    await user.tab();
    expect(addButton()).toHaveFocus();
    for (const action of ['test', 'edit', 'delete']) {
      await user.tab();
      expect(screen.getByTestId(`package-registries-${action}-button-reg-npm`)).toHaveFocus();
    }

    await user.tab({ shift: true });
    await user.tab({ shift: true });
    await user.keyboard('{Enter}');

    expect(service.retest).toHaveBeenCalledWith('reg-npm');
    expect(await within(row('reg-npm')).findByText('Verified')).toBeInTheDocument();
  });

  it('tests the stored definition, shows cause and fix and the new status', async () => {
    const user = userEvent.setup();
    let finish: (value: unknown) => void = () => {};
    service.retest.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    render(<PackageRegistriesTab />);
    await screen.findByRole('list', { name: 'Package registries' });

    await user.click(screen.getByRole('button', { name: 'Test Corp npm' }));

    expect(service.retest).toHaveBeenCalledWith('reg-npm');
    expect(within(row('reg-npm')).getByRole('status')).toHaveTextContent(
      'Testing the connection of Corp npm. This can take up to 30 seconds.',
    );
    // One test at a time: the other rows wait.
    expect(screen.getByTestId('package-registries-test-button-reg-maven')).toBeDisabled();

    finish({
      test: FAILED_TEST,
      registry: {
        ...npm,
        environments: undefined,
        verification: {
          status: 'failed',
          testedAt: '2026-12-16T09:00:00.000Z',
          category: 'credentials_rejected',
          override: null,
        },
      },
    });

    const result = await screen.findByTestId('package-registries-test-result-reg-npm');
    expect(result).toHaveTextContent('The connection test failed');
    expect(result).toHaveTextContent(`Cause: ${FAILED_TEST.cause}`);
    expect(result).toHaveTextContent(`Fix: ${FAILED_TEST.fix}`);
    expect(within(row('reg-npm')).getByText('Failed')).toBeInTheDocument();
    expect(within(row('reg-npm')).queryByText('Verified')).not.toBeInTheDocument();
    // The answer names no environments; the ones shown stay.
    expect(row('reg-npm')).toHaveTextContent('Environments:Node 22');
    expect(screen.getByTestId('package-registries-test-button-reg-maven')).toBeEnabled();
  });

  it('says so when the test could not be started', async () => {
    const user = userEvent.setup();
    service.retest.mockRejectedValue(
      registryApiError(404, { error: 'The registry no longer exists' }),
    );
    render(<PackageRegistriesTab />);
    await screen.findByRole('list', { name: 'Package registries' });

    await user.click(screen.getByTestId('package-registries-test-button-reg-maven'));

    expect(await within(row('reg-maven')).findByRole('alert')).toHaveTextContent(
      'The registry no longer exists',
    );
    expect(
      screen.queryByTestId('package-registries-test-result-reg-maven'),
    ).not.toBeInTheDocument();
    expect(within(row('reg-maven')).getByText('Failed')).toBeInTheDocument();
  });
});

describe('PackageRegistriesTab add and edit', () => {
  it('creates a registry from the form and returns to the reloaded list', async () => {
    const user = userEvent.setup();
    const created = registryFixture({
      registryId: 'reg-new',
      name: 'Team npm',
      sandboxWarning: {
        host: 'nexus.example.com',
        message: 'Agents cannot reach this registry until nexus.example.com is allowed.',
      },
    });
    service.list
      .mockResolvedValueOnce(catalogueFixture([npm]))
      .mockResolvedValueOnce(catalogueFixture([npm, created]));
    service.create.mockResolvedValue({ registry: created, test: PASSED_TEST });
    render(<PackageRegistriesTab />);
    await screen.findByRole('list', { name: 'Package registries' });

    await user.click(addButton());

    expect(screen.getByText('Add package registry')).toBeInTheDocument();
    expect(screen.queryByRole('list', { name: 'Package registries' })).not.toBeInTheDocument();

    await user.type(screen.getByTestId('registry-form-name-input'), 'Team npm');
    await user.type(
      screen.getByTestId('registry-form-url-input'),
      'https://nexus.example.com/repository/npm-team/',
    );
    await user.click(screen.getByTestId('registry-form-submit-button'));

    const notice = await screen.findByTestId('package-registries-notice');
    expect(notice).toHaveTextContent('“Team npm” was saved.');
    expect(notice).toHaveTextContent('The connection test passed');
    expect(notice).toHaveTextContent(
      'Agents cannot reach this registry until nexus.example.com is allowed.',
    );
    expect(service.create).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'Team npm',
        family: 'npm',
        url: 'https://nexus.example.com/repository/npm-team/',
      }),
      { saveAnyway: false },
    );
    expect(await screen.findByTestId('package-registries-item-reg-new')).toBeInTheDocument();
    expect(service.list).toHaveBeenCalledTimes(2);
  });

  it('opens the stored definition for edit and leaves the list untouched on Cancel', async () => {
    const user = userEvent.setup();
    service.get.mockResolvedValue(detailFixture(maven, { runningIntents: 1 }));
    render(<PackageRegistriesTab />);
    await screen.findByRole('list', { name: 'Package registries' });

    await user.click(screen.getByRole('button', { name: 'Edit Corp maven' }));

    expect(screen.getByText('Edit package registry')).toBeInTheDocument();
    expect(await screen.findByTestId('registry-form-name-input')).toHaveValue('Corp maven');
    expect(service.get).toHaveBeenCalledWith('reg-maven');
    expect(screen.getByTestId('registry-form-usage')).toHaveTextContent(
      '1 running intent uses this registry.',
    );

    await user.click(screen.getByTestId('registry-form-cancel-button'));

    expect(await screen.findByRole('list', { name: 'Package registries' })).toBeInTheDocument();
    expect(service.update).not.toHaveBeenCalled();
    expect(service.list).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('package-registries-notice')).not.toBeInTheDocument();
  });
});

describe('PackageRegistriesTab delete', () => {
  it('names the registry and the running intents, then deletes with the revision', async () => {
    const user = userEvent.setup();
    let answer: (value: unknown) => void = () => {};
    service.get.mockReturnValue(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    service.list
      .mockResolvedValueOnce(catalogueFixture([npm, maven]))
      .mockResolvedValueOnce(catalogueFixture([npm]));
    service.remove.mockResolvedValue(undefined);
    render(<PackageRegistriesTab />);
    await screen.findByRole('list', { name: 'Package registries' });

    await user.click(screen.getByRole('button', { name: 'Delete Corp maven' }));

    const dialog = await screen.findByRole('alertdialog', { name: 'Delete “Corp maven”?' });
    expect(dialog).toHaveTextContent(
      'The Maven registry “Corp maven” is removed from the catalogue.',
    );
    expect(screen.getByTestId('registry-delete-running-intents')).toHaveTextContent(
      'Counting the running intents that use it…',
    );
    expect(service.get).toHaveBeenCalledWith('reg-maven');
    expect(service.remove).not.toHaveBeenCalled();

    answer(detailFixture(maven, { runningIntents: 3 }));
    await waitFor(() =>
      expect(screen.getByTestId('registry-delete-running-intents')).toHaveTextContent(
        '3 running intents use it.',
      ),
    );

    await user.click(screen.getByTestId('registry-delete-confirm-button'));

    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(service.remove).toHaveBeenCalledTimes(1);
    expect(service.remove).toHaveBeenCalledWith('reg-maven', 7);
    expect(await screen.findByTestId('package-registries-notice')).toHaveTextContent(
      '“Corp maven” was deleted.',
    );
    await waitFor(() =>
      expect(screen.queryByTestId('package-registries-item-reg-maven')).not.toBeInTheDocument(),
    );
  });

  it('deletes nothing when the confirmation is cancelled', async () => {
    const user = userEvent.setup();
    service.get.mockResolvedValue(detailFixture(npm, { runningIntents: null }));
    render(<PackageRegistriesTab />);
    await screen.findByRole('list', { name: 'Package registries' });

    await user.click(screen.getByTestId('package-registries-delete-button-reg-npm'));
    await waitFor(() =>
      expect(screen.getByTestId('registry-delete-running-intents')).toHaveTextContent(
        'The number of running intents that use it is unknown.',
      ),
    );
    await user.click(screen.getByTestId('registry-delete-cancel-button'));

    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(service.remove).not.toHaveBeenCalled();
    expect(row('reg-npm')).toBeInTheDocument();
  });

  it('lists the environments that still select a registry that is in use', async () => {
    const user = userEvent.setup();
    service.remove.mockRejectedValue(
      registryApiError(409, {
        error: 'The registry is in use',
        code: 'PACKAGE_REGISTRY_IN_USE',
        environments: [
          { environmentId: 'node', name: 'Node 22' },
          { environmentId: 'web', name: 'Web build' },
        ],
      }),
    );
    render(<PackageRegistriesTab />);
    await screen.findByRole('list', { name: 'Package registries' });

    await user.click(screen.getByTestId('package-registries-delete-button-reg-npm'));
    await user.click(await screen.findByTestId('registry-delete-confirm-button'));

    const dialog = screen.getByRole('alertdialog');
    const refusal = await within(dialog).findByRole('alert');
    expect(refusal).toHaveTextContent(
      '“Corp npm” cannot be deleted while an environment selects it.',
    );
    expect(
      within(refusal)
        .getAllByRole('listitem')
        .map((item) => item.textContent),
    ).toEqual(['Node 22', 'Web build']);
    // Still listed, and the dialog can be used again.
    expect(screen.getByTestId('registry-delete-confirm-button')).toBeEnabled();
    expect(service.list).toHaveBeenCalledTimes(1);
  });

  it('reloads the list when someone else changed the registry first', async () => {
    const user = userEvent.setup();
    service.remove.mockRejectedValue(
      registryApiError(409, { error: 'Changed', code: 'PACKAGE_REGISTRY_CHANGED' }),
    );
    render(<PackageRegistriesTab />);
    await screen.findByRole('list', { name: 'Package registries' });

    await user.click(screen.getByTestId('package-registries-delete-button-reg-npm'));
    await user.click(await screen.findByTestId('registry-delete-confirm-button'));

    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    const notice = await screen.findByTestId('package-registries-notice');
    expect(notice).toHaveTextContent(
      '“Corp npm” was not deleted: someone else changed it since this list was loaded.',
    );
    expect(within(notice).getByRole('alert')).toBeInTheDocument();
    await waitFor(() => expect(service.list).toHaveBeenCalledTimes(2));
  });

  it('sends one delete when the confirmation is used twice while pending', async () => {
    const user = userEvent.setup();
    let finish: () => void = () => {};
    service.remove.mockReturnValue(
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
    );
    render(<PackageRegistriesTab />);
    await screen.findByRole('list', { name: 'Package registries' });

    await user.click(screen.getByTestId('package-registries-delete-button-reg-npm'));
    const confirm = await screen.findByTestId('registry-delete-confirm-button');
    await user.dblClick(confirm);

    expect(service.remove).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('registry-delete-confirm-button')).toBeDisabled();
    expect(screen.getByTestId('registry-delete-cancel-button')).toBeDisabled();

    finish();
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(service.remove).toHaveBeenCalledTimes(1);
  });
});
