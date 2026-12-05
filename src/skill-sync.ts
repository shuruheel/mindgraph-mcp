/**
 * Personal skill sync: one pass.
 *
 * A pass makes this device's skill folders and the member's MindGraph account
 * agree. It runs in its own process (`mindgraph-mcp skills sync`), started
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

export interface SyncPaths {
  /** The tool folders, in the order a skill's home is looked for. A skill
   * that is on is made present in every root with `place`. */
  roots: Array<{ id: RootId; dir: string; place: boolean }>;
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
  const claude = path.join(claudeConfigDir(env) ?? path.join(home, ".claude"), "skills");
  const codexHome = env.CODEX_HOME && path.isAbsolute(env.CODEX_HOME) ? env.CODEX_HOME : path.join(home, ".codex");
  return {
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

export interface FolderRead {
  files: FileEntry[];
  hash: string;
  cache: StatCache;
}

export type FolderProblem = Pick<Blocked, "reason" | "file">;

/**
 * List and hash one folder. A file whose size, mode and times match `cache`
 * is not read again. A link that leaves the folder, an unreadable file or a
 * folder too large to walk is a problem: the folder cannot sync.
 */
export function readFolder(dir: string, cache: StatCache = {}): FolderRead | FolderProblem {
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
      next[logical] = [stat.size, stat.mode, stat.mtimeMs, stat.ctimeMs, sha];
      files.push({ path: logical, sha256: sha, size: stat.size, executable });
    }
  };
  walk(dir, "", 0);
  if (problem) return problem;
  return { files, hash: bundleHash(files), cache: next };
}

/**
 * Move a folder. A rename where both ends are on one file system; otherwise
 * a copy beside the destination, renamed into place, after which the
 * original is removed only if the copy hashes the same.
 */
export function moveDir(from: string, to: string): void {
  try {
    fs.renameSync(from, to);
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
  }
  // Dot-prefixed, so a copy left by a crash is never read as a skill.
  const temp = path.join(path.dirname(to), `.${path.basename(to)}.${crypto.randomUUID()}.tmp`);
  fs.cpSync(from, temp, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true });
  const before = readFolder(from);
  const after = readFolder(temp);
  if (isProblem(before) || isProblem(after) || before.hash !== after.hash) {
    fs.rmSync(temp, { recursive: true, force: true });
    throw new Error(`could not move ${from}: the copy did not match`);
  }
  fs.renameSync(temp, to);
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
function hashNow(dir: string): string | undefined {
  const read = readFolder(dir);
  return isProblem(read) ? undefined : read.hash;
}

