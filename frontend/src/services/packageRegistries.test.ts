// The package registry service: which route and body each call sends, and how
// a refused request is read.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { api, ApiError } = vi.hoisted(() => {
  class StandInApiError extends Error {
    status: number;
    body?: Record<string, unknown>;
    constructor(status: number, message: string, body?: Record<string, unknown>) {
      super(message);
      this.status = status;
      this.body = body;
    }
  }
  return {
    api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() },
    ApiError: StandInApiError,
  };
});
vi.mock('@/services/api', () => ({ api, ApiError }));

import {
  packageRegistriesService,
  registryFailureOf,
  type RegistryInput,
} from './packageRegistries';

const BASE = '/environments/settings/registries';

const INPUT: RegistryInput = {
  name: 'Corp npm',
  family: 'npm',
  url: 'https://nexus.example.com/repository/npm-group/',
  mode: 'replace',
  scopes: [],
  auth: { kind: 'token', token: 'registry-token-value' },
  caPem: null,
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe('catalogue routes', () => {
  it('reads the catalogue and one registry', async () => {
    api.get.mockResolvedValue({});
    await packageRegistriesService.list();
    await packageRegistriesService.get('reg/1');

    expect(api.get).toHaveBeenNthCalledWith(1, BASE);
    expect(api.get).toHaveBeenNthCalledWith(2, `${BASE}/reg%2F1`);
  });

  it('creates without saveAnyway unless it is confirmed', async () => {
    api.post.mockResolvedValue({});
    await packageRegistriesService.create(INPUT);
    await packageRegistriesService.create(INPUT, { saveAnyway: true });

    expect(api.post).toHaveBeenNthCalledWith(1, BASE, INPUT);
    expect(api.post.mock.calls[0][1]).not.toHaveProperty('saveAnyway');
    expect(api.post).toHaveBeenNthCalledWith(2, BASE, { ...INPUT, saveAnyway: true });
  });

  it('updates with the revision that was read', async () => {
    api.put.mockResolvedValue({});
    await packageRegistriesService.update('reg-1', { ...INPUT, revision: 4 });
    await packageRegistriesService.update('reg-1', { ...INPUT, revision: 4 }, { saveAnyway: true });

    expect(api.put).toHaveBeenNthCalledWith(1, `${BASE}/reg-1`, { ...INPUT, revision: 4 });
    expect(api.put).toHaveBeenNthCalledWith(2, `${BASE}/reg-1`, {
      ...INPUT,
      revision: 4,
      saveAnyway: true,
    });
  });

  it('deletes with the revision in the query', async () => {
    api.delete.mockResolvedValue(undefined);
    await packageRegistriesService.remove('reg-1', 7);

    expect(api.delete).toHaveBeenCalledWith(`${BASE}/reg-1?revision=7`);
  });

  it('tests form values, naming the edited registry only when there is one', async () => {
    api.post.mockResolvedValue({});
    await packageRegistriesService.testInput(INPUT);
    await packageRegistriesService.testInput(INPUT, 'reg-1');
    await packageRegistriesService.retest('reg-1');

    expect(api.post).toHaveBeenNthCalledWith(1, `${BASE}/test`, INPUT);
    expect(api.post).toHaveBeenNthCalledWith(2, `${BASE}/test`, { ...INPUT, registryId: 'reg-1' });
    expect(api.post).toHaveBeenNthCalledWith(3, `${BASE}/reg-1/test`, {});
  });
});

describe('selection routes', () => {
  it('reads and saves the selection of an environment', async () => {
    api.get.mockResolvedValue({});
    api.put.mockResolvedValue({});
    await packageRegistriesService.getSelection('java 21');
    await packageRegistriesService.listForEnvironment('java 21');
    await packageRegistriesService.saveSelection('java 21', ['reg-1', 'reg-2']);
    await packageRegistriesService.saveSelection('java 21', ['reg-1'], { saveAnyway: true });

    expect(api.get).toHaveBeenCalledTimes(2);
    expect(api.get).toHaveBeenCalledWith('/environments/java%2021/registries');
    expect(api.put).toHaveBeenNthCalledWith(1, '/environments/java%2021/registries', {
      registryIds: ['reg-1', 'reg-2'],
    });
    expect(api.put).toHaveBeenNthCalledWith(2, '/environments/java%2021/registries', {
      registryIds: ['reg-1'],
      saveAnyway: true,
    });
  });
});

describe('registryFailureOf', () => {
  it('reads code, issues, test, tests, conflicts and environments from the error body', () => {
    const test = { category: 'connection_failed', passed: false, couldNotRun: false };
    const failure = registryFailureOf(
      new ApiError(422, 'The connection test did not pass.', {
        code: 'PACKAGE_REGISTRY_TEST_FAILED',
        issues: [{ field: 'url', message: 'Enter the URL' }],
        test,
        tests: [{ registryId: 'reg-1', needsConfirmation: true }],
        conflicts: [{ message: 'Two default registries' }],
        environments: [{ environmentId: 'java', name: 'Java 21' }],
      }),
      'fallback',
    );

    expect(failure).toEqual({
      status: 422,
      code: 'PACKAGE_REGISTRY_TEST_FAILED',
      message: 'The connection test did not pass.',
      issues: [{ field: 'url', message: 'Enter the URL' }],
      test,
      tests: [{ registryId: 'reg-1', needsConfirmation: true }],
      conflicts: [{ message: 'Two default registries' }],
      environments: [{ environmentId: 'java', name: 'Java 21' }],
    });
  });

  it('gives empty parts for an error without a body', () => {
    expect(registryFailureOf(new ApiError(500, 'Internal error'), 'fallback')).toEqual({
      status: 500,
      code: null,
      message: 'Internal error',
      issues: [],
      test: null,
      tests: [],
      conflicts: [],
      environments: [],
    });
  });

  it('ignores body parts of the wrong shape and falls back for a non-error', () => {
    const malformed = registryFailureOf(
      new ApiError(409, 'Conflict', { code: 7, issues: 'none', test: 'failed', tests: null }),
      'fallback',
    );
    expect(malformed.code).toBeNull();
    expect(malformed.issues).toEqual([]);
    expect(malformed.test).toBeNull();
    expect(malformed.tests).toEqual([]);

    const unknown = registryFailureOf('boom', 'The registry could not be saved.');
    expect(unknown.status).toBeNull();
    expect(unknown.message).toBe('The registry could not be saved.');
  });
});
