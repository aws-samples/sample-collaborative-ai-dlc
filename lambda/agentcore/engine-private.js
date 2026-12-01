import { tmpdir } from 'node:os';
import path from 'node:path';

// Where the engine keeps the files it uses while it holds a Git credential:
// the helper that hands the credential to Git, and the Git directory that
// command runs in (git-auth.js). The sandbox hides this directory from every
// process it starts and makes it read-only for them (sandbox/launcher.js).
export const ENGINE_PRIVATE_DIRECTORY = path.join(tmpdir(), 'aidlc-engine');
