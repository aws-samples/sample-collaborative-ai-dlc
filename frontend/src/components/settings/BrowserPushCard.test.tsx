// The Browser push card of the account settings, on stand-ins for the browser
// and for the devices the platform holds (test/pushBrowser.ts).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@/test/query';
import userEvent from '@testing-library/user-event';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), delete: vi.fn() }));
vi.mock('@/services/api', () => ({ api, ApiError: class ApiError extends Error {} }));

import { queryClient } from '@/lib/queryClient';
import { rememberedPushDevice } from '@/lib/webPush';
import {
  installPushBrowser,
  pushDeviceBackend,
  pushKey,
  type PushBrowser,
  type PushDeviceBackend,
} from '@/test/pushBrowser';
import { BrowserPushCard } from './BrowserPushCard';

const ADA = 'ada';
const KEY = pushKey(1);
const PHONE = { deviceId: 'phone', label: 'Safari on iPhone', createdAt: 1_800_000_000_000 };

let browser: PushBrowser | undefined;
let backend: PushDeviceBackend;

beforeEach(() => {
  queryClient.clear();
  window.localStorage.clear();
  browser = installPushBrowser();
  backend = pushDeviceBackend(api, { publicKey: KEY });
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  browser?.remove();
  vi.restoreAllMocks();
});

const turnOn = () => screen.findByRole('button', { name: 'Turn on for this device' });
const turnOff = () => screen.findByRole('button', { name: 'Turn off for this device' });
const deviceList = () => screen.queryByRole('list', { name: 'Your devices' });
const deviceNames = () =>
  within(deviceList()!)
    .getAllByRole('listitem')
    .map((item) => item.querySelector('span')?.textContent);

describe('BrowserPushCard', () => {
  it('announces loading, then offers to turn push on for this device', async () => {
    render(<BrowserPushCard userId={ADA} />);

    expect(screen.getByRole('status', { name: 'Loading your devices' })).toBeVisible();
    expect(await turnOn()).toBeEnabled();
    expect(screen.getByText('Off for this device')).toBeInTheDocument();
    expect(deviceList()).toBeNull();
  });

  it('turns push on, lists this device, and turns it off again', async () => {
    const user = userEvent.setup();
    render(<BrowserPushCard userId={ADA} />);

    await user.click(await turnOn());

    expect(await turnOff()).toBeEnabled();
    expect(screen.getByText('On for this device')).toBeInTheDocument();
    expect(browser!.subscription).not.toBeNull();
    const [device] = within(deviceList()!).getAllByRole('listitem');
    expect(device).toHaveTextContent('This device');
    // This device is turned off, not removed from a list.
    expect(within(device).queryByRole('button')).toBeNull();

    await user.click(await turnOff());

    expect(await turnOn()).toBeEnabled();
    expect(screen.getByText('Off for this device')).toBeInTheDocument();
    expect(deviceList()).toBeNull();
    expect(backend.devices).toEqual([]);
    expect(browser!.subscription).toBeNull();
  });

  it('says how to allow notifications when the person blocks them', async () => {
    const user = userEvent.setup();
    browser!.answer = 'denied';
    render(<BrowserPushCard userId={ADA} />);

    await user.click(await turnOn());

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Notifications are blocked for this site.',
    );
    expect(api.post).not.toHaveBeenCalled();
    expect(await turnOn()).toBeEnabled();
  });

  it('says so from the start in a browser where notifications are blocked already', async () => {
    browser!.permission = 'denied';
    render(<BrowserPushCard userId={ADA} />);

    await turnOn();
    expect(screen.getByRole('alert')).toHaveTextContent('Notifications are blocked for this site.');
  });

  it('lists the other devices of the person and removes one', async () => {
    const user = userEvent.setup();
    backend.devices = [PHONE, { deviceId: 'work', label: 'Edge on Windows', createdAt: 1 }];
    render(<BrowserPushCard userId={ADA} />);

    await turnOn();
    expect(deviceNames()).toEqual(['Safari on iPhone', 'Edge on Windows']);

    await user.click(screen.getByRole('button', { name: 'Remove Safari on iPhone' }));

    await waitFor(() => expect(deviceNames()).toEqual(['Edge on Windows']));
    expect(api.delete).toHaveBeenCalledExactlyOnceWith('/users/me/notification-devices/phone');
    // Removing another device changes nothing here.
    expect(screen.getByText('Off for this device')).toBeInTheDocument();
  });

  it('is off here for a person who turned push on elsewhere only, also in a browser somebody else subscribed', async () => {
    backend.devices = [PHONE];
    window.localStorage.setItem(
      'aidlc-push-device',
      JSON.stringify({ userId: 'grace', deviceId: 'phone' }),
    );
    render(<BrowserPushCard userId={ADA} />);

    expect(await turnOn()).toBeEnabled();
    expect(within(deviceList()!).queryByText('This device')).toBeNull();
  });

  it('keeps a failed change visible and leaves push as it was', async () => {
    const user = userEvent.setup();
    backend.failing.add('register');
    render(<BrowserPushCard userId={ADA} />);

    await user.click(await turnOn());

    expect(await screen.findByRole('alert')).toHaveTextContent(
      "Couldn't change browser push. Try again.",
    );
    expect(await turnOn()).toBeEnabled();
    expect(rememberedPushDevice()).toBeNull();
  });

  it('says that push is not set up while the platform has no key pair, and offers nothing', async () => {
    backend.publicKey = undefined;
    render(<BrowserPushCard userId={ADA} />);

    expect(await screen.findByTestId('browser-push-not-set-up')).toHaveTextContent(
      'Browser push is not set up on this platform yet.',
    );
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByText(/for this device$/)).toBeNull();
  });

  it('says that a browser without push has none, and still lists the devices', async () => {
    browser!.remove();
    browser = undefined;
    backend.devices = [PHONE];
    render(<BrowserPushCard userId={ADA} />);

    expect(await screen.findByText('This browser has no push notifications.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /for this device/ })).toBeNull();
    expect(deviceNames()).toEqual(['Safari on iPhone']);
  });

  it('explains the Home Screen in the browser of an iPhone', async () => {
    browser!.remove();
    browser = undefined;
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1',
    );
    render(<BrowserPushCard userId={ADA} />);

    expect(await screen.findByText(/choose Add to Home Screen/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /for this device/ })).toBeNull();
  });

  it('says that the devices could not be loaded, and loads them on "Try again"', async () => {
    const user = userEvent.setup();
    backend.failing.add('list');
    render(<BrowserPushCard userId={ADA} />);

    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't load your devices.");

    backend.failing.clear();
    await user.click(screen.getByRole('button', { name: 'Try again' }));

    expect(await turnOn()).toBeEnabled();
  });
});
