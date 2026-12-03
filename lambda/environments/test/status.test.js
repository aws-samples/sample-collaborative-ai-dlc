import { describe, expect, it, vi } from 'vitest';
import { createStatusHandler, runtimeNameFor } from '../status.js';
import { ENHANCED_SCAN_SETTLE_MS } from '../build-lifecycle.js';
import { withVerificationLease } from './helpers/verification-lease.js';
import { DEFAULT_SANDBOX_CONFIG, resolveInvocationSandbox } from '../../shared/sandbox-settings.js';

// Qualification resolves the platform sandbox policy; each test sets the one it runs under.
vi.mock('../../shared/sandbox-settings.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    resolveInvocationSandbox: vi.fn(async () => structuredClone(actual.DEFAULT_SANDBOX_CONFIG)),
  };
});

const environment = {
  environmentId: 'custom',
  status: 'BUILDING',
};

const revision = {
  environmentId: 'custom',
  revisionId: 'r-1',
  status: 'BUILDING',
  runtimeCompatibilityVersion: '1',
};

const mutableStore = (initialRevision = revision) => {
  let current = initialRevision;
  return withVerificationLease({
    get current() {
      return current;
    },
    getLookup: vi.fn().mockResolvedValue({ environmentId: 'custom', revisionId: 'r-1' }),
    getEnvironment: vi.fn().mockResolvedValue(environment),
    getRevision: vi.fn().mockImplementation(async () => current),
    updateRevision: vi.fn().mockImplementation(async (_environmentId, _revisionId, patch) => {
      current = { ...current, ...patch };
      return current;
    }),
    updateEnvironment: vi.fn().mockResolvedValue(environment),
    listRevisionsByStatus: vi
      .fn()
      .mockImplementation(async (status) => (current.status === status ? [current] : [])),
  });
};

// Shared session-cleanup store (durable queue of failed releases); the poller
// drains it on every tick, so every handler in this suite gets an empty one.
const cleanupStoreStub = () => ({
  enqueue: vi.fn().mockResolvedValue({}),
  listPending: vi.fn().mockResolvedValue([]),
  recordAttempt: vi.fn().mockResolvedValue({}),
  remove: vi.fn().mockResolvedValue(undefined),
});

const buildEvent = {
  source: 'aws.codebuild',
  detail: {
    'build-id': 'build-1',
    'build-status': 'SUCCEEDED',
  },
};

const imageClient = (severityCounts, findings = [], nextToken = undefined) => ({
  send: vi
    .fn()
    .mockResolvedValueOnce({
      imageDetails: [{ imageDigest: `sha256:${'b'.repeat(64)}` }],
    })
    .mockResolvedValueOnce({
      imageScanStatus: { status: 'COMPLETE' },
      imageScanFindings: { findingSeverityCounts: severityCounts, findings },
      nextToken,
    }),
});

