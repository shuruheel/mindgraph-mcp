import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createInterface } from "node:readline";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { MindGraph } from "mindgraph";
import { openBrowser } from "./browser-connect.js";
import { CODEX_REVIEW_TEXT, configureAgent, configureSelectedAgents, installHooksWith, selectCodingApps } from "./desktop-agent.js";
import { doctorApps, isProblem, reconcileRegistrations, registrationBuild, restoreRegistrations, type DoctorAppEntry, type HookTarget, type RegistrationOutcome } from "./desktop-registration.js";
import { BUILD_ID } from "./build-info.js";
import { CLOUD_API, checkConnection, connection, connectionFrom, graphClient, withLiveToken, type Connection, humanSetup, linkProject, pick, projectIdentity, reconnectPreference, record, setupConnection, type DesktopIo } from "./desktop-setup.js";
import {
  addExcludedDirectory,
  addExcludedRemote,
  clearRuntimeConsentCache,
  loadDesktopExclusions,
  removeExcludedDirectory,
  removeExcludedRemote,
  resolveRuntimeConsent,
  worksAtOrganizationLevel,
} from "./checkout-recognition.js";
import { resolveDesktopCredentials, resolveDesktopCredentialsSync } from "./desktop-credentials.js";
import { clearRecognitions, loadRecognitionEntries } from "./recognition-store.js";
import { desktopConnectionStatus, loadDeviceAuth, revokeDeviceAuth } from "./device-auth.js";
import { mindgraphConfigDir, mindgraphRuntimeDir, updateHookConfig } from "./hook-env.js";
import { clearShellRuntimeState, describeShellCadence, formatBarStatus, isBarState, SERVICE_STOPPED_TEXT, loadShellCadence, saveShellCadence, SHELL_CADENCE_NAMES, type BarDecisionInput, type BarLaneInput, type BarServer, type BarState, loadWidgetPreferences, saveWidgetPreferences, WIDGET_KINDS, type BlockerSummary, type ShellCadence, type WidgetKind } from "./shell-widgets.js";
import { createShellDaemon, PRESENCE_SERVICE_STOPPED_TEXT, PRESENCE_UNSTATED_TEXT, presenceStatusText, queryShellDaemon, shellSocketPath, type ShellPresenceHoldReason, type ShellPresenceStatus } from "./shell-daemon.js";
import { inspectUserHooks, installedHookRunnerVersion, PACKAGED_HOOK_BIN } from "./hook-installer.js";
import { sessionConsent } from "./session-consent.js";
import { isVoidAgentLink, loadConsentStore, pathContains, removeVoidAgentLinks, resolveConsent, writeConsent, type ConsentDecision, type ConsentRoot, type PinnedRepository } from "./consent.js";
import { AUTO_LINK_COMMAND } from "./auto-link.js";
import { canCheckbox, checkboxPrompt, type CheckboxItem } from "./terminal-select.js";
import { displayPath } from "./consent-cli.js";
import { printable } from "./consent-plan.js";
import { evalAppConfigRefusal, evalHomeRefusal, isLoopbackUrl } from "./eval-guard.js";
import { Writable } from "node:stream";
import { hasMenuBlock, updateMenu } from "./omarchy-menu.js";
import { BAR_PLUGIN_ID, installBarPlugin, omarchyPluginsDir, refreshPackagedBarPlugin, uninstallBarPlugin } from "./omarchy-bar.js";
import { spawnSync } from "node:child_process";
import { renderContext, renderResumeContext } from "./render.js";
import { isMissingSpace, isSearchUnavailable, NO_SAVED_MEMORY_TEXT, SEARCH_UNAVAILABLE_TEXT } from "./session-block.js";

/** True for MindGraph Cloud's API; false for a self-hosted or loopback server. */
export function isCloudApiUrl(baseUrl: string | undefined): boolean {
  if (!baseUrl) return true;
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    return host === "mindgraph.cloud" || host.endsWith(".mindgraph.cloud");
  } catch {
    return false;
  }
}

/** Where the bar should say the connected server runs. */
export function barServer(
  authMode: string,
  baseUrl: string | undefined,
): { server: BarServer; serverHost?: string } {
  if (authMode === "device_grant" || isCloudApiUrl(baseUrl)) return { server: "cloud" };
  return { server: isLoopbackUrl(baseUrl ?? "") ? "local" : "self-hosted", serverHost: hostOf(baseUrl) };
}

function hostOf(baseUrl: string | undefined): string {
  try {
    return new URL(baseUrl ?? "").host;
  } catch {
    return String(baseUrl);
  }
}

// Give each prompt its own terminal reader. Closing it before a network request
// or an agent handoff releases stdin and restores the terminal's input mode.
export function desktopTerminal(): DesktopIo {
  return {
    stdin: process.stdin, stdout: process.stdout, env: process.env,
    out: line => console.log(line),
    ...(canCheckbox(process.stdin, process.stdout)
      ? { choose: (question: string, items: CheckboxItem[], footer?: string) =>
          checkboxPrompt(process.stdin, process.stdout, question, items.map(item => ({ ...item, label: printable(item.label) })), footer) }
      : {}),
    secret: question => new Promise(resolve => {
      process.stdout.write(question);
      const sink = new Writable({ write(_chunk, _encoding, done) { done(); } });
      const reader = createInterface({ input: process.stdin, output: sink, terminal: true });
      reader.once("close", () => { process.stdout.write("\n"); resolve(""); });
      reader.question("", answer => { resolve(answer); reader.close(); });
    }),
    ask: question => new Promise(resolve => {
      const reader = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
      reader.once("close", () => resolve(""));
      reader.question(question, answer => {
        resolve(answer);
        reader.close();
      });
    }),
  };
}

const NOTE_BYTES = 8192;
/**
 * How often the shell service asks the daemon whether a sync is due. The
 * daemon decides (its cadence, backoff, sign-in and quota state); a tick that
 * is not due makes no network call.
 */
export const SHELL_SYNC_TICK_MS = 15_000;

/**
 * Ask the shell daemon now and then on every tick whether a work-feed sync is
 * due; returns a stop function. The daemon's own polling stops for good after
 * a signed-out tick, so this drives `syncIfDue()`, which rechecks the
 * connection on every call: a desktop that signs in after the service starts
 * begins syncing on the next tick.
 */
export function startShellSync(
  daemon: {
    syncIfDue(): Promise<unknown>;
    refreshTokenIfDue?(): Promise<unknown>;
    refreshRecognitionsIfDue?(): Promise<unknown>;
    renewPresenceIfDue?(): Promise<unknown>;
  },
  tickMs: number = SHELL_SYNC_TICK_MS,
): () => void {
  const sync = () => {
    // Hooks never refresh the sign-in: the daemon renews it ahead of expiry,
    // checked on every tick so it also catches up soon after a resume.
    void daemon.refreshTokenIfDue?.().catch(() => undefined);
    void daemon.syncIfDue().catch(() => undefined);
    // The hooks read recognition from a file; active repositories are
    // re-checked here now and then.
    void daemon.refreshRecognitionsIfDue?.().catch(() => undefined);
    // A session whose publisher reports rarely is renewed here, inside Cloud's lease.
    void daemon.renewPresenceIfDue?.().catch(() => undefined);
  };
  sync();
  const timer = setInterval(sync, tickMs);
  return () => clearInterval(timer);
}

// Keep line breaks, but render terminal controls from selections, paths and the API visibly.
function display(text: string): string {
  return text.split("\n").map(printable).join("\n");
}

function checkProject(repo: PinnedRepository, io: DesktopIo): void {
  const decision = sessionConsent(repo.root, io.env);
  if (decision.state !== "on" || decision.repo?.root !== repo.root ||
      decision.repo.repo_id !== repo.repo_id || decision.space_uid !== repo.space_uid) {
    throw new Error("Project settings changed. Reopen the project picker.");
  }
  io.checkConnection?.();
}

function listProjects(io: DesktopIo): PinnedRepository[] {
  const store = loadConsentStore(io.env);
  if (store.status !== "ok" && store.status !== "missing") throw new Error(`Cannot read MindGraph project settings (${store.status}).`);
  const projects = new Map<string, PinnedRepository>();
  for (const entry of store.store?.roots ?? []) {
    for (const pinned of entry.repositories) {
      const decision = resolveConsent(pinned.root, store, { env: io.env });
      if (decision.state === "on" && decision.repo?.root === pinned.root) projects.set(pinned.root, decision.repo);
    }
  }
  return [...projects.values()].sort((a, b) => a.root.localeCompare(b.root));
}

