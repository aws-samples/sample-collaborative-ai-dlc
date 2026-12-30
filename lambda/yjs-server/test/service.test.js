import { afterEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import * as encoding from 'lib0/encoding';
import * as awarenessProtocol from 'y-protocols/awareness';
import { createCollaborationServer, validateOwnerAddress } from '../service.js';
import { readConfig } from '../config.js';
import { ClusterCoordinator, ownerFor, scopeKey, routeHeader, verifyRoute } from '../cluster.js';
import { send } from '../protocol.js';
import { connectClient, MemoryStore, DOCUMENT, SECRET, logger } from './helpers.js';
import { createMembershipLookup } from '../permissions.js';
import { createMembershipStore, membershipStore } from '../../shared/space-membership.js';
import { realtimePermissions } from '../../shared/realtime-permissions.js';
import { runLoad, verifyLoadDocument } from '../load.js';
import { signRealtimeToken, requiredScopeForYjsDoc } from '../../shared/realtime-token.js';

const servers = [];
const clients = [];
const start = async ({
  store,
  id,
  clock,
  config = {},
  authorize = null,
  authorizeMessage = authorize,
} = {}) => {
  const cluster = store
    ? new ClusterCoordinator({ store, id, clock, logger, heartbeatMs: 1_000_000 })
    : null;
  const service = createCollaborationServer({
    config: { ...readConfig({}), port: 0, shutdownMs: 1000, clusterEnabled: !!store, ...config },
    cluster,
    authorize,
    authorizeMessage,
    logger,
    secret: SECRET,
    allowLoopback: true,
    verifyJwt: async (token) => {
      if (token === 'invalid') throw new Error('Invalid JWT');
      return { sub: token };
    },
  });
  servers.push(service);
  await service.listen();
  return service;
};
const join = async (...args) => {
  const client = await connectClient(...args);
  clients.push(client);
  return client;
};
afterEach(async () => {
  for (const client of clients.splice(0)) client.close();
  await Promise.all(servers.splice(0).map((service) => service.close()));
});

describe('collaboration transport', () => {
  it('keeps an independent edit journal through disconnection and verifies fresh recovery', async () => {
    const store = new MemoryStore();
    const server = await start({ store, id: 'a', config: { saveMs: 50 } });
    const token = signRealtimeToken(
      { sub: 'load', scopes: [requiredScopeForYjsDoc(DOCUMENT)] },
      SECRET,
    ).token;
    const options = {
      jwt: 'load',
      token: async () => token,
      intentId: DOCUMENT.slice('intent-draft-'.length),
      documents: 2,
      requireDurability: true,
      settleMs: 5000,
      rampMs: 0,
    };
    let disrupted = false;
    const result = await runLoad({
      ...options,
      url: `http://127.0.0.1:${server.server.address().port}`,
      clients: 6,
      durationSeconds: 2,
      updateMs: 50,
      initialBytes: 1024,
      onProgress: ({ writes }) => {
        if (writes && !disrupted) {
          disrupted = true;
          for (const ws of server.wss.clients) ws.terminate();
        }
      },
    });
    expect(result.converged).toBe(true);
    expect(result.durable).toBe(true);
    expect(result.offlineWrites).toBeGreaterThan(0);
    expect(result.reconnects).toBeGreaterThanOrEqual(6);
    expect(result.maxUnavailableMs).toBeGreaterThan(100);
    expect(result.syncAvailability).toBeLessThan(1);
    expect(result.expectedRooms.reduce((sum, room) => sum + room.writes, 0)).toBe(result.writes);
    for (const expected of result.expectedRooms) {
      const doc = new Y.Doc();
      Y.applyUpdate(doc, store.snapshots.get(expected.documentId));
      expect(verifyLoadDocument(doc, expected)).toBe(true);
      const [key, value] = doc.getMap('journal').entries().next().value;
      doc.getMap('journal').set(key, value + 1);
      expect(verifyLoadDocument(doc, expected)).toBe(false);
      doc.getMap('journal').set(key, value);
      doc.getText('payload').delete(0, 1);
      doc.getText('payload').insert(0, 'y');
      expect(verifyLoadDocument(doc, expected)).toBe(false);
      doc.getText('payload').delete(0, 1);
      doc.getText('payload').insert(0, 'x');
      expect(verifyLoadDocument(doc, expected)).toBe(true);
      // Latest writer values still match after deleting an intermediate edit.
      doc.getMap('journal').delete('0:1');
      if (expected.writers.some(({ index }) => index === 0))
        expect(verifyLoadDocument(doc, expected)).toBe(false);
      doc.destroy();
    }
    await server.close();
    const successor = await start({ store, id: 'b', config: { saveMs: 50 } });
    const recovered = await runLoad({
      ...options,
      url: `http://127.0.0.1:${successor.server.address().port}`,
      clients: 2,
      run: result.run,
      expectedRooms: result.expectedRooms,
    });
    expect(recovered.converged).toBe(true);
    expect(recovered.durable).toBe(true);
    expect(recovered.writes).toBe(0);
    expect(recovered.propagationSamples).toBe(0);
  }, 15_000);

  it('never reports durability when the server has no checkpoint capability', async () => {
    const server = await start();
    const token = signRealtimeToken(
      { sub: 'load', scopes: [requiredScopeForYjsDoc(DOCUMENT)] },
      SECRET,
    ).token;
    const result = await runLoad({
      url: `http://127.0.0.1:${server.server.address().port}`,
      jwt: 'load',
      token: async () => token,
      intentId: DOCUMENT.slice('intent-draft-'.length),
      clients: 2,
      documents: 1,
      durationSeconds: 1,
      updateMs: 100,
      requireDurability: true,
    });
    expect(result.converged).toBe(true);
    expect(result.durable).toBe(false);
  });

  it('runs an authenticated load workload and verifies all writer sequences converge', async () => {
    const server = await start();
    const token = signRealtimeToken(
      { sub: 'load', scopes: [requiredScopeForYjsDoc(DOCUMENT)] },
      SECRET,
    ).token;
    const result = await runLoad({
      url: `http://127.0.0.1:${server.server.address().port}`,
      jwt: 'load',
      token: async () => token,
      intentId: DOCUMENT.slice('intent-draft-'.length),
      clients: 12,
      documents: 3,
      durationSeconds: 1,
      updateMs: 100,
      rampMs: 1,
      initialBytes: 1024,
    });
    expect(result.converged).toBe(true);
    expect(result.writes).toBeGreaterThan(50);
    expect(result.propagationSamples).toBeGreaterThan(50);
    expect(result.reconnects).toBe(0);
  });
  it('sends a large initial state once and keeps peers converged', async () => {
    const server = await start();
    const first = await join(server);
    first.doc.getText('content').insert(0, 'x'.repeat(1024 * 1024));
    await expect
      .poll(() => server.rooms.rooms.get(DOCUMENT)?.doc.getText('content').length)
      .toBe(1024 * 1024);
    const second = await join(server, DOCUMENT, { user: 'bob' });
    expect(second.doc.getText('content').length).toBe(1024 * 1024);
    expect(second.frames.filter((frame) => frame.type === 0 && frame.subtype === 1)).toHaveLength(
      1,
    );
    first.doc.getText('content').insert(0, 'a');
    second.doc.getText('content').insert(0, 'b');
    await expect
      .poll(
        () => second.doc.getText('content').toString() === first.doc.getText('content').toString(),
      )
      .toBe(true);
    await expect.poll(() => first.doc.getText('content').length).toBe(1024 * 1024 + 2);
  });

  it('ignores legacy presence echoes and preserves another user on disconnect', async () => {
    const server = await start();
    const alice = await join(server);
    const bob = await join(server, DOCUMENT, { user: 'bob' });
    const room = server.rooms.rooms.get(DOCUMENT);
    await expect.poll(() => room.awareness.getStates().has(alice.doc.clientID)).toBe(true);
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, 1);
    encoding.writeVarUint8Array(
      encoder,
      awarenessProtocol.encodeAwarenessUpdate(alice.awareness, [alice.doc.clientID]),
    );
    bob.ws.send(encoding.toUint8Array(encoder));
    bob.close();
    await expect.poll(() => room.connections.size).toBe(1);
    expect(room.awareness.getStates().has(alice.doc.clientID)).toBe(true);
    const before = room.awareness.meta.get(alice.doc.clientID).clock;
    alice.awareness.setLocalState(alice.awareness.getLocalState());
    await expect
      .poll(() => room.awareness.meta.get(alice.doc.clientID).clock)
      .toBeGreaterThan(before);
    expect(room.awareness.getLocalState()).toBeNull();
  });

  it('isolates bad input and remains healthy', async () => {
    const server = await start();
    const bad = await join(server);
    const closed = new Promise((resolve) => bad.ws.once('close', resolve));
    bad.ws.send('not a binary collaboration message');
    expect(await closed).toBe(1003);
    const healthy = await join(server, DOCUMENT, { user: 'bob' });
    healthy.doc.getText('content').insert(0, 'healthy');
    await expect
      .poll(() => server.rooms.rooms.get(DOCUMENT).doc.getText('content').toString())
      .toBe('healthy');
  });

  it('rejects oversized frames without taking down the document owner', async () => {
    const server = await start({
      config: { maxPayloadBytes: 256, maxDocumentBytes: 128, maxBufferedBytes: 512 },
    });
    const client = await join(server);
    const closed = new Promise((resolve) => client.ws.once('close', resolve));
    client.doc.getText('content').insert(0, 'x'.repeat(1024));
    expect(await closed).toBe(1009);
    expect(server.rooms.rooms.get(DOCUMENT).doc.getText('content').length).toBe(0);
    expect(
      (await fetch(`http://127.0.0.1:${server.server.address().port}/healthz`, { method: 'HEAD' }))
        .status,
    ).toBe(200);
  });

  it('caps loaded documents without retaining an unused ownership lease', async () => {
    const store = new MemoryStore();
    const server = await start({ store, id: 'a', config: { maxDocuments: 1 } });
    await join(server);
    await expect(connectClient(server, `${DOCUMENT}-extra`)).rejects.toThrow('503');
    expect(server.rooms.rooms.size).toBe(1);
    expect(server.cluster.leases.size).toBe(1);
  });

  it('expires scope tokens on an established socket', async () => {
    const server = await start();
    const token = signRealtimeToken(
      {
        sub: 'alice',
        scopes: [requiredScopeForYjsDoc(DOCUMENT)],
        ttlSeconds: 2,
      },
      SECRET,
    ).token;
    const client = await join(server, DOCUMENT, { token });
    const closed = new Promise((resolve) => client.ws.once('close', resolve));
    expect(await closed).toBe(4401);
  });

  // The enforceScope option that let an upgrade in without a scope token, and
  // a server start without the document secret, is gone: passing it changes
  // nothing.
  const startIgnoringOption = (secret) =>
    createCollaborationServer({
      config: { ...readConfig({}), port: 0, shutdownMs: 1000, clusterEnabled: false },
      logger,
      secret,
      allowLoopback: true,
      verifyJwt: async (token) => ({ sub: token }),
      enforceScope: false,
    });

  it('refuses to start without the document secret, whatever options it is given', () => {
    expect(() => startIgnoringOption(undefined)).toThrow('REALTIME_DOC_SECRET is required');
  });

  it('rejects an upgrade with an invalid scope token, whatever options it is given', async () => {
    const service = startIgnoringOption(SECRET);
    servers.push(service);
    await service.listen();

    await expect(connectClient(service, DOCUMENT, { token: 'invalid' })).rejects.toThrow('403');
  });

  it('caps connections and rejects cross-scope tokens', async () => {
    const server = await start({ config: { maxConnections: 1 } });
    await expect(connectClient(server, DOCUMENT, { token: 'invalid' })).rejects.toThrow('403');
    await join(server);
    await expect(connectClient(server, DOCUMENT, { user: 'bob' })).rejects.toThrow('503');
  });

  it('disconnects slow consumers rather than silently dropping updates', () => {
    const conn = { readyState: 1, bufferedAmount: 100, close: vi.fn(), send: vi.fn() };
    expect(send(conn, new Uint8Array(20), 110)).toBe(false);
    expect(conn.close).toHaveBeenCalledWith(1013, expect.any(String));
    expect(conn.send).not.toHaveBeenCalled();
  });

  it('only routes to private owners and binds internal routing signatures', () => {
    expect(() => validateOwnerAddress('ws://example.org:1234')).toThrow();
    expect(() => validateOwnerAddress('ws://169.254.169.254:80')).toThrow();
    expect(() => validateOwnerAddress('ws://10.0.1.2:1234/path')).toThrow();
    expect(validateOwnerAddress('ws://10.0.1.2:1234').hostname).toBe('10.0.1.2');
    const header = routeHeader(SECRET, DOCUMENT, 'node-a', 1_800_000_000_000);
    expect(verifyRoute(header, SECRET, DOCUMENT, 'node-a', 1_800_000_001_000)).toBe(true);
    expect(verifyRoute(header, SECRET, DOCUMENT, 'node-b', 1_800_000_001_000)).toBe(false);
    expect(verifyRoute(header, SECRET, DOCUMENT, 'node-a', 1_800_000_030_000)).toBe(false);
  });
});

