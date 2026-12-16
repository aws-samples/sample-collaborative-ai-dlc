import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import github from '../git-providers/github.js';

const host = 'git.example.org';
const repository = 'acme/app';
const uploadUrl = 'https://artifacts.s3.amazonaws.com/intent-upload';
const json = (body, headers = {}) =>
  new Response(JSON.stringify(body), {
    headers: { 'content-type': 'application/json', ...headers },
  });

describe('GitHub Enterprise issue attachments', () => {
  beforeEach(() => {
    vi.stubEnv('GITHUB_INSTANCE_SECRETS', JSON.stringify({ [host]: 'oauth-secret' }));
    vi.stubEnv(
      'GITHUB_INSTANCE_APP_SECRETS',
      JSON.stringify({ [host]: 'app-secret', [`${host}:8443`]: 'port-app-secret' }),
    );
  });
  afterEach(() => vi.unstubAllEnvs());

  // All transfers go through the real provider and byte-transfer helper; only
  // HTTP responses are simulated. Tokens stand in for resolved space bindings.
  const scenario = ({ instance = host, url, body, html = '', comment = false, download }) => {
    const fetchImpl = vi.fn(async (target, options) => {
      if (target === `https://${instance}/api/v3/repos/${repository}/issues/42`) {
        return json({
          number: 42,
          html_url: `https://${instance}/${repository}/issues/42`,
          body: comment ? 'See comments.' : (body ?? `[Spec](${url})`),
          body_html: comment ? '' : html,
          user: {},
          labels: [],
        });
      }
      if (target.includes('/issues/42/comments?')) {
        if (!comment) return json([]);
        if (target.endsWith('page=1'))
          return json([{ id: 1, body: 'First comment', user: {} }], {
            link: '<https://example.org/comments?page=2>; rel="next"',
          });
        return json([{ id: 2, body: body ?? `[Spec](${url})`, body_html: html, user: {} }]);
      }
      if (target === uploadUrl && options.method === 'PUT')
        return new Response('', { headers: { 'x-amz-version-id': 'stored-version' } });
      return download(target, options);
    });
    return { instance, token: 'oauth-token', fetchImpl };
  };

  const transfer = async (ctx) => {
    const repoId = `github:${ctx.instance}/${repository}`;
    const { attachments } = await github.issueAttachments(ctx, repoId, { number: 42 });
    expect(attachments).toHaveLength(1);
    const result = await github.issueAttachments(ctx, repoId, {
      number: 42,
      attachmentId: attachments[0].id,
      uploadUrl,
      maxBytes: 100,
    });
    return { attachments, result };
  };

  it.each([
    ['oauth-token', `https://${host}/user-attachments/files/123/spec.pdf`, false],
    ['app-installation-token', `https://${host}/user-attachments/files/123/spec.pdf`, true],
    ['oauth-token', `https://${host}/${repository}/files/123/spec.pdf`, true],
    ['app-installation-token', `https://${host}/${repository}/assets/123/spec.png`, false],
    ['oauth-token', `https://${host}/uploads/123/spec.pdf`, false],
    ['app-installation-token', `https://uploads.${host}/123/spec.pdf`, true],
  ])('downloads %s attachment %s (comment=%s)', async (token, url, comment) => {
    const ctx = scenario({
      url,
      comment,
      download: async (target) => {
        expect(target).toBe(url);
        return new Response('original-bytes', {
          headers: { 'content-type': 'application/pdf' },
        });
      },
    });
    ctx.token = token;
    const { result } = await transfer(ctx);
    expect(result).toMatchObject({
      status: 'downloaded',
      size: 14,
      versionId: 'stored-version',
      source: { url, commentId: comment ? '2' : null },
    });
    const request = ctx.fetchImpl.mock.calls.find(([target]) => target === url)[1];
    expect(request.redirect).toBe('manual');
    if (new URL(url).origin === `https://${host}`)
      expect(request.headers.Authorization).toBe(`Bearer ${token}`);
    else expect(request).not.toHaveProperty('headers');
    const upload = ctx.fetchImpl.mock.calls.find(([target]) => target === uploadUrl)[1];
    expect(upload.body.toString()).toBe('original-bytes');
    expect(upload.headers).not.toHaveProperty('Authorization');
  });

  it('uses the configured port and resolves an origin-relative attachment link', async () => {
    const instance = `${host}:8443`;
    const url = `https://${instance}/uploads/123/spec.pdf`;
    const ctx = scenario({
      instance,
      url,
      body: '[Spec](/uploads/123/spec.pdf)',
      download: async (target) => {
        expect(target).toBe(url);
        return new Response('bytes');
      },
    });
    expect((await transfer(ctx)).result.status).toBe('downloaded');
  });

  it.each(['issue', 'comment'])(
    'uses a signed URL for the same upload from the rendered %s',
    async (location) => {
      const url = `https://${host}/uploads/123/spec.png`;
      const signed = `https://uploads.${host}/123/spec.png?token=temporary&amp;raw=true`;
      const ctx = scenario({
        url,
        comment: location === 'comment',
        html: `<img src="https://uploads.${host}/123/other.png?token=other"><img src="${signed}">`,
        download: async (target) => {
          expect(target).toBe(signed.replace('&amp;', '&'));
          return new Response('image', { headers: { 'content-type': 'image/png' } });
        },
      });
      ctx.token = 'app-installation-token';
      const { attachments, result } = await transfer(ctx);
      expect(result.status).toBe('downloaded');
      expect(result.source.url).toBe(url);
      expect(JSON.stringify({ attachments, result })).not.toContain('temporary');
      expect(
        ctx.fetchImpl.mock.calls.find(([target]) => target === signed.replace('&amp;', '&'))[1],
      ).not.toHaveProperty('headers');
    },
  );

  it.each([
    `https://uploads.${host}/123/other.pdf`,
    `https://uploads.${host}.evil.test/123/spec.pdf`,
    `https://uploads.other.example.org/123/spec.pdf`,
    `https://uploads.${host}:8443/123/spec.pdf`,
    `https://${host}/login`,
  ])('does not substitute an unrelated rendered URL: %s', async (rendered) => {
    const url = `https://${host}/uploads/123/spec.pdf`;
    const ctx = scenario({
      url,
      html: `<a href="${rendered}">Spec</a>`,
      download: async (target) => {
        expect(target).toBe(url);
        return new Response('bytes');
      },
    });
    expect((await transfer(ctx)).result.status).toBe('downloaded');
  });

  it.each([
    '/uploads/123/spec.pdf?signature=value',
    `https://uploads.${host}:8443/123/spec.pdf?signature=value`,
  ])('follows an exact-instance signed redirect without forwarding auth: %s', async (location) => {
    const instance = `${host}:8443`;
    const url = `https://${instance}/user-attachments/files/123/spec.pdf`;
    const targetUrl = new URL(location, url).href;
    const ctx = scenario({
      instance,
      url,
      download: async (target, options) => {
        if (target === url) return new Response(null, { status: 302, headers: { location } });
        expect(target).toBe(targetUrl);
        expect(options).not.toHaveProperty('headers');
        return new Response('bytes');
      },
    });
    expect((await transfer(ctx)).result.status).toBe('downloaded');
  });

  it.each([
    'https://github.com/user-attachments/files/123/spec.pdf',
    `https://${host}:8443/uploads/123/spec.pdf`,
    `https://${host}.evil.test/uploads/123/spec.pdf`,
    'https://other.example.org/uploads/123/spec.pdf',
    `https://uploads.${host}.evil.test/123/spec.pdf`,
    `http://uploads.${host}/123/spec.pdf`,
    `https://user@uploads.${host}/123/spec.pdf`,
    `https://${host}/other/private/files/123/spec.pdf`,
    `https://${host}/api/v3/repos/other/private/contents/spec.pdf`,
    'https://169.254.169.254/latest/spec.pdf',
  ])('skips a foreign or unsafe file before requesting it: %s', async (url) => {
    const download = vi.fn();
    const ctx = scenario({ url, download });
    expect((await transfer(ctx)).result.status).toBe('skipped');
    expect(download).not.toHaveBeenCalled();
    expect(ctx.fetchImpl.mock.calls.some(([target]) => target === uploadUrl)).toBe(false);
  });

  it.each([
    `https://${host}/login`,
    `https://${host}/other/private/files/123/spec.pdf`,
    `https://uploads.${host}:8443/123/spec.pdf`,
    'https://uploads.other.example.org/123/spec.pdf',
    'https://github.com/user-attachments/files/123/spec.pdf',
    'http://169.254.169.254/latest/meta-data/',
  ])('rejects an unsafe redirect without a second download: %s', async (location) => {
    const url = `https://${host}/uploads/123/spec.pdf`;
    const download = vi.fn(async () => new Response(null, { status: 302, headers: { location } }));
    const ctx = scenario({ url, download });
    expect((await transfer(ctx)).result.status).toBe('failed');
    expect(download).toHaveBeenCalledTimes(1);
    expect(ctx.fetchImpl.mock.calls.some(([target]) => target === uploadUrl)).toBe(false);
  });

  it.each([401, 403, 404])('reports HTTP %s without uploading an error page', async (status) => {
    const ctx = scenario({
      url: `https://${host}/uploads/123/spec.pdf`,
      download: async () => new Response('denied', { status }),
    });
    expect((await transfer(ctx)).result).toMatchObject({
      status: 'failed',
      reason: expect.stringContaining('cannot access'),
    });
    expect(ctx.fetchImpl.mock.calls.some(([target]) => target === uploadUrl)).toBe(false);
  });
});
