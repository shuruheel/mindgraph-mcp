import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MindGraph } from "mindgraph";
import { browserDeviceSignIn } from "./browser-connect.js";
import { originProjectSpace } from "./checkout-recognition.js";
import { NO_REMOTE_TEXT } from "./consent-refusal.js";
import type { CheckboxItem } from "./terminal-select.js";
import type { AgentCommandOptions } from "./desktop-registration.js";
import { requireHumanTerminal } from "./agent-shell.js";
import { anchorRepository, type CodeClient } from "./code-tool.js";
import { repositoryIdentityKey } from "./codegraph.js";
import { consentFor, loadConsentStore, writeConsent, type PinnedRepository } from "./consent.js";
import { displayPath, runOn, type ConsentIo } from "./consent-cli.js";
import { nodeGit, planConsent, printable, remoteRepositoryId } from "./consent-plan.js";
import {
  changeStoredSignIn,
  clearDeviceAuth,
  getValidDesktopToken,
  normalizeBaseUrl,
  saveDeviceAuth,
  type DesktopCredentialProblem,
  type DeviceAuthRecord,
} from "./device-auth.js";
import { resolveDesktopCredentialsSync, type DesktopCredentials } from "./desktop-credentials.js";
import { assertEvalBaseUrl, isLoopbackUrl } from "./eval-guard.js";
import { mindgraphConfigDir, saveHookEnv, updateHookConfig } from "./hook-env.js";
import { notifyUnregisterNamespace, resolveLocalTenantNamespace } from "./peer-client.js";
import { ensureSpaceForAnchor, repositoryLabel, RepositorySpaceUnavailable, repositorySpaceUnavailableText } from "./repository-space.js";

export type DesktopIo = Pick<ConsentIo, "ask" | "out" | "stdin" | "stdout" | "env"> &
  Partial<Pick<ConsentIo, "cwd" | "refreshRunner">> & { secret?: (prompt: string) => Promise<string>; checkConnection?: () => void;
    /** A checkbox list; present only at a terminal that can read single keys. */
    choose?: (question: string, items: CheckboxItem[], footer?: string) => Promise<number[] | undefined>;
    /** How the apps' registered command is chosen: `devCommand` from an
     * interactive `desktop setup --dev-command`, and fakes in tests. */
    agentCommand?: AgentCommandOptions;
    /** The signal that ends `disconnect`'s wait for the shell service to
     * withdraw session presence (tests); a three-second timeout by default. */
    withdrawWaitSignal?: () => AbortSignal };
export const CLOUD_API = "https://api.mindgraph.cloud";

export function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export async function pick<T>(io: DesktopIo, items: T[], label: (item: T) => string, question: string): Promise<T | undefined> {
  items.forEach((item, i) => io.out(`${i + 1}. ${printable(label(item))}`));
  const answer = (await io.ask(`${question} (Enter to close): `)).trim();
  if (!answer) return;
  const item = /^[1-9]\d*$/.test(answer) ? items[Number(answer) - 1] : undefined;
  if (item === undefined) throw new Error("Select a number from the list.");
  return item;
}

export function humanSetup(io: DesktopIo): void {
  const check = requireHumanTerminal(io);
  if (!check.ok) throw new Error("Open MindGraph from the Omarchy menu to approve desktop setup.");
}

/**
 * Where a desktop dialog sends its requests. `apiKey` is the bearer when the
 * connection was read; for a device grant it rotates, so `token`, when set,
 * gives the current one for each request.
 */
export interface Connection {
  baseUrl: string;
  apiKey?: string;
  orgId?: string;
  agentId: string;
  source?: DesktopCredentials["source"];
  grantId?: string;
  accountId?: string;
  /** The current bearer, read (and refreshed) for each request. */
  token?: () => Promise<string>;
}

export function connection(io: DesktopIo): Connection {
  const creds = resolveDesktopCredentialsSync(io.env);
  return {
    baseUrl: creds.baseUrl,
    apiKey: creds.apiKey,
    orgId: creds.orgId,
    agentId: creds.agentId,
    source: creds.source,
    ...(creds.grantId ? { grantId: creds.grantId } : {}),
    ...(creds.accountId ? { accountId: creds.accountId } : {}),
  };
}