function memorySpace(repo: PinnedRepository): string {
  if (repo.space_uid) return repo.space_uid;
  throw new Error("This repository needs a memory Space. For a standalone repository, run mindgraph-mcp on --space space:project:NAME there. For a workspace, set the repository's space_uid in .mindgraph/workspace.json and run on at the workspace root.");
}

async function remember(io: DesktopIo, client: MindGraph, repo: PinnedRepository): Promise<void> {
  const memory = client.memory({ space_uid: memorySpace(repo) });
  io.out(printable(`Save a note to ${displayPath(repo.root)}'s memory. Your coding agents can find it in later sessions.`));
  const input = await io.ask("Type a note, :selection for selected text, or :clipboard for copied text (Enter to close): ");
  if (!input.trim()) return;
  let note = input;
  if (input === ":selection" || input === ":clipboard") {
    const args = ["--no-newline", "--type", "text"];
    if (input === ":selection") args.push("--primary");
    try {
      note = execFileSync("wl-paste", args, { encoding: "utf8", timeout: 3000, maxBuffer: NOTE_BYTES + 4, stdio: ["ignore", "pipe", "pipe"] });
    } catch {
      throw new Error("Could not read a text selection of up to 8 KiB with wl-paste. Copy the text and use :clipboard, or type a note.");
    }
  }
  if (!note.trim()) throw new Error("The selected text is empty.");
  const source = (await io.ask("Source URL or file path (optional): ")).trim();
  const text = source ? `Source: ${source}\n\n${note}` : note;
  if (Buffer.byteLength(text) > NOTE_BYTES) throw new Error("The note and source exceed 8 KiB. Select a shorter excerpt.");
  io.out(display(text));
  if ((await io.ask("Save this note to the destination above? [y/N] ")).trim().toLowerCase() !== "y") return;
  checkProject(repo, io);
  const key = createHash("sha256").update(JSON.stringify([note, source])).digest("hex");
  const result = await memory.remember(text, {
    custom_id: `desktop:${key}`,
    label: Array.from(note.trim().split("\n", 1)[0]).slice(0, 80).join(""),
  });
  io.out(`Saved ${printable(result.uid)}.`);
}

function localFile(repo: PinnedRepository, relative: unknown): string | undefined {
  if (typeof relative !== "string" || path.isAbsolute(relative)) return;
  try {
    const file = fs.realpathSync(path.resolve(repo.root, relative));
    if (pathContains(repo.root, file) && fs.statSync(file).isFile()) return file;
  } catch { /* A moved or deleted target has no local file to open. */ }
}

async function openTarget(io: DesktopIo, client: MindGraph, repo: PinnedRepository, targets: unknown[]): Promise<void> {
  const uids = targets.slice(0, 20).map(item => record(item).uid).filter((uid): uid is string => typeof uid === "string");
  const files = new Set<string>();
  for (const node of uids.length ? await client.getNodesBatch(uids) : []) {
    const props = node.props;
    const data = record(props?.data ?? props);
    const ref = record(record(data.attributes).code_ref);
    if (ref.repoId !== repo.repo_id) continue;
    const file = localFile(repo, ref.path);
    if (file) files.add(path.relative(repo.root, file));
  }
  if (!files.size) { io.out("No referenced file is available in this checkout."); return; }
  const selected = await pick(io, [...files], f => f, "Open file");
  if (!selected) return;
  checkProject(repo, io);
  const file = localFile(repo, selected);
  if (!file) throw new Error("That file is no longer available.");
  execFileSync("omarchy-launch-editor", [file], { cwd: repo.root, stdio: "inherit" });
}

async function resume(io: DesktopIo, client: MindGraph, repo: PinnedRepository, agentId: string): Promise<void> {
  const uidOfRepo = await projectIdentity(client, repo.root, repo.repo_id, agentId);
  if (!uidOfRepo) { io.out("No durable work has been linked to this repository yet."); return; }
  const brief = record(await client.plan({ action: "resume_work", scope_uids: [uidOfRepo], limit: 1, agent_id: agentId }));
  if (brief.status === "no_eligible_work") { io.out("No eligible work in this repository."); return; }
  const { uid, label } = record(brief.task);
  if (typeof uid !== "string" || !/^[A-Za-z0-9_.:-]+$/.test(uid) ||
      !Array.isArray(brief.task_scope_uids) || !brief.task_scope_uids.includes(uidOfRepo)) {
    throw new Error("The server did not return a task verified for this repository.");
  }
  io.out(display(renderResumeContext(brief, 6000) ?? "No work brief available."));
  if (repo.space_uid && typeof label === "string" && label.trim()) {
    try {
      const related = await client.memory({ space_uid: repo.space_uid }).context({
        query: label, format: "text", max_tokens: 500, node_limit: 3,
      });
      if (related.graph?.nodes.length || related.articles?.length || related.chunks?.length) {
        io.out("Related project memory");
        io.out(display(renderContext(related, 2200) ?? ""));
      }
    } catch (error) {
      // A Space that does not exist yet holds nothing related.
      if (isSearchUnavailable(error)) io.out(SEARCH_UNAVAILABLE_TEXT);
      else if (!isMissingSpace(error)) {
        io.out(`Related project memory unavailable (${printable(error instanceof Error ? error.message : String(error))}).`);
      }
    }
  }
  const targets = Array.isArray(brief.code_targets) ? brief.code_targets : [];
  const actions = ["Continue in default agent"];
  if (targets.length) actions.push("Open a referenced file");
  if (repo.space_uid) actions.push("Recall the project rationale");
  const action = await pick(io, actions, a => a, "Next action");
  if (!action) return;
  checkProject(repo, io);
  if (action === "Open a referenced file") return openTarget(io, client, repo, targets);
  if (action === "Recall the project rationale") return recall(io, client, repo);
  const prompt = `Use mindgraph_plan resume_work with scope_uids [${JSON.stringify(uidOfRepo)}] in this checkout. Verify the returned task UID is ${uid} before summarizing it. Summarize its next step, rationale, and blockers for me.`;
  execFileSync("omarchy", ["agent", "prompt", "--inline", prompt], { cwd: repo.root, stdio: "inherit" });
}

async function recall(io: DesktopIo, client: MindGraph, repo: PinnedRepository): Promise<void> {
  const memory = client.memory({ space_uid: memorySpace(repo) });
  io.out(printable(`Search what MindGraph remembers about ${displayPath(repo.root)}: decisions, notes and earlier sessions.`));
  const query = (await io.ask("Search for (Enter to close): ")).trim();
  if (!query) return;
  checkProject(repo, io);
  let result: Awaited<ReturnType<typeof memory.context>>;
  try {
    result = await memory.context({ query, format: "text", max_tokens: 1200, node_limit: 8 });
  } catch (error) {
    // The Space is created by the repository's first write; until then
    // there is nothing to search.
    if (isMissingSpace(error)) return io.out(NO_SAVED_MEMORY_TEXT);
    if (isSearchUnavailable(error)) return io.out(SEARCH_UNAVAILABLE_TEXT);
    throw error;
  }
  io.out(display(renderContext(result, 6000) ?? "No matching records in this Space."));
}

/**
 * How long `desktop disconnect` waits for the shell service to withdraw session
 * presence. With the revoke's waits (`REVOKE_LOCK_WAIT_MS` for a token renewal
 * in flight, `REVOKE_TIMEOUT_MS` for the answer), the command is done before
 * the shell service connects on the sign-in again (`DISCONNECT_HOLD_MS`).
 */
export const DISCONNECT_WITHDRAW_WAIT_MS = 3_000;

