import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@/test/query';
import userEvent from '@testing-library/user-event';
import type { AgentAuthImpactReview, SpaceAgentCredentialStatus } from '@/services/agents';

// The real card, service and cache. Only HTTP is stubbed, so the test decides
// in which order the responses arrive.
const get = vi.fn();
const put = vi.fn();
vi.mock('@/services/api', async (importActual) => ({
  ...(await importActual<typeof import('@/services/api')>()),
  api: {
    get: (...args: unknown[]) => get(...args),
    put: (...args: unknown[]) => put(...args),
  },
}));

import { AgentCredentialScopeCard } from './AgentCredentialScopeCard';
import { queryClient } from '@/lib/queryClient';
import { qk } from '@/lib/queryKeys';

// What the server returns for a space in IAM mode: its own role, or the platform's.
const spaceStatus = (source: 'space' | 'platform'): SpaceAgentCredentialStatus => ({
  bedrockBearerTokenSet: false,
  kiroApiKeySet: false,
  platformFallback: { bedrockBearerTokenSet: false, kiroApiKeySet: false },
  authentication: {
    policy: { mode: 'iam', revision: 1, defaultConnectionId: 'iam-platform' },
    modes: [{ id: 'iam', label: 'IAM', available: true }],
    reviewRequired: true,
    canManageConnections: true,
    personalMechanisms: [],
    hasOverride: source === 'space',
    connection: {
      id: `iam-${source}`,
      mode: 'iam',
      backend: 'bedrock',
      mechanism: 'assume-role',
      source,
      state: 'ready',
      configuration: {
        roleArn: `arn:aws:iam::222222222222:role/${source}-inference`,
        region: 'eu-west-1',
      },
    },
  },
});

const review: AgentAuthImpactReview = {
  id: 'review-1',
  createdAt: '2026-11-30T09:00:00.000Z',
  policyRevision: 1,
  candidate: { kind: 'space-selection', source: 'space', projectId: 'p1', connectionId: null },
  complete: true,
  limitations: [],
  counts: {},
  items: [],
};

beforeEach(() => {
  get.mockReset();
  put
    .mockReset()
    .mockImplementation(
      async (_path: string, body: { authenticationChange: { action: string } }) =>
        body.authenticationChange.action === 'preview' ? review : { saved: true },
    );
});

describe('AgentCredentialScopeCard with a read in flight', () => {
  it('shows the platform connection after the switch when an earlier refresh answers last', async () => {
    const user = userEvent.setup();
    // An earlier visit left the space's own role in the cache; it is out of date by now.
    queryClient.setQueryData(qk.projectCredentials('p1'), spaceStatus('space'), {
      updatedAt: Date.now() - 60_000,
    });
    let answerRefresh: (value: unknown) => void = () => {};
    get
      .mockReturnValueOnce(new Promise((resolve) => (answerRefresh = resolve)))
      .mockResolvedValue(spaceStatus('platform'));

    render(<AgentCredentialScopeCard scope="space" projectId="p1" />);
    // The cached record shows at once while the refresh runs.
    expect(screen.getByText(/Space IAM role override/)).toBeInTheDocument();
    expect(get).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole('button', { name: 'Use platform connection' }));
    await user.click(await screen.findByRole('button', { name: 'Confirm change' }));
    // The change is applied, which closes its review, before the earlier refresh answers.
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Confirm change' })).not.toBeInTheDocument(),
    );
    expect(put).toHaveBeenLastCalledWith('/agents/settings', {
      authenticationChange: { action: 'apply', reviewId: 'review-1' },
    });
    // That refresh started before the change, so it still reports the space's own role.
    answerRefresh(spaceStatus('space'));

    expect(await screen.findByText(/Inherits platform connection/)).toBeInTheDocument();
    expect(screen.queryByText(/Space IAM role override/)).not.toBeInTheDocument();
    expect(
      screen.getByText('Role: arn:aws:iam::222222222222:role/platform-inference'),
    ).toBeInTheDocument();
    expect(queryClient.getQueryData(qk.projectCredentials('p1'))).toEqual(spaceStatus('platform'));
    expect(get).toHaveBeenCalledTimes(2);
  });
});
