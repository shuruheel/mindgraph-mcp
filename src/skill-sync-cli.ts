/**
 * Personal skill sync: the commands.
 *
 *   mindgraph-mcp skills            what is synced on this device
 *   mindgraph-mcp skills on         sign in, say what will be kept, turn sync on
 *   mindgraph-mcp skills off        stop syncing on this device
 *   mindgraph-mcp skills on <name>  use a skill on this device again
 *   mindgraph-mcp skills off <name> keep a skill off this device
 *   mindgraph-mcp skills sync       run one pass now
 *
 * `skills pull` and `skills push` (organization skills) are separate and
 * unchanged.
 *
 * Until the first release is complete, `skills on` needs
 * `MINDGRAPH_SKILL_SYNC=preview`.
 */

import * as fs from "node:fs";
import * as os from "node:os";

import { browserDeviceSignIn, openBrowser } from "./browser-connect.js";
import { defaultDeviceLabel } from "./device-auth.js";
import { evalMode } from "./eval-guard.js";
import {
  CLI_CLIENT_ID,
  SyncSignInError,
  httpPersonalApi,
  resolveSyncCredentials,
  saveSyncAuth,
  type PersonalApi,
  type SyncCredentials,
} from "./skill-sync-api.js";
import { blockedSentence } from "./skill-sync-core.js";
import { listAll, planInstructions, restoreInstructions, restorePlugins } from "./skill-sync-restore.js";
import { syncOnPath } from "./skill-sync-start.js";
import {
  acquireLock,
  countFolders,
  discover,
  enabledPlugins,
  loadRecord,
  releaseLock,
  runPass,
  saveRecord,
  syncPaths,
  writeRootMarkers,
  type PassResult,
  type SyncPaths,
  type SyncRecord,
} from "./skill-sync.js";

const DEFAULT_DASHBOARD = "https://mindgraph.cloud";
const ENROL_POLL_MS = 2_000;
const ENROL_TIMEOUT_MS = 5 * 60 * 1000;

export interface SkillsIo {
  env: NodeJS.ProcessEnv;
  out(line: string): void;
  err(line: string): void;
  /** Print `prompt` and read one line; "" at end of input. */
  ask(prompt: string): Promise<string>;
  isTTY: boolean;
  now?: () => number;
  // Seams for tests.
  paths?: SyncPaths;
  onFile?: string;
  credentials?: (refresh: boolean) => Promise<SyncCredentials | undefined>;
  signIn?: () => Promise<void>;
  api?: (credentials: SyncCredentials) => PersonalApi;
  openUrl?: (url: string) => void;
  sleep?: (ms: number) => Promise<void>;
  /** Run a program with the terminal attached (Claude Code's plugin install). */
  run?: (command: string, args: string[]) => Promise<number | undefined>;
}

function seams(io: SkillsIo) {
  const paths = io.paths ?? syncPaths(io.env);
  return {
    paths,
    onFile: io.onFile ?? syncOnPath(io.env),
    now: io.now ?? (() => Date.now()),
    credentials: io.credentials ?? ((refresh: boolean) => resolveSyncCredentials(io.env, { refresh })),
    api: io.api ?? ((credentials: SyncCredentials) => httpPersonalApi(credentials.account.baseUrl, credentials.token, io.env)),
    openUrl: io.openUrl ?? openBrowser,
    sleep: io.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))),
  };
}

function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** "a, b and c". */
function listed(parts: string[]): string {
  if (parts.length <= 1) return parts.join("");
  return `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
}

function ago(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${plural(minutes, "minute")} ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${plural(hours, "hour")} ago`;
  return `${plural(Math.round(hours / 24), "day")} ago`;
}

function skillsPage(credentials: SyncCredentials | undefined): string {
  return `${(credentials?.dashboardUrl || DEFAULT_DASHBOARD).replace(/\/+$/, "")}/dashboard/skills`;
}

const NOT_ON = "Skills aren't syncing on this device. Turn on: mindgraph-mcp skills on";

/** The lines `mindgraph-mcp skills` prints. Reads the record only: no
 * network call and no folder scan. */
