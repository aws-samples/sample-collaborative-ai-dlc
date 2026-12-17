import { randomUUID } from 'node:crypto';
import { beforeAll, afterAll, expect, it } from 'vitest';
import { createDatabase, migrateDatabase } from '../postgres/database.js';
import { createPostgresPlatform } from '../postgres/index.js';
import { createPostgresMembershipRepository } from '../postgres/membership.js';

let pool, platform;
beforeAll(async () => {
  pool = createDatabase({
    provider: 'local',
    connectionString: process.env.PLATFORM_TEST_DATABASE,
  });
  platform = await createPostgresPlatform({
    provider: 'local',
    pool,
    binding: {
      provider: 'local',
      adapterVersion: 1,
      schemaVersion: 1,
      workflowHost: 'contract-test',
      workflowVersion: '1',
      runtimeProfile: 'no-inference',
    },
  });
});
afterAll(async () => pool?.end());
const user = () =>
  platform.identities.resolve({
    issuer: 'https://access-contract.example.invalid',
    subject: randomUUID(),
    profile: { email: 'verified@example.invalid', displayName: 'Verified profile' },
    issuedAt: Math.floor(Date.now() / 1000),
  });
const setup = async () => {
  const [owner, requester] = await Promise.all([user(), user()]);
  const spaceId = randomUUID();
  await platform.knowledge.createProject({
    projectId: spaceId,
    name: 'Directory contract',
    settings: { discoverable: true, gitRepo: 'private/repository' },
  });
  await platform.membership.change({
    spaceId,
    userId: owner,
    actorId: owner,
    role: 'owner',
    action: 'space-created',
  });
  return { spaceId, owner, requester };
};
const request = ({ spaceId, requester }, message = 'Please add me') =>
  platform.membership.createRequest({ spaceId, requesterId: requester, message });
const pending = ({ spaceId, requester }) =>
  pool.query('SELECT data FROM space_access_requests WHERE space_id=$1 AND requester_id=$2', [
    spaceId,
    requester,
  ]);
const decide = (scope, decision = 'approve', role) =>
  platform.membership.decideRequest({
    spaceId: scope.spaceId,
    requesterId: scope.requester,
    actorId: scope.owner,
    decision,
    role,
  });

it('uses the directory projection without exposing project settings, and never treats a request as membership', async () => {
  const scope = await setup();
  const find = async () =>
    (await platform.membership.listDiscoverableSpaces(scope.requester)).find(
      (space) => space.id === scope.spaceId,
    );
  expect(await find()).toEqual({
    id: scope.spaceId,
    name: 'Directory contract',
    description: '',
    owners: [{ email: 'verified@example.invalid' }],
    access: 'none',
  });
  await request(scope);
  expect((await find()).access).toBe('pending');
  expect(await platform.membership.get(scope.spaceId, scope.requester)).toBeNull();
  expect((await platform.membership.listUserSpaces(scope.requester)).items).toEqual([]);
  const requests = await platform.membership.listRequests(scope.spaceId, scope.owner);
  expect(requests.items).toEqual([
    {
      userId: scope.requester,
      email: 'verified@example.invalid',
      message: 'Please add me',
      createdAt: expect.any(String),
    },
  ]);
  await expect(
    platform.membership.listRequests(scope.spaceId, scope.requester),
  ).rejects.toMatchObject({ statusCode: 403 });
  await expect(
    platform.membership.decideRequest({
      spaceId: scope.spaceId,
      requesterId: scope.requester,
      actorId: scope.requester,
      decision: 'approve',
      role: 'owner',
    }),
  ).rejects.toMatchObject({ statusCode: 403 });
  expect(await decide(scope, 'approve', 'viewer')).toMatchObject({
    decision: 'approved',
    role: 'viewer',
  });
  expect((await find()).access).toBe('member');
  expect((await pending(scope)).rowCount).toBe(0);
});

