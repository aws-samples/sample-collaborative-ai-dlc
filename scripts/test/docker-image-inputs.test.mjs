import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = fileURLToPath(new URL('../../', import.meta.url));
const context = join(root, 'lambda');
const terraformAvailable = spawnSync('terraform', ['version'], { stdio: 'ignore' }).status === 0;

const images = [
  {
    name: 'agentcore',
    module: 'terraform/modules/compute/agentcore',
    prefix: 'agentcore',
    filesLocal: 'agentcore_files',
    dockerfile: 'agentcore/Dockerfile',
  },
  {
    name: 'yjs-server',
    module: 'terraform/modules/realtime/yjs-server',
    prefix: 'yjs',
    filesLocal: 'yjs_files',
    dockerfile: 'yjs-server/Dockerfile',
  },
];

// BuildKit reads <Dockerfile>.dockerignore instead of the context's
// .dockerignore when it exists.
const ignoreFileFor = (contextDir, dockerfile) =>
  existsSync(join(contextDir, `${dockerfile}.dockerignore`))
    ? `${dockerfile}.dockerignore`
    : '.dockerignore';

// Same translation as moby/patternmatcher: `*` and `?` stop at a slash, a
// trailing `**` matches everything, and `**/` matches any number of folders.
const patternRegExp = (pattern) => {
  let source = '';
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index];
    if (char === '*' && pattern[index + 1] === '*') {
      index += pattern[index + 2] === '/' ? 2 : 1;
      source += index + 1 >= pattern.length ? '.*' : '(.*/)?';
    } else if (char === '*') {
      source += '[^/]*';
    } else if (char === '?') {
      source += '[^/]';
    } else {
      source += char.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${source}$`);
};

const readIgnoreRules = (contextDir, ignoreFile) =>
  readFileSync(join(contextDir, ignoreFile), 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))
    .map((line) => {
      const isException = line.startsWith('!');
      const pattern = posix.normalize(line.replace(/^!/, '')).replace(/^\/|\/$/g, '');
      return { isException, pattern, regExp: patternRegExp(pattern) };
    });

const pathAndParents = (path) =>
  path.split('/').map((_, index, parts) => parts.slice(0, index + 1).join('/'));

// moby/patternmatcher MatchesOrParentMatches: the last rule that matches the
// path or one of its parent folders decides.
const isIgnored = (path, rules) => {
  let ignored = false;
  for (const rule of rules) {
    if (rule.isException !== ignored) continue;
    const matches = pathAndParents(path).some((candidate) => rule.regExp.test(candidate));
    if (matches) ignored = !rule.isException;
  }
  return ignored;
};

// An ignored folder can still hold files an exception rule puts back.
const canHoldException = (folder, rules) =>
  rules.some((rule) => rule.isException && rule.pattern.startsWith(`${folder}/`));

const walk = (contextDir, folder, rules) =>
  readdirSync(join(contextDir, folder), { withFileTypes: true }).flatMap((entry) => {
    const path = folder ? `${folder}/${entry.name}` : entry.name;
    if (!entry.isDirectory()) return isIgnored(path, rules) ? [] : [path];
    if (isIgnored(path, rules) && !canHoldException(path, rules)) return [];
    return walk(contextDir, path, rules);
  });

const cannotModel = (text, what) => `${text}: ${what} this test cannot model`;

// Splits a Dockerfile into instructions as BuildKit does: parser directives
// first, comment and empty lines dropped, a line ending in a backslash joined
// with the next one, and the keyword in any case.
const dockerfileInstructions = (text) => {
  const instructions = [];
  let pending = '';
  let directives = true;
  for (const line of text.split(/\r?\n/)) {
    const directive = directives && /^#\s*([a-z]+)\s*=/i.exec(line);
    if (directive) {
      // escape changes the continuation character; syntax swaps the frontend.
      assert.ok(
        !['escape', 'syntax'].includes(directive[1].toLowerCase()),
        cannotModel(line, 'a directive'),
      );
      continue;
    }
    directives = false;
    if (/^\s*#/.test(line) || !line.trim()) continue;
    const continued = /\\[ \t]*$/.test(line);
    pending += continued ? line.replace(/\\[ \t]*$/, '') : line;
    if (continued) continue;
    const [, keyword, args] = /^\s*(\S+)\s*(.*)$/s.exec(pending);
    instructions.push({ keyword: keyword.toUpperCase(), args: args.trim(), text: pending.trim() });
    pending = '';
  }
  assert.equal(pending, '', 'the Dockerfile must not end in a continued line');
  return instructions;
};

// Leading --name[=value] flags of an instruction, and the rest. A variable in
// a flag value can change what the flag reads, so it is refused.
const splitFlags = (args, text) => {
  const flags = [];
  let rest = args;
  let flag;
  while ((flag = /^--([a-z-]+)(?:=(\S*))?\s*/.exec(rest))) {
    assert.ok(!flag[0].includes('$'), cannotModel(text, 'a variable in a flag'));
    flags.push({ name: flag[1], value: flag[2] ?? '' });
    rest = rest.slice(flag[0].length);
  }
  return { flags, rest };
};

const archive = /\.(tar|tgz|tbz2?|txz|tzst|gz|bz2|xz|zst)$/i;

// The context paths a COPY or ADD takes. COPY --from takes them from a stage
// or an image instead.
const copySources = ({ keyword, args, text }) => {
  const { flags, rest } = splitFlags(args, text);
  if (flags.some((flag) => flag.name === 'from')) return [];
  for (const { name } of flags) {
    assert.ok(['chown', 'chmod', 'link'].includes(name), cannotModel(text, `--${name}`));
  }
  assert.ok(!rest.startsWith('<<'), cannotModel(text, 'a heredoc'));
  const words = rest.startsWith('[') ? JSON.parse(rest) : rest.split(/\s+/);
  assert.ok(words.length >= 2, `${text}: a source and a destination are required`);
  const sources = words.slice(0, -1);
  for (const source of sources) {
    assert.ok(!source.includes('$'), cannotModel(text, 'a variable'));
    if (keyword !== 'ADD') continue;
    assert.ok(!/^[a-z][\w+.-]*:\/\/|^git@/i.test(source), cannotModel(text, 'a remote source'));
    assert.ok(!archive.test(source), cannotModel(text, 'an archive ADD extracts'));
  }
  return sources;
};

// The context paths a RUN reads through a bind mount. A mount with from=
// reads a stage or an image, and the other mount types read no context.
const runMountSources = ({ args, text }) => {
  const { flags, rest } = splitFlags(args, text);
  assert.ok(!/<<-?\s*["']?\w/.test(rest), cannotModel(text, 'a heredoc'));
  return flags.flatMap(({ name, value }) => {
    assert.ok(['mount', 'network', 'security'].includes(name), cannotModel(text, `--${name}`));
    if (name !== 'mount') return [];
    const options = Object.fromEntries(
      value
        .split(',')
        .map((option) => [option.split('=')[0], option.split('=').slice(1).join('=')]),
    );
    if ((options.type ?? 'bind') !== 'bind' || 'from' in options) return [];
    return [options.source ?? options.src ?? '.'];
  });
};

// Instructions that read nothing from the build context. ONBUILD is not one:
// BuildKit runs its trigger in a later stage of the same Dockerfile that
// starts FROM this one, and the trigger can be a COPY.
const contextFree = new Set([
  'ARG',
  'CMD',
  'ENTRYPOINT',
  'ENV',
  'EXPOSE',
  'FROM',
  'HEALTHCHECK',
  'LABEL',
  'SHELL',
  'STOPSIGNAL',
  'USER',
  'VOLUME',
  'WORKDIR',
]);

// The context paths an instruction reads. It fails on anything it cannot
// model, so a new kind of read cannot pass unchecked.
const contextReads = (instruction) => {
  if (['COPY', 'ADD'].includes(instruction.keyword)) return copySources(instruction);
  if (instruction.keyword === 'RUN') return runMountSources(instruction);
  assert.ok(contextFree.has(instruction.keyword), cannotModel(instruction.text, 'an instruction'));
  return [];
};

const filesForSource = (contextDir, source, rules) => {
  // Sources are relative to the context root, even with a leading slash.
  const normalized = posix.normalize(source).replace(/^\/+|\/+$/g, '');
  const path = normalized === '.' ? '' : normalized;
  assert.ok(!/[[\]]/.test(path) && !path.includes('**'), cannotModel(source, 'a pattern'));
  if (/[*?]/.test(path)) {
    const folder = posix.dirname(path) === '.' ? '' : posix.dirname(path);
    assert.ok(!/[*?]/.test(folder), cannotModel(source, 'a pattern in a folder name'));
    const name = patternRegExp(posix.basename(path));
    return readdirSync(join(contextDir, folder))
      .filter((entry) => name.test(entry))
      .flatMap((entry) => filesForSource(contextDir, folder ? `${folder}/${entry}` : entry, rules));
  }
  if (statSync(join(contextDir, path)).isDirectory()) return walk(contextDir, path, rules);
  return isIgnored(path, rules) ? [] : [path];
};

// The build arguments the Dockerfile declares: every name of every ARG.
const dockerfileArgs = (text) =>
  [
    ...new Set(
      dockerfileInstructions(text)
        .filter(({ keyword }) => keyword === 'ARG')
        .flatMap(({ args }) => args.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? [])
        .map((word) => word.split('=')[0]),
    ),
  ].toSorted();

// Every file the build reads: what the COPY and ADD instructions and the RUN
// bind mounts take from the context after the ignore file, the Dockerfile and
// the ignore file itself.
const dockerBuildInputs = ({ dockerfile }, contextDir = context) => {
  const ignoreFile = ignoreFileFor(contextDir, dockerfile);
  const rules = readIgnoreRules(contextDir, ignoreFile);
  const instructions = dockerfileInstructions(readFileSync(join(contextDir, dockerfile), 'utf8'));
  const read = instructions
    .flatMap(contextReads)
    .flatMap((source) => filesForSource(contextDir, source, rules));
  return [...new Set([...read, dockerfile, ignoreFile])].toSorted();
};

const localsBlock = (text, name) => {
  const block = text
    .split(/^(?=locals \{)/m)
    .map((part) => part.slice(0, part.indexOf('\n}\n') + 3))
    .find((part) => part.startsWith('locals {') && new RegExp(`^  ${name}\\s+=`, 'm').test(part));
  assert.ok(block, `a locals block must define ${name}`);
  return block;
};

// Evaluates one of the module's own locals with Terraform, with contextDir as
// lambda/, so the test uses fileset() and regexall() themselves instead of a
// copy of their rules.
const terraformLocal = ({ module }, name, contextDir = context) => {
  const dir = mkdtempSync(join(tmpdir(), 'aidlc-image-inputs-'));
  try {
    const moduleDir = join(dir, module);
    mkdirSync(moduleDir, { recursive: true });
    symlinkSync(contextDir, join(dir, 'lambda'));
    const text = readFileSync(join(root, module, 'main.tf'), 'utf8');
    writeFileSync(join(moduleDir, 'main.tf'), localsBlock(text, name));
    const result = spawnSync('terraform', ['console', '-no-color'], {
      cwd: moduleDir,
      encoding: 'utf8',
      input: `jsonencode(local.${name})\n`,
    });
    const output = `${result.stdout}${result.stderr}`.trim();
    assert.match(output, /^"\[/, `terraform console cannot evaluate local.${name}:\n${output}`);
    return JSON.parse(JSON.parse(output)).toSorted();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

// A build context in a temporary folder, for the Dockerfile forms the real
// images do not use yet.
const withContext = (files, callback) => {
  const dir = mkdtempSync(join(tmpdir(), 'aidlc-image-context-'));
  try {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text);
    }
    return callback(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

const fixtureInputs = (dockerfile, directives = '') =>
  withContext(
    {
      '.dockerignore': '**/test\n',
      'app/a.js': '',
      'app/b.js': '',
      'app/test/a.test.js': '',
      'app/Dockerfile': `${directives}FROM node\n${dockerfile}\n`,
    },
    (dir) => dockerBuildInputs({ dockerfile: 'app/Dockerfile' }, dir),
  );

const fixed = ['.dockerignore', 'app/Dockerfile'];

for (const [name, dockerfile, read] of [
  ['a COPY continued on the next line', 'COPY --chown=node:node \\\n    app/a.js ./', ['app/a.js']],
  ['a comment inside a continued COPY', 'COPY \\\n# the app\n    app/a.js ./', ['app/a.js']],
  ['a lowercase copy', 'copy app/a.js ./', ['app/a.js']],
  ['an ADD of a local file', 'ADD app/b.js ./', ['app/b.js']],
  [
    'the JSON form',
    'COPY ["app/a.js", "app/b.js", "./"]\nADD ["app/b.js", "./"]',
    ['app/a.js', 'app/b.js'],
  ],
  ['a folder, after the ignore file', 'COPY app/ ./', ['app/a.js', 'app/b.js']],
  [
    'a RUN bind mount',
    'RUN --mount=type=bind,source=app,target=/src ls /src',
    ['app/a.js', 'app/b.js'],
  ],
  ['a RUN mount of the whole context', 'RUN --mount=target=/src ls /src', ['app/a.js', 'app/b.js']],
  ['a COPY from a stage', 'COPY --from=build /out ./', []],
  [
    'a RUN mount from a stage or a cache',
    'RUN --mount=from=build,target=/b --mount=type=cache,target=/c ls',
    [],
  ],
]) {
  test(`the build-input model reads ${name}`, () => {
    assert.deepEqual(fixtureInputs(dockerfile), [...read, ...fixed].toSorted());
  });
}

for (const [name, dockerfile, directives] of [
  ['an ADD of a URL', 'ADD https://example.com/a.js ./'],
  ['an ADD of an archive', 'ADD app/a.tar.gz ./'],
  ['a COPY flag', 'COPY --exclude=*.md app/ ./'],
  ['a COPY heredoc', 'COPY <<EOF /a.js\nconsole.log(1)\nEOF'],
  ['a RUN heredoc', 'RUN <<EOF\nls\nEOF'],
  ['a RUN flag', 'RUN --device=x ls'],
  ['a variable source', 'COPY ${APP}/a.js ./'],
  ['a variable in a mount', 'ARG MT=bind\nRUN --mount=type=${MT},source=app,target=/x ls'],
  ['a variable in --from', 'COPY --from=$STAGE /out ./'],
  ['an ONBUILD', 'ONBUILD COPY app/a.js ./'],
  ['a pattern in a folder name', 'COPY */a.js ./'],
  ['an unknown instruction', 'FETCH app/a.js'],
  ['the escape directive', '', '# escape=`\n'],
  ['the syntax directive', '', '# syntax=docker/dockerfile:1\n'],
]) {
  test(`the build-input model refuses ${name}`, () => {
    assert.throws(() => fixtureInputs(dockerfile, directives), /cannot model/);
  });
}

