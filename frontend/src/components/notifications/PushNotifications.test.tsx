// Browser push in the open application: the subscription of the browser is
// brought up to date when the application starts, and a push notification the
// person selects is opened and marked read, at once or after sign-in. On
// stand-ins for the browser and for the devices the platform holds
// (test/pushBrowser.ts). Sign-in runs through the real route guard and the
// real sign-in page, on a stand-in for who is signed in.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@/test/query';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import type { AuthMode, SsoProvider } from '@/services/auth';

const USER = '0f8fad5b-d9cb-469f-a165-70867728950e';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), delete: vi.fn() }));
const auth = vi.hoisted(() => ({
  user: null as { userId: string } | null,
  login: vi.fn(),
  loginWithSso: vi.fn(),
  configuration: { mode: 'local' as AuthMode, providers: [] as SsoProvider[] },
}));
vi.mock('@/services/api', () => ({ api, ApiError: class ApiError extends Error {} }));
vi.mock('@/services/auth', () => ({ authConfiguration: auth.configuration }));
vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({
    user: auth.user,
    isAuthenticated: auth.user !== null,
    isLoading: false,
    login: auth.login,
    loginWithSso: auth.loginWithSso,
  }),
}));

import { queryClient } from '@/lib/queryClient';
import { rememberPushDevice, rememberedPushDevice } from '@/lib/webPush';
import {
  installPushBrowser,
  pushDeviceBackend,
  pushKey,
  type PushBrowser,
  type PushDeviceBackend,
} from '@/test/pushBrowser';
import { ProtectedRoute } from '@/components/ProtectedRoute';
import Login from '@/pages/Login';
import { PushNotifications } from './PushNotifications';

const KEY = pushKey(1);
const NEW_KEY = pushKey(2);

function Address() {
  const location = useLocation();
  return <output data-testid="address">{location.pathname + location.search}</output>;
}

const shell = (address = '/spaces') => (
  <MemoryRouter initialEntries={[address]}>
    <PushNotifications />
    <Address />
  </MemoryRouter>
);

const address = () => screen.getByTestId('address').textContent;

// The application as App.tsx puts it together: browser push next to the
// routes, the sign-in page open to everybody and every other page behind the
// route guard. It starts on the sign-in page a session that ran out leads to,
// which remembers the page the person was on.
const application = () => (
  <MemoryRouter initialEntries={[{ pathname: '/login', state: { from: { pathname: '/spaces' } } }]}>
    <PushNotifications />
    <Address />
    <Routes>
      <Route path="/login" element={<Login />} />
      <Route
        path="*"
        element={
          <ProtectedRoute>
            <p>The page behind sign-in</p>
          </ProtectedRoute>
        }
      />
    </Routes>
  </MemoryRouter>
);

let browser: PushBrowser;
let backend: PushDeviceBackend;
// The notifications the application marked read.
let read: string[];

beforeEach(() => {
  queryClient.clear();
  window.localStorage.clear();
  auth.user = { userId: USER };
  auth.login.mockReset();
  auth.loginWithSso.mockReset();
  auth.configuration.mode = 'local';
  auth.configuration.providers.length = 0;
  browser = installPushBrowser({ permission: 'granted' });
  backend = pushDeviceBackend(api, { publicKey: KEY });
  read = [];
  const registerDevice = api.post.getMockImplementation()!;
  api.post.mockImplementation(async (path: string, body: unknown) => {
    const id = /^\/users\/me\/notifications\/([^/]+)\/read$/.exec(path)?.[1];
    if (!id) return registerDevice(path, body);
    read.push(decodeURIComponent(id));
    return {};
  });
});
afterEach(() => {
  browser.remove();
});

// The service worker tells the open application what the person selected.
const selected = (data: unknown) => act(() => browser.message(data));

describe('when the application starts', () => {
  it('subscribes the browser again after the platform generated a new key pair', async () => {
    browser.subscription = browser.subscriptionFor(KEY);
    rememberPushDevice({ userId: USER, deviceId: 'device-of-the-old-key' });
    backend.publicKey = NEW_KEY;

    render(shell());

    await waitFor(() => expect(backend.registrations).toHaveLength(1));
    expect(backend.registrations[0]).toMatchObject({
      endpoint: browser.subscription!.endpoint,
      publicKey: NEW_KEY,
    });
    expect(browser.asked).toBe(0);
  });

  it('ends the subscription that another person of this browser made', async () => {
    browser.subscription = browser.subscriptionFor(KEY);
    rememberPushDevice({ userId: 'somebody-else', deviceId: 'device-1' });

    render(shell());

    await waitFor(() => expect(browser.subscription).toBeNull());
    expect(rememberedPushDevice()).toBeNull();
  });

  it('leaves the browser alone while nobody is signed in', async () => {
    auth.user = null;
    browser.subscription = browser.subscriptionFor(KEY);
    rememberPushDevice({ userId: USER, deviceId: 'device-1' });

    render(shell('/login?notification=n1'));
    await act(async () => {});

    expect(browser.subscription).not.toBeNull();
    expect(api.get).not.toHaveBeenCalled();
    expect(read).toEqual([]);
    expect(address()).toBe('/login?notification=n1');
  });
});

