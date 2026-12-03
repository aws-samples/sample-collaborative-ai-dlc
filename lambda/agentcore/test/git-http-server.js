// Shared by tests that run real Git against a local HTTP remote.
import { execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { devNull } from 'node:os';
import path from 'node:path';

// Inside a Git hook, GIT_DIR and GIT_INDEX_FILE name the repository being
// committed. Commands that build fixtures must never inherit them, nor the
// configuration of whoever runs the tests.
export const cleanGitEnv = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
  GIT_CONFIG_GLOBAL: devNull,
  GIT_CONFIG_NOSYSTEM: '1',
};

export const gitHttpBackend = path.join(
  execFileSync('git', ['--exec-path'], { env: cleanGitEnv, encoding: 'utf8' }).trim(),
  'git-http-backend',
);

// Git's own smart-HTTP server behind Basic authentication: it serves the bare
// repositories below `projectRoot` to requests that carry `credential`
// (`user:password`) and asks everyone else to authenticate. With `null` for
// the credential it serves everyone, as a public repository is served.
export const startGitServer = async (projectRoot, credential) => {
  const expected =
    credential === null ? null : `Basic ${Buffer.from(credential).toString('base64')}`;
  const server = createServer((req, res) => {
    if (expected && req.headers.authorization !== expected) {
      req.resume();
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="test"' });
      res.end();
      return;
    }
    const url = new URL(req.url, 'http://localhost');
    const cgi = spawn(gitHttpBackend, [], {
      env: {
        ...cleanGitEnv,
        GIT_PROJECT_ROOT: projectRoot,
        GIT_HTTP_EXPORT_ALL: '1',
        REQUEST_METHOD: req.method,
        PATH_INFO: url.pathname,
        QUERY_STRING: url.search.slice(1),
        CONTENT_TYPE: req.headers['content-type'] ?? '',
        CONTENT_LENGTH: req.headers['content-length'] ?? '',
        HTTP_CONTENT_ENCODING: req.headers['content-encoding'] ?? '',
        REMOTE_USER: 'test',
        REMOTE_ADDR: '127.0.0.1',
      },
    });
    req.pipe(cgi.stdin);
    let head = Buffer.alloc(0);
    let headersSent = false;
    cgi.stdout.on('data', (chunk) => {
      if (headersSent) {
        res.write(chunk);
        return;
      }
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf('\r\n\r\n');
      if (end === -1) return;
      let status = 200;
      const headers = {};
      for (const line of head.subarray(0, end).toString().split('\r\n')) {
        const name = line.slice(0, line.indexOf(':'));
        const value = line.slice(line.indexOf(':') + 1).trim();
        if (name.toLowerCase() === 'status') status = Number.parseInt(value, 10);
        else headers[name] = value;
      }
      res.writeHead(status, headers);
      res.write(head.subarray(end + 4));
      headersSent = true;
    });
    cgi.stdout.on('end', () => res.end());
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(resolve);
      }),
  };
};
