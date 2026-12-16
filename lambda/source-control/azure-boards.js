import { createDocument } from '@mixmark-io/domino';
import { transferTrackerAttachment } from '../shared/tracker-attachments.js';
import {
  azureBoardsProject,
  azureProjectUrl,
  isAzureGuid,
  parseAzureBoardsProject,
  verifyAzureBoards,
} from '../shared/git-providers/azure-boards-project.js';
import { azureJson, azureRows } from '../shared/git-providers/azure-devops.js';
import { ProviderError } from '../shared/git-providers/errors.js';
import { azureHtmlToMarkdown } from './azure-boards-markdown.js';

const LIST_FIELDS = [
  'System.TeamProject',
  'System.Title',
  'System.State',
  'System.WorkItemType',
  'System.CreatedBy',
  'System.CreatedDate',
  'System.ChangedDate',
  'System.Tags',
  'System.Parent',
];
const BODY_FIELDS = {
  'System.Description': null,
  'Microsoft.VSTS.Common.AcceptanceCriteria': 'Acceptance criteria',
  'Microsoft.VSTS.TCM.ReproSteps': 'Reproduction steps',
};
const COMMENT_VERSION = '7.1-preview.4';
const BATCH_SIZE = 200;
const CLOSED = new Set(['completed', 'removed']);
const error = (status, code, message) =>
  new ProviderError(status, message, { code, scope: 'operation' });

const number = (value) => {
  const id = /^\d{1,10}$/.test(String(value)) ? Number(value) : 0;
  if (id < 1 || id > 2_147_483_647) {
    throw error(400, 'INVALID_BOARDS_QUERY', 'Invalid Azure Boards work item ID');
  }
  return id;
};

const witRoot = (project) => `${azureProjectUrl(project)}/_apis/wit`;
const inProject = (item, project) =>
  item?.fields?.['System.TeamProject']?.toLowerCase() === project.projectName.toLowerCase();

const quote = (value) => `'${value.replaceAll("'", "''")}'`;
const bounded = (value, fallback, max) => {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? Math.min(n, max) : fallback;
};

const closedStates = (states) =>
  new Set(
    states.filter(({ category }) => CLOSED.has(category?.toLowerCase())).map(({ name }) => name),
  );

async function typeMetadata(ctx, project) {
  const types = azureRows(await azureJson(ctx, `${witRoot(project)}/workitemtypes`));
  return types.map(({ name, states, icon }) => {
    if (!Array.isArray(states)) {
      throw error(502, 'INVALID_BOARDS_RESPONSE', 'Azure DevOps returned no work item type states');
    }
    return { name, closed: closedStates(states), iconUrl: icon?.url || null };
  });
}

function stateFilter(types, state) {
  if (state === 'all') return null;
  const onlyClosed = state === 'closed';
  // WIQL has no unary NOT. Exclude terminal states by type, since two
  // types can use the same state name for different categories.
  const clauses = types
    .filter(({ closed }) => closed.size)
    .map(({ name, closed }) => {
      const condition = onlyClosed ? '= ' : '<> ';
      const stateCondition = onlyClosed ? 'AND [System.State] IN' : 'OR [System.State] NOT IN';
      return `([System.WorkItemType] ${condition}${quote(name)} ${stateCondition} (${[...closed].map(quote).join(', ')}))`;
    });
  if (!clauses.length) return onlyClosed ? '[System.Id] = 0' : null;
  return `(${clauses.join(onlyClosed ? ' OR ' : ' AND ')})`;
}

