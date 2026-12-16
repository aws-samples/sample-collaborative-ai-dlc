import http from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  categoryOfError,
  guardedLookup,
  isRefusedAddress,
  probeRegistry,
} from '../package-registry-probe.js';

const servers = [];

// A local registry stand-in. `respond(request, response)` answers every request.
const listen = async (respond) => {
  const requests = [];
  const server = http.createServer((request, response) => {
    requests.push({ url: request.url, headers: request.headers });
    respond(request, response);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  return {
    requests,
    port: server.address().port,
    url: `http://127.0.0.1:${server.address().port}`,
  };
};

const answer =
  (status, headers = {}, body = '') =>
  (_request, response) => {
    response.writeHead(status, headers);
    response.end(body);
  };

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise((resolve) => {
          server.closeAllConnections();
          server.close(resolve);
        }),
    ),
  );
});

const npm = (url, auth = { kind: 'none' }) => ({ family: 'npm', url, auth, caPem: null });

describe('registry connection test', () => {
  it('passes an npm registry that answers the search endpoint with JSON', async () => {
    const registry = await listen(
      answer(200, { 'content-type': 'application/json' }, '{"objects":[]}'),
    );

    const result = await probeRegistry(npm(`${registry.url}/repository/npm`));

    expect(result).toEqual({ category: 'passed', durationMs: expect.any(Number) });
    expect(registry.requests).toHaveLength(1);
    expect(registry.requests[0].url).toBe(
      '/repository/npm/-/v1/search?text=aidlc-connection-test&size=1',
    );
    expect(registry.requests[0].headers).not.toHaveProperty('authorization');
  });

  it('passes a Maven repository and a Python index on their own endpoints', async () => {
    const maven = await listen((request, response) =>
      answer(request.url.endsWith('maven-metadata.xml') ? 200 : 404)(request, response),
    );
    const python = await listen(
      answer(200, { 'content-type': 'application/vnd.pypi.simple.v1+json' }, '{}'),
    );

    await expect(
      probeRegistry({ family: 'maven', url: `${maven.url}/maven2`, auth: { kind: 'none' } }),
    ).resolves.toMatchObject({ category: 'passed' });
    expect(maven.requests.map((request) => request.url)).toEqual([
      '/maven2/',
      '/maven2/org/apache/maven/plugins/maven-clean-plugin/maven-metadata.xml',
    ]);
    await expect(
      probeRegistry({ family: 'python', url: `${python.url}/simple`, auth: { kind: 'none' } }),
    ).resolves.toMatchObject({ category: 'passed' });
  });

  it('sends the credential in the form each tool family uses', async () => {
    const registry = await listen(answer(200, { 'content-type': 'application/json' }, '{}'));
    const header = () => registry.requests.at(-1).headers.authorization;
    const basic = (value) => `Basic ${Buffer.from(value).toString('base64')}`;

    await probeRegistry(npm(registry.url, { kind: 'token', token: 'tok' }));
    expect(header()).toBe('Bearer tok');
    await probeRegistry(npm(registry.url, { kind: 'basic', username: 'reader', password: 'pw' }));
    expect(header()).toBe(basic('reader:pw'));
    await probeRegistry({
      family: 'python',
      url: registry.url,
      auth: { kind: 'token', token: 'tok' },
    });
    expect(header()).toBe(basic('__token__:tok'));
  });

  it('reports rejected credentials', async () => {
    for (const status of [401, 403]) {
      const registry = await listen(answer(status, { 'content-type': 'application/json' }, '{}'));
      await expect(
        probeRegistry(npm(registry.url, { kind: 'token', token: 'wrong' })),
      ).resolves.toMatchObject({ category: 'credentials_rejected' });
      expect(registry.requests).toHaveLength(1);
    }
  });

  it('reports a URL that answers but is not a registry of the family', async () => {
    const missing = await listen(answer(404));
    const page = await listen(answer(200, { 'content-type': 'text/html' }, '<html></html>'));

    await expect(probeRegistry(npm(missing.url))).resolves.toMatchObject({
      category: 'not_a_registry',
    });
    expect(missing.requests).toHaveLength(3);
    await expect(probeRegistry(npm(page.url))).resolves.toMatchObject({
      category: 'not_a_registry',
    });
  });

  it('reports a server error as an unexpected answer and returns nothing of the body', async () => {
    const registry = await listen(answer(503, {}, 'internal detail: db-password=hunter2'));

    const result = await probeRegistry(npm(registry.url));

    expect(result).toEqual({ category: 'unexpected_answer', durationMs: expect.any(Number) });
    expect(JSON.stringify(result)).not.toContain('hunter2');
  });

  it('follows a redirect on the same host and keeps the credential', async () => {
    const registry = await listen((request, response) =>
      request.url.startsWith('/moved')
        ? answer(200, { 'content-type': 'application/json' }, '{}')(request, response)
        : answer(302, { location: '/moved/search' })(request, response),
    );

    await expect(
      probeRegistry(npm(registry.url, { kind: 'token', token: 'tok' })),
    ).resolves.toMatchObject({ category: 'passed' });
    expect(registry.requests.map((request) => request.headers.authorization)).toEqual([
      'Bearer tok',
      'Bearer tok',
    ]);
  });

  it('never follows a redirect to another host and names that host', async () => {
    const other = await listen(answer(200, { 'content-type': 'application/json' }, '{}'));
    const registry = await listen(
      answer(302, { location: `http://localhost:${other.port}/login?next=x` }),
    );

    const result = await probeRegistry(npm(registry.url, { kind: 'token', token: 'tok' }));

    expect(result).toEqual({
      category: 'unexpected_answer',
      redirectHost: 'localhost',
      durationMs: expect.any(Number),
    });
    expect(other.requests).toHaveLength(0);
    expect(registry.requests).toHaveLength(1);
  });

  it('gives up on a redirect loop', async () => {
    const registry = await listen(answer(302, { location: '/again' }));

    await expect(probeRegistry(npm(registry.url))).resolves.toMatchObject({
      category: 'unexpected_answer',
    });
    expect(registry.requests).toHaveLength(4);
  });

  it('reports an endpoint that accepts the connection but never answers', async () => {
    const silent = await listen(() => {});

    await expect(probeRegistry(npm(silent.url), { requestTimeoutMs: 100 })).resolves.toMatchObject({
      category: 'connection_failed',
    });
    expect(silent.requests).toHaveLength(1);
  });

  it('ends within the overall deadline even when single requests would wait longer', async () => {
    const silent = await listen(() => {});

    const result = await probeRegistry(npm(silent.url), {
      deadlineMs: 100,
      requestTimeoutMs: 30_000,
    });

    expect(result.category).toBe('connection_failed');
    expect(result.durationMs).toBeLessThan(5_000);
  });

  it('reports a refused connection and a host that does not resolve', async () => {
    const closed = await listen(answer(200));
    const { url } = closed;
    await new Promise((resolve) => servers.pop().close(resolve));

    await expect(probeRegistry(npm(url))).resolves.toMatchObject({ category: 'connection_failed' });

    const notFound = (hostname, _options, callback) =>
      callback(
        Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), { code: 'ENOTFOUND' }),
      );
    await expect(
      probeRegistry(npm('http://registry.invalid/npm'), { lookup: notFound }),
    ).resolves.toMatchObject({ category: 'host_not_resolved' });
  });

  it.each([
    'SELF_SIGNED_CERT_IN_CHAIN',
    'DEPTH_ZERO_SELF_SIGNED_CERT',
    'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
    'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
    'CERT_HAS_EXPIRED',
    'ERR_TLS_CERT_ALTNAME_INVALID',
  ])('reports the TLS failure %s as an untrusted certificate', async (code) => {
    const request = vi.fn().mockRejectedValue(Object.assign(new Error(code), { code }));

    await expect(
      probeRegistry(npm('https://nexus.example.com/npm'), { request }),
    ).resolves.toMatchObject({ category: 'certificate_not_trusted' });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('hands the custom CA certificate to every request', async () => {
    const request = vi.fn().mockResolvedValue({
      status: 200,
      contentType: 'application/json',
      location: null,
    });

    await probeRegistry({ ...npm('https://nexus.example.com/npm'), caPem: 'PEM' }, { request });

    expect(request).toHaveBeenCalledWith(expect.objectContaining({ caPem: 'PEM' }));
  });
});