export function statusLines(record: SyncRecord, on: boolean, now: number, page = `${DEFAULT_DASHBOARD}/dashboard/skills`): string[] {
  if (!on || record.off || !record.account) return [NOT_ON];
  const last = record.last;
  if (!last) return ["Skills are on for this device. Nothing has synced yet."];
  const lines: string[] = [];
  if (!last.ok && last.reason === "not_enrolled") {
    return [`This device is signed in, but skill sync isn't turned on for it yet. Turn it on: ${page}`];
  }
  lines.push(`${last.synced} of ${plural(last.total, "skill")} synced · checked ${ago(now - Date.parse(last.at))}`);
  if (!last.ok) {
    const retry = last.retryAfter ? Date.parse(last.retryAfter) - now : 0;
    const when = retry > 60_000 ? ` Next try in ${plural(Math.round(retry / 60_000), "minute")}.` : "";
    lines.push(`The last sync didn't finish: ${last.reason ?? "unknown reason"}.${when}`);
  }
  for (const blocked of last.blocked) lines.push(blockedSentence(blocked));
  for (const name of last.waiting) lines.push(`${name} is waiting for you. Review: ${page}`);
  lines.push(...last.notes);
  if (last.suggestions.length > 0) {
    lines.push(
      `${plural(last.suggestions.length, "suggested skill")}: ${last.suggestions.join(", ")}. Review: ${page.replace(/^https?:\/\//, "")}`,
    );
  }
  return lines;
}

/** The one line `mindgraph-mcp status` adds, or undefined when sync was
 * never turned on here. */
export function statusSummary(env: NodeJS.ProcessEnv = process.env, now = Date.now()): string | undefined {
  let on: boolean;
  let record: SyncRecord;
  try {
    on = fs.existsSync(syncOnPath(env));
    record = loadRecord(syncPaths(env).record);
  } catch {
    return undefined;
  }
  if (!on && !record.account) return undefined;
  return `Skills: ${statusLines(record, on, now)[0]}`;
}

async function onePass(
  io: SkillsIo,
  credentials: SyncCredentials,
  /** The caller already holds the pass lock. */
  locked = false,
): Promise<PassResult | "busy"> {
  const s = seams(io);
  if (!locked && !acquireLock(s.paths.lock)) return "busy";
  try {
    let result = await runPass(
      { paths: s.paths, api: s.api(credentials), account: credentials.account, deviceName: defaultDeviceLabel(), now: s.now },
      io.env,
    );
    // A starter that found the lock taken asked for one more look.
    if (fs.existsSync(s.paths.again)) {
      fs.rmSync(s.paths.again, { force: true });
      if (result.ok) {
        result = await runPass(
          { paths: s.paths, api: s.api(credentials), account: credentials.account, deviceName: defaultDeviceLabel(), now: s.now },
          io.env,
        );
      }
    }
    return result;
  } finally {
    releaseLock(s.paths.lock);
  }
}

function printPass(io: SkillsIo, result: PassResult): void {
  for (const blocked of result.blocked) io.out(blockedSentence(blocked));
  for (const note of result.notes) io.out(note);
}

/**
 * This device's sign-in for skills, if it has one the server still accepts.
 *
 * Only the holder of the pass lock may refresh the sign-in: two exchanges of
 * one refresh token at once end it. With `held` the caller has the lock.
 * Otherwise the lock is taken for the refresh; when a pass is running, the
 * sign-in is read as it is, and that pass keeps it fresh.
 */
async function signedIn(io: SkillsIo, held = false): Promise<SyncCredentials | undefined> {
  const s = seams(io);
  const mine = !held && acquireLock(s.paths.lock);
  try {
    return await s.credentials(held || mine);
  } catch (error) {
    if (error instanceof SyncSignInError) return undefined;
    throw error;
  } finally {
    if (mine) releaseLock(s.paths.lock);
  }
}