function wiql(options, types) {
  const conditions = ['[System.TeamProject] = @project'];
  const state = stateFilter(types, options.state ?? 'open');
  if (state) conditions.push(state);
  if (options.type) {
    const names = new Set(options.type.split(',').map((name) => name.trim()));
    const selected = types.filter(({ name }) => names.has(name)).map(({ name }) => quote(name));
    conditions.push(
      selected.length ? `[System.WorkItemType] IN (${selected.join(', ')})` : '[System.Id] = 0',
    );
  }
  if (options.parent) conditions.push(`[System.Parent] = ${number(options.parent)}`);
  if (options.pageToken) conditions.push(`[System.Id] < ${number(options.pageToken)}`);
  const term = options.q
    ?.trim()
    .slice(0, 200)
    .replace(/[\p{Cc}]/gu, '');
  if (term) {
    const title = `[System.Title] CONTAINS ${quote(term)}`;
    const id = /^#?\d{1,10}$/.test(term) ? Number(term.replace(/^#/, '')) : 0;
    conditions.push(id > 0 && id <= 2_147_483_647 ? `([System.Id] = ${id} OR ${title})` : title);
  }
  return `SELECT [System.Id] FROM WorkItems WHERE ${conditions.join(' AND ')} ORDER BY [System.Id] DESC`;
}

async function workItems(ctx, project, ids, expandRelations = false) {
  if (!ids.length) return new Map();
  const response = await azureJson(ctx, `${witRoot(project)}/workitemsbatch`, {
    method: 'POST',
    body: {
      ids,
      errorPolicy: 'omit',
      // Azure rejects field selection together with relation expansion.
      ...(expandRelations ? { $expand: 'Relations' } : { fields: LIST_FIELDS }),
    },
  });
  return new Map(
    azureRows(response)
      .filter((item) => inProject(item, project))
      .map((item) => [item.id, item]),
  );
}

const parentFor = ({ id, fields }) => ({
  resourceId: String(id),
  title: fields['System.Title'],
  entityType: fields['System.WorkItemType'],
});
const authorFor = (identity) => ({
  handle: identity?.displayName || 'Unknown',
});
const bodyFor = (fields, project) => {
  const imageFilename = (src) => inlineAttachment(src, project)?.filename;
  return (
    Object.entries(BODY_FIELDS)
      .flatMap(([field, heading]) => {
        const content = azureHtmlToMarkdown(fields[field], imageFilename);
        if (!content) return [];
        return [heading ? `## ${heading}\n\n${content}` : content];
      })
      .join('\n\n') || null
  );
};

function mapIssue(item, project, closed, parents, body = null) {
  const fields = item.fields;
  const parent = parents.get(fields['System.Parent']);
  return {
    ...parentFor(item),
    externalProjectId: project.projectId,
    resourceType: 'issue',
    resourceUrl: `${azureProjectUrl(project)}/_workitems/edit/${item.id}`,
    body,
    state: closed?.has(fields['System.State']) ? 'closed' : 'open',
    labels: (fields['System.Tags'] || '')
      .split(';')
      .map((tag) => tag.trim())
      .filter(Boolean)
      .map((name) => ({ name })),
    author: authorFor(fields['System.CreatedBy']),
    createdAt: fields['System.CreatedDate'],
    updatedAt: fields['System.ChangedDate'],
    parent: parent ? parentFor(parent) : null,
  };
}

async function listIssues(ctx, project, options) {
  const perPage = bounded(options.perPage, 30, BATCH_SIZE);
  const page = bounded(options.page, 1, Number.MAX_SAFE_INTEGER);
  if (page > 1 && !options.pageToken) {
    throw error(
      400,
      'INVALID_BOARDS_QUERY',
      'Azure Boards requires a continuation token after page one',
    );
  }
  const types = await typeMetadata(ctx, project);
  const { workItems: refs } = await azureJson(ctx, `${witRoot(project)}/wiql`, {
    method: 'POST',
    query: { $top: perPage + 1 },
    body: { query: wiql(options, types) },
  });
  const ids = refs.slice(0, perPage).map(({ id }) => id);
  const items = await workItems(ctx, project, ids, true);
  const parents = await workItems(ctx, project, [
    ...new Set(
      [...items.values()]
        .map(({ fields }) => fields['System.Parent'])
        .filter((id) => id > 0 && !items.has(id)),
    ),
  ]);
  const parentLookup = new Map([...items, ...parents]);
  const byType = new Map(types.map((type) => [type.name, type]));
  const hasNext = refs.length > perPage;
  return {
    items: ids
      .filter((id) => items.has(id))
      .map((id) => {
        const item = items.get(id);
        const type = byType.get(item.fields['System.WorkItemType']);
        return {
          ...mapIssue(item, project, type?.closed, parentLookup),
          entityIconUrl: type?.iconUrl ?? null,
          // Parent and related-item links do not make this item expandable.
          hasChildren: (item.relations ?? []).some(
            ({ rel }) => rel === 'System.LinkTypes.Hierarchy-Forward',
          ),
        };
      }),
    page,
    perPage,
    hasNext,
    hasPrev: page > 1,
    totalCount: null,
    nextPageToken: hasNext ? String(ids.at(-1)) : null,
    ...(options.withTypes && {
      issueTypes: types.map(({ name, iconUrl }) => ({
        name,
        iconUrl,
        hierarchyLevel: 0,
        subtask: false,
      })),
    }),
  };
}