interface LocalFolder {
  name: string;
  /** The real folder that is this skill's home. */
  home: string;
  root: RootId | "own" | "foreign";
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

function scan(paths: SyncPaths, record: SyncRecord): Scan {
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
export function discover(paths: SyncPaths): { folders: number; roots: number } {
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
  return { folders: names.size, roots };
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
  removed: number;
  parked: number;
  blocked: Blocked[];
  notes: string[];
}

class Pass {
  private readonly paths: SyncPaths;
  private readonly api: PersonalApi;
  private readonly now: () => number;
  private readonly checkpoint: (step: string) => void;
  private record: SyncRecord;
  private server = new Map<string, ServerItem>();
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
    this.local = scan(this.paths, this.record);
    this.result.notes.push(...this.local.notes);
    await this.checkKept();
    // Step 3: one ordered list of rules per item.
    const keys = new Set<string>([...this.server.keys(), ...this.local.folders.keys(), ...Object.keys(this.record.items)]);
    for (const key of [...keys].sort()) await this.settle(key);
    // Step 4: placement.
    this.place();
    await this.report();
    this.finish();
    return this.result;
  }

  // ── Step 1 ──────────────────────────────────────────────────────────

  private replayMoves(): void {
    for (const [key, item] of Object.entries(this.record.items)) {
      const move = item.move;
      if (!move) continue;
      const from = lstat(move.from) !== undefined;
      const to = lstat(move.to) !== undefined;
      if (move.kind === "swap") {
        const staged = move.staged !== undefined && lstat(move.staged) !== undefined;
        if (!from && staged && (to || move.to === "")) {
          // The old folder is out of the way: put the download in its place.
          moveDir(move.staged as string, move.from);
          this.afterSwap(key, item, move);
        } else if (from && !staged && (to || move.to === "")) {
          // The download is in place (and, when there was an old folder, it
          // is out of the way): only the record was not written.
          this.afterSwap(key, item, move);
        } else {
          // Nothing moved yet (or nothing to finish): drop the download.
          if (move.staged && inside(this.paths.staging, move.staged)) {
            fs.rmSync(move.staged, { recursive: true, force: true });
          }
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
    const item = this.record.items[pending.key];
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
    let offset = 0;
    for (;;) {
      const answer = await this.api.call({ action: "list", kind: "skill", offset, limit: 2000 });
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
        if (raw.kind !== "skill" || typeof raw.name !== "string" || typeof raw.uid !== "string") continue;
        // A name that is not one safe folder name is never written here.
        if (!validName(raw.name)) continue;
        const off = (raw.off ?? {}) as { installations?: unknown; folders?: unknown };
        const offInstallations = Array.isArray(off.installations) ? (off.installations as unknown[]) : [];
        server.set(itemKey(raw.name), {
          uid: raw.uid,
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
      if (!isRealDir(entry.path)) continue;
      if (this.now() - Date.parse(entry.at) > KEEP_MS) {
        if (inside(this.paths.removed, entry.path)) fs.rmSync(entry.path, { recursive: true, force: true });
        continue;
      }
      const read = readFolder(entry.path, entry.files);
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

  private async settle(key: string): Promise<void> {
    const name = key.split("/").pop() ?? "";
    let from: 0 | 8 = 0;
    for (let turn = 0; turn < 3; turn += 1) {
      const folder = this.local.folders.get(key);
      if (from === 0 && folder?.skip && typeof folder.skip === "object") {
        this.result.blocked.push({ name, kind: "skill", ...folder.skip });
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
    opts: { historyOnly?: boolean; keptPath?: string } = {},
  ): Promise<boolean> {
    const files: ReadFile[] = [];
    for (const entry of read.files) {
      let bytes: Buffer;
      try {
        bytes = fs.readFileSync(path.join(dir, ...entry.path.split("/")));
      } catch {
        this.result.blocked.push({ name, kind: "skill", reason: "unreadable", file: entry.path });
        return false;
      }
      // The folder changed since it was hashed: leave it for the next pass.
      if (sha256Hex(bytes) !== entry.sha256) return false;
      files.push({ ...entry, bytes });
    }
    const blocked = checkFolder(name, "skill", files);
    if (blocked) {
      if (!opts.historyOnly) this.result.blocked.push(blocked);
      return false;
    }
    // Send the contents the server does not hold yet.
    const hashes = [...new Set(files.map((file) => file.sha256))];
    const check = await this.api.call({ action: "blob_check", hashes });
    if (check.status !== 200) return this.refused(name, check, opts);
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
        if (failed) return this.refused(name, failed, opts);
      }
      batch.push({ sha256: file.sha256, data: Buffer.from(file.bytes).toString("base64") });
      size += file.size;
    }
    const failed = await flush();
    if (failed) return this.refused(name, failed, opts);

    const item = this.record.items[key];
    const body: Record<string, unknown> = {
      action: "put",
      kind: "skill",
      tool: "",
      name,
      files: read.files,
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
    if (!opts.historyOnly) {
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
    if (!ok) return this.refused(name, answer, opts);
    if (!opts.historyOnly) {
      this.result.uploaded += 1;
      // The server's list changed: this version is now current, and it is
      // the one this installation holds, whether or not it waits.
      const known = this.server.get(key);
      const body2 = answer.body;
      this.server.set(key, {
        uid: String(body2.uid ?? known?.uid ?? ""),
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

  private refused(name: string, answer: ApiAnswer, opts: { historyOnly?: boolean }): boolean {
    if (!opts.historyOnly) {
      this.result.blocked.push({ name, kind: "skill", reason: "refused", detail: refusalCode(answer) });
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
    const parkedDir = path.join(this.paths.held, name);
    if (item?.parked && !folder && isRealDir(parkedDir)) {
      const matches = hashNow(parkedDir) === target;
      // Its place is taken or its folder is unavailable: wait.
      if (matches && (!this.local.available.has(path.dirname(item.home)) || lstat(item.home))) return;
      if (matches) {
        item.move = { kind: "unpark", from: parkedDir, to: item.home };
        this.save("unpark_begun");
        moveDir(parkedDir, item.home);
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
      const away = this.removedPath(name);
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
    const home = folder && !folder.foreign ? folder.home : path.join(this.paths.own, name);
    if (!this.local.available.has(path.dirname(home))) return;
    if (!folder && lstat(home)) return;
    const staged = await this.download(server, name);
    if (!staged) return;
    // Immediately before the swap, look again: an edit made while the
    // download ran is uploaded on the next pass, and the download is dropped.
    if (folder && hashNow(home) !== folder.hash) {
      fs.rmSync(staged, { recursive: true, force: true });
      return;
    }
    const entry: ItemRecord = this.record.items[key] ?? { home, placed: [] };
    this.record.items[key] = entry;
    entry.uid = server.uid;
    const away = folder ? this.removedPath(name) : "";
    entry.move = { kind: "swap", from: home, to: away, staged, version: server.effectiveVersion, hash: target };
    this.save("swap_begun");
    if (folder) {
      moveDir(home, away);
      this.checkpoint("swap_old_moved");
      // The folder that was moved is hashed again: if it is not what was
      // hashed before, an edit landed during the move. Undo and try later.
      if (hashNow(away) !== folder.hash) {
        moveDir(away, home);
        fs.rmSync(staged, { recursive: true, force: true });
        delete entry.move;
        this.save("swap_undone");
        return;
      }
    }
    moveDir(staged, home);
    this.checkpoint("swap_new_placed");
    this.afterSwap(key, entry, entry.move);
    this.save("swapped");
    this.result.downloaded += 1;
    this.rescan(key, name, home, rootOf(this.paths, home));
  }

  private rescan(key: string, name: string, home: string, root: LocalFolder["root"]): void {
    const read = readFolder(home);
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

  private removedPath(name: string): string {
    fs.mkdirSync(this.paths.removed, { recursive: true, mode: 0o700 });
    const day = this.stamp().slice(0, 10);
    for (let n = 0; ; n += 1) {
      const candidate = path.join(this.paths.removed, n === 0 ? `${name}-${day}` : `${name}-${day}-${n}`);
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
    if (
      !wellFormed ||
      files.length === 0 ||
      files.length > MAX_FILES ||
      fileListProblem(files.map((file) => file.path)) ||
      bundleHash(files) !== server.effectiveHash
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
    if (process.platform !== "win32" && hashNow(staged) !== server.effectiveHash) {
      fs.rmSync(staged, { recursive: true, force: true });
      this.result.notes.push(`Couldn't download ${name}: the files written did not match.`);
      return undefined;
    }
    return staged;
  }

  /** The server's item is removed and the folder here is unchanged: move it
   * to the local removed folder, where it is kept 30 days. */
  private toRemoved(key: string, name: string): void {
    const folder = this.local.folders.get(key) as LocalFolder;
    const item = this.record.items[key];
    const away = this.removedPath(name);
    fs.mkdirSync(this.paths.removed, { recursive: true, mode: 0o700 });
    item.move = { kind: "remove", from: folder.home, to: away, hash: folder.hash };
    this.save("remove_begun");
    moveDir(folder.home, away);
    this.checkpoint("remove_moved");
    if (hashNow(away) !== folder.hash) {
      moveDir(away, folder.home);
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
    const parkedDir = path.join(this.paths.held, name);
    fs.mkdirSync(this.paths.held, { recursive: true, mode: 0o700 });
    if (lstat(parkedDir)) {
      // An older parked copy the record lost track of: keep it, out of the way.
      fs.mkdirSync(this.paths.removed, { recursive: true, mode: 0o700 });
      const away = this.removedPath(name);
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
      moveDir(parkedDir, folder.home);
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
      moveDir(to, folder.home);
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

  // ── Reporting ───────────────────────────────────────────────────────

  private async report(): Promise<void> {
    const answer = await this.api.call({
      action: "report",
      installation_name: this.opts.deviceName ?? os.hostname(),
      tools: this.paths.roots.filter((root) => this.local.available.has(root.dir)).map((root) => root.id),
      blocked: this.result.blocked.map(({ name, kind, reason, file }) => ({ name, kind, reason, ...(file ? { file } : {}) })),
    });
    if (answer.status !== 200) this.result.notes.push(`Couldn't report this device's status (${refusalCode(answer)}).`);
  }

  private finish(): void {
    let synced = 0;
    let total = 0;
    const waiting: string[] = [];
    for (const [key, server] of this.server) {
      if (server.state !== "on" || server.offHere) continue;
      total += 1;
      const folder = this.local.folders.get(key);
      if (folder?.hash !== undefined && folder.hash === server.effectiveHash) synced += 1;
      if (server.held) waiting.push(server.name);
    }
    for (const blocked of this.result.blocked) {
      if (!this.server.has(itemKey(blocked.name))) total += 1;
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
