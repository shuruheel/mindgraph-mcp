import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Fails the run when anything under the account's `~/.mindgraph` (from the
 * password database, the home every fallback used) changed while the suite
 * ran. It records only names, types, sizes and modification times, never a
 * file's contents.
 */

export function listing(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const visit = (current: string, rel: string) => {
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(current);
    } catch {
      return;
    }
    const kind = stat.isDirectory() ? "dir" : stat.isSymbolicLink() ? "link" : "file";
    out[rel] = `${kind} ${stat.size} ${stat.mtimeMs}`;
    if (!stat.isDirectory()) return;
    let names: string[];
    try {
      names = fs.readdirSync(current);
    } catch {
      return;
    }
    for (const name of names) visit(path.join(current, name), rel === "." ? name : `${rel}/${name}`);
  };
  visit(dir, ".");
  return out;
}

export function changes(before: Record<string, string>, after: Record<string, string>): string[] {
  const names = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...names]
    .filter((name) => before[name] !== after[name])
    .map((name) => (before[name] === undefined ? `added ${name}` : after[name] === undefined ? `removed ${name}` : `changed ${name}`))
    .sort();
}

export default function setup(): () => void {
  let account: string | undefined;
  try {
    account = os.userInfo().homedir || undefined;
  } catch {
    account = undefined;
  }
  if (!account) return () => {};
  const store = path.join(account, ".mindgraph");
  const before = listing(store);
  return () => {
    const changed = changes(before, listing(store));
    if (changed.length > 0) {
      throw new Error(`The test run changed the account's ${store}: ${changed.join(", ")}`);
    }
  };
}
