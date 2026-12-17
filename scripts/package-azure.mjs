import { build } from 'esbuild';
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = fileURLToPath(new URL('../', import.meta.url));
const target = process.argv[2] ?? 'azure-api';
if (!['azure-api', 'azure-broker', 'yjs-azure'].includes(target))
  throw new Error('Unknown Azure package target');
const yjs = target === 'yjs-azure';
const owner = yjs ? 'yjs-server' : target;
const directory = path.join(root, `lambda/${owner}/.build`, ...(yjs ? ['azure'] : []));
await mkdir(directory, { recursive: true });
const result = await build({
  entryPoints: [path.join(root, `lambda/${owner}/${yjs ? 'server-azure.js' : 'index.js'}`)],
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  outfile: path.join(directory, 'index.js'),
  metafile: true,
  banner: {
    js: "import{createRequire}from'node:module';const require=createRequire(import.meta.url);",
  },
  external: [
    '@azure/*',
    '@cedar-policy/cedar-wasm/nodejs',
    'pg',
    'jose',
    'ws',
    'yjs',
    'lib0/*',
    'y-protocols/*',
  ],
});
const awsImports = Object.keys(result.metafile.inputs).filter((name) =>
  /(?:@aws-sdk|gremlin|neptune)/.test(name),
);
if (awsImports.length)
  throw new Error(`Azure API unexpectedly bundled AWS/Gremlin modules: ${awsImports.join(', ')}`);
const provider = JSON.parse(
  await readFile(path.join(root, 'lambda/shared/platform/package.json'), 'utf8'),
);
const host = JSON.parse(await readFile(path.join(root, `lambda/${owner}/package.json`), 'utf8'));
await writeFile(
  path.join(directory, 'package.json'),
  `${JSON.stringify(
    {
      name: `aidlc-${target}`,
      private: true,
      type: 'module',
      main: 'index.js',
      dependencies: {
        ...provider.dependencies,
        ...Object.fromEntries(
          (yjs ? ['ws', 'yjs', 'lib0', 'y-protocols'] : ['@azure/functions']).map((name) => [
            name,
            host.dependencies[name],
          ]),
        ),
      },
    },
    null,
    2,
  )}\n`,
);
if (!yjs)
  await cp(path.join(root, 'lambda/azure-api/host.json'), path.join(directory, 'host.json'));
await cp(path.join(root, 'lambda/shared/policies'), path.join(directory, 'policies'), {
  recursive: true,
});
await cp(
  path.join(root, 'lambda/shared/platform/postgres/schema.sql'),
  path.join(directory, 'schema.sql'),
);
await cp(
  path.join(root, 'lambda/shared/platform/postgres/migrations'),
  path.join(directory, 'migrations'),
  {
    recursive: true,
  },
);
console.log(`${target} package built (not deployed or cloud-qualified).`);