describe('addresses that are never contacted', () => {
  it.each([
    ['http://169.254.169.254/latest/meta-data'],
    ['http://169.254.170.2/v2/credentials'],
    ['http://[fe80::1]/npm'],
    ['http://[fd00:ec2::254]/latest'],
    ['http://[::ffff:169.254.169.254]/latest'],
  ])('refuses the literal address in %s', async (url) => {
    await expect(probeRegistry(npm(url))).resolves.toMatchObject({
      category: 'address_not_allowed',
    });
  });

  it('refuses a name that resolves to a link-local address, without connecting', async () => {
    const lookup = vi.fn((_hostname, options, callback) =>
      options.all
        ? callback(null, [{ address: '169.254.169.254', family: 4 }])
        : callback(null, '169.254.169.254', 4),
    );

    await expect(
      probeRegistry(npm('http://metadata.example.test/npm'), { lookup, requestTimeoutMs: 500 }),
    ).resolves.toMatchObject({ category: 'address_not_allowed' });
    expect(lookup).toHaveBeenCalled();
  });

  it('refuses when any of several resolved addresses is link-local', () => {
    const done = vi.fn();
    guardedLookup((_hostname, _options, callback) =>
      callback(null, [
        { address: '10.0.0.5', family: 4 },
        { address: 'fe80::1', family: 6 },
      ]),
    )('mixed.example.test', { all: true }, done);

    expect(done).toHaveBeenCalledWith(expect.objectContaining({ code: 'EADDRNOTALLOWED' }));
  });

  it('allows private and public addresses', () => {
    expect(isRefusedAddress('10.1.2.3')).toBe(false);
    expect(isRefusedAddress('192.168.1.1')).toBe(false);
    expect(isRefusedAddress('fd12:3456::1')).toBe(false);
    expect(isRefusedAddress('nexus.example.com')).toBe(false);
  });
});

describe('error classification', () => {
  it.each([
    ['ENOTFOUND', 'host_not_resolved'],
    ['EAI_AGAIN', 'host_not_resolved'],
    ['ECONNREFUSED', 'connection_failed'],
    ['ETIMEDOUT', 'connection_failed'],
    ['ECONNRESET', 'connection_failed'],
    ['CERT_HAS_EXPIRED', 'certificate_not_trusted'],
    ['EADDRNOTALLOWED', 'address_not_allowed'],
    ['SOMETHING_ELSE', 'unexpected_answer'],
  ])('maps %s to %s', (code, category) => {
    expect(categoryOfError({ code })).toBe(category);
  });
});