describe('document ownership and recovery', () => {
  it('withholds receipts on storage failure and recovers edits after storage returns', async () => {
    const store = new MemoryStore();
    const server = await start({ store, id: 'a', config: { saveMs: 50 } });
    const alice = await join(server);
    alice.doc.getText('content').insert(0, 'committed');
    await alice.flush();
    const committed = store.snapshots.get(DOCUMENT).slice();
    store.failSave = true;
    alice.doc.getText('content').insert(0, 'uncommitted ');
    await expect(alice.flush()).rejects.toThrow('Disconnected');
    expect(store.snapshots.get(DOCUMENT)).toEqual(committed);
    expect(alice.frames.filter(({ type, subtype }) => type === 4 && subtype === 2)).toHaveLength(1);
    const room = server.rooms.rooms.get(DOCUMENT);
    expect(room.revision).toBeGreaterThan(room.savedRevision);
    store.failSave = false;
    const bob = await join(server, DOCUMENT, { user: 'bob' });
    expect(bob.doc.getText('content').toString()).toBe('uncommitted committed');
    await bob.flush();
    await server.close();
    const successor = await start({ store, id: 'b' });
    const recovered = await join(successor);
    expect(recovered.doc.getText('content').toString()).toBe('uncommitted committed');
  });

  it('fails cold joins closed when snapshot reads fail, then recovers the committed state', async () => {
    const store = new MemoryStore();
    const first = await start({ store, id: 'a' });
    const alice = await join(first);
    alice.doc.getText('content').insert(0, 'must not seed an empty document');
    await alice.flush();
    await first.close();
    const second = await start({ store, id: 'b' });
    const load = vi.spyOn(store, 'load').mockRejectedValueOnce(new Error('S3 unavailable'));
    await expect(connectClient(second)).rejects.toThrow('503');
    expect(second.rooms.rooms.size).toBe(0);
    load.mockRestore();
    const recovered = await join(second);
    expect(recovered.doc.getText('content').toString()).toBe('must not seed an empty document');
  });

  it('relinquishes local authority when a committed release loses its response', async () => {
    const store = new MemoryStore();
    const server = await start({ store, id: 'a' });
    const client = await join(server);
    client.doc.getText('content').insert(0, 'checkpoint before release');
    await client.flush();
    const room = server.rooms.rooms.get(DOCUMENT);
    const original = store.release.bind(store);
    const release = vi.spyOn(store, 'release').mockImplementationOnce(async (lease) => {
      await original(lease);
      throw new Error('Response lost');
    });
    await expect(server.rooms.evict(room)).rejects.toThrow('Response lost');
    expect(server.cluster.owns(room.lease)).toBe(false);
    expect(server.rooms.rooms.has(DOCUMENT)).toBe(false);
    release.mockRestore();
    const recovered = await join(server, DOCUMENT, { user: 'bob' });
    expect(recovered.doc.getText('content').toString()).toBe('checkpoint before release');
  });
  it('preserves document state through 1 → 2 → 4 → 2 workers', async () => {
    const store = new MemoryStore();
    const a = await start({ store, id: 'a' });
    let active = [a];
    const names = Array.from({ length: 16 }, (_, i) => `${DOCUMENT}-scale-${i}`);
    let currentClients = [];
    const round = async (number) => {
      for (const client of currentClients) client.close();
      // Each heartbeat transfers at most four rooms from a worker.
      for (let tick = 0; tick < 5; tick++)
        await Promise.all(active.map((server) => server.cluster.tick()));
      currentClients = await Promise.all(
        names.map((name, i) => join(active[i % active.length], name)),
      );
      for (const client of currentClients) {
        if (number) expect(client.doc.getMap('rounds').get(String(number - 1))).toBe(true);
        client.doc.getMap('rounds').set(String(number), true);
      }
      await Promise.all(currentClients.map((client) => client.flush()));
      expect(active.reduce((sum, server) => sum + server.rooms.rooms.size, 0)).toBe(names.length);
      if (active.length > 1)
        expect(active.every((server) => server.rooms.rooms.size > 0)).toBe(true);
    };
    await round(0);
    const b = await start({ store, id: 'b' });
    active.push(b);
    await round(1);
    const c = await start({ store, id: 'c' });
    const d = await start({ store, id: 'd' });
    active.push(c, d);
    await round(2);
    await Promise.all([b.close(), d.close()]);
    active = [a, c];
    await round(3);
  }, 20_000);

  it('coalesces concurrent durability requests into one checkpoint per interval', async () => {
    const store = new MemoryStore();
    const server = await start({ store, id: 'a', config: { saveMs: 100 } });
    const participants = await Promise.all(
      Array.from({ length: 6 }, (_, i) => join(server, DOCUMENT, { user: `editor-${i}` })),
    );
    participants[0].doc.getMap('edits').set('initial', true);
    await participants[0].flush();
    expect(store.saves).toBe(1);
    await Promise.all(
      participants.map(async (client, index) => {
        client.doc.getMap('edits').set(String(index), true);
        await client.flush();
      }),
    );
    expect(store.saves).toBe(2);
    const recovered = new Y.Doc();
    Y.applyUpdate(recovered, store.snapshots.get(DOCUMENT));
    expect(recovered.getMap('edits').size).toBe(7);
    recovered.destroy();
  });

  it('routes clients on two tasks to one document owner', async () => {
    const store = new MemoryStore();
    const a = await start({ store, id: 'a' });
    const b = await start({ store, id: 'b' });
    await a.cluster.tick();
    const alice = await join(a);
    const bob = await join(b, DOCUMENT, { user: 'bob' });
    alice.doc.getText('content').insert(0, 'shared across tasks');
    await expect.poll(() => bob.doc.getText('content').toString()).toBe('shared across tasks');
    expect(a.rooms.rooms.size + b.rooms.rooms.size).toBe(1);
    expect(a.metrics().ProxiedConnections + b.metrics().ProxiedConnections).toBeGreaterThan(0);
    await alice.flush();
    const recovered = new Y.Doc();
    Y.applyUpdate(recovered, store.snapshots.get(DOCUMENT));
    expect(recovered.getText('content').toString()).toBe('shared across tasks');
    recovered.destroy();
  });

  it('restores committed CRDT state after all browsers and the owner disappear', async () => {
    const store = new MemoryStore();
    let now = Date.now();
    const a = await start({ store, id: 'a', clock: () => now });
    const client = await join(a);
    client.doc.getText('content').insert(0, 'durable');
    await client.flush();
    client.close();
    // Simulate losing process memory without releasing its ownership lease.
    for (const room of a.rooms.rooms.values()) a.rooms.destroy(room);
    clearInterval(a.cluster.timer);
    await store.unregister(a.cluster.id);
    now += 31_000;
    const b = await start({ store, id: 'b', clock: () => now });
    const recovered = await join(b, DOCUMENT, { user: 'bob' });
    expect(recovered.doc.getText('content').toString()).toBe('durable');
    expect(store.documents.get(DOCUMENT).ownerId).toBe('b');
    expect(a.cluster.owns(a.cluster.leases.get(DOCUMENT))).toBe(false);
  });

  it('checkpoints before handing a room to a new worker', async () => {
    const store = new MemoryStore();
    const a = await start({ store, id: 'a' });
    const name = Array.from({ length: 100 }, (_, i) => `${DOCUMENT}-room-${i}`).find(
      (candidate) => ownerFor(candidate, [{ id: 'a' }, { id: 'b' }]).id === 'b',
    );
    const client = await join(a, name);
    client.doc.getText('content').insert(0, 'during scale-out');
    await expect.poll(() => a.rooms.rooms.get(name)?.revision).toBeGreaterThan(0);
    const b = await start({ store, id: 'b' });
    await a.cluster.tick();
    expect(a.rooms.rooms.has(name)).toBe(false);
    const moved = await join(b, name, { user: 'bob' });
    expect(moved.doc.getText('content').toString()).toBe('during scale-out');
    expect(store.documents.get(name).ownerId).toBe('b');
  });

  it('retains dirty state when checkpointing fails and fences deleted scopes', async () => {
    const store = new MemoryStore();
    const server = await start({ store, id: 'a' });
    const client = await join(server);
    client.doc.getText('content').insert(0, 'not saved yet');
    await expect.poll(() => server.rooms.rooms.get(DOCUMENT)?.revision).toBeGreaterThan(0);
    const room = server.rooms.rooms.get(DOCUMENT);
    store.failSave = true;
    await expect(server.rooms.evict(room)).rejects.toThrow('Storage unavailable');
    expect(server.rooms.rooms.get(DOCUMENT)).toBe(room);
    expect(room.closing).toBe(false);
    store.failSave = false;
    await client.flush();
    store.deletedScopes.add(scopeKey(DOCUMENT));
    await server.cluster.tick();
    expect(server.rooms.rooms.has(DOCUMENT)).toBe(false);
    await expect(server.cluster.resolve(DOCUMENT)).rejects.toThrow();
  });

  it.each(['TransactionConflict', 'ProvisionedThroughputExceeded', 'ThrottlingError'])(
    'retains the last confirmed lease during a temporary %s cancellation',
    async (code) => {
      const store = new MemoryStore();
      let now = Date.now();
      const server = await start({ store, id: 'a', clock: () => now });
      const alice = await join(server);
      const bob = await join(server, DOCUMENT, { user: 'bob' });
      const room = server.rooms.rooms.get(DOCUMENT);
      const deadline = room.lease.leaseUntil;
      vi.spyOn(store, 'renew').mockRejectedValueOnce(
        Object.assign(new Error('Temporary transaction cancellation'), {
          name: 'TransactionCanceledException',
          CancellationReasons: [{ Code: code }, { Code: 'None' }],
        }),
      );
      now += 1000;
      await server.cluster.tick();
      expect(server.rooms.rooms.get(DOCUMENT)).toBe(room);
      expect(room.lease.leaseUntil).toBe(deadline);
      alice.doc.getText('content').insert(0, 'still owned');
      await expect.poll(() => bob.doc.getText('content').toString()).toBe('still owned');
      await server.cluster.tick();
      expect(room.lease.leaseUntil).toBeGreaterThan(deadline);
    },
  );

  it('stops serving at the confirmed lease deadline when transaction conflicts persist', async () => {
    const store = new MemoryStore();
    let now = Date.now();
    const server = await start({ store, id: 'a', clock: () => now });
    await join(server);
    const room = server.rooms.rooms.get(DOCUMENT);
    vi.spyOn(store, 'renew').mockRejectedValue(
      Object.assign(new Error('Temporary transaction cancellation'), {
        name: 'TransactionCanceledException',
        CancellationReasons: [{ Code: 'TransactionConflict' }, { Code: 'None' }],
      }),
    );
    now = room.lease.leaseUntil - server.cluster.safetyMs;
    await server.cluster.tick();
    expect(server.rooms.rooms.has(DOCUMENT)).toBe(false);
    expect(server.cluster.owns(room.lease)).toBe(false);
  });

  it.each([
    undefined,
    [{ Code: 'None' }, { Code: 'ConditionalCheckFailed' }],
    [{ Code: 'TransactionConflict' }, { Code: 'ConditionalCheckFailed' }],
  ])('fails closed on a non-transient transaction cancellation (%j)', async (reasons) => {
    const store = new MemoryStore();
    const server = await start({ store, id: 'a' });
    await join(server);
    vi.spyOn(store, 'renew').mockRejectedValueOnce(
      Object.assign(new Error('Ownership rejected'), {
        name: 'TransactionCanceledException',
        CancellationReasons: reasons,
      }),
    );
    await server.cluster.tick();
    expect(server.rooms.rooms.has(DOCUMENT)).toBe(false);
  });

  it('shares acquisition for simultaneous joins on the same worker', async () => {
    const store = new MemoryStore();
    const server = await start({ store, id: 'a' });
    const participants = await Promise.all(
      Array.from({ length: 12 }, (_, i) => join(server, DOCUMENT, { user: `user-${i}` })),
    );
    expect(server.rooms.rooms.size).toBe(1);
    expect(server.rooms.rooms.get(DOCUMENT).connections.size).toBe(12);
    participants[0].doc.getText('content').insert(0, 'one owner');
    await expect
      .poll(() =>
        participants.every((client) => client.doc.getText('content').toString() === 'one owner'),
      )
      .toBe(true);
  });
});

