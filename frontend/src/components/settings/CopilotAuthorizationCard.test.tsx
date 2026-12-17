import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { CopilotAuthorizationCard } from './CopilotAuthorizationCard';
import type { copilotAuthorizationService } from '@/services/copilotAuthorization';

it('loads status without authorizing, then requires an explicit user action to leave for GitHub', async () => {
  const service: typeof copilotAuthorizationService = {
    status: vi.fn(async () => ({ status: 'not-connected' as const, revision: 0 })),
    begin: vi.fn(async () => 'https://github.com/login/oauth/authorize?client_id=fixture'),
    complete: vi.fn(),
    disconnect: vi.fn(),
  };
  const redirect = vi.fn();
  const user = userEvent.setup();
  render(<CopilotAuthorizationCard service={service} redirect={redirect} />);
  expect(await screen.findByText('Not authorized')).toBeInTheDocument();
  expect(service.begin).not.toHaveBeenCalled();
  await user.click(screen.getByRole('button', { name: 'Authorize GitHub' }));
  expect(redirect).toHaveBeenCalledWith(
    'https://github.com/login/oauth/authorize?client_id=fixture',
  );
});
it('disconnects only the revision that was displayed and surfaces service failures', async () => {
  const service: typeof copilotAuthorizationService = {
    status: vi.fn(async () => ({ status: 'connected' as const, revision: 7, githubUserId: '123' })),
    begin: vi.fn(),
    complete: vi.fn(),
    disconnect: vi.fn(async () => ({ status: 'revoked' as const, revision: 8 })),
  };
  const user = userEvent.setup();
  render(<CopilotAuthorizationCard service={service} />);
  await screen.findByText(/GitHub user 123/);
  await user.click(screen.getByRole('button', { name: 'Disconnect' }));
  expect(service.disconnect).toHaveBeenCalledWith(7);
  expect(await screen.findByText('Disconnected from this application')).toBeInTheDocument();
  vi.mocked(service.begin).mockRejectedValue(new Error('Broker unavailable'));
  await user.click(screen.getByRole('button', { name: 'Authorize GitHub' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Broker unavailable');
});
