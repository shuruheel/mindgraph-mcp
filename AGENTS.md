# Working in mindgraph-mcp

Rules for people and agents changing or testing this repository. They exist
because a test run once wrote into a developer's real `~/.mindgraph` and
replaced their sign-in.

## Never set `MINDGRAPH_HOME` yourself

- Do not set `MINDGRAPH_HOME` in any shell, script, CI workflow or agent
  session, and never point it under `/tmp` or inside a git work tree.
- The one exception is inside the test sandbox, where `test/setup-home.ts`
  sets a fresh one for every test file under the sandbox's private `TMPDIR`.
- A refused `MINDGRAPH_HOME` (empty, not absolute, or inside a git work tree) stops
  every process with `home_refused` (exit status 78). Every reader and
  writer resolves its directories through `resolveMindgraphHome` in
  `src/hook-env.ts`; new code that touches MindGraph's files must too, and
  must resolve the path outside any `try` that would swallow the refusal.

## Run tests only inside the sandbox

- Run `npm ci` and `npm run build` first (they need the network), then
  `npm run test:sandbox`, which runs `scripts/test-isolated.sh`. Pass a test
  file after `--` to run only that file.
- This covers everything that executes this package's code: vitest, a spawned
  CLI, the MCP server, the hook runner, the shell daemon, end-to-end runs and
  probes with a mocked home. Use `scripts/test-isolated.sh --exec <command>`
  for anything other than vitest.
- Run it from the checkout or worktree of the change you are testing.
- The sandbox needs bubblewrap (`bwrap`) on Linux. If `bwrap` cannot create
  its namespaces (for example inside another sandbox), stop and ask. Never run
  the tests unsandboxed instead.
- Do not run the CLI, MCP server, hook runner or shell daemon against your
  real home outside the sandbox.

## What the suite enforces

- `test/global-isolation.ts` refuses to run unless the only network
  interface is `lo`, the account's `~/.mindgraph` lies on a tmpfs, and no
  session bus is visible. Setting `CI` or `MINDGRAPH_TEST_SANDBOX` does not
  turn it off; only a GitHub Actions runner skips it.
- `test/global-passwd-home-guard.ts` fails the run if anything under the
  account's `~/.mindgraph` changed (it compares names, sizes and times, never
  contents).
- `test/setup-network.ts` refuses every connection except to 127.0.0.1 and
  ::1 and fails the test that tried, naming the host. It points
  `MINDGRAPH_BASE_URL` at the loopback fake of MindGraph Cloud's rules
  (`test/support/cloud-rules-fake.ts`).
- `test/setup-home.ts` gives each test file its own `MINDGRAPH_HOME` and sets
  `MINDGRAPH_REQUIRE_HOME=1`, so a process with no accepted home stops instead
  of using the account's.

## Writing tests

- Start every MindGraph child process (CLI, server, hook runner) with
  `childEnv(...)` from `test/support/child-env.ts`. It adds
  `MINDGRAPH_REQUIRE_HOME=1` and the network guard. A test of the
  missing-home case deletes `MINDGRAPH_HOME` and `MINDGRAPH_REQUIRE_HOME`.
- Make temporary directories under `TMPDIR` (`tempDir()` in
  `test/fixtures/consent.ts`) and remove them in `afterEach` or `afterAll`.
- Git fixtures run with every inherited `GIT_*` variable removed (see `git()`
  in `test/fixtures/consent.ts`); keep it that way.
- Never put a real credential in a test, a fixture or a test's environment.
  Use obviously fake values (`mg_test_not_real`) and the fake's own tokens.
- This repository is public. Describe server rules in tests and fixtures by
  what the client sees (status, `code`, body shape) only: no private file or
  line references, commit ids, hosts or personal details.
