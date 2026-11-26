import { useState } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@/test/query';
import userEvent from '@testing-library/user-event';
import type { GitHubAdminConfig } from '@/services/gitProvider';

const updateConfig = vi.fn();
vi.mock('@/services/gitProvider', () => ({
  githubAdminService: {
    updateConfig: (...args: unknown[]) => updateConfig(...args),
  },
}));

import { GitHubSourceControlCard } from './GitHubSourceControlCard';

const baseConfig = (overrides: Partial<GitHubAdminConfig> = {}): GitHubAdminConfig => ({
  oauthConfigured: false,
  appId: null,
  privateKeySet: false,
  appConfigured: false,
  appIdentity: null,
  ...overrides,
});
const verified = baseConfig({
  appId: '123456',
  privateKeySet: true,
  appConfigured: true,
  appIdentity: 'aidlc[bot]',
});

beforeEach(() => {
  vi.clearAllMocks();
});

// The tab owns the config and feeds the fresh one back after a save.
function Harness({
  initial,
  onSaved,
}: {
  initial: GitHubAdminConfig;
  onSaved: (fresh: GitHubAdminConfig) => void;
}) {
  const [config, setConfig] = useState(initial);
  return (
    <GitHubSourceControlCard
      config={config}
      onSaved={(fresh) => {
        setConfig(fresh);
        onSaved(fresh);
      }}
    />
  );
}

describe('GitHubSourceControlCard (GitHub App method)', () => {
  it('a verified App is a summary with Rotate key / Change, never an open edit form (CF22)', async () => {
    const user = userEvent.setup();
    render(<GitHubSourceControlCard config={verified} onSaved={vi.fn()} />);

    expect(screen.getByText(/App verified as/)).toBeVisible();
    expect(screen.getByText('aidlc[bot]')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Rotate key' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Change' })).toBeVisible();
    expect(screen.queryByLabelText('App ID')).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/Private key/)).not.toBeInTheDocument();
    expect(screen.queryByText('123456')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Technical details' }));
    expect(screen.getByText('123456')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Copy App ID' })).toBeVisible();
  });

  it('Change opens the form with the current App ID and returns to the summary after a verified save', async () => {
    const user = userEvent.setup();
    const onSaved = vi.fn();
    updateConfig.mockResolvedValue({ ...verified, appId: '654321' });
    render(<Harness initial={verified} onSaved={onSaved} />);

    await user.click(screen.getByRole('button', { name: 'Change' }));
    const appId = screen.getByLabelText('App ID');
    expect(appId).toHaveValue('123456');
    await user.clear(appId);
    await user.type(appId, '654321');
    await user.click(screen.getByRole('button', { name: 'Save GitHub App settings' }));

    expect(updateConfig).toHaveBeenCalledWith({ appId: '654321' });
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith({ ...verified, appId: '654321' }));
    expect(await screen.findByText('Saved and verified')).toBeVisible();
    expect(screen.queryByLabelText('App ID')).not.toBeInTheDocument();
  });

  it('Rotate key opens the form focused on the private key and sends only the key', async () => {
    const user = userEvent.setup();
    updateConfig.mockResolvedValue(verified);
    render(<GitHubSourceControlCard config={verified} onSaved={vi.fn()} />);

    await user.click(screen.getByRole('button', { name: 'Rotate key' }));
    const key = screen.getByLabelText(/Private key/);
    expect(key).toHaveFocus();
    await user.type(key, 'PEM');
    await user.click(screen.getByRole('button', { name: 'Save GitHub App settings' }));

    expect(updateConfig).toHaveBeenCalledWith({ privateKey: 'PEM' });
  });

  it('Cancel on a verified App discards the typed values and shows the summary again', async () => {
    const user = userEvent.setup();
    render(<GitHubSourceControlCard config={verified} onSaved={vi.fn()} />);

    await user.click(screen.getByRole('button', { name: 'Change' }));
    await user.type(screen.getByLabelText(/Private key/), 'PEM');
    await user.click(screen.getByRole('button', { name: 'Cancel' }));

    expect(screen.getByRole('button', { name: 'Rotate key' })).toBeVisible();
    expect(screen.queryByLabelText(/Private key/)).not.toBeInTheDocument();
    expect(updateConfig).not.toHaveBeenCalled();
  });

  it('first setup starts in the form and saves only the platform App identity fields', async () => {
    const user = userEvent.setup();
    const onSaved = vi.fn();
    updateConfig.mockResolvedValue(verified);
    render(<Harness initial={baseConfig()} onSaved={onSaved} />);

    expect(screen.queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save GitHub App settings' })).toBeDisabled();
    expect(screen.queryByLabelText('Installation ID')).not.toBeInTheDocument();
    await user.type(screen.getByLabelText('App ID'), '123');
    await user.type(screen.getByLabelText(/Private key/), 'PEM');
    await user.click(screen.getByRole('button', { name: 'Save GitHub App settings' }));

    expect(updateConfig).toHaveBeenCalledWith({ appId: '123', privateKey: 'PEM' });
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith(verified));
    expect(await screen.findByText('aidlc[bot]')).toBeVisible();
  });

  it('an incomplete setup keeps the stored key and says what is missing', () => {
    render(
      <GitHubSourceControlCard config={baseConfig({ privateKeySet: true })} onSaved={vi.fn()} />,
    );

    expect(screen.getByLabelText('App ID')).toHaveValue('');
    expect(screen.getByText('Key stored')).toBeVisible();
    expect(screen.getByLabelText(/Private key/)).toHaveAttribute(
      'placeholder',
      'Paste a new key to rotate, or leave blank',
    );
  });

  it('shows the verification error as an alert with the form ready to fix it', () => {
    render(
      <GitHubSourceControlCard
        config={baseConfig({
          appId: '123',
          privateKeySet: true,
          appConfigurationError: 'GitHub App credentials are invalid',
        })}
        onSaved={vi.fn()}
      />,
    );

    expect(screen.getByRole('alert')).toHaveTextContent('GitHub App credentials are invalid');
    expect(screen.getByLabelText('App ID')).toHaveValue('123');
  });

  it('a rejected save keeps the form and reports the backend reason', async () => {
    const user = userEvent.setup();
    updateConfig.mockRejectedValue(
      Object.assign(new Error('Bad Request'), { body: { error: 'Private key is not valid PEM' } }),
    );
    render(<GitHubSourceControlCard config={baseConfig()} onSaved={vi.fn()} />);

    await user.type(screen.getByLabelText('App ID'), '123');
    await user.type(screen.getByLabelText(/Private key/), 'nope');
    await user.click(screen.getByRole('button', { name: 'Save GitHub App settings' }));

    expect(await screen.findByText('Private key is not valid PEM')).toBeVisible();
    expect(screen.getByLabelText('App ID')).toHaveValue('123');
  });
});