const argForms = [
  'FROM node',
  'arg lower',
  '  ARG INDENTED=1',
  'ARG ONE=1 TWO="a b" THREE',
  'ARG CONTINUED=1 \\',
  '    NEXT=2',
  '# ARG COMMENTED',
  'RUN echo \\',
  '    ARG NOT_DECLARED',
].join('\n');

for (const image of images) {
  test(
    `${image.name}: the image tag hashes every build argument the Dockerfile declares`,
    { skip: !terraformAvailable && 'Terraform is required' },
    () => {
      const declared = dockerfileArgs(readFileSync(join(context, image.dockerfile), 'utf8'));
      const hashed = terraformLocal(image, `${image.prefix}_dockerfile_args`);
      assert.deepEqual(hashed.toSorted(), declared);
      // A build argument missed here changes the image without a new tag.
      const forms = withContext({ [image.dockerfile]: argForms }, (dir) =>
        terraformLocal(image, `${image.prefix}_dockerfile_args`, dir),
      );
      const expected = ['CONTINUED', 'INDENTED', 'NEXT', 'ONE', 'THREE', 'TWO', 'lower'];
      assert.deepEqual(dockerfileArgs(argForms), expected);
      assert.deepEqual(forms.toSorted(), expected);
    },
  );

  test(`${image.name}: the image tag hashes the platform of each build`, () => {
    // Another platform builds another image, and only a new tag pushes it.
    const text = readFileSync(join(root, image.module, 'main.tf'), 'utf8');
    const platforms = [...text.matchAll(/^\s+platform\s+=\s+(.+)$/gm)].map((match) =>
      match[1].trim(),
    );
    const buildSha = new RegExp(`^\\s+${image.prefix}_build_sha\\s+=\\s+(.+)$`, 'm').exec(text);
    assert.ok(platforms.length > 0 && buildSha, 'each image build sets its platform');
    for (const platform of platforms) {
      assert.match(
        platform,
        /^local\.\w+$/,
        `platform = ${platform} must be a local the tag hashes`,
      );
      assert.match(buildSha[1], new RegExp(`\\b${platform.replace('.', '\\.')}\\b`));
    }
  });
}