/** `skills on`: sign in, say what will be kept, turn sync on, restore. */
async function turnOn(io: SkillsIo, flags: Set<string>): Promise<number> {
  const s = seams(io);
  if (evalMode(io.env)) {
    io.err("Skill sync doesn't run in an evaluation (MINDGRAPH_EVAL=1).");
    return 1;
  }
  if (io.env.MINDGRAPH_SKILL_SYNC !== "preview") {
    io.err("Skill sync isn't available yet.");
    return 1;
  }
  let credentials = await signedIn(io);
  if (!credentials) {
    if (io.signIn) await io.signIn();
    else {
      const record = await browserDeviceSignIn({ env: io.env, clientId: CLI_CLIENT_ID, out: io.out });
      saveSyncAuth(record, io.env);
    }
    credentials = await signedIn(io);
    if (!credentials) {
      io.err("Sign-in didn't complete. Try again: mindgraph-mcp skills on");
      return 1;
    }
  }
  io.out("Signed in.");

  const existing = loadRecord(s.paths.record);
  if (
    existing.account &&
    (existing.account.baseUrl !== credentials.account.baseUrl ||
      existing.account.orgId !== credentials.account.orgId ||
      existing.account.accountId !== credentials.account.accountId)
  ) {
    io.err("This device already syncs skills for another MindGraph account. Only one account can sync on a device.");
    return 1;
  }

  // Say what was found and where it will go, and ask once.
  const found = discover(s.paths);
  const pluginNames = enabledPlugins(s.paths.plugins)?.length ?? 0;
  const skillFolders = found.folders > 0 ? [`${plural(found.folders, "skill folder")} in ${plural(found.roots, "folder")}`] : [];
  const others = [
    ...(found.agents > 0 ? [plural(found.agents, "agent")] : []),
    ...(found.commands > 0 ? [plural(found.commands, "command")] : []),
    ...(found.instructions > 0 ? [plural(found.instructions, "instruction file")] : []),
    ...(pluginNames > 0 ? [`the ${pluginNames === 1 ? "name" : "names"} of ${plural(pluginNames, "plugin")}`] : []),
  ];
  // A device that is new here is told everything at once. One that was
  // turned on when only skills were kept is asked about the rest, once, and
  // keeps syncing its skills whatever the answer.
  const fresh = !existing.account;
  let also = existing.also === true || fresh;
  const kept = fresh
    ? [...skillFolders, ...others]
    : also
      ? []
      : others.length > 0
        ? others
        : ["Agents, commands, instruction files and plugin names"];
  if (kept.length > 0) {
    const question =
      `${listed(kept)} will ${fresh ? "" : "also "}be kept in your MindGraph account\n` +
      "and synced to your other devices. Continue? [Y/n] ";
    if (!flags.has("--yes")) {
      if (!io.isTTY) {
        io.err(`${question.trimEnd()}\nRun it in a terminal, or pass --yes.`);
        return 1;
      }
      const answer = (await io.ask(question)).trim().toLowerCase();
      if (answer !== "" && answer !== "y" && answer !== "yes") {
        if (fresh) {
          io.out("Nothing was changed.");
          return 0;
        }
        io.out("Only your skills are kept from this device.");
      } else {
        also = true;
      }
    } else {
      io.out(question.replace(" Continue? [Y/n] ", ""));
      also = true;
    }
  }

  // Turning sync on for this device is confirmed in the dashboard, by the
  // member's own session. The command opens the page and waits.
  const api = s.api(credentials);
  const enrolled = async (): Promise<boolean> => {
    const answer = await api.call({ action: "list", kind: "skill", limit: 1 });
    if (answer.status === 403 && answer.body.code === "not_available") throw new Error("not_available");
    return answer.status === 200 && typeof answer.body.installation === "string" && answer.body.installation !== "";
  };
  try {
    if (!(await enrolled())) {
      const url = `${skillsPage(credentials)}?device=${encodeURIComponent(credentials.grantId ?? "")}`;
      io.out("Confirm this device in your browser to turn sync on. If it did not open, visit:");
      io.out(url);
      s.openUrl(url);
      const deadline = s.now() + ENROL_TIMEOUT_MS;
      for (;;) {
        await s.sleep(ENROL_POLL_MS);
        if (await enrolled()) break;
        if (s.now() >= deadline) {
          io.err("Still waiting for you to confirm this device. Run mindgraph-mcp skills on again once you have.");
          return 1;
        }
      }
    }
  } catch (error) {
    if (error instanceof Error && error.message === "not_available") {
      io.err("Skill sync isn't available for your organization yet.");
      return 1;
    }
    throw error;
  }

  writeRootMarkers(s.paths);
  const record = loadRecord(s.paths.record);
  record.account = credentials.account;
  if (also) record.also = true;
  delete record.off;
  // A failure before this device was turned on is not a reason to wait.
  if (record.last && !record.last.ok) delete record.last;
  saveRecord(s.paths.record, record);
  fs.writeFileSync(s.onFile, "");

  const result = await onePass(io, credentials);
  if (result === "busy") {
    io.out("A sync is already running. Check on it with: mindgraph-mcp skills");
    return 0;
  }
  if (!result.ok) {
    io.err(`Sync is on, but the first sync didn't finish: ${result.reason ?? "unknown reason"}. It will try again by itself.`);
    return 1;
  }
  // What a device gets besides skills, agents and commands: an instruction
  // file it has none of, and an offer to reinstall plugins it lacks.
  const all = also ? await listAll(api) : undefined;
  const restoreIo = { out: io.out, ask: io.ask, isTTY: io.isTTY && !flags.has("--yes"), run: io.run };
  // Each file is named, with where it came from, before it is written.
  const instructionFiles = all ? await restoreInstructions(planInstructions(s.paths, all), api, all, restoreIo) : 0;
  const skills = result.downloaded - (result.agents ?? 0) - (result.commands ?? 0);
  const restored = [
    ...(skills > 0 ? [plural(skills, "skill")] : []),
    ...(result.agents ? [plural(result.agents, "agent")] : []),
    ...(result.commands ? [plural(result.commands, "command")] : []),
    ...(instructionFiles > 0 ? [plural(instructionFiles, "instruction file")] : []),
  ];
  if (restored.length > 0) io.out(`Restored ${listed(restored)}.`);
  const counts = countFolders(s.paths);
  const claude = counts.find((root) => root.id === "claude")?.count ?? 0;
  const agents = counts.find((root) => root.id === "agents")?.count ?? 0;
  io.out(`Claude Code now has ${plural(claude, "skill")}. Codex and other apps have ${agents}.`);
  if (all) {
    const asked = loadRecord(s.paths.record).pluginsAsked === true;
    // The record belongs to whoever holds the pass lock. If a pass is
    // running, the question is simply put again next time.
    if ((await restorePlugins(s.paths, api, all, restoreIo, asked)) && acquireLock(s.paths.lock)) {
      try {
        const after = loadRecord(s.paths.record);
        after.pluginsAsked = true;
        saveRecord(s.paths.record, after);
      } finally {
        releaseLock(s.paths.lock);
      }
    }
  }
  printPass(io, result);
  const waiting = loadRecord(s.paths.record).last?.waiting ?? [];
  for (const name of waiting) io.out(`${name} is waiting for you. Review: ${skillsPage(credentials)}`);
  io.out("MindGraph keeps these in sync from now on. Turn off: mindgraph-mcp skills off");
  return 0;
}