/** The connection as resolved credentials describe it. */
export function connectionFrom(creds: DesktopCredentials): Connection {
  return {
    baseUrl: creds.baseUrl,
    apiKey: creds.apiKey,
    orgId: creds.orgId,
    agentId: creds.agentId,
    source: creds.source,
    ...(creds.grantId ? { grantId: creds.grantId } : {}),
    ...(creds.accountId ? { accountId: creds.accountId } : {}),
  };
}

const CONNECTION_CHANGED = "Connection settings changed. Reopen MindGraph to confirm the destination.";

/**
 * Whether the stored connection is still the one this dialog started with:
 * the server, organization, agent, credential source and, for a browser
 * sign-in, its grant and account. The rotating access token is not compared,
 * so a refresh during a dialog is not a change. An API key does not rotate,
 * so for a key a different key is a different connection.
 */
export function checkConnection(io: DesktopIo, expected: Connection): void {
  const active = connection(io);
  const same = (a: string | undefined, b: string | undefined) => (a || "") === (b || "");
  const source = (c: Connection) => c.source ?? (c.apiKey ? "api_key" : "none");
  let changed = normalizeBaseUrl(active.baseUrl) !== normalizeBaseUrl(expected.baseUrl) ||
    !same(active.orgId, expected.orgId) || active.agentId !== expected.agentId ||
    (expected.source !== undefined && source(active) !== source(expected));
  if (!changed && source(active) === "device_grant") {
    // Compared when both sides know them: an older sign-in may lack them.
    if (active.grantId && expected.grantId && active.grantId !== expected.grantId) changed = true;
    if (active.accountId && expected.accountId && active.accountId !== expected.accountId) changed = true;
  } else if (!changed && source(active) === "api_key") {
    changed = !same(active.apiKey, expected.apiKey);
  }
  if (changed) throw new Error(CONNECTION_CHANGED);
}

/**
 * A per-request bearer for a dialog on the stored browser sign-in, so a
 * dialog left open past the token's hour keeps working. It refuses once the
 * stored sign-in is for another server or no longer a browser sign-in.
 */
export function liveDesktopToken(c: Connection, env: NodeJS.ProcessEnv = process.env): () => Promise<string> {
  return async () => {
    const valid = await getValidDesktopToken(env);
    if (!valid || valid.authMode !== "device_grant" || normalizeBaseUrl(valid.baseUrl) !== normalizeBaseUrl(c.baseUrl)) {
      throw new Error(CONNECTION_CHANGED);
    }
    return valid.token;
  };
}

/** `c` with a per-request bearer when it is a browser sign-in. */
export function withLiveToken(c: Connection, env: NodeJS.ProcessEnv = process.env): Connection {
  return c.source === "device_grant" ? { ...c, token: liveDesktopToken(c, env) } : c;
}

export function graphClient(c: Connection, env = process.env): MindGraph {
  assertEvalBaseUrl(c.baseUrl, env);
  const { token, source: _source, grantId: _grantId, accountId: _accountId, ...config } = c;
  const client = new MindGraph({ ...config, maxRetries: 0, timeoutMs: 15000 });
  if (!token) return client;
  // Every SDK call goes through its `request` helper, which copies `headers`
  // onto the request: set the current bearer there first.
  const sdk = client as unknown as { headers: Record<string, string>; request: (...args: unknown[]) => Promise<unknown> };
  const request = sdk.request.bind(client);
  sdk.request = async (...args: unknown[]) => {
    sdk.headers.Authorization = `Bearer ${await token()}`;
    return request(...args);
  };
  return client;
}

function safeUrl(raw: string): string {
  const url = new URL(raw);
  if ((url.protocol !== "https:" && !isLoopbackUrl(raw)) || url.username || url.password || url.search || url.hash) {
    throw new Error("Use an HTTPS server URL, or HTTP on loopback, with credentials entered separately.");
  }
  return url.href.replace(/\/+$/, "");
}

