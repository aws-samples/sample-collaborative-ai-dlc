// Connection test of one package registry, run inside the agent runtime so it
// uses the network the agents use. Reports a category only: no response body
// is read and nothing from the answer except the status, the content type and
// the host of a redirect leaves this module.

import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { PYTHON_TOKEN_USERNAME, TEST_CATEGORY } from '../shared/package-registries.js';

const REQUEST_TIMEOUT_MS = 8_000;
const DEFAULT_DEADLINE_MS = 20_000;
const MAX_REDIRECTS = 3;
const USER_AGENT = 'aidlc-registry-test';

// Link-local addresses and the instance metadata endpoints are never contacted.
const refused = new net.BlockList();
refused.addSubnet('169.254.0.0', 16, 'ipv4');
refused.addSubnet('fe80::', 10, 'ipv6');
refused.addAddress('fd00:ec2::254', 'ipv6');

export const isRefusedAddress = (address) => {
  const family = net.isIP(address);
  if (family === 0) return false;
  return refused.check(address, family === 6 ? 'ipv6' : 'ipv4');
};

const addressNotAllowed = () =>
  Object.assign(new Error('Address is not allowed'), { code: 'EADDRNOTALLOWED' });

/** dns.lookup that fails when the name resolves to a refused address. */
export const guardedLookup =
  (lookup = dns.lookup) =>
  (hostname, options, callback) => {
    const done = typeof options === 'function' ? options : callback;
    const settings = typeof options === 'function' ? {} : options;
    lookup(hostname, settings, (error, address, family) => {
      if (error) return done(error);
      const addresses = Array.isArray(address) ? address.map((entry) => entry.address) : [address];
      if (addresses.some(isRefusedAddress)) return done(addressNotAllowed());
      return done(null, address, family);
    });
  };

const CERTIFICATE_CODES = new Set([
  'CERT_CHAIN_TOO_LONG',
  'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID',
  'CERT_REJECTED',
  'CERT_REVOKED',
  'CERT_SIGNATURE_FAILURE',
  'CERT_UNTRUSTED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'HOSTNAME_MISMATCH',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
]);
const RESOLUTION_CODES = new Set(['ENOTFOUND', 'EAI_AGAIN', 'EAI_NONAME', 'EAI_NODATA']);
const CONNECTION_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EPIPE',
  'ETIMEDOUT',
  'ERR_SOCKET_CONNECTION_TIMEOUT',
  'UND_ERR_CONNECT_TIMEOUT',
]);

export const categoryOfError = (error) => {
  const code = String(error?.code ?? '');
  if (code === 'EADDRNOTALLOWED') return TEST_CATEGORY.ADDRESS_NOT_ALLOWED;
  if (RESOLUTION_CODES.has(code)) return TEST_CATEGORY.HOST_NOT_RESOLVED;
  if (CERTIFICATE_CODES.has(code)) return TEST_CATEGORY.CERTIFICATE_NOT_TRUSTED;
  if (CONNECTION_CODES.has(code)) return TEST_CATEGORY.CONNECTION_FAILED;
  return TEST_CATEGORY.UNEXPECTED_ANSWER;
};

/**
 * One GET. Resolves with `{ status, contentType, location }` as soon as the
 * response head arrives; the body is discarded unread.
 */
export const headRequest = ({ url, headers, caPem, timeoutMs, lookup, signal }) =>
  new Promise((resolve, reject) => {
    const target = new URL(url);
    if (isRefusedAddress(target.hostname.replace(/^\[|\]$/g, ''))) {
      reject(addressNotAllowed());
      return;
    }
    const secure = target.protocol === 'https:';
    const request = (secure ? https : http).request(
      target,
      {
        method: 'GET',
        headers,
        agent: false,
        lookup: guardedLookup(lookup),
        timeout: timeoutMs,
        signal,
        ...(secure && caPem ? { ca: [...tls.rootCertificates, caPem] } : {}),
      },
      (response) => {
        const result = {
          status: response.statusCode ?? 0,
          contentType: String(response.headers['content-type'] ?? '').toLowerCase(),
          location: response.headers.location ?? null,
        };
        response.destroy();
        resolve(result);
      },
    );
    request.on('timeout', () => {
      request.destroy(Object.assign(new Error('Request timed out'), { code: 'ETIMEDOUT' }));
    });
    request.on('error', reject);
    request.end();
  });

const basic = (user, secret) =>
  `Basic ${Buffer.from(`${user}:${secret}`, 'utf8').toString('base64')}`;