async function requireIssue(ctx, project, id, query) {
  const item = await azureJson(ctx, `${witRoot(project)}/workitems/${id}`, {
    query,
  });
  // Work item IDs are organization-wide. The project URL alone does not scope
  // the read or authorize a comment or attachment operation on this ID.
  if (!inProject(item, project)) {
    throw error(404, 'BOARDS_WORK_ITEM_NOT_FOUND', 'Work item was not found in the bound project');
  }
  return item;
}

async function getIssue(ctx, project, { number: value }) {
  const item = await requireIssue(ctx, project, number(value), {
    fields: [...LIST_FIELDS, ...Object.keys(BODY_FIELDS)].join(','),
  });
  const { fields } = item;
  const type = encodeURIComponent(fields['System.WorkItemType']);
  // The full type list also includes field definitions. Fetch just this type's states.
  const [states, parents] = await Promise.all([
    azureJson(ctx, `${witRoot(project)}/workitemtypes/${type}/states`),
    workItems(ctx, project, fields['System.Parent'] ? [fields['System.Parent']] : []),
  ]);
  return mapIssue(
    item,
    project,
    closedStates(azureRows(states)),
    parents,
    bodyFor(fields, project),
  );
}

function mapComment(comment) {
  const text = comment.text ?? '';
  const format = String(comment.format ?? '').toLowerCase();
  // The preview GET can omit the format. Preserve raw Markdown from comments
  // we post so the synchronizer recognizes a previously sent delivery body.
  const html = format === 'html' || (!format && /<\/?[a-z][^>]*>/i.test(text));
  return {
    id: String(comment.id ?? comment.commentId),
    author: authorFor(comment.createdBy),
    body: html ? azureHtmlToMarkdown(text) : text,
    createdAt: comment.createdDate,
    updatedAt: comment.modifiedDate ?? comment.createdDate,
  };
}

async function listIssueComments(ctx, project, args) {
  const id = number(args.number);
  await requireIssue(ctx, project, id, { fields: 'System.TeamProject' });
  const comments = [];
  const seen = new Set();
  let token = args.pageToken;
  do {
    const data = await azureJson(ctx, `${witRoot(project)}/workItems/${id}/comments`, {
      query: {
        'api-version': COMMENT_VERSION,
        $top: 100,
        order: 'asc',
        ...(token && { continuationToken: token }),
      },
    });
    comments.push(...data.comments.map(mapComment));
    token = data.continuationToken || null;
    if (args.page) {
      return {
        comments,
        nextPage: token ? args.page + 1 : null,
        nextPageToken: token,
      };
    }
    if (token && seen.has(token)) {
      throw error(
        502,
        'INVALID_BOARDS_RESPONSE',
        'Repeated Azure Boards comments continuation token',
      );
    }
    seen.add(token);
  } while (token);
  return comments;
}

async function addIssueComment(ctx, project, args) {
  const id = number(args.number);
  await requireIssue(ctx, project, id, { fields: 'System.TeamProject' });
  return mapComment(
    await azureJson(ctx, `${witRoot(project)}/workItems/${id}/comments`, {
      method: 'POST',
      query: { 'api-version': COMMENT_VERSION, format: 'markdown' },
      body: { text: args.body },
    }),
  );
}

