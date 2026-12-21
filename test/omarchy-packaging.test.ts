import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { git, makeRepo, tempDir } from "./fixtures/consent.js";

const pkgDir = path.join(__dirname, "..", "packaging", "omarchy");

let tmp: string;

beforeEach(() => {
  tmp = tempDir("mg-packaging-");
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** The environment without any inherited GIT_* variable (see fixtures/consent.ts). */
function cleanEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    ...extra,
  };
}

function executable(file: string, body: string): void {
  fs.writeFileSync(file, `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
}

describe("PKGBUILD", () => {
  it("points /usr/bin/mindgraph-mcp at cli.js and rewrites its shebang to the system node", () => {
    const pkgbuild = fs.readFileSync(path.join(pkgDir, "PKGBUILD"), "utf8");
    expect(pkgbuild).toContain('ln -s ../lib/mindgraph-mcp/dist/cli.js "$pkgdir/usr/bin/mindgraph-mcp"');
    expect(pkgbuild).toContain(
      `sed -i '1s|^#!/usr/bin/env node|#!/usr/bin/node|' "$pkgdir/usr/lib/mindgraph-mcp/dist/cli.js"`,
    );
    expect(pkgbuild).toContain("'nodejs>=20'");
    // The rewrite matches the shebang the build writes.
    expect(fs.readFileSync(path.join(__dirname, "..", "tsup.config.ts"), "utf8")).toContain(
      'banner: { js: "#!/usr/bin/env node" }',
    );
  });
});

describe("mindgraph-mcp-omarchy.install", () => {
  it("names the app launcher after install and reconcile after upgrade", () => {
    const script = fs.readFileSync(path.join(pkgDir, "mindgraph-mcp-omarchy.install"), "utf8");
    execFileSync("bash", ["-n", path.join(pkgDir, "mindgraph-mcp-omarchy.install")]);
    const run = (fn: string) =>
      execFileSync("bash", ["-c", `source "$1"; _run_user_systemctl() { :; }; ${fn}`, "bash", path.join(pkgDir, "mindgraph-mcp-omarchy.install")], {
        env: cleanEnv(),
        encoding: "utf8",
      });
    expect(script).not.toContain("Super + Space");
    expect(run("post_install")).toContain("Open the app launcher (Super + Alt + Space) and choose MindGraph.");
    expect(run("post_upgrade")).toContain(
      "Run /usr/bin/mindgraph-mcp desktop reconcile to move your apps to this version.",
    );
  });

  it("does not turn on the shell daemon, and says who can read the presence it sends", () => {
    const script = path.join(pkgDir, "mindgraph-mcp-omarchy.install");
    const calls = (fn: string) =>
      execFileSync(
        "bash",
        ["-c", `source "$1"; _run_user_systemctl() { printf 'systemctl %s\\n' "$*"; }; ${fn}`, "bash", script],
        { env: cleanEnv(), encoding: "utf8" },
      );
    const presenceRule =
      "sends session presence (each session's repository origin, goal, branch and next steps) only to a MindGraph Cloud " +
      "that says presence is visible to you, and to your organization's owners and admins, and to no one else; " +
      "it asks before the first send.";
    const unwrapped = (text: string) => text.replace(/\s+/g, " ");
    const install = calls("post_install");
    expect(install).toContain("systemctl daemon-reload");
    expect(install).not.toMatch(/^systemctl enable/m);
    expect(unwrapped(install)).toContain(`It ${presenceRule}`);
    expect(install).toContain("systemctl --user enable --now mindgraph-shell.service");
    const upgrade = calls("post_upgrade");
    expect(upgrade).not.toMatch(/^systemctl enable/m);
    expect(unwrapped(upgrade)).toContain(`mindgraph-shell.service ${presenceRule}`);
    expect(upgrade).toContain("systemctl --user disable --now mindgraph-shell.service");
    expect(fs.readFileSync(path.join(pkgDir, "install"), "utf8")).not.toMatch(
      /^\s*systemctl --user enable/m,
    );
  });
});

describe("omarchy-memory-mindgraph uninstall-all", () => {
  it("removes the registration from each account home, field 2 of `omarchy-agent-account-state homes`", () => {
    const bin = path.join(tmp, "bin");
    fs.mkdirSync(bin);
    const log = path.join(tmp, "calls.log");
    const homeA = path.join(tmp, "accounts", "claude", "primary home");
    const homeB = path.join(tmp, "accounts", "claude", "work");
    // id <TAB> home <TAB> active, as Omarchy prints it.
    executable(
      path.join(bin, "omarchy-agent-account-state"),
      `[[ $1 == homes ]] || exit 1\nif [[ $2 == claude ]]; then printf 'primary\\t%s\\t1\\nwork\\t%s\\t0\\n' "${homeA}" "${homeB}"; fi`,
    );
    executable(path.join(bin, "claude"), `echo "claude $* home=\${CLAUDE_CONFIG_DIR:-unset}" >> "${log}"`);
    executable(path.join(bin, "codex"), `echo "codex $* home=\${CODEX_HOME:-unset}" >> "${log}"`);
    executable(path.join(bin, "agy"), `echo "agy $*" >> "${log}"`);
    const fakeMcp = path.join(bin, "fake-mindgraph-mcp");
    executable(fakeMcp, "exit 0");

    execFileSync(path.join(pkgDir, "omarchy-memory-mindgraph"), ["uninstall-all"], {
      env: cleanEnv({
        PATH: `${bin}:/usr/bin:/bin`,
        MINDGRAPH_MCP_BIN: fakeMcp,
        OPENCODE_CONFIG_DIR: path.join(tmp, "opencode"),
      }),
    });

    const calls = fs.readFileSync(log, "utf8").trim().split("\n");
    expect(calls).toContain(`claude mcp remove --scope user mindgraph-desktop home=${homeA}`);
    expect(calls).toContain(`claude mcp remove --scope user mindgraph-desktop home=${homeB}`);
    // No account registry for codex: its default home is used.
    expect(calls).toContain("codex mcp remove mindgraph-desktop home=unset");
    expect(calls).toContain("agy mcp remove mindgraph-desktop");
    expect(calls.filter((line) => line.startsWith("claude"))).toHaveLength(2);
  });
});

describe("packaging/omarchy/install", () => {
  function checkout(): string {
    const repo = makeRepo(path.join(tmp, "clone"));
    fs.mkdirSync(path.join(repo, "packaging", "omarchy"), { recursive: true });
    fs.copyFileSync(path.join(pkgDir, "install"), path.join(repo, "packaging", "omarchy", "install"));
    fs.chmodSync(path.join(repo, "packaging", "omarchy", "install"), 0o755);
    fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ version: "9.9.9" }));
    git(["add", "."], repo);
    git(["commit", "-q", "-m", "init"], repo);
    return repo;
  }

  function runInstall(repo: string, args: string[] = []) {
    return spawnSync(path.join(repo, "packaging", "omarchy", "install"), ["--build-only", ...args], {
      env: cleanEnv(),
      encoding: "utf8",
    });
  }

  it("refuses a HEAD that is not on a v* tag", () => {
    const repo = checkout();
    const result = runInstall(repo);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("HEAD is not on a release tag (v*)");
  });

  it("refuses a checkout with uncommitted changes, even on a tag", () => {
    const repo = checkout();
    git(["tag", "v9.9.9"], repo);
    fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ version: "9.9.10" }));
    const result = runInstall(repo);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("uncommitted changes");
  });

  it("refuses a tag that does not match package.json's version", () => {
    const repo = checkout();
    git(["tag", "v1.0.0"], repo);
    const result = runInstall(repo);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Tag v1.0.0 does not match package.json version 9.9.9");
  });

  it("rejects unknown flags", () => {
    const repo = checkout();
    const result = runInstall(repo, ["--force"]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("Usage:");
  });
});
