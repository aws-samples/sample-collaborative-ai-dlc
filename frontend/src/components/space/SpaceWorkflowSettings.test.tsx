// The package registries line of the workflow settings: which environment it
// asks about, what it shows, and that a failed read leaves the settings usable.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';

const mocks = vi.hoisted(() => ({
  listWorkflows: vi.fn(),
  listEnvironments: vi.fn(),
  getDefault: vi.fn(),
  listForEnvironment: vi.fn(),
}));
vi.mock('@/services/workflows', () => ({
  workflowsService: { list: mocks.listWorkflows },
}));
vi.mock('@/services/environments', () => ({
  environmentsService: { list: mocks.listEnvironments, getDefault: mocks.getDefault },
}));
vi.mock('@/services/packageRegistries', () => ({
  packageRegistriesService: { listForEnvironment: mocks.listForEnvironment },
}));

import { SpaceWorkflowSettings } from './SpaceWorkflowSettings';

const renderSettings = (environmentId: string) =>
  render(
    <SpaceWorkflowSettings
      workflowId="aidlc-v2"
      onWorkflowChange={vi.fn()}
      environmentId={environmentId}
      onEnvironmentChange={vi.fn()}
      disabled={false}
    />,
  );

beforeEach(() => {
  vi.clearAllMocks();
  mocks.listWorkflows.mockResolvedValue({
    workflows: [{ workflowId: 'aidlc-v2', name: 'AI-DLC v2' }],
  });
  mocks.listEnvironments.mockResolvedValue([
    { environmentId: 'standard', name: 'Standard' },
    { environmentId: 'java', name: 'Java', description: 'Java toolchain' },
  ]);
  mocks.getDefault.mockResolvedValue({ environmentId: 'standard' });
  mocks.listForEnvironment.mockImplementation((environmentId: string) =>
    Promise.resolve({
      registries:
        environmentId === 'java'
          ? [
              { name: 'Corp npm', family: 'npm' },
              { name: 'Corp maven', family: 'maven' },
            ]
          : [],
    }),
  );
});

describe('SpaceWorkflowSettings package registries', () => {
  it('names the registries of the chosen environment by name and tool family', async () => {
    renderSettings('java');

    expect(await screen.findByTestId('environment-registries-line')).toHaveTextContent(
      /^Package registries: Corp npm \(npm\), Corp maven \(Maven\)$/,
    );
    expect(mocks.listForEnvironment).toHaveBeenCalledWith('java');
    expect(await screen.findByText('Java toolchain')).toBeInTheDocument();
  });

  it('asks about the platform default when no environment is chosen and shows no line for none', async () => {
    renderSettings('');

    await waitFor(() => expect(mocks.listForEnvironment).toHaveBeenCalledWith('standard'));
    expect(mocks.listForEnvironment).not.toHaveBeenCalledWith('java');
    await Promise.all(mocks.listForEnvironment.mock.results.map((result) => result.value));
    await screen.findByRole('heading', { name: 'Workflow settings' });
    expect(screen.queryByTestId('environment-registries-line')).not.toBeInTheDocument();
  });

  it('keeps the settings usable when the registries cannot be read', async () => {
    mocks.listForEnvironment.mockRejectedValue(new Error('offline'));
    renderSettings('java');

    expect(await screen.findByText('Java toolchain')).toBeInTheDocument();
    await waitFor(() => expect(mocks.listForEnvironment).toHaveBeenCalledWith('java'));
    expect(screen.queryByTestId('environment-registries-line')).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByText(/offline/)).not.toBeInTheDocument();
  });
});
