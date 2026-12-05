/**
 * Personal skill sync: what `skills on` restores besides skills, agents and
 * commands.
 *
 * - An instruction file (CLAUDE.md, AGENTS.md, GEMINI.md) is saved per
 *   device. A device that has none, and has never saved one, gets the most
 *   recently saved copy from another device, once, after a line says where
 *   it came from.
 * - Plugins are saved as a list of names with the version and commit that
 *   were installed. The member is asked once; each plugin is installed by
 *   Claude Code's own command, and counts as restored only when the version
 *   and commit match what was saved.
 *
 * Only the foreground command does any of this. A background pass saves
 * these and never writes or installs one.
 */

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

import { type PersonalApi } from "./skill-sync-api.js";
import { MAX_FILE_BYTES, hiddenCharacter, sha256Hex } from "./skill-sync-core.js";
import {
  installedPlugin,
  knownMarketplaces,
  parsePluginList,
  type InstructionFile,
  type SavedPlugin,
  type SyncPaths,
} from "./skill-sync.js";

export interface RestoreIo {
  out(line: string): void;
  ask(prompt: string): Promise<string>;
  isTTY: boolean;
  /** Run a program with the terminal attached. Resolves to its exit code,
   * or undefined when the program could not be started. */
  run?: (command: string, args: string[]) => Promise<number | undefined>;
}

type Row = Record<string, unknown>;

export interface Listed {
  items: Row[];
  installations: Row[];
  installation: string;
}

/** Everything the member's account holds, as this device may see it. */
export async function listAll(api: PersonalApi): Promise<Listed | undefined> {
  const items: Row[] = [];
  let installations: Row[] = [];
  let installation = "";
  for (let offset = 0; ; ) {
    const answer = await api.call({ action: "list", offset, limit: 2000 });
    if (answer.status !== 200) return undefined;
    const page = Array.isArray(answer.body.items) ? (answer.body.items as Row[]) : [];
    items.push(...page);
    if (offset === 0) {
      installations = Array.isArray(answer.body.installations) ? (answer.body.installations as Row[]) : [];
      installation = typeof answer.body.installation === "string" ? answer.body.installation : "";
    }
    offset += page.length;
    if (page.length === 0 || offset >= (Number(answer.body.total) || 0)) break;
  }
  return installation ? { items, installations, installation } : undefined;
}

/** The item of a kind and tool that another device saved most recently.
 * With `newOnly`, undefined when this device has saved one of its own. */
function latestElsewhere(listed: Listed, kind: string, tool: string, newOnly: boolean): Row | undefined {
  const all = listed.items.filter((item) => item.kind === kind && item.tool === tool && item.state === "on");
  if (newOnly && all.some((item) => item.name === listed.installation)) return undefined;
  return all
    .filter((item) => item.name !== listed.installation)
    .sort((a, b) => (Number(b.updated_at) || 0) - (Number(a.updated_at) || 0))[0];
}

function deviceName(listed: Listed, installation: unknown): string {
  const row = listed.installations.find((entry) => entry.installation === installation);
  return typeof row?.name === "string" && row.name !== "" ? row.name : "another device";
}

