import { describe, expect, it, vi } from 'vitest';
import { verifyRegistry } from '../commands/verify-registry.js';

const entry = (overrides = {}) => ({
  key: 'a',
  family: 'npm',
  url: 'https://nexus.example.com/repository/npm/',
  auth: { kind: 'token', token: 'registry-token-value' },
  caPem: null,
  ...overrides,
});

describe('verify-registry command', () => {
  it('tests every registry and returns one category per key, in order', async () => {
    const probeRegistry = vi.fn(async (definition) =>
      definition.family === 'maven'
        ? { category: 'unexpected_answer', redirectHost: 'login.example.org', durationMs: 7 }
        : { category: 'passed', durationMs: 5, body: 'never forwarded' },
    );

    const result = await verifyRegistry(
      {
        registries: [
          entry(),
          entry({
            key: 'b',
            family: 'maven',
            url: 'https://nexus.example.com/maven',
            auth: { kind: 'basic', username: 'reader', password: 'pw' },
          }),
        ],
      },
      { probeRegistry },
    );

    expect(result).toEqual({
      ok: true,
      results: [
        { key: 'a', category: 'passed', durationMs: 5 },
        {
          key: 'b',
          category: 'unexpected_answer',
          redirectHost: 'login.example.org',
          durationMs: 7,
        },
      ],
    });
    // The URL is normalised and only the fields of the authentication kind are passed on.
    expect(probeRegistry.mock.calls[0][0]).toEqual({
      family: 'npm',
      url: 'https://nexus.example.com/repository/npm',
      auth: { kind: 'token', token: 'registry-token-value' },
      caPem: null,
    });
    expect(probeRegistry.mock.calls[1][0].auth).toEqual({
      kind: 'basic',
      username: 'reader',
      password: 'pw',
    });
  });

  it('never returns the credential it was given', async () => {
    const probeRegistry = vi.fn(async () => ({ category: 'credentials_rejected', durationMs: 1 }));

    const result = await verifyRegistry({ registries: [entry()] }, { probeRegistry });

    expect(JSON.stringify(result)).not.toContain('registry-token-value');
  });

  it('accepts 10 registries and rejects 11', async () => {
    const probeRegistry = vi.fn(async () => ({ category: 'passed', durationMs: 1 }));
    const many = (count) =>
      Array.from({ length: count }, (_, index) => entry({ key: `k${index}` }));

    await expect(
      verifyRegistry({ registries: many(10) }, { probeRegistry }),
    ).resolves.toMatchObject({ ok: true });
    await expect(
      verifyRegistry({ registries: many(11) }, { probeRegistry }),
    ).resolves.toMatchObject({ ok: false, errorCode: 'VALIDATION_ERROR' });
    expect(probeRegistry).toHaveBeenCalledTimes(10);
  });

  it.each([
    ['no list', { registries: undefined }],
    ['an empty list', { registries: [] }],
    ['an unknown tool family', { registries: [entry({ family: 'ruby' })] }],
    ['a URL with credentials', { registries: [entry({ url: 'https://u:p@nexus.example.com' })] }],
    ['a URL that is not http(s)', { registries: [entry({ url: 'file:///etc/passwd' })] }],
    ['credentials over http', { registries: [entry({ url: 'http://nexus.example.com/npm' })] }],
    ['a token that is not text', { registries: [entry({ auth: { kind: 'token', token: 42 } })] }],
    ['an unknown authentication kind', { registries: [entry({ auth: { kind: 'oauth' } })] }],
    ['a missing key', { registries: [entry({ key: '' })] }],
    ['a repeated key', { registries: [entry(), entry()] }],
  ])('rejects %s without opening a connection', async (_label, payload) => {
    const probeRegistry = vi.fn();

    const result = await verifyRegistry(payload, { probeRegistry });

    expect(result).toMatchObject({ ok: false, errorCode: 'VALIDATION_ERROR' });
    expect(JSON.stringify(result)).not.toContain('registry-token-value');
    expect(probeRegistry).not.toHaveBeenCalled();
  });
});