function inlineAttachment(src, project) {
  try {
    const url = new URL(src);
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
    const path = url.pathname.match(/^\/(.+)\/_apis\/wit\/attachments\/([^/]+)$/i);
    if (!path || !isAzureGuid(path[2])) return null;

    const scope = decodeURIComponent(path[1]).toLowerCase();
    const projectNames = [project.projectId, project.projectName.toLowerCase()];
    const matchesProject =
      (url.hostname === 'dev.azure.com' &&
        projectNames.some((name) => scope === `${project.organization}/${name}`)) ||
      (url.hostname === `${project.organization}.visualstudio.com` && projectNames.includes(scope));
    if (!matchesProject) return null;

    const id = path[2].toLowerCase();
    return { id, filename: url.searchParams.get('fileName') || `image-${id}` };
  } catch {
    return null;
  }
}

async function issueAttachments(ctx, project, options) {
  const item = await requireIssue(ctx, project, number(options.number), {
    $expand: 'relations',
  });
  const attachments = new Map();
  const addAttachment = (id, filename) => {
    const key = id.toLowerCase();
    if (attachments.has(key)) return;
    attachments.set(key, {
      id,
      url: `${witRoot(project)}/attachments/${id}?api-version=7.1`,
      filename,
      commentId: null,
    });
  };
  for (const relation of item.relations || []) {
    if (relation.rel !== 'AttachedFile' || !relation.attributes?.name) continue;
    const id = relation.url?.split('/').at(-1)?.split('?')[0];
    if (!isAzureGuid(id)) continue;
    addAttachment(id, relation.attributes.name);
  }
  for (const field of Object.keys(BODY_FIELDS)) {
    const html = item.fields[field];
    if (typeof html !== 'string' || !html.trim()) continue;
    for (const image of createDocument(html).querySelectorAll('img[src]')) {
      const attachment = inlineAttachment(image.getAttribute('src'), project);
      if (attachment) addAttachment(attachment.id, attachment.filename);
    }
  }
  if (!options.attachmentId) return { attachments: [...attachments.values()] };
  const attachment = attachments.get(String(options.attachmentId).toLowerCase());
  if (!attachment)
    return {
      status: 'failed',
      reason: 'The attachment is no longer on the work item.',
    };
  const fetchImpl = ctx.fetchImpl ?? fetch;
  return transferTrackerAttachment({
    attachment,
    uploadUrl: options.uploadUrl,
    maxBytes: options.maxBytes,
    fetchImpl,
    request: ({ signal, redirect }) =>
      fetchImpl(attachment.url, {
        signal,
        redirect,
        headers: { Authorization: `Bearer ${ctx.token}` },
      }),
  });
}

const OPERATIONS = {
  'azure-boards-project': verifyAzureBoards,
  'list-issues': listIssues,
  'get-issue': getIssue,
  'list-issue-comments': listIssueComments,
  'add-issue-comment': addIssueComment,
  'issue-attachments': issueAttachments,
};
export const isAzureBoardsOperation = (operation) => Object.hasOwn(OPERATIONS, operation);

export async function operateAzureBoards(ctx, repository, operation, args) {
  if (operation !== 'azure-boards-project') parseAzureBoardsProject(args.projectKey);
  const project = await azureBoardsProject(ctx, repository, args.projectKey);
  try {
    return await OPERATIONS[operation](ctx, project, args);
  } catch (err) {
    if ([401, 403].includes(err.status) && !err.code) {
      // Permissions on Boards and Repos are independent.
      throw error(
        403,
        'BOARDS_ACCESS_DENIED',
        'The repository connection cannot access this work item operation',
      );
    }
    if (err.status === 404 && !err.code && operation !== 'azure-boards-project') {
      throw error(404, 'BOARDS_WORK_ITEM_NOT_FOUND', 'Azure Boards work item data was not found');
    }
    throw err;
  }
}