function shortDay(seconds: unknown): string {
  return new Date((Number(seconds) || 0) * 1000).toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

/** The one file a saved instruction file or plugin list holds, verified
 * against its hash. */
async function fetchOnlyFile(api: PersonalApi, uid: unknown): Promise<Buffer | undefined> {
  const got = await api.call({ action: "get", uid });
  const files = got.status === 200 && Array.isArray(got.body.files) ? (got.body.files as Row[]) : [];
  if (files.length !== 1) return undefined;
  const { sha256, size } = files[0];
  if (typeof sha256 !== "string" || !/^[0-9a-f]{64}$/.test(sha256)) return undefined;
  if (typeof size !== "number" || size > MAX_FILE_BYTES) return undefined;
  const answer = await api.call({ action: "blob_get", hashes: [sha256] });
  const blobs = answer.status === 200 && Array.isArray(answer.body.blobs) ? (answer.body.blobs as Row[]) : [];
  const bytes = Buffer.from(String(blobs[0]?.data ?? ""), "base64");
  return blobs.length === 1 && sha256Hex(bytes) === sha256 ? bytes : undefined;
}

function isDir(file: string): boolean {
  try {
    return fs.statSync(file).isDirectory();
  } catch {
    return false;
  }
}

export interface InstructionPlan {
  source: InstructionFile;
  item: Row;
}

/** The instruction files this device would be given: its tool is here, it
 * has no such file (not even an empty one or a link), and another device
 * saved one. */
export function planInstructions(paths: SyncPaths, listed: Listed): InstructionPlan[] {
  const plans: InstructionPlan[] = [];
  for (const source of paths.instructions ?? []) {
    if (fs.lstatSync(source.file, { throwIfNoEntry: false }) || !isDir(source.base)) continue;
    const item = latestElsewhere(listed, "instructions", source.tool, true);
    if (item) plans.push({ source, item });
  }
  return plans;
}

/** Write each planned instruction file, after saying where it came from.
 * A file that appeared in the meantime is left alone, and one that carries
 * hidden characters is not written. Returns how many were written. */
export async function restoreInstructions(plans: InstructionPlan[], api: PersonalApi, listed: Listed, io: RestoreIo): Promise<number> {
  let written = 0;
  for (const { source, item } of plans) {
    const name = path.basename(source.file);
    const bytes = await fetchOnlyFile(api, item.uid);
    if (!bytes || hiddenCharacter(bytes.toString("utf8")) !== undefined) {
      io.out(`Couldn't restore ${name}.`);
      continue;
    }
    io.out(`${name} came from ${deviceName(listed, item.name)}, saved ${shortDay(item.updated_at)}.`);
    try {
      fs.writeFileSync(source.file, bytes, { flag: "wx", mode: 0o600 });
      written += 1;
    } catch {
      io.out(`Couldn't write ${name}. It was left as it is.`);
    }
  }
  return written;
}

function runAttached(command: string, args: string[]): Promise<number | undefined> {
  return new Promise((resolve) => {
    try {
      const child = spawn(command, args, { stdio: "inherit" });
      child.on("error", () => resolve(undefined));
      child.on("close", (code) => resolve(code ?? 1));
    } catch {
      resolve(undefined);
    }
  });
}

function plural(count: number, one: string): string {
  return `${count} ${one}${count === 1 ? "" : "s"}`;
}

const short = (commit: string | undefined): string => (commit ? commit.slice(0, 7) : "unknown commit");

/** How a marketplace is added, when what was saved is a plain repository or
 * address. Anything else is not printed as a command. */
function marketplaceSource(saved: unknown): string | undefined {
  const source = saved as { repo?: unknown; url?: unknown } | undefined;
  const text = typeof source?.repo === "string" ? source.repo : typeof source?.url === "string" ? source.url : "";
  return /^[A-Za-z0-9][A-Za-z0-9._/:@-]*$/.test(text) ? text : undefined;
}

/**
 * Offer to reinstall the plugins another device had and this one lacks.
 *
 * @param asked The member was already asked on this device.
 * @returns Whether the question was put, so it is put only once.
 */
export async function restorePlugins(
  paths: SyncPaths,
  api: PersonalApi,
  listed: Listed,
  io: RestoreIo,
  asked: boolean,
): Promise<boolean> {
  const files = paths.plugins;
  if (!files || !isDir(path.dirname(files.settings))) return false;
  const item = latestElsewhere(listed, "plugins", "claude", false);
  if (!item) return false;
  const bytes = await fetchOnlyFile(api, item.uid);
  const saved: SavedPlugin[] = bytes ? parsePluginList(bytes.toString("utf8")) : [];
  const missing = saved.filter((plugin) => !installedPlugin(files, plugin.id));
  if (missing.length === 0) return false;
  const label = (plugin: SavedPlugin) => plugin.id.slice(0, plugin.id.lastIndexOf("@"));
  const names = missing.map(label).join(", ");
  if (!io.isTTY || asked) {
    io.out(`${plural(missing.length, "plugin")} from ${deviceName(listed, item.name)} not installed here: ${names}.`);
    return false;
  }
  const answer = (await io.ask(`Reinstall ${plural(missing.length, "plugin")} (${names})? [Y/n] `)).trim().toLowerCase();
  if (answer !== "" && answer !== "y" && answer !== "yes") return true;

  const run = io.run ?? runAttached;
  let restored = 0;
  for (const plugin of missing) {
    const market = plugin.id.slice(plugin.id.lastIndexOf("@") + 1);
    if (!Object.prototype.hasOwnProperty.call(knownMarketplaces(files), market)) {
      const source = marketplaceSource(plugin.marketplace);
      io.out(
        source
          ? `${label(plugin)} comes from a marketplace this device doesn't have. Add it, then run this again: claude plugin marketplace add ${source}`
          : `${label(plugin)} comes from a marketplace this device doesn't have (${market}). Add it in Claude Code, then run this again.`,
      );
      continue;
    }
    const code = await run("claude", ["plugin", "install", plugin.id, "--scope", "user"]);
    if (code === undefined) {
      io.out("Claude Code's command isn't available here, so no plugin was installed.");
      break;
    }
    const now = installedPlugin(files, plugin.id);
    if (!now) {
      io.out(`${label(plugin)} wasn't installed.`);
    } else if (now.version === plugin.version && now.commit === plugin.commit) {
      restored += 1;
    } else {
      io.out(
        `${label(plugin)} installed as ${now.version ?? "unknown version"} (${short(now.commit)}); ` +
          `${deviceName(listed, item.name)} had ${plugin.version ?? "unknown version"} (${short(plugin.commit)}).`,
      );
    }
  }
  if (restored > 0) io.out(`Reinstalled ${plural(restored, "plugin")}.`);
  return true;
}
