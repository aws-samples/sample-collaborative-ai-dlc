// The registry form on a mocked service: what it explains, what it sends, and
// how it shows a failed test, a refused save and a reported field problem.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const service = vi.hoisted(() => ({
  get: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  testInput: vi.fn(),
}));
vi.mock('@/services/packageRegistries', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/packageRegistries')>()),
  packageRegistriesService: service,
}));

import {
  FAILED_TEST,
  PASSED_TEST,
  detailFixture,
  registryApiError,
  registryFixture,
} from '@/test/packageRegistryFixtures';
import { RegistryForm } from './RegistryForm';

const NEXUS_NPM = 'https://nexus.example.com/repository/npm-group/';
const SECRET = 'registry-token-value';

const onSaved = vi.fn();
const onCancel = vi.fn();

const renderForm = (registryId?: string) =>
  render(<RegistryForm registryId={registryId} onSaved={onSaved} onCancel={onCancel} />);

const field = (name: string) => screen.getByTestId(`registry-form-${name}`);
const submitButton = () => field('submit-button');

// Fills the smallest valid definition: an npm registry without authentication.
const fillBasics = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.type(field('name-input'), 'Corp npm');
  await user.type(field('url-input'), NEXUS_NPM);
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe('RegistryForm explanations', () => {
  it('shows Nexus and Artifactory URL examples for the chosen family', async () => {
    const user = userEvent.setup();
    renderForm();

    expect(screen.getByText(NEXUS_NPM)).toBeInTheDocument();
    expect(
      screen.getByText('https://example.jfrog.io/artifactory/api/npm/npm-virtual/'),
    ).toBeInTheDocument();

    await user.click(field('family-python-radio'));

    expect(
      screen.getByText('https://nexus.example.com/repository/pypi-group/simple'),
    ).toBeInTheDocument();
    expect(
      screen.getByText('https://example.jfrog.io/artifactory/api/pypi/pypi-virtual/simple'),
    ).toBeInTheDocument();
    expect(screen.queryByText(NEXUS_NPM)).not.toBeInTheDocument();
  });

  it('explains each mode in one sentence and that replace is not a block', () => {
    renderForm();

    expect(
      screen.getByText(
        /The default for every request that is not served by an additional registry or by a repository setting\./,
      ),
    ).toBeInTheDocument();
    expect(screen.getByText(/Used beside the default\./)).toBeInTheDocument();
    expect(screen.getByText(/Replace is a default, not a block/)).toHaveTextContent(
      'use a strict sandbox allowlist or an agent network without public egress',
    );
  });

  it('asks for scopes only for an additional npm registry', async () => {
    const user = userEvent.setup();
    renderForm();
    expect(screen.queryByTestId('registry-form-scopes-input')).not.toBeInTheDocument();

    await user.click(field('mode-additional-radio'));
    expect(field('scopes-input')).toBeInTheDocument();
    expect(screen.queryByTestId('registry-form-dependency-confusion-note')).not.toBeInTheDocument();

    await user.click(field('family-maven-radio'));
    expect(screen.queryByTestId('registry-form-scopes-input')).not.toBeInTheDocument();
    expect(field('dependency-confusion-note')).toHaveTextContent(
      'A package name that exists on both the public and the internal registry may be served by either.',
    );
  });

  it('explains how a token is sent for Python and advises a read-only account', async () => {
    const user = userEvent.setup();
    renderForm();
    expect(screen.queryByTestId('registry-form-secret-input')).not.toBeInTheDocument();

    await user.click(field('family-python-radio'));
    await user.click(field('auth-token-radio'));

    expect(field('python-token-note')).toHaveTextContent(
      'The token is sent as the password of the user __token__.',
    );
    expect(screen.getByText(/Use an account that can only read packages/)).toBeInTheDocument();
    expect(field('secret-input')).toHaveAttribute('type', 'password');
    expect(screen.queryByTestId('registry-form-username-input')).not.toBeInTheDocument();
  });
});

