// The AI-DLC source card on the General tab: the settings card of a space whose
// methodology is AI-DLC. It belongs to native execution, whose flag reaches the
// tab through the space response SpacePermissionsProvider reads, so these tests
// render the real provider over a mocked space response.

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import type { Project } from '@/services/projects';

const getSpace = vi.hoisted(() => vi.fn());
vi.mock('@/services/projects', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/projects')>();
  return { ...actual, projectsService: { ...actual.projectsService, get: getSpace } };
});

import { GeneralTab } from './GeneralTab';
import { SpacePermissionsProvider, useSpacePermissions } from '@/contexts/SpacePermissionsContext';

const project = {
  id: 'p1',
  name: 'Space',
  gitProvider: 'github',
  gitRepo: 'acme/api',
  agentCli: 'kiro',
  createdAt: 'T',
  trackers: [],
  repos: [{ url: 'acme/api', provider: 'github', role: 'primary' }],
  kind: 'v2',
  nativeMethodology: {
    id: 'aidlc',
    settings: {
      repository: 'https://github.com/awslabs/aidlc-workflows',
      ref: '',
      isDefault: true,
      plugins: [],
    },
  },
} as unknown as Project;

// The single-space response: the permissions and, for a v2 space, the flag.
const space = (flag?: 'enabled' | 'disabled') => ({
  ...project,
  userRole: 'owner',
  permissions: { read: true, write: true, manage: true },
  ...(flag ? { nativeExecution: flag } : {}),
});

// Says when the space response, and with it the flag, has been applied.
const SpaceResponseProbe = () => (useSpacePermissions().loading ? null : <p>Space loaded</p>);

const renderTab = (shown: Project = project) =>
  render(
    <SpacePermissionsProvider projectId="p1">
      <SpaceResponseProbe />
      <GeneralTab project={shown} canEdit onProjectUpdated={vi.fn()} />
    </SpacePermissionsProvider>,
  );

beforeEach(() => {
  getSpace.mockReset();
});

describe('GeneralTab AI-DLC source', () => {
  it('shows the AI-DLC source below the runtime settings when native execution is enabled', async () => {
    getSpace.mockResolvedValue(space('enabled'));
    renderTab();

    const card = await screen.findByText('AI-DLC source');
    expect(screen.getByRole('button', { name: 'Save AI-DLC source' })).toBeInTheDocument();
    expect(
      screen.getByText('Runtime').compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it('hands the connections of the setting to the card', async () => {
    getSpace.mockResolvedValue(space('enabled'));
    renderTab({
      ...project,
      nativeMethodology: {
        id: 'aidlc',
        settings: {
          provider: 'github',
          repository: 'acme/aidlc',
          ref: '',
          isDefault: false,
          plugins: [],
        },
        connections: [
          {
            provider: 'github',
            repository: 'acme/aidlc',
            authType: 'github-app',
            status: 'active',
            invalidReason: null,
            verifiedAt: '2026-12-03T10:00:00.000Z',
          },
        ],
      },
    });

    expect(await screen.findByText('Connected through the GitHub App')).toBeInTheDocument();
  });

  it.each([
    ['disabled', space('disabled')],
    ['not reported', space()],
  ])('renders nothing of the AI-DLC source when the flag is %s', async (_, response) => {
    getSpace.mockResolvedValue(response);
    renderTab();

    // What must stay absent is looked for after the response has been applied.
    await screen.findByText('Space loaded');

    expect(screen.queryByText(/AI-DLC source/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /AI-DLC source/ })).not.toBeInTheDocument();
    // The tab is otherwise as it was.
    expect(screen.getByRole('button', { name: 'Save Changes' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save Runtime' })).toBeInTheDocument();
  });

  it('renders nothing of the AI-DLC source for a backend that does not report the setting', async () => {
    getSpace.mockResolvedValue(space('enabled'));
    renderTab({ ...project, nativeMethodology: undefined });

    await screen.findByText('Space loaded');

    expect(screen.queryByText(/AI-DLC source/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save Runtime' })).toBeInTheDocument();
  });

  it('renders nothing of the AI-DLC source for a space whose methodology is not AI-DLC', async () => {
    getSpace.mockResolvedValue(space('enabled'));
    // No such methodology exists; the tab has a card for AI-DLC only.
    renderTab({
      ...project,
      nativeMethodology: { id: 'other', settings: {} },
    } as unknown as Project);

    await screen.findByText('Space loaded');

    expect(screen.queryByText(/AI-DLC source/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save Runtime' })).toBeInTheDocument();
  });

  it('renders nothing of the AI-DLC source outside a space response', () => {
    render(<GeneralTab project={project} canEdit onProjectUpdated={vi.fn()} />);

    expect(screen.getByText('Runtime')).toBeInTheDocument();
    expect(screen.queryByText(/AI-DLC source/)).not.toBeInTheDocument();
  });
});
