import { act, renderHook, waitFor } from '@/test/query';
import { StrictMode, type ReactNode } from 'react';
import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import * as syncProtocol from 'y-protocols/sync';
import * as Y from 'yjs';
import * as awarenessProtocol from 'y-protocols/awareness';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  resolveSession: vi.fn(),
  notifySessionExpired: vi.fn(),
  getRealtimeToken: vi.fn(),
  getYjsUrl: vi.fn(),
  getProject: vi.fn(),
}));

vi.mock('../services/auth', () => ({
  authService: { resolveSession: mocks.resolveSession },
}));

vi.mock('../services/sessionExpiry', () => ({
  currentSessionEpoch: () => 7,
  notifySessionExpired: mocks.notifySessionExpired,
}));

vi.mock('../services/realtime', () => ({
  realtimeService: { getYjsUrl: mocks.getYjsUrl },
}));

vi.mock('../lib/realtimeToken', () => ({
  getRealtimeToken: mocks.getRealtimeToken,
  invalidateRealtimeToken: vi.fn(),
  msUntilRefresh: () => 60_000,
  scopeTargetForYjsDoc: () => ({ projectId: 'project-1' }),
}));

vi.mock('../services/projects', () => ({ projectsService: { get: mocks.getProject } }));
import { SpacePermissionsProvider } from '../contexts/SpacePermissionsContext';
import { ApiError } from '../services/api';

import { UNAVAILABLE_AFTER_MS, useYjsDocument } from './useYjsDocument';

class MockWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 3;

  readonly sent: Uint8Array[] = [];
  readyState = MockWebSocket.CONNECTING;
  binaryType: BinaryType = 'blob';
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  readonly url: string;

  constructor(url: string) {
    this.url = url;
    instances.push(this);
  }

  send(data: ArrayBuffer | ArrayBufferView) {
    this.sent.push(new Uint8Array(data as ArrayBuffer));
  }

  open() {
    this.readyState = MockWebSocket.OPEN;
    this.onopen?.(new Event('open'));
  }

  close(code = 1000, reason = '') {
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.(new CloseEvent('close', { code, reason }));
  }
}

const instances: MockWebSocket[] = [];
const deliver = (ws: MockWebSocket, type: number, write: (encoder: encoding.Encoder) => void) => {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, type);
  write(encoder);
  ws.onmessage?.(new MessageEvent('message', { data: encoding.toUint8Array(encoder).buffer }));
};
const completeSync = (ws: MockWebSocket, doc: Y.Doc) =>
  deliver(ws, 0, (encoder) => syncProtocol.writeSyncStep2(encoder, doc));