describe('a push notification the person selects', () => {
  it('opens where it leads in the open application and is marked read', async () => {
    render(shell());

    selected({
      type: 'notification-open',
      notificationId: 'n1',
      link: '/space/p1/intent/i1?discussion=d1',
    });

    expect(address()).toBe('/space/p1/intent/i1?discussion=d1');
    await waitFor(() => expect(read).toEqual(['n1']));
  });

  it.each([
    ['of another site', 'https://elsewhere.example.com/phish'],
    ['of another site without a scheme', '//elsewhere.example.com/phish'],
    ['that is no text', 42],
  ])('is marked read and goes nowhere with a link %s', async (_, link) => {
    render(shell());

    selected({ type: 'notification-open', notificationId: 'n1', link });

    expect(address()).toBe('/spaces');
    await waitFor(() => expect(read).toEqual(['n1']));
  });

  it('ignores any other message of the service worker', async () => {
    render(shell());

    selected({ type: 'something-else', notificationId: 'n1', link: '/admin' });
    selected(null);
    await act(async () => {});

    expect(address()).toBe('/spaces');
    expect(read).toEqual([]);
  });

  it('is marked read in a window that was opened for it, and leaves the address clean', async () => {
    render(shell('/space/p1/intent/i1?discussion=d1&notification=n1'));

    await waitFor(() => expect(address()).toBe('/space/p1/intent/i1?discussion=d1'));
    await waitFor(() => expect(read).toEqual(['n1']));
  });

  it('stops listening once the application is gone', async () => {
    const view = render(shell());
    view.unmount();

    browser.message({ type: 'notification-open', notificationId: 'n1', link: '/admin' });
    await act(async () => {});

    expect(read).toEqual([]);
  });
});

describe('a push notification the person selects after the session ran out', () => {
  const reply = {
    type: 'notification-open',
    notificationId: 'n1',
    link: '/space/p1/intent/i1?discussion=d1',
  };

  beforeEach(() => {
    auth.user = null;
  });

  it('leads where it points after sign-in, and is marked read then', async () => {
    auth.login.mockImplementation(async () => {
      auth.user = { userId: USER };
    });
    const user = userEvent.setup();
    render(application());

    selected(reply);

    // Still the sign-in page, and nothing is asked of the platform yet.
    expect(address()).toBe('/login');
    expect(screen.getByLabelText('Username')).toBeInTheDocument();
    expect(read).toEqual([]);

    await user.type(screen.getByLabelText('Username'), 'ada');
    await user.type(screen.getByLabelText('Password'), 'a-password');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));

    await waitFor(() => expect(address()).toBe('/space/p1/intent/i1?discussion=d1'));
    expect(screen.getByText('The page behind sign-in')).toBeInTheDocument();
    await waitFor(() => expect(read).toEqual(['n1']));
  });

  it('gives enterprise sign-in the address with the notification to come back to', async () => {
    auth.configuration.mode = 'sso-only';
    auth.configuration.providers.push({
      name: 'CorporateOIDC',
      displayName: 'Corporate identity',
      type: 'oidc',
    });
    const user = userEvent.setup();
    render(application());

    selected(reply);
    await user.click(screen.getByRole('button', { name: 'Continue with Corporate identity' }));

    expect(auth.loginWithSso).toHaveBeenCalledWith(
      'CorporateOIDC',
      '/space/p1/intent/i1?discussion=d1&notification=n1',
    );
    expect(read).toEqual([]);
  });

  it.each([
    ['of another site', 'https://elsewhere.example.com/phish'],
    ['of another site without a scheme', '//elsewhere.example.com/phish'],
    ['that is no text', 42],
  ])('keeps the page to come back to with a link %s', async (_, link) => {
    auth.login.mockImplementation(async () => {
      auth.user = { userId: USER };
    });
    const user = userEvent.setup();
    render(application());

    selected({ ...reply, link });
    await user.click(screen.getByRole('button', { name: 'Sign in' }));

    await waitFor(() => expect(address()).toBe('/spaces'));
    expect(read).toEqual([]);
  });
});