it('validates the actual message boundary and atomically refuses duplicate and private requests', async () => {
  const scope = await setup();
  for (const message of [7, null, 'x'.repeat(501), 'null\0character'])
    await expect(request(scope, message)).rejects.toMatchObject({
      code: 'INVALID_REQUEST_MESSAGE',
    });
  const attempts = await Promise.allSettled([request(scope, 'x'.repeat(500)), request(scope)]);
  expect(attempts.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
  expect(attempts.find((result) => result.status === 'rejected').reason.code).toBe(
    'REQUEST_EXISTS',
  );
  expect((await pending(scope)).rowCount).toBe(1);
  await expect(
    platform.membership.withdrawRequest({
      spaceId: scope.spaceId,
      requesterId: scope.requester,
      actorId: scope.owner,
    }),
  ).rejects.toMatchObject({ statusCode: 403 });
  await platform.membership.withdrawRequest({
    spaceId: scope.spaceId,
    requesterId: scope.requester,
    actorId: scope.requester,
  });
  await expect(decide(scope)).rejects.toMatchObject({ code: 'REQUEST_NOT_FOUND' });
  expect(await platform.membership.get(scope.spaceId, scope.requester)).toBeNull();
  await platform.knowledge.updateProject({
    projectId: scope.spaceId,
    userId: scope.owner,
    patch: { discoverable: false },
  });
  await expect(request(scope)).rejects.toMatchObject({
    code: 'PROJECT_NOT_FOUND',
    statusCode: 404,
  });
  await expect(request({ ...scope, spaceId: randomUUID() })).rejects.toMatchObject({
    code: 'PROJECT_NOT_FOUND',
    statusCode: 404,
  });
});

it('settles pending requests on direct membership addition and hiding, including concurrent creation', async () => {
  const scope = await setup();
  await request(scope);
  await platform.membership.change({
    spaceId: scope.spaceId,
    userId: scope.requester,
    actorId: scope.owner,
    role: 'member',
    action: 'member-added',
    accessRequest: 'clear',
  });
  expect((await pending(scope)).rowCount).toBe(0);
  const candidate = { ...scope, requester: await user() };
  const outcomes = await Promise.allSettled([
    request(candidate),
    platform.knowledge.updateProject({
      projectId: scope.spaceId,
      userId: scope.owner,
      patch: { discoverable: false },
    }),
  ]);
  expect(outcomes[1].status).toBe('fulfilled');
  if (outcomes[0].status === 'rejected') expect(outcomes[0].reason.code).toBe('PROJECT_NOT_FOUND');
  expect((await pending(candidate)).rowCount).toBe(0);
  expect(
    (await platform.membership.listDiscoverableSpaces(candidate.requester)).some(
      (space) => space.id === scope.spaceId,
    ),
  ).toBe(false);
  await platform.knowledge.updateProject({
    projectId: scope.spaceId,
    userId: scope.owner,
    patch: { discoverable: true },
  });
  expect((await platform.membership.listRequests(scope.spaceId, scope.owner)).items).toEqual([]);
});

it('commits the approval or decline together with its audit, without leaking request text into member-visible history', async () => {
  const scope = await setup();
  await request(scope, 'Private request text');
  const faulty = createPostgresMembershipRepository({
    connect: async () => {
      const client = await pool.connect();
      return {
        query: (sql, params) =>
          sql.startsWith('INSERT INTO membership_audits')
            ? Promise.reject(new Error('Injected audit failure'))
            : client.query(sql, params),
        release: (discard) => client.release(discard),
      };
    },
  });
  for (const decision of ['approve', 'decline']) {
    await expect(
      faulty.decideRequest({
        spaceId: scope.spaceId,
        requesterId: scope.requester,
        actorId: scope.owner,
        decision,
      }),
    ).rejects.toThrow('Injected audit failure');
    expect((await pending(scope)).rowCount).toBe(1);
    expect(await platform.membership.get(scope.spaceId, scope.requester)).toBeNull();
  }
  await decide(scope, 'decline');
  const history = await platform.membership.listHistory(scope.spaceId);
  expect(history.items.some((entry) => entry.action === 'access-request-declined')).toBe(true);
  expect(JSON.stringify(history)).not.toContain('Private request text');
  expect(JSON.stringify(history)).not.toContain('verified@example.invalid');
  await request(scope);
  const race = await Promise.allSettled([decide(scope), decide(scope, 'decline')]);
  expect(race.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
  expect(race.find((result) => result.status === 'rejected').reason.code).toBe('REQUEST_NOT_FOUND');
});

it('fences deleting users and late owner demotion instead of granting access from a prior check', async () => {
  const scope = await setup();
  await request(scope);
  const marker = await platform.membership.beginUserDeletion({
    userId: scope.requester,
    actorId: scope.owner,
  });
  await expect(decide(scope)).rejects.toMatchObject({ code: 'USER_DELETING' });
  expect((await pending(scope)).rowCount).toBe(1);
  await platform.membership.cancelUserDeletion({
    userId: scope.requester,
    operationId: marker.operationId,
  });
  const owner2 = await user();
  await platform.membership.change({
    spaceId: scope.spaceId,
    userId: owner2,
    actorId: scope.owner,
    role: 'owner',
    action: 'member-added',
  });
  const blocker = await pool.connect();
  let reached;
  const reachedLock = new Promise((resolve) => {
    reached = resolve;
  });
  const repository = createPostgresMembershipRepository({
    connect: async () => {
      const client = await pool.connect();
      return {
        query: (sql, params) => {
          if (sql.startsWith('SELECT space_id FROM membership_scopes')) reached();
          return client.query(sql, params);
        },
        release: (discard) => client.release(discard),
      };
    },
  });
  try {
    await blocker.query('BEGIN');
    await blocker.query('SELECT space_id FROM membership_scopes WHERE space_id=$1 FOR UPDATE', [
      scope.spaceId,
    ]);
    const attempt = expect(
      repository.decideRequest({
        spaceId: scope.spaceId,
        requesterId: scope.requester,
        actorId: owner2,
        decision: 'approve',
      }),
    ).rejects.toMatchObject({ statusCode: 403 });
    await reachedLock;
    await blocker.query(
      `UPDATE memberships SET role='member',data=data || '{"membershipRole":"member"}'::jsonb
       WHERE space_id=$1 AND user_id=$2`,
      [scope.spaceId, owner2],
    );
    await blocker.query('COMMIT');
    await attempt;
  } finally {
    await blocker.query('ROLLBACK');
    blocker.release();
  }
  expect((await pending(scope)).rowCount).toBe(1);
  expect(await platform.membership.get(scope.spaceId, scope.requester)).toBeNull();
  const removing = await platform.membership.beginUserDeletion({
    userId: scope.requester,
    actorId: scope.owner,
  });
  await pool.query(
    `UPDATE platform_users SET deletion=deletion || '{"state":"removing"}'::jsonb WHERE user_id=$1`,
    [scope.requester],
  );
  await expect(decide(scope)).rejects.toMatchObject({ code: 'USER_DELETING' });
  expect((await pending(scope)).rowCount).toBe(0);
  await expect(request(scope)).rejects.toMatchObject({ code: 'USER_DELETING' });
  expect(
    await platform.membership.cancelUserDeletion({
      userId: scope.requester,
      operationId: removing.operationId,
    }),
  ).toEqual({ cancelled: false });
  expect((await platform.membership.getUserDeletion(scope.requester)).state).toBe('removing');
  await pool.query('UPDATE platform_users SET deletion=NULL WHERE user_id=$1', [scope.requester]);
});

it('pages owner-only requests with scope-bound cursors', async () => {
  const scope = await setup();
  for (let index = 0; index < 51; index++) await request({ ...scope, requester: await user() });
  const page = await platform.membership.listRequests(scope.spaceId, scope.owner);
  expect(page.items).toHaveLength(50);
  const next = await platform.membership.listRequests(scope.spaceId, scope.owner, page.nextToken);
  expect(next.items).toHaveLength(1);
  expect(next.nextToken).toBeNull();
  expect(new Set([...page.items, ...next.items].map((item) => item.userId)).size).toBe(51);
  const other = await setup();
  await expect(
    platform.membership.listRequests(other.spaceId, other.owner, page.nextToken),
  ).rejects.toMatchObject({ code: 'INVALID_CURSOR' });
});

it('returns the complete directory at its record limit and refuses larger stored results', async () => {
  const name = `directory_${randomUUID().replaceAll('-', '')}`;
  await pool.query(`CREATE DATABASE "${name}"`);
  const url = new URL(process.env.PLATFORM_TEST_DATABASE);
  url.pathname = `/${name}`;
  const isolated = createDatabase({ provider: 'local', connectionString: url.toString() });
  try {
    await migrateDatabase(isolated);
    await isolated.query(
      `INSERT INTO platform_users(user_id,issuer,subject) VALUES('owner','https://example.invalid','owner')`,
    );
    await isolated.query(
      `INSERT INTO knowledge_projects(project_id,data)
       SELECT 'space-'||n,jsonb_build_object('id','space-'||n,'name','Space '||n,'discoverable',true)
       FROM generate_series(1,5000) n`,
    );
    await isolated.query(
      'INSERT INTO membership_scopes(space_id) SELECT project_id FROM knowledge_projects',
    );
    await isolated.query(
      `INSERT INTO memberships(space_id,user_id,role,data)
       SELECT project_id,'owner','owner','{}'::jsonb FROM knowledge_projects`,
    );
    const repository = createPostgresMembershipRepository(isolated);
    const directory = await repository.listDiscoverableSpaces('owner');
    expect(directory).toHaveLength(5000);
    expect(new Set(directory.map((space) => space.id)).size).toBe(5000);
    await isolated.query(
      `INSERT INTO knowledge_projects(project_id,data)
       VALUES('one-too-many','{"id":"one-too-many","name":"Extra space","discoverable":true}'::jsonb)`,
    );
    await isolated.query("INSERT INTO membership_scopes(space_id) VALUES('one-too-many')");
    await isolated.query(
      "INSERT INTO memberships(space_id,user_id,role,data) VALUES('one-too-many','owner','owner','{}')",
    );
    await expect(repository.listDiscoverableSpaces('owner')).rejects.toMatchObject({
      code: 'DIRECTORY_RESULT_LIMIT',
    });
    await isolated.query(
      `UPDATE knowledge_projects SET data=data || '{"discoverable":false}'::jsonb WHERE project_id<>'space-1'`,
    );
    await isolated.query(
      `UPDATE knowledge_projects SET data=data || jsonb_build_object('description',repeat('x',4194305))
       WHERE project_id='space-1'`,
    );
    await expect(repository.listDiscoverableSpaces('owner')).rejects.toMatchObject({
      code: 'DIRECTORY_RESULT_LIMIT',
    });
  } finally {
    await isolated.end();
    await pool.query(`DROP DATABASE "${name}"`);
  }
});
