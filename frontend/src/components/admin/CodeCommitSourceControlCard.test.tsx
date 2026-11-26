import { useState } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@/test/query';
import userEvent from '@testing-library/user-event';
import type { CodeCommitAdminConfig } from '@/services/codecommit';

const updateConfig = vi.fn();
vi.mock('@/services/codecommit', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/codecommit')>();
  return {
    ...actual,
    codecommitAdminService: {
      updateConfig: (...args: unknown[]) => updateConfig(...args),
    },
  };
});

import { CodeCommitSourceControlCard } from './CodeCommitSourceControlCard';
import { ApiError } from '@/services/api';

const EXTERNAL_ID = 'aidlc:0f8fad5b-d9cb-469f-a165-70867728950e';
const ROLE = 'arn:aws:iam::123456789012:role/aidlc-codecommit';

const baseConfig = (overrides: Partial<CodeCommitAdminConfig> = {}): CodeCommitAdminConfig => ({
  principals: [
    'arn:aws:iam::999999999999:role/aidlc-credential-broker',
    'arn:aws:iam::999999999999:role/aidlc-source-control',
    'arn:aws:iam::999999999999:role/aidlc-codecommit',
  ],
  externalId: EXTERNAL_ID,
  trustPolicy: {
    Statement: [{ Condition: { StringEquals: { 'sts:ExternalId': EXTERNAL_ID } } }],
  },
  permissionsPolicy: {
    Statement: [
      { Sid: 'ListRepositoriesInAccount', Action: 'codecommit:ListRepositories', Resource: '*' },
    ],
  },
  regions: ['us-east-1', 'eu-west-1'],
  roleArn: null,
  region: null,
  ...overrides,
});

beforeEach(() => {
  vi.clearAllMocks();
  // Radix Select drives pointer-capture APIs jsdom does not implement.
  window.HTMLElement.prototype.hasPointerCapture = vi.fn().mockReturnValue(false);
  window.HTMLElement.prototype.setPointerCapture = vi.fn();
  window.HTMLElement.prototype.releasePointerCapture = vi.fn();
  window.HTMLElement.prototype.scrollIntoView = vi.fn();
});

// The tab owns the config and feeds the fresh one back after a save.
function Harness({
  initial,
  onSaved,
}: {
  initial: CodeCommitAdminConfig;
  onSaved: (fresh: CodeCommitAdminConfig) => void;
}) {
  const [config, setConfig] = useState(initial);
  return (
    <CodeCommitSourceControlCard
      config={config}
      onSaved={(fresh) => {
        setConfig(fresh);
        onSaved(fresh);
      }}
    />
  );
}