describe('independent coordinator progress', () => {
  it('refreshes membership while renewals stall and distinguishes liveness from readiness', async () => {
    const store = new MemoryStore();
    let now = Date.now();
    const server = await start({ store, id: 'a', clock: () => now });
    await join(server);
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    vi.spyOn(store, 'renew').mockImplementationOnce(() => gate);
    const renewals = server.cluster.singleFlight('renewals', () => server.cluster.renewLeases());
    try {
      now += 26_000;
      expect(server.cluster.ready).toBe(false);
      await server.cluster.singleFlight('membership', () => server.cluster.refreshMembership());
      expect(server.cluster.ready).toBe(true);
      // A membership outage closes admission, but does not make a running
      // event loop unhealthy to ECS/ALB and trigger fleet replacement.
      vi.spyOn(store, 'register').mockRejectedValueOnce(new Error('DynamoDB unavailable'));
      await expect(server.cluster.refreshMembership()).rejects.toThrow();
      const url = `http://127.0.0.1:${server.server.address().port}`;
      expect((await fetch(url + '/readyz')).status).toBe(503);
      expect((await fetch(url + '/livez')).status).toBe(200);
      expect(server.cluster.owns(server.rooms.rooms.get(DOCUMENT).lease)).toBe(false);
    } finally {
      release();
      await renewals;
    }
  });
});

