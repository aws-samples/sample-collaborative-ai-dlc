import { isolateGitForTests } from './git-environment.js';

// Loaded in test processes only, never in the parent Git hook or Vitest's
// changed-file discovery. Do not change the developer's on-disk configuration.
process.once('exit', isolateGitForTests());