describe('CodeCommitSourceControlCard (CodeCommit method)', () => {
  it('first setup: the form is open and the IAM policies sit inside a collapsed setup guide', async () => {
    const user = userEvent.setup();
    render(<CodeCommitSourceControlCard config={baseConfig()} onSaved={vi.fn()} />);

    expect(screen.getByLabelText('Role ARN')).toBeVisible();
    // Setup guide hidden by default, like the other providers.
    const toggle = screen.getByRole('button', { name: 'Setup guide' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId('codecommit-trust-policy')).not.toBeInTheDocument();
    expect(screen.queryByText(EXTERNAL_ID)).not.toBeInTheDocument();
    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByTestId('codecommit-trust-policy')).toHaveTextContent(EXTERNAL_ID);
    expect(screen.getByTestId('codecommit-permissions-policy')).toHaveTextContent(
      'ListRepositories',
    );
    expect(screen.getByRole('button', { name: 'Test & save' })).toBeVisible();
  });

  it('first setup: the permissions policy is filled from the typed role ARN before any save', async () => {
    const user = userEvent.setup();
    render(
      <CodeCommitSourceControlCard
        config={baseConfig({
          permissionsPolicy: {
            Statement: [
              {
                Sid: 'UseTaggedRepositories',
                Resource: 'arn:aws:codecommit:<region>:<account-id>:*',
              },
            ],
          },
        })}
        onSaved={vi.fn()}
      />,
    );
    await user.click(screen.getByRole('button', { name: 'Setup guide' }));
    const policy = await screen.findByTestId('codecommit-permissions-policy');
    expect(policy).toHaveTextContent('<account-id>');
    await user.type(screen.getByLabelText('Role ARN'), ROLE);
    expect(screen.getByTestId('codecommit-permissions-policy')).toHaveTextContent(
      'arn:aws:codecommit:<region>:123456789012:*',
    );
    expect(screen.getByTestId('codecommit-permissions-policy')).not.toHaveTextContent(
      '<account-id>',
    );
    expect(updateConfig).not.toHaveBeenCalled();
  });

  it('Test & save sends role + region, reports the fresh config and shows the summary', async () => {
    const onSaved = vi.fn();
    const fresh = baseConfig({ roleArn: ROLE, region: 'us-east-1' });
    updateConfig.mockResolvedValue(fresh);
    const user = userEvent.setup();
    render(<Harness initial={baseConfig()} onSaved={onSaved} />);

    await user.type(screen.getByLabelText('Role ARN'), ROLE);
    await user.click(screen.getByLabelText('Repository region'));
    await user.click(await screen.findByRole('option', { name: 'us-east-1' }));
    await user.click(screen.getByRole('button', { name: 'Test & save' }));

    await waitFor(() =>
      expect(updateConfig).toHaveBeenCalledWith({ roleArn: ROLE, region: 'us-east-1' }),
    );
    expect(onSaved).toHaveBeenCalledWith(fresh);
    expect(await screen.findByText('Connected in us-east-1.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Change' })).toBeInTheDocument();
    expect(screen.queryByLabelText('Role ARN')).not.toBeInTheDocument();
  });

  it('change: the policy follows the new role ARN and region, not the saved ones', async () => {
    const user = userEvent.setup();
    render(
      <CodeCommitSourceControlCard
        config={baseConfig({
          roleArn: ROLE,
          region: 'us-east-1',
          permissionsPolicy: {
            Statement: [
              {
                Sid: 'UseTaggedRepositories',
                Resource: 'arn:aws:codecommit:<region>:<account-id>:*',
              },
            ],
          },
        })}
        onSaved={vi.fn()}
      />,
    );

    await user.click(screen.getByRole('button', { name: 'Change' }));
    await user.clear(screen.getByLabelText('Role ARN'));
    await user.type(screen.getByLabelText('Role ARN'), 'arn:aws:iam::210987654321:role/new-role');
    await user.click(screen.getByLabelText('Repository region'));
    await user.click(await screen.findByRole('option', { name: 'eu-west-1' }));
    const toggle = screen.getByRole('button', { name: 'Setup guide' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await user.click(toggle);

    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByTestId('codecommit-permissions-policy')).toHaveTextContent(
      'arn:aws:codecommit:eu-west-1:210987654321:*',
    );
  });

  it('trust error (424): shows "Nothing was saved" with the hint and ties it to the field', async () => {
    updateConfig.mockRejectedValue(
      new ApiError(424, 'Trust check failed', {
        error: 'The role refused the platform.',
        hint: 'Check the trust policy lists the 3 platform principals and this exact external ID.',
      }),
    );
    const onSaved = vi.fn();
    const user = userEvent.setup();
    render(<CodeCommitSourceControlCard config={baseConfig()} onSaved={onSaved} />);

    await user.type(screen.getByLabelText('Role ARN'), ROLE);
    await user.click(screen.getByLabelText('Repository region'));
    await user.click(await screen.findByRole('option', { name: 'us-east-1' }));
    await user.click(screen.getByRole('button', { name: 'Test & save' }));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Nothing was saved.');
    expect(alert).toHaveTextContent('The role refused the platform.');
    expect(alert).toHaveTextContent(/exact external ID/i);
    expect(onSaved).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Role ARN')).toBeInTheDocument();
    const field = screen.getByLabelText('Role ARN');
    expect(field).toHaveAttribute('aria-invalid', 'true');
    expect(field.getAttribute('aria-describedby')).toBe(alert.id);
  });

  it('configured: a summary with Change and the role ARN one action away, no open form', async () => {
    const user = userEvent.setup();
    render(
      <CodeCommitSourceControlCard
        config={baseConfig({ roleArn: ROLE, region: 'eu-west-1' })}
        onSaved={vi.fn()}
      />,
    );

    expect(screen.getByText('Connected in eu-west-1.')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Change' })).toBeVisible();
    expect(screen.queryByLabelText('Role ARN')).not.toBeInTheDocument();
    expect(screen.queryByText(ROLE)).not.toBeInTheDocument();
    expect(screen.queryByTestId('codecommit-trust-policy')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Technical details' }));
    expect(screen.getByText(ROLE)).toBeVisible();
    expect(screen.getByRole('button', { name: 'Copy Role ARN' })).toBeVisible();
  });

  it('configured: the setup guide opens from the same toggle as the other providers', async () => {
    const user = userEvent.setup();
    render(
      <CodeCommitSourceControlCard
        config={baseConfig({ roleArn: ROLE, region: 'eu-west-1' })}
        onSaved={vi.fn()}
      />,
    );

    const toggle = screen.getByRole('button', { name: 'Setup guide' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await user.click(toggle);

    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByTestId('codecommit-trust-policy')).toHaveTextContent(EXTERNAL_ID);
    // One toggle only: no separate "Setup guide" button next to Change.
    expect(screen.getAllByRole('button', { name: /setup guide/i })).toHaveLength(1);
  });
});
