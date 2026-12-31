// Contracts shared by the request API, independent review worker and MCP tool.
import { z } from 'zod';

export const PR_REVIEW_TIMEOUT_MS = 30 * 60 * 1000;
export const PR_REVIEW_RESULT_MAX_BYTES = 128 * 1024;
export const PR_REVIEW_INPUT_MAX_BYTES = 128 * 1024;
export const PR_REVIEW_VERDICTS = ['satisfied', 'not-satisfied', 'inconclusive'];
export const PR_REVIEW_SEVERITIES = ['P0', 'P1', 'P2', 'P3'];
export const PR_REVIEW_SCOPE_FIELDS = [
  'reviewRepository',
  'reviewNumber',
  'reviewHeadSha',
  'reviewId',
  'reviewRevision',
];

export const prReviewResultShape = (schema) => ({
  summary: schema.string().trim().min(1).max(16000),
  verdict: schema.enum(PR_REVIEW_VERDICTS),
  findings: schema
    .array(
      schema
        .object({
          severity: schema.enum(PR_REVIEW_SEVERITIES),
          file: schema.string().min(1).max(2048),
          startLine: schema.number().int().positive(),
          endLine: schema.number().int().positive(),
          problem: schema.string().trim().min(1).max(16000),
          suggestedFix: schema.string().trim().min(1).max(16000),
          evidence: schema.string().trim().min(1).max(16000),
        })
        .strict(),
    )
    .max(100),
  checks: schema
    .array(
      schema
        .object({
          command: schema.string().trim().min(1).max(4000),
          outcome: schema.enum(['passed', 'failed', 'not-run']),
          evidence: schema.string().trim().min(1).max(8000),
        })
        .strict(),
    )
    .max(100),
});

export const prReviewResultSchema = z
  .object(prReviewResultShape(z))
  .strict()
  .superRefine((value, ctx) => {
    for (const [index, finding] of value.findings.entries()) {
      if (
        finding.endLine < finding.startLine ||
        finding.file.startsWith('/') ||
        finding.file.split(/[\\/]/).includes('..')
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['findings', index],
          message: 'Use a repository-relative file and an ordered line range',
        });
      }
    }
    if (Buffer.byteLength(JSON.stringify(value)) > PR_REVIEW_RESULT_MAX_BYTES) {
      ctx.addIssue({ code: 'custom', message: 'PR review result is too large' });
    }
  });

export const prReviewIdentity = (row) => ({
  executionId: row.executionId,
  projectId: row.projectId,
  repository: row.repository,
  number: row.number,
  headSha: row.headSha,
});

// These fields are signed by the control plane, never selected by a tool call.
export const prReviewScope = (row) => ({
  reviewRepository: row.repository,
  reviewNumber: row.number,
  reviewHeadSha: row.headSha,
  reviewId: row.reviewId,
  reviewRevision: row.revision,
});

export const reviewIdentityFromScope = (scope) => ({
  executionId: scope.executionId,
  projectId: scope.projectId,
  repository: scope.reviewRepository,
  number: scope.reviewNumber,
  headSha: scope.reviewHeadSha,
});

export const activePrReview = async (store, scope, now = Date.now()) => {
  const row = await store.getPrReview(reviewIdentityFromScope(scope));
  if (
    !row ||
    row.reviewId !== scope.reviewId ||
    row.revision !== scope.reviewRevision ||
    row.state !== 'RUNNING' ||
    row.executionId !== scope.executionId ||
    row.intentId !== scope.intentId ||
    row.projectId !== scope.projectId ||
    !Number.isFinite(Date.parse(row.deadlineAt)) ||
    Date.parse(row.deadlineAt) <= now
  ) {
    throw new Error('PR review attempt is no longer active');
  }
  return row;
};