describe('capacity-aware ownership', () => {
  it('uses a spare worker and retains that owner while the preferred worker is full', async () => {
    const store = new MemoryStore();
    const a = await start({ store, id: 'a', config: { maxDocuments: 1 } });
    const b = await start({ store, id: 'b', config: { maxDocuments: 1 } });
    await a.cluster.tick();
    await b.cluster.tick();
    const names = Array.from({ length: 100 }, (_, i) => `${DOCUMENT}-capacity-${i}`)
      .filter((name) => ownerFor(name, a.cluster.members).id === 'a')
      .slice(0, 2);
    const first = await join(a, names[0]);
    await a.cluster.refreshMembership();
    await b.cluster.refreshMembership();
    const second = await join(b, names[1]);
    expect(a.rooms.rooms.size).toBe(1);
    expect(b.rooms.rooms.size).toBe(1);
    expect((await store.get(names[1])).ownerId).toBe('b');
    await a.cluster.tick();
    await b.cluster.tick();
    await a.cluster.tick();
    await b.cluster.tick();
    expect((await store.get(names[1])).ownerId).toBe('b');
    expect(second.ws.readyState).toBe(1);
    first.doc.getText('content').insert(0, 'first owner');
    second.doc.getText('content').insert(0, 'spare capacity');
    await Promise.all([first.flush(), second.flush()]);
  });

  it('reserves the last document slot before a slow claim completes', async () => {
    const store = new MemoryStore();
    const server = await start({ store, id: 'a', config: { maxDocuments: 1 } });
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const original = store.claim.bind(store);
    const claim = vi.spyOn(store, 'claim').mockImplementationOnce(async (...args) => {
      await gate;
      return original(...args);
    });
    const first = join(server, `${DOCUMENT}-first`);
    try {
      await expect.poll(() => claim.mock.calls.length).toBe(1);
      await expect(join(server, `${DOCUMENT}-second`)).rejects.toThrow('503');
      expect(claim).toHaveBeenCalledTimes(1);
      expect(server.cluster.claimsInFlight).toBe(1);
    } finally {
      release();
    }
    await first;
    expect(server.cluster.claimsInFlight).toBe(0);
    expect(server.cluster.leases.size).toBe(1);
  });
});

