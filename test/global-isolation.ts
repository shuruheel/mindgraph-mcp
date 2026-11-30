import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Refuses to run the suite outside an isolated sandbox
 * (scripts/test-isolated.sh, `npm run test:sandbox`). It checks the
 * isolation itself, never a variable: `CI=1` or `MINDGRAPH_TEST_SANDBOX=1`
 * cannot turn it off. Required:
 * - the only network interface is the loopback `lo`;
 * - the account's `~/.mindgraph` (from the password database, which every
 *   fallback reads) lies on a tmpfs mount, so nothing written there survives;
 * - no session bus socket in the runtime directory.
 * A GitHub Actions runner (`GITHUB_ACTIONS=true` with `RUNNER_TEMP`) is a
 * throwaway machine, so the check is skipped there; the network guard and
 * the passwd-home guard still run.
 */

/** Unescape a mount point from /proc/self/mountinfo (\040 is a space). */
function unescapeMount(value: string): string {
  return value.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8)));
}

/** The filesystem type of the mount that holds `target`. */
function fsTypeOf(target: string): string | undefined {
  let text: string;
  try {
    text = fs.readFileSync("/proc/self/mountinfo", "utf8");
  } catch {
    return undefined;
  }
  let best: { point: string; type: string } | undefined;
  for (const line of text.split("\n")) {
    const separator = line.indexOf(" - ");
    if (separator < 0) continue;
    const point = unescapeMount(line.slice(0, separator).split(" ")[4] ?? "");
    const type = line.slice(separator + 3).split(" ")[0];
    const inside = target === point || target.startsWith(point.endsWith("/") ? point : `${point}/`);
    // Later mounts on the same point hide earlier ones.
    if (inside && (!best || point.length >= best.point.length)) best = { point, type };
  }
  return best?.type;
}

export function isolationProblems(): string[] {
  const problems: string[] = [];
  const interfaces = Object.keys(os.networkInterfaces()).filter((name) => name !== "lo");
  if (interfaces.length > 0) problems.push(`network interfaces other than lo: ${interfaces.join(", ")}`);
  let account: string | undefined;
  try {
    account = os.userInfo().homedir || undefined;
  } catch {
    account = undefined;
  }
  if (account) {
    const store = path.join(account, ".mindgraph");
    const type = fsTypeOf(store);
    if (type !== "tmpfs") problems.push(`${store} is on ${type ?? "an unknown filesystem"}, not a throwaway tmpfs`);
  }
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  const runtimeDirs = new Set([process.env.XDG_RUNTIME_DIR, uid === undefined ? undefined : `/run/user/${uid}`]);
  for (const dir of runtimeDirs) {
    if (dir && fs.existsSync(path.join(dir, "bus"))) problems.push(`a session bus is reachable at ${path.join(dir, "bus")}`);
  }
  return problems;
}

export default function setup(): void {
  if (process.env.GITHUB_ACTIONS === "true" && process.env.RUNNER_TEMP) return;
  const problems = isolationProblems();
  if (problems.length === 0) return;
  throw new Error(
    "These tests run only inside the test sandbox, which hides ~/.mindgraph, app settings, the session bus and the network. " +
      `Run npm run test:sandbox (scripts/test-isolated.sh). Not isolated: ${problems.join("; ")}.`,
  );
}