describe('RegistryForm create', () => {
  it('sends the typed definition and reports the saved registry', async () => {
    const user = userEvent.setup();
    const saved = { registry: registryFixture(), test: PASSED_TEST };
    service.create.mockResolvedValue(saved);
    renderForm();

    await fillBasics(user);
    await user.click(field('mode-additional-radio'));
    await user.type(field('scopes-input'), '@acme, @acme-internal');
    await user.click(field('auth-basic-radio'));
    await user.type(field('username-input'), 'reader');
    await user.type(field('secret-input'), SECRET);
    await user.click(submitButton());

    await waitFor(() => expect(onSaved).toHaveBeenCalledWith(saved));
    expect(service.create).toHaveBeenCalledTimes(1);
    expect(service.create).toHaveBeenCalledWith(
      {
        name: 'Corp npm',
        family: 'npm',
        url: NEXUS_NPM,
        mode: 'additional',
        scopes: ['@acme', '@acme-internal'],
        auth: { kind: 'basic', username: 'reader', password: SECRET },
        caPem: null,
      },
      { saveAnyway: false },
    );
    expect(service.update).not.toHaveBeenCalled();
  });

  it('shows a failed test with cause and fix and saves only after "Save anyway"', async () => {
    const user = userEvent.setup();
    service.create
      .mockRejectedValueOnce(
        registryApiError(422, {
          error: 'The connection test did not pass. Nothing was saved.',
          code: 'PACKAGE_REGISTRY_TEST_FAILED',
          test: FAILED_TEST,
        }),
      )
      .mockResolvedValueOnce({ registry: registryFixture(), test: FAILED_TEST });
    renderForm();

    await fillBasics(user);
    await user.click(submitButton());

    const dialog = await screen.findByTestId('registry-form-save-anyway-dialog');
    expect(dialog).toHaveTextContent(FAILED_TEST.cause);
    expect(dialog).toHaveTextContent(FAILED_TEST.fix);
    expect(onSaved).not.toHaveBeenCalled();
    expect(service.create).toHaveBeenCalledTimes(1);

    await user.click(within(dialog).getByTestId('registry-form-save-anyway-confirm-button'));

    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(service.create).toHaveBeenCalledTimes(2);
    const [firstInput, firstOptions] = service.create.mock.calls[0];
    const [secondInput, secondOptions] = service.create.mock.calls[1];
    expect(firstOptions).toEqual({ saveAnyway: false });
    expect(secondOptions).toEqual({ saveAnyway: true });
    expect(secondInput).toEqual(firstInput);
  });

  it('keeps every typed value and saves nothing when "Save anyway" is declined', async () => {
    const user = userEvent.setup();
    service.create.mockRejectedValue(
      registryApiError(422, { code: 'PACKAGE_REGISTRY_TEST_FAILED', test: FAILED_TEST }),
    );
    renderForm();

    await fillBasics(user);
    await user.click(field('auth-token-radio'));
    await user.type(field('secret-input'), SECRET);
    await user.click(submitButton());
    await user.click(await screen.findByTestId('registry-form-save-anyway-cancel-button'));

    await waitFor(() =>
      expect(screen.queryByTestId('registry-form-save-anyway-dialog')).not.toBeInTheDocument(),
    );
    expect(service.create).toHaveBeenCalledTimes(1);
    expect(onSaved).not.toHaveBeenCalled();
    // The failure stays readable beside the form, and nothing typed is lost.
    expect(field('test-result')).toHaveTextContent('The connection test failed');
    expect(field('test-result')).toHaveTextContent(FAILED_TEST.fix);
    expect(field('name-input')).toHaveValue('Corp npm');
    expect(field('url-input')).toHaveValue(NEXUS_NPM);
    expect(field('auth-token-radio')).toBeChecked();
    expect(field('secret-input')).toHaveValue(SECRET);
  });

  it('shows a reported problem at its field and keeps the typed values', async () => {
    const user = userEvent.setup();
    service.create.mockRejectedValue(
      registryApiError(400, {
        error: 'The registry definition is not valid',
        code: 'VALIDATION_ERROR',
        issues: [
          { field: 'url', message: 'The URL must start with https://' },
          { field: 'auth.password', message: 'Enter the password' },
        ],
      }),
    );
    renderForm();

    await user.type(field('name-input'), 'Corp npm');
    await user.type(field('url-input'), 'nexus.example.com');
    await user.click(field('auth-basic-radio'));
    await user.type(field('username-input'), 'reader');
    await user.click(submitButton());

    const urlError = await screen.findByText('The URL must start with https://');
    const url = field('url-input');
    expect(url).toHaveAttribute('aria-invalid', 'true');
    expect(url.getAttribute('aria-describedby')?.split(' ')).toContain(urlError.id);
    expect(url).toHaveFocus();

    const secretError = screen.getByText('Enter the password');
    expect(field('secret-input')).toHaveAttribute('aria-invalid', 'true');
    expect(field('secret-input').getAttribute('aria-describedby')?.split(' ')).toContain(
      secretError.id,
    );
    expect(field('name-input')).not.toHaveAttribute('aria-invalid');
    expect(screen.queryByTestId('registry-form-save-anyway-dialog')).not.toBeInTheDocument();
    expect(onSaved).not.toHaveBeenCalled();

    expect(field('name-input')).toHaveValue('Corp npm');
    expect(url).toHaveValue('nexus.example.com');
    expect(field('username-input')).toHaveValue('reader');

    // Correcting a field removes its message; the other one stays.
    await user.type(url, '/x');
    expect(screen.queryByText('The URL must start with https://')).not.toBeInTheDocument();
    expect(url).not.toHaveAttribute('aria-invalid');
    expect(screen.getByText('Enter the password')).toBeInTheDocument();
  });

  it('shows a name that is already taken at the name field', async () => {
    const user = userEvent.setup();
    service.create.mockRejectedValue(
      registryApiError(409, {
        error: 'A registry with this name exists',
        code: 'PACKAGE_REGISTRY_NAME_TAKEN',
        issues: [{ field: 'name', message: 'A registry named "Corp npm" already exists' }],
      }),
    );
    renderForm();

    await fillBasics(user);
    await user.click(submitButton());

    const message = await screen.findByText('A registry named "Corp npm" already exists');
    expect(field('name-input')).toHaveAttribute('aria-invalid', 'true');
    expect(field('name-input').getAttribute('aria-describedby')?.split(' ')).toContain(message.id);
  });

  it('does not create two definitions when Save is used twice while pending', async () => {
    const user = userEvent.setup();
    const saved = { registry: registryFixture(), test: PASSED_TEST };
    let finish: (value: typeof saved) => void = () => {};
    service.create.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    renderForm();
    await fillBasics(user);

    const form = screen.getByRole('form', { name: 'Add package registry' });
    fireEvent.submit(form);
    fireEvent.submit(form);
    await user.click(submitButton());

    expect(service.create).toHaveBeenCalledTimes(1);
    expect(submitButton()).toBeDisabled();
    expect(submitButton()).toHaveAttribute('aria-busy', 'true');
    expect(field('test-button')).toBeDisabled();
    expect(screen.getByRole('status')).toHaveTextContent('Saving.');

    finish(saved);
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(service.create).toHaveBeenCalledTimes(1);
  });

  it('shows a refusal without issues as a message and keeps the form', async () => {
    const user = userEvent.setup();
    service.create.mockRejectedValue(
      registryApiError(409, {
        error: 'The limit of 50 registries is reached.',
        code: 'PACKAGE_REGISTRY_LIMIT_REACHED',
      }),
    );
    renderForm();

    await fillBasics(user);
    await user.click(submitButton());

    expect(await screen.findByTestId('registry-form-error')).toHaveTextContent(
      'The limit of 50 registries is reached.',
    );
    expect(field('name-input')).toHaveValue('Corp npm');
    expect(submitButton()).toBeEnabled();
  });
});

