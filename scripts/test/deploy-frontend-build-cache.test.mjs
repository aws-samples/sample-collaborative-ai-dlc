import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

const write = (path, value, mode = 0o644) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, value, { mode });
};
const git = (cwd, ...args) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

// A source repository with the real deploy script, a frontend whose fake build
// writes the committed source into dist/, and fake terraform, npm and aws.
const fixture = (t) => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'aidlc-frontend-cache-')));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const source = join(directory, 'source');
  const bin = join(directory, 'bin');
  write(
    join(source, 'scripts/deploy-frontend.sh'),
    readFileSync(join(root, 'scripts/deploy-frontend.sh')),
    0o755,
  );
  write(
    join(source, 'scripts/lib/terraform-outputs.sh'),
    readFileSync(join(root, 'scripts/lib/terraform-outputs.sh')),
  );
  write(join(source, 'scripts/lib/ui.sh'), readFileSync(join(root, 'scripts/lib/ui.sh')));
  write(
    join(source, 'scripts/generate-env.sh'),
    '#!/usr/bin/env bash\nprintf \'VITE_API_BASE_URL="%s"\\n\' "$FAKE_API_URL" > "$(dirname "$0")/../frontend/.env"\n',
    0o755,
  );
  write(join(source, 'terraform/environments/dev.tfvars'), 'environment = "dev"\n');
  write(
    join(source, '.gitignore'),
    '.env\n.env.local\nnode_modules\ndist\nfrontend/public/branding/\n',
  );
  write(join(source, 'package.json'), '{"version":"1.0.0"}\n');
  write(join(source, 'frontend/package.json'), '{}\n');
  write(join(source, 'frontend/src/main.js'), 'export default 1;\n');
  git(source, 'init', '--quiet');
  git(source, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'add', '.');
  git(
    source,
    '-c',
    'user.name=t',
    '-c',
    'user.email=t@example.invalid',
    'commit',
    '--quiet',
    '-m',
    'init',
  );
  write(
    join(bin, 'terraform'),
    `#!/usr/bin/env bash
case "$*" in
  "output -json") echo '{"environment":{"value":"dev"},"s3_bucket_name":{"value":"frontend-bucket"}}' ;;
  "output -raw environment") echo dev ;;
  "output -raw s3_bucket_name") echo frontend-bucket ;;
  *) exit 1 ;;
esac
`,
    0o755,
  );
  write(
    join(bin, 'npm'),
    `#!/usr/bin/env bash
printf 'npm %s\\n' "$*" >> "$AIDLC_COMMAND_LOG"
if [[ "$*" == "run build -- --logLevel warn" ]]; then
  mkdir -p dist/assets
  { cat src/main.js ../package.json .env*; cat public/branding/* 2>/dev/null; env | grep -E '^(VITE_|NODE_ENV=)' | sort; } > dist/index.html
  cp src/main.js dist/assets/main-1.js
fi
`,
    0o755,
  );
  write(
    join(bin, 'aws'),
    '#!/usr/bin/env bash\nprintf \'aws %s\\n\' "$*" >> "$AIDLC_COMMAND_LOG"\n',
    0o755,
  );
  const cache = join(directory, 'data/frontend-build');
  let runs = 0;
  // Each deployment runs from a new clone, as the installer does.
  const deploy = (env = {}) => {
    const checkout = join(directory, `checkout-${(runs += 1)}`);
    git(directory, 'clone', '--quiet', source, checkout);
    env.beforeDeploy?.(checkout);
    const log = join(directory, `commands-${runs}.log`);
    writeFileSync(log, '');
    const result = spawnSync('bash', [join(checkout, 'scripts/deploy-frontend.sh'), 'dev'], {
      cwd: checkout,
      encoding: 'utf8',
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        HOME: directory,
        FAKE_API_URL: 'https://api.example.invalid',
        AIDLC_COMMAND_LOG: log,
        AIDLC_FRONTEND_BUILD_CACHE: cache,
        ...Object.fromEntries(Object.entries(env).filter(([key]) => key !== 'beforeDeploy')),
      },
    });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const commands = readFileSync(log, 'utf8').trim().split('\n');
    return {
      ...result,
      built: commands.includes('npm run build -- --logLevel warn'),
      checkout,
      commands,
      page: readFileSync(join(checkout, 'frontend/dist/index.html'), 'utf8'),
    };
  };
  const commit = (path, value) => {
    write(join(source, path), value);
    git(
      source,
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@example.invalid',
      'commit',
      '--quiet',
      '-am',
      path,
    );
  };
  return { cache, commit, deploy, source };
};