/** Stop syncing on this device. Every folder stays where it is. Returns
 * whether sync had been on. */
export function turnSyncOff(env: NodeJS.ProcessEnv = process.env, paths?: SyncPaths, onFile?: string): boolean {
  const file = onFile ?? syncOnPath(env);
  const wasOn = fs.existsSync(file);
  fs.rmSync(file, { force: true });
  const recordFile = (paths ?? syncPaths(env)).record;
  if (fs.existsSync(recordFile)) {
    const record = loadRecord(recordFile);
    record.off = true;
    saveRecord(recordFile, record);
  }
  return wasOn;
}

/** `skills on <name>` and `skills off <name>`: this device only. */
async function setHere(io: SkillsIo, name: string, off: boolean): Promise<number> {
  const s = seams(io);
  const record = loadRecord(s.paths.record);
  if (!fs.existsSync(s.onFile) || record.off || !record.account) {
    io.err(NOT_ON);
    return 1;
  }
  const credentials = await signedIn(io);
  if (!credentials) {
    io.err("This device's sign-in for skills has ended. Sign in again: mindgraph-mcp skills on");
    return 1;
  }
  const api = s.api(credentials);
  const list = await api.call({ action: "list", kind: "skill", limit: 2000 });
  const items = (Array.isArray(list.body.items) ? list.body.items : []) as Array<Record<string, unknown>>;
  const item = items.find((entry) => entry.kind === "skill" && entry.name === name && entry.state !== "removed");
  if (list.status !== 200 || !item) {
    io.err(`No skill named ${name} in your MindGraph account.`);
    return 1;
  }
  const answer = await api.call({ action: "set_off_here", uid: item.uid, here_off: off });
  if (answer.status !== 200) {
    io.err(`MindGraph refused (${typeof answer.body.code === "string" ? answer.body.code : answer.status}).`);
    return 1;
  }
  const result = await onePass(io, credentials);
  if (result !== "busy" && !result.ok) {
    io.err(`Saved, but the sync didn't finish: ${result.reason ?? "unknown reason"}.`);
    return 1;
  }
  io.out(off ? `${name} is off on this device.` : `${name} is on for this device.`);
  return 0;
}