/**
 * Whether `next` names another server, organization or account than
 * `saved`. A browser sign-in's account is its account id; an API key stands
 * for its own account. A new token for the same account is not a move.
 */
export function connectionMoved(saved: Connection, next: Connection): boolean {
  if (normalizeBaseUrl(saved.baseUrl) !== normalizeBaseUrl(next.baseUrl)) return true;
  if ((saved.orgId || "") !== (next.orgId || "")) return true;
  if (saved.source === "device_grant" && next.source === "device_grant") {
    return Boolean(saved.accountId && next.accountId && saved.accountId !== next.accountId);
  }
  return (saved.apiKey || "") !== (next.apiKey || "");
}

/** What `setupConnection` says first when the saved sign-in could not be renewed. */
export const SIGN_IN_AGAIN_INTRO: Record<DesktopCredentialProblem, string> = {
  needs_sign_in: "Your MindGraph sign-in has expired or was revoked. Choose 1 to sign in again.",
  unreachable:
    "MindGraph Cloud did not answer, so your saved sign-in could not be renewed. Choose 1 to sign in again, or close this and try later.",
};

/**
 * Choose and verify the connection. `signInAgain` says the saved sign-in
 * could not be renewed: it is then not offered for reuse, and signing in to
 * MindGraph Cloud comes first, so recovery is one sign-in.
 */
export async function setupConnection(
  io: DesktopIo,
  saved: Connection,
  opts: { signInAgain?: DesktopCredentialProblem } = {},
): Promise<Connection | undefined> {
  humanSetup(io);
  const reusable = Boolean(saved.apiKey || isLoopbackUrl(saved.baseUrl));
  if (opts.signInAgain) io.out(SIGN_IN_AGAIN_INTRO[opts.signInAgain]);
  const choices = [...(reusable && !opts.signInAgain ? ["Use saved MindGraph connection"] : []), "Connect to MindGraph Cloud", "Connect to a custom server"];
  const choice = await pick(io, choices, s => s, "Connection");
  if (!choice) return;
  let next = { ...saved };
  let deviceRecord: DeviceAuthRecord | undefined;
  if (choice === "Connect to MindGraph Cloud") {
    const dashboard = io.env.MINDGRAPH_DASHBOARD_URL || "https://mindgraph.cloud";
    const apiBaseUrl = io.env.MINDGRAPH_API_URL || CLOUD_API;
    deviceRecord = await browserDeviceSignIn({
      out: io.out,
      dashboard,
      apiBaseUrl,
      env: io.env,
    });
    const { grantId: _grantId, accountId: _accountId, token: _token, ...rest } = saved;
    next = {
      ...rest,
      baseUrl: assertEvalBaseUrl(deviceRecord.baseUrl, io.env),
      orgId: deviceRecord.orgId,
      apiKey: deviceRecord.accessToken,
      source: "device_grant",
      ...(deviceRecord.grantId ? { grantId: deviceRecord.grantId } : {}),
      ...(deviceRecord.accountId ? { accountId: deviceRecord.accountId } : {}),
    };
  } else if (choice === "Connect to a custom server") {
    const url = (await io.ask("Server URL (Enter to close): ")).trim();
    if (!url) return;
    const baseUrl = assertEvalBaseUrl(safeUrl(url), io.env);
    if (!io.secret) throw new Error("A terminal with hidden key entry is required.");
    const apiKey = await io.secret(isLoopbackUrl(baseUrl) ? "API key (optional on loopback): " : "API key: ");
    if (!apiKey && !isLoopbackUrl(baseUrl)) return;
    const orgId = (await io.ask("Organization ID (Enter for the key's organization): ")).trim();
    const { grantId: _grantId, accountId: _accountId, token: _token, ...rest } = saved;
    next = { ...rest, baseUrl, apiKey, orgId: orgId || undefined, source: apiKey ? "api_key" : "loopback" };
  }
  // This is a grant-filtered authenticated read, including for keys with limited access.
  await spacePage(graphClient(next, io.env), 0, 1);
  if (choice !== "Use saved MindGraph connection") {
    // Signing in again always brings a new token, which is not a change;
    // only another server, organization or account changes where the
    // enabled checkouts' memory goes.
    if (reusable && connectionMoved(saved, next) && loadConsentStore(io.env).store?.roots.length) {
      // A genuine move needs consent: N keeps the saved connection.
      if ((await io.ask("Use the new connection for ALL previously enabled checkouts on this machine? [y/N] ")).trim().toLowerCase() !== "y") {
        io.out("Nothing was changed; the saved connection stays in use.");
        return;
      }
    }
    const dir = mindgraphConfigDir(io.env).dir;
    const priorTenantNs = resolveLocalTenantNamespace(io.env);
    // Holding the token lock: a renewal that read the sign-in being replaced
    // is done first, and cannot write it back over the new connection.
    await changeStoredSignIn(io.env, () => {
      checkConnection(io, saved);
      if (deviceRecord) {
        saveDeviceAuth(deviceRecord, io.env);
        updateHookConfig(raw => {
          delete raw.apiKey;
          raw.baseUrl = next.baseUrl;
          raw.agentId = next.agentId;
          if (next.orgId) raw.orgId = next.orgId;
          else delete raw.orgId;
        }, { dir, env: io.env });
      } else {
        clearDeviceAuth(io.env);
        saveHookEnv({ ...next, orgId: next.orgId ?? null }, dir);
      }
    });
    // D1.1: Synchronously drop the previous account's peer registrations, leases, and active waits.
    const nextTenantNs = resolveLocalTenantNamespace(io.env);
    if (nextTenantNs !== priorTenantNs) {
      await notifyUnregisterNamespace({ tenantNs: priorTenantNs }, io.env);
    }
  }
  io.out(printable(`Verified graph access at ${new URL(next.baseUrl).host} · ${next.orgId || "this connection's default organization"}`));
  return next;
}