it('reuses a stage edit grant for 30 seconds per connection and checks chat independently', async () => {
  const gate = DOCUMENT.replace('intent-draft', 'intent-sq') + '-requirements';
  const chat = DOCUMENT.replace('intent-draft', 'intent-discussion') + '-requirements';
  let canEdit = true;
  const authorize = vi.fn(async ({ docName }) => ({
    read: true,
    write: docName === chat || canEdit,
  }));
  const opened = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(opened);
  try {
    const server = await start({ authorize });
    const editor = await join(server, gate);
    expect(authorize).toHaveBeenCalledTimes(1);
    const discussion = await join(server, chat);
    const answer = editor.doc.getText('answer');
    const text = server.rooms.rooms.get(gate).doc.getText('answer');
    authorize.mockClear();
    canEdit = false;
    clock.mockReturnValue(opened + 29_999);
    for (const letter of 'draft') answer.insert(answer.length, letter);
    await vi.waitFor(() => expect(text.toString()).toBe('draft'));
    expect(authorize).not.toHaveBeenCalledWith(expect.objectContaining({ docName: gate }));

    // The same user reconnecting with an offline edit gets a fresh decision.
    const offline = new Y.Doc();
    offline.getText('answer').insert(0, 'offline');
    await join(server, gate, { doc: offline });
    expect(authorize).toHaveBeenCalledWith(expect.objectContaining({ docName: gate }));
    authorize.mockClear();
    clock.mockReturnValue(opened + 30_000);
    answer.insert(0, 'stale');
    discussion.doc.getText('message').insert(0, 'comment');
    await vi.waitFor(() => {
      expect(authorize).toHaveBeenCalledWith(expect.objectContaining({ docName: gate }));
      expect(authorize).toHaveBeenCalledWith(expect.objectContaining({ docName: chat }));
      expect(server.rooms.rooms.get(chat).doc.getText('message').toString()).toBe('comment');
    });
    expect(text.toString()).toBe('draft');
  } finally {
    clock.mockRestore();
  }
});