/** `skills sync`: one pass. In the background it lowers its priority, prints
 * nothing, honours the wait after a failure, and leaves a note for the
 * running pass when the lock is taken. */
async function syncNow(io: SkillsIo, background: boolean): Promise<number> {
  const s = seams(io);
  if (evalMode(io.env) || io.env.MINDGRAPH_SKILL_SYNC === "off") {
    if (!background) io.err("Skill sync is off for this shell.");
    return background ? 0 : 1;
  }
  const record = loadRecord(s.paths.record);
  if (!fs.existsSync(s.onFile) || record.off || !record.account) {
    if (!background) io.err(NOT_ON);
    return background ? 0 : 1;
  }
  if (background) {
    try {
      os.setPriority(19);
    } catch {
      // Not allowed here: run at the priority we have.
    }
    const retryAfter = record.last && !record.last.ok && record.last.retryAfter ? Date.parse(record.last.retryAfter) : 0;
    if (retryAfter > s.now()) return 0;
  }
  // The lock comes first: only its holder may refresh the sign-in.
  if (!acquireLock(s.paths.lock)) {
    if (background) fs.writeFileSync(s.paths.again, "");
    else io.out("A sync is already running. Check on it with: mindgraph-mcp skills");
    return 0;
  }
  let credentials: SyncCredentials | undefined;
  try {
    credentials = await signedIn(io, true);
  } catch (error) {
    releaseLock(s.paths.lock);
    if (!background) io.err(`MindGraph couldn't be reached: ${error instanceof Error ? error.message : String(error)}`);
    return background ? 0 : 1;
  }
  if (!credentials) {
    releaseLock(s.paths.lock);
    if (!background) io.err("This device's sign-in for skills has ended. Sign in again: mindgraph-mcp skills on");
    return background ? 0 : 1;
  }
  // `onePass` releases the lock when it is done.
  const result = await onePass(io, credentials, true);
  if (background || result === "busy") return 0;
  if (!result.ok) {
    io.err(
      result.reason === "not_enrolled"
        ? `This device is signed in, but skill sync isn't turned on for it yet. Turn it on: ${skillsPage(credentials)}`
        : `The sync didn't finish: ${result.reason ?? "unknown reason"}.`,
    );
    return 1;
  }
  for (const line of statusLines(loadRecord(s.paths.record), true, s.now(), skillsPage(credentials))) io.out(line);
  return 0;
}

export const SKILLS_USAGE = `Usage:
  mindgraph-mcp skills              what is synced on this device
  mindgraph-mcp skills on           keep your skills in MindGraph and sync them to your devices
  mindgraph-mcp skills off          stop syncing on this device (your folders stay as they are)
  mindgraph-mcp skills off <name>   keep one skill off this device
  mindgraph-mcp skills on <name>    use it on this device again
  mindgraph-mcp skills sync         sync now
  mindgraph-mcp skills pull|push    organization skills`;

/** Run one `skills` subcommand other than `pull` and `push`. Returns the
 * process exit code. */
export async function runSkills(args: string[], io: SkillsIo): Promise<number> {
  const flags = new Set(args.filter((arg) => arg.startsWith("--")));
  const words = args.filter((arg) => !arg.startsWith("--"));
  const [sub, name] = words;
  const s = seams(io);
  if (sub === undefined || sub === "status") {
    const record = loadRecord(s.paths.record);
    for (const line of statusLines(record, fs.existsSync(s.onFile), s.now())) io.out(line);
    return 0;
  }
  if (sub === "on") return name ? setHere(io, name, false) : turnOn(io, flags);
  if (sub === "off") {
    if (name) return setHere(io, name, true);
    turnSyncOff(io.env, s.paths, s.onFile);
    io.out("Skills are no longer syncing on this device. Your skill folders stay as they are.");
    io.out("Turn on: mindgraph-mcp skills on");
    return 0;
  }
  if (sub === "sync") return syncNow(io, flags.has("--background"));
  io.err(SKILLS_USAGE);
  return 1;
}
