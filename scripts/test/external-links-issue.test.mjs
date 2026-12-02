import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import {
  BOT,
  ISSUE_TYPE,
  LABELS,
  MAX_REPORT,
  TITLE,
  TRUNCATED,
  reportExternalLinks,
} from '../external-links-issue.mjs';

const context = {
  repo: { owner: 'acme', repo: 'docs' },
  serverUrl: 'https://github.example',
  runId: 42,
};
const runUrl = 'https://github.example/acme/docs/actions/runs/42';

let dir;
let reportPath;
before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'external-links-'));
  reportPath = join(dir, 'out.md');
  await writeFile(reportPath, '# Summary\n\n- [404] https://broken.example.invalid/page\n');
});
after(() => rm(dir, { recursive: true, force: true }));

function fakeGithub({ issues = [], rejectType = false } = {}) {
  const calls = { list: [], create: [], update: [], comment: [] };
  const listForRepo = async () => {};
  const github = {
    paginate: async (fn, params) => {
      assert.equal(fn, listForRepo);
      calls.list.push(params);
      return issues;
    },
    rest: {
      issues: {
        listForRepo,
        create: async (params) => {
          calls.create.push(params);
          if (rejectType && 'type' in params) {
            throw Object.assign(new Error('Validation Failed'), {
              status: 422,
              response: {
                data: {
                  message: 'Validation Failed',
                  errors: [{ resource: 'Issue', field: 'type', code: 'invalid' }],
                },
              },
            });
          }
          return { data: { number: 7 } };
        },
        update: async (params) => {
          calls.update.push(params);
          return { data: {} };
        },
        createComment: async (params) => {
          calls.comment.push(params);
          return { data: {} };
        },
      },
    },
  };
  return { github, calls };
}

const tracked = { number: 3, title: TITLE, user: { login: BOT } };

test('broken links with no open tracking issue create one with label and type', async () => {
  const { github, calls } = fakeGithub();
  const result = await reportExternalLinks({ github, context, exitCode: '2', reportPath });
  assert.deepEqual(result, { action: 'created', number: 7 });
  assert.deepEqual(calls.list, [{ owner: 'acme', repo: 'docs', state: 'open', per_page: 100 }]);
  assert.equal(calls.create.length, 1);
  const [created] = calls.create;
  assert.equal(created.title, TITLE);
  assert.deepEqual(created.labels, LABELS);
  assert.equal(created.type, ISSUE_TYPE);
  assert.match(created.body, new RegExp(`Last run: ${runUrl}`));
  assert.match(created.body, /https:\/\/broken\.example\.invalid\/page/);
  assert.equal(calls.update.length, 0);
});

test('an issue type rejected with 422 is retried once without the type', async () => {
  const { github, calls } = fakeGithub({ rejectType: true });
  const warnings = [];
  const result = await reportExternalLinks({
    github,
    context,
    exitCode: '2',
    reportPath,
    warn: (m) => warnings.push(m),
  });
  assert.deepEqual(result, { action: 'created', number: 7 });
  assert.equal(calls.create.length, 2);
  assert.equal(calls.create[0].type, ISSUE_TYPE);
  assert.equal('type' in calls.create[1], false);
  assert.deepEqual(calls.create[1].labels, LABELS);
  assert.equal(calls.create[1].body, calls.create[0].body);
  assert.equal(warnings.length, 1);
});

test('a 422 that names the type only in the message is retried without the type', async () => {
  const { github, calls } = fakeGithub();
  github.rest.issues.create = async (params) => {
    calls.create.push(params);
    if ('type' in params) {
      throw Object.assign(new Error('Validation Failed: {"field":"type","code":"invalid"}'), {
        status: 422,
      });
    }
    return { data: { number: 8 } };
  };
  const result = await reportExternalLinks({ github, context, exitCode: '2', reportPath });
  assert.deepEqual(result, { action: 'created', number: 8 });
  assert.equal(calls.create.length, 2);
});

test('a 422 listing another field is not retried even if the message says type', async () => {
  const { github, calls } = fakeGithub();
  github.rest.issues.create = async (params) => {
    calls.create.push(params);
    throw Object.assign(new Error('Validation Failed: label type is invalid'), {
      status: 422,
      response: { data: { errors: [{ resource: 'Label', field: 'name', code: 'invalid' }] } },
    });
  };
  await assert.rejects(
    reportExternalLinks({ github, context, exitCode: '2', reportPath }),
    /Validation Failed/,
  );
  assert.equal(calls.create.length, 1);
});

