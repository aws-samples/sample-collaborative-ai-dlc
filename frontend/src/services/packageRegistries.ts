// Internal package registries (Nexus / Artifactory for npm, Maven, Python):
// the catalogue platform administrators maintain, and the selection of
// registries per managed environment.

import { api, ApiError } from './api';

export type RegistryFamily = 'npm' | 'maven' | 'python';
export type RegistryMode = 'replace' | 'additional';
export type RegistryAuthKind = 'none' | 'basic' | 'token';
export type RegistryVerificationStatus = 'verified' | 'not_verified' | 'failed';
export type RegistryTestCategory =
  | 'passed'
  | 'host_not_resolved'
  | 'connection_failed'
  | 'certificate_not_trusted'
  | 'credentials_rejected'
  | 'not_a_registry'
  | 'unexpected_answer'
  | 'address_not_allowed'
  | 'not_run';

export interface RegistryTestResult {
  category: RegistryTestCategory;
  passed: boolean;
  // True only for category `not_run`: the test itself could not be made.
  couldNotRun: boolean;
  reason?: 'runtime_unavailable' | 'runtime_too_old' | 'timed_out';
  // One sentence each, ready to show. `fix` is empty when the test passed.
  cause: string;
  fix: string;
}

export interface RegistryCaCertificate {
  subject: string;
  notAfter: string;
  expired: boolean;
  // Expires within 30 days.
  expiresSoon: boolean;
}

export interface RegistrySandboxWarning {
  host: string;
  message: string;
}

export interface RegistryEnvironmentRef {
  environmentId: string;
  name: string;
}

export interface RegistryVerification {
  status: RegistryVerificationStatus;
  testedAt: string | null;
  category: RegistryTestCategory | null;
  result?: RegistryTestResult | null;
  // Set when the definition was saved without a passed test.
  override: { by: string; at: string } | null;
}

export interface PackageRegistry {
  registryId: string;
  name: string;
  family: RegistryFamily;
  url: string;
  mode: RegistryMode;
  scopes: string[];
  // The secret is write-only: `secretSet` says whether one is stored.
  auth: { kind: RegistryAuthKind; username: string | null; secretSet: boolean };
  caSet: boolean;
  caCertificates: RegistryCaCertificate[];
  // Only in the detail of one registry.
  caPem?: string | null;
  verification: RegistryVerification;
  // Optimistic lock: sent back on update and delete.
  revision: number;
  createdAt: string;
  updatedAt: string;
  sandboxWarning?: RegistrySandboxWarning;
  environments?: RegistryEnvironmentRef[];
}

export interface RegistryInput {
  name: string;
  family: RegistryFamily;
  url: string;
  mode: RegistryMode;
  scopes?: string[];
  auth: {
    kind: RegistryAuthKind;
    username?: string;
    // Empty or absent on an update keeps the stored secret.
    password?: string;
    token?: string;
  };
  caPem?: string | null;
}

export interface RegistryLimits {
  max: number;
  maxPerEnvironment: number;
}

export interface RegistryCatalogue {
  registries: PackageRegistry[];
  limits: RegistryLimits;
}

export interface RegistryDetail {
  registry: PackageRegistry;
  environments: RegistryEnvironmentRef[];
  // Null when the number could not be read.
  runningIntents: number | null;
}

export interface RegistrySaveResult {
  registry: PackageRegistry;
  // Absent on an update that did not change the connection values.
  test?: RegistryTestResult;
}

export interface RegistryFormTestResult {
  test: RegistryTestResult;
  caCertificates: RegistryCaCertificate[];
  sandboxWarning?: RegistrySandboxWarning;
}

export interface RegistryRetestResult {
  registry: PackageRegistry;
  test: RegistryTestResult;
}

export interface RegistrySelectionTest {
  registryId: string;
  name: string;
  family: RegistryFamily;
  needsConfirmation: boolean;
  test: RegistryTestResult;
}

/** What every signed-in user may know about the registries of an environment. */
export interface EnvironmentRegistrySummary {
  name: string;
  family: RegistryFamily;
}

/** The selection of an environment as a platform administrator reads it. */
export interface EnvironmentRegistrySelection {
  registryIds: string[];
  registries: PackageRegistry[];
  // Selected ids whose definition no longer exists.
  missingRegistryIds: string[];
  // False for the Standard environment.
  selectable: boolean;
  // False when the published image is too old to configure registries.
  runtimeSupported: boolean;
  limit: number;
}

export interface RegistrySelectionSaveResult {
  registryIds: string[];
  registries: PackageRegistry[];
  tests: RegistrySelectionTest[];
}

export interface RegistryIssue {
  field: string;
  message: string;
}

export interface RegistryConflict {
  message: string;
  // Update of a definition.
  environmentId?: string;
  environmentName?: string;
  registryName?: string;
  // Selection of an environment.
  kind?: 'replace' | 'scope';
  family?: RegistryFamily;
  scope?: string;
  names?: string[];
}

