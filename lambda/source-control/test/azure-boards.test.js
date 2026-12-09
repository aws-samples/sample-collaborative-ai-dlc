import { afterEach, describe, expect, it, vi } from 'vitest';
import { Logger } from '@aws-lambda-powertools/logger';
import { bindingKeyFor, invalidationReasonForError } from '../../shared/source-control-bindings.js';
import { operateAzureBoards } from '../azure-boards.js';
import { azureHtmlToMarkdown } from '../azure-boards-markdown.js';
import { operateForProject } from '../index.js';

vi.mock('../../shared/source-control-credentials.js', () => ({
  resolveBindingCredential: async () => ({ token: 'test' }),
  verifyBindingCredential: vi.fn(),
}));

const projectId = '3995b4a0-f3f1-44fb-ae30-8eea17888710';
const repository = 'azure-devops:acme/Renamed/widgets';
const projectKey = `acme/${projectId}`;
const attachmentId = '3f03f6b0-bf46-4cdb-9780-3a55f34a84b9';
const project = { id: projectId, name: 'Renamed' };
const states = [
  { name: 'Shipped', category: 'Completed' },
  { name: 'Dropped', category: 'Removed' },
  { name: 'Ready', category: 'InProgress' },
];
const row = (id, fields = {}) => ({
  id,
  fields: {
    'System.TeamProject': project.name,
    'System.Title': `Work item ${id}`,
    'System.State': 'Ready',
    'System.WorkItemType': 'Bug',
    ...fields,
  },
});
const response = (body) => Response.json(body);

function harness(route, { onRefresh } = {}) {
  const fetchImpl = vi.fn((input, init) => {
    const url = new URL(input);
    if (url.pathname.endsWith('/_apis/git/repositories/widgets')) {
      return response({ project });
    }
    if (url.pathname.endsWith('/workitemsbatch')) {
      const body = JSON.parse(init.body);
      if (body.fields && body.$expand) {
        return Response.json(
          { message: 'The expand parameter can not be used with the fields parameter.' },
          { status: 400 },
        );
      }
    }
    return route(url, init);
  });
  const run = (operation, args = {}) =>
    operateAzureBoards({ token: 'mock-token', fetchImpl, onRefresh }, repository, operation, {
      projectKey,
      ...args,
    });
  return { run, fetchImpl };
}