async function disconnectDesktop(io: DesktopIo): Promise<void> {
  humanSetup(io);
  const status = desktopConnectionStatus(io.env, CLOUD_API);
  const saved = connection(io);
  const hasSaved = status.connected || Boolean(saved.apiKey || saved.orgId || saved.baseUrl !== CLOUD_API);
  if (!hasSaved) {
    io.out("MindGraph is already disconnected on this desktop.");
    return;
  }
  if ((await io.ask("Disconnect MindGraph on this desktop? Local repository exclusions will be preserved. [y/N] ")).trim().toLowerCase() !== "y") {
    return;
  }
  checkConnection(io, saved);
  // Session presence can only be withdrawn with the sign-in that sent it, so
  // the shell service does that first. One that is not running or takes too
  // long is not waited for: Cloud then drops the sessions when their lease ends.
  try {
    await queryShellDaemon(
      shellSocketPath(io.env),
      { id: "withdraw", method: "disconnect", params: { withdraw: true } },
      io.withdrawWaitSignal?.() ?? DISCONNECT_WITHDRAW_WAIT_MS,
    );
  } catch {
    // Not running, or not done in time.
  }
  const revoked = await revokeDeviceAuth(io.env);
  const configDir = mindgraphConfigDir(io.env).dir;
  updateHookConfig(raw => {
    delete raw.apiKey;
    delete raw.orgId;
    delete raw.baseUrl;
  }, { dir: configDir, env: io.env });
  clearShellRuntimeState(io.env);
  clearRecognitions(io.env);
  fs.rmSync(path.join(mindgraphRuntimeDir(io.env), "hook-health.json"), { force: true });
  // Notify any running Omarchy shell daemon over its local Unix socket to wipe live widgets.
  try {
    await queryShellDaemon(shellSocketPath(io.env), { id: "disconnect", method: "disconnect" }, 1500);
  } catch {
    // Daemon not running — local disk caches are already cleared above.
  }
  if (revoked.remoteRevoked) {
    io.out("Disconnected locally and revoked device access remotely. Subsequent desktop-managed requests are stopped.");
  } else {
    io.out("Disconnected locally. Subsequent desktop-managed requests are stopped. If a device grant is still active remotely, revoke it in Connected apps.");
  }
}

async function runWidgets(rest: string[], io: DesktopIo): Promise<void> {
  const refusal = evalHomeRefusal(io.env);
  if (refusal) throw new Error(refusal);
  let prefs = loadWidgetPreferences(io.env);
  const validKinds = new Set<string>(WIDGET_KINDS);
  if (rest.length > 0) {
    let asJson = false;
    let mutated = false;
    const enabled = new Set<WidgetKind>(prefs.enabledWidgets);
    let notify = prefs.notifyBlockers;
    for (let i = 0; i < rest.length; i += 1) {
      const flag = rest[i];
      if (flag === "--json") {
        asJson = true;
      } else if (flag === "--notify") {
        notify = true;
        mutated = true;
      } else if (flag === "--mute") {
        notify = false;
        mutated = true;
      } else if (flag === "--enable" || flag === "--disable") {
        const kind = rest[++i];
        if (!kind || !validKinds.has(kind)) {
          throw new Error(`Unknown widget "${kind ?? ""}". Choose from: ${WIDGET_KINDS.join(", ")}.`);
        }
        if (flag === "--enable") enabled.add(kind as WidgetKind);
        else enabled.delete(kind as WidgetKind);
        mutated = true;
      } else {
        throw new Error("Usage: mindgraph-mcp desktop widgets [--json] [--enable <kind>] [--disable <kind>] [--notify|--mute]");
      }
    }
    if (mutated) {
      prefs = saveWidgetPreferences({ enabledWidgets: [...enabled], notifyBlockers: notify }, io.env);
    }
    if (asJson) {
      io.out(JSON.stringify(prefs));
    } else {
      io.out(`Widgets: ${prefs.enabledWidgets.length ? prefs.enabledWidgets.join(", ") : "none"} · Blocker alerts: ${prefs.notifyBlockers ? "on" : "muted"}`);
    }
    return;
  }
  if (!io.stdin.isTTY || !io.stdout.isTTY) {
    io.out(JSON.stringify(prefs));
    return;
  }
  humanSetup(io);
  const options = [
    ...WIDGET_KINDS.map(kind => `${prefs.enabledWidgets.includes(kind) ? "[x]" : "[ ]"} ${kind}`),
    `${prefs.notifyBlockers ? "[x]" : "[ ]"} Blocker desktop notifications`,
  ];
  const chosen = await pick(io, options, s => s, "Toggle a desktop widget or interruption setting");
  if (!chosen) return;
  const idx = options.indexOf(chosen);
  if (idx === WIDGET_KINDS.length) {
    prefs = saveWidgetPreferences({ enabledWidgets: prefs.enabledWidgets, notifyBlockers: !prefs.notifyBlockers }, io.env);
  } else {
    const kind = WIDGET_KINDS[idx];
    const next = prefs.enabledWidgets.includes(kind)
      ? prefs.enabledWidgets.filter(k => k !== kind)
      : [...prefs.enabledWidgets, kind];
    prefs = saveWidgetPreferences({ enabledWidgets: next, notifyBlockers: prefs.notifyBlockers }, io.env);
  }
  io.out(`Saved widgets: ${prefs.enabledWidgets.length ? prefs.enabledWidgets.join(", ") : "none"} · Blocker alerts: ${prefs.notifyBlockers ? "on" : "muted"}`);
}

// Automatic recognition links a repository on its first session. Turning it
// on takes a person at a terminal; turning it off is allowed from anywhere.
async function runRecognition(rest: string[], io: DesktopIo): Promise<boolean> {
  const refusal = evalHomeRefusal(io.env);
  if (refusal) throw new Error(refusal);
  const [mode, ...extra] = rest;
  if (extra.length || (mode !== undefined && mode !== "on" && mode !== "off")) {
    throw new Error("Usage: mindgraph-mcp desktop recognition [on|off]");
  }
  const loaded = loadConsentStore(io.env);
  if (loaded.status !== "ok" && loaded.status !== "missing") throw new Error(`Cannot read MindGraph project settings (${loaded.status}).`);
  const enabled = loaded.store?.autoRecognize === true;
  const linked = (loaded.store?.roots ?? []).filter(r => r.consented_with?.command === AUTO_LINK_COMMAND).length;
  if (mode === undefined) {
    io.out(`Automatic recognition is ${enabled ? "on" : "off"}. ${linked} ${linked === 1 ? "repository" : "repositories"} linked automatically.`);
    return enabled;
  }
  if (mode === "off") {
    if (enabled) writeConsent(store => { delete store.autoRecognize; }, { env: io.env });
    // The hooks recognise nothing more once recognition is off.
    clearRecognitions(io.env);
    io.out(`Automatic recognition is off. ${linked ? `${linked} linked ${linked === 1 ? "repository stays" : "repositories stay"} on; turn one off with mindgraph-mcp off <path>.` : "No repository was linked automatically."}`);
    return false;
  }
  humanSetup(io);
  if (enabled) { io.out("Automatic recognition is already on."); return true; }
  io.out("With automatic recognition on, opening a selected coding application in a Git repository links that repository to a MindGraph project Space.");
  io.out("For each new repository, its origin (host/owner/name, without credentials or local paths) is sent to your MindGraph server. Repositories without an origin and plain folders are not linked.");
  io.out("Keep a repository out with mindgraph-mcp off <path>. Pause everything with MINDGRAPH_HOOKS=off.");
  if ((await io.ask("Turn on automatic recognition on this desktop? [y/N] ")).trim().toLowerCase() !== "y") return false;
  writeConsent(store => { store.autoRecognize = true; }, { env: io.env });
  io.out("Automatic recognition is on from the next session.");
  return true;
}