test('an unchanged frontend reuses the previous build from a new checkout', (t) => {
  const { cache, deploy } = fixture(t);
  const first = deploy();
  assert.equal(first.built, true);
  assert.ok(existsSync(join(cache, 'build/key')));

  // A reused build is copied with new times, so the sync uploads the entry
  // point even when the bucket holds a newer one of the same size.
  utimesSync(join(cache, 'build/dist/index.html'), new Date(0), new Date(0));
  const second = deploy();
  assert.equal(second.built, false, second.commands.join('\n'));
  assert.ok(
    statSync(join(second.checkout, 'frontend/dist/index.html')).mtimeMs > Date.now() - 60_000,
  );
  assert.ok(!second.commands.some((command) => command.startsWith('npm ')));
  assert.match(
    second.stdout,
    /^Frontend sources and settings unchanged; reusing the previous build$/m,
  );
  // The cache path names the home folder; the output leaves it out.
  assert.ok(!second.stdout.includes(cache), second.stdout);
  assert.equal(second.page, first.page);
  // Hashed chunks are compared by size, so a rebuild does not upload them again.
  assert.ok(
    second.commands.some((command) => /^aws s3 sync dist\/assets\/ .*--size-only/.test(command)),
  );
  // The entry point keeps the same size across builds, so it is never compared by size.
  const entryPointSync = second.commands.find((command) =>
    command.startsWith('aws s3 sync dist/ '),
  );
  assert.ok(entryPointSync && !entryPointSync.includes('--size-only'), entryPointSync);
});

test('every build input invalidates the reused build', async (t) => {
  const cases = {
    'committed source': ({ commit }) => {
      commit('frontend/src/main.js', 'export default 2;\n');
      return {};
    },
    'root package version': ({ commit }) => {
      commit('package.json', '{"version":"1.0.1"}\n');
      return {};
    },
    'local Vite settings': () => ({
      beforeDeploy: (checkout) => write(join(checkout, 'frontend/.env.local'), 'VITE_X=1\n'),
    }),
    'generated settings': () => ({ FAKE_API_URL: 'https://other.example.invalid' }),
    'VITE_ environment': () => ({ VITE_BRAND_NAME: 'Other' }),
    NODE_ENV: () => ({ NODE_ENV: 'development' }),
    'branding assets': (_, directory) => {
      const branding = join(directory, 'branding');
      write(join(branding, 'brand.css'), 'body{}\n');
      return { AIDLC_BRANDING_DIR: branding };
    },
  };
  for (const [name, change] of Object.entries(cases)) {
    await t.test(name, (subtest) => {
      const setup = fixture(subtest);
      const before = setup.deploy();
      const env = change(setup, dirname(setup.cache));
      const after = setup.deploy(env);
      assert.equal(after.built, true, `${name} must rebuild`);
      assert.notEqual(after.page, before.page);
      // The new build replaces the cached one.
      assert.equal(setup.deploy(env).built, false);
    });
  }
});

test('a branding file that is a symlink invalidates the build when its target changes', (t) => {
  const { cache, deploy } = fixture(t);
  const target = join(dirname(cache), 'brand-target.css');
  const branding = join(dirname(cache), 'branding');
  write(target, 'body{color:red}\n');
  mkdirSync(branding, { recursive: true });
  symlinkSync(target, join(branding, 'brand.css'));
  const env = { AIDLC_BRANDING_DIR: branding };
  const before = deploy(env);
  assert.equal(deploy(env).built, false);
  write(target, 'body{color:blue}\n');
  const after = deploy(env);
  assert.equal(after.built, true);
  assert.notEqual(after.page, before.page);
});

test('a checkout that is not a Git checkout builds without replacing the cache', (t) => {
  const { cache, deploy } = fixture(t);
  deploy();
  const key = readFileSync(join(cache, 'build/key'), 'utf8');
  const result = deploy({
    beforeDeploy: (checkout) => rmSync(join(checkout, '.git'), { recursive: true }),
  });
  assert.equal(result.built, true);
  assert.match(result.stdout, /\(the checkout has local changes or is not a Git checkout\)/);
  assert.equal(readFileSync(join(cache, 'build/key'), 'utf8'), key);
});

