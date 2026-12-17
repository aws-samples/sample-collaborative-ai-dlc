import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  resolveSession: vi.fn(),
  notifySessionExpired: vi.fn(),
  getRealtimeToken: vi.fn(),
  invalidateRealtimeToken: vi.fn(),
  msUntilRefresh: vi.fn(),
  post: vi.fn(),
}));
vi.mock('./api', () => ({ api: { post: (...args: unknown[]) => mocks.post(...args) } }));

vi.mock('./auth', () => ({
  authService: { resolveSession: (...args: unknown[]) => mocks.resolveSession(...args) },
}));

vi.mock('./sessionExpiry', () => ({
  currentSessionEpoch: () => 7,
  notifySessionExpired: mocks.notifySessionExpired,
}));

vi.mock('../lib/realtimeToken', () => ({
  getRealtimeToken: (...args: unknown[]) => mocks.getRealtimeToken(...args),
  invalidateRealtimeToken: (...args: unknown[]) => mocks.invalidateRealtimeToken(...args),
  msUntilRefresh: (...args: unknown[]) => mocks.msUntilRefresh(...args),
  scopeTargetForChannel: () => null,
}));

import { RealtimeService } from './realtime';

class MockWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances: MockWebSocket[] = [];

  readyState = MockWebSocket.CONNECTING;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  sent: string[] = [];
  url: string;

  constructor(url: string) {
    this.url = url;
    MockWebSocket.instances.push(this);
  }

  open() {
    this.readyState = MockWebSocket.OPEN;
    this.onopen?.();
  }

  serverClose() {
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.();
  }

  close() {
    this.readyState = MockWebSocket.CLOSED;
  }

  send(message: string) {
    this.sent.push(message);
  }
}

const flushPromises = async () => {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
};

