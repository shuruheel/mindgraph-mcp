import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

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