it('rejects the first stage edit after expiry when permissions cannot be refreshed', async () => {
  const authorize = vi.fn().mockResolvedValue({ read: true, write: true });
  const server = await start({ authorize });
  const gate = DOCUMENT.replace('intent-draft', 'intent-review') + '-review';
  const editor = await join(server, gate);
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 30_000);
  try {
    authorize.mockRejectedValue(new Error('Unavailable'));
    editor.doc.getText('feedback').insert(0, 'stale');
    await vi.waitFor(() => expect(editor.ws.readyState).toBe(3));
    expect(server.rooms.rooms.get(gate).doc.getText('feedback').toString()).toBe('');
  } finally {
    clock.mockRestore();
  }
});

describe('current Viewer permissions', () => {
  it('rejects updates and offline sync responses across demotion, reconnect, and persisted recovery', async () => {
    const roles = new Map([
      ['alice', true],
      ['bob', true],
      ['viewer', false],
    ]);
    const authorize = vi.fn(async ({ sub }) => ({
      read: roles.has(sub),
      write: roles.get(sub) === true,
    }));
    const store = new MemoryStore();
    const server = await start({ store, id: 'permissions', authorize, config: { saveMs: 20 } });
    const alice = await join(server, DOCUMENT, { user: 'alice' });
    const bob = await join(server, DOCUMENT, { user: 'bob' });
    const viewer = await join(server, DOCUMENT, { user: 'viewer' });
    alice.doc.getText('content').insert(0, 'allowed');
    await vi.waitFor(() => expect(viewer.doc.getText('content').toString()).toBe('allowed'));
    await alice.flush();
    const room = server.rooms.rooms.get(DOCUMENT);
    const before = Y.encodeStateAsUpdate(room.doc);
    const revision = room.revision;
    roles.set('bob', false); // The connection and token are unchanged.
    const count = authorize.mock.calls.length;
    bob.doc.getText('content').insert(0, 'forbidden');
    viewer.doc.getText('content').delete(0, 7); // Delete sets must also be rejected.
    await vi.waitFor(() => expect(authorize.mock.calls.length).toBeGreaterThanOrEqual(count + 2));
    expect(room.revision).toBe(revision);
    expect(Y.encodeStateAsUpdate(room.doc)).toEqual(before);
    expect(alice.doc.getText('content').toString()).toBe('allowed');
    const offline = new Y.Doc();
    offline.getText('content').insert(0, 'offline');
    const reconnected = await join(server, DOCUMENT, { user: 'bob', doc: offline });
    await vi.waitFor(() =>
      expect(reconnected.doc.getText('content').toString()).toContain('allowed'),
    );
    await alice.flush();
    expect(Y.encodeStateAsUpdate(room.doc)).toEqual(before);
    const saved = new Y.Doc();
    Y.applyUpdate(saved, store.snapshots.get(DOCUMENT));
    expect(saved.getText('content').toString()).toBe('allowed');
    saved.destroy();
    roles.delete('bob');
    await expect(join(server, DOCUMENT, { user: 'bob' })).rejects.toThrow('403');
  });

  it('fails closed when the membership service fails on an existing connection', async () => {
    const authorize = vi.fn().mockResolvedValue({ read: true, write: true });
    const server = await start({ authorize });
    const client = await join(server);
    authorize.mockRejectedValue(new Error('Unavailable'));
    client.doc.getText('content').insert(0, 'must not apply');
    await vi.waitFor(() => expect(client.ws.readyState).toBe(3));
    expect(server.rooms.rooms.get(DOCUMENT).doc.getText('content').toString()).toBe('');
  });
});