describe('managed environment status handler', () => {
  it('keeps runtime names bounded and unique when environment IDs are long', () => {
    const environmentId = `environment-${'x'.repeat(52)}`;
    const first = runtimeNameFor(environmentId, 'r-first');
    const second = runtimeNameFor(environmentId, 'r-second');

    expect(first).toMatch(/^[A-Za-z][A-Za-z0-9_]+$/);
    expect(first.length).toBeLessThanOrEqual(48);
    expect(second).not.toBe(first);
  });

  it('requires acceptance for Critical findings and records issue details', async () => {
    const store = mutableStore();
    const handler = createStatusHandler({
      cleanupStore: cleanupStoreStub(),
      store,
      ecrClient: imageClient(
        { CRITICAL: 1 },
        [
          {
            name: 'CVE-2026-42010',
            severity: 'CRITICAL',
            uri: 'https://example.test/CVE-2026-42010',
            attributes: [
              { key: 'package_name', value: 'gnutls28' },
              { key: 'package_version', value: '3.7.9-2+deb12u6' },
            ],
          },
        ],
        'more-findings',
      ),
      controlClient: { send: vi.fn() },
      runtimeClient: { send: vi.fn() },
    });
    const result = await handler(buildEvent);
    expect(result.revision).toMatchObject({
      status: 'SECURITY_REVIEW',
      failure: null,
      scanFindings: {
        findingsTruncated: true,
        findings: [
          {
            id: 'CVE-2026-42010',
            severity: 'CRITICAL',
            packageName: 'gnutls28',
            packageVersion: '3.7.9-2+deb12u6',
          },
        ],
      },
    });
  });

  it('requires acknowledgement for High findings', async () => {
    const store = mutableStore();
    const handler = createStatusHandler({
      cleanupStore: cleanupStoreStub(),
      store,
      ecrClient: imageClient({ HIGH: 2 }),
      controlClient: { send: vi.fn() },
      runtimeClient: { send: vi.fn() },
    });
    const result = await handler(buildEvent);
    expect(result.revision.status).toBe('SECURITY_REVIEW');
    expect(result.revision.scanFindings.severityCounts.HIGH).toBe(2);
  });

  it('judges an enhanced scan only once its findings have had time to reach ECR', async () => {
    const store = mutableStore();
    const enhancedClient = (completedAgoMs, severityCounts) => ({
      send: vi
        .fn()
        .mockResolvedValueOnce({ imageDetails: [{ imageDigest: `sha256:${'b'.repeat(64)}` }] })
        .mockResolvedValueOnce({
          imageScanStatus: {
            status: 'ACTIVE',
            description: 'Continuous scan is selected for image.',
          },
          imageScanFindings: {
            ...(completedAgoMs === null
              ? {}
              : { imageScanCompletedAt: new Date(Date.now() - completedAgoMs) }),
            ...(severityCounts ? { findingSeverityCounts: severityCounts } : {}),
          },
        }),
    });
    const inspect = (ecrClient, controlClient = { send: vi.fn() }) =>
      createStatusHandler({
        cleanupStore: cleanupStoreStub(),
        store,
        ecrClient,
        controlClient,
        runtimeClient: { send: vi.fn() },
      })(buildEvent);

    // Inspector finished seconds ago and ECR has no findings yet: not a clean image.
    const controlClient = { send: vi.fn() };
    let result = await inspect(enhancedClient(13_000), controlClient);
    expect(result.revision.status).toBe('SCANNING');
    expect(result.revision.scanFindings).toBeUndefined();
    expect(controlClient.send).not.toHaveBeenCalled();

    // Without a completion time the scan is not finished either.
    result = await inspect(enhancedClient(null));
    expect(result.revision.status).toBe('SCANNING');

    result = await inspect(
      enhancedClient(ENHANCED_SCAN_SETTLE_MS + 1000, { CRITICAL: 1, HIGH: 33 }),
    );
    expect(result.revision).toMatchObject({
      status: 'SECURITY_REVIEW',
      scanFindings: { status: 'ACTIVE', severityCounts: { CRITICAL: 1, HIGH: 33 } },
    });
  });

  it('adds up the severity counts of every enhanced scan page', async () => {
    const store = mutableStore();
    const page = (severityCounts, nextToken) => ({
      imageScanStatus: { status: 'ACTIVE' },
      imageScanFindings: {
        imageScanCompletedAt: new Date(Date.now() - ENHANCED_SCAN_SETTLE_MS - 1000),
        ...(severityCounts ? { findingSeverityCounts: severityCounts } : {}),
      },
      ...(nextToken ? { nextToken } : {}),
    });
    const ecrClient = {
      send: vi
        .fn()
        .mockResolvedValueOnce({ imageDetails: [{ imageDigest: `sha256:${'b'.repeat(64)}` }] })
        // The first page holds no High or Critical finding; the next one does.
        .mockResolvedValueOnce(page({ MEDIUM: 100 }, 'page-2'))
        .mockResolvedValueOnce(page({ CRITICAL: 1, HIGH: 3, MEDIUM: 2 }, 'page-3'))
        .mockResolvedValueOnce(page(null)),
    };
    const controlClient = { send: vi.fn() };

    const result = await createStatusHandler({
      cleanupStore: cleanupStoreStub(),
      store,
      ecrClient,
      controlClient,
      runtimeClient: { send: vi.fn() },
    })(buildEvent);

    expect(result.revision).toMatchObject({
      status: 'SECURITY_REVIEW',
      scanFindings: {
        severityCounts: { CRITICAL: 1, HIGH: 3, MEDIUM: 102 },
        findingsTruncated: false,
      },
    });
    expect(ecrClient.send.mock.calls.slice(1).map(([command]) => command.input.nextToken)).toEqual([
      undefined,
      'page-2',
      'page-3',
    ]);
    expect(controlClient.send).not.toHaveBeenCalled();
  });

  it('sends an enhanced scan cut at the page bound to review', async () => {
    const store = mutableStore();
    const ecrClient = {
      send: vi
        .fn()
        .mockResolvedValueOnce({ imageDetails: [{ imageDigest: `sha256:${'b'.repeat(64)}` }] })
        .mockResolvedValue({
          imageScanStatus: { status: 'ACTIVE' },
          imageScanFindings: {
            imageScanCompletedAt: new Date(Date.now() - ENHANCED_SCAN_SETTLE_MS - 1000),
            findingSeverityCounts: { LOW: 1 },
          },
          nextToken: 'more',
        }),
    };
    const controlClient = { send: vi.fn() };

    const result = await createStatusHandler({
      cleanupStore: cleanupStoreStub(),
      store,
      ecrClient,
      controlClient,
      runtimeClient: { send: vi.fn() },
    })(buildEvent);

    // One image lookup and 50 scan pages, then the partial result goes to review.
    expect(ecrClient.send).toHaveBeenCalledTimes(51);
    expect(result.revision).toMatchObject({
      status: 'SECURITY_REVIEW',
      scanFindings: { severityCounts: { LOW: 50 }, findingsTruncated: true, incomplete: true },
    });
    expect(controlClient.send).not.toHaveBeenCalled();
  });

  it('keeps the most severe findings of every enhanced scan page for review', async () => {
    const store = mutableStore();
    const finding = (severity, id) => ({
      severity,
      packageVulnerabilityDetails: {
        vulnerabilityId: id,
        sourceUrl: `https://nvd.nist.gov/vuln/detail/${id}`,
        vulnerablePackages: [{ name: 'openssl', version: '3.5.9' }],
      },
    });
    const page = (severityCounts, enhancedFindings, nextToken) => ({
      imageScanStatus: { status: 'ACTIVE' },
      imageScanFindings: {
        imageScanCompletedAt: new Date(Date.now() - ENHANCED_SCAN_SETTLE_MS - 1000),
        findingSeverityCounts: severityCounts,
        enhancedFindings,
      },
      ...(nextToken ? { nextToken } : {}),
    });
    const ecrClient = {
      send: vi
        .fn()
        .mockResolvedValueOnce({ imageDetails: [{ imageDigest: `sha256:${'b'.repeat(64)}` }] })
        // A full first page of Low findings, then the Critical one.
        .mockResolvedValueOnce(
          page(
            { LOW: 100 },
            Array.from({ length: 100 }, (_, index) => finding('LOW', `CVE-LOW-${index}`)),
            'page-2',
          ),
        )
        .mockResolvedValueOnce(
          page({ CRITICAL: 1, HIGH: 1 }, [
            finding('HIGH', 'CVE-HIGH'),
            finding('CRITICAL', 'CVE-CRITICAL'),
          ]),
        ),
    };

    const result = await createStatusHandler({
      cleanupStore: cleanupStoreStub(),
      store,
      ecrClient,
      controlClient: { send: vi.fn() },
      runtimeClient: { send: vi.fn() },
    })(buildEvent);

    expect(result.revision.status).toBe('SECURITY_REVIEW');
    const { scanFindings } = result.revision;
    expect(scanFindings).toMatchObject({
      severityCounts: { CRITICAL: 1, HIGH: 1, LOW: 100 },
      findingsTruncated: true,
    });
    expect(scanFindings).not.toHaveProperty('incomplete');
    expect(scanFindings.findings).toHaveLength(100);
    expect(scanFindings.findings.slice(0, 3)).toEqual([
      {
        id: 'CVE-CRITICAL',
        severity: 'CRITICAL',
        packageName: 'openssl',
        packageVersion: '3.5.9',
        uri: 'https://nvd.nist.gov/vuln/detail/CVE-CRITICAL',
      },
      expect.objectContaining({ id: 'CVE-HIGH', severity: 'HIGH' }),
      expect.objectContaining({ severity: 'LOW' }),
    ]);
  });

  it('keeps an image SCANNING when a later enhanced scan page is throttled', async () => {
    const store = mutableStore();
    const ecrClient = {
      send: vi
        .fn()
        .mockResolvedValueOnce({ imageDetails: [{ imageDigest: `sha256:${'b'.repeat(64)}` }] })
        .mockResolvedValueOnce({
          imageScanStatus: { status: 'ACTIVE' },
          imageScanFindings: {
            imageScanCompletedAt: new Date(Date.now() - ENHANCED_SCAN_SETTLE_MS - 1000),
            findingSeverityCounts: { MEDIUM: 100 },
          },
          nextToken: 'page-2',
        })
        .mockRejectedValueOnce(
          Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' }),
        ),
    };
    const controlClient = { send: vi.fn() };

    await createStatusHandler({
      cleanupStore: cleanupStoreStub(),
      store,
      ecrClient,
      controlClient,
      runtimeClient: { send: vi.fn() },
    })(buildEvent);

    expect(store.current.status).toBe('SCANNING');
    expect(store.current.scanFindings).toBeUndefined();
    expect(controlClient.send).not.toHaveBeenCalled();
  });

  it('creates a runtime with the protected protocol and a stable token', async () => {
    const store = mutableStore();
    const controlClient = {
      send: vi.fn().mockResolvedValueOnce({
        agentRuntimeArn: 'arn:aws:bedrock-agentcore:eu-west-1:111111111111:runtime/custom',
        agentRuntimeId: 'runtime-1',
        agentRuntimeVersion: '3',
      }),
    };
    const handler = createStatusHandler({
      cleanupStore: cleanupStoreStub(),
      store,
      ecrClient: imageClient({}),
      controlClient,
      runtimeClient: { send: vi.fn() },
    });

    const result = await handler(buildEvent);

    expect(result.revision).toMatchObject({
      status: 'VERIFYING',
      runtimeId: 'runtime-1',
      runtimeVersion: '3',
      runtimeEndpoint: 'revision_r_1',
      runtimeEndpointArn: null,
    });
    const runtimeInput = controlClient.send.mock.calls[0][0].input;
    expect(runtimeInput.platformVersion).toBe('V1');
    expect(runtimeInput.protocolConfiguration).toEqual({
      serverProtocol: 'HTTP',
    });
    expect(runtimeInput.tags).toMatchObject({
      ManagedEnvironment: 'custom',
      ManagedEnvironmentRevision: 'r-1',
    });
    expect(runtimeInput.clientToken).toMatch(/^[a-f0-9]{64}$/);
  });

  it('waits for runtime readiness before creating the endpoint', async () => {
    const verifying = {
      ...revision,
      status: 'VERIFYING',
      runtimeArn: 'arn:aws:bedrock-agentcore:eu-west-1:111111111111:runtime/custom',
      runtimeId: 'runtime-1',
      runtimeVersion: '3',
      runtimeEndpoint: 'revision_r_1',
      runtimeEndpointArn: null,
    };
    const store = mutableStore(verifying);
    const creatingControl = {
      send: vi.fn().mockResolvedValue({ status: 'CREATING' }),
    };
    const creatingHandler = createStatusHandler({
      cleanupStore: cleanupStoreStub(),
      store,
      ecrClient: { send: vi.fn() },
      controlClient: creatingControl,
      runtimeClient: { send: vi.fn() },
    });

    const pending = await creatingHandler({ action: 'poll' });

    expect(pending.results[0]).toMatchObject({
      pending: true,
      revision: { runtimeEndpointArn: null },
    });
    expect(creatingControl.send).toHaveBeenCalledTimes(1);
    expect(creatingControl.send.mock.calls[0][0].constructor.name).toBe('GetAgentRuntimeCommand');

    const readyControl = {
      send: vi.fn().mockResolvedValueOnce({ status: 'READY' }).mockResolvedValueOnce({
        endpointName: 'revision_r_1',
        agentRuntimeEndpointArn:
          'arn:aws:bedrock-agentcore:eu-west-1:111111111111:runtime-endpoint/custom',
      }),
    };
    const readyHandler = createStatusHandler({
      cleanupStore: cleanupStoreStub(),
      store,
      ecrClient: { send: vi.fn() },
      controlClient: readyControl,
      runtimeClient: { send: vi.fn() },
    });

    const provisioned = await readyHandler({ action: 'poll' });

    expect(provisioned.results[0].revision.runtimeEndpointArn).toContain('runtime-endpoint/custom');
    const endpointInput = readyControl.send.mock.calls[1][0].input;
    expect(endpointInput.tags).toMatchObject({
      ManagedEnvironment: 'custom',
      ManagedEnvironmentRevision: 'r-1',
    });
    expect(endpointInput.clientToken).toMatch(/^[a-f0-9]{64}$/);
  });

  it('keeps a revision pending while ECR metadata propagates', async () => {
    const store = mutableStore();
    const notFound = Object.assign(new Error('image not visible yet'), {
      name: 'ImageNotFoundException',
    });
    const handler = createStatusHandler({
      cleanupStore: cleanupStoreStub(),
      store,
      ecrClient: { send: vi.fn().mockRejectedValue(notFound) },
      controlClient: { send: vi.fn() },
      runtimeClient: { send: vi.fn() },
    });

    const result = await handler(buildEvent);

    expect(result).toMatchObject({
      pending: true,
      revision: { status: 'BUILDING' },
    });
    expect(store.updateRevision).not.toHaveBeenCalled();
  });

  it('retries runtime creation after security findings are accepted', async () => {
    const acknowledged = {
      ...revision,
      status: 'SECURITY_REVIEW',
      securityFindingsAcceptedAt: '2026-08-10T12:00:00.000Z',
      imageUri: '111111111111.dkr.ecr.eu-west-1.amazonaws.com/environments',
      imageDigest: `sha256:${'b'.repeat(64)}`,
    };
    const store = mutableStore(acknowledged);
    const controlClient = {
      send: vi.fn().mockResolvedValue({
        agentRuntimeArn: 'arn:aws:bedrock-agentcore:eu-west-1:111111111111:runtime/custom',
        agentRuntimeId: 'runtime-1',
        agentRuntimeVersion: '3',
      }),
    };
    const handler = createStatusHandler({
      cleanupStore: cleanupStoreStub(),
      store,
      ecrClient: { send: vi.fn() },
      controlClient,
      runtimeClient: { send: vi.fn() },
    });

    const result = await handler({ action: 'poll' });

    expect(result.results).toContainEqual(
      expect.objectContaining({
        revision: expect.objectContaining({
          status: 'VERIFYING',
          runtimeId: 'runtime-1',
        }),
      }),
    );
    expect(controlClient.send.mock.calls[0][0].constructor.name).toBe('CreateAgentRuntimeCommand');
    expect(controlClient.send.mock.calls[0][0].input.platformVersion).toBe('V1');
  });

  it('returns an accepted core update to READY without creating a runtime', async () => {
    // A deployment's core image: it already runs on the core runtime and passed
    // verification when it was staged.
    const coreUpdate = {
      environmentId: 'custom',
      revisionId: 'core-2-bbbbbbbbbbbb',
      status: 'SECURITY_REVIEW',
      reason: 'core-update',
      createdBy: 'platform',
      runtimeArn: 'arn:aws:bedrock-agentcore:eu-west-1:111111111111:runtime/core',
      verification: { status: 'PASSED', source: 'core-runtime' },
      securityFindingsAcceptedAt: '2026-08-10T12:00:00.000Z',
      securityFindingsAcceptedBy: 'admin@example.com',
    };
    const store = mutableStore(coreUpdate);
    const controlClient = { send: vi.fn() };
    const handler = createStatusHandler({
      cleanupStore: cleanupStoreStub(),
      store,
      ecrClient: { send: vi.fn() },
      controlClient,
      runtimeClient: { send: vi.fn() },
    });

    await handler({ action: 'poll' });

    expect(controlClient.send).not.toHaveBeenCalled();
    expect(store.current).toMatchObject({
      status: 'READY',
      runtimeArn: coreUpdate.runtimeArn,
      securityFindingsAcceptedBy: 'admin@example.com',
    });
    expect(store.updateRevision).toHaveBeenCalledWith(
      'custom',
      coreUpdate.revisionId,
      { status: 'READY' },
      { fromStatus: 'SECURITY_REVIEW' },
    );
    expect(store.updateEnvironment).toHaveBeenCalledWith(
      'custom',
      { status: 'READY' },
      { ifCurrentRevisionId: coreUpdate.revisionId, unlessRetired: true },
    );
  });

  it('reopens legacy Critical scan failures without rebuilding the image', async () => {
    const failed = {
      ...revision,
      status: 'FAILED',
      imageDigest: `sha256:${'b'.repeat(64)}`,
      failure: {
        reason: 'critical_vulnerability_findings',
        detail: '5 Critical finding(s)',
      },
    };
    const store = mutableStore(failed);
    const handler = createStatusHandler({
      cleanupStore: cleanupStoreStub(),
      store,
      ecrClient: imageClient({ CRITICAL: 5 }),
      controlClient: { send: vi.fn() },
      runtimeClient: { send: vi.fn() },
    });

    const result = await handler({ action: 'poll' });

    expect(result.results).toContainEqual(
      expect.objectContaining({
        revision: expect.objectContaining({
          status: 'SECURITY_REVIEW',
          imageDigest: failed.imageDigest,
          failure: null,
        }),
      }),
    );
  });

  it('records image build failures without changing the built image reference', async () => {
    const imageDigest = `sha256:${'c'.repeat(64)}`;
    const store = mutableStore({ ...revision, imageDigest });
    const handler = createStatusHandler({
      cleanupStore: cleanupStoreStub(),
      store,
      ecrClient: { send: vi.fn() },
      controlClient: { send: vi.fn() },
      runtimeClient: { send: vi.fn() },
    });
    const result = await handler({
      ...buildEvent,
      detail: {
        ...buildEvent.detail,
        'build-status': 'FAILED',
      },
    });
    expect(result.revision).toMatchObject({
      status: 'FAILED',
      imageDigest,
      failure: { reason: 'image_build_failed', detail: 'FAILED' },
    });
  });

  it('ignores duplicate build success events after image inspection has advanced', async () => {
    const store = mutableStore({ ...revision, status: 'VERIFYING' });
    const ecrClient = { send: vi.fn() };
    const controlClient = { send: vi.fn() };
    const handler = createStatusHandler({
      cleanupStore: cleanupStoreStub(),
      store,
      ecrClient,
      controlClient,
      runtimeClient: { send: vi.fn() },
    });

    const result = await handler(buildEvent);

    expect(result).toMatchObject({
      ignored: true,
      revision: { status: 'VERIFYING' },
    });
    expect(ecrClient.send).not.toHaveBeenCalled();
    expect(controlClient.send).not.toHaveBeenCalled();
  });

  it('ignores late build failure events after validation has started', async () => {
    const store = mutableStore({ ...revision, status: 'VERIFYING' });
    const handler = createStatusHandler({
      cleanupStore: cleanupStoreStub(),
      store,
      ecrClient: { send: vi.fn() },
      controlClient: { send: vi.fn() },
      runtimeClient: { send: vi.fn() },
    });

    const result = await handler({
      ...buildEvent,
      detail: {
        ...buildEvent.detail,
        'build-status': 'FAILED',
      },
    });

    expect(result).toMatchObject({
      ignored: true,
      revision: { status: 'VERIFYING' },
    });
    expect(store.updateRevision).not.toHaveBeenCalled();
  });

  it.each([undefined, true])(
    'records runtime validation evidence, sandbox=%s',
    async (sandboxEnforcement) => {
      const verifying = {
        ...revision,
        status: 'VERIFYING',
        scanFindings: { severityCounts: { HIGH: 2 } },
        securityFindingsAcceptedAt: '2026-08-10T12:00:00.000Z',
        runtimeArn: 'arn:aws:bedrock-agentcore:eu-west-1:111111111111:runtime/custom',
        runtimeId: 'runtime-1',
        runtimeVersion: '3',
        runtimeEndpoint: 'revision_r_1',
        runtimeEndpointArn:
          'arn:aws:bedrock-agentcore:eu-west-1:111111111111:runtime-endpoint/custom',
      };
      const store = mutableStore(verifying);
      const runtimeClient = {
        send: vi
          .fn()
          .mockResolvedValueOnce({
            response: {
              transformToString: async () =>
                JSON.stringify({ ok: true, clis: ['node', 'python'], sandboxEnforcement }),
            },
          })
          .mockResolvedValueOnce({
            response: {
              transformToString: async () =>
                JSON.stringify({
                  ok: true,
                  nonce: 'check-r-1',
                  compatibilityVersion: '1',
                  nonRoot: true,
                  workspaceWritable: true,
                  protectedRuntime: true,
                }),
            },
          }),
      };
      const handler = createStatusHandler({
        cleanupStore: cleanupStoreStub(),
        store,
        ecrClient: { send: vi.fn() },
        controlClient: { send: vi.fn().mockResolvedValue({ status: 'READY' }) },
        runtimeClient,
      });
      const result = await handler({ action: 'poll' });
      expect(result.results[0].revision.status).toBe('READY');
      expect(result.results[0].revision.verification).toMatchObject({
        status: 'PASSED',
        securityScan: 'ACCEPTED',
        endpoint: 'PASSED',
        toolBuilds: 'PASSED',
      });
      if (sandboxEnforcement)
        expect(result.results[0].revision.verification.sandboxEnforcement).toBe(true);
      else expect(result.results[0].revision.verification).not.toHaveProperty('sandboxEnforcement');
      expect(runtimeClient.send.mock.calls[0][0].input.qualifier).toBe('revision_r_1');
      // The runtime may hold no settings access, so qualification sends the platform's.
      expect(JSON.parse(runtimeClient.send.mock.calls[0][0].input.payload)).toEqual({
        command: 'capabilities',
        agentSandbox: DEFAULT_SANDBOX_CONFIG,
      });
      expect(runtimeClient.send.mock.calls[2][0].constructor.name).toBe(
        'StopRuntimeSessionCommand',
      );
      expect(runtimeClient.send.mock.calls[2][0].input).toMatchObject({
        agentRuntimeArn: verifying.runtimeArn,
        qualifier: 'revision_r_1',
        runtimeSessionId: expect.stringContaining('managed-environment-r-1-'),
      });
    },
  );

  it.each([
    [
      'an accepted incomplete scan',
      { severityCounts: { LOW: 50 }, incomplete: true },
      true,
      'ACCEPTED',
    ],
    ['a complete scan without Critical or High', { severityCounts: { LOW: 50 } }, false, 'PASSED'],
  ])('records %s in the validation evidence', async (_, scanFindings, accepted, securityScan) => {
    const verifying = {
      ...revision,
      status: 'VERIFYING',
      scanFindings,
      ...(accepted ? { securityFindingsAcceptedAt: '2026-08-10T12:00:00.000Z' } : {}),
      runtimeArn: 'arn:aws:bedrock-agentcore:eu-west-1:111111111111:runtime/custom',
      runtimeId: 'runtime-1',
      runtimeVersion: '3',
      runtimeEndpoint: 'revision_r_1',
      runtimeEndpointArn:
        'arn:aws:bedrock-agentcore:eu-west-1:111111111111:runtime-endpoint/custom',
    };
    const runtimeClient = {
      send: vi
        .fn()
        .mockResolvedValueOnce({
          response: {
            transformToString: async () => JSON.stringify({ ok: true, clis: ['node'] }),
          },
        })
        .mockResolvedValueOnce({
          response: {
            transformToString: async () =>
              JSON.stringify({
                ok: true,
                nonce: 'check-r-1',
                compatibilityVersion: '1',
                nonRoot: true,
                workspaceWritable: true,
                protectedRuntime: true,
              }),
          },
        }),
    };

    const result = await createStatusHandler({
      cleanupStore: cleanupStoreStub(),
      store: mutableStore(verifying),
      ecrClient: { send: vi.fn() },
      controlClient: { send: vi.fn().mockResolvedValue({ status: 'READY' }) },
      runtimeClient,
    })({ action: 'poll' });

    expect(result.results[0].revision).toMatchObject({
      status: 'READY',
      verification: { status: 'PASSED', securityScan },
    });
  });

  // capabilities spawns the image's CLIs (kiro-cli --list-models), so
  // qualification must run them under the policy agent work would get.
  describe('qualification sandbox policy', () => {
    const verifying = {
      ...revision,
      status: 'VERIFYING',
      runtimeArn: 'arn:aws:bedrock-agentcore:eu-west-1:111111111111:runtime/custom',
      runtimeId: 'runtime-1',
      runtimeVersion: '3',
      runtimeEndpoint: 'revision_r_1',
      runtimeEndpointArn:
        'arn:aws:bedrock-agentcore:eu-west-1:111111111111:runtime-endpoint/custom',
    };
    const reply = (body) => ({ response: { transformToString: async () => JSON.stringify(body) } });
    const poll = (runtimeClient) =>
      createStatusHandler({
        cleanupStore: cleanupStoreStub(),
        store: mutableStore(verifying),
        ecrClient: { send: vi.fn() },
        controlClient: { send: vi.fn().mockResolvedValue({ status: 'READY' }) },
        runtimeClient,
      })({ action: 'poll' });

    it('sends the platform policy the settings enable', async () => {
      const platform = { ...structuredClone(DEFAULT_SANDBOX_CONFIG), enabled: true, version: 4 };
      vi.mocked(resolveInvocationSandbox).mockResolvedValueOnce(platform);
      const runtimeClient = {
        send: vi
          .fn()
          .mockResolvedValueOnce(reply({ ok: true, clis: [], sandboxEnforcement: true }))
          .mockResolvedValueOnce(
            reply({ ok: true, nonce: 'check-r-1', compatibilityVersion: '1', nonRoot: true }),
          )
          .mockResolvedValue({}),
      };

      const result = await poll(runtimeClient);

      expect(result.results[0].revision.status).toBe('READY');
      expect(resolveInvocationSandbox).toHaveBeenLastCalledWith({ payload: {} });
      expect(JSON.parse(runtimeClient.send.mock.calls[0][0].input.payload)).toEqual({
        command: 'capabilities',
        agentSandbox: platform,
      });
    });

    it('fails closed without invoking the runtime when the policy cannot be read', async () => {
      vi.mocked(resolveInvocationSandbox).mockRejectedValueOnce(
        Object.assign(new Error('not authorized to perform: dynamodb:GetItem'), {
          name: 'AccessDeniedException',
        }),
      );
      const runtimeClient = { send: vi.fn().mockResolvedValue({}) };

      const result = await poll(runtimeClient);

      expect(result.results[0].revision).toMatchObject({
        status: 'FAILED',
        failure: { reason: 'runtime_validation_failed' },
      });
      expect(
        runtimeClient.send.mock.calls.filter(
          ([command]) => command.constructor.name === 'InvokeAgentRuntimeCommand',
        ),
      ).toEqual([]);
    });
  });

  it('rejects a runtime whose deterministic check reports root execution', async () => {
    const verifying = {
      ...revision,
      status: 'VERIFYING',
      runtimeArn: 'arn:aws:bedrock-agentcore:eu-west-1:111111111111:runtime/custom',
      runtimeId: 'runtime-1',
      runtimeVersion: '3',
      runtimeEndpoint: 'revision_r_1',
      runtimeEndpointArn:
        'arn:aws:bedrock-agentcore:eu-west-1:111111111111:runtime-endpoint/custom',
    };
    const store = mutableStore(verifying);
    const runtimeClient = {
      send: vi
        .fn()
        .mockResolvedValueOnce({
          response: {
            transformToString: async () => JSON.stringify({ ok: true, clis: ['node', 'python'] }),
          },
        })
        .mockResolvedValueOnce({
          response: {
            transformToString: async () =>
              JSON.stringify({
                ok: true,
                nonce: 'check-r-1',
                compatibilityVersion: '1',
                nonRoot: false,
                workspaceWritable: true,
                protectedRuntime: true,
              }),
          },
        })
        .mockResolvedValueOnce({}),
    };
    const handler = createStatusHandler({
      cleanupStore: cleanupStoreStub(),
      store,
      ecrClient: { send: vi.fn() },
      controlClient: { send: vi.fn().mockResolvedValue({ status: 'READY' }) },
      runtimeClient,
    });

    const result = await handler({ action: 'poll' });

    expect(result.results[0].revision).toMatchObject({
      status: 'FAILED',
      failure: {
        reason: 'runtime_validation_failed',
        detail: 'deterministic runtime validation failed',
      },
    });
  });

  it('preserves the published image when runtime validation fails', async () => {
    const verifying = {
      ...revision,
      status: 'VERIFYING',
      runtimeArn: 'arn:aws:bedrock-agentcore:eu-west-1:111111111111:runtime/custom',
      runtimeId: 'runtime-1',
      runtimeVersion: '3',
      runtimeEndpoint: 'revision_r_1',
      runtimeEndpointArn:
        'arn:aws:bedrock-agentcore:eu-west-1:111111111111:runtime-endpoint/custom',
      imageDigest: `sha256:${'c'.repeat(64)}`,
    };
    const store = mutableStore(verifying);
    const runtimeClient = {
      send: vi.fn().mockResolvedValue({
        response: {
          transformToString: async () => JSON.stringify({ ok: false }),
        },
      }),
    };
    const handler = createStatusHandler({
      cleanupStore: cleanupStoreStub(),
      store,
      ecrClient: { send: vi.fn() },
      controlClient: { send: vi.fn().mockResolvedValue({ status: 'READY' }) },
      runtimeClient,
    });
    const result = await handler({ action: 'poll' });
    expect(result.results[0].revision).toMatchObject({
      status: 'FAILED',
      imageDigest: verifying.imageDigest,
      failure: { reason: 'runtime_validation_failed' },
    });
    expect(runtimeClient.send.mock.calls[1][0].constructor.name).toBe('StopRuntimeSessionCommand');
  });

  it('preserves a validation failure when session cleanup also fails', async () => {
    const verifying = {
      ...revision,
      status: 'VERIFYING',
      runtimeArn: 'arn:aws:bedrock-agentcore:eu-west-1:111111111111:runtime/custom',
      runtimeId: 'runtime-1',
      runtimeVersion: '3',
      runtimeEndpoint: 'revision_r_1',
      runtimeEndpointArn:
        'arn:aws:bedrock-agentcore:eu-west-1:111111111111:runtime-endpoint/custom',
    };
    const cleanupError = Object.assign(new Error('runtime session not found'), {
      name: 'ResourceNotFoundException',
    });
    const store = mutableStore(verifying);
    const runtimeClient = {
      send: vi
        .fn()
        .mockResolvedValueOnce({
          response: {
            transformToString: async () => JSON.stringify({ ok: true, clis: ['node', 'python'] }),
          },
        })
        .mockResolvedValueOnce({
          response: {
            transformToString: async () =>
              JSON.stringify({
                ok: false,
                nonce: 'check-r-1',
                compatibilityVersion: '1',
              }),
          },
        })
        .mockRejectedValueOnce(cleanupError),
    };
    const handler = createStatusHandler({
      cleanupStore: cleanupStoreStub(),
      store,
      ecrClient: { send: vi.fn() },
      controlClient: { send: vi.fn().mockResolvedValue({ status: 'READY' }) },
      runtimeClient,
    });
    const warnLines = [];
    const captureStream = (chunk) => {
      warnLines.push(typeof chunk === 'string' ? chunk : chunk.toString());
      return true;
    };
    // Powertools routes WARN to stderr — capture both streams.
    vi.spyOn(process.stdout, 'write').mockImplementation(captureStream);
    const warning = vi.spyOn(process.stderr, 'write').mockImplementation(captureStream);
    try {
      const result = await handler({ action: 'poll' });
      expect(result.results[0]).not.toHaveProperty('pending');
      expect(result.results[0].revision).toMatchObject({
        status: 'FAILED',
        failure: {
          reason: 'runtime_validation_failed',
          detail: 'deterministic runtime validation failed',
        },
      });
      expect(runtimeClient.send.mock.calls[2][0].constructor.name).toBe(
        'StopRuntimeSessionCommand',
      );
      const cleanupWarn = warnLines
        .map((l) => {
          try {
            return JSON.parse(l);
          } catch {
            return null;
          }
        })
        .find(
          (o) =>
            o &&
            o.level === 'WARN' &&
            String(o.message).includes('stop-runtime-session best-effort miss'),
        );
      expect(cleanupWarn).toBeDefined();
      expect(cleanupWarn.error).toContain('runtime session not found');
    } finally {
      warning.mockRestore();
    }
  });

  it('propagates unexpected handler failures so the event source can retry', async () => {
    const store = {
      getLookup: vi.fn().mockRejectedValue(new Error('registry unavailable')),
    };
    const handler = createStatusHandler({
      cleanupStore: cleanupStoreStub(),
      store,
      ecrClient: { send: vi.fn() },
      controlClient: { send: vi.fn() },
      runtimeClient: { send: vi.fn() },
    });

    await expect(handler(buildEvent)).rejects.toThrow('registry unavailable');
  });

  it('isolates poll items — a throwing revision cannot starve the acknowledged pass', async () => {
    // One poisoned SCANNING revision (its image inspection throws every poll)
    // and one acknowledged SECURITY_REVIEW revision waiting for its runtime.
    // Without per-item isolation the throw aborts the whole poll and the
    // acknowledged revision never advances — "accepted the findings and
    // nothing happens".
    const scanning = {
      environmentId: 'poisoned',
      revisionId: 'r-bad',
      status: 'SCANNING',
      runtimeCompatibilityVersion: '1',
    };
    const acknowledged = {
      environmentId: 'custom',
      revisionId: 'r-ok',
      status: 'SECURITY_REVIEW',
      securityFindingsAcceptedAt: '2026-01-01T00:00:00.000Z',
      runtimeCompatibilityVersion: '1',
      imageUri: 'uri',
      imageDigest: `sha256:${'c'.repeat(64)}`,
    };
    const store = {
      getEnvironment: vi
        .fn()
        .mockImplementation(async (environmentId) => ({ environmentId, status: 'SCANNING' })),
      getRevision: vi.fn().mockResolvedValue(acknowledged),
      updateRevision: vi.fn().mockImplementation(async (_e, revisionId, patch) => {
        // The poisoned revision's registry write fails on every poll — the
        // escaping error used to abort the whole poll run.
        if (revisionId === 'r-bad') throw new Error('registry write exploded');
        return { ...acknowledged, ...patch };
      }),
      updateEnvironment: vi.fn().mockResolvedValue({}),
      listRevisionsByStatus: vi.fn().mockImplementation(async (status) => {
        if (status === 'SCANNING') return [scanning];
        if (status === 'SECURITY_REVIEW') return [acknowledged];
        return [];
      }),
    };
    const ecrClient = { send: vi.fn().mockRejectedValue(new Error('inspection exploded')) };
    const controlClient = {
      send: vi.fn().mockResolvedValue({
        agentRuntimeArn: 'arn:runtime',
        agentRuntimeId: 'rt-1',
        agentRuntimeVersion: '1',
      }),
    };
    const handler = createStatusHandler({
      cleanupStore: cleanupStoreStub(),
      store,
      ecrClient,
      controlClient,
      runtimeClient: { send: vi.fn() },
    });

    const result = await handler({ action: 'poll' });
    // The poisoned revision is reported, not fatal…
    expect(result.results).toContainEqual(
      expect.objectContaining({ revisionId: 'r-bad', error: 'registry write exploded' }),
    );
    // …and the acknowledged revision still got its runtime created.
    expect(
      store.updateRevision.mock.calls.some(
        (call) => call[1] === 'r-ok' && call[2].status === 'VERIFYING',
      ),
    ).toBe(true);
  });

  it('keeps draining queued workspace releases with the Instances feature turned off', async () => {
    // A deployment that used Instances and then set enable_instances_compute
    // = false: the lambda sees no Instances configuration, but releases queued
    // earlier still own EBS volumes and must complete (IAM side:
    // status_session_cleanup is ungated, see managed-environments.tftest.hcl).
    for (const name of [
      'MANAGED_INSTANCES_OPERATOR_ROLE_ARN',
      'MANAGED_INSTANCES_SUBNETS',
      'MANAGED_INSTANCES_SECURITY_GROUPS',
    ]) {
      vi.stubEnv(name, '');
    }
    const queued = {
      sessionId: 'aidlc-intent-deleted-intent-session',
      capacityProviderArn:
        'arn:aws:bedrock-agentcore:us-east-1:111111111111:capacity-provider/cp-1',
      attempts: 2,
    };
    const cleanupStore = {
      ...cleanupStoreStub(),
      listPending: vi.fn().mockResolvedValue([queued]),
    };
    const runtimeClient = { send: vi.fn().mockResolvedValue({}) };
    const handler = createStatusHandler({
      cleanupStore,
      store: { listRevisionsByStatus: vi.fn().mockResolvedValue([]) },
      ecrClient: { send: vi.fn() },
      controlClient: { send: vi.fn() },
      runtimeClient,
    });

    const result = await handler({ action: 'poll' });
    expect(result.sessionCleanups).toEqual([{ sessionId: queued.sessionId, cleaned: true }]);
    expect(runtimeClient.send.mock.calls[0][0].input).toEqual({
      capacityProviderId: 'cp-1',
      sessionId: queued.sessionId,
    });
    expect(cleanupStore.remove).toHaveBeenCalledWith(queued.sessionId);
    vi.unstubAllEnvs();
  });
});
