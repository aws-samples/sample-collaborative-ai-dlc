import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { createDatabase } from '../postgres/database.js';
import { createPostgresKnowledgeRepository } from '../postgres/knowledge.js';
import { createApplicationEvents } from '../postgres/application-events.js';
import { publishApplicationEvents } from '../application-events.js';

let pool, outbox;
beforeAll(() => {
  pool = createDatabase({
    provider: 'local',
    connectionString: process.env.PLATFORM_TEST_DATABASE,
  });
  outbox = createApplicationEvents(pool);
});
afterAll(async () => {
  await pool?.end();
});

it('leases application refresh hints once, retains failed delivery and rejects stale acknowledgments', async () => {
  const scope = { projectId: randomUUID(), intentId: randomUUID() };
  const knowledge = createPostgresKnowledgeRepository(pool);
  await knowledge.createProject({ projectId: scope.projectId, name: 'Outbox proof' });
  await knowledge.ensureIntent(scope);
  const id = randomUUID();
  const payload = {
    eventId: id,
    action: 'discussion.message',
    discussionId: 'thread',
    messageId: 'message',
    refresh: true,
  };
  await pool.query(
    'INSERT INTO application_events(id,project_id,intent_id,payload) VALUES($1,$2,$3,$4)',
    [id, scope.projectId, scope.intentId, payload],
  );
  const claims = await Promise.all([
    outbox.claim({ projectId: scope.projectId }),
    outbox.claim({ projectId: scope.projectId }),
  ]);
  expect(claims.flat()).toHaveLength(1);
  const old = claims.flat()[0];
  await pool.query(
    "UPDATE application_events SET lease_until=now()-interval '1 second' WHERE id=$1",
    [id],
  );
  const publish = vi
    .fn()
    .mockRejectedValueOnce(new Error('Publication unavailable'))
    .mockResolvedValue(undefined);
  const logger = { error: vi.fn() };
  await expect(
    publishApplicationEvents({
      outbox,
      realtime: { publish },
      log: logger,
      projectId: scope.projectId,
    }),
  ).rejects.toMatchObject({ code: 'APPLICATION_EVENTS_PENDING' });
  expect(
    (await pool.query('SELECT delivered_at FROM application_events WHERE id=$1', [id])).rows[0]
      .delivered_at,
  ).toBeNull();
  await pool.query(
    "UPDATE application_events SET lease_until=now()-interval '1 second' WHERE id=$1",
    [id],
  );
  await expect(outbox.acknowledge(old)).rejects.toMatchObject({ statusCode: 409 });
  expect(
    await publishApplicationEvents({ outbox, realtime: { publish }, projectId: scope.projectId }),
  ).toEqual({ delivered: 1 });
  expect(publish).toHaveBeenNthCalledWith(1, scope, payload);
  expect(publish).toHaveBeenNthCalledWith(2, scope, payload);
  expect(await outbox.claim({ projectId: scope.projectId })).toEqual([]);
});
