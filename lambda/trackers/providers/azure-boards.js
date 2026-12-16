import { ProviderError } from './errors.js';

const invoke = (ctx, projectKey, operation, args = {}) => {
  if (typeof ctx?.sourceControl !== 'function') {
    throw new ProviderError(503, 'Project source control is not configured');
  }
  return ctx.sourceControl({ operation, args: { ...args, projectKey } });
};

export const provider = {
  id: 'azure-boards',
  listExternalProjects: async () => {
    throw new ProviderError(501, 'Azure Boards projects are discovered from attached repositories');
  },
  listIssues: (ctx, project, options) => invoke(ctx, project, 'list-issues', options),
  getIssue: (ctx, project, number) => invoke(ctx, project, 'get-issue', { number }),
  getIssueDiscussion: (ctx, project, number) =>
    invoke(ctx, project, 'list-issue-comments', { number }),
  getIssueDiscussionPage: (ctx, project, number, page, pageToken) =>
    invoke(ctx, project, 'list-issue-comments', { number, page, pageToken }),
  addIssueComment: (ctx, project, number, body) =>
    invoke(ctx, project, 'add-issue-comment', { number, body }),
  issueAttachments: (ctx, project, number, options) =>
    invoke(ctx, project, 'issue-attachments', { ...options, number }),
};