type Space = { uid: string; label: string };
async function spacePage(client: MindGraph, offset: number, limit: number) {
  const page = record(await client.getNodes({ node_type: "Space", offset, limit }));
  if (!Array.isArray(page.items) || typeof page.has_more !== "boolean") throw new Error("The server did not return a Space list.");
  return { items: page.items, hasMore: page.has_more };
}

function validSpace(uid: unknown): uid is string {
  return typeof uid === "string" && uid.length <= 512 && /^space:[A-Za-z0-9_.:-]+$/.test(uid);
}
async function spaces(client: MindGraph): Promise<Space[]> {
  const result: Space[] = [];
  let offset = 0;
  for (;;) {
    const page = await spacePage(client, offset, 100);
    for (const item of page.items) {
      const { uid, label } = record(item);
      if (validSpace(uid) && typeof label === "string") result.push({ uid, label });
    }
    if (!page.hasMore) return result;
    if (!page.items.length) throw new Error("Space pagination did not advance.");
    offset += page.items.length;
  }
}

export async function projectIdentity(client: MindGraph, root: string, repoId: string, agentId: string) {
  const identity = record(await client.entity({ action: "resolve_identity", agent_id: agentId,
    identity: { namespace: "external.code", key_version: 1, key: repositoryIdentityKey({ repoRoot: root, repoId }) } }));
  if (identity.status === "absent") return;
  if (identity.status !== "existing" || typeof identity.uid !== "string" || !/^[A-Za-z0-9_.:-]+$/.test(identity.uid)) {
    throw new Error("Could not access the MindGraph identity for this repository.");
  }
  return identity.uid;
}

export async function owningSpace(c: Pick<Connection, "baseUrl" | "apiKey" | "orgId" | "token">, uid: string, fetchImpl: typeof fetch = fetch): Promise<string | undefined> {
  const headers = new Headers();
  const bearer = c.token ? await c.token() : c.apiKey;
  if (bearer) headers.set("Authorization", "Bearer " + bearer);
  if (c.orgId) headers.set("X-MindGraph-Org", c.orgId);
  const response = await fetchImpl(`${c.baseUrl.replace(/\/+$/, "")}/node/${encodeURIComponent(uid)}/provenance`, {
    headers, redirect: "error", signal: AbortSignal.timeout(15000),
  });
  if (response.status === 404) return;
  if (!response.ok) throw new Error(`Repository Space lookup failed (HTTP ${response.status}).`);
  const node = record(record(await response.json()).node);
  return node.uid === uid && validSpace(node.space_uid) ? node.space_uid : undefined;
}