describe('RealtimeService', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    MockWebSocket.instances = [];
    vi.stubGlobal('WebSocket', MockWebSocket);
    mocks.resolveSession
      .mockReset()
      .mockResolvedValue({ session: { idToken: 'id-token' }, expired: false });
    mocks.notifySessionExpired.mockReset();
    mocks.getRealtimeToken
      .mockReset()
      .mockResolvedValue({ token: 'scope-token', exp: 123, scopes: [] });
    mocks.invalidateRealtimeToken.mockReset();
    mocks.msUntilRefresh.mockReset().mockReturnValue(10_000);
    mocks.post.mockReset();
  });

  it('negotiates receive-only Azure events and renews the exact intent without sending Entra tokens to Web PubSub', async () => {
    mocks.post.mockResolvedValue({
      url: 'wss://sample.webpubsub.azure.com/client/hubs/aidlc?access_token=fixture-only',
      expiresInSeconds: 600,
    });
    const service = new RealtimeService(false, 'azure-web-pubsub');
    const target = { projectId: 'project-1', intentId: 'intent-1' };
    const event = vi.fn();
    service.on('discussion.message', event);
    const ready = service.connect('intent:intent-1', target);
    await flushPromises();
    const socket = MockWebSocket.instances[0];
    socket.open();
    await ready;
    expect(mocks.post).toHaveBeenCalledWith(
      '/projects/project-1/intents/intent-1/realtime-connect',
      {},
    );
    expect(socket.url).not.toContain('id-token');
    expect(mocks.getRealtimeToken).not.toHaveBeenCalled();
    socket.onmessage?.({
      data: JSON.stringify({ action: 'discussion.message', discussionId: 'thread', refresh: true }),
    });
    expect(event).toHaveBeenCalledWith(expect.objectContaining({ discussionId: 'thread' }));
    expect(() => service.send('joinGroup', {})).toThrow(/receive-only/);
    await vi.advanceTimersByTimeAsync(10_000);
    await flushPromises();
    expect(mocks.post).toHaveBeenCalledTimes(2);
    expect(MockWebSocket.instances).toHaveLength(2);
    service.disconnect();
  });

  it('refuses unknown Azure channels and non-service connection URLs without an AWS fallback', async () => {
    const service = new RealtimeService(false, 'azure-web-pubsub');
    await expect(service.connect('project-1', { projectId: 'project-1' })).rejects.toThrow(
      /intent scope/,
    );
    expect(mocks.post).not.toHaveBeenCalled();
    service.disconnect();
    mocks.post.mockResolvedValue({ url: 'wss://untrusted.invalid/client', expiresInSeconds: 600 });
    await expect(
      service.connect('intent:intent-1', { projectId: 'project-1', intentId: 'intent-1' }),
    ).rejects.toThrow(/Invalid managed/);
    expect(MockWebSocket.instances).toHaveLength(0);
    expect(mocks.getRealtimeToken).not.toHaveBeenCalled();
    service.disconnect();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('preserves the explicit intent scope target during token-refresh reconnect', async () => {
    const service = new RealtimeService(false);
    const target = { intentId: 'intent-1', projectId: 'project-1' };
    const connected = service.connect('intent:intent-1', target);
    await flushPromises();
    MockWebSocket.instances[0].open();
    await connected;

    await vi.advanceTimersByTimeAsync(10_000);
    await flushPromises();

    expect(MockWebSocket.instances).toHaveLength(2);
    expect(mocks.getRealtimeToken).toHaveBeenNthCalledWith(1, target);
    expect(mocks.getRealtimeToken).toHaveBeenNthCalledWith(2, target);
    expect(MockWebSocket.instances[1].url).toContain('documentId=intent%3Aintent-1');
  });

  it('notifies when Cognito reports definitive session expiry', async () => {
    mocks.resolveSession.mockResolvedValue({ session: null, expired: true });
    const service = new RealtimeService(false);

    await expect(
      service.connect('intent:intent-1', {
        intentId: 'intent-1',
        projectId: 'project-1',
      }),
    ).rejects.toThrow('Not authenticated');

    expect(mocks.notifySessionExpired).toHaveBeenCalledWith(7);
  });

  it('reconnects an unexpectedly closed intent channel with the same target', async () => {
    const service = new RealtimeService(false);
    const target = { intentId: 'intent-1', projectId: 'project-1' };
    const connected = service.connect('intent:intent-1', target);
    await flushPromises();
    MockWebSocket.instances[0].open();
    await connected;

    MockWebSocket.instances[0].serverClose();
    await vi.advanceTimersByTimeAsync(1_000);
    await flushPromises();

    expect(MockWebSocket.instances).toHaveLength(2);
    expect(mocks.getRealtimeToken).toHaveBeenLastCalledWith(target);
  });

  it('cancels an old channel retry when navigation requests a new channel', async () => {
    const service = new RealtimeService(false);
    const firstTarget = { intentId: 'intent-1', projectId: 'project-1' };
    const secondTarget = { intentId: 'intent-2', projectId: 'project-1' };
    const first = service.connect('intent:intent-1', firstTarget);
    await flushPromises();
    MockWebSocket.instances[0].open();
    await first;
    MockWebSocket.instances[0].serverClose();

    const second = service.connect('intent:intent-2', secondTarget);
    await flushPromises();
    MockWebSocket.instances[1].open();
    await second;
    await vi.advanceTimersByTimeAsync(1_000);

    expect(MockWebSocket.instances).toHaveLength(2);
    expect(MockWebSocket.instances[1].url).toContain('documentId=intent%3Aintent-2');
  });

  it('keeps a same-channel socket until its final screen releases it', async () => {
    const service = new RealtimeService(false);
    const target = { intentId: 'intent-1', projectId: 'project-1' };
    const first = service.acquireConnection('intent:intent-1', target);
    const second = service.acquireConnection('intent:intent-1', target);
    await flushPromises();
    MockWebSocket.instances[0].open();
    await Promise.all([first.ready, second.ready]);

    expect(MockWebSocket.instances).toHaveLength(1);
    first.release();
    expect(service.getStatus()).toBe('connected');

    second.release();
    expect(service.getStatus()).toBe('idle');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not let late cleanup from an older channel close the current channel', async () => {
    const service = new RealtimeService(false);
    const first = service.acquireConnection('intent:intent-1', {
      intentId: 'intent-1',
      projectId: 'project-1',
    });
    await flushPromises();
    MockWebSocket.instances[0].open();
    await first.ready;

    const second = service.acquireConnection('intent:intent-2', {
      intentId: 'intent-2',
      projectId: 'project-1',
    });
    await flushPromises();
    MockWebSocket.instances[1].open();
    await second.ready;
    first.release();

    expect(service.getStatus()).toBe('connected');
    expect(MockWebSocket.instances[1].readyState).toBe(MockWebSocket.OPEN);

    second.release();
    expect(service.getStatus()).toBe('idle');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('shows unexpected disconnection as paused, then clears retry work on release', async () => {
    const service = new RealtimeService(false);
    const connection = service.acquireConnection('intent:intent-1', {
      intentId: 'intent-1',
      projectId: 'project-1',
    });
    await flushPromises();
    MockWebSocket.instances[0].open();
    await connection.ready;

    MockWebSocket.instances[0].serverClose();
    expect(service.getStatus()).toBe('disconnected');
    expect(vi.getTimerCount()).toBe(1);

    connection.release();
    expect(service.getStatus()).toBe('idle');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('ignores malformed frames and isolates a failing message handler', async () => {
    const service = new RealtimeService(false);
    const received: string[] = [];
    service.on('agent.output', () => {
      throw new Error('bad handler');
    });
    service.on('agent.output', (data) => received.push(data.content));

    const connected = service.connect('intent:intent-1', {
      intentId: 'intent-1',
      projectId: 'project-1',
    });
    await flushPromises();
    const ws = MockWebSocket.instances[0];
    ws.open();
    await connected;

    ws.onmessage?.({ data: 'not-json' });
    ws.onmessage?.({ data: JSON.stringify({ action: 'agent.output', content: 'kept' }) });

    expect(received).toEqual(['kept']);
  });
});
