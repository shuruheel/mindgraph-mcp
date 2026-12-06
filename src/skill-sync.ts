/**
 * Personal skill sync: one pass.
 *
 * A pass makes this device's skill folders and the member's MindGraph account
 * agree. Agent and command definitions sync the same way, each inside the one
 * tool it belongs to. Instruction files and the list of plugins are saved per
 * device and never written by a pass. It runs in its own process (`mindgraph-mcp skills sync`), started
 * detached by the MCP server as it begins and as it exits, or in the
 * foreground by `skills on`. No hook starts it and nothing waits for it.
 *
 * What a pass may never do:
 * - overwrite a folder whose edit it has not saved;
 * - delete: a folder it displaces is moved to a local folder and kept 30 days;
 * - treat a missing or replaced skill folder root as "every skill deleted";
 * - write into another program's folders.
 *
 * Every move of a folder is written to the record before it happens, so a
 * pass that is killed at any point is finished or undone by the next one,
 * and a folder that is absent counts as the member's deletion only when the
 * record shows no move.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import crypto from "node:crypto";

import { evalMode } from "./eval-guard.js";
import { mindgraphConfigDir, mindgraphDataDir, passwdHome } from "./hook-env.js";
import { claudeConfigDir } from "./import-notes.js";
import {
  refusalCode,
  writeFileAtomic,
  type ApiAnswer,
  type PersonalApi,
  type SyncAccount,
} from "./skill-sync-api.js";
import {
  MAX_FILES,
  MAX_REQUEST_BYTES,
  bundleHash,
  checkFolder,
  decide,
  fileListProblem,
  isOrganizationSkill,
  sha256Hex,
  validName,
  type Blocked,
  type FileEntry,
  type ReadFile,
  type RuleInput,
} from "./skill-sync-core.js";

export const ROOT_MARKER = ".mindgraph-root";
export const SKIP_MARKER = ".mindgraph-skip";
const KEEP_MS = 30 * 24 * 60 * 60 * 1000;
const PENDING_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const BACKOFF_MIN_MS = 10 * 60 * 1000;
const BACKOFF_MAX_MS = 6 * 60 * 60 * 1000;
const WALK_MAX_DEPTH = 16;
const MARKER_TEXT = "MindGraph keeps the skills in this folder in sync.\n";

// ── Paths ─────────────────────────────────────────────────────────────

export type RootId = "claude" | "agents" | "codex";

/** One tool's folder of agent or command definitions. A definition is a file
 * with the lane's extension, or a folder that holds such files. */
export interface DefinitionLane {
  kind: "agent" | "command";
  tool: string;
  dir: string;
  /** The tool's own folder. `dir` is made only when this exists. */
  base: string;
  extension: string;
}

/** A tool's user-level instruction file. */
export interface InstructionFile {
  tool: string;
  file: string;
  /** The tool's own folder: a file is restored only when this exists. */
  base: string;
}

/** Where Claude Code records its plugins. */
export interface PluginFiles {
  settings: string;
  installed: string;
  marketplaces: string;
  /** Plugins the member's account brings; they are not saved. */
  synced: string;
}

export interface SyncPaths {
  /** The tool folders, in the order a skill's home is looked for. A skill
   * that is on is made present in every root with `place`. */
  roots: Array<{ id: RootId; dir: string; place: boolean }>;
  /** Agent and command folders, one per kind and tool. */
  lanes?: DefinitionLane[];
  instructions?: InstructionFile[];
  plugins?: PluginFiles;
  /** Folders another program keeps (Claude Code's copies of claude.ai
   * skills): read, never written. */
  foreign?: string;
  /** MindGraph's own home folders, for skills that arrived from the server. */
  own: string;
  held: string;
  removed: string;
  staging: string;
  record: string;
  lock: string;
  again: string;
}

export function syncPaths(env: NodeJS.ProcessEnv = process.env): SyncPaths {
  const config = mindgraphConfigDir(env).dir;
  const data = mindgraphDataDir(env);
  const home = passwdHome() ?? os.homedir();
  const claudeDir = claudeConfigDir(env) ?? path.join(home, ".claude");
  const claude = path.join(claudeDir, "skills");
  const codexHome = env.CODEX_HOME && path.isAbsolute(env.CODEX_HOME) ? env.CODEX_HOME : path.join(home, ".codex");
  const geminiDir = path.join(home, ".gemini");
  return {
    lanes: [
      { kind: "agent", tool: "claude", dir: path.join(claudeDir, "agents"), base: claudeDir, extension: ".md" },
      { kind: "agent", tool: "codex", dir: path.join(codexHome, "agents"), base: codexHome, extension: ".toml" },
      { kind: "agent", tool: "gemini", dir: path.join(geminiDir, "agents"), base: geminiDir, extension: ".md" },
      { kind: "command", tool: "claude", dir: path.join(claudeDir, "commands"), base: claudeDir, extension: ".md" },
      { kind: "command", tool: "gemini", dir: path.join(geminiDir, "commands"), base: geminiDir, extension: ".toml" },
    ],
    instructions: [
      { tool: "claude", file: path.join(claudeDir, "CLAUDE.md"), base: claudeDir },
      { tool: "codex", file: path.join(codexHome, "AGENTS.md"), base: codexHome },
      { tool: "gemini", file: path.join(geminiDir, "GEMINI.md"), base: geminiDir },
    ],
    plugins: {
      settings: path.join(claudeDir, "settings.json"),
      installed: path.join(claudeDir, "plugins", "installed_plugins.json"),
      marketplaces: path.join(claudeDir, "plugins", "known_marketplaces.json"),
      synced: path.join(claudeDir, "plugins", "synced"),
    },
    roots: [
      { id: "claude", dir: claude, place: true },
      { id: "agents", dir: path.join(home, ".agents", "skills"), place: true },
      { id: "codex", dir: path.join(codexHome, "skills"), place: false },
    ],
    foreign: path.join(claude, "synced"),
    own: path.join(data, "skills"),
    held: path.join(data, "skills-held"),
    removed: path.join(data, "skills-removed"),
    staging: path.join(data, "skills-staging"),
    record: path.join(config, "skill-sync.json"),
    lock: path.join(config, "skill-sync.lock"),
    again: path.join(config, "skill-sync.again"),
  };
}

/** Where a lane's paused and displaced definitions are kept. */
function laneDirs(paths: SyncPaths, lane: Pick<DefinitionLane, "kind" | "tool">): { held: string; removed: string } {
  const data = path.dirname(paths.held);
  return {
    held: path.join(data, `${lane.kind}s-held`, lane.tool),
    removed: path.join(data, `${lane.kind}s-removed`, lane.tool),
  };
}

function laneOf(paths: SyncPaths, kind: string, tool: string): DefinitionLane | undefined {
  return (paths.lanes ?? []).find((lane) => lane.kind === kind && lane.tool === tool);
}

/** Whether a definition's name is one file's (it carries the lane's
 * extension) and not a folder's. */
function isFileName(name: string, lane: DefinitionLane): boolean {
  return name.toLowerCase().endsWith(lane.extension);
}

// ── The record ────────────────────────────────────────────────────────

/** size, mode, mtimeMs, ctimeMs, sha256: lets a pass skip hashing a file
 * that has not changed. Times never decide which side wins. */
type StatCache = Record<string, [number, number, number, number, string]>;

interface Move {
  kind: "park" | "unpark" | "remove" | "relocate" | "swap";
  from: string;
  to: string;
  /** For a swap: the staged download that takes `from`'s place. */
  staged?: string;
  /** For a swap: what the item becomes once the swap is done. */
  version?: number;
  hash?: string;
}

interface ItemRecord {
  uid?: string;
  version?: number;
  /** The folder's hash at the last sync (R). */
  hash?: string;
  /** Where the skill's real folder is. */
  home: string;
  /** Another program's folder: only ever read. */
  foreign?: boolean;
  /** Links MindGraph made to the home folder. */
  placed: string[];
  parked?: "parking" | "parked";
  move?: Move;
  files?: StatCache;
}

interface Pending {
  operationId: string;
  key: string;
  body: Record<string, unknown>;
  /** The folder hash the request uploads. */
  hash: string;
  /** For a history-only save: the kept folder it came from. */
  keptPath?: string;
  at: string;
}

/** What was last saved of an instruction file or the plugin list. */
interface BackupRecord {
  uid?: string;
  version?: number;
  hash?: string;
}

interface Kept {
  path: string;
  key: string;
  uid?: string;
  hash: string;
  at: string;
  files?: StatCache;
}

export interface SyncRecord {
  v: 1;
  account?: SyncAccount;
  /** How the server names this device. */
  installation?: string;
  /** `skills off`: nothing runs until `skills on`. */
  off?: boolean;
  items: Record<string, ItemRecord>;
  /** Instruction files and the plugin list, by item key. */
  backups?: Record<string, BackupRecord>;
  /** The member was told that agents, commands, instruction files and
   * plugin names are kept too. Until then a pass reads and saves only
   * skills: a device turned on before those were added is not widened
   * without being asked. */
  also?: boolean;
  /** `skills on` has asked once whether to reinstall plugins. */
  pluginsAsked?: boolean;
  pending: Pending[];
  kept: Kept[];
  last?: {
    at: string;
    ok: boolean;
    reason?: string;
    failures?: number;
    retryAfter?: string;
    synced: number;
    total: number;
    waiting: string[];
    suggestions: string[];
    blocked: Blocked[];
    notes: string[];
  };
}

export function loadRecord(file: string): SyncRecord {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as SyncRecord;
    if (parsed && parsed.v === 1 && parsed.items && Array.isArray(parsed.pending) && Array.isArray(parsed.kept)) {
      return parsed;
    }
  } catch {
    // No record, or one that cannot be read: start from nothing. An empty
    // record never causes a removal, because removal needs a recorded item.
  }
  return { v: 1, items: {}, pending: [], kept: [] };
}

export function saveRecord(file: string, record: SyncRecord): void {
  writeFileAtomic(file, `${JSON.stringify(record)}\n`);
}

