import { defineConfig } from "tsup";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";

const packageVersion = JSON.parse(
  readFileSync(new URL("./package.json", import.meta.url), "utf8")
).version as string;

// `<version>+g<commit>[-dirty]` (git describe with tags excluded, so always the commit). The packaging script builds
// from a copy without .git and passes the checkout's describe in
// MINDGRAPH_BUILD_DESCRIBE.
function describe(): string {
  // Checked first: a build copy inside another git work tree must not take
  // that repository's commit.
  const given = process.env.MINDGRAPH_BUILD_DESCRIBE?.trim();
  if (given) return given;
  try {
    return execFileSync("git", ["describe", "--always", "--dirty", "--exclude=*"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "unknown";
  }
}
const buildId = `${packageVersion}+g${describe()}`;

const define = {
  __PACKAGE_VERSION__: JSON.stringify(packageVersion),
  __BUILD_ID__: JSON.stringify(buildId),
};

// The package copies this to /usr/lib/mindgraph-mcp/build-info.json.
function writeBuildInfo(): void {
  mkdirSync("dist", { recursive: true });
  writeFileSync("dist/build-info.json", `${JSON.stringify({ version: packageVersion, build: buildId })}\n`);
}

export default defineConfig([
  {
    entry: { cli: "src/cli.ts" },
    format: ["cjs"],
    dts: true,
    clean: true,
    target: "node20",
    banner: { js: "#!/usr/bin/env node" },
    define,
    // The cli bundle is COPIED to ~/.mindgraph/bin/ as the pinned hook runner
    // and must run with no adjacent node_modules — tsup externalizes
    // `dependencies` by default, which left a bare require("mindgraph") in
    // the copy (SessionStart "cjs/loader" crash, 2026-07-29, bug #7).
    noExternal: ["mindgraph", "jsonc-parser"],
    onSuccess: async () => writeBuildInfo(),
  },
  {
    entry: { index: "src/index.ts" },
    format: ["cjs"],
    dts: true,
    target: "node20",
    define,
  },
  {
    // `mindgraph-mcp/server`: the hosted-mode factory the dashboard imports
    // (spec D5). ESM for Next.js, CJS for everything else; no define — the
    // version arrives in the options.
    entry: { server: "src/server.ts" },
    format: ["esm", "cjs"],
    dts: true,
    target: "node20",
  },
]);
