import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";

/** The bar widget's Omarchy plugin id; also its folder name. */
export const BAR_PLUGIN_ID = "mindgraph.status";

/** Folder Omarchy scans for third-party shell plugins. */
export function omarchyPluginsDir(home: string = os.homedir()): string {
  return path.join(home, ".config", "omarchy", "plugins");
}

/**
 * Where the plugin files ship: next to `dist/` in the package
 * (`/usr/lib/mindgraph-mcp/omarchy-plugin`) or in the repository checkout.
 */
export function barPluginSource(fromDir: string = __dirname): string | undefined {
  const candidates = [
    path.resolve(fromDir, "..", "omarchy-plugin"),
    path.resolve(fromDir, "..", "packaging", "omarchy", "quickshell"),
    "/usr/lib/mindgraph-mcp/omarchy-plugin",
  ];
  return candidates.find((dir) => fs.existsSync(path.join(dir, "manifest.json")));
}

export type OmarchyRunner = (args: string[]) => void;

const runOmarchy: OmarchyRunner = (args) => {
  execFileSync("omarchy", args, { stdio: "pipe", timeout: 30_000 });
};

function rescanShell(): void {
  try {
    execFileSync("omarchy-shell", ["shell", "rescanPlugins"], { stdio: "pipe", timeout: 10_000 });
  } catch {
    // No running shell: Omarchy finds the plugin when it next starts.
  }
}

/** Copy every regular file under `from` into `to`, refusing symlinks (Omarchy rejects them). */
function copyTree(from: string, to: string): void {
  fs.mkdirSync(to, { recursive: true });
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const src = path.join(from, entry.name);
    const dst = path.join(to, entry.name);
    if (entry.isSymbolicLink()) throw new Error(`Refusing to copy symlink ${src}`);
    if (entry.isDirectory()) copyTree(src, dst);
    else if (entry.isFile()) fs.copyFileSync(src, dst);
  }
}

/**
 * Install or refresh the bar widget in the user's Omarchy plugin folder, then
 * enable it. Replaces only `<plugins>/mindgraph.status`.
 */
export function installBarPlugin(opts: {
  home?: string;
  source?: string;
  run?: OmarchyRunner;
  rescan?: () => void;
} = {}): string {
  const source = opts.source ?? barPluginSource();
  if (!source) throw new Error("The MindGraph bar plugin files were not found in this installation.");
  const run = opts.run ?? runOmarchy;
  const pluginsDir = omarchyPluginsDir(opts.home);
  const target = path.join(pluginsDir, BAR_PLUGIN_ID);
  const staging = path.join(pluginsDir, `.${BAR_PLUGIN_ID}.new`);
  fs.rmSync(staging, { recursive: true, force: true });
  try {
    copyTree(source, staging);
    run(["plugin", "validate", staging]);
  } catch (error) {
    fs.rmSync(staging, { recursive: true, force: true });
    throw error;
  }
  const existed = fs.existsSync(target);
  fs.rmSync(target, { recursive: true, force: true });
  fs.renameSync(staging, target);
  // A newly added plugin is unknown to the running shell until it rescans.
  if (!existed) (opts.rescan ?? rescanShell)();
  run(["plugin", "enable", BAR_PLUGIN_ID]);
  // The running shell keeps an already-loaded widget's code until it restarts.
  return existed
    ? `Updated the MindGraph bar widget (${target}). Run \`omarchy restart shell\` to load the new version.`
    : `Added the MindGraph bar widget (${target}).`;
}

/** Disable and remove the bar widget. Leaves other plugins untouched. */
export function uninstallBarPlugin(opts: { home?: string; run?: OmarchyRunner } = {}): string {
  const target = path.join(omarchyPluginsDir(opts.home), BAR_PLUGIN_ID);
  if (!fs.existsSync(target)) return "The MindGraph bar widget is not installed.";
  try {
    (opts.run ?? runOmarchy)(["plugin", "disable", BAR_PLUGIN_ID]);
  } catch {
    // Already disabled, or no Omarchy CLI: removing the folder is enough.
  }
  fs.rmSync(target, { recursive: true, force: true });
  return `Removed the MindGraph bar widget (${target}).`;
}

/**
 * Tree hashes (`pluginTreeHash`) of every bar widget copy a release shipped,
 * this one included. `desktop reconcile` replaces an installed copy only
 * when it is one of these, so a copy the person edited is never overwritten.
 * A release that changes the plugin adds its new hash here (a test checks
 * that the shipped plugin's hash is listed).
 */
export const KNOWN_BAR_PLUGIN_HASHES: ReadonlySet<string> = new Set([
  "3bbfcd825dca09dbfbfb92eb5cbc85d57ae83fdbb8e707c979a4ff6e04a17519",
  "11c8a07c2a5cc52b91c0580cbab75124c450f8979a379fce5171723318ccd6d4",
  "0e26c67b0ee56175d00919a517eb8932dff8996278ddf0f0a8766a2335dd09e2",
  "0306a3121d94064b6180ca63d8e09fb22a7d5f351c00327c3424e64f0056b25f",
  "a26b4267a801d335310e67ed04668bbbd17cfcec8e6373ae06a823c28d4646de",
  "7c51cf22e41a791cf4468c63da67c85f3b1a6369c3cbdf928346223305776dcf",
]);

/** sha256 over `<relative path>\0<sha256 of the file>\n` for every regular
 * file under `dir`, sorted by path. */
export function pluginTreeHash(dir: string): string {
  const files: Array<[string, string]> = [];
  const walk = (at: string) => {
    for (const entry of fs.readdirSync(at, { withFileTypes: true })) {
      const full = path.join(at, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        files.push([path.relative(dir, full).split(path.sep).join("/"), createHash("sha256").update(fs.readFileSync(full)).digest("hex")]);
      }
    }
  };
  walk(dir);
  files.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return createHash("sha256").update(files.map(([rel, hash]) => `${rel}\0${hash}\n`).join("")).digest("hex");
}

export type BarRefresh = "not_installed" | "current" | "edited" | "refreshed" | "would_refresh";

/** Refresh the installed bar widget from this package, but only when the
 * installed copy is one a release shipped unchanged. */
export function refreshPackagedBarPlugin(opts: {
  home?: string;
  source?: string;
  run?: OmarchyRunner;
  rescan?: () => void;
  dryRun?: boolean;
} = {}): { result: BarRefresh; message: string } {
  const target = path.join(omarchyPluginsDir(opts.home), BAR_PLUGIN_ID);
  if (!fs.existsSync(target)) return { result: "not_installed", message: "The MindGraph bar widget is not installed; left alone." };
  const source = opts.source ?? barPluginSource();
  if (!source) return { result: "current", message: "The MindGraph bar plugin files were not found in this installation; the widget was left alone." };
  const installed = pluginTreeHash(target);
  if (installed === pluginTreeHash(source)) return { result: "current", message: "The MindGraph bar widget is current." };
  if (!KNOWN_BAR_PLUGIN_HASHES.has(installed)) {
    return { result: "edited", message: `The MindGraph bar widget at ${target} was changed by hand, so it was left alone. Run mindgraph-mcp desktop install-bar to replace it.` };
  }
  if (opts.dryRun) return { result: "would_refresh", message: `Would update the MindGraph bar widget at ${target}.` };
  return { result: "refreshed", message: installBarPlugin({ home: opts.home, source, run: opts.run, rescan: opts.rescan }) };
}