// Trees and origins that automatic recognition never looks up. A repository
// that is already linked is turned off with `mindgraph-mcp off`.
async function runExclusion(action: "exclude" | "include", rest: string[], io: DesktopIo): Promise<void> {
  const refusal = evalHomeRefusal(io.env);
  if (refusal) throw new Error(refusal);
  const cwd = io.cwd || process.cwd();
  const hasExtendedFlags = rest.some(arg => ["--json", "--list", "--dir", "--remove-dir", "--remove-remote"].includes(arg));
  if (action === "exclude" && hasExtendedFlags) {
    let asJson = false;
    let mutated = false;
    for (let i = 0; i < rest.length; i += 1) {
      const flag = rest[i];
      if (flag === "--json") {
        asJson = true;
      } else if (flag === "--list") {
        // Print current exclusions below.
      } else if (flag === "--dir" || flag === "--remove-dir") {
        const value = rest[++i];
        if (!value) throw new Error(`${flag} requires a directory path.`);
        const resolved = path.resolve(cwd, value);
        if (flag === "--dir") addExcludedDirectory(resolved, io.env);
        else removeExcludedDirectory(resolved, io.env);
        mutated = true;
      } else if (flag === "--remote" || flag === "--remove-remote") {
        const value = rest[++i];
        if (!value) throw new Error(`${flag} requires a git remote URL or host/org/repo.`);
        if (flag === "--remote") addExcludedRemote(value, io.env);
        else removeExcludedRemote(value, io.env);
        mutated = true;
      } else {
        throw new Error("Usage: mindgraph-mcp desktop exclude [path | --remote <origin>] [--list] [--dir <path>] [--remove-dir <path>] [--remove-remote <origin>] [--json]");
      }
    }
    if (mutated) clearRuntimeConsentCache();
    const now = loadDesktopExclusions(io.env);
    if (asJson) {
      io.out(JSON.stringify(now));
    } else {
      io.out(printable(`Excluded folders: ${now.excludedDirectories.map(displayPath).join(", ") || "none"}`));
      io.out(printable(`Excluded origins: ${now.excludedRemotes.join(", ") || "none"}`));
    }
    return;
  }
  const usage = `Usage: mindgraph-mcp desktop ${action} [path | --remote <origin>]`;
  const add = action === "exclude";
  if (rest[0] === "--remote") {
    if (rest.length !== 2) throw new Error(usage);
    if (add) addExcludedRemote(rest[1], io.env);
    else removeExcludedRemote(rest[1], io.env);
    clearRuntimeConsentCache();
  } else {
    if (rest.length > 1 || rest[0]?.startsWith("-")) throw new Error(usage);
    const target = path.resolve(cwd, rest[0] ?? ".");
    if (add) {
      if (!fs.statSync(target, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`No such directory: ${target}`);
      addExcludedDirectory(target, io.env);
      clearRuntimeConsentCache();
      const decision = sessionConsent(target, io.env);
      if (decision.state === "on") io.out(printable(`${displayPath(decision.root)} is already linked and stays on. Turn it off with mindgraph-mcp off ${displayPath(decision.root)}`));
    } else {
      removeExcludedDirectory(target, io.env);
      clearRuntimeConsentCache();
    }
  }
  const now = loadDesktopExclusions(io.env);
  io.out(printable(`Excluded folders: ${now.excludedDirectories.map(displayPath).join(", ") || "none"}`));
  io.out(printable(`Excluded origins: ${now.excludedRemotes.join(", ") || "none"}`));
}

// Private folders: list and change the folders and repositories MindGraph
// never records or looks up. Opened from the menu, so it never acts on the
// folder the terminal happens to start in.
async function privateFolders(io: DesktopIo): Promise<void> {
  humanSetup(io);
  const show = () => {
    const now = loadDesktopExclusions(io.env);
    io.out(printable(`Private folders: ${now.excludedDirectories.map(displayPath).join(", ") || "none"}`));
    io.out(printable(`Private repositories: ${now.excludedRemotes.join(", ") || "none"}`));
    return now;
  };
  io.out("MindGraph never records or looks up anything in these folders and repositories.");
  const now = show();
  const options = ["Keep a folder private", "Keep a repository private (by its Git remote)"];
  const listed = [...now.excludedDirectories.map(d => ({ kind: "dir" as const, value: d })),
    ...now.excludedRemotes.map(r => ({ kind: "remote" as const, value: r }))];
  if (listed.length) options.push("Stop keeping one private");
  const choice = await pick(io, options, s => s, "What would you like to do?");
  if (!choice) return;
  if (choice === options[0]) {
    const input = (await io.ask("Folder path (Enter to cancel): ")).trim();
    if (!input) return;
    const target = path.resolve(input.startsWith("~/") ? path.join(os.homedir(), input.slice(2)) : input);
    if (!fs.statSync(target, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`No such folder: ${target}`);
    addExcludedDirectory(target, io.env);
  } else if (choice === options[1]) {
    const input = (await io.ask("Git remote URL or host/org/repo (Enter to cancel): ")).trim();
    if (!input) return;
    addExcludedRemote(input, io.env);
  } else {
    const item = await pick(io, listed, i => i.kind === "dir" ? displayPath(i.value) : i.value, "Which one?");
    if (!item) return;
    if (item.kind === "dir") removeExcludedDirectory(item.value, io.env);
    else removeExcludedRemote(item.value, io.env);
  }
  clearRuntimeConsentCache();
  show();
}

// First run: connect once, choose the coding applications, and turn on
// automatic recognition. No project or Space is chosen here.
async function welcome(io: DesktopIo): Promise<void> {
  humanSetup(io);
  // A sign-in that could not be renewed leads into a new one, not an error.
  const resolved = await resolveDesktopCredentials(io.env);
  let saved: Connection = connectionFrom(resolved);
  if (!resolved.problem && (saved.apiKey || isLoopbackUrl(saved.baseUrl))) {
    io.out(printable(`Connected to ${new URL(saved.baseUrl).host}.`));
  } else {
    const next = await setupConnection(io, saved, resolved.problem ? { signInAgain: resolved.problem } : {});
    if (!next) return;
    saved = next;
  }
  // The app choice may stay open past the token's hour.
  saved = withLiveToken(saved, io.env);
  await firstRunDesktopEntries(io, true);
  // Session hooks never renew the sign-in themselves: the shell service
  // does, so it runs from here on. No question is asked.
  ensureShellService(io);
  const selection = await selectCodingApps(io);
  if (!selection) return;
  if (!selection.length) {
    await configureSelectedAgents(io, saved, undefined, selection);
    return;
  }
  const recognizing = await runRecognition(["on"], io);
  const initialIo = io;
  const expected = saved;
  const result = await configureSelectedAgents({ ...io, checkConnection: () => checkConnection(initialIo, expected) }, saved, undefined, selection);
  const ready = result.configured.join(" and ") || "no application";
  io.out(recognizing
    ? `Setup finished for ${ready}. Open it in any Git repository and MindGraph links that repository on its own.`
    : `Setup finished for ${ready}. Automatic recognition is off, so link each repository with mindgraph-mcp on.`);
}

export const SHELL_SERVICE_MASKED_TEXT =
  "MindGraph's bar service is turned off on this machine; run systemctl --user unmask mindgraph-shell.service to turn it back on.";

/**
 * Turn on `mindgraph-shell.service` for this user when it is installed and
 * not running: it renews the sign-in ahead of expiry, which the hooks rely
 * on, and keeps the bar current. A masked unit is the person's choice and is
 * only reported. Without systemd, or without the unit (an npm install),
 * nothing is said. An evaluation run never starts a service.
 */
export function ensureShellService(io: DesktopIo): void {
  if (evalAppConfigRefusal("Omarchy", io.env)) return;
  const service = serviceReport(io.env);
  if (!service.checked || service.loadState === "not-found") return;
  if (service.loadState === "masked" || service.unitFileState === "masked" || service.unitFileState === "masked-runtime") {
    io.out(SHELL_SERVICE_MASKED_TEXT);
    return;
  }
  if (service.activeState === "active" || service.activeState === "activating" || service.activeState === "reloading") return;
  const result = spawnSync("systemctl", ["--user", "enable", "--now", "mindgraph-shell.service"], {
    env: io.env, encoding: "utf8", timeout: 15000,
  });
  if (result.status === 0) {
    io.out("Turned on MindGraph's bar service. It keeps your sign-in current for session hooks.");
  } else {
    const detail = `${result.stderr ?? ""}`.trim().split(/\r?\n/).filter(Boolean).at(-1);
    io.out(printable(`MindGraph's bar service could not be turned on${detail ? ` (${detail})` : ""}; session hooks will skip until it runs. Turn it on with systemctl --user enable --now mindgraph-shell.service`));
  }
}

/** `~/.config` for the Omarchy menu and plugins, from the given environment. */
function desktopConfigHome(env: NodeJS.ProcessEnv): string {
  return env.XDG_CONFIG_HOME || path.join(env.HOME || os.homedir(), ".config");
}

function desktopHome(env: NodeJS.ProcessEnv): string {
  return env.HOME || os.homedir();
}

function runtimeRecordPath(io: DesktopIo, name: string): string {
  return path.join(mindgraphRuntimeDir(io.env), `${name}-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
}

function writeRuntimeRecord(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(data, null, 2)}\n`, { flag: "wx", mode: 0o600 });
  fs.renameSync(temp, file);
}

/** Refresh the session hooks of each reconciled app account that already
 * has MindGraph's hook entries; returns the number of problems. An account
 * without them (never installed, or removed with uninstall-hooks) is left
 * as it is: only setup, which asks, adds hooks. The connection settings are
 * the stored ones. */
function reconcileHooks(io: DesktopIo, allTargets: HookTarget[], dryRun: boolean, say: (line: string) => void): number {
  const label = { claude: "Claude Code", codex: "Codex" } as const;
  const targets: HookTarget[] = [];
  for (const target of allTargets) {
    const harness = target.app === "claude" ? "claude-code" : "codex";
    // An unreadable file goes on to install-hooks, which reports the problem.
    const found = inspectUserHooks(harness, target.env, false);
    if (found.owned > 0 || found.error) targets.push(target);
    else say(`The ${label[target.app]} session hooks are not installed (${target.where}) and were left that way; desktop setup offers them.`);
  }
  if (!targets.length) return 0;
  if (dryRun) {
    for (const target of targets) say(`Would install the ${label[target.app]} session hooks (${target.where}).`);
    return 0;
  }
  const creds = resolveDesktopCredentialsSync(io.env);
  // The source goes along so a browser sign-in's token is never stored as a key.
  const saved = connectionFrom(creds);
  let problems = 0;
  let codexChanged = false;
  for (const target of targets) {
    const harness = target.app === "claude" ? "claude-code" : "codex";
    const outcome = installHooksWith(target.desired, harness, target.env, saved, io.cwd || process.cwd());
    if (outcome.problem) {
      problems += 1;
      say(`Needs attention: the ${label[target.app]} session hooks were not installed (${outcome.problem}).`);
    } else {
      say(outcome.changed
        ? `Installed the ${label[target.app]} session hooks (${target.where}).`
        : `The ${label[target.app]} session hooks are current (${target.where}).`);
      if (target.app === "codex" && outcome.changed) codexChanged = true;
    }
  }
  if (codexChanged) say(CODEX_REVIEW_TEXT);
  return problems;
}

const RECONCILE_USAGE = "Usage: mindgraph-mcp desktop reconcile [--dry-run] [--restore-registrations <backup file>]";

/**
 * `desktop reconcile [--dry-run] [--restore-registrations <backup>]`:
 * non-interactive. Moves every MindGraph app registration to this install
 * (never adds an app, never touches another tool's entry), removes automatic
 * links into an agent's own Space, and brings the Omarchy menu block and an
 * unedited bar widget up to date. Prints every change; throws (exit 1) when
 * anything needed attention. `--dry-run` writes nothing.
 */
async function runReconcile(rest: string[], io: DesktopIo): Promise<void> {
  const refusal = evalHomeRefusal(io.env);
  if (refusal) throw new Error(refusal);
  let dryRun = false;
  let restoreFrom: string | undefined;
  for (let i = 0; i < rest.length; i += 1) {
    if (rest[i] === "--dry-run" && !dryRun) dryRun = true;
    else if (rest[i] === "--restore-registrations" && restoreFrom === undefined && rest[i + 1] && !rest[i + 1].startsWith("-")) restoreFrom = rest[++i];
    else if (rest[i] === "--dev-command") throw new Error("reconcile never registers a development build. Use mindgraph-mcp desktop setup --dev-command <cli.js> at a terminal.");
    else throw new Error(RECONCILE_USAGE);
  }
  const prefix = dryRun ? "[dry run] " : "";
  const say = (line: string) => io.out(printable(`${prefix}${line}`));
  let problems = 0;
  const report = (outcomes: RegistrationOutcome[]) => {
    for (const outcome of outcomes) {
      if (isProblem(outcome)) problems += 1;
      say(`${isProblem(outcome) ? "Needs attention: " : ""}${outcome.message}`);
    }
  };

  if (restoreFrom !== undefined) {
    const file = path.resolve(io.cwd || process.cwd(), restoreFrom);
    const { outcomes, backup } = restoreRegistrations(file, io.env, { dryRun, cwd: io.cwd || process.cwd() });
    report(outcomes);
    if (backup.used) say(`Saved the entries it replaced in ${backup.file}.`);
  } else {
    const { outcomes, backup, hookTargets } = reconcileRegistrations(io.env, { dryRun, agentCommand: io.agentCommand, cwd: io.cwd || process.cwd() });
    report(outcomes);
    if (backup.used) say(`Saved the previous entries in ${backup.file}. Undo with: mindgraph-mcp desktop reconcile --restore-registrations ${backup.file}`);

    // Automatic links into an agent's own Space (repository-space.ts).
    const loaded = loadConsentStore(io.env);
    const voidLinks = (loaded.store?.roots ?? []).filter(isVoidAgentLink);
    if (voidLinks.length) {
      const names = voidLinks.map(root => displayPath(root.root)).join(", ");
      if (dryRun) {
        say(`Would remove ${voidLinks.length} automatic link${voidLinks.length === 1 ? "" : "s"} into an agent's own Space: ${names}.`);
      } else {
        let removed: ConsentRoot[] = [];
        const file = runtimeRecordPath(io, "removed-links");
        writeConsent(store => { removed = removeVoidAgentLinks(store); }, { env: io.env });
        if (removed.length) {
          writeRuntimeRecord(file, { v: 1, removedAt: new Date().toISOString(), roots: removed });
          say(`Removed ${removed.length} automatic link${removed.length === 1 ? "" : "s"} into an agent's own Space (${names}); recorded in ${file}.`);
        }
      }
    }

    const status = desktopConnectionStatus(io.env, CLOUD_API);
    // Session hooks, under any sign-in, are refreshed with each account's
    // binary in every Claude Code and Codex account MindGraph is registered
    // in and that already has them.
    problems += reconcileHooks(io, hookTargets, dryRun, say);

    const omarchyRefusal = evalAppConfigRefusal("Omarchy", io.env);
    if (omarchyRefusal) {
      say(`The Omarchy menu and bar widget were skipped: ${omarchyRefusal}`);
    } else {
      const configHome = desktopConfigHome(io.env);
      try {
        if (hasMenuBlock(configHome)) {
          const result = updateMenu(true, configHome, { connected: status.connected, dryRun });
          say(result === "Menu already installed." ? "The Omarchy menu is current." : result);
        }
      } catch (error) {
        problems += 1;
        say(`Needs attention: ${error instanceof Error ? error.message : String(error)}`);
      }
      try {
        const bar = refreshPackagedBarPlugin({ home: desktopHome(io.env), dryRun });
        if (bar.result !== "not_installed") say(bar.message);
        // An edited widget is the person's: reported, not counted as a failure.
      } catch (error) {
        problems += 1;
        say(`Needs attention: the bar widget was not updated (${error instanceof Error ? error.message : String(error)}).`);
      }
    }
  }
  if (dryRun) say("Nothing was changed.");
  if (problems) throw new Error(`Reconcile finished with ${problems} item${problems === 1 ? "" : "s"} that need${problems === 1 ? "s" : ""} attention (above).`);
}

interface ServiceReport {
  checked: boolean;
  execStart: string | null;
  loadState: string | null;
  unitFileState: string | null;
  activeState: string | null;
  build: string | null;
}

/** The shell service as systemd reports it; read-only. */
function serviceReport(env: NodeJS.ProcessEnv): ServiceReport {
  const result = spawnSync("systemctl", ["--user", "show", "mindgraph-shell.service", "--property=ExecStart,LoadState,UnitFileState,ActiveState"], {
    env, encoding: "utf8", timeout: 5000,
  });
  if (result.status !== 0 || typeof result.stdout !== "string") {
    return { checked: false, execStart: null, loadState: null, unitFileState: null, activeState: null, build: null };
  }
  const value = (key: string): string | null => {
    const line = result.stdout.split(/\r?\n/).find(l => l.startsWith(`${key}=`));
    const found = line?.slice(key.length + 1).trim();
    return found ? found : null;
  };
  const rawExec = value("ExecStart");
  const argv = rawExec ? (/argv\[\]=([^;]*)/.exec(rawExec)?.[1].trim() ?? rawExec) : null;
  const words = argv ? argv.split(/\s+/) : [];
  return {
    checked: true,
    execStart: argv,
    loadState: value("LoadState"),
    unitFileState: value("UnitFileState"),
    activeState: value("ActiveState"),
    build: words.length ? registrationBuild({ command: words[0], args: words.slice(1) }) ?? null : null,
  };
}

type SignInState = "connected" | "needs_sign_in" | "unreachable" | "signed_out";

/** What the shell service said about session presence: `unstated` when it
 * answered without saying, as a release from before this report does; null
 * when no service answered. */
type ServicePresence = ShellPresenceStatus | "unstated" | null;

/** The local sign-in state; the running shell service's view when it
 * answers on its socket, with what it says about session presence. No
 * network call. */
async function signInReport(env: NodeJS.ProcessEnv): Promise<{ state: SignInState; authMode: string | null; checkedByService: boolean; presence: ServicePresence }> {
  const status = desktopConnectionStatus(env, CLOUD_API);
  if (!status.connected) return { state: "signed_out", authMode: null, checkedByService: false, presence: null };
  // Recorded by whichever process the token endpoint refused.
  if (status.needsSignIn) return { state: "needs_sign_in", authMode: status.authMode, checkedByService: false, presence: null };
  let presence: ServicePresence = null;
  try {
    const res = await queryShellDaemon(shellSocketPath(env), { id: "doctor", method: "get_summary" }, 800);
    presence = "unstated";
    const summary = res.ok ? (res.result as { state?: unknown; presence?: ShellPresenceStatus } | undefined) : undefined;
    const state = summary?.state;
    if (isBarState(state)) {
      const mapped: SignInState = state === "needs_sign_in" ? "needs_sign_in" : state === "offline" ? "unreachable" : state === "signed_out" ? "signed_out" : "connected";
      const said = summary?.presence;
      if (said && (said.state === "published" || said.state === "held")) presence = said;
      return { state: mapped, authMode: status.authMode, checkedByService: true, presence };
    }
  } catch {
    // The service is not running: report the stored sign-in.
  }
  return { state: "connected", authMode: status.authMode, checkedByService: false, presence };
}

interface PresenceReport {
  state: "published" | "held" | "unknown" | "not_running";
  reason: ShellPresenceHoldReason | "signed_out" | null;
  text: string;
}

/** What `desktop status` and `desktop doctor` say about session presence:
 * the running shell service's own answer, else why nothing is sent, or that
 * the service did not say. */
function presenceReport(signIn: { state: SignInState; presence: ServicePresence }): PresenceReport {
  const said = signIn.presence;
  if (said && said !== "unstated") return { state: said.state, reason: said.reason, text: presenceStatusText(said) };
  if (signIn.state === "signed_out") {
    return { state: "held", reason: "signed_out", text: "Session presence: not sent while MindGraph is signed out" };
  }
  if (signIn.state === "needs_sign_in") {
    return { state: "held", reason: "needs_sign_in", text: presenceStatusText({ state: "held", reason: "needs_sign_in", confirmedAt: null }) };
  }
  // Some earlier releases held presence and some sent it, so neither is claimed.
  if (said === "unstated") return { state: "unknown", reason: null, text: PRESENCE_UNSTATED_TEXT };
  return { state: "not_running", reason: null, text: PRESENCE_SERVICE_STOPPED_TEXT };
}

/** How MindGraph treats a session started in this folder. */
export interface FolderReport {
  path: string;
  state: ConsentDecision["state"];
  /** `organization`: outside every repository, so a session here works at
   * organization level and a call that names a repository folder is decided
   * for that repository. */
  level: "repository" | "organization" | "off";
  root: string | null;
  spaceUid: string | null;
}

/** Local reads only: explicit consent, then the recognition file the hooks
 * use. Nothing is sent and nothing is written. */
export async function folderReport(cwd: string, env: NodeJS.ProcessEnv): Promise<FolderReport> {
  let decision: ConsentDecision = sessionConsent(cwd, env);
  if (worksAtOrganizationLevel(decision, cwd, env)) {
    return { path: cwd, state: decision.state, level: "organization", root: null, spaceUid: null };
  }
  if (decision.state !== "on" && decision.inRepository === true) {
    try {
      const recognized = await resolveRuntimeConsent(cwd, { env, local: true, refresh: "never" });
      if (recognized.state === "on") decision = recognized;
    } catch {
      // Not recognised.
    }
  }
  return {
    path: cwd,
    state: decision.state,
    level: decision.state === "on" ? "repository" : "off",
    root: decision.root ?? null,
    spaceUid: decision.state === "on" ? decision.space_uid : null,
  };
}

export const ORGANIZATION_FOLDER_TEXT =
  "not in a repository · MindGraph works at organization level here; a call that names a repository folder works for that repository";

export function folderLine(folder: FolderReport): string {
  if (folder.level === "organization") return `This folder: ${ORGANIZATION_FOLDER_TEXT}`;
  return `This folder: ${folder.state === "on" ? `on${folder.spaceUid ? ` · ${folder.spaceUid}` : ""}` : folder.state}`;
}

/**
 * `desktop doctor [--json]`: read-only. Per app, whether MindGraph's entry is
 * present and this install's, whether its target exists, and its build; the
 * shell service; the sign-in; this folder's link. No network call and no
 * write.
 */
async function runDoctor(rest: string[], io: DesktopIo): Promise<void> {
  if (rest.some(arg => arg !== "--json") || rest.length > 1) throw new Error("Usage: mindgraph-mcp desktop doctor [--json]");
  const refusal = evalHomeRefusal(io.env);
  if (refusal) throw new Error(refusal);
  const cwd = io.cwd || process.cwd();
  const apps = doctorApps(io.env, cwd, io.agentCommand);
  const service = serviceReport(io.env);
  const { presence: servicePresence, ...signIn } = await signInReport(io.env);
  const presence = presenceReport({ state: signIn.state, presence: servicePresence });
  const folder = await folderReport(cwd, io.env);
  const expectPackaged = apps.canonical === PACKAGED_HOOK_BIN;
  const hooks = (["claude-code", "codex"] as const).map(harness => inspectUserHooks(harness, io.env, expectPackaged));
  // Under a browser sign-in the hooks rely on the service to renew the
  // sign-in: without it they skip.
  // needs_sign_in is reported without asking the service, so it says nothing
  // about whether the service runs.
  const hooksSkip = signIn.authMode === "device_grant" && signIn.state !== "signed_out" && signIn.state !== "needs_sign_in" && !signIn.checkedByService;
  const report = {
    v: 1,
    build: BUILD_ID,
    register: { command: apps.canonical, error: apps.canonicalError },
    apps: apps.apps,
    service: { ...service, hooksSkip },
    signIn,
    cwd: folder,
    hooks,
    runner: { build: installedHookRunnerVersion() ?? null },
    recognition: { entries: loadRecognitionEntries(io.env).length },
    presence: presence.state,
    presenceReason: presence.reason,
  };
  if (rest[0] === "--json") {
    io.out(JSON.stringify(report));
    return;
  }
  const appLine = (entry: DoctorAppEntry): string => {
    const label = { claude: "Claude Code", codex: "Codex", agy: "Antigravity", opencode: "OpenCode" }[entry.app];
    if (!entry.present) return `${label} (${entry.where}): not registered`;
    const state = entry.canonical ? "this install" : "not this install";
    return `${label} (${entry.where}): ${[entry.command, ...entry.args].join(" ")} · ${state}${entry.build ? ` · build ${entry.build}` : ""}`;
  };
  io.out(`MindGraph ${BUILD_ID}`);
  io.out(apps.canonical ? `Apps should run: ${apps.canonical} desktop-agent <app>` : `Apps should run: unknown (${apps.canonicalError ?? "no command"})`);
  for (const entry of apps.apps) {
    io.out(printable(appLine(entry)));
    for (const issue of entry.issues) io.out(printable(`  ${issue.level}: ${issue.text}`));
  }
  io.out(service.checked
    ? printable(`Shell service: ${service.execStart ?? "no ExecStart"} · ${service.unitFileState ?? "unknown"} · ${service.activeState ?? "unknown"}${service.build ? ` · build ${service.build}` : ""}`)
    : "Shell service: could not be checked (systemctl --user unavailable)");
  if (hooksSkip) io.out(SERVICE_STOPPED_TEXT);
  const signInText = { connected: "connected", needs_sign_in: "needs sign-in", unreachable: "unreachable", signed_out: "signed out" }[signIn.state];
  io.out(`Sign-in: ${signInText}${signIn.authMode ? ` (${signIn.authMode})` : ""}${signIn.state === "connected" && !signIn.checkedByService ? " (stored; not checked live)" : ""}`);
  io.out(printable(folderLine(folder)));
  for (const entry of hooks) {
    const label = entry.harness === "codex" ? "Codex" : "Claude Code";
    if (entry.error) { io.out(printable(`Session hooks (${label}): unreadable (${entry.error})`)); continue; }
    if (!entry.owned) { io.out(`Session hooks (${label}): not installed`); continue; }
    const review = entry.codexReview ? ` · reviewed in Codex ${entry.codexReview.reviewed} of ${entry.owned}, enabled ${entry.codexReview.enabled}` : "";
    io.out(`Session hooks (${label}): ${entry.owned} · ${entry.form} · ${entry.canonical ? "this install" : "not this install"}${review}`);
  }
  io.out(`Hook runner: ${report.runner.build ? `build ${report.runner.build}` : "none"}`);
  io.out(`Recognised repositories for hooks: ${report.recognition.entries}`);
  io.out(presence.text);
}

/** `desktop setup --dev-command <absolute cli.js>`: only at a terminal. */
function devCommandFrom(rest: string[], io: DesktopIo): string | undefined {
  if (!rest.length) return undefined;
  if (rest.length !== 2 || rest[0] !== "--dev-command") throw new Error("Usage: mindgraph-mcp desktop setup [--dev-command <absolute path to dist/cli.js>]");
  if (!io.stdin.isTTY || !io.stdout.isTTY) {
    throw new Error("--dev-command works only in an interactive desktop setup at a terminal. Nothing was changed.");
  }
  const file = rest[1];
  if (!path.isAbsolute(file) || path.basename(file) !== "cli.js" || !fs.statSync(file, { throwIfNoEntry: false })?.isFile()) {
    throw new Error("--dev-command needs the absolute path of a built dist/cli.js.");
  }
  return file;
}

/** First run on an Omarchy desktop: add the menu block when there is none,
 * and offer the bar widget once. Never in an evaluation run, never on a
 * desktop without Omarchy's configuration. */
export async function firstRunDesktopEntries(io: DesktopIo, connected: boolean): Promise<void> {
  if (evalAppConfigRefusal("Omarchy", io.env)) return;
  const configHome = desktopConfigHome(io.env);
  if (!fs.existsSync(path.join(configHome, "omarchy"))) return;
  try {
    if (!hasMenuBlock(configHome)) io.out(printable(updateMenu(true, configHome, { connected })));
  } catch (error) {
    io.out(printable(`The Omarchy menu entries were not added: ${error instanceof Error ? error.message : String(error)}`));
  }
  const home = desktopHome(io.env);
  const offered = path.join(mindgraphRuntimeDir(io.env), "bar-widget-offered");
  if (fs.existsSync(path.join(omarchyPluginsDir(home), BAR_PLUGIN_ID)) || fs.existsSync(offered)) return;
  fs.mkdirSync(path.dirname(offered), { recursive: true, mode: 0o700 });
  fs.writeFileSync(offered, `${new Date().toISOString()}\n`, { mode: 0o600 });
  if ((await io.ask("Add the MindGraph status widget to the Omarchy bar? [y/N] ")).trim().toLowerCase() !== "y") {
    io.out("Add it later with: mindgraph-mcp desktop install-bar");
    return;
  }
  try {
    io.out(printable(installBarPlugin({ home })));
  } catch (error) {
    io.out(printable(`The bar widget was not added: ${error instanceof Error ? error.message : String(error)}`));
  }
}

export async function runDesktop(args: string[], io: DesktopIo): Promise<void> {
  const [action, ...rest] = args;
  const validActions = ["install-menu", "uninstall-menu", "install-bar", "uninstall-bar", "private", "setup", "remember", "recall", "resume", "disconnect", "status", "dashboard", "widgets", "shell-daemon", "shell-cadence", "bar-status", "recognition", "welcome", "exclude", "include", "reconcile", "doctor"];
  // bar-status also takes --panel, which the bar sends while its panel is open.
  const statusFlags = action === "bar-status" ? ["--json", "--panel"] : ["--json"];
  const validStatusArgs = (action === "status" || action === "bar-status") &&
    rest.every(arg => statusFlags.includes(arg)) && new Set(rest).size === rest.length;
  const allowsRest = action === "status" || action === "bar-status" || action === "widgets" || action === "shell-cadence" || action === "recognition" || action === "exclude" || action === "include" ||
    action === "reconcile" || action === "doctor" || action === "setup";
  if (!validActions.includes(action) || (!allowsRest && rest.length !== 0) || ((action === "status" || action === "bar-status") && !validStatusArgs)) {
    throw new Error("Usage: mindgraph-mcp desktop install-menu|uninstall-menu|install-bar|uninstall-bar|setup|remember|recall|resume|disconnect|status [--json]|bar-status [--json] [--panel]|dashboard|widgets|shell-daemon|shell-cadence [normal|slow]|welcome|recognition [on|off]|exclude|include [path | --remote <origin>]|reconcile [--dry-run] [--restore-registrations <backup>]|doctor [--json]");
  }
  if (action === "reconcile") return runReconcile(rest, io);
  if (action === "doctor") return runDoctor(rest, io);
  if (action === "setup") {
    const devCommand = devCommandFrom(rest, io);
    if (devCommand) {
      io.out(printable(`Using the development build ${devCommand} for this setup (--dev-command). The apps you configure will run it until setup runs again without it.`));
      io = { ...io, agentCommand: { ...io.agentCommand, devCommand } };
    }
  }
  if (action === "recognition") { await runRecognition(rest, io); return; }
  if (action === "exclude" || action === "include") return runExclusion(action, rest, io);
  if (action === "private") return privateFolders(io);
  if (action === "bar-status") {
    const refusal = evalHomeRefusal(io.env);
    if (refusal) throw new Error(refusal);
    const status = desktopConnectionStatus(io.env, CLOUD_API);
    let blockers: BlockerSummary[] = [];
    let decisions: BarDecisionInput[] = [];
    let lanes: BarLaneInput[] = [];
    let feedUnsupported = false;
    let activeProject: string | undefined;
    let state: BarState | undefined;
    let syncedAt: string | null = null;
    let decisionsCount: number | undefined;
    let lanesCount: number | undefined;
    let serviceStopped = false;
    if (status.connected) {
      try {
        const request = rest.includes("--panel")
          ? { id: "bar", method: "get_summary", params: { panel: "open" } }
          : { id: "bar", method: "get_summary" };
        const res = await queryShellDaemon(shellSocketPath(io.env), request, 800);
        if (res.ok && res.result && typeof res.result === "object") {
          const result = res.result as { feed?: unknown; state?: unknown; syncedAt?: unknown; counts?: Record<string, unknown> };
          feedUnsupported = result.feed === "unsupported";
          if (isBarState(result.state)) state = result.state;
          if (typeof result.syncedAt === "string") syncedAt = result.syncedAt;
          // Counts cover the whole snapshot, whichever widgets are shown.
          const count = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value : undefined;
          decisionsCount = count(result.counts?.decisions);
          lanesCount = count(result.counts?.lanes);
          const reported = (res.result as { activeProject?: { name?: unknown } | null }).activeProject;
          if (reported && typeof reported.name === "string" && reported.name.trim()) {
            activeProject = reported.name.trim();
          }
          const widgets = (res.result as { widgets?: Record<string, unknown> }).widgets;
          if (widgets && typeof widgets === "object") {
            const rows = (value: unknown) => Array.isArray(value)
              ? value.filter((row): row is Record<string, unknown> => typeof row === "object" && row !== null)
              : [];
            blockers = rows(widgets.blockers) as unknown as BlockerSummary[];
            decisions = rows(widgets.decisions) as unknown as BarDecisionInput[];
            lanes = rows(widgets.lanes) as unknown as BarLaneInput[];
          }
        }
      } catch {
        // Daemon not running yet: still report connected idle bar status with zero network I/O.
        // Under a browser sign-in the hooks rely on it, so the bar says so.
        serviceStopped = status.authMode === "device_grant";
      }
    }
    const onCloud = status.connected && (status.authMode === "device_grant" || isCloudApiUrl(status.baseUrl));
    const bar = formatBarStatus({
      connected: status.connected,
      ...(state ? { state } : {}),
      syncedAt,
      blockers,
      decisions,
      lanes,
      ...(decisionsCount !== undefined ? { decisionsCount } : {}),
      lanesCount: lanesCount ?? lanes.length,
      feedUnsupported,
      ...(onCloud ? { dashboardUrl: status.dashboardUrl || "https://mindgraph.cloud" } : {}),
      ...(activeProject ? { activeProject } : {}),
      ...(status.connected ? barServer(status.authMode, status.baseUrl) : {}),
      ...(serviceStopped ? { serviceStopped } : {}),
    });
    io.out(rest.includes("--json") ? JSON.stringify(bar) : bar.text);
    return;
  }
  if (action === "widgets") return runWidgets(rest, io);
  if (action === "shell-cadence") {
    const refusal = evalHomeRefusal(io.env);
    if (refusal) throw new Error(refusal);
    const [choice, ...extra] = rest;
    if (extra.length || (choice !== undefined && !SHELL_CADENCE_NAMES.includes(choice as ShellCadence))) {
      throw new Error("Usage: mindgraph-mcp desktop shell-cadence [normal|slow]");
    }
    // The running daemon reads the stored choice before each sync.
    io.out(describeShellCadence(choice ? saveShellCadence(choice as ShellCadence, io.env) : loadShellCadence(io.env)));
    return;
  }
  if (action === "shell-daemon") {
    const refusal = evalHomeRefusal(io.env);
    if (refusal) throw new Error(refusal);
    const ephemeral = rest.includes("--ephemeral");
    const socketFlagIdx = rest.indexOf("--socket");
    const socketPath =
      socketFlagIdx !== -1 && rest[socketFlagIdx + 1] ? rest[socketFlagIdx + 1] : undefined;
    let resolveExit: (() => void) | undefined;
    const daemon = createShellDaemon({
      env: io.env,
      ...(socketPath ? { socketPath } : {}),
      ephemeral,
      onEphemeralExit: () => resolveExit?.(),
    });
    await daemon.start();
    io.out(`MindGraph shell daemon listening on ${daemon.socketPath}`);
    const stopSync = ephemeral ? () => {} : startShellSync(daemon);
    await new Promise<void>(resolve => {
      resolveExit = resolve;
      const stop = () => { stopSync(); void daemon.stop().finally(resolve); };
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
    });
    return;
  }
  if (action === "status") {
    const refusal = evalHomeRefusal(io.env);
    if (refusal) throw new Error(refusal);
    const status = desktopConnectionStatus(io.env, CLOUD_API);
    const presence = status.connected ? presenceReport(await signInReport(io.env)) : undefined;
    const folder = status.connected ? await folderReport(io.cwd || process.cwd(), io.env) : undefined;
    if (rest[0] === "--json") {
      io.out(JSON.stringify({ ...status, build: BUILD_ID, ...(presence ? { presence: presence.state, presenceReason: presence.reason, folder } : {}) }));
    } else {
      io.out(status.connected ? `connected (${status.authMode})` : "signed_out");
      if (presence) io.out(presence.text);
      if (folder) io.out(printable(folderLine(folder)));
    }
    return;
  }
  if (action === "dashboard") {
    const refusal = evalHomeRefusal(io.env);
    if (refusal) throw new Error(refusal);
    const status = desktopConnectionStatus(io.env, CLOUD_API);
    if (!status.connected) {
      io.out("MindGraph is signed out. Connect MindGraph from the Omarchy menu first.");
      return;
    }
    if (status.authMode !== "device_grant" && !isCloudApiUrl(status.baseUrl)) {
      io.out(printable(`The dashboard is part of MindGraph Cloud. This desktop uses the server at ${hostOf(status.baseUrl)}.`));
      return;
    }
    const url = `${(status.dashboardUrl || "https://mindgraph.cloud").replace(/\/+$/, "")}/dashboard`;
    openBrowser(url);
    io.out(printable(url));
    return;
  }
  if (action.endsWith("-bar")) {
    const refusal = evalAppConfigRefusal("Omarchy", io.env);
    if (refusal) throw new Error(refusal);
    io.out(action === "install-bar" ? installBarPlugin() : uninstallBarPlugin());
    return;
  }
  if (action.endsWith("-menu")) {
    const refusal = evalAppConfigRefusal("Omarchy", io.env);
    if (refusal) throw new Error(refusal);
    io.out(updateMenu(action === "install-menu"));
    return;
  }
  if (!io.stdin.isTTY || !io.stdout.isTTY) throw new Error("Open a terminal for the desktop project picker.");
  const refusal = evalHomeRefusal(io.env);
  if (refusal) throw new Error(refusal);
  if (action === "disconnect") return disconnectDesktop(io);
  if (io.env.MINDGRAPH_HOOKS === "off") throw new Error("MindGraph is paused (MINDGRAPH_HOOKS=off).");
  if (action === "welcome") return welcome(io);
  const projects = listProjects(io);
  const hadDeviceAuth = Boolean(loadDeviceAuth(io.env));
  const resolvedCreds = await resolveDesktopCredentials(io.env);
  let saved: Connection = connectionFrom(resolvedCreds);
  const firstRun = (!projects.length && !hadDeviceAuth) || (!saved.apiKey && !isLoopbackUrl(saved.baseUrl));
  // A sign-in that could not be renewed: every menu action first offers a
  // new one instead of stopping with the refresh error.
  if (resolvedCreds.problem || firstRun || action === "setup") {
    const next = await setupConnection(io, saved, resolvedCreds.problem ? { signInAgain: resolvedCreds.problem } : {});
    if (!next) return;
    saved = next;
  }
  const initialIo = io;
  io = { ...io, checkConnection: () => checkConnection(initialIo, saved) };
  // The dialog may stay open past the token's hour: under a browser sign-in
  // every request reads the current token instead of the one read now.
  saved = withLiveToken(saved, io.env);
  const client = graphClient(saved, io.env);
  let repo: PinnedRepository | undefined;
  if (action === "setup" && (projects.length > 0 || hadDeviceAuth)) {
    const options = ["Link a project", "Configure coding applications", "Automatic reconnect", "Private folders", "Disconnect"];
    const choice = await pick(io, options, s => s, "Desktop settings");
    if (!choice) return;
    if (choice === options[4]) return disconnectDesktop(io);
    if (choice === options[3]) return privateFolders(io);
    if (choice === options[2]) return reconnectPreference(io);
    if (choice === options[1]) {
      let project: PinnedRepository | undefined;
      if (projects.length === 1) {
        project = projects[0];
      } else if (projects.length > 1) {
        project = await pick(io, projects, r => displayPath(r.root), "Use which checkout?");
        if (!project) return;
      }
      await configureSelectedAgents(io, saved, project);
      return;
    }
  }
  if (action === "setup" && !projects.length && !hadDeviceAuth) {
    await configureSelectedAgents(io, saved);
    if (loadDeviceAuth(io.env)) {
      // Recognition runs only with the setting on (mindgraph-mcp desktop recognition).
      io.out(loadConsentStore(io.env).store?.autoRecognize === true
        ? "Git repositories are recognized automatically when you open a configured coding app."
        : "Automatic recognition is off, so link each repository here or with mindgraph-mcp on. Turn it on: mindgraph-mcp desktop recognition on");
      if ((await io.ask("Link a local checkout now? [y/N] ")).trim().toLowerCase() !== "y") return;
    }
    repo = await linkProject(io, saved, client);
    if (!repo) return;
    checkProject(repo, io);
    await reconnectPreference(io);
    return;
  }
  if (!projects.length || action === "setup") {
    if (!projects.length && action !== "setup" && loadDeviceAuth(io.env)) {
      const current = await resolveRuntimeConsent(io.cwd || process.cwd(), { env: io.env });
      if (current.state === "on" && current.repo) repo = current.repo;
    }
    if (!repo) repo = await linkProject(io, saved, client);
  } else {
    const current = sessionConsent(io.cwd || process.cwd(), io.env);
    if (current.state === "on" && current.reason === "reconnected" && current.repo) projects.unshift(current.repo);
    const unique = projects.filter((p, i) => projects.findIndex(q => q.root === p.root) === i);
    repo = unique.length === 1 ? unique[0] : await pick(io, unique, r => displayPath(r.root), "Choose a project");
    if (repo && !repo.space_uid && action !== "resume") repo = await linkProject(io, saved, client, repo.root);
  }
  if (!repo) return;
  checkProject(repo, io);
  if (firstRun || action === "setup") {
    await reconnectPreference(io);
    try {
      await configureAgent(io, saved, repo);
    } catch (error) {
      io.out(printable(`Agent setup needs attention: ${error instanceof Error ? error.message : String(error)}`));
    }
  }
  io.out(printable(`${repo.repo_id} · ${new URL(saved.baseUrl).host} · ${saved.orgId || "default organization"}${repo.space_uid ? " · " + repo.space_uid : ""}`));
  switch (action) {
    case "remember": return remember(io, client, repo);
    case "recall": return recall(io, client, repo);
    case "resume": return resume(io, client, repo, saved.agentId);
  }
}