function checkoutFolders(cwd: string): string[] {
  const home = os.homedir();
  const found = new Set<string>();
  if (fs.existsSync(path.join(cwd, ".git"))) found.add(cwd);
  for (const dir of [home, path.join(home, "Code"), path.join(home, "Projects"), path.join(home, "Work")]) {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const folder = path.join(dir, entry.name);
      if (fs.existsSync(path.join(folder, ".git")) || fs.existsSync(path.join(folder, ".mindgraph/workspace.json"))) found.add(folder);
    }
  }
  return [...found].sort();
}

export async function linkProject(io: DesktopIo, c: Connection, client: MindGraph, initialRoot?: string): Promise<PinnedRepository | undefined> {
  humanSetup(io);
  const cwd = io.cwd || process.cwd();
  let input = initialRoot;
  if (!input) {
    const folders = checkoutFolders(cwd);
    if (folders.length) {
      const choice = await pick(io, [...folders, ""], s => s ? displayPath(s) : "Enter another folder", "Link a local checkout");
      if (choice === undefined) return;
      input = choice;
    }
    if (!input) input = (await io.ask("Local checkout folder to link (Enter to close): ")).trim();
  }
  if (!input) return;
  const target = path.resolve(cwd, input.startsWith("~/") ? path.join(os.homedir(), input.slice(2)) : input);
  const git = nodeGit(io.env);
  const plan = planConsent(target, { git });
  const consentIo: ConsentIo = { ...io, cwd, err: io.out, git };
  let member: PinnedRepository | undefined;
  if (plan.kind === "workspace") {
    const existing = consentFor(target, { env: io.env });
    if (existing.state !== "on") {
      if (await runOn(plan.root, consentIo) !== 0) return;
    }
    const enabled = plan.included.flatMap(item => {
      const d = consentFor(item.root, { env: io.env });
      return d.state === "on" && d.repo?.root === item.root ? [d.repo] : [];
    });
    member = enabled.find(r => r.root === target) ?? (enabled.length === 1 ? enabled[0]
      : enabled.length ? await pick(io, enabled, r => displayPath(r.root), "Choose a workspace repository") : undefined);
    if (!member || member.space_uid) return member;
  }
  const root = member?.root ?? plan.root;
  const repoId = member?.repo_id ?? remoteRepositoryId(root, git);
  io.out(printable(`Link ${displayPath(root)} with ${new URL(c.baseUrl).host}`));
  let anchor: string | undefined;
  let preferred: string | undefined;
  if (repoId) {
    if ((await io.ask(`Look up ${printable(repoId)} in this organization? [y/N] `)).trim().toLowerCase() !== "y") return;
    anchor = await projectIdentity(client, root, repoId, c.agentId);
    if (anchor) {
      preferred = await owningSpace(c, anchor);
      const brief = record(await client.plan({ action: "resume_work", agent_id: c.agentId, scope_uids: [anchor], limit: 1 }));
      const task = record(brief.task);
      if (Array.isArray(brief.task_scope_uids) && brief.task_scope_uids.includes(anchor) && typeof task.label === "string") {
        io.out(printable(`Existing task: ${task.label}`));
      }
    }
  }
  const all = await spaces(client);
  if (preferred && !all.some(s => s.uid === preferred)) {
    const space = await client.getNode(preferred);
    if (space.uid === preferred && space.node_type.toLowerCase() === "space") all.push({ uid: preferred, label: space.label });
  }
  all.sort((a, b) => Number(b.uid === preferred) - Number(a.uid === preferred) || a.label.localeCompare(b.label));
  // The one Space this client creates for a repository is its origin's
  // shared project Space, the same name every clone and recognition derive.
  // A repository without an origin has none to create.
  const shared = originProjectSpace(root);
  // When the shared Space is already listed, that entry is the choice; there
  // is nothing to create.
  const sharedListed = shared !== undefined && all.some(s => s.uid === shared.spaceUid);
  const create = shared && !sharedListed ? { uid: "", label: "Create a project Space" } : undefined;
  if (!shared) io.out(NO_REMOTE_TEXT);
  if (all.length === 0 && !create) return;
  const repositorySpace = (uid: string) => uid === preferred || uid === shared?.spaceUid;
  // With no Spaces yet, creating one is the only choice; don't ask for it.
  const selected = all.length === 0 ? create : await pick(io, create ? [...all, create] : all, s => s.uid
    ? `${s.label} (${s.uid})${repositorySpace(s.uid) ? " · existing repository Space" : ""}` : s.label, "Use which Space?");
  if (!selected) return;
  const label = repositoryLabel(root);
  const space = selected.uid || shared!.spaceUid;
  if (!selected.uid) io.out(printable(`Create Space “${label}” (${space}) when you enable this project.`));
  if (!anchor) io.out("Link the repository identity to the selected Space when you enable this project.");
  const provision = async (pinned: PinnedRepository) => {
    checkConnection(io, c);
    if (pinned.root !== root || (repoId && pinned.repo_id !== repoId)) throw new Error("Checkout identity changed during setup.");
    // Write-first rule for anchors: confirm the Space exists by reading, and
    // ask to create it only when it does not. Some servers refuse
    // ensure_space to a browser sign-in even for a Space another clone made.
    if (!selected.uid || !anchor) {
      try {
        await ensureSpaceForAnchor(client, space, label);
      } catch (e) {
        if (e instanceof RepositorySpaceUnavailable) {
          throw new Error(repositorySpaceUnavailableText(space, c.apiKey ? "api_key" : "device_grant", e.refusal));
        }
        throw e;
      }
    }
    if (!anchor) {
      const linked = await anchorRepository(client as unknown as CodeClient, { repoRoot: pinned.root, repoId: pinned.repo_id }, space, c.agentId);
      if (!linked.uid || !["created", "existing"].includes(linked.status || "")) throw new Error("Could not link the repository identity.");
    }
  };
  if (member) {
    if ((await io.ask(`Use ${printable(selected.label)} for ${printable(displayPath(root))}? [y/N] `)).trim().toLowerCase() !== "y") return;
    const check = consentFor(root, { env: io.env });
    if (check.state !== "on" || check.repo?.repo_id !== repoId || check.space_uid) throw new Error("Workspace settings changed. Reopen setup.");
    await provision(member);
    writeConsent(store => {
      const entry = store.roots.find(r => r.root === plan.root && r.kind === "workspace");
      const pinned = entry?.repositories.find(r => r.root === root && r.repo_id === repoId);
      if (!pinned || pinned.space_uid || entry?.workspace_sha256 !== (plan.kind === "workspace" ? plan.workspace_sha256 : undefined)) {
        throw new Error("Workspace settings changed. Reopen setup.");
      }
      pinned.space_uid = space;
    }, { env: io.env });
    return { ...member, space_uid: space };
  }
  const result = await runOn(root, { ...consentIo, prepareRepository: provision }, space);
  if (result !== 0) return;
  const decision = consentFor(root, { env: io.env });
  return decision.state === "on" && decision.repo?.space_uid === space ? decision.repo : undefined;
}

export async function reconnectPreference(io: DesktopIo): Promise<void> {
  humanSetup(io);
  const enabled = loadConsentStore(io.env).store?.reconnectSiblings === true;
  const choice = await pick(io, ["Enable automatic reconnect", "Keep each checkout separate"], s => s,
    `Reconnect sibling clones of previously approved standalone projects with the same Git origin and Space? Currently ${enabled ? "on" : "off"}`);
  if (choice) writeConsent(store => { store.reconnectSiblings = choice === "Enable automatic reconnect"; }, { env: io.env });
}