describe('useYjsDocument', () => {
  beforeEach(() => {
    instances.length = 0;
    mocks.resolveSession
      .mockReset()
      .mockResolvedValue({ session: { idToken: 'id-token' }, expired: false });
    mocks.notifySessionExpired.mockReset();
    mocks.getRealtimeToken
      .mockReset()
      .mockResolvedValue({ token: 'scope-token', exp: Math.floor(Date.now() / 1000) + 600 });
    mocks.getYjsUrl.mockReset().mockReturnValue('wss://example.test/yjs/doc');
    vi.stubGlobal('WebSocket', MockWebSocket);
  });

  afterEach(async () => {
    if (vi.isFakeTimers()) await vi.runOnlyPendingTimersAsync();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it.each([new TypeError('Offline'), new ApiError(503, 'Unavailable')])(
    'connects after a short initial permission retry without replacing the document (%s)',
    async (error) => {
      vi.useFakeTimers();
      mocks.getProject
        .mockReset()
        .mockRejectedValueOnce(error)
        .mockResolvedValue({
          userRole: 'member',
          permissions: { read: true, write: true, manage: false },
        });
      const { result, unmount } = renderHook(
        () => useYjsDocument('inception-project-1', 'Alice', '#3b82f6'),
        {
          wrapper: ({ children }: { children: ReactNode }) => (
            <SpacePermissionsProvider projectId="project-1">{children}</SpacePermissionsProvider>
          ),
        },
      );
      const doc = result.current.doc;
      await act(async () => await vi.advanceTimersByTimeAsync(999));
      expect(instances).toHaveLength(0);
      expect(mocks.getProject).toHaveBeenCalledTimes(1);
      await act(async () => await vi.advanceTimersByTimeAsync(1));
      expect(instances).toHaveLength(1);
      expect(result.current.doc).toBe(doc);
      expect(mocks.getProject).toHaveBeenCalledTimes(2);
      unmount();
    },
  );

  it('refreshes a read-only stage grant without edits and stops polling after access is granted', async () => {
    const { result, unmount } = renderHook(() => useYjsDocument('intent-sq-i1-gate1', 'Alice'));
    await waitFor(() => expect(instances).toHaveLength(1));
    vi.useFakeTimers();
    const permission = (ws: MockWebSocket, write: number) =>
      deliver(ws, 4, (encoder) => {
        encoding.writeVarUint(encoder, 3);
        encoding.writeVarUint(encoder, write);
      });
    await act(async () => {
      instances[0].open();
      permission(instances[0], 0);
    });
    const deniedSocket = instances.at(-1)!;
    act(() => {
      deniedSocket.open();
      permission(deniedSocket, 0);
      completeSync(deniedSocket, result.current.doc);
    });
    expect(result.current.documentReadOnly).toBe(true);
    const syncRequests = (ws: MockWebSocket) => ws.sent.filter((bytes) => bytes[0] === 0);
    const before = syncRequests(deniedSocket).length;
    await act(async () => vi.advanceTimersByTimeAsync(29_999));
    expect(syncRequests(deniedSocket)).toHaveLength(before);
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(syncRequests(deniedSocket)).toHaveLength(before + 1);
    // The periodic message is a state request, never a document update.
    const decoder = decoding.createDecoder(syncRequests(deniedSocket).at(-1)!);
    expect(decoding.readVarUint(decoder)).toBe(0);
    expect(decoding.readVarUint(decoder)).toBe(syncProtocol.messageYjsSyncStep1);
    expect(result.current.localRevision).toBe(0);
    await act(async () => permission(deniedSocket, 1));
    expect(result.current.documentReadOnly).toBe(false);
    const grantedSocket = instances.at(-1)!;
    act(() => {
      grantedSocket.open();
      completeSync(grantedSocket, result.current.doc);
    });
    const grantedBefore = syncRequests(grantedSocket).length;
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(syncRequests(grantedSocket)).toHaveLength(grantedBefore);
    const requestsAtUnmount = syncRequests(deniedSocket).length;
    unmount();
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(syncRequests(deniedSocket)).toHaveLength(requestsAtUnmount);
  });

  it('publishes the current user awareness state as soon as the socket opens', async () => {
    const { result, unmount } = renderHook(
      () => useYjsDocument('inception-project-1', 'Alice', '#3b82f6'),
      {
        wrapper: ({ children }: { children: ReactNode }) => <StrictMode>{children}</StrictMode>,
      },
    );

    await waitFor(() => expect(instances).toHaveLength(1));
    act(() => instances[0].open());

    expect(instances[0].sent).toHaveLength(2);
    const decoder = decoding.createDecoder(instances[0].sent[1]);
    expect(decoding.readVarUint(decoder)).toBe(1);

    const mirrorDoc = new Y.Doc();
    const mirrorAwareness = new awarenessProtocol.Awareness(mirrorDoc);
    awarenessProtocol.applyAwarenessUpdate(
      mirrorAwareness,
      decoding.readVarUint8Array(decoder),
      'test',
    );

    expect(mirrorAwareness.getStates().get(result.current.doc.clientID)?.user).toEqual({
      name: 'Alice',
      color: '#3b82f6',
      colorLight: '#3b82f633',
    });

    unmount();
    mirrorAwareness.destroy();
    mirrorDoc.destroy();
  });

  it('notifies when Cognito reports definitive session expiry', async () => {
    mocks.resolveSession.mockResolvedValue({ session: null, expired: true });

    const { unmount } = renderHook(() => useYjsDocument('inception-project-1', 'Alice'));

    await waitFor(() => expect(mocks.notifySessionExpired).toHaveBeenCalledWith(7));
    expect(instances).toHaveLength(0);
    unmount();
  });

  it('counts only local edits and does not echo remote presence', async () => {
    const { result, unmount } = renderHook(() => useYjsDocument('inception-project-1', 'Alice'));
    await waitFor(() => expect(instances).toHaveLength(1));
    const ws = instances[0];
    act(() => ws.open());
    const peer = new Y.Doc();
    peer.getText('content').insert(0, 'seed');
    act(() => completeSync(ws, peer));
    expect(result.current.synced).toBe(true);
    expect(result.current.localRevision).toBe(0);
    act(() => result.current.doc.getText('content').insert(0, 'local'));
    expect(result.current.localRevision).toBe(1);
    const peerAwareness = new awarenessProtocol.Awareness(peer);
    peerAwareness.setLocalStateField('user', { name: 'Bob' });
    // Wait for our coalesced initial awareness before measuring remote echoes.
    await act(() => new Promise((resolve) => setTimeout(resolve, 60)));
    const before = ws.sent.length;
    act(() =>
      deliver(ws, 1, (encoder) =>
        encoding.writeVarUint8Array(
          encoder,
          awarenessProtocol.encodeAwarenessUpdate(peerAwareness, [peer.clientID]),
        ),
      ),
    );
    await act(() => new Promise((resolve) => setTimeout(resolve, 60)));
    expect(result.current.remoteUsers.get(peer.clientID)?.name).toBe('Bob');
    expect(ws.sent).toHaveLength(before);
    unmount();
    peerAwareness.destroy();
    peer.destroy();
  });

  describe('people with several connections', () => {
    const connectAs = async (userId?: string) => {
      mocks.resolveSession.mockResolvedValue({
        session: { idToken: 'id-token', userId },
        expired: false,
      });
      const hook = renderHook(() => useYjsDocument('inception-project-1', 'Alice'), {
        wrapper: ({ children }: { children: ReactNode }) => <StrictMode>{children}</StrictMode>,
      });
      await waitFor(() => expect(instances).toHaveLength(1));
      act(() => instances[0].open());
      return hook;
    };
    const join = (state: { userId?: string; user: { name: string }; typing?: boolean }) => {
      const doc = new Y.Doc();
      const awareness = new awarenessProtocol.Awareness(doc);
      const publish = () =>
        act(() =>
          deliver(instances[0], 1, (encoder) =>
            encoding.writeVarUint8Array(
              encoder,
              awarenessProtocol.encodeAwarenessUpdate(awareness, [doc.clientID]),
            ),
          ),
        );
      awareness.setLocalState(state);
      publish();
      return {
        leave: () => {
          awareness.setLocalState(null);
          publish();
          doc.destroy();
        },
      };
    };

    it('publishes the account id with the first presence message', async () => {
      const { result, unmount } = await connectAs('sub-alice');
      const decoder = decoding.createDecoder(instances[0].sent[1]);
      expect(decoding.readVarUint(decoder)).toBe(1);
      const mirror = new awarenessProtocol.Awareness(new Y.Doc());
      awarenessProtocol.applyAwarenessUpdate(mirror, decoding.readVarUint8Array(decoder), 'test');
      expect(mirror.getStates().get(result.current.doc.clientID)).toMatchObject({
        userId: 'sub-alice',
        user: { name: 'Alice' },
      });
      unmount();
      mirror.doc.destroy();
    });

    it('lists a person once until their last connection closes', async () => {
      const { result, unmount } = await connectAs('sub-alice');
      const names = () => [...result.current.remoteUsers.values()].map((user) => user.name);
      const first = join({ userId: 'sub-grace', user: { name: 'Grace' } });
      const second = join({ userId: 'sub-grace', user: { name: 'Grace' }, typing: true });
      expect(names()).toEqual(['Grace']);
      expect([...result.current.remoteUsers.values()][0].typing).toBe(true);
      first.leave();
      expect(names()).toEqual(['Grace']);
      second.leave();
      expect(names()).toEqual([]);
      unmount();
    });

    it('does not list your own other tabs', async () => {
      const { result, unmount } = await connectAs('sub-alice');
      const tab = join({ userId: 'sub-alice', user: { name: 'Alice' } });
      expect(result.current.remoteUsers.size).toBe(0);
      tab.leave();
      unmount();
    });

    it('keeps different people with the same name, and clients that send no id, apart', async () => {
      const { result, unmount } = await connectAs('sub-alice');
      const peers = [
        join({ userId: 'sub-sam-1', user: { name: 'Sam' } }),
        join({ userId: 'sub-sam-2', user: { name: 'Sam' } }),
        join({ user: { name: 'Sam' } }),
        join({ user: { name: 'Sam' } }),
      ];
      expect(result.current.remoteUsers.size).toBe(4);
      peers.forEach((peer) => peer.leave());
      unmount();
    });
  });

  it('sends unchanged-state awareness renewals without periodic document sync', async () => {
    const { result, unmount } = renderHook(() => useYjsDocument('inception-project-1', 'Alice'));
    await waitFor(() => expect(instances).toHaveLength(1));
    await act(() => new Promise((resolve) => setTimeout(resolve, 60)));
    vi.useFakeTimers();
    const ws = instances[0];
    act(() => ws.open());
    const before = ws.sent.filter((bytes) => bytes[0] === 0).length;
    const presenceBefore = ws.sent.filter((bytes) => bytes[0] === 1).length;
    act(() => result.current.awareness.setLocalState(result.current.awareness.getLocalState()));
    await act(() => vi.advanceTimersByTimeAsync(30_001));
    expect(ws.sent.filter((bytes) => bytes[0] === 1).length).toBeGreaterThan(presenceBefore);
    expect(ws.sent.filter((bytes) => bytes[0] === 0)).toHaveLength(before);
    unmount();
  });

  it('waits for the checkpoint receipt and rejects an interrupted flush', async () => {
    const { result, unmount } = renderHook(() => useYjsDocument('inception-project-1', 'Alice'));
    await waitFor(() => expect(instances).toHaveLength(1));
    const ws = instances[0];
    act(() => ws.open());
    await expect(result.current.flushDocument()).rejects.toThrow('not synchronized');
    act(() => {
      deliver(ws, 4, (encoder) => {
        encoding.writeVarUint(encoder, 0);
        encoding.writeVarUint(encoder, 1);
      });
      completeSync(ws, new Y.Doc());
    });
    let completed = false;
    const flush = result.current.flushDocument().then(() => {
      completed = true;
    });
    await act(async () => {
      await Promise.resolve();
    });
    const request = decoding.createDecoder(ws.sent.at(-1)!);
    expect(decoding.readVarUint(request)).toBe(4);
    expect(decoding.readVarUint(request)).toBe(1);
    const id = decoding.readVarUint(request);
    expect(completed).toBe(false);
    await act(async () => {
      deliver(ws, 4, (encoder) => {
        encoding.writeVarUint(encoder, 2);
        encoding.writeVarUint(encoder, id);
      });
      await flush;
    });
    expect(completed).toBe(true);
    const sentBefore = ws.sent.length;
    const interrupted = result.current.flushDocument();
    const assertion = expect(interrupted).rejects.toThrow('disconnected');
    await waitFor(() => expect(ws.sent.length).toBe(sentBefore + 1));
    await act(async () => {
      ws.close(1012);
      await assertion;
    });
    await expect(result.current.flushDocument()).rejects.toThrow('not synchronized');
    unmount();
  });

  it.each(['final save completes', 'server disconnects'] as const)(
    'keeps the new document synchronized when the retiring document %s',
    async (retirement) => {
      const { result, rerender, unmount } = renderHook(
        ({ documentId }) => useYjsDocument(documentId, 'Alice'),
        { initialProps: { documentId: 'inception-project-1' } },
      );
      await waitFor(() => expect(instances).toHaveLength(1));
      const oldSocket = instances[0];
      const oldDoc = result.current.doc;
      act(() => {
        oldSocket.open();
        deliver(oldSocket, 4, (encoder) => {
          encoding.writeVarUint(encoder, 0);
          encoding.writeVarUint(encoder, 1);
        });
        completeSync(oldSocket, oldDoc);
      });
      const flush = result.current.flushDocument;
      let finishSave!: () => void;
      const saveFinished = new Promise<void>((resolve) => {
        finishSave = resolve;
      });
      const save = vi.fn(async () => {
        await flush();
        await saveFinished;
      });
      result.current.beforeDisconnect(save);

      rerender({ documentId: 'inception-project-2' });
      expect(result.current.synced).toBe(false);
      await waitFor(() => expect(instances).toHaveLength(2));
      const newSocket = instances[1];
      const newDoc = result.current.doc;
      act(() => {
        newSocket.open();
        completeSync(newSocket, newDoc);
      });
      expect(result.current.synced).toBe(true);
      expect(save).toHaveBeenCalledOnce();
      expect(oldSocket.readyState).toBe(MockWebSocket.OPEN);
      expect(oldDoc.isDestroyed).toBe(false);
      const request = decoding.createDecoder(oldSocket.sent.at(-1)!);
      expect(decoding.readVarUint(request)).toBe(4);
      expect(decoding.readVarUint(request)).toBe(1);
      const id = decoding.readVarUint(request);

      if (retirement === 'server disconnects') {
        const rejected = expect(save.mock.results[0].value).rejects.toThrow('disconnected');
        await act(async () => {
          oldSocket.close(1012, 'owner transfer');
          await rejected;
        });
      } else {
        await act(async () => {
          deliver(oldSocket, 4, (encoder) => {
            encoding.writeVarUint(encoder, 2);
            encoding.writeVarUint(encoder, id);
          });
        });
        expect(oldSocket.readyState).toBe(MockWebSocket.OPEN);
        expect(oldDoc.isDestroyed).toBe(false);
        await act(async () => {
          finishSave();
          await save.mock.results[0].value;
        });
      }

      expect(result.current.doc).toBe(newDoc);
      expect(result.current.synced).toBe(true);
      expect(newSocket.readyState).toBe(MockWebSocket.OPEN);
      await expect(result.current.flushDocument()).resolves.toBeUndefined();
      await waitFor(() => expect(oldDoc.isDestroyed).toBe(true));
      expect(oldSocket.readyState).toBe(MockWebSocket.CLOSED);
      expect(instances).toHaveLength(2);
      unmount();
    },
  );

  it('ignores a late initial sync from a retiring document while finishing its save', async () => {
    const { result, rerender, unmount } = renderHook(
      ({ documentId }) => useYjsDocument(documentId, 'Alice'),
      { initialProps: { documentId: 'inception-project-1' } },
    );
    await waitFor(() => expect(instances).toHaveLength(1));
    const oldSocket = instances[0];
    const oldDoc = result.current.doc;
    act(() => oldSocket.open());
    let finishSave!: () => void;
    const saveFinished = new Promise<void>((resolve) => {
      finishSave = resolve;
    });
    result.current.beforeDisconnect(() => saveFinished);

    rerender({ documentId: 'inception-project-2' });
    await waitFor(() => expect(instances).toHaveLength(2));
    const newSocket = instances[1];
    act(() => {
      newSocket.open();
      completeSync(newSocket, result.current.doc);
    });
    expect(result.current.synced).toBe(true);
    act(() => completeSync(oldSocket, oldDoc));
    expect(result.current.synced).toBe(true);
    expect(newSocket.readyState).toBe(MockWebSocket.OPEN);
    await act(async () => finishSave());
    await waitFor(() => expect(oldDoc.isDestroyed).toBe(true));
    unmount();
  });

  describe('connection state', () => {
    let random: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
      vi.useFakeTimers();
      // Reconnect backoff is jittered; pin it to its lower bound (500 ms first).
      random = vi.spyOn(Math, 'random').mockReturnValue(0);
    });

    afterEach(() => {
      random.mockRestore();
    });

    // Lets connect() resolve its mocked session and scope token.
    const flush = () => act(() => vi.advanceTimersByTimeAsync(0));
    const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
    const mount = async (
      documentId: string | null = 'inception-project-1',
      wrapper?: ({ children }: { children: ReactNode }) => ReactNode,
    ) => {
      const hook = renderHook(({ id }: { id: string | null }) => useYjsDocument(id, 'Alice'), {
        initialProps: { id: documentId },
        wrapper,
      });
      await flush();
      return hook;
    };

    it.each(['never opens', 'opens but never answers'] as const)(
      'reports unavailable when the socket %s within the deadline',
      async (silence) => {
        const { result, unmount } = await mount();
        expect(instances).toHaveLength(1);
        if (silence === 'opens but never answers') act(() => instances[0].open());
        expect(result.current.connection).toBe('connecting');

        await advance(UNAVAILABLE_AFTER_MS - 1);
        expect(result.current.connection).toBe('connecting');
        await advance(1);
        expect(result.current.connection).toBe('unavailable');
        expect(result.current.synced).toBe(false);
        unmount();
      },
    );

    it('reports synced once the initial sync completes and stays synced past the deadline', async () => {
      const { result, unmount } = await mount();
      act(() => {
        instances[0].open();
        completeSync(instances[0], new Y.Doc());
      });
      expect(result.current.connection).toBe('synced');
      expect(result.current.synced).toBe(true);

      await advance(UNAVAILABLE_AFTER_MS);
      expect(result.current.connection).toBe('synced');
      unmount();
    });

    it.each(['closes', 'errors'] as const)(
      'reports unavailable as soon as the socket %s before syncing',
      async (failure) => {
        const { result, unmount } = await mount();
        act(() => {
          if (failure === 'closes') instances[0].close(1006);
          else instances[0].onerror?.(new Event('error'));
        });
        expect(result.current.connection).toBe('unavailable');
        unmount();
      },
    );

    it('stays unavailable across background retries until one of them syncs', async () => {
      const { result, unmount } = await mount();
      await advance(UNAVAILABLE_AFTER_MS);
      expect(result.current.connection).toBe('unavailable');

      // The 15 s handshake guard abandons the silent socket; backoff opens another.
      await advance(10_000 + 500);
      expect(instances).toHaveLength(2);
      expect(result.current.connection).toBe('unavailable');

      act(() => {
        instances[1].open();
        completeSync(instances[1], new Y.Doc());
      });
      expect(result.current.connection).toBe('synced');
      unmount();
    });

    it('gives a dropped connection a fresh deadline before reporting unavailable', async () => {
      const { result, unmount } = await mount();
      act(() => {
        instances[0].open();
        completeSync(instances[0], new Y.Doc());
      });

      act(() => instances[0].close(1012, 'owner transfer'));
      expect(result.current.connection).toBe('connecting');

      await advance(UNAVAILABLE_AFTER_MS - 1);
      expect(instances).toHaveLength(2);
      expect(result.current.connection).toBe('connecting');
      await advance(1);
      expect(result.current.connection).toBe('unavailable');
      unmount();
    });

    it('retryNow reconnects immediately and restarts the deadline', async () => {
      const { result, unmount } = await mount();
      await advance(UNAVAILABLE_AFTER_MS);
      expect(result.current.connection).toBe('unavailable');

      act(() => result.current.retryNow());
      expect(result.current.connection).toBe('connecting');
      expect(instances[0].readyState).toBe(MockWebSocket.CLOSED);
      await flush();
      expect(instances).toHaveLength(2);

      await advance(UNAVAILABLE_AFTER_MS - 1);
      expect(result.current.connection).toBe('connecting');
      await advance(1);
      expect(result.current.connection).toBe('unavailable');
      // The abandoned socket must not have queued a reconnect of its own.
      expect(instances).toHaveLength(2);

      act(() => {
        instances[1].open();
        completeSync(instances[1], new Y.Doc());
      });
      expect(result.current.connection).toBe('synced');
      unmount();
    });

    it('retryNow replaces a pending backoff attempt instead of adding a socket', async () => {
      const { result, unmount } = await mount();
      act(() => instances[0].close(1006));
      expect(result.current.connection).toBe('unavailable');

      act(() => result.current.retryNow());
      await flush();
      expect(instances).toHaveLength(2);
      await advance(600);
      expect(instances).toHaveLength(2);
      unmount();
    });

    it('retryNow overtaking a connect that is still authorizing opens a single socket', async () => {
      let releaseToken!: (token: { token: string; exp: number }) => void;
      mocks.getRealtimeToken.mockReturnValueOnce(
        new Promise((resolve) => {
          releaseToken = resolve;
        }),
      );
      const { result, unmount } = await mount();
      expect(instances).toHaveLength(0);

      act(() => result.current.retryNow());
      await flush();
      expect(instances).toHaveLength(1);

      releaseToken({ token: 'late-token', exp: Math.floor(Date.now() / 1000) + 600 });
      await flush();
      expect(instances).toHaveLength(1);
      unmount();
    });

    it('retryNow leaves a synchronized connection alone', async () => {
      const { result, unmount } = await mount();
      act(() => {
        instances[0].open();
        completeSync(instances[0], new Y.Doc());
      });

      act(() => result.current.retryNow());
      await flush();
      expect(result.current.connection).toBe('synced');
      expect(instances).toHaveLength(1);
      expect(instances[0].readyState).toBe(MockWebSocket.OPEN);
      unmount();
    });

    it('leaves no timer behind once the document is released', async () => {
      const idle = vi.getTimerCount();
      const { unmount } = await mount();
      expect(vi.getTimerCount()).toBeGreaterThan(idle);

      unmount();
      await flush();
      await flush();
      expect(vi.getTimerCount()).toBe(idle);
    });

    it('stops retrying after unmount', async () => {
      const { result, unmount } = await mount();
      act(() => instances[0].close(1006));
      const retryNow = result.current.retryNow;
      unmount();

      act(() => retryNow());
      await advance(60_000);
      expect(instances).toHaveLength(1);
    });

    it('resets to connecting with a full deadline when the document changes', async () => {
      const { result, rerender, unmount } = await mount();
      await advance(UNAVAILABLE_AFTER_MS);
      expect(result.current.connection).toBe('unavailable');

      rerender({ id: 'inception-project-2' });
      expect(result.current.connection).toBe('connecting');
      await flush();
      expect(instances).toHaveLength(2);

      await advance(UNAVAILABLE_AFTER_MS - 1);
      expect(result.current.connection).toBe('connecting');
      await advance(1);
      expect(result.current.connection).toBe('unavailable');
      unmount();
    });

    it('does not let the previous document deadline or socket affect the new document', async () => {
      const { result, rerender, unmount } = await mount();
      await advance(UNAVAILABLE_AFTER_MS - 1000);

      rerender({ id: 'inception-project-2' });
      await flush();
      // The previous document would have hit its deadline here.
      await advance(1000);
      expect(result.current.connection).toBe('connecting');

      act(() => {
        instances[1].open();
        completeSync(instances[1], result.current.doc);
      });
      expect(result.current.connection).toBe('synced');
      // The retired socket closes once its (empty) final save settles.
      expect(instances[0].readyState).toBe(MockWebSocket.CLOSED);
      await advance(UNAVAILABLE_AFTER_MS);
      expect(result.current.connection).toBe('synced');
      unmount();
    });

    it('never reports unavailable when there is no document to connect', async () => {
      const { result, unmount } = await mount(null);
      await advance(UNAVAILABLE_AFTER_MS * 2);
      expect(result.current.connection).toBe('connecting');
      expect(instances).toHaveLength(0);
      unmount();
    });

    it('tracks one connection through the Strict Mode effect replay', async () => {
      const { result, unmount } = await mount('inception-project-1', ({ children }) => (
        <StrictMode>{children}</StrictMode>
      ));
      expect(instances).toHaveLength(1);
      await advance(UNAVAILABLE_AFTER_MS);
      expect(result.current.connection).toBe('unavailable');

      act(() => result.current.retryNow());
      expect(result.current.connection).toBe('connecting');
      await flush();
      expect(instances).toHaveLength(2);
      unmount();
    });
  });
});