test('a 422 about another field is not retried', async () => {
  const { github, calls } = fakeGithub();
  github.rest.issues.create = async (params) => {
    calls.create.push(params);
    throw Object.assign(new Error('Validation Failed'), {
      status: 422,
      response: {
        data: {
          message: 'Validation Failed',
          errors: [{ resource: 'Label', field: 'name', code: 'invalid' }],
        },
      },
    });
  };
  await assert.rejects(
    reportExternalLinks({ github, context, exitCode: '2', reportPath }),
    /Validation Failed/,
  );
  assert.equal(calls.create.length, 1);
});

test('other create errors are not retried', async () => {
  const { github, calls } = fakeGithub();
  github.rest.issues.create = async (params) => {
    calls.create.push(params);
    throw Object.assign(new Error('Forbidden'), { status: 403 });
  };
  await assert.rejects(
    reportExternalLinks({ github, context, exitCode: '2', reportPath }),
    /Forbidden/,
  );
  assert.equal(calls.create.length, 1);
});

test('broken links with an open tracking issue update its body in place', async () => {
  const { github, calls } = fakeGithub({ issues: [tracked] });
  const result = await reportExternalLinks({ github, context, exitCode: '2', reportPath });
  assert.deepEqual(result, { action: 'updated', number: 3 });
  assert.equal(calls.create.length, 0);
  assert.equal(calls.update.length, 1);
  assert.equal(calls.update[0].issue_number, 3);
  assert.equal(calls.update[0].state, undefined);
  assert.match(calls.update[0].body, /broken\.example\.invalid/);
});

test('issues a person opened, other titles and pull requests are not reused', async () => {
  const { github, calls } = fakeGithub({
    issues: [
      { number: 10, title: TITLE, user: { login: 'someone' } },
      { number: 11, title: 'Another issue', user: { login: BOT } },
      { number: 12, title: TITLE, user: { login: BOT }, pull_request: {} },
    ],
  });
  const result = await reportExternalLinks({ github, context, exitCode: '2', reportPath });
  assert.equal(result.action, 'created');
  assert.equal(calls.update.length, 0);
});

test('a clean run comments on and closes the open tracking issue', async () => {
  const { github, calls } = fakeGithub({ issues: [tracked] });
  const result = await reportExternalLinks({
    github,
    context,
    exitCode: '0',
    reportPath: join(dir, 'missing.md'),
  });
  assert.deepEqual(result, { action: 'closed', number: 3 });
  assert.equal(calls.comment.length, 1);
  assert.equal(calls.comment[0].issue_number, 3);
  assert.match(calls.comment[0].body, new RegExp(runUrl));
  assert.deepEqual(calls.update, [
    { owner: 'acme', repo: 'docs', issue_number: 3, state: 'closed', state_reason: 'completed' },
  ]);
});

test('a clean run with no tracking issue changes nothing', async () => {
  const { github, calls } = fakeGithub();
  const result = await reportExternalLinks({
    github,
    context,
    exitCode: '0',
    reportPath: join(dir, 'missing.md'),
  });
  assert.deepEqual(result, { action: 'none' });
  assert.equal(calls.create.length + calls.update.length + calls.comment.length, 0);
});

test('a report over the limit is truncated below the issue body limit', async () => {
  const bigPath = join(dir, 'big.md');
  await writeFile(bigPath, `${'x'.repeat(MAX_REPORT)}TAIL-MARKER`);
  const { github, calls } = fakeGithub();
  await reportExternalLinks({ github, context, exitCode: '2', reportPath: bigPath });
  const { body } = calls.create[0];
  assert.ok(body.endsWith(TRUNCATED));
  assert.doesNotMatch(body, /TAIL-MARKER/);
  assert.ok(body.length <= 65536, `${body.length}`);
});

test('a report at the limit is kept whole', async () => {
  const exactPath = join(dir, 'exact.md');
  await writeFile(exactPath, 'y'.repeat(MAX_REPORT));
  const { github, calls } = fakeGithub();
  await reportExternalLinks({ github, context, exitCode: '2', reportPath: exactPath });
  assert.doesNotMatch(calls.create[0].body, /truncated/);
});

test('an unexpected exit code fails without touching issues', async () => {
  const { github, calls } = fakeGithub({ issues: [tracked] });
  await assert.rejects(
    reportExternalLinks({ github, context, exitCode: '1', reportPath }),
    /Unexpected lychee exit code: 1/,
  );
  assert.equal(calls.create.length + calls.update.length + calls.comment.length, 0);
});
