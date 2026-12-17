import { randomBytes, timingSafeEqual } from 'node:crypto';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const accessMatches = (supplied, expected) => {
  if (typeof supplied !== 'string') return false;
  const actual = Buffer.from(supplied);
  const wanted = Buffer.from(expected);
  return actual.length === wanted.length && timingSafeEqual(actual, wanted);
};

export const prepareLocalAccess = async (directory, origin) => {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700);
  const filename = path.join(directory, 'access-key');
  let key;
  try {
    key = (await readFile(filename, 'utf8')).trim();
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    key = randomBytes(32).toString('hex');
    await writeFile(filename, key, { mode: 0o600, flag: 'wx' });
  }
  if (!/^[a-f0-9]{64}$/.test(key)) throw new Error('The private local access key is invalid');
  await chmod(filename, 0o600);
  const launcher = path.join(directory, 'open-ui.html');
  const destination = `${origin}/copilot-local.html#access=${key}`;
  await writeFile(
    launcher,
    `<!doctype html><meta charset="utf-8"><meta name="referrer" content="no-referrer"><title>Open local Copilot</title><script>location.replace(${JSON.stringify(destination)})</script><p>Opening the local control panel...</p>`,
    { mode: 0o600 },
  );
  return { key, launcherUrl: pathToFileURL(launcher).href };
};