test('a save replaces the build with its key and removes only old staging folders', (t) => {
  const { cache, commit, deploy } = fixture(t);
  deploy();
  const oldStaging = join(cache, '.staging.old');
  const newStaging = join(cache, '.staging.new');
  mkdirSync(oldStaging);
  mkdirSync(newStaging);
  const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
  utimesSync(oldStaging, twoHoursAgo, twoHoursAgo);
  commit('frontend/src/main.js', 'export default 4;\n');
  const result = deploy();
  assert.equal(result.built, true);
  assert.ok(!existsSync(oldStaging));
  assert.ok(existsSync(newStaging));
  assert.match(readFileSync(join(cache, 'build/dist/index.html'), 'utf8'), /export default 4/);
  assert.equal(deploy().built, false);
});

test('a cached build replaced during the copy is not uploaded', (t) => {
  const { cache, deploy } = fixture(t);
  deploy();
  // Another installer run saves its own build while this one copies the cache.
  write(
    join(dirname(dirname(cache)), 'bin/cp'),
    `#!/usr/bin/env bash
[[ "$2" == "${join(cache, 'build')}" ]] && echo other-key > "$2/key"
exec /bin/cp "$@"
`,
    0o755,
  );
  const result = deploy();
  assert.equal(result.built, true);
  assert.match(result.stdout, /\(the previous build could not be reused\)/);
});

test('a cached build that cannot be read builds again', { skip: process.getuid?.() === 0 }, (t) => {
  const { cache, deploy } = fixture(t);
  deploy();
  const dist = join(cache, 'build/dist');
  chmodSync(dist, 0);
  try {
    const result = deploy();
    assert.equal(result.built, true);
    assert.match(result.stdout, /\(the previous build could not be reused\)/);
  } finally {
    chmodSync(dist, 0o755);
  }
});

test('a change to the build commands invalidates the reused build', (t) => {
  // A branch install deploys commits that keep the version: only the
  // script that runs npm ci and the build changes.
  const { commit, deploy, source } = fixture(t);
  deploy();
  const script = join(source, 'scripts/deploy-frontend.sh');
  commit('scripts/deploy-frontend.sh', `${readFileSync(script, 'utf8')}\n# another build flag\n`);
  const changed = deploy();
  assert.equal(changed.built, true);
  assert.match(changed.stdout, /\(the frontend sources or settings changed\)/);
  assert.equal(deploy().built, false);
});

test('a checkout with local changes builds without reading or replacing the cache', (t) => {
  const { cache, deploy } = fixture(t);
  deploy();
  const key = readFileSync(join(cache, 'build/key'), 'utf8');
  const dirty = deploy({
    beforeDeploy: (checkout) =>
      write(join(checkout, 'frontend/src/main.js'), 'export default 3;\n'),
  });
  assert.equal(dirty.built, true);
  assert.match(dirty.page, /export default 3/);
  assert.equal(readFileSync(join(cache, 'build/key'), 'utf8'), key);
  assert.equal(deploy().built, false);
});

test('a cache without its build, or no cache directory, builds again', (t) => {
  const { cache, deploy } = fixture(t);
  deploy();
  rmSync(join(cache, 'build/key'));
  assert.equal(deploy().built, true);
  assert.equal(deploy().built, false);
  rmSync(join(cache, 'build/dist'), { recursive: true });
  assert.equal(deploy().built, true);
  assert.equal(deploy().built, false);
  assert.equal(deploy({ AIDLC_FRONTEND_BUILD_CACHE: '' }).built, true);
});

test('a cache that cannot be written only warns', (t) => {
  const { cache, deploy } = fixture(t);
  write(cache, 'not a directory\n');
  const result = deploy();
  assert.equal(result.built, true);
  assert.match(
    result.stdout,
    /^Warning: could not save the frontend build; the next deployment builds again$/m,
  );
  assert.match(result.commands.join('\n'), /^npm ci --ignore-scripts --no-fund$/m);
  assert.ok(!result.stdout.includes(cache), result.stdout);
});

test('the installer keeps the frontend build in its data directory', () => {
  assert.match(
    readFileSync(join(root, 'scripts/install.sh'), 'utf8'),
    /AIDLC_FRONTEND_BUILD_CACHE="\$DATA_ROOT\/frontend-build"[\s\\]+"\$checkout\/scripts\/deploy-frontend\.sh"/,
  );
});
