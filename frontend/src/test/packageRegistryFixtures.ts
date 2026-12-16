// Stand-in package registry data for tests. Nothing here is a real host,
// account or secret.

import { ApiError } from '@/services/api';
import type {
  EnvironmentRegistrySelection,
  PackageRegistry,
  RegistryCatalogue,
  RegistryDetail,
  RegistryTestResult,
} from '@/services/packageRegistries';

export const PASSED_TEST: RegistryTestResult = {
  category: 'passed',
  passed: true,
  couldNotRun: false,
  cause: 'The registry answered and accepted the credentials.',
  fix: '',
};

export const FAILED_TEST: RegistryTestResult = {
  category: 'credentials_rejected',
  passed: false,
  couldNotRun: false,
  cause: 'The registry rejected the user name or the password.',
  fix: 'Check the user name and the password of the read-only account.',
};

export const NOT_RUN_TEST: RegistryTestResult = {
  category: 'not_run',
  passed: false,
  couldNotRun: true,
  reason: 'timed_out',
  cause: 'The test did not finish in time.',
  fix: 'Try again in a minute.',
};

export const registryFixture = (overrides: Partial<PackageRegistry> = {}): PackageRegistry => ({
  registryId: 'reg-npm',
  name: 'Corp npm',
  family: 'npm',
  url: 'https://nexus.example.com/repository/npm-group/',
  mode: 'replace',
  scopes: [],
  auth: { kind: 'none', username: null, secretSet: false },
  caSet: false,
  caCertificates: [],
  verification: {
    status: 'verified',
    testedAt: '2026-12-01T10:00:00.000Z',
    category: 'passed',
    override: null,
  },
  revision: 3,
  createdAt: '2026-11-01T10:00:00.000Z',
  updatedAt: '2026-12-01T10:00:00.000Z',
  environments: [],
  ...overrides,
});

export const catalogueFixture = (
  registries: PackageRegistry[] = [registryFixture()],
  limits: Partial<RegistryCatalogue['limits']> = {},
): RegistryCatalogue => ({
  registries,
  limits: { max: 50, maxPerEnvironment: 10, ...limits },
});

export const detailFixture = (
  registry: PackageRegistry = registryFixture(),
  overrides: Partial<Omit<RegistryDetail, 'registry'>> = {},
): RegistryDetail => ({
  registry: { caPem: null, ...registry },
  environments: registry.environments ?? [],
  runningIntents: 0,
  ...overrides,
});

export const selectionFixture = (
  overrides: Partial<EnvironmentRegistrySelection> = {},
): EnvironmentRegistrySelection => ({
  registryIds: [],
  registries: [],
  missingRegistryIds: [],
  selectable: true,
  runtimeSupported: true,
  limit: 10,
  ...overrides,
});

/** The error the API client throws for a refused request. */
export const registryApiError = (status: number, body: Record<string, unknown>) =>
  new ApiError(status, typeof body.error === 'string' ? body.error : 'Request failed', body);
