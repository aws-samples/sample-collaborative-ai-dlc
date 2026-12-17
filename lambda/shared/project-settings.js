import {
  PROJECT_PR_STRATEGIES,
  DEFAULT_PR_STRATEGY,
  normalizeProjectPrStrategy,
} from './pr-strategy.js';
import { PROJECT_LANE_SYNC_POLICIES, normalizeProjectLaneSyncPolicy } from './lane-sync-policy.js';

export const DEFAULT_V2_WORKFLOW_ID = 'aidlc-v2';
export const DEFAULT_PARK_RELEASE_SECONDS = 300;
export const MAX_PARK_RELEASE_SECONDS = 900;
export const DEFAULT_MAX_PARALLEL_UNITS = 0;
export const MAX_MAX_PARALLEL_UNITS = 64;
export const DEFAULT_PROJECT_PR_STRATEGY = 'default';
export const STAGE_SKIPPING_OVERRIDES = ['default', 'enabled', 'disabled'];
export const DEFAULT_STAGE_SKIPPING = 'default';
export const MAX_DESCRIPTION_LENGTH = 500;

export const normalizeLaneSyncPolicy = (raw) => {
  const value = normalizeProjectLaneSyncPolicy(raw);
  return value
    ? { valid: true, value }
    : {
        valid: false,
        error: `laneSyncPolicy must be one of: ${PROJECT_LANE_SYNC_POLICIES.join(', ')}`,
      };
};
export const normalizeParkReleaseSeconds = (raw) => {
  if (raw === undefined || raw === null || raw === '')
    return { valid: true, value: DEFAULT_PARK_RELEASE_SECONDS };
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > MAX_PARK_RELEASE_SECONDS)
    return {
      valid: false,
      error: `parkReleaseSeconds must be an integer between 0 and ${MAX_PARK_RELEASE_SECONDS}`,
    };
  return { valid: true, value: n };
};
export const normalizeMaxParallelUnits = (raw) => {
  if (raw === undefined || raw === null || raw === '')
    return { valid: true, value: DEFAULT_MAX_PARALLEL_UNITS };
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > MAX_MAX_PARALLEL_UNITS)
    return {
      valid: false,
      error: `maxParallelUnits must be an integer between 0 (unbounded) and ${MAX_MAX_PARALLEL_UNITS}`,
    };
  return { valid: true, value: n };
};
export const normalizePrStrategy = (raw, { legacyDefault = false } = {}) => {
  if (raw === undefined || raw === null || raw === '')
    return {
      valid: true,
      value: legacyDefault ? DEFAULT_PR_STRATEGY : DEFAULT_PROJECT_PR_STRATEGY,
    };
  const value = normalizeProjectPrStrategy(raw);
  return value
    ? { valid: true, value }
    : {
        valid: false,
        error: `prStrategy must be one of: ${PROJECT_PR_STRATEGIES.join(', ')}`,
      };
};
export const normalizeStageSkipping = (raw) => {
  if (raw === undefined || raw === null || raw === '')
    return { valid: true, value: DEFAULT_STAGE_SKIPPING };
  if (!STAGE_SKIPPING_OVERRIDES.includes(raw))
    return {
      valid: false,
      error: `stageSkipping must be one of: ${STAGE_SKIPPING_OVERRIDES.join(', ')}`,
    };
  return { valid: true, value: raw };
};
export const normalizeDirectoryInput = (data) => {
  const value = {};
  if (data.discoverable !== undefined) {
    if (typeof data.discoverable !== 'boolean')
      return { valid: false, error: 'discoverable must be a boolean' };
    value.discoverable = data.discoverable;
  }
  if (data.description !== undefined) {
    if (typeof data.description !== 'string')
      return { valid: false, error: 'description must be a string' };
    value.description = data.description.trim();
    if (value.description.length > MAX_DESCRIPTION_LENGTH)
      return {
        valid: false,
        error: `description must be at most ${MAX_DESCRIPTION_LENGTH} characters`,
      };
  }
  return { valid: true, value };
};
const ALLOWED_REPO_ROLES = new Set([
  'primary',
  'secondary',
  'frontend',
  'backend',
  'api',
  'infra',
  'shared',
  'docs',
  'unknown',
]);
const ALLOWED_PROVIDERS = new Set(['github', 'gitlab', 'bitbucket', 'azure-devops', 'codecommit']);
export const validateRepoRoleAndProvider = ({ role, provider }) => {
  if (role && !ALLOWED_REPO_ROLES.has(role))
    return `Invalid role "${role}". Allowed: ${[...ALLOWED_REPO_ROLES].join(', ')}`;
  if (provider && !ALLOWED_PROVIDERS.has(provider))
    return `Invalid provider "${provider}". Allowed: ${[...ALLOWED_PROVIDERS].join(', ')}`;
  return null;
};
export const guessRole = (url) => {
  const lower = (url || '').toLowerCase();
  if (/front|ui|web|app|client|dashboard/.test(lower)) return 'frontend';
  if (/back|api|server|service|lambda/.test(lower)) return 'backend';
  if (/infra|terraform|cdk|deploy|devops|platform/.test(lower)) return 'infra';
  if (/shared|common|lib|util|pkg/.test(lower)) return 'shared';
  if (/doc|wiki|guide/.test(lower)) return 'docs';
  return 'unknown';
};
export const derivePrimaryRepo = (repos, legacyGitRepo) => {
  if (repos.length === 0) return legacyGitRepo || '';
  return (repos.find((r) => r.role === 'primary') || repos[0]).url;
};
