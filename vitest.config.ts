import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    environment: "node",
    // Before any test: the run must be inside the sandbox (an empty tmpfs
    // home, no network, no session bus), and the account's ~/.mindgraph must
    // be the same afterwards (names, sizes and times only).
    globalSetup: ["test/global-isolation.ts", "test/global-passwd-home-guard.ts"],
    // Every test file gets the network guard (only 127.0.0.1 and ::1) and its
    // own MINDGRAPH_HOME, so no test can read or write the developer's real
    // ~/.mindgraph/hooks.json.
    setupFiles: ["test/setup-network.ts", "test/setup-home.ts"],
  },
});