describe('Azure Boards source-control operations', () => {
  it('uses project GUIDs for discovery and skips disabled Boards', async () => {
    const { run, fetchImpl } = harness((url, init) => {
      expect(url.pathname).toBe('/acme/_apis/FeatureManagement/FeatureStatesQuery');
      expect(JSON.parse(init.body)).toEqual({
        featureIds: ['ms.vss-work.agile'],
        scopeValues: { project: projectId },
      });
      return response({
        featureStates: { 'ms.vss-work.agile': { state: 'disabled' } },
      });
    });
    await expect(run('azure-boards-project')).rejects.toMatchObject({
      code: 'BOARDS_DISABLED',
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('discovers Boards when Feature Management returns 401 but work item types are readable', async () => {
    const onRefresh = vi.fn();
    const { run } = harness(
      (url) => {
        if (url.pathname.endsWith('/FeatureStatesQuery'))
          return new Response(null, { status: 401 });
        expect(url.pathname).toBe(`/acme/${projectId}/_apis/wit/workitemtypes`);
        return response({ value: [{ name: 'Bug' }] });
      },
      { onRefresh },
    );
    await expect(run('azure-boards-project')).resolves.toEqual({
      key: projectKey,
      name: 'acme/Renamed',
    });
    expect(onRefresh).not.toHaveBeenCalled();
  });

  it.each([401, 403])(
    'keeps the repo binding valid when Work Item Tracking returns %i',
    async (status) => {
      const { run } = harness((url) => {
        if (url.pathname.endsWith('/FeatureStatesQuery'))
          return new Response(null, { status: 401 });
        return new Response(null, { status });
      });
      for (const operation of ['azure-boards-project', 'list-issues']) {
        const denial = await run(operation).catch((error) => error);
        expect(denial).toMatchObject({ code: 'BOARDS_ACCESS_DENIED' });
        expect(invalidationReasonForError(denial)).toBeNull();
      }
    },
  );

  it('still invalidates a credential if the repository itself returns 401', async () => {
    const fetchImpl = vi.fn(() => new Response(null, { status: 401 }));
    const denial = await operateAzureBoards(
      { token: 'mock-token', fetchImpl },
      repository,
      'azure-boards-project',
      {},
    ).catch((error) => error);
    expect(invalidationReasonForError(denial)).toBe('provider_unauthorized');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('queries open children using one metadata request and preserves WIQL order', async () => {
    const bugIcon =
      'https://dev.azure.com/acme/_apis/wit/workItemIcons/icon_insect?color=CC293D&v=2';
    const epicIcon =
      'https://dev.azure.com/acme/_apis/wit/workItemIcons/icon_crown?color=FF7B00&v=2';
    const { run, fetchImpl } = harness((url, init) => {
      if (url.pathname.endsWith('/workitemtypes')) {
        return response({
          value: [
            { name: 'Bug', states, icon: { id: 'icon_insect', url: bugIcon } },
            {
              name: 'Epic',
              states: [{ name: 'Done', category: 'Completed' }],
              icon: { id: 'icon_crown', url: epicIcon },
            },
          ],
        });
      }
      expect(url.pathname).toContain(`/${projectId}/_apis/wit/`);
      if (url.pathname.endsWith('/wiql')) {
        expect(url.searchParams.get('$top')).toBe('3');
        expect(JSON.parse(init.body).query).toContain(
          "[System.WorkItemType] <> 'Bug' OR [System.State] NOT IN ('Shipped', 'Dropped')",
        );
        expect(JSON.parse(init.body).query).toContain(
          "[System.WorkItemType] <> 'Epic' OR [System.State] NOT IN ('Done')",
        );
        expect(JSON.parse(init.body).query).toContain(
          "[System.Parent] = 7 AND [System.Id] < 42 AND [System.Title] CONTAINS 'can''t start'",
        );
        return response({ workItems: [{ id: 41 }, { id: 38 }, { id: 35 }] });
      }
      expect(url.pathname).toMatch(/\/workitemsbatch$/);
      const { ids, fields, $expand: expand } = JSON.parse(init.body);
      if (ids.includes(7)) {
        expect(fields).toContain('System.Title');
        expect(expand).toBeUndefined();
        return response({ value: [row(7, { 'System.WorkItemType': 'Epic' })] });
      }
      expect(ids).toEqual([41, 38]);
      expect(expand).toBe('Relations');
      expect(fields).toBeUndefined();
      return response({
        value: [
          {
            ...row(38, { 'System.Parent': 7 }),
            relations: [
              { rel: 'System.LinkTypes.Hierarchy-Reverse' },
              { rel: 'System.LinkTypes.Related' },
            ],
          },
          {
            ...row(41, { 'System.Parent': 7 }),
            relations: [{ rel: 'System.LinkTypes.Hierarchy-Forward' }],
          },
        ],
      });
    });
    const result = await run('list-issues', {
      page: 2,
      pageToken: '42',
      parent: '7',
      perPage: 2,
      q: "can't start",
      withTypes: true,
    });
    expect(result).toMatchObject({
      items: [
        {
          resourceId: '41',
          parent: { resourceId: '7', entityType: 'Epic' },
          hasChildren: true,
          entityIconUrl: bugIcon,
        },
        {
          resourceId: '38',
          parent: { resourceId: '7' },
          hasChildren: false,
          entityIconUrl: bugIcon,
        },
      ],
      nextPageToken: '38',
      issueTypes: [
        { name: 'Bug', iconUrl: bugIcon },
        { name: 'Epic', iconUrl: epicIcon },
      ],
    });
    expect(fetchImpl).toHaveBeenCalledTimes(5);
  });

  it('uses each work item type icon and tolerates missing icon metadata', async () => {
    const iconUrl = 'https://dev.azure.com/acme/_apis/wit/workItemIcons/icon_star?color=009CCC&v=2';
    const { run, fetchImpl } = harness((url) => {
      if (url.pathname.endsWith('/workitemtypes')) {
        return response({
          value: [
            { name: 'Custom type', states, icon: { id: 'icon_star', url: iconUrl } },
            { name: 'Bug', states },
            { name: 'Task', states, icon: { id: 'icon_clipboard' } },
          ],
        });
      }
      if (url.pathname.endsWith('/wiql')) {
        return response({ workItems: [4, 3, 2, 1].map((id) => ({ id })) });
      }
      expect(url.pathname).toMatch(/\/workitemsbatch$/);
      return response({
        value: [
          row(1, { 'System.WorkItemType': 'Unknown type' }),
          row(2, { 'System.WorkItemType': 'Task' }),
          row(3),
          row(4, { 'System.WorkItemType': 'Custom type', 'System.State': 'Shipped' }),
        ],
      });
    });
    const result = await run('list-issues', { state: 'all' });
    expect(result.items).toMatchObject([
      { resourceId: '4', entityIconUrl: iconUrl, state: 'closed' },
      { resourceId: '3', entityIconUrl: null, state: 'open' },
      { resourceId: '2', entityIconUrl: null, state: 'open' },
      { resourceId: '1', entityIconUrl: null, state: 'open' },
    ]);
    expect(result.issueTypes).toBeUndefined();
    expect(fetchImpl).toHaveBeenCalledTimes(4);
  });

  it.each([undefined, []])(
    'recognizes leaves when Azure returns relations=%j',
    async (relations) => {
      const { run, fetchImpl } = harness((url, init) => {
        if (url.pathname.endsWith('/workitemtypes'))
          return response({ value: [{ name: 'Bug', states }] });
        if (url.pathname.endsWith('/wiql')) return response({ workItems: [{ id: 12 }] });
        expect(url.pathname).toMatch(/\/workitemsbatch$/);
        expect(JSON.parse(init.body).$expand).toBe('Relations');
        return response({ value: [{ ...row(12), relations }] });
      });
      const result = await run('list-issues');
      expect(result.items[0].hasChildren).toBe(false);
      expect(fetchImpl).toHaveBeenCalledTimes(4);
    },
  );

  it('imports the three HTML fields and recognizes a custom completed state', async () => {
    const { run } = harness((url) => {
      if (url.pathname.endsWith('/workitemtypes/Bug/states')) {
        return response({ value: states });
      }
      expect(url.pathname).toBe(`/acme/${projectId}/_apis/wit/workitems/12`);
      return response(
        row(12, {
          'System.State': 'Shipped',
          'System.Description':
            '<p><strong>Fix</strong> the queue</p><p>Retry if count &lt; 3 &amp; capacity &gt; 0.</p>',
          'Microsoft.VSTS.Common.AcceptanceCriteria': '<ul><li>Preserve retries</li></ul>',
          'Microsoft.VSTS.TCM.ReproSteps': '<p>Restart the worker.</p>',
        }),
      );
    });
    const issue = await run('get-issue', { number: 12 });
    expect(issue).toMatchObject({
      state: 'closed',
      externalProjectId: projectId,
    });
    expect(issue.body).toMatch(
      /\*\*Fix\*\* the queue[\s\S]+## Acceptance criteria[\s\S]+Preserve retries[\s\S]+## Reproduction steps[\s\S]+Restart the worker/,
    );
    expect(issue.body).toContain('Retry if count < 3 & capacity > 0.');
  });

  it('checks the item project before reading comments or writing through a delegated connection', async () => {
    const { run, fetchImpl } = harness(() =>
      response(row(12, { 'System.TeamProject': 'Another project' })),
    );
    await expect(run('add-issue-comment', { number: 12, body: 'Delivery' })).rejects.toMatchObject({
      status: 404,
      code: 'BOARDS_WORK_ITEM_NOT_FOUND',
    });
    expect(fetchImpl.mock.calls.every(([, init]) => init.method === 'GET')).toBe(true);
    await expect(
      run('get-issue', { number: 12, projectKey: `another/${projectId}` }),
    ).rejects.toMatchObject({
      code: 'BOARDS_PROJECT_MISMATCH',
    });
  });

  it('reads paginated preview comments and writes Markdown suitable for delivery deduplication', async () => {
    const { run } = harness((url, init) => {
      if (!url.pathname.endsWith('/comments')) return response(row(12));
      expect(url.searchParams.get('api-version')).toBe('7.1-preview.4');
      if (init.method === 'POST') {
        expect(url.searchParams.get('format')).toBe('markdown');
        return response({
          id: 4,
          format: 'markdown',
          ...JSON.parse(init.body),
        });
      }
      if (url.searchParams.get('continuationToken') === 'opaque+cursor') {
        return response({ comments: [{ commentId: 3, text: '**second**' }] });
      }
      return response({
        comments: [{ id: 2, text: '<strong>first</strong>', format: 'html' }],
        continuationToken: 'opaque+cursor',
      });
    });
    await expect(run('list-issue-comments', { number: 12, page: 1 })).resolves.toMatchObject({
      comments: [{ body: '**first**' }],
      nextPage: 2,
      nextPageToken: 'opaque+cursor',
    });
    await expect(run('list-issue-comments', { number: 12 })).resolves.toMatchObject([
      { body: '**first**' },
      { id: '3', body: '**second**' },
    ]);
    await expect(
      run('add-issue-comment', {
        number: 12,
        body: '[Delivery](https://example.com)',
      }),
    ).resolves.toMatchObject({
      id: '4',
      body: '[Delivery](https://example.com)',
    });
  });

  it('transfers files from attachment relations through the existing bounded upload path', async () => {
    const uploadUrl = 'https://intent-storage.example/presigned';
    const { run } = harness((url, init) => {
      if (url.pathname.endsWith('/workitems/12')) {
        expect(url.searchParams.get('$expand')).toBe('relations');
        return response({
          ...row(12),
          relations: [
            {
              rel: 'AttachedFile',
              attributes: { name: 'brief.txt' },
              url: `https://dev.azure.com/acme/_apis/wit/attachments/${attachmentId}`,
            },
            {
              rel: 'Hyperlink',
              attributes: { name: 'External' },
              url: 'https://example.com/tracker',
            },
          ],
        });
      }
      if (url.href === uploadUrl) {
        expect(init.method).toBe('PUT');
        expect(init.headers.Authorization).toBeUndefined();
        return new Response('', { headers: { 'x-amz-version-id': 'v1' } });
      }
      expect(url.origin).toBe('https://dev.azure.com');
      expect(url.pathname).toBe(`/acme/${projectId}/_apis/wit/attachments/${attachmentId}`);
      expect(init.headers.Authorization).toBe('Bearer mock-token');
      return new Response('brief', {
        headers: { 'content-type': 'text/plain' },
      });
    });
    await expect(run('issue-attachments', { number: 12 })).resolves.toMatchObject({
      attachments: [{ id: attachmentId, filename: 'brief.txt' }],
    });
    await expect(
      run('issue-attachments', {
        number: 12,
        attachmentId,
        uploadUrl,
        maxBytes: 4,
      }),
    ).resolves.toMatchObject({ status: 'skipped' });
    await expect(
      run('issue-attachments', {
        number: 12,
        attachmentId,
        uploadUrl,
        maxBytes: 5,
      }),
    ).resolves.toMatchObject({
      status: 'downloaded',
      size: 5,
      versionId: 'v1',
    });
  });

  it('names pasted images in the issue text and imports them once across all three fields', async () => {
    const screenshotId = '18e19655-39d9-43cb-bd97-39eda383b51f';
    const acceptanceId = '9d68e663-5978-4046-9aad-bdb905bea6a1';
    const reproId = '2b94b4cd-e915-4e9a-976b-711aab83e61d';
    const attachmentRoot = `https://dev.azure.com/acme/${projectId}/_apis/wit/attachments`;
    const uploadUrl = 'https://intent-storage.example/presigned';
    const { run } = harness((url, init) => {
      if (url.pathname.endsWith('/workitems/12')) {
        return response({
          ...row(12, {
            'System.Description': `<ul><li><img alt=Image src="${attachmentRoot}/${screenshotId}?download=true&amp;fileName=Board%20%26%20sensor.png"></li></ul><p><img src="https://example.org/architecture.png?fileName=external.png" alt="Architecture diagram"></p>`,
            'Microsoft.VSTS.Common.AcceptanceCriteria': `<img src=https://acme.visualstudio.com/${projectId}/_apis/wit/attachments/${acceptanceId}?fileName=acceptance.png alt=Image>`,
            'Microsoft.VSTS.TCM.ReproSteps': `<img src='https://dev.azure.com/acme/Renamed/_apis/wit/attachments/${reproId}?fileName=repro.png'><img src="${attachmentRoot}/${attachmentId.toUpperCase()}?fileName=duplicate.png">`,
          }),
          relations: [
            {
              rel: 'AttachedFile',
              attributes: { name: 'original.png' },
              url: `${attachmentRoot}/${attachmentId}`,
            },
          ],
        });
      }
      if (url.pathname.endsWith('/workitemtypes/Bug/states')) return response({ value: states });
      if (url.href === uploadUrl) {
        expect(init.method).toBe('PUT');
        expect(init.headers).toEqual({ 'Content-Type': 'image/png' });
        return new Response('', { headers: { 'x-amz-version-id': 'v1' } });
      }
      expect(url.href).toBe(`${attachmentRoot}/${screenshotId}?api-version=7.1`);
      expect(init.redirect).toBe('manual');
      expect(init.headers.Authorization).toBe('Bearer mock-token');
      return new Response('png bytes', { headers: { 'content-type': 'image/png' } });
    });

    const issue = await run('get-issue', { number: 12 });
    expect(issue.body).toMatch(/^- +Board & sensor\.png\n\nArchitecture diagram/m);
    expect(issue.body).toContain('## Acceptance criteria\n\nacceptance.png');
    expect(issue.body).toContain('## Reproduction steps\n\nrepro.png');

    await expect(run('issue-attachments', { number: 12 })).resolves.toMatchObject({
      attachments: [
        { id: attachmentId, filename: 'original.png' },
        { id: screenshotId, filename: 'Board & sensor.png' },
        { id: acceptanceId, filename: 'acceptance.png' },
        { id: reproId, filename: 'repro.png' },
      ],
    });
    await expect(
      run('issue-attachments', { number: 12, attachmentId: screenshotId, uploadUrl, maxBytes: 20 }),
    ).resolves.toMatchObject({
      status: 'downloaded',
      filename: 'Board & sensor.png',
      versionId: 'v1',
    });
  });

  it('does not download images hosted outside the bound Azure project', async () => {
    const path = `/_apis/wit/attachments/${attachmentId}?fileName=image.png`;
    const sources = [
      `https://example.org/acme/${projectId}${path}`,
      `https://dev.azure.com/other/${projectId}${path}`,
      `https://dev.azure.com/acme/Other${path}`,
      `https://other.visualstudio.com/${projectId}${path}`,
      `http://dev.azure.com/acme/${projectId}${path}`,
    ];
    const { run, fetchImpl } = harness((url) => {
      expect(url.pathname).toBe(`/acme/${projectId}/_apis/wit/workitems/12`);
      return response(
        row(12, {
          'System.Description': sources.map((src) => `<img src="${src}" alt="Image">`).join(''),
        }),
      );
    });

    await expect(run('issue-attachments', { number: 12 })).resolves.toEqual({ attachments: [] });
    await expect(run('issue-attachments', { number: 12, attachmentId })).resolves.toMatchObject({
      status: 'failed',
    });
    expect(fetchImpl).toHaveBeenCalledTimes(4);
  });
});

describe('Azure Boards project routing', () => {
  const otherProject = { id: '923877cf-c1e8-4ec0-98cd-2a0252c059ce', name: 'Other' };
  const otherRepo = 'azure-devops:acme/Other/other';

  function routeProjects(repoIds, { unboundRepo } = {}) {
    const repos = repoIds.map((repo) => ({ repo, provider: 'azure-devops' }));
    const bindings = new Map(
      repos
        .filter(({ repo }) => repo !== unboundRepo)
        .map((repo) => [bindingKeyFor(repo.provider, repo.repo), { ...repo, status: 'active' }]),
    );
    const ddbClient = {
      send: async ({ input }) => ({ Item: bindings.get(input.Key?.bindingKey) }),
    };
    return (operation, args, repo) =>
      operateForProject(
        { projectId: 'space', provider: 'azure-devops', operation, args, repo, ddbClient },
        repos,
      );
  }

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('skips repositories in another project without logging a failed operation', async () => {
    const run = routeProjects([otherRepo, repository]);
    const logError = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
    const fetchImpl = vi.fn((input) => {
      const { pathname } = new URL(input);
      if (pathname.endsWith('/repositories/other')) return response({ project: otherProject });
      if (pathname.endsWith('/repositories/widgets')) return response({ project });
      if (pathname.endsWith('/workitemtypes'))
        return response({ value: [{ name: 'Bug', states }] });
      expect(pathname).toBe(`/acme/${projectId}/_apis/wit/wiql`);
      return response({ workItems: [] });
    });
    vi.stubGlobal('fetch', fetchImpl);

    await expect(run('list-issues', { projectKey })).resolves.toMatchObject({ items: [] });
    expect(fetchImpl).toHaveBeenCalledTimes(4);
    expect(logError).not.toHaveBeenCalled();

    await expect(run('list-issues', { projectKey }, otherRepo)).rejects.toMatchObject({
      code: 'BOARDS_PROJECT_MISMATCH',
    });
    expect(logError).toHaveBeenCalledExactlyOnceWith(
      'provider operation failed',
      expect.objectContaining({ code: 'BOARDS_PROJECT_MISMATCH' }),
    );
  });

  it.each([401, 403, 404])(
    'skips an unbound repo and a repository returning %i, and preserves the Boards denial',
    async (status) => {
      const unboundRepo = 'azure-devops:acme/Renamed/unbound';
      const restrictedRepo = 'azure-devops:acme/Renamed/restricted';
      vi.stubGlobal('fetch', (input) => {
        const { pathname } = new URL(input);
        if (pathname.endsWith('/repositories/restricted')) return new Response(null, { status });
        if (pathname.endsWith('/repositories/widgets')) return response({ project });
        if (pathname.endsWith('/repositories/other')) return response({ project: otherProject });
        expect(pathname).toBe(`/acme/${projectId}/_apis/wit/workitemtypes`);
        return new Response(null, { status: 403 });
      });

      const run = routeProjects([unboundRepo, restrictedRepo, repository, otherRepo], {
        unboundRepo,
      });
      await expect(run('list-issues', { projectKey })).rejects.toMatchObject({
        code: 'BOARDS_ACCESS_DENIED',
        status: 403,
      });
      const runWithoutMatchingRepo = routeProjects([unboundRepo, restrictedRepo, otherRepo], {
        unboundRepo,
      });
      await expect(runWithoutMatchingRepo('list-issues', { projectKey })).rejects.toMatchObject({
        code: 'BOARDS_PROJECT_MISMATCH',
        message: 'No attached repository can access this Boards project',
      });
    },
  );

  it('lists each accessible Boards project once and rejects an explicit add for disabled Boards', async () => {
    const deniedProject = { id: '9a0924ee-e0fc-494f-9e69-cc7784a316b9', name: 'Denied' };
    const repos = [
      'azure-devops:acme/Denied/denied',
      repository,
      otherRepo,
      'azure-devops:acme/Renamed/second',
    ];
    const projectsByRepo = {
      denied: deniedProject,
      widgets: project,
      other: otherProject,
      second: project,
    };
    vi.stubGlobal('fetch', (input, init) => {
      const { pathname } = new URL(input);
      const repoName = pathname.match(/\/repositories\/([^/]+)$/)?.[1];
      if (repoName) return response({ project: projectsByRepo[repoName] });
      if (pathname.endsWith('/FeatureStatesQuery')) {
        const { scopeValues } = JSON.parse(init.body);
        const state = scopeValues.project === otherProject.id ? 'disabled' : 'enabled';
        return response({ featureStates: { 'ms.vss-work.agile': { state } } });
      }
      if (pathname === `/acme/${deniedProject.id}/_apis/wit/workitemtypes`) {
        return new Response(null, { status: 403 });
      }
      expect(pathname).toBe(`/acme/${projectId}/_apis/wit/workitemtypes`);
      return response({ value: [{ name: 'Bug' }] });
    });
    const run = routeProjects(repos);

    await expect(run('list-azure-boards-projects')).resolves.toEqual([
      { key: projectKey, name: 'acme/Renamed' },
    ]);
    await expect(
      run('azure-boards-project', { projectKey: `acme/${otherProject.id}` }),
    ).rejects.toMatchObject({ code: 'BOARDS_DISABLED', status: 409 });
  });
});

it('keeps readable formatting while dropping active HTML and unsafe link destinations', () => {
  expect(
    azureHtmlToMarkdown(
      '<p><a href="javascript:void(0)">Text</a> &lt;b&gt; &#38; ' +
        '<a href="https://example.com/a(b)">Docs</a><img src="https://example.com/pixel" alt="Diagram"></p>' +
        '<script>hidden</script><iframe>hidden</iframe>',
    ),
  ).toBe('Text <b> & [Docs](<https://example.com/a(b)>)Diagram');
});