const authorizationFor = ({ family, auth = {} }) => {
  if (auth.kind === 'basic') return basic(auth.username ?? '', auth.password ?? '');
  if (auth.kind === 'token') {
    return family === 'python'
      ? basic(PYTHON_TOKEN_USERNAME, auth.token ?? '')
      : `Bearer ${auth.token ?? ''}`;
  }
  return null;
};

const isJson = (contentType) => contentType.includes('json');
const anySuccess = () => true;

// The requests that show a URL answers as a registry of its family. The first
// one that succeeds passes the test. A Maven repository has no protocol
// endpoint of its own, so any successful answer at its URL counts.
const CHECKS = {
  npm: [
    {
      path: '/-/v1/search?text=aidlc-connection-test&size=1',
      accept: 'application/json',
      matches: isJson,
    },
    { path: '/-/ping', accept: 'application/json', matches: isJson },
    { path: '/', accept: 'application/json', matches: isJson },
  ],
  maven: [
    { path: '/', accept: '*/*', matches: anySuccess },
    {
      path: '/org/apache/maven/plugins/maven-clean-plugin/maven-metadata.xml',
      accept: '*/*',
      matches: anySuccess,
    },
  ],
  python: [
    {
      path: '/',
      accept: 'application/vnd.pypi.simple.v1+json, text/html;q=0.5',
      matches: (contentType) => contentType.includes('pypi.simple') || contentType.includes('html'),
    },
    {
      path: '/pip/',
      accept: 'application/vnd.pypi.simple.v1+json, text/html;q=0.5',
      matches: (contentType) => contentType.includes('pypi.simple') || contentType.includes('html'),
    },
  ],
};

const sameOrigin = (a, b) => a.protocol === b.protocol && a.host === b.host;

const runCheck = async (check, definition, options) => {
  const authorization = authorizationFor(definition);
  let url = `${definition.url}${check.path}`;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const response = await options.request({
      url,
      headers: {
        accept: check.accept,
        'user-agent': USER_AGENT,
        ...(authorization ? { authorization } : {}),
      },
      caPem: definition.caPem ?? null,
      timeoutMs: options.requestTimeoutMs,
      lookup: options.lookup,
      signal: options.signal,
    });
    if (response.status >= 300 && response.status < 400 && response.location) {
      const current = new URL(url);
      let next;
      try {
        next = new URL(response.location, current);
      } catch {
        return { category: TEST_CATEGORY.UNEXPECTED_ANSWER };
      }
      // Credentials are never sent to another host: a cross-host redirect ends the test.
      if (!sameOrigin(current, next)) {
        return { category: TEST_CATEGORY.UNEXPECTED_ANSWER, redirectHost: next.hostname };
      }
      url = next.toString();
      continue;
    }
    if (response.status === 401 || response.status === 403 || response.status === 407) {
      return { category: TEST_CATEGORY.CREDENTIALS_REJECTED };
    }
    if (response.status >= 200 && response.status < 300) {
      return check.matches(response.contentType)
        ? { category: TEST_CATEGORY.PASSED }
        : { category: TEST_CATEGORY.NOT_A_REGISTRY };
    }
    if (response.status === 404 || response.status === 405 || response.status === 410) {
      return { category: TEST_CATEGORY.NOT_A_REGISTRY };
    }
    return { category: TEST_CATEGORY.UNEXPECTED_ANSWER };
  }
  return { category: TEST_CATEGORY.UNEXPECTED_ANSWER };
};

/**
 * Test one registry. `definition`: `{ family, url, auth: { kind, username,
 * password | token }, caPem }`. Always resolves, within `deadlineMs`, with
 * `{ category, redirectHost?, durationMs }`.
 */
export const probeRegistry = async (
  definition,
  {
    request = headRequest,
    lookup,
    deadlineMs = DEFAULT_DEADLINE_MS,
    requestTimeoutMs = REQUEST_TIMEOUT_MS,
    now = Date.now,
  } = {},
) => {
  const startedAt = now();
  const controller = new AbortController();
  const finish = (result) => ({ ...result, durationMs: now() - startedAt });
  let timer;
  const deadline = new Promise((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve({ category: TEST_CATEGORY.CONNECTION_FAILED });
    }, deadlineMs);
  });
  const run = async () => {
    const options = { request, lookup, requestTimeoutMs, signal: controller.signal };
    let outcome = { category: TEST_CATEGORY.NOT_A_REGISTRY };
    for (const check of CHECKS[definition.family] ?? []) {
      try {
        outcome = await runCheck(check, definition, options);
      } catch (error) {
        return { category: categoryOfError(error) };
      }
      // Only "not a registry" is worth another path; every other answer is final.
      if (outcome.category !== TEST_CATEGORY.NOT_A_REGISTRY) return outcome;
    }
    return outcome;
  };
  try {
    return finish(await Promise.race([run(), deadline]));
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
};
