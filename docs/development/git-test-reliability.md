# Git test reliability

## Problem recorded on 8 December 2026

Local validation of [PR #851](https://github.com/aws-samples/sample-collaborative-ai-dlc/pull/851)
repeatedly took several minutes and reported failures in tests that create real
Git repositories. This makes it difficult to distinguish an application
regression from a slow fixture and delays commits.

The affected backend tests create local bare remotes and working copies, then
exercise clone, commit, merge, push, and sparse checkout. They do not need a
deployed stack or model credentials. The root Vitest setup still starts Gremlin
and DynamoDB Local through Docker.

## Observed evidence

During validation after rebasing onto `6666ba64d`:

| Suite                                            | Observed result before interruption                                                        |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------ |
| `lambda/agentcore/test/resolve-conflict.test.js` | 6 of 12 tests failed; suite took 216 seconds; the failing tests took about 30 seconds each |
| `lambda/agentcore/test/lane.test.js`             | 6 of 18 tests failed; suite took 234 seconds; several failures took about 30 seconds each  |
| `lambda/agentcore/test/sparse-checkout.test.js`  | 10 of 49 tests failed; suite took 357 seconds                                              |

The first two suites explicitly set a 30-second test timeout. The full backend
run used four workers and overlapped a full frontend run using two workers.
A later commit also started the hook's affected-test run. These were separate
Vitest processes: limiting workers in one process does not limit the others.
Other worktrees on the same machine were also running tests.

The backend run was interrupted after the failures. The frontend run and
commit hook were subsequently interrupted at the user's request. Neither
produced a final success or failure summary. The hook had reached its test
phase and had not reported a test failure; the commit was not created.
An interrupted hook must not be reported as a passed or failed validation run.

These Git tests and their direct implementation files were unchanged by #851.
That alone does not prove an environmental cause. Resource contention is a
suspect, not an established explanation for every failure. The interrupted run
did not produce the final failure stacks needed to classify all failures.

A separate, genuine rebase regression was reproduced in
`discussion-artifact-reads.test.js`: `flattenVertexMap` was no longer imported
by `engine-graph-ops.js`, although a newer discussion path used it. Restoring
the import made all seven tests in that file pass. This correction must not
be confused with the Git fixture timeouts.

Earlier validation of the same PR also encountered two 15-second timeouts in
the frontend `NativeExportSetupDialog.test.tsx` Git-clone fixtures. The complete
frontend suite then passed with two workers and unchanged timeout limits.
This establishes that the problem has recurred, but does not establish a
single root cause.

After rebasing onto `08c62430e`, an isolated one-worker rerun of
`resolve-conflict.test.js` and `sparse-checkout.test.js` passed all 61 tests in
122.50 seconds. Previously failing conflict cases completed in approximately
3–5 seconds. No test assertion or timeout was changed. This supports
investigating concurrency, but the rerun was not a controlled measurement of
machine load and does not close the reliability work.

The subsequent full backend run, executed alone with two workers, completed
in 509.46 seconds: 11,989 tests passed, with two existing TODOs. All three
previously failing Git suites passed. Four Yjs test files could not load because
the server's separate dependencies were missing from the worktree; that setup
failure is independent of Git reliability. Install them with
`npm --prefix lambda/yjs-server ci` before running the full backend suite.
After installation, the complete Yjs project passed all 123 tests in 19.35
seconds; the already successful backend suites were not repeated.

## Reproduce and diagnose

Run from the repository root with supported Node and a working Docker daemon.
Do not overlap the following commands with other full suites or a commit hook.

```bash
npx vitest run --project=agentcore \
  test/resolve-conflict.test.js test/lane.test.js test/sparse-checkout.test.js \
  --maxWorkers=1 --reporter=verbose
```

The verbose reporter exposes completed tests while the run is still active.
Record the exit code, test counts, elapsed time, and complete failure stack.
If a failure persists with one worker, run that same case on the PR's target
commit before attributing it to the PR.

For the frontend Git fixtures:

```bash
npm --prefix frontend test -- NativeExportSetupDialog.test.tsx \
  --maxWorkers=1 --reporter=verbose
```

Once targeted checks finish, run broader validation and the normal commit
hook sequentially. Keep the hooks enabled and preserve existing timeout
limits and assertions.

Vitest also supports `VITEST_MAX_WORKERS=2` when the test command is launched
indirectly, including by the commit hook. This limits parallel workers without
changing which checks or tests the hook runs. Set it for that invocation only;
do not disable the hook or replace its command.

## Investigation on 9 December 2026

The investigation used a fresh worktree at `08c62430e`, Node 24.22.2,
Apple Git 2.50.1, and the installed Vitest 4.1.12. No other project test
suite was launched during the serial baseline.

Three concrete sources of overhead or environmental coupling were found:

- The lane and conflict fixtures used the runtime Git runner, which inherited
  global Git configuration. The sparse-checkout fixture removed inherited
  `GIT_*` variables but still read the user's global config. On this machine
  `commit.gpgsign=true`: three empty fixture commits actually contained GPG
  signatures and took 574–765 ms each. With global and system config isolated,
  three unsigned commits took 99–258 ms. This is a small local measurement,
  not a general Git performance benchmark.
- Runtime checkout preparation writes global `safe.directory` entries. Without
  a disposable global config, test runs can write to the developer's config
  and compete for its lock. The investigation confirmed the code path, but
  did not reproduce a lock failure.
- All 49 sparse-checkout tests built a repository and two commits in
  `beforeEach`. Eighteen cases only validate input or path membership and do
  not need that history. The runner also had no default worker cap; this
  machine exposes 18 logical CPUs.

Backend suites now receive their own writable global config, ignore system
config and inherited Git repository state, and refuse terminal credential
prompts. Fixture helpers that previously discarded this isolation now use the
same environment policy. Tests can still supply explicit Git config, including
the existing tests of malicious checkout configuration and repository hooks.
Three existing cases that deliberately poison a temporary home directory unset
`GIT_CONFIG_GLOBAL`, keeping those security checks effective.
The release-tooling runner applies the same isolation in its test processes.
The isolation changes neither production Git behavior nor the parent commit's
configuration.

Repository setup in the sparse-checkout suite now runs only for tests that
need real history. All existing assertions and test timeout limits are kept.
Backend and frontend Vitest runs default to two workers, and release-tooling
tests use two processes. The hook inherits the backend limit, retains every
check, prints progress dots as tests finish, and also runs tooling tests when
the hook or shared Git test environment changes. Changes to `vitest.config.js` or root
`test/` run the full backend suite; ordinary edits retain affected-test selection.
`npm run test:git` gives verbose
per-test output for the AgentCore Git suites.

The frontend export-command fixtures already ignored global and system Git
config. Their earlier timeouts cannot be attributed to inherited GPG signing;
the frontend change limits worker concurrency.

### Validation

The same three affected suites completed with all 79 tests passing:

| Configuration                                   | Workers | Duration       |
| ----------------------------------------------- | ------- | -------------- |
| Unchanged baseline                              | 1       | 165.79 seconds |
| Isolated Git config and scoped fixture setup    | 1       | 90.02 seconds  |
| Same changes with the new default worker budget | 2       | 56.20 seconds  |

The serial comparison removes 75.77 seconds (46%) before changing the worker
budget. The two-worker run removes 109.59 seconds (66%) from the original
baseline. Timings are local observations with normal background machine activity,
not guarantees for other machines.

The new regression tests run real Git with an inherited broken GPG signer,
repository/index overrides, and command-scope configuration. Fixture commits
succeed without signatures, explicit signing configuration still takes effect,
and a child test process can write its own `safe.directory` setting. Both tests
passed. These checks use local repositories and do not contact a Git provider.
The three existing hostile-home configuration cases also passed.

Six hook-routing tests passed using a real Git index and the actual hook, with
stand-ins for validation commands. They check affected-test selection, full
backend selection for shared setup, and tooling selection when the hook or Git
environment helper changes or is deleted. They verify routing only; real
validation still runs separately.

An additional two-worker run of the 79 affected tests passed with
`GIT_CONFIG_GLOBAL` pointing at a config that enables signing with a nonexistent
signer and names a nonexistent template directory. It took 71.19 seconds while
static and documentation checks ran alongside it; this is an isolation check,
not another controlled timing comparison.

Lint, formatting, secret scanning, dependency-boundary checks, shell syntax,
the strict documentation build, documentation links, and all 31 Python
documentation tests passed. Lint and dependency checks reported warnings in
unchanged code, with no errors.

All six frontend export-command tests passed with one worker (4.14 seconds),
the default budget (3.75 seconds), and the hostile global config (3.65 seconds).
The full frontend suite then passed all 3,878 tests in 288 files in 163.91 seconds,
using verbose reporting and the normal environment.
The frontend production build also passed.

An earlier full frontend run with the hostile config and default reporter
produced no completed-file output and was interrupted with exit code 130.
It has no pass/fail result. The subsequent full run changed both the reporter
and environment, so it does not establish why that earlier run was silent.
No frontend Git timeout was reproduced in the completed runs.

An ordinary signed commit completed with all hooks enabled. Its hook passed
516 affected backend tests and all 391 tooling tests. This exposed a selection
gap: despite changes to shared test setup, `vitest --changed` selected only
three backend files. The hook now explicitly selects the full backend suite
for shared setup changes.

The subsequent full backend run passed all 12,026 tests in 441 files, with two
existing TODOs, in 385.97 seconds. It used the new two-worker default and included
the preserved hostile-home cases. Backend and frontend full suites ran
sequentially.

## Further diagnostics if a failure recurs

- Measure individual Git commands and fixture setup separately from assertions.
  Report the slow operation and its duration without exposing credentials.
- Check explicit per-test configuration and external network access. A local
  fixture should not unexpectedly contact a hosted remote.
- Check that timed-out tests terminate and reap their child processes before
  removing temporary repositories. A Vitest timeout alone does not establish
  that every child process has stopped.
- Worker limits are per invocation, not machine-wide. Separate worktrees,
  direct Vitest commands, and hooks can still overlap. Run broad validation
  sequentially; a shared queue across invocations has not been implemented.
- Use verbose output to identify the active suite when progress dots stop.
  Dots report completed tests, not a heartbeat from a blocked Git child.

Accept a reliability fix only after repeated runs of the affected suites and a
normal commit with hooks enabled finish successfully, with unchanged assertions
and timeout limits. Compare a serial baseline with the intended concurrent
configuration and record timings. Raising timeouts, skipping tests, or bypassing
hooks is not evidence that the underlying problem has been resolved.

This document tracks the reliability work; it does not claim that #851 fixes
the test infrastructure. See [Internal testing](testing.md) for the broader
validation procedures.