for (const image of images) {
  test(
    `${image.name}: the image tag hashes exactly the files the build reads`,
    {
      skip:
        !terraformAvailable &&
        'Terraform is required; this test also runs in the Unit Tests CI job',
    },
    () => {
      const hashed = terraformLocal(image, image.filesLocal);
      const read = dockerBuildInputs(image);
      assert.deepEqual(
        read.filter((file) => !hashed.includes(file)),
        [],
        'files the build reads but the tag does not hash: a change to them is never pushed',
      );
      assert.deepEqual(
        hashed.filter((file) => !read.includes(file)),
        [],
        'files the tag hashes but the image does not ship: a change to them rebuilds for nothing',
      );
    },
  );
}

const withoutNpmConfig = () =>
  Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^npm_/i.test(name)));

test('agentcore: the image installs its dependencies from its own lockfile', () => {
  // Without a lockfile, a rebuild of the same tag resolves newer versions and a
  // dependency fix in the lockfile never reaches the image.
  const dockerfile = readFileSync(join(context, 'agentcore/Dockerfile'), 'utf8');
  assert.match(dockerfile, /^COPY\b[^\n]*\bagentcore\/package-lock\.json\b/m);
  assert.match(dockerfile, /cd \/opt\/agentcore \\\n\s*&& npm ci --omit=dev\b/);
  assert.doesNotMatch(dockerfile, /cd \/opt\/agentcore \\\n\s*&& npm install\b/);
  assert.ok(dockerBuildInputs(images[0]).includes('agentcore/package-lock.json'));

  // npm ci refuses a lockfile that does not match package.json, its overrides
  // included; run it here instead of at image build time. --dry-run installs
  // nothing, and --offline with an empty cache downloads nothing.
  const dir = mkdtempSync(join(tmpdir(), 'aidlc-agentcore-lock-'));
  try {
    for (const file of ['package.json', 'package-lock.json']) {
      writeFileSync(join(dir, file), readFileSync(join(context, 'agentcore', file)));
    }
    const npm = spawnSync(
      'npm',
      [
        'ci',
        '--omit=dev',
        '--ignore-scripts',
        '--dry-run',
        '--offline',
        '--no-audit',
        '--no-fund',
        `--cache=${join(dir, 'cache')}`,
      ],
      // Under `npm run`, npm_config_* variables point npm at the repository.
      { cwd: dir, encoding: 'utf8', env: withoutNpmConfig() },
    );
    assert.equal(
      npm.status,
      0,
      `lambda/agentcore/package-lock.json does not match package.json; run npm run agentcore:lock\n${npm.stdout}${npm.stderr}`,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('agentcore: the build context keeps the local E2E harness the image runs', () => {
  const inputs = dockerBuildInputs(images[0]);
  assert.ok(inputs.includes('agentcore/test/local-e2e-harness.mjs'));
  assert.ok(!inputs.includes('agentcore/test/aidlc-adapter.test.js'));
  assert.ok(!inputs.some((file) => file.includes('/node_modules/')));
});
