import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach } from "vitest";
import { NETWORK_GUARD_OPTION } from "./support/child-env.js";
import { CloudRulesFake } from "./support/cloud-rules-fake.js";
import { assertNoNetworkAttempts } from "./support/network-attempts.js";

// No test may reach a server other than one on 127.0.0.1 or ::1, in the
// sandbox, in CI or anywhere else. Importing network-attempts installs the
// guard in this worker. Children load the same guard through NODE_OPTIONS
// (inherited from here, or added by `childEnv`) and report their attempts to
// the log below. A test that made an attempt fails with the host it tried.
const logDir = fs.realpathSync.native(
  fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "mindgraph-test-network-")),
);
process.on("exit", () => fs.rmSync(logDir, { recursive: true, force: true }));
process.env.MINDGRAPH_TEST_NETWORK_LOG = path.join(logDir, "attempts.jsonl");
process.env.NODE_OPTIONS = [NETWORK_GUARD_OPTION, process.env.NODE_OPTIONS]
  .filter(Boolean)
  .join(" ");

// Code that falls back to the default MindGraph Cloud reaches the loopback
// fake of its rules instead.
const fake = await CloudRulesFake.start();
process.env.MINDGRAPH_BASE_URL = fake.baseUrl;

afterEach(assertNoNetworkAttempts);

afterAll(async () => {
  try {
    assertNoNetworkAttempts();
  } finally {
    await fake.close();
    fs.rmSync(logDir, { recursive: true, force: true });
  }
});