// ── The lock ──────────────────────────────────────────────────────────

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function lockOwner(file: string): number | undefined {
  try {
    const owner = Number(fs.readFileSync(file, "utf8").trim());
    return Number.isInteger(owner) && owner > 0 ? owner : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Take the pass lock: a file holding this process's id. A lock whose process
 * is gone is stale. Returns false when another pass is running.
 *
 * The lock is made by linking a file that already holds the id, so it never
 * exists empty. A stale lock is moved aside before it is removed, and what
 * was moved is checked: if another starter replaced the stale lock in
 * between, its lock is put back and this one gives way.
 */
export function acquireLock(file: string): boolean {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const mine = `${file}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(mine, String(process.pid), { mode: 0o600 });
  try {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        fs.linkSync(mine, file);
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      const owner = lockOwner(file);
      if (owner !== undefined && alive(owner)) return false;
      const aside = `${file}.${crypto.randomUUID()}.stale`;
      try {
        fs.renameSync(file, aside);
      } catch {
        continue;
      }
      const moved = lockOwner(aside);
      if (moved !== undefined && alive(moved)) {
        try {
          fs.linkSync(aside, file);
        } catch {
          // Someone else holds it now.
        }
        fs.rmSync(aside, { force: true });
        return false;
      }
      fs.rmSync(aside, { force: true });
    }
    return false;
  } finally {
    fs.rmSync(mine, { force: true });
  }
}

export function releaseLock(file: string): void {
  try {
    if (fs.readFileSync(file, "utf8").trim() === String(process.pid)) fs.rmSync(file, { force: true });
  } catch {
    // Already gone.
  }
}

// ── Reading folders ───────────────────────────────────────────────────

function lstat(file: string): fs.Stats | undefined {
  try {
    return fs.lstatSync(file);
  } catch {
    return undefined;
  }
}

function isRealDir(file: string): boolean {
  return lstat(file)?.isDirectory() === true;
}

function inside(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/** A file changed this recently is read again by the next pass. */
const RECENT_CHANGE_MS = 2_000;

/**
 * What to remember about a file so the next pass need not read it. A file
 * system records times more coarsely than two writes can follow each other,
 * so a file changed moments ago could change again, to the same size, and
 * keep the same times. Such a file is remembered with a time no file has, and
 * the next pass reads it.
 */
function cacheEntry(stat: fs.Stats, sha: string, now: number): StatCache[string] {
  const settled = now - Math.max(stat.mtimeMs, stat.ctimeMs) > RECENT_CHANGE_MS;
  return [stat.size, stat.mode, settled ? stat.mtimeMs : -1, stat.ctimeMs, sha];
}

export interface FolderRead {
  files: FileEntry[];
  hash: string;
  cache: StatCache;
}

export type FolderProblem = Pick<Blocked, "reason" | "file">;

/**
 * List and hash one folder. A file whose size, mode and times match `cache`
 * is not read again, unless it had changed moments before `cache` was made. A link that leaves the folder, an unreadable file or a
 * folder too large to walk is a problem: the folder cannot sync.
 */
export function readFolder(dir: string, cache: StatCache = {}, now: number = Date.now()): FolderRead | FolderProblem {
  const files: FileEntry[] = [];
  const next: StatCache = {};
  let realRoot: string;
  try {
    realRoot = fs.realpathSync(dir);
  } catch {
    return { reason: "unreadable", file: "." };
  }
  let problem: FolderProblem | undefined;
  const walk = (current: string, rel: string, depth: number): void => {
    if (problem) return;
    let names: string[];
    try {
      names = fs.readdirSync(current).sort();
    } catch {
      problem = { reason: "unreadable", file: rel || "." };
      return;
    }
    for (const name of names) {
      if (problem) return;
      if (rel === "" && (name === SKIP_MARKER || name === ROOT_MARKER)) continue;
      const full = path.join(current, name);
      const logical = rel ? `${rel}/${name}` : name;
      let stat = lstat(full);
      if (!stat) continue;
      if (stat.isSymbolicLink()) {
        let target: string;
        try {
          target = fs.realpathSync(full);
          stat = fs.statSync(full);
        } catch {
          problem = { reason: "link_outside", file: logical };
          return;
        }
        if (!inside(realRoot, target) || !stat.isFile()) {
          problem = { reason: "link_outside", file: logical };
          return;
        }
      }
      if (stat.isDirectory()) {
        if (depth >= WALK_MAX_DEPTH) {
          problem = { reason: "bad_path", file: logical };
          return;
        }
        walk(full, logical, depth + 1);
        continue;
      }
      if (!stat.isFile()) {
        problem = { reason: "unreadable", file: logical };
        return;
      }
      if (files.length >= MAX_FILES * 4) {
        problem = { reason: "too_many_files" };
        return;
      }
      const executable = process.platform !== "win32" && (stat.mode & 0o111) !== 0;
      const known = cache[logical];
      let sha: string;
      if (
        known &&
        known[0] === stat.size &&
        known[1] === stat.mode &&
        known[2] === stat.mtimeMs &&
        known[3] === stat.ctimeMs
      ) {
        sha = known[4];
      } else {
        try {
          sha = sha256Hex(fs.readFileSync(full));
        } catch {
          problem = { reason: "unreadable", file: logical };
          return;
        }
      }
      next[logical] = cacheEntry(stat, sha, now);
      files.push({ path: logical, sha256: sha, size: stat.size, executable });
    }
  };
  walk(dir, "", 0);
  if (problem) return problem;
  return { files, hash: bundleHash(files), cache: next };
}

/**
 * List and hash one item: a folder, or a single file, whose one entry is
 * named `as`. The name is given when the file has been moved somewhere it
 * carries another name, so that its hash stays the item's.
 */
export function readItem(
  target: string,
  cache: StatCache = {},
  as?: string,
  now: number = Date.now(),
): FolderRead | FolderProblem {
  const stat = lstat(target);
  if (!stat?.isFile()) return readFolder(target, cache, now);
  const name = as ?? path.basename(target);
  const known = cache[name];
  let sha: string;
  if (known && known[0] === stat.size && known[1] === stat.mode && known[2] === stat.mtimeMs && known[3] === stat.ctimeMs) {
    sha = known[4];
  } else {
    try {
      sha = sha256Hex(fs.readFileSync(target));
    } catch {
      return { reason: "unreadable", file: name };
    }
  }
  const executable = process.platform !== "win32" && (stat.mode & 0o111) !== 0;
  const files: FileEntry[] = [{ path: name, sha256: sha, size: stat.size, executable }];
  return { files, hash: bundleHash(files), cache: { [name]: cacheEntry(stat, sha, now) } };
}

/** A real folder or file: not a link, and not absent. */
function isReal(file: string): boolean {
  const stat = lstat(file);
  return stat !== undefined && (stat.isDirectory() || stat.isFile());
}

/** Thrown when a move's destination holds something: it is never replaced. */
export class PlaceTaken extends Error {
  constructor(readonly place: string) {
    super(`${place} is in use`);
  }
}

/**
 * Put a file or folder at `to` only if nothing is there. Renaming a file
 * onto another replaces it without a word, so a file is linked into place,
 * which fails when the name exists, and its old name is then removed. A pass
 * killed between the two leaves one file under both names; `sameFile` lets
 * the next pass see that and finish.
 */
function place(from: string, to: string, file: boolean): void {
  if (!file) {
    if (lstat(to)) throw new PlaceTaken(to);
    fs.renameSync(from, to);
    return;
  }
  try {
    fs.linkSync(from, to);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EEXIST") throw new PlaceTaken(to);
    if (code === "EXDEV") throw error;
    // A file system with no links: look, then rename.
    if (lstat(to)) throw new PlaceTaken(to);
    fs.renameSync(from, to);
    return;
  }
  fs.unlinkSync(from);
}

/** Whether two names are one regular file: a file move that was not finished. */
function sameFile(a: string, b: string): boolean {
  const one = lstat(a);
  const two = lstat(b);
  return one !== undefined && two !== undefined && one.isFile() && two.isFile() && one.dev === two.dev && one.ino === two.ino;
}

/**
 * Move a folder or a file to a place that must be free (`PlaceTaken` if it is
 * not). A rename where both ends are on one file system; otherwise a copy
 * beside the destination, moved into place, after which the original is
 * removed only if the copy hashes the same.
 */
export function moveDir(from: string, to: string): void {
  const file = lstat(from)?.isFile() === true;
  try {
    place(from, to, file);
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
  }
  // Dot-prefixed, so a copy left by a crash is never read as a skill.
  const temp = path.join(path.dirname(to), `.${path.basename(to)}.${crypto.randomUUID()}.tmp`);
  fs.cpSync(from, temp, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true });
  const before = readItem(from, {}, path.basename(from));
  const after = readItem(temp, {}, path.basename(from));
  if (isProblem(before) || isProblem(after) || before.hash !== after.hash) {
    fs.rmSync(temp, { recursive: true, force: true });
    throw new Error(`could not move ${from}: the copy did not match`);
  }
  try {
    place(temp, to, file);
  } catch (error) {
    fs.rmSync(temp, { recursive: true, force: true });
    throw error;
  }
  // The original leaves in one step, so a crash never leaves half of it
  // where a pass would read it as the skill.
  const gone = path.join(path.dirname(from), `.${path.basename(from)}.${crypto.randomUUID()}.gone`);
  fs.renameSync(from, gone);
  fs.rmSync(gone, { recursive: true, force: true });
}

function isProblem(read: FolderRead | FolderProblem): read is FolderProblem {
  return "reason" in read;
}

/** Hash a folder with no cache: what is on disk right now. */
function hashNow(dir: string, as?: string): string | undefined {
  const read = readItem(dir, {}, as);
  return isProblem(read) ? undefined : read.hash;
}

interface LocalFolder {
  name: string;
  /** The real folder that is this skill's home. */
  home: string;
  root: RootId | "own" | "foreign" | "lane";
  foreign: boolean;
  hash?: string;
  cache?: StatCache;
  files?: FileEntry[];
  /** Set when the folder cannot be read as a skill this pass. */
  skip?: FolderProblem | "marker" | "organization";
}

interface Scan {
  /** Roots a pass may act in. A root that is missing, or present without its
   * marker, is unavailable: nothing under it is removed or written. */
  available: Set<string>;
  folders: Map<string, LocalFolder>;
  notes: string[];
}

function display(file: string): string {
  const home = passwdHome() ?? os.homedir();
  return file === home || file.startsWith(`${home}${path.sep}`) ? `~${file.slice(home.length)}` : file;
}

function hasMarker(dir: string): boolean {
  return isRealDir(dir) && lstat(path.join(dir, ROOT_MARKER))?.isFile() === true;
}

/** The plugin-sourced skills in another program's folders. */
function foreignFolders(root: string | undefined): Array<{ name: string; dir: string }> {
  if (!root || !isRealDir(root)) return [];
  const out: Array<{ name: string; dir: string }> = [];
  let buckets: string[];
  try {
    buckets = fs.readdirSync(root).sort();
  } catch {
    return [];
  }
  for (const bucket of buckets) {
    const dir = path.join(root, bucket);
    if (!isRealDir(dir)) continue;
    let skills: unknown;
    try {
      skills = (JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8")) as { skills?: unknown }).skills;
    } catch {
      continue;
    }
    if (!Array.isArray(skills)) continue;
    for (const entry of skills as Array<Record<string, unknown>>) {
      if (entry?.source !== "plugin") continue;
      for (const candidate of [entry.skillId, entry.name]) {
        if (typeof candidate !== "string" || !validName(candidate)) continue;
        const folder = path.join(dir, candidate);
        if (isRealDir(folder) && lstat(path.join(folder, "SKILL.md"))?.isFile()) {
          out.push({ name: candidate, dir: folder });
          break;
        }
      }
    }
  }
  return out;
}

/**
 * @param wanted Lanes (`kind/tool`) the server holds a definition for. Such a
 *   lane's folder is made when the tool is on this device and has none.
 */
function scan(paths: SyncPaths, record: SyncRecord, wanted: Set<string> = new Set()): Scan {
  const available = new Set<string>();
  const folders = new Map<string, LocalFolder>();
  const notes: string[] = [];
  // A root with its marker is available. One without is available only when
  // the record holds nothing under it, so nothing can be mistaken for
  // deleted; it is then marked. Otherwise it is missing or was replaced.
  const usable = (dir: string): boolean => {
    if (hasMarker(dir)) return true;
    const recorded = Object.values(record.items).some((item) => !item.foreign && path.dirname(item.home) === dir);
    if (recorded) {
      notes.push(`${display(dir)} is missing or was replaced. Nothing was removed.`);
      return false;
    }
    if (!isRealDir(dir)) return false;
    try {
      fs.writeFileSync(path.join(dir, ROOT_MARKER), MARKER_TEXT, { flag: "wx" });
      return true;
    } catch {
      return false;
    }
  };
  const others = new Map<string, string[]>();

  const consider = (name: string, dir: string, root: LocalFolder["root"]): void => {
    const key = itemKey(name);
    if (folders.get(key)?.home === dir) return;
    if (folders.has(key)) {
      others.set(key, [...(others.get(key) ?? []), dir]);
      return;
    }
    const folder: LocalFolder = { name, home: dir, root, foreign: root === "foreign" };
    if (!validName(name)) folder.skip = { reason: "bad_path", file: name };
    else if (lstat(path.join(dir, SKIP_MARKER))) folder.skip = "marker";
    else {
      let skillMd = "";
      try {
        skillMd = fs.readFileSync(path.join(dir, "SKILL.md"), "utf8");
      } catch {
        // Read as bytes below; an unreadable SKILL.md is reported there.
      }
      if (isOrganizationSkill(skillMd)) folder.skip = "organization";
    }
    if (!folder.skip) {
      const read = readFolder(dir, record.items[key]?.home === dir ? record.items[key]?.files : undefined);
      if (isProblem(read)) folder.skip = read;
      else {
        folder.hash = read.hash;
        folder.cache = read.cache;
        folder.files = read.files;
      }
    }
    folders.set(key, folder);
  };

  for (const root of paths.roots) if (usable(root.dir)) available.add(root.dir);
  if (usable(paths.own)) available.add(paths.own);
  // A skill's home stays where the record says while that folder exists, so
  // another real folder of the same name never takes its place.
  for (const [key, item] of Object.entries(record.items)) {
    if (!key.startsWith("skill//")) continue;
    const name = key.split("/").pop() ?? "";
    if (item.foreign || item.parked || !available.has(path.dirname(item.home))) continue;
    if (path.basename(item.home) !== name) continue;
    if (isRealDir(item.home) && lstat(path.join(item.home, "SKILL.md"))?.isFile()) {
      consider(name, item.home, rootOf(paths, item.home));
    }
  }
  for (const root of paths.roots) {
    if (!available.has(root.dir)) continue;
    let names: string[];
    try {
      names = fs.readdirSync(root.dir).sort();
    } catch {
      available.delete(root.dir);
      continue;
    }
    for (const name of names) {
      if (name.startsWith(".")) continue;
      const full = path.join(root.dir, name);
      const stat = lstat(full);
      if (!stat) continue;
      if (root.id === "claude" && name === "synced") continue;
      if (stat.isDirectory() && lstat(path.join(full, "SKILL.md"))?.isFile()) consider(name, full, root.id);
    }
  }
  if (available.has(paths.own)) {
    for (const name of fs.readdirSync(paths.own).sort()) {
      const full = path.join(paths.own, name);
      if (!name.startsWith(".") && isRealDir(full) && lstat(path.join(full, "SKILL.md"))?.isFile()) {
        consider(name, full, "own");
      }
    }
  }
  for (const foreign of foreignFolders(paths.foreign)) {
    consider(foreign.name, foreign.dir, "foreign");
  }
  for (const lane of record.also ? (paths.lanes ?? []) : []) {
    const recorded = Object.values(record.items).some((item) => path.dirname(item.home) === lane.dir);
    if (!lstat(lane.dir) && !recorded && wanted.has(`${lane.kind}/${lane.tool}`) && isRealDir(lane.base)) {
      try {
        fs.mkdirSync(lane.dir);
      } catch {
        // Reported below as unavailable.
      }
    }
    if (!usable(lane.dir)) continue;
    let names: string[];
    try {
      names = fs.readdirSync(lane.dir).sort();
    } catch {
      continue;
    }
    available.add(lane.dir);
    for (const name of names) {
      if (name.startsWith(".")) continue;
      const full = path.join(lane.dir, name);
      const stat = lstat(full);
      // A link is someone else's arrangement: never read as a definition.
      if (!stat || stat.isSymbolicLink()) continue;
      const file = stat.isFile();
      if (file !== isFileName(name, lane) || (!file && !stat.isDirectory())) continue;
      const key = itemKey(name, lane.kind, lane.tool);
      const folder: LocalFolder = { name, home: full, root: "lane", foreign: false };
      if (!validName(name)) folder.skip = { reason: "bad_path", file: name };
      else if (!file && lstat(path.join(full, SKIP_MARKER))) folder.skip = "marker";
      else {
        const read = readItem(full, record.items[key]?.home === full ? record.items[key]?.files : undefined);
        if (isProblem(read)) folder.skip = read;
        else if (!read.files.some((entry) => entry.path.toLowerCase().endsWith(lane.extension))) {
          // A folder with no definition in it is not one.
          continue;
        } else {
          folder.hash = read.hash;
          folder.cache = read.cache;
          folder.files = read.files;
        }
      }
      folders.set(key, folder);
    }
  }
  // Another real folder of the same name: left alone when it holds the same
  // content, never read or written when it differs.
  for (const [key, dirs] of others) {
    const home = folders.get(key);
    if (!home?.hash) continue;
    for (const dir of dirs) {
      if (hashNow(dir) !== home.hash) notes.push(`Another copy of ${home.name} differs: ${display(dir)}`);
    }
  }
  return { available, folders, notes };
}

export function itemKey(name: string, kind = "skill", tool = ""): string {
  return `${kind}/${tool}/${name}`;
}

function keyParts(key: string): { kind: string; tool: string; name: string } {
  const [kind = "", tool = "", ...rest] = key.split("/");
  return { kind, tool, name: rest.join("/") };
}

/** How many skill folders each tool folder holds, counted on disk. */
export function countFolders(paths: SyncPaths): Array<{ id: RootId; dir: string; count: number }> {
  return paths.roots.map((root) => {
    let count = 0;
    try {
      for (const name of fs.readdirSync(root.dir)) {
        if (name.startsWith(".") || (root.id === "claude" && name === "synced")) continue;
        try {
          if (fs.statSync(path.join(root.dir, name, "SKILL.md")).isFile()) count += 1;
        } catch {
          // Not a skill folder.
        }
      }
    } catch {
      // No such folder.
    }
    if (root.id === "claude") count += foreignFolders(paths.foreign).length;
    return { id: root.id, dir: root.dir, count };
  });
}

/** What `skills on` would upload: the skill folders found, before enrolment
 * has written any marker. */
export function discover(paths: SyncPaths): { folders: number; roots: number; agents: number; commands: number; instructions: number } {
  const names = new Set<string>();
  let roots = 0;
  for (const root of paths.roots) {
    let found = false;
    try {
      for (const name of fs.readdirSync(root.dir)) {
        if (name.startsWith(".") || (root.id === "claude" && name === "synced")) continue;
        const full = path.join(root.dir, name);
        if (isRealDir(full) && lstat(path.join(full, "SKILL.md"))?.isFile()) {
          names.add(name);
          found = true;
        }
      }
    } catch {
      continue;
    }
    if (found) roots += 1;
  }
  const foreign = foreignFolders(paths.foreign);
  for (const folder of foreign) names.add(folder.name);
  const counts = { agent: 0, command: 0 };
  for (const lane of paths.lanes ?? []) {
    try {
      for (const name of fs.readdirSync(lane.dir)) {
        if (name.startsWith(".")) continue;
        const stat = lstat(path.join(lane.dir, name));
        if (stat && (stat.isFile() ? isFileName(name, lane) : stat.isDirectory() && !isFileName(name, lane))) {
          counts[lane.kind] += 1;
        }
      }
    } catch {
      // No such folder.
    }
  }
  const instructions = (paths.instructions ?? []).filter((source) => readInstruction(source.file) !== undefined).length;
  return { folders: names.size, roots, agents: counts.agent, commands: counts.command, instructions };
}

/** An instruction file's bytes, or undefined when there is nothing to save:
 * no file, an empty one, or one that cannot be read. A link is followed:
 * the file is only ever read. */
function readInstruction(file: string): Buffer | undefined {
  try {
    if (!fs.statSync(file).isFile()) return undefined;
    const bytes = fs.readFileSync(file);
    return bytes.length > 0 ? bytes : undefined;
  } catch {
    return undefined;
  }
}

/** One saved plugin: what Claude Code calls it, and what was installed. */
export interface SavedPlugin {
  /** `name@marketplace`. */
  id: string;
  version?: string;
  commit?: string;
  /** Where the marketplace comes from, as Claude Code records it. */
  marketplace?: unknown;
}

function readJson(file: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** What Claude Code has installed for one plugin id at user scope. */
export function installedPlugin(files: PluginFiles, id: string): { version?: string; commit?: string; synced: boolean } | undefined {
  const plugins = readJson(files.installed)?.plugins;
  const entries = plugins && typeof plugins === "object" ? (plugins as Record<string, unknown>)[id] : undefined;
  if (!Array.isArray(entries)) return undefined;
  const entry = (entries as Array<Record<string, unknown>>).find((candidate) => candidate?.scope === "user") ?? entries[0];
  if (!entry || typeof entry !== "object") return undefined;
  const installPath = typeof entry.installPath === "string" ? entry.installPath : "";
  return {
    ...(typeof entry.version === "string" ? { version: entry.version } : {}),
    ...(typeof entry.gitCommitSha === "string" ? { commit: entry.gitCommitSha } : {}),
    synced: installPath !== "" && inside(files.synced, installPath),
  };
}

/** Marketplaces Claude Code knows on this device, by name. */
export function knownMarketplaces(files: PluginFiles): Record<string, unknown> {
  const known: Record<string, unknown> = {};
  for (const [name, entry] of Object.entries(readJson(files.marketplaces) ?? {})) {
    known[name] = (entry as { source?: unknown })?.source ?? {};
  }
  const extra = readJson(files.settings)?.extraKnownMarketplaces;
  if (extra && typeof extra === "object") {
    for (const [name, entry] of Object.entries(extra as Record<string, unknown>)) {
      known[name] = (entry as { source?: unknown })?.source ?? known[name] ?? {};
    }
  }
  return known;
}

/**
 * The plugins Claude Code declares as enabled, each with the version and
 * commit it has installed. Disabled plugins and the ones the member's
 * account brings are left out. Undefined when Claude Code's settings cannot
 * be read, so an unreadable file is never saved as "no plugins".
 */
export function enabledPlugins(files: PluginFiles | undefined): SavedPlugin[] | undefined {
  if (!files) return undefined;
  const settings = readJson(files.settings);
  if (!settings) return undefined;
  const declared = settings.enabledPlugins;
  if (!declared || typeof declared !== "object") return [];
  const markets = knownMarketplaces(files);
  const out: SavedPlugin[] = [];
  for (const [id, on] of Object.entries(declared as Record<string, unknown>)) {
    if (on !== true) continue;
    const installed = installedPlugin(files, id);
    if (installed?.synced) continue;
    const market = id.includes("@") ? id.slice(id.lastIndexOf("@") + 1) : "";
    out.push({
      id,
      ...(installed?.version ? { version: installed.version } : {}),
      ...(installed?.commit ? { commit: installed.commit } : {}),
      ...(market && markets[market] !== undefined ? { marketplace: markets[market] } : {}),
    });
  }
  return out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

export const PLUGIN_LIST_FILE = "plugins.json";

/** The saved plugin list as bytes: the same list always gives the same bytes. */
export function pluginListBytes(plugins: SavedPlugin[]): Buffer {
  return Buffer.from(`${JSON.stringify({ v: 1, plugins }, null, 2)}\n`);
}

export function parsePluginList(text: string): SavedPlugin[] {
  try {
    const parsed = JSON.parse(text) as { plugins?: unknown };
    if (!Array.isArray(parsed.plugins)) return [];
    return (parsed.plugins as Array<Record<string, unknown>>)
      .filter(
        (plugin) =>
          plugin && typeof plugin.id === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]*@[A-Za-z0-9][A-Za-z0-9._-]*$/.test(plugin.id),
      )
      .map((plugin) => ({
        id: plugin.id as string,
        ...(typeof plugin.version === "string" ? { version: plugin.version } : {}),
        ...(typeof plugin.commit === "string" ? { commit: plugin.commit } : {}),
        ...(plugin.marketplace !== undefined ? { marketplace: plugin.marketplace } : {}),
      }));
  } catch {
    return [];
  }
}

/** Enrolment: make MindGraph's folders and mark every skill root, so a later
 * pass can tell an empty root from a missing one. */
export function writeRootMarkers(paths: SyncPaths): void {
  const mark = (dir: string, create: boolean): void => {
    if (!isRealDir(dir)) {
      if (!create || lstat(dir)) return;
      fs.mkdirSync(dir, { recursive: true });
    }
    const marker = path.join(dir, ROOT_MARKER);
    if (!lstat(marker)) fs.writeFileSync(marker, MARKER_TEXT);
  };
  for (const root of paths.roots) mark(root.dir, root.place);
  mark(paths.own, true);
  for (const dir of [paths.held, paths.removed, paths.staging]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}

// ── The pass ──────────────────────────────────────────────────────────

interface ServerItem {
  uid: string;
  kind: string;
  tool: string;
  name: string;
  state: "on" | "paused" | "removed";
  version: number;
  hash: string;
  held: boolean;
  effectiveVersion?: number;
  effectiveHash?: string;
  offHere: boolean;
  offFolders: Set<string>;
}

export interface PassOptions {
  paths: SyncPaths;
  api: PersonalApi;
  account: SyncAccount;
  /** This device's own name for itself. */
  deviceName?: string;
  now?: () => number;
  /** For tests: called after each step that changes disk or server state;
   * throwing simulates the process being killed there. */
  checkpoint?: (step: string) => void;
}

export interface PassResult {
  ok: boolean;
  /** `not_enrolled`, `another_account`, `off`, or a failure sentence. */
  reason?: string;
  uploaded: number;
  downloaded: number;
  /** How many of `downloaded` were agents and commands. */
  agents?: number;
  commands?: number;
  removed: number;
  parked: number;
  blocked: Blocked[];
  notes: string[];
}

interface UploadOptions {
  historyOnly?: boolean;
  keptPath?: string;
  /** An instruction file or the plugin list: saved, and never placed. */
  backup?: boolean;
  /** The name to report when it can't be saved, where the item's own name
   * is this device's id. */
  label?: string;
  description?: string;
  /** File contents that are not read from disk. */
  content?: Map<string, Buffer>;
}

class Pass {
  private readonly paths: SyncPaths;
  private readonly api: PersonalApi;
  private readonly now: () => number;
  private readonly checkpoint: (step: string) => void;
  private record: SyncRecord;
  private server = new Map<string, ServerItem>();
  /** Instruction files and plugin lists on the server: saved, never placed. */
  private backups = new Map<string, { uid: string; version: number }>();
  private local!: Scan;
  private readonly result: PassResult = {
    ok: true,
    uploaded: 0,
    downloaded: 0,
    removed: 0,
    parked: 0,
    blocked: [],
    notes: [],
  };
  private suggestions: string[] = [];

  constructor(private readonly opts: PassOptions) {
    this.paths = opts.paths;
    this.api = opts.api;
    this.now = opts.now ?? (() => Date.now());
    this.checkpoint = opts.checkpoint ?? (() => {});
    this.record = loadRecord(this.paths.record);
  }

  private save(step: string): void {
    saveRecord(this.paths.record, this.record);
    this.checkpoint(step);
  }

  private stamp(): string {
    return new Date(this.now()).toISOString();
  }

  async run(): Promise<PassResult> {
    const { account } = this.opts;
    if (this.record.off) return { ...this.result, ok: false, reason: "off" };
    if (
      this.record.account &&
      (this.record.account.baseUrl !== account.baseUrl ||
        this.record.account.orgId !== account.orgId ||
        this.record.account.accountId !== account.accountId)
    ) {
      // One account syncs on a device. A second one changes nothing.
      return { ...this.result, ok: false, reason: "another_account" };
    }
    // Step 1: finish or undo what an earlier pass began, then send again
    // what it sent and never heard back about.
    this.replayMoves();
    await this.replayPending();
    // The server's list, on every start.
    if (!(await this.fetchList())) return { ...this.result, ok: false, reason: "not_enrolled" };
    this.record.account = account;
    // Step 2: the roots, and what is in them.
    const wanted = new Set<string>();
    for (const item of this.server.values()) {
      if (item.kind !== "skill" && item.state === "on" && !item.offHere && item.effectiveHash) {
        wanted.add(`${item.kind}/${item.tool}`);
      }
    }
    this.local = scan(this.paths, this.record, wanted);
    this.result.notes.push(...this.local.notes);
    await this.checkKept();
    // Step 3: one ordered list of rules per item.
    const keys = new Set<string>([...this.server.keys(), ...this.local.folders.keys(), ...Object.keys(this.record.items)]);
    for (const key of [...keys].sort()) await this.settle(key);
    // Step 4: placement.
    this.place();
    await this.saveBackups();
    await this.report();
    this.finish();
    return this.result;
  }

  // ── Step 1 ──────────────────────────────────────────────────────────

  private replayMoves(): void {
    for (const [key, item] of Object.entries(this.record.items)) {
      const move = item.move;
      if (!move) continue;
      // A file move killed half way left one file under two names: finish it.
      if (move.to && sameFile(move.from, move.to)) fs.unlinkSync(move.from);
      if (move.staged && sameFile(move.staged, move.from)) fs.unlinkSync(move.staged);
      const from = lstat(move.from) !== undefined;
      const to = lstat(move.to) !== undefined;
      if (move.kind === "swap") {
        const staged = move.staged !== undefined && lstat(move.staged) !== undefined;
        if (!from && staged && (to || move.to === "")) {
          // The old folder is out of the way: put the download in its place.
          if (this.moveInto(move.staged as string, move.from)) {
            this.dropStaged(move.staged as string);
            this.afterSwap(key, item, move);
          } else {
            // Unreachable while `from` is absent; kept so nothing is replaced.
            this.dropStaged(move.staged as string);
            delete item.move;
          }
        } else if (from && !staged && (to || move.to === "")) {
          // The download is in place (and, when there was an old folder, it
          // is out of the way): only the record was not written.
          if (move.staged) this.dropStaged(move.staged);
          this.afterSwap(key, item, move);
        } else {
          // Nothing moved yet (or nothing to finish): drop the download.
          if (move.staged) this.dropStaged(move.staged);
          delete item.move;
        }
      } else if (move.kind === "park") {
        item.parked = to ? "parked" : undefined;
        if (to) this.unlinkPlaced(item);
        delete item.move;
      } else if (move.kind === "unpark") {
        item.parked = from && !to ? "parked" : undefined;
        delete item.move;
      } else if (move.kind === "remove") {
        delete item.move;
        if (to && !from) {
          this.keep(move.to, key, item.uid, move.hash ?? item.hash ?? "");
          this.unlinkPlaced(item);
          delete this.record.items[key];
        }
      } else {
        // relocate
        if (to && !from) item.home = move.to;
        delete item.move;
      }
      this.save(`replayed:${move.kind}`);
    }
  }

  /** Move to a place that should be free. False when something is there
   * now: the member put it there since this pass looked, and it is theirs. */
  private moveInto(from: string, to: string): boolean {
    try {
      moveDir(from, to);
      return true;
    } catch (error) {
      if (error instanceof PlaceTaken) return false;
      throw error;
    }
  }

  /** Undo a move. If the old place has been taken meanwhile, what was moved
   * stays where it is and is kept, so it is neither lost nor put on top. */
  private putBack(from: string, to: string, key: string, item: ItemRecord): void {
    if (!this.moveInto(from, to)) this.keep(from, key, item.uid, item.hash ?? "");
  }

  private afterSwap(key: string, item: ItemRecord, move: Move): void {
    if (move.to) this.keep(move.to, key, item.uid, item.hash ?? "");
    item.version = move.version;
    item.hash = move.hash;
    item.home = move.from;
    delete item.files;
    delete item.move;
    delete item.parked;
  }

  private keep(folder: string, key: string, uid: string | undefined, hash: string): void {
    if (this.record.kept.some((kept) => kept.path === folder)) return;
    this.record.kept.push({ path: folder, key, uid, hash, at: this.stamp() });
  }

  private async replayPending(): Promise<void> {
    const cutoff = this.now() - PENDING_MAX_AGE_MS;
    while (this.record.pending.length > 0) {
      const pending = this.record.pending[0];
      if (Date.parse(pending.at) < cutoff) {
        this.record.pending.shift();
        this.save("pending_dropped");
        continue;
      }
      const answer = await this.api.call(pending.body);
      this.record.pending.shift();
      this.applyPutAnswer(pending, answer);
      this.save("pending_replayed");
    }
  }

  /** What a `put`'s answer means for the record. A refusal is an answer too:
   * the folder is evaluated again and reported if it still cannot sync. */
  private applyPutAnswer(pending: Pending, answer: ApiAnswer): boolean {
    if (pending.keptPath) {
      // Whatever the answer, this content has been dealt with.
      const kept = this.record.kept.find((entry) => entry.path === pending.keptPath);
      if (kept) kept.hash = pending.hash;
    }
    if (answer.status !== 200) return false;
    if (pending.body.history_only === true) return true;
    const item = this.record.items[pending.key] ?? this.record.backups?.[pending.key];
    if (!item) return true;
    const body = answer.body;
    if (typeof body.uid === "string") item.uid = body.uid;
    if (typeof body.version === "number") item.version = body.version;
    item.hash = pending.hash;
    return true;
  }

  // ── The server's list ───────────────────────────────────────────────

  private async fetchList(): Promise<boolean> {
    const server = new Map<string, ServerItem>();
    const backups = new Map<string, { uid: string; version: number }>();
    let offset = 0;
    for (;;) {
      const answer = await this.api.call({ action: "list", offset, limit: 2000 });
      if (answer.status !== 200) {
        throw new Error(`MindGraph refused the skills list (${refusalCode(answer)}).`);
      }
      const body = answer.body;
      // Only an enrolled device is told which installation it is.
      if (typeof body.installation !== "string" || body.installation === "") return false;
      this.record.installation = body.installation;
      const installation = body.installation;
      const items = Array.isArray(body.items) ? (body.items as Array<Record<string, unknown>>) : [];
      for (const raw of items) {
        if (typeof raw.kind !== "string" || typeof raw.name !== "string" || typeof raw.uid !== "string") continue;
        const tool = typeof raw.tool === "string" ? raw.tool : "";
        if (raw.kind === "instructions" || raw.kind === "plugins") {
          backups.set(itemKey(raw.name, raw.kind, tool), { uid: raw.uid, version: Number(raw.version) || 0 });
          continue;
        }
        // A kind or tool this device has no folder for is not written here.
        const lane = raw.kind === "skill" ? undefined : laneOf(this.paths, raw.kind, tool);
        if (raw.kind === "skill" ? tool !== "" : !lane) continue;
        // A name that is not one safe folder name is never written here.
        if (!validName(raw.name)) continue;
        const off = (raw.off ?? {}) as { installations?: unknown; folders?: unknown };
        const offInstallations = Array.isArray(off.installations) ? (off.installations as unknown[]) : [];
        server.set(itemKey(raw.name, raw.kind, tool), {
          uid: raw.uid,
          kind: raw.kind,
          tool,
          name: raw.name,
          state: raw.state === "paused" ? "paused" : raw.state === "removed" ? "removed" : "on",
          version: Number(raw.version) || 0,
          hash: String(raw.bundle_hash ?? ""),
          held: raw.held === true,
          effectiveVersion: typeof raw.effective_version === "number" ? raw.effective_version : undefined,
          effectiveHash: typeof raw.effective_bundle_hash === "string" ? raw.effective_bundle_hash : undefined,
          offHere: offInstallations.includes(installation),
          offFolders: new Set(Array.isArray(off.folders) ? (off.folders as string[]) : []),
        });
      }
      if (offset === 0) {
        const suggestions = Array.isArray(body.suggestions) ? (body.suggestions as Array<Record<string, unknown>>) : [];
        this.suggestions = suggestions
          .filter((suggestion) => suggestion.state === "waiting" && typeof suggestion.name === "string")
          .map((suggestion) => suggestion.name as string);
      }
      const total = Number(body.total) || 0;
      offset += items.length;
      if (items.length === 0 || offset >= total) {
        this.server = server;
        this.backups = backups;
        return true;
      }
    }
  }

  // ── Kept folders ────────────────────────────────────────────────────

  /** A folder MindGraph displaced is kept 30 days and hashed again on every
   * pass: an edit that landed in it late is saved to the item's history. */
  private async checkKept(): Promise<void> {
    const kept: Kept[] = [];
    for (const entry of this.record.kept) {
      if (!isReal(entry.path)) continue;
      if (this.now() - Date.parse(entry.at) > KEEP_MS) {
        if (inside(this.dirs(entry.key).removed, entry.path)) fs.rmSync(entry.path, { recursive: true, force: true });
        continue;
      }
      const read = readItem(entry.path, entry.files, keyParts(entry.key).name);
      if (!isProblem(read)) {
        entry.files = read.cache;
        if (read.hash !== entry.hash && entry.hash !== "") {
          const name = entry.key.split("/").pop() ?? "";
          // Tried once per content: a check or a refusal is final for it.
          await this.upload(entry.key, name, entry.path, read, { historyOnly: true, keptPath: entry.path });
          entry.hash = read.hash;
        } else if (entry.hash === "") {
          entry.hash = read.hash;
        }
      }
      kept.push(entry);
    }
    this.record.kept = kept;
  }

  // ── Step 3 ──────────────────────────────────────────────────────────

  private facts(key: string): RuleInput {
    const folder = this.local.folders.get(key);
    const item = this.record.items[key];
    const server = this.server.get(key);
    // A recorded home whose root is unavailable is neither present nor
    // absent: nothing can be said about it this pass.
    const recordedRootGone =
      item !== undefined && !folder && !item.foreign && !this.local.available.has(path.dirname(item.home));
    const linked = item !== undefined && !folder && lstat(item.home)?.isSymbolicLink() === true;
    return {
      skipped: folder?.skip !== undefined || recordedRootGone || linked,
      foreign: folder ? folder.foreign : item?.foreign === true,
      folder: { present: folder !== undefined, hash: folder?.hash },
      record: item ? { hash: item.hash, moved: item.parked !== undefined || item.move !== undefined } : undefined,
      server: server
        ? {
            state: server.state,
            hash: server.hash,
            target: server.effectiveHash,
            offHere: server.offHere,
          }
        : undefined,
    };
  }

  /** Where an item's paused copy, displaced copies and arrivals live. A
   * skill that arrives gets a home of MindGraph's own and links to it; a
   * definition arrives straight into its tool's folder. */
  private dirs(key: string): { held: string; removed: string; arrive: string } {
    const { kind, tool } = keyParts(key);
    if (kind === "skill") return { held: this.paths.held, removed: this.paths.removed, arrive: this.paths.own };
    // Held and removed copies are found from the key alone, so they are
    // still cleaned up if the tool's folder is no longer one this reads.
    const lane = laneOf(this.paths, kind, tool);
    return { ...laneDirs(this.paths, { kind: kind as DefinitionLane["kind"], tool }), arrive: lane ? lane.dir : this.paths.own };
  }

  private blocked(key: string, problem: Omit<Blocked, "name" | "kind" | "tool">): Blocked {
    const { kind, tool, name } = keyParts(key);
    return { name, kind, ...(tool ? { tool } : {}), ...problem };
  }

  private async settle(key: string): Promise<void> {
    const name = key.split("/").pop() ?? "";
    let from: 0 | 8 = 0;
    for (let turn = 0; turn < 3; turn += 1) {
      const folder = this.local.folders.get(key);
      if (from === 0 && folder?.skip && typeof folder.skip === "object") {
        this.result.blocked.push(this.blocked(key, folder.skip));
      }
      const known = this.record.items[key];
      if (folder && known && !known.parked && !known.move && known.home !== folder.home) {
        // The member moved the folder to another tool folder: follow it.
        known.home = folder.home;
        known.foreign = folder.foreign || undefined;
      }
      const decision = decide(this.facts(key), from);
      let goOn = decision.continueAt8;
      switch (decision.action) {
        case "nothing":
          break;
        case "removed_elsewhere":
          this.result.notes.push(`${name} was removed on another device. The copy here was left alone.`);
          break;
        case "record": {
          const server = this.server.get(key) as ServerItem;
          this.remember(key, folder as LocalFolder, server.uid, server.version);
          this.save("recorded");
          break;
        }
        case "upload": {
          const local = folder as LocalFolder;
          const sent = await this.upload(key, name, local.home, {
            files: local.files as FileEntry[],
            hash: local.hash as string,
            cache: local.cache as StatCache,
          });
          if (!sent) goOn = false;
          break;
        }
        case "drop_record":
          this.unlinkPlaced(this.record.items[key]);
          delete this.record.items[key];
          this.save("record_dropped");
          break;
        case "remove":
          goOn = await this.remove(key);
          break;
        case "restore":
          await this.restore(key, name);
          break;
        case "to_removed":
          this.toRemoved(key, name);
          break;
        case "park":
          this.park(key, name);
          break;
      }
      if (!goOn) return;
      from = 8;
    }
  }

  private remember(key: string, folder: LocalFolder, uid: string | undefined, version: number | undefined): void {
    const previous = this.record.items[key];
    this.record.items[key] = {
      uid,
      version,
      hash: folder.hash,
      home: folder.home,
      ...(folder.foreign ? { foreign: true } : {}),
      placed: previous?.placed ?? [],
      files: folder.cache,
    };
  }

  /** Upload one folder as the item's new current version, or to its history.
   * Returns false when a check or the server stopped it. */
  private async upload(
    key: string,
    name: string,
    dir: string,
    read: FolderRead,
    opts: UploadOptions = {},
  ): Promise<boolean> {
    const { kind, tool } = keyParts(key);
    // A single file is its own one entry: `dir` is the file.
    const single = lstat(dir)?.isFile() === true;
    const files: ReadFile[] = [];
    for (const entry of read.files) {
      let bytes: Buffer | undefined = opts.content?.get(entry.path);
      if (!bytes) {
        try {
          bytes = fs.readFileSync(single ? dir : path.join(dir, ...entry.path.split("/")));
        } catch {
          this.result.blocked.push(this.blocked(key, { reason: "unreadable", file: entry.path }));
          return false;
        }
      }
      // The folder changed since it was hashed: leave it for the next pass.
      if (sha256Hex(bytes) !== entry.sha256) return false;
      files.push({ ...entry, bytes });
    }
    const blocked = checkFolder(opts.label ?? name, kind, files);
    if (blocked) {
      if (!opts.historyOnly) this.result.blocked.push({ ...blocked, ...(tool ? { tool } : {}) });
      return false;
    }
    // Send the contents the server does not hold yet.
    const hashes = [...new Set(files.map((file) => file.sha256))];
    const check = await this.api.call({ action: "blob_check", hashes });
    if (check.status !== 200) return this.refused(key, check, opts);
    const missing = new Set(Array.isArray(check.body.missing) ? (check.body.missing as string[]) : []);
    let batch: Array<{ sha256: string; data: string }> = [];
    let size = 0;
    const flush = async (): Promise<ApiAnswer | undefined> => {
      if (batch.length === 0) return undefined;
      const answer = await this.api.call({ action: "blob_put", blobs: batch });
      batch = [];
      size = 0;
      return answer.status === 200 ? undefined : answer;
    };
    for (const file of files) {
      if (!missing.delete(file.sha256)) continue;
      if (size + file.size > MAX_REQUEST_BYTES) {
        const failed = await flush();
        if (failed) return this.refused(key, failed, opts);
      }
      batch.push({ sha256: file.sha256, data: Buffer.from(file.bytes).toString("base64") });
      size += file.size;
    }
    const failed = await flush();
    if (failed) return this.refused(key, failed, opts);

    const item: ItemRecord | BackupRecord | undefined = opts.backup ? this.record.backups?.[key] : this.record.items[key];
    const body: Record<string, unknown> = {
      action: "put",
      kind,
      tool,
      name,
      files: read.files,
      ...(opts.description ? { description: opts.description } : {}),
      operation_id: crypto.randomUUID(),
      ...(item?.version !== undefined ? { base_version: item.version } : {}),
      ...(opts.historyOnly ? { history_only: true } : {}),
    };
    const pending: Pending = {
      operationId: body.operation_id as string,
      key,
      body,
      hash: read.hash,
      ...(opts.keptPath ? { keptPath: opts.keptPath } : {}),
      at: this.stamp(),
    };
    // Saved before it is sent: if the answer is lost, the next pass sends the
    // same request again and gets the first answer back.
    if (opts.backup) {
      this.record.backups = { ...this.record.backups, [key]: this.record.backups?.[key] ?? {} };
    } else if (!opts.historyOnly) {
      const folder = this.local.folders.get(key);
      if (!item && folder) this.remember(key, folder, undefined, undefined);
      if (this.record.items[key]) {
        // Not in sync until the answer arrives.
        this.record.items[key].hash = item?.hash;
        this.record.items[key].files = read.cache;
      }
    }
    this.record.pending.push(pending);
    this.save("put_saved");
    const answer = await this.api.call(body);
    this.checkpoint("put_sent");
    this.record.pending = this.record.pending.filter((entry) => entry.operationId !== pending.operationId);
    const ok = this.applyPutAnswer(pending, answer);
    this.save("put_answered");
    if (!ok) return this.refused(key, answer, opts);
    if (opts.backup) return true;
    if (!opts.historyOnly) {
      this.result.uploaded += 1;
      // The server's list changed: this version is now current, and it is
      // the one this installation holds, whether or not it waits.
      const known = this.server.get(key);
      const body2 = answer.body;
      this.server.set(key, {
        uid: String(body2.uid ?? known?.uid ?? ""),
        kind,
        tool,
        name,
        state: known?.state === "paused" ? "paused" : "on",
        version: Number(body2.version) || 0,
        hash: read.hash,
        held: body2.held === true,
        effectiveVersion: Number(body2.version) || 0,
        effectiveHash: read.hash,
        offHere: known?.offHere ?? false,
        offFolders: known?.offFolders ?? new Set(),
      });
    }
    return true;
  }

  private refused(key: string, answer: ApiAnswer, opts: UploadOptions): boolean {
    if (!opts.historyOnly) {
      const blocked = this.blocked(key, { reason: "refused", detail: refusalCode(answer) });
      this.result.blocked.push(opts.label ? { ...blocked, name: opts.label } : blocked);
    }
    return false;
  }

  /** Tell the server a recorded folder was deleted. Returns true when the
   * server answers that the item moved on, so evaluation continues. */
  private async remove(key: string): Promise<boolean> {
    const item = this.record.items[key];
    const uid = this.server.get(key)?.uid ?? item.uid;
    const answer = await this.api.call({ action: "remove", uid, base_version: item.version });
    if (answer.status === 200) {
      this.unlinkPlaced(item);
      delete this.record.items[key];
      const known = this.server.get(key);
      if (known) known.state = "removed";
      this.result.removed += 1;
      this.save("removed");
      return false;
    }
    if (refusalCode(answer) === "moved") {
      // An edit arrived first, and an edit beats a removal: fetch the list
      // again so rule 8 sees what is current now.
      if (!(await this.fetchList())) throw new Error("this device is no longer turned on for skill sync");
      return true;
    }
    this.result.notes.push(`Couldn't remove ${item.uid ?? key} (${refusalCode(answer)}).`);
    return false;
  }

  /** Make the folder hold the version this installation should have: move a
   * parked copy back when it is that version, else download it. */
  private async restore(key: string, name: string): Promise<void> {
    const server = this.server.get(key) as ServerItem;
    const target = server.effectiveHash as string;
    const item = this.record.items[key];
    const folder = this.local.folders.get(key);
    const dirs = this.dirs(key);
    const parkedDir = path.join(dirs.held, name);
    if (item?.parked && !folder && isReal(parkedDir)) {
      const matches = hashNow(parkedDir) === target;
      // Its place is taken or its folder is unavailable: wait.
      if (matches && (!this.local.available.has(path.dirname(item.home)) || lstat(item.home))) return;
      if (matches) {
        item.move = { kind: "unpark", from: parkedDir, to: item.home };
        this.save("unpark_begun");
        if (!this.moveInto(parkedDir, item.home)) {
          // Something appeared there: it stays parked until the place is free.
          delete item.move;
          this.save("unpark_blocked");
          return;
        }
        this.checkpoint("unpark_moved");
        delete item.move;
        delete item.parked;
        item.hash = target;
        item.version = server.effectiveVersion;
        delete item.files;
        this.save("unparked");
        this.rescan(key, name, item.home, rootOf(this.paths, item.home));
        return;
      }
      // A parked copy that is not the wanted version goes to the removed
      // folder; the wanted version is downloaded below.
      const away = this.removedPath(key);
      item.move = { kind: "remove", from: parkedDir, to: away, hash: item.hash };
      this.save("parked_copy_leaving");
      moveDir(parkedDir, away);
      this.keep(away, key, item.uid, item.hash ?? "");
      delete item.move;
      delete item.parked;
      this.save("parked_copy_left");
    }
    // A folder MindGraph may write: the present, unchanged home, or a home of
    // its own for a skill that is not on this device.
    const home = folder && !folder.foreign ? folder.home : path.join(dirs.arrive, name);
    if (!this.local.available.has(path.dirname(home))) return;
    if (!folder && lstat(home)) return;
    const staged = await this.download(server, name);
    if (!staged) return;
    // Immediately before the swap, look again: an edit made while the
    // download ran is uploaded on the next pass, and the download is dropped.
    if (folder && hashNow(home) !== folder.hash) {
      this.dropStaged(staged);
      return;
    }
    const entry: ItemRecord = this.record.items[key] ?? { home, placed: [] };
    this.record.items[key] = entry;
    entry.uid = server.uid;
    const away = folder ? this.removedPath(key) : "";
    entry.move = { kind: "swap", from: home, to: away, staged, version: server.effectiveVersion, hash: target };
    this.save("swap_begun");
    if (folder) {
      moveDir(home, away);
      this.checkpoint("swap_old_moved");
      // The folder that was moved is hashed again: if it is not what was
      // hashed before, an edit landed during the move. Undo and try later.
      if (hashNow(away, name) !== folder.hash) {
        this.putBack(away, home, key, entry);
        this.dropStaged(staged);
        delete entry.move;
        this.save("swap_undone");
        return;
      }
    }
    if (!this.moveInto(staged, home)) {
      // A file appeared at the home while the download ran or the old one
      // was moved away. It is the member's: leave it, and let the next pass
      // read it as their edit. The old copy, if any, is kept.
      this.dropStaged(staged);
      if (folder) this.keep(away, key, entry.uid, folder.hash ?? "");
      delete entry.move;
      if (entry.hash === undefined && entry.version === undefined) delete this.record.items[key];
      this.save("swap_blocked");
      return;
    }
    this.dropStaged(staged);
    this.checkpoint("swap_new_placed");
    this.afterSwap(key, entry, entry.move);
    this.save("swapped");
    this.result.downloaded += 1;
    if (server.kind === "agent") this.result.agents = (this.result.agents ?? 0) + 1;
    if (server.kind === "command") this.result.commands = (this.result.commands ?? 0) + 1;
    this.rescan(key, name, home, rootOf(this.paths, home));
  }

  /** Remove a staged download, and the folder made to hold a single file. */
  private dropStaged(staged: string): void {
    if (!inside(this.paths.staging, staged)) return;
    fs.rmSync(staged, { recursive: true, force: true });
    const parent = path.dirname(staged);
    if (parent !== this.paths.staging && inside(this.paths.staging, parent)) {
      fs.rmSync(parent, { recursive: true, force: true });
    }
  }

  private rescan(key: string, name: string, home: string, root: LocalFolder["root"]): void {
    const read = readItem(home);
    const folder: LocalFolder = { name, home, root, foreign: false };
    if (isProblem(read)) folder.skip = read;
    else {
      folder.hash = read.hash;
      folder.cache = read.cache;
      folder.files = read.files;
      const item = this.record.items[key];
      if (item) item.files = read.cache;
    }
    this.local.folders.set(key, folder);
  }

  private removedPath(key: string): string {
    const { name } = keyParts(key);
    const removed = this.dirs(key).removed;
    fs.mkdirSync(removed, { recursive: true, mode: 0o700 });
    const day = this.stamp().slice(0, 10);
    for (let n = 0; ; n += 1) {
      const candidate = path.join(removed, n === 0 ? `${name}-${day}` : `${name}-${day}-${n}`);
      if (!lstat(candidate)) return candidate;
    }
  }

  /** Fetch one version into the staging folder and verify it. The file list
   * is checked before anything is written, and every file lands inside a
   * folder this pass just created. */
  private async download(server: ServerItem, name: string): Promise<string | undefined> {
    const got = await this.api.call({ action: "get", uid: server.uid, version: server.effectiveVersion });
    if (got.status !== 200) {
      this.result.notes.push(`Couldn't download ${name} (${refusalCode(got)}).`);
      return undefined;
    }
    const files = (Array.isArray(got.body.files) ? got.body.files : []) as FileEntry[];
    const wellFormed = files.every(
      (file) =>
        file &&
        typeof file.path === "string" &&
        typeof file.sha256 === "string" &&
        /^[0-9a-f]{64}$/.test(file.sha256) &&
        typeof file.size === "number",
    );
    const lane = server.kind === "skill" ? undefined : laneOf(this.paths, server.kind, server.tool);
    // A definition named as a file is that one file and nothing else.
    const single = lane !== undefined && isFileName(name, lane);
    if (
      !wellFormed ||
      files.length === 0 ||
      files.length > MAX_FILES ||
      fileListProblem(files.map((file) => file.path)) ||
      bundleHash(files) !== server.effectiveHash ||
      (single && (files.length !== 1 || files[0].path !== name))
    ) {
      this.result.notes.push(`Couldn't download ${name}: its file list can't be written here.`);
      return undefined;
    }
    const contents = new Map<string, Buffer>();
    let wanted = [...new Set(files.map((file) => file.sha256))];
    while (wanted.length > 0) {
      const answer = await this.api.call({ action: "blob_get", hashes: wanted.slice(0, 200) });
      if (answer.status !== 200) {
        this.result.notes.push(`Couldn't download ${name} (${refusalCode(answer)}).`);
        return undefined;
      }
      const blobs = (Array.isArray(answer.body.blobs) ? answer.body.blobs : []) as Array<{ sha256: string; data: string }>;
      if (blobs.length === 0) {
        this.result.notes.push(`Couldn't download ${name}: a file is missing on the server.`);
        return undefined;
      }
      for (const blob of blobs) {
        const bytes = Buffer.from(String(blob.data), "base64");
        if (sha256Hex(bytes) === blob.sha256) contents.set(blob.sha256, bytes);
      }
      const before = wanted.length;
      wanted = wanted.filter((hash) => !contents.has(hash));
      if (wanted.length === before) {
        this.result.notes.push(`Couldn't download ${name}: a file did not match its hash.`);
        return undefined;
      }
    }
    fs.mkdirSync(this.paths.staging, { recursive: true, mode: 0o700 });
    const staged = path.join(this.paths.staging, `${name}-${crypto.randomUUID()}`);
    fs.mkdirSync(staged, { mode: 0o700 });
    for (const file of files) {
      const target = path.join(staged, ...file.path.split("/"));
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const bytes = contents.get(file.sha256) as Buffer;
      const fd = fs.openSync(target, "wx", file.executable ? 0o755 : 0o644);
      try {
        fs.writeFileSync(fd, bytes);
      } finally {
        fs.closeSync(fd);
      }
      if (file.executable && process.platform !== "win32") fs.chmodSync(target, 0o755);
    }
    fs.chmodSync(staged, 0o755);
    const payload = single ? path.join(staged, name) : staged;
    if (process.platform !== "win32" && hashNow(payload) !== server.effectiveHash) {
      fs.rmSync(staged, { recursive: true, force: true });
      this.result.notes.push(`Couldn't download ${name}: the files written did not match.`);
      return undefined;
    }
    return payload;
  }

  /** The server's item is removed and the folder here is unchanged: move it
   * to the local removed folder, where it is kept 30 days. */
  private toRemoved(key: string, name: string): void {
    const folder = this.local.folders.get(key) as LocalFolder;
    const item = this.record.items[key];
    const away = this.removedPath(key);
    item.move = { kind: "remove", from: folder.home, to: away, hash: folder.hash };
    this.save("remove_begun");
    moveDir(folder.home, away);
    this.checkpoint("remove_moved");
    if (hashNow(away, name) !== folder.hash) {
      this.putBack(away, folder.home, key, item);
      delete item.move;
      this.save("remove_undone");
      return;
    }
    this.keep(away, key, item.uid, folder.hash ?? "");
    this.unlinkPlaced(item);
    delete this.record.items[key];
    this.local.folders.delete(key);
    this.result.removed += 1;
    this.save("moved_to_removed");
  }

  /** The item is paused, or off for this device: take the folder out of the
   * tool folders. It comes back, unchanged, when the item is on again. */
  private park(key: string, name: string): void {
    const folder = this.local.folders.get(key) as LocalFolder;
    const item = this.record.items[key];
    const held = this.dirs(key).held;
    const parkedDir = path.join(held, name);
    fs.mkdirSync(held, { recursive: true, mode: 0o700 });
    if (lstat(parkedDir)) {
      // An older parked copy the record lost track of: keep it, out of the way.
      const away = this.removedPath(key);
      moveDir(parkedDir, away);
      this.keep(away, key, item.uid, "");
      this.save("old_parked_copy_kept");
    }
    item.parked = "parking";
    item.move = { kind: "park", from: folder.home, to: parkedDir, hash: folder.hash };
    this.save("park_begun");
    moveDir(folder.home, parkedDir);
    this.checkpoint("park_moved");
    if (hashNow(parkedDir) !== folder.hash) {
      this.putBack(parkedDir, folder.home, key, item);
      delete item.move;
      delete item.parked;
      this.save("park_undone");
      return;
    }
    this.unlinkPlaced(item);
    item.parked = "parked";
    delete item.move;
    this.local.folders.delete(key);
    this.result.parked += 1;
    this.save("parked");
  }

  private unlinkPlaced(item: ItemRecord | undefined): void {
    if (!item) return;
    for (const link of item.placed) {
      if (lstat(link)?.isSymbolicLink()) fs.rmSync(link, { force: true });
    }
    item.placed = [];
  }

  // ── Step 4 ──────────────────────────────────────────────────────────

  /** A skill that is on and in sync is made present in each tool folder it
   * is not off for. MindGraph writes only links it made and homes it holds. */
  private place(): void {
    for (const [key, item] of Object.entries(this.record.items)) {
      const folder = this.local.folders.get(key);
      const server = this.server.get(key);
      // A definition lives only in its own tool's folder: nothing to place.
      if (server && server.kind !== "skill") continue;
      if (!folder || folder.skip || !server || item.parked || item.move) continue;
      const onHere = server.state === "on" && !server.offHere;
      const inSync = onHere && folder.hash === server.effectiveHash;
      // Links whose target is gone or wrong are ours to fix or remove. A link
      // to a skill that is on stays while an edit waits to sync or cannot.
      item.placed = item.placed.filter((link) => {
        const stat = lstat(link);
        if (!stat) return false;
        if (!stat.isSymbolicLink()) return false;
        let target = "";
        try {
          target = path.resolve(path.dirname(link), fs.readlinkSync(link));
        } catch {
          return false;
        }
        if (target === item.home && onHere) return true;
        fs.rmSync(link, { force: true });
        return false;
      });
      if (!inSync) continue;
      const name = folder.name;
      for (const root of this.paths.roots) {
        if (!root.place || !this.local.available.has(root.dir)) continue;
        const wanted = !server.offFolders.has(root.id);
        const here = path.join(root.dir, name);
        const isHome = folder.home === here;
        if (!wanted) {
          if (isHome && !folder.foreign) this.relocate(key, item, folder);
          else if (item.placed.includes(here)) {
            fs.rmSync(here, { force: true });
            item.placed = item.placed.filter((link) => link !== here);
          }
          continue;
        }
        if (isHome) continue;
        const there = lstat(here);
        if (there) {
          // A link to this home that the record lost track of is ours.
          if (there.isSymbolicLink() && !item.placed.includes(here)) {
            try {
              if (path.resolve(root.dir, fs.readlinkSync(here)) === item.home) item.placed.push(here);
            } catch {
              // Not readable: not ours.
            }
          }
          continue;
        }
        if (root.id === "claude" && folder.foreign) continue;
        try {
          fs.symlinkSync(item.home, here, process.platform === "win32" ? "junction" : "dir");
          item.placed.push(here);
        } catch {
          this.result.notes.push(`Couldn't make ${name} available in ${display(root.dir)}.`);
        }
      }
    }
    this.save("placed");
  }

  /** The skill is off for the tool folder its home is in: the home moves to
   * MindGraph's own folder, and the other tool folder gets a link. */
  private relocate(key: string, item: ItemRecord, folder: LocalFolder): void {
    const to = path.join(this.paths.own, folder.name);
    if (lstat(to) || !this.local.available.has(this.paths.own)) return;
    item.move = { kind: "relocate", from: folder.home, to, hash: folder.hash };
    this.save("relocate_begun");
    moveDir(folder.home, to);
    this.checkpoint("relocate_moved");
    if (hashNow(to) !== folder.hash) {
      this.putBack(to, folder.home, key, item);
      delete item.move;
      this.save("relocate_undone");
      return;
    }
    // Links to the old home point nowhere now: make them again.
    for (const link of item.placed) {
      if (lstat(link)?.isSymbolicLink()) {
        fs.rmSync(link, { force: true });
        try {
          fs.symlinkSync(to, link, process.platform === "win32" ? "junction" : "dir");
        } catch {
          // Reported on the next pass, when placement runs again.
        }
      }
    }
    item.home = to;
    folder.home = to;
    folder.root = "own";
    delete item.move;
    this.save("relocated");
    // The other tool folder, if the skill is on there and has no link yet.
    const server = this.server.get(key);
    for (const root of this.paths.roots) {
      if (!root.place || !this.local.available.has(root.dir) || server?.offFolders.has(root.id)) continue;
      const here = path.join(root.dir, folder.name);
      if (lstat(here)) continue;
      try {
        fs.symlinkSync(to, here, process.platform === "win32" ? "junction" : "dir");
        item.placed.push(here);
      } catch {
        this.result.notes.push(`Couldn't make ${folder.name} available in ${display(root.dir)}.`);
      }
    }
  }

  // ── Instruction files and the plugin list ───────────────────────────

  /**
   * Save this device's instruction files and its list of enabled plugins.
   * Each is an item of this device's own, named by its installation, so two
   * devices never share or overwrite one. A pass only ever reads them.
   */
  private async saveBackups(): Promise<void> {
    const installation = this.record.installation;
    if (!this.record.also || !installation || !validName(installation)) return;
    const save = async (kind: string, tool: string, file: string, bytes: Buffer, description: string): Promise<void> => {
      const key = itemKey(installation, kind, tool);
      this.knownBackup(key);
      const entry: FileEntry = { path: file, sha256: sha256Hex(bytes), size: bytes.length, executable: false };
      const hash = bundleHash([entry]);
      // Unchanged since it was saved. One the member removed in the
      // dashboard stays removed until the file changes.
      if (this.record.backups?.[key]?.hash === hash) return;
      await this.upload(
        key,
        installation,
        "",
        { files: [entry], hash, cache: {} },
        { backup: true, label: file, description, content: new Map([[file, bytes]]) },
      );
    };
    for (const source of this.paths.instructions ?? []) {
      const bytes = readInstruction(source.file);
      if (bytes) await save("instructions", source.tool, path.basename(source.file), bytes, path.basename(source.file));
    }
    const plugins = enabledPlugins(this.paths.plugins);
    const key = itemKey(installation, "plugins", "claude");
    // An empty list is saved only to replace one that was saved before.
    if (plugins && (plugins.length > 0 || this.knownBackup(key))) {
      await save("plugins", "claude", PLUGIN_LIST_FILE, pluginListBytes(plugins), plugins.map((plugin) => plugin.id).join(", "));
    }
  }

  /** What the record holds for one of this device's saves. A record that
   * was lost is filled from the server's list, so the next save names the
   * version it replaces and an emptied list still counts as saved before. */
  private knownBackup(key: string): BackupRecord | undefined {
    const recorded = this.record.backups?.[key];
    if (recorded) return recorded;
    const onServer = this.backups.get(key);
    if (!onServer) return undefined;
    const filled: BackupRecord = { uid: onServer.uid, version: onServer.version };
    this.record.backups = { ...this.record.backups, [key]: filled };
    return filled;
  }

  // ── Reporting ───────────────────────────────────────────────────────

  private async report(): Promise<void> {
    const answer = await this.api.call({
      action: "report",
      installation_name: this.opts.deviceName ?? os.hostname(),
      tools: this.paths.roots.filter((root) => this.local.available.has(root.dir)).map((root) => root.id),
      blocked: this.result.blocked.map(({ name, kind, tool, reason, file }) => ({
        name,
        kind,
        ...(tool ? { tool } : {}),
        reason,
        ...(file ? { file } : {}),
      })),
    });
    if (answer.status !== 200) this.result.notes.push(`Couldn't report this device's status (${refusalCode(answer)}).`);
  }

  private finish(): void {
    let synced = 0;
    let total = 0;
    const waiting: string[] = [];
    // The count is of skills; anything of any kind that waits is named.
    for (const [key, server] of this.server) {
      if (server.state !== "on" || server.offHere) continue;
      if (server.held) waiting.push(server.name);
      if (server.kind !== "skill") continue;
      total += 1;
      const folder = this.local.folders.get(key);
      if (folder?.hash !== undefined && folder.hash === server.effectiveHash) synced += 1;
    }
    for (const blocked of this.result.blocked) {
      if (blocked.kind === "skill" && !this.server.has(itemKey(blocked.name))) total += 1;
    }
    this.record.last = {
      at: this.stamp(),
      ok: true,
      synced,
      total,
      waiting,
      suggestions: this.suggestions,
      blocked: this.result.blocked,
      notes: this.result.notes,
    };
    this.save("finished");
  }
}

function rootOf(paths: SyncPaths, home: string): LocalFolder["root"] {
  const parent = path.dirname(home);
  if (parent === paths.own) return "own";
  if ((paths.lanes ?? []).some((lane) => lane.dir === parent)) return "lane";
  return paths.roots.find((root) => root.dir === parent)?.id ?? "own";
}

/**
 * Run one pass. A pass that cannot reach the server, or is refused, records
 * why and when to try again (10 minutes, doubling to 6 hours) and changes
 * nothing else. Under `MINDGRAPH_EVAL=1` it refuses to run at all.
 */
export async function runPass(opts: PassOptions, env: NodeJS.ProcessEnv = process.env): Promise<PassResult> {
  if (evalMode(env)) {
    return { ok: false, reason: "eval", uploaded: 0, downloaded: 0, removed: 0, parked: 0, blocked: [], notes: [] };
  }
  const now = opts.now ?? (() => Date.now());
  try {
    return await new Pass(opts).run();
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const record = loadRecord(opts.paths.record);
    const failures = (record.last?.ok === false ? (record.last.failures ?? 0) : 0) + 1;
    const hinted = (error as { retryAfterSeconds?: number }).retryAfterSeconds;
    const wait = Math.max(
      Math.min(BACKOFF_MIN_MS * 2 ** (failures - 1), BACKOFF_MAX_MS),
      hinted ? hinted * 1000 : 0,
    );
    record.last = {
      at: new Date(now()).toISOString(),
      ok: false,
      reason,
      failures,
      retryAfter: new Date(now() + wait).toISOString(),
      synced: record.last?.synced ?? 0,
      total: record.last?.total ?? 0,
      waiting: record.last?.waiting ?? [],
      suggestions: record.last?.suggestions ?? [],
      blocked: record.last?.blocked ?? [],
      notes: record.last?.notes ?? [],
    };
    saveRecord(opts.paths.record, record);
    return { ok: false, reason, uploaded: 0, downloaded: 0, removed: 0, parked: 0, blocked: [], notes: [] };
  }
}