describe('RegistryForm connection test', () => {
  it('announces progress, then shows the result, the certificates and the sandbox warning', async () => {
    const user = userEvent.setup();
    let finish: (value: unknown) => void = () => {};
    service.testInput.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    renderForm();
    await fillBasics(user);

    await user.click(field('test-button'));

    expect(screen.getByRole('status')).toHaveTextContent(
      'Testing the connection. This can take up to 30 seconds.',
    );
    expect(field('test-button')).toBeDisabled();
    expect(submitButton()).toBeDisabled();
    expect(service.testInput).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Corp npm', url: NEXUS_NPM, auth: { kind: 'none' } }),
      undefined,
    );

    finish({
      test: PASSED_TEST,
      caCertificates: [
        {
          subject: 'CN=Corp Root CA',
          notAfter: '2030-01-01T00:00:00.000Z',
          expired: false,
          expiresSoon: false,
        },
        {
          subject: 'CN=Old CA',
          notAfter: '2020-01-01T00:00:00.000Z',
          expired: true,
          expiresSoon: false,
        },
        {
          subject: 'CN=Ending CA',
          notAfter: '2026-12-30T00:00:00.000Z',
          expired: false,
          expiresSoon: true,
        },
      ],
      sandboxWarning: {
        host: 'nexus.example.com',
        message: 'Agents cannot reach this registry until nexus.example.com is allowed.',
      },
    });

    const result = await screen.findByTestId('registry-form-test-result');
    expect(result).toHaveAttribute('role', 'status');
    expect(result).toHaveTextContent('The connection test passed');
    expect(result).toHaveTextContent(PASSED_TEST.cause);
    expect(field('test-button')).toBeEnabled();

    const certificates = within(screen.getByRole('list', { name: 'CA certificates' }));
    const [healthy, expired, ending] = certificates.getAllByRole('listitem');
    expect(healthy).toHaveTextContent('CN=Corp Root CA');
    expect(healthy).not.toHaveTextContent(/Expired|within 30 days/);
    expect(expired).toHaveTextContent('CN=Old CA');
    expect(within(expired).getByText('Expired')).toBeInTheDocument();
    expect(within(ending).getByText('Expires within 30 days')).toBeInTheDocument();

    expect(field('sandbox-warning')).toHaveTextContent(
      'Agents cannot reach this registry until nexus.example.com is allowed.',
    );
    expect(service.create).not.toHaveBeenCalled();
  });

  it('shows a failed test with cause and fix, and drops it when the URL is edited', async () => {
    const user = userEvent.setup();
    service.testInput.mockResolvedValue({ test: FAILED_TEST, caCertificates: [] });
    renderForm();
    await fillBasics(user);

    await user.click(field('test-button'));

    const result = await screen.findByTestId('registry-form-test-result');
    expect(result).toHaveTextContent('The connection test failed');
    expect(result).toHaveTextContent(`Cause: ${FAILED_TEST.cause}`);
    expect(result).toHaveTextContent(`Fix: ${FAILED_TEST.fix}`);
    expect(field('url-input')).toHaveValue(NEXUS_NPM);

    // The result described the old address.
    await user.type(field('url-input'), 'x');
    expect(screen.queryByTestId('registry-form-test-result')).not.toBeInTheDocument();
  });

  it('shows a problem the test reports at its field', async () => {
    const user = userEvent.setup();
    service.testInput.mockRejectedValue(
      registryApiError(400, {
        code: 'VALIDATION_ERROR',
        issues: [{ field: 'caPem', message: 'The CA certificate is not valid PEM' }],
      }),
    );
    renderForm();
    await fillBasics(user);
    await user.click(field('ca-textarea'));
    await user.paste('not a certificate');

    await user.click(field('test-button'));

    const message = await screen.findByText('The CA certificate is not valid PEM');
    expect(field('ca-textarea')).toHaveAttribute('aria-invalid', 'true');
    expect(field('ca-textarea').getAttribute('aria-describedby')?.split(' ')).toContain(message.id);
    expect(field('ca-textarea')).toHaveValue('not a certificate');
    expect(screen.queryByTestId('registry-form-test-result')).not.toBeInTheDocument();
  });
});

