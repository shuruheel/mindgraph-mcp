import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll } from "vitest";
import { mindgraphConfigDir } from "../src/hook-env.js";

// hooks.json (connection settings and the consent store) is found through the
// account's home directory, not $HOME, so a temporary HOME no longer isolates
// a test. Point MINDGRAPH_HOME at a fresh directory under TMPDIR for every
// test file; spawned processes that copy process.env inherit it.
const tmpdir = process.env.TMPDIR || os.tmpdir();
const home = fs.realpathSync.native(
  fs.mkdtempSync(path.join(tmpdir, "mindgraph-test-home-")),
);
function removeHome(): void {
  fs.rmSync(home, { recursive: true, force: true });
}
// afterAll does not run in a file whose tests are all skipped, so the home
// is also removed when the worker exits.
process.on("exit", removeHome);
process.env.MINDGRAPH_HOME = home;
// Every resolution in this worker, and in every child that copies its
// environment, must find an accepted MINDGRAPH_HOME: one that is missing
// throws instead of falling back to the account's ~/.mindgraph.
process.env.MINDGRAPH_REQUIRE_HOME = "1";
// Under an accepted MINDGRAPH_HOME the consent floor still checks (and
// refreshes) the portable runner at $HOME/.mindgraph/bin, which existing
// entries run. Point $HOME (what os.homedir() reads) at a fresh directory so
// no test can read or replace the developer's real runner.
process.env.HOME = path.join(home, "home");
fs.mkdirSync(process.env.HOME);
// `off --all` reads Claude Code's project list from here instead of the
// account's real ~/.claude.json.
process.env.CLAUDE_CONFIG_DIR = path.join(home, "claude-config");

// A refused MINDGRAPH_HOME (for example a temporary directory inside a git
// work tree) throws; so does one that resolves anywhere else.
let where: ReturnType<typeof mindgraphConfigDir> | undefined;
let why = "";
try {
  where = mindgraphConfigDir();
} catch (error) {
  why = `: ${(error as Error).message}`;
}
if (where?.source !== "override" || where.dir !== home) {
  removeHome();
  throw new Error(
    `The test MINDGRAPH_HOME (${home}) was not used${why}. Set TMPDIR to a directory outside every git work tree.`,
  );
}

afterAll(removeHome);