it('resolves intent access once and uses only direct membership reads for edits', async () => {
  const g = { V: () => ({ has: () => ({ hasNot: () => ({ hasNext: async () => true }) }) }) };
  const executionStore = { getExecution: vi.fn().mockResolvedValue({ projectId: 'actual-space' }) };
  const openingMembership = vi
    .spyOn(membershipStore, 'get')
    .mockResolvedValue({ membershipRole: 'member' });
  const authorize = vi.fn((target) => realtimePermissions(g, executionStore, target));
  const ddb = { send: vi.fn().mockResolvedValue({ Item: { membershipRole: 'member' } }) };
  const authorizeMessage = createMembershipLookup({
    accessTable: 'access',
    store: createMembershipStore({ ddb, accessTable: 'access' }),
  });
  try {
    const server = await start({ authorize, authorizeMessage });
    const client = await join(server, DOCUMENT);
    expect(authorize).toHaveBeenCalledTimes(1);
    expect(executionStore.getExecution).toHaveBeenCalledTimes(1);
    client.doc.getText('content').insert(0, 'accepted');
    await vi.waitFor(() =>
      expect(server.rooms.rooms.get(DOCUMENT).doc.getText('content').toString()).toBe('accepted'),
    );
    const reads = ddb.send.mock.calls.length;
    ddb.send.mockResolvedValue({ Item: { membershipRole: 'viewer' } });
    client.doc.getText('content').insert(0, 'rejected');
    await vi.waitFor(() => expect(ddb.send.mock.calls.length).toBeGreaterThan(reads));
    expect(server.rooms.rooms.get(DOCUMENT).doc.getText('content').toString()).toBe('accepted');
    expect(authorize).toHaveBeenCalledTimes(1);
    for (const [command] of ddb.send.mock.calls)
      expect(command.input).toMatchObject({
        Key: { pk: 'SPACE#actual-space', sk: 'MEMBER#alice' },
        ConsistentRead: true,
      });
    const closed = new Promise((resolve) => client.ws.once('close', resolve));
    ddb.send.mockRejectedValue(new Error('Unavailable'));
    client.doc.getText('content').insert(0, 'unavailable');
    expect(await closed).toBe(1013);
  } finally {
    openingMembership.mockRestore();
  }
});
