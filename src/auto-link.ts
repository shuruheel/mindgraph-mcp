import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { recognizeCheckout, type RemoteResolver } from "./checkout-recognition.js";
import { anchorRepository, type CodeClient } from "./code-tool.js";
import { loadConsentStore, pathContains, writeConsent } from "./consent.js";
import { ConsentPlanError, nodeGit, planConsent, remoteRepositoryId, type GitRunner } from "./consent-plan.js";
import { owningSpace, projectIdentity, type Connection } from "./desktop-setup.js";
import { sessionConsent } from "./session-consent.js";
import type { MindGraph } from "mindgraph";

/**
 * Automatic recognition for the desktop: the first session in a repository
 * links it to its project Space, with no picker.
 *
 * It runs only when a person turned it on at a terminal (`autoRecognize` in
 * the consent store) and only in the long-lived coding server, never in a
 * hook. Its whole effect is one ordinary repository entry in the consent
 * store, so hooks and the consent gate read the link exactly as they read one
 * made with `mindgraph-mcp on`, and `mindgraph-mcp off` removes it.
 *
 * It links a plain repository that no consent entry covers. A workspace, a
 * nested repository, a linked worktree, a repository without an origin and
 * anything excluded are left for the person to decide.
 */

/** `consented_with.command` on an entry this module wrote. */
export const AUTO_LINK_COMMAND = "desktop-auto";

const SPACE_UID = /^space:[A-Za-z0-9_.:-]+$/;
const LOOKUP_TIMEOUT_MS = 8000;

/** The Space a repository gets when the graph has none for it. The name is
 * taken from the origin, so every clone on every machine derives the same one. */
export function projectSpaceUid(repoId: string): string {
  const name = (repoId.split("/").pop() || "project").replace(/[^A-Za-z0-9_.-]/g, "-").slice(0, 70);
  const suffix = createHash("sha256").update(repoId).digest("hex").slice(0, 12);
  return `space:project:${name}-${suffix}`;
}

export interface GraphResolverOptions {
  client: MindGraph;
  connection: Connection;
  /** The checkout being linked. Only its origin-derived id is sent. */
  root: string;
  fetchImpl?: typeof fetch;
  /** False when the credential may not create a Space. A browser sign-in
   * reads and writes the graph but never administers it. Default true. */
  canCreateSpace?: boolean;
}

/**
 * Resolve an origin against the connected graph with the calls the desktop
 * already makes: an existing repository identity gives its Space, and an
 * unknown repository gets a project Space and an identity anchored in it.
 */
export function createGraphRemoteResolver(options: GraphResolverOptions): RemoteResolver {
  const { client, connection, root } = options;
  return async ({ normalizedOrigin }) => {
    const anchor = await projectIdentity(client, root, normalizedOrigin, connection.agentId);
    if (anchor) {
      const space = await owningSpace(connection, anchor, options.fetchImpl);
      // An identity outside any Space predates Spaces. Choosing one for it
      // is the person's call.
      // An agent's own Space is not a project Space either: linking there
      // would file the repository under one coding app.
      if (!space || space.startsWith("space:agent:")) return { status: "ambiguous", candidateCount: 1 };
      return { status: "matched", orgId: connection.orgId ?? "", spaceUid: space, repoUid: anchor };
    }
    // Nothing to link to and nothing this credential may create: the session
    // falls back to runtime recognition, which needs no stored link.
    if (options.canCreateSpace === false) return { status: "ambiguous", candidateCount: 0 };
    const spaceUid = projectSpaceUid(normalizedOrigin);
    await client.memoryConfig({
      action: "ensure_space",
      space_uid: spaceUid,
      label: normalizedOrigin.split("/").pop() || normalizedOrigin,
    } as never);
    const linked = await anchorRepository(
      client as unknown as CodeClient,
      { repoRoot: root, repoId: normalizedOrigin },
      spaceUid,
      connection.agentId,
    );
    if (!linked.uid || !["created", "existing"].includes(linked.status || "")) {
      throw new Error("Could not link the repository identity.");
    }
    return { status: "new_identity", spaceUid };
  };
}

export type AutoLinkResult =
  | { linked: true; root: string; repoId: string; spaceUid: string; provisioned: boolean }
  | { linked: false; reason: string; detail?: string };

