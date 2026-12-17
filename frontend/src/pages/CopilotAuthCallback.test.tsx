import { StrictMode } from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router';
import { expect, it, vi } from 'vitest';
import CopilotAuthCallback from './CopilotAuthCallback';
import type { copilotAuthorizationService } from '@/services/copilotAuthorization';

const service = (): typeof copilotAuthorizationService => ({
  status: vi.fn(async () => ({ status: 'not-connected' as const, revision: 0 })),
  begin: vi.fn(async () => 'https://github.com/login/oauth/authorize?client_id=fixture'),
  complete: vi.fn(async () => ({ status: 'connected' as const, revision: 1, githubUserId: '123' })),
  disconnect: vi.fn(async () => ({ status: 'revoked' as const, revision: 2 })),
});
const mount = (api: typeof copilotAuthorizationService) => {
  window.history.replaceState({}, '', '/auth/copilot/callback?code=single-use&state=opaque');
  render(
    <StrictMode>
      <MemoryRouter initialEntries={['/auth/copilot/callback']}>
        <Routes>
          <Route path="/auth/copilot/callback" element={<CopilotAuthCallback service={api} />} />
          <Route path="/account/settings" element={<p>Account settings</p>} />
        </Routes>
      </MemoryRouter>
    </StrictMode>,
  );
};
it('exchanges a single-use callback only once in StrictMode and removes credentials from the URL', async () => {
  const api = service();
  mount(api);
  expect(await screen.findByText('Account settings')).toBeInTheDocument();
  expect(api.complete).toHaveBeenCalledExactlyOnceWith('single-use', 'opaque');
  expect(window.location.search).toBe('');
});
it('does not replay a failed exchange or display a raw credential-bearing error', async () => {
  const api = service();
  vi.mocked(api.complete).mockRejectedValue(new Error('sensitive upstream diagnostic'));
  mount(api);
  await waitFor(() =>
    expect(screen.getByRole('alert')).toHaveTextContent('Check its status in account settings'),
  );
  expect(api.complete).toHaveBeenCalledTimes(1);
  expect(screen.queryByText('sensitive upstream diagnostic')).not.toBeInTheDocument();
});