describe('RegistryForm edit', () => {
  const stored = registryFixture({
    registryId: 'reg-maven',
    name: 'Corp maven',
    family: 'maven',
    url: 'https://nexus.example.com/repository/maven-public/',
    auth: { kind: 'basic', username: 'reader', secretSet: true },
    revision: 7,
  });

  it('keeps the stored password when the field stays empty and sends the revision', async () => {
    const user = userEvent.setup();
    service.get.mockResolvedValue(
      detailFixture(stored, {
        runningIntents: 2,
        environments: [{ environmentId: 'java', name: 'Java 21' }],
      }),
    );
    service.update.mockResolvedValue({ registry: stored });
    renderForm('reg-maven');

    const name = await screen.findByTestId('registry-form-name-input');
    expect(service.get).toHaveBeenCalledWith('reg-maven');
    expect(name).toHaveValue('Corp maven');
    expect(field('secret-input')).toHaveValue('');
    expect(screen.getByText(/A password is stored\. Leave this field empty to keep it/)).toBe(
      document.getElementById(field('secret-input').getAttribute('aria-describedby') ?? ''),
    );
    // The family is fixed after creation.
    expect(field('family-maven-radio')).toBeChecked();
    expect(field('family-maven-radio')).toBeDisabled();
    expect(field('family-npm-radio')).toBeDisabled();
    expect(field('usage')).toHaveTextContent('2 running intents use this registry.');
    expect(field('usage')).toHaveTextContent(
      'A change of mode or scopes that conflicts with another registry of their environment fails their next stage.',
    );
    expect(field('usage')).toHaveTextContent('Selected by: Java 21.');

    await user.clear(name);
    await user.type(name, 'Corp maven central');
    await user.click(submitButton());

    await waitFor(() => expect(onSaved).toHaveBeenCalledWith({ registry: stored }));
    expect(service.update).toHaveBeenCalledWith(
      'reg-maven',
      {
        name: 'Corp maven central',
        family: 'maven',
        url: 'https://nexus.example.com/repository/maven-public/',
        mode: 'replace',
        scopes: [],
        auth: { kind: 'basic', username: 'reader' },
        caPem: null,
        revision: 7,
      },
      { saveAnyway: false },
    );
    expect(service.create).not.toHaveBeenCalled();
  });

  it('sends a new password when one is typed and names the registry in a form test', async () => {
    const user = userEvent.setup();
    service.get.mockResolvedValue(detailFixture(stored, { runningIntents: null }));
    service.testInput.mockResolvedValue({ test: PASSED_TEST, caCertificates: [] });
    service.update.mockResolvedValue({ registry: stored, test: PASSED_TEST });
    renderForm('reg-maven');

    await screen.findByTestId('registry-form-name-input');
    expect(field('usage')).toHaveTextContent(
      'The number of running intents that use this registry is unknown.',
    );

    await user.click(field('test-button'));
    await screen.findByTestId('registry-form-test-result');
    expect(service.testInput).toHaveBeenCalledWith(
      expect.objectContaining({ auth: { kind: 'basic', username: 'reader' } }),
      'reg-maven',
    );

    await user.type(field('secret-input'), SECRET);
    await user.click(submitButton());

    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(service.update.mock.calls[0][1]).toMatchObject({
      auth: { kind: 'basic', username: 'reader', password: SECRET },
      revision: 7,
    });
  });

  it('offers a reload when someone else changed the registry', async () => {
    const user = userEvent.setup();
    service.get
      .mockResolvedValueOnce(detailFixture(stored))
      .mockResolvedValueOnce(detailFixture({ ...stored, name: 'Corp maven renamed', revision: 8 }));
    service.update.mockRejectedValue(
      registryApiError(409, {
        error: 'The definition changed since you opened it.',
        code: 'PACKAGE_REGISTRY_CHANGED',
      }),
    );
    renderForm('reg-maven');

    await screen.findByTestId('registry-form-name-input');
    await user.click(submitButton());

    expect(await screen.findByTestId('registry-form-error')).toHaveTextContent(
      'Someone else changed this registry while you were editing it. Nothing was saved.',
    );
    expect(onSaved).not.toHaveBeenCalled();

    await user.click(field('reload-button'));

    await waitFor(() => expect(field('name-input')).toHaveValue('Corp maven renamed'));
    expect(service.get).toHaveBeenCalledTimes(2);
    expect(screen.queryByTestId('registry-form-error')).not.toBeInTheDocument();
  });

  it('shows which environments a change of mode conflicts with', async () => {
    const user = userEvent.setup();
    service.get.mockResolvedValue(detailFixture({ ...stored, mode: 'additional' }));
    service.update.mockRejectedValue(
      registryApiError(409, {
        error: 'Conflict',
        code: 'PACKAGE_REGISTRY_CONFLICT',
        conflicts: [
          {
            environmentId: 'java',
            environmentName: 'Java 21',
            registryName: 'Other maven',
            message: '"Java 21" already selects the default Maven registry "Other maven".',
          },
        ],
      }),
    );
    renderForm('reg-maven');

    await screen.findByTestId('registry-form-name-input');
    await user.click(field('mode-replace-radio'));
    await user.click(submitButton());

    const problem = await screen.findByTestId('registry-form-error');
    expect(problem).toHaveAttribute('role', 'alert');
    expect(problem).toHaveTextContent(
      '"Java 21" already selects the default Maven registry "Other maven".',
    );
    expect(field('mode-replace-radio')).toBeChecked();
    expect(onSaved).not.toHaveBeenCalled();
  });

  it('shows a load failure with a retry instead of an empty form', async () => {
    const user = userEvent.setup();
    service.get
      .mockRejectedValueOnce(registryApiError(404, { error: 'Registry not found' }))
      .mockResolvedValueOnce(detailFixture(stored));
    renderForm('reg-maven');

    expect(await screen.findByText('The registry could not be loaded')).toBeInTheDocument();
    expect(screen.getByText('Registry not found')).toBeInTheDocument();
    expect(screen.queryByTestId('registry-form-name-input')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Retry' }));

    expect(await screen.findByTestId('registry-form-name-input')).toHaveValue('Corp maven');
  });
});