export type RegistryErrorCode =
  | 'VALIDATION_ERROR'
  | 'PLATFORM_ADMIN_REQUIRED'
  | 'PACKAGE_REGISTRY_NAME_TAKEN'
  | 'PACKAGE_REGISTRY_LIMIT_REACHED'
  | 'PACKAGE_REGISTRY_TEST_FAILED'
  | 'PACKAGE_REGISTRY_SECRET_UNREADABLE'
  | 'PACKAGE_REGISTRY_CHANGED'
  | 'PACKAGE_REGISTRY_CONFLICT'
  | 'PACKAGE_REGISTRY_IN_USE'
  | 'PACKAGE_REGISTRY_SELECTION_LIMIT'
  | 'PACKAGE_REGISTRY_NOT_FOUND'
  | 'PACKAGE_REGISTRY_RUNTIME_TOO_OLD'
  | 'STANDARD_ENVIRONMENT';

/** A refused registry request, with the parts of the error body the UI shows. */
export interface RegistryFailure {
  status: number | null;
  // One of `RegistryErrorCode` when the platform named the reason.
  code: string | null;
  message: string;
  issues: RegistryIssue[];
  test: RegistryTestResult | null;
  tests: RegistrySelectionTest[];
  conflicts: RegistryConflict[];
  environments: RegistryEnvironmentRef[];
}

const listOf = <T>(value: unknown): T[] => (Array.isArray(value) ? (value as T[]) : []);

/** Reads a thrown error of a registry call. Never throws. */
export function registryFailureOf(error: unknown, fallback: string): RegistryFailure {
  const body = error instanceof ApiError ? (error.body ?? {}) : {};
  const test = body.test;
  return {
    status: error instanceof ApiError ? error.status : null,
    code: typeof body.code === 'string' ? body.code : null,
    message: error instanceof Error && error.message ? error.message : fallback,
    issues: listOf<RegistryIssue>(body.issues),
    test: test && typeof test === 'object' ? (test as RegistryTestResult) : null,
    tests: listOf<RegistrySelectionTest>(body.tests),
    conflicts: listOf<RegistryConflict>(body.conflicts),
    environments: listOf<RegistryEnvironmentRef>(body.environments),
  };
}

const CATALOGUE_PATH = '/environments/settings/registries';
const registryPath = (registryId: string) => `${CATALOGUE_PATH}/${encodeURIComponent(registryId)}`;
const selectionPath = (environmentId: string) =>
  `/environments/${encodeURIComponent(environmentId)}/registries`;

const withSaveAnyway = <T extends object>(body: T, saveAnyway?: boolean) =>
  saveAnyway ? { ...body, saveAnyway: true as const } : body;

export const packageRegistriesService = {
  list: () => api.get<RegistryCatalogue>(CATALOGUE_PATH),
  get: (registryId: string) => api.get<RegistryDetail>(registryPath(registryId)),
  // The platform tests the connection itself. A test that does not pass is
  // answered with 422 unless `saveAnyway` confirms it.
  create: (input: RegistryInput, options: { saveAnyway?: boolean } = {}) =>
    api.post<RegistrySaveResult>(CATALOGUE_PATH, withSaveAnyway(input, options.saveAnyway)),
  update: (
    registryId: string,
    input: RegistryInput & { revision: number },
    options: { saveAnyway?: boolean } = {},
  ) =>
    api.put<RegistrySaveResult>(
      registryPath(registryId),
      withSaveAnyway(input, options.saveAnyway),
    ),
  remove: (registryId: string, revision: number) =>
    api.delete(`${registryPath(registryId)}?revision=${encodeURIComponent(String(revision))}`),
  // Tests the values of the form and stores nothing. `registryId` names the
  // definition being edited, so an empty secret field uses the stored secret.
  testInput: (input: RegistryInput, registryId?: string) =>
    api.post<RegistryFormTestResult>(
      `${CATALOGUE_PATH}/test`,
      registryId ? { ...input, registryId } : input,
    ),
  // Tests the stored values and updates the verification status.
  retest: (registryId: string) =>
    api.post<RegistryRetestResult>(`${registryPath(registryId)}/test`, {}),
  // Any signed-in user: name and family of the registries of an environment.
  // The administrator's answer carries the same two fields.
  listForEnvironment: (environmentId: string) =>
    api.get<{ registries: EnvironmentRegistrySummary[] }>(selectionPath(environmentId)),
  getSelection: (environmentId: string) =>
    api.get<EnvironmentRegistrySelection>(selectionPath(environmentId)),
  saveSelection: (
    environmentId: string,
    registryIds: string[],
    options: { saveAnyway?: boolean } = {},
  ) =>
    api.put<RegistrySelectionSaveResult>(
      selectionPath(environmentId),
      withSaveAnyway({ registryIds }, options.saveAnyway),
    ),
};