export interface AutoLinkOptions {
  env?: NodeJS.ProcessEnv;
  /** Built only once a checkout has passed every local check. */
  resolverFor: (root: string) => RemoteResolver;
  git?: GitRunner;
  version?: string;
  now?: () => Date;
  timeoutMs?: number;
}

class Skip extends Error {}

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no answer in ${ms} ms`)), ms);
    timer.unref();
    work.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); },
    );
  });
}

export async function autoLinkCheckout(cwd: string, options: AutoLinkOptions): Promise<AutoLinkResult> {
  const env = options.env ?? process.env;
  const skip = (reason: string, detail?: string): AutoLinkResult => ({ linked: false, reason, ...(detail ? { detail } : {}) });

  const loaded = loadConsentStore(env);
  if (loaded.status !== "ok" || !loaded.store?.autoRecognize) return skip("recognition_off");

  // Only a directory no consent entry speaks for. Inside a consented root, a
  // changed workspace or a paused store, the existing decision stands.
  const decision = sessionConsent(cwd, env, loaded);
  if (decision.state === "on") return skip("already_on");
  if (decision.reason !== "not_consented" || !decision.inRepository) return skip(decision.reason);

  // Exclusions and the origin are checked locally; nothing is sent yet.
  const seen = await recognizeCheckout(cwd, { env, loadedConsent: loaded });
  if (seen.kind === "excluded") return skip(seen.reason);
  if (seen.kind !== "git_unlinked") return skip(seen.kind);
  if (!seen.normalizedOrigin) return skip("no_origin");
  const { root, normalizedOrigin } = seen;

  let dotGit: fs.Stats;
  try {
    dotGit = fs.lstatSync(path.join(root, ".git"));
  } catch {
    return skip("not_a_plain_repository");
  }
  if (!dotGit.isDirectory()) return skip("not_a_plain_repository");

  const git = options.git ?? nodeGit(env);
  try {
    const plan = planConsent(root, { git });
    if (plan.kind !== "repo" || plan.root !== root) return skip("not_a_plain_repository");
  } catch (error) {
    if (error instanceof ConsentPlanError) return skip("not_a_plain_repository");
    throw error;
  }
  // The stored identity is the one `on` and the code tools compute. Link only
  // where recognition's stricter normalizer agrees with it, so a repository
  // never gets a second identity.
  if (remoteRepositoryId(root, git) !== normalizedOrigin) return skip("origin_mismatch");

  // A repository that contains a consented root cannot be stored as its own
  // entry, so it is skipped before anything is looked up or created.
  if (loaded.store.roots.some((entry) => pathContains(root, entry.root))) return skip("contains_consented_root");

  let spaceUid: string;
  let provisioned: boolean;
  try {
    const lookup = await withTimeout(
      Promise.resolve(options.resolverFor(root)({ normalizedOrigin })),
      options.timeoutMs ?? LOOKUP_TIMEOUT_MS,
    );
    if (lookup.status === "ambiguous") return skip("ambiguous");
    spaceUid = lookup.spaceUid;
    provisioned = lookup.status === "new_identity";
  } catch (error) {
    return skip("lookup_failed", error instanceof Error ? error.message : String(error));
  }
  if (spaceUid.length > 512 || !SPACE_UID.test(spaceUid)) return skip("lookup_failed", "invalid Space");

  try {
    writeConsent(
      (store) => {
        // The lookup took time: `off`, a pause or another link may have landed.
        if (!store.autoRecognize) throw new Skip("recognition_off");
        if (store.reconnectExcluded?.some((excluded) => pathContains(excluded, root))) throw new Skip("directory_excluded");
        if (store.roots.some((entry) => pathContains(entry.root, root) || pathContains(root, entry.root))) {
          throw new Skip("consent_changed");
        }
        store.roots.push({
          root,
          kind: "repo",
          repositories: [{ root, repo_id: normalizedOrigin, space_uid: spaceUid }],
          consented_at: (options.now ?? (() => new Date()))().toISOString(),
          consented_with: { command: AUTO_LINK_COMMAND, version: options.version ?? "unknown" },
        });
      },
      { env, now: options.now },
    );
  } catch (error) {
    if (error instanceof Skip) return skip(error.message);
    return skip("store_write_failed", error instanceof Error ? error.message : String(error));
  }
  return { linked: true, root, repoId: normalizedOrigin, spaceUid, provisioned };
}