describe('permission refresh during offline editing', () => {
  it.each([new TypeError('Network unavailable'), new ApiError(503, 'Unavailable')])(
    'preserves the document and unsent edit after %s, then revokes on a confirmed Viewer response',
    async (failure) => {
      instances.length = 0;
      mocks.resolveSession.mockResolvedValue({ session: { idToken: 'id-token' }, expired: false });
      mocks.getRealtimeToken.mockResolvedValue({
        token: 'scope-token',
        exp: Math.floor(Date.now() / 1000) + 600,
      });
      mocks.getYjsUrl.mockReturnValue('wss://example.test/yjs/doc');
      vi.stubGlobal('WebSocket', MockWebSocket);
      let resolvePermissions!: (value: unknown) => void;
      mocks.getProject.mockReset().mockReturnValueOnce(
        new Promise((resolve) => {
          resolvePermissions = resolve;
        }),
      );
      const { result, unmount } = renderHook(() => useYjsDocument('inception-project-1'), {
        wrapper: ({ children }) => (
          <SpacePermissionsProvider projectId="project-1">{children}</SpacePermissionsProvider>
        ),
      });
      const doc = result.current.doc;
      expect(instances).toHaveLength(0);
      await act(async () =>
        resolvePermissions({
          userRole: 'member',
          permissions: { read: true, write: true, manage: false },
        }),
      );
      await waitFor(() => expect(instances).toHaveLength(1));
      expect(result.current.doc).toBe(doc);
      act(() => instances[0].open());
      act(() => completeSync(instances[0], new Y.Doc()));
      vi.useFakeTimers();
      act(() => instances[0].close());
      act(() => doc.getText('content').insert(0, 'unsent edit'));
      mocks.resolveSession.mockRejectedValue(new TypeError('Offline'));
      mocks.getProject.mockRejectedValue(failure);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000);
      });
      expect(result.current.doc).toBe(doc);
      expect(doc.getText('content').toString()).toBe('unsent edit');
      expect(instances).toHaveLength(1);
      // A real demotion still drops rejected local updates before reconnection.
      mocks.getProject.mockResolvedValue({
        userRole: 'viewer',
        permissions: { read: true, write: false, manage: false },
      });
      await act(async () => {
        window.dispatchEvent(new Event('focus'));
      });
      expect(result.current.doc).not.toBe(doc);
      expect(result.current.doc.getText('content').toString()).toBe('');
      unmount();
      await act(async () => {
        await vi.runOnlyPendingTimersAsync();
      });
      vi.useRealTimers();
      vi.unstubAllGlobals();
    },
  );
});
