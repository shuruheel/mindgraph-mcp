/**
 * Coding writes go to the consented repository's Space (plan D5, batch B4).
 *
 * The server's typed write routes accept an optional, grant-checked
 * `space_uid` on these actions only (rs #181); every other action refuses it
 * with `space_uid_unsupported`, so the client below adds it to exactly these:
 *
 *   /memory/distill        lesson
 *   /memory/session        journal
 *   /reality/capture       observation, source, snippet
 *   /intent/commitment     goal, project, milestone
 *   /intent/deliberation   open_decision, add_option, add_constraint
 *   /agent/plan            create_task
 *
 * The Space comes only from the consent decision, never from model
 * arguments. Writes go first: a write into a Space that exists succeeds
 * whatever `ensure_space` would say, and some servers refuse `ensure_space`
 * to a delegated sign-in even for a Space that exists. The server never
 * creates a Space on these routes (an unknown one is 404 `scope_not_found`),
 * so only after that 404 does `ensureRepositorySpace` ask
 * `/memory/config ensure_space` to create it, once per Space per process, and
 * the write is retried once. The refusal happens before any write, so the
 * retry cannot duplicate one. A refused `ensure_space` is remembered for ten
 * minutes and answered with `repository_space_unavailable`: a write is never
 * moved to another Space.
 *
 * A repository identity is anchored into a Space only once that Space is
 * known to exist (`ensureSpaceForAnchor`): the anchor route places a node in
 * any Space it is given, which would make a Space exist as a bare tag.
 */
import path from "node:path";
import { MindGraph, MindGraphError } from "mindgraph";
import { originProjectSpace } from "./checkout-recognition.js";
import { NotOptedInRepositoryError } from "./codegraph.js";
import type { OnDecision } from "./consent.js";
import { outsidePinnedSet } from "./consent-refusal.js";
import type { CredentialSource } from "./governance.js";
import { memoryListOf } from "./session-block.js";

const CAPTURE_ACTIONS = new Set(["observation", "source", "snippet"]);
const COMMIT_ACTIONS = new Set(["goal", "project", "milestone"]);
const DELIBERATION_ACTIONS = new Set(["open_decision", "add_option", "add_constraint"]);

/** How long a refused `ensure_space` is remembered before it is asked again. */
export const ENSURE_REFUSAL_TTL_MS = 10 * 60 * 1000;

type Request = Record<string, unknown> | undefined;

function withSpace(req: Request, space: string): Record<string, unknown> {
  return { ...(req ?? {}), space_uid: space };
}

function actionIn(req: Request, actions: Set<string>): boolean {
  return typeof req?.action === "string" && actions.has(req.action);
}

/** A view of `client` whose coding writes carry `space`. Every other call
 * goes to `client` unchanged. */
export function clientWithSpace(client: MindGraph, space: string): MindGraph {
  return new Proxy(client, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (typeof value !== "function") return value;
      const call = value as (...args: unknown[]) => unknown;
      switch (prop) {
        case "distill":
          return (req: Request) =>
            call.call(target, req?.output_type === "lesson" ? withSpace(req, space) : req);
        case "capture":
          return (req: Request) =>
            call.call(target, actionIn(req, CAPTURE_ACTIONS) ? withSpace(req, space) : req);
        case "commit":
          return (req: Request) =>
            call.call(target, actionIn(req, COMMIT_ACTIONS) ? withSpace(req, space) : req);
        case "deliberate":
          return (req: Request) =>
            call.call(target, actionIn(req, DELIBERATION_ACTIONS) ? withSpace(req, space) : req);
        case "plan":
          return (req: Request) =>
            call.call(target, req?.action === "create_task" ? withSpace(req, space) : req);
        case "journal":
          return (label: unknown, props: unknown, options: Request) =>
            call.call(target, label, props, withSpace(options, space));
        case "openDecision":
          return (label: unknown, opts: Request) => call.call(target, label, withSpace(opts, space));
        case "addOption":
          return (decisionUid: unknown, label: unknown, opts: Request) =>
            call.call(target, decisionUid, label, withSpace(opts, space));
        default:
          return call.bind(target);
      }
    },
  });
}

/** The Space a coding write in this call goes to, or undefined: hosted mode
 * and a consented entry without a pinned Space write as before. */
export function repositorySpace(runtime: { hosted?: boolean; consent?: OnDecision }): string | undefined {
  if (runtime.hosted) return undefined;
  const space = runtime.consent?.space_uid;
  return typeof space === "string" && space.length > 0 ? space : undefined;
}

function errorCode(e: unknown): string | undefined {
  if (!(e instanceof MindGraphError)) return undefined;
  const body = e.body && typeof e.body === "object" ? (e.body as Record<string, unknown>) : {};
  return typeof body.code === "string" ? body.code : e.code;
}

function isScopeNotFound(e: unknown): boolean {
  return e instanceof MindGraphError && e.status === 404 && errorCode(e) === "scope_not_found";
}

/** An answer that asking again will not change: a 4xx other than an expired
 * sign-in, a timeout or a rate limit. */
function isRefusal(e: unknown): e is MindGraphError {
  return e instanceof MindGraphError && e.status >= 400 && e.status < 500 && ![401, 408, 429].includes(e.status);
}

/** The repository's Space does not exist and this credential may not create it. */
export class RepositorySpaceUnavailable extends Error {
  constructor(
    readonly spaceUid: string,
    /** The server's code for the refused `ensure_space`, when it gave one. */
    readonly refusal?: string,
  ) {
    super(`The repository Space ${spaceUid} does not exist and could not be created${refusal ? ` (${refusal})` : ""}.`);
    this.name = "RepositorySpaceUnavailable";
  }
}

/** A repository-scoped write in a repository that has no Space to anchor it in. */
export class RepositoryUnlinkedError extends Error {
  constructor(readonly repoId: string) {
    super(`The repository ${repoId} is not linked to a MindGraph Space.`);
    this.name = "RepositoryUnlinkedError";
  }
}

/** An agent's own Space (`space:agent:*`) is never a repository's Space. */
export function isAgentSpace(space: string): boolean {
  return space.startsWith("space:agent:");
}

/**
 * The Space a repository-scoped write anchors in. Under an on decision the
 * pinned repository's Space is the only source: a Space named in the call
 * that differs from it is refused as outside the pinned set, and a pin with
 * no Space is unlinked, never filled from the call. Without a decision
 * (direct callers outside the server) the named Space fills a repository
 * that has none.
 */
export function anchorSpaceFor(
  consent: OnDecision | undefined,
  repository: { repoId: string; spaceUid?: string },
  requested?: string,
): string {
  if (consent?.state === "on") {
    const pinned = repository.spaceUid;
    if (requested !== undefined && requested !== pinned) {
      throw new NotOptedInRepositoryError(
        outsidePinnedSet(consent, `${requested} is not the Space the repository ${repository.repoId} is linked to.`),
      );
    }
    if (!pinned) throw new RepositoryUnlinkedError(repository.repoId);
    return pinned;
  }
  const space = repository.spaceUid ?? requested;
  if (!space) throw new RepositoryUnlinkedError(repository.repoId);
  return space;
}

/** The repository's name in a normalized origin: its last segment. */
export function originName(normalizedOrigin: string): string {
  return normalizedOrigin.split("/").pop() || normalizedOrigin;
}

/** A short name for a repository's Space. The shared Space is named from
 * the origin, the same on every machine, so no local folder name (a
 * worktree's, say) reaches it; a repository with no origin uses its
 * directory name, never its full local path. */
export function repositoryLabel(root: string): string {
  const origin = originProjectSpace(root)?.normalizedOrigin;
  return `repository ${origin ? originName(origin) : path.basename(root) || root}`;
}

/** A short name for the Space: the repository's or workspace's directory
 * name, never its full local path. */
function spaceLabel(decision: OnDecision): string {
  const root = decision.repo?.root ?? decision.root;
  const name = path.basename(root) || root;
  return decision.kind === "workspace" && !decision.repo ? `workspace ${name}` : repositoryLabel(root);
}

/** The refusal code for an agent's own Space, which is never ensured. */
const AGENT_SPACE_REFUSAL = "agent_space";

/** Spaces this process has created or confirmed, so a later 404 is not retried twice. */
const known = new Set<string>();
/** Spaces whose `ensure_space` was refused, until when, and the server's code. */
const refused = new Map<string, { until: number; code?: string }>();

/** Forget what this process learned about Spaces. Tests call it; a server
 * process keeps one connection for its lifetime, so it holds for that. */
export function clearRepositorySpaceCache(): void {
  known.clear();
  refused.clear();
}

/**
 * Ask the server to create `space`, at most once per Space per process, and
 * at most once per ten minutes after a refusal. Throws
 * `RepositorySpaceUnavailable` when the server refuses; any other failure
 * (offline, a 5xx, an expired sign-in) is thrown as it is and not remembered.
 */
export async function ensureRepositorySpace(client: MindGraph, space: string, label: string): Promise<void> {
  if (known.has(space)) return;
  const remembered = refused.get(space);
  if (remembered && Date.now() < remembered.until) throw new RepositorySpaceUnavailable(space, remembered.code);
  try {
    await client.memoryConfig({ action: "ensure_space", space_uid: space, label } as never);
  } catch (e) {
    if (!isRefusal(e)) throw e;
    const code = errorCode(e);
    refused.set(space, { until: Date.now() + ENSURE_REFUSAL_TTL_MS, code });
    throw new RepositorySpaceUnavailable(space, code);
  }
  refused.delete(space);
  known.add(space);
}

function isLiveSpaceNode(node: unknown, space: string): boolean {
  if (!node || typeof node !== "object") return false;
  const n = node as Record<string, unknown>;
  return (
    n.uid === space &&
    typeof n.node_type === "string" &&
    n.node_type.toLowerCase() === "space" &&
    (n.tombstone_at === null || n.tombstone_at === undefined)
  );
}

/**
 * Whether `space` exists, from reads only: `GET /node/{space}` is a live
 * Space node, or a one-item `memory/v1` list of it is not 404. A failure that
 * is neither answer is thrown.
 */
export async function spaceExists(client: MindGraph, space: string): Promise<boolean> {
  try {
    if (isLiveSpaceNode(await client.getNode(space), space)) return true;
  } catch (e) {
    // A Space with no node of its own, or one this sign-in cannot open:
    // the list below decides.
    if (!isRefusal(e)) throw e;
  }
  const list = memoryListOf(client);
  if (!list) return false;
  try {
    await list({ scope: { space_uid: space }, limit: 1 });
    return true;
  } catch (e) {
    if (isScopeNotFound(e)) return false;
    throw e;
  }
}

/**
 * Before a repository identity is anchored in `space`: confirm the Space
 * exists, and only when it does not, ask to create it. A refusal throws
 * `RepositorySpaceUnavailable`, so nothing is anchored.
 */
export async function ensureSpaceForAnchor(client: MindGraph, space: string, label: string): Promise<void> {
  // A repository identity never goes into an agent's own Space (MCP-10).
  if (isAgentSpace(space)) throw new RepositorySpaceUnavailable(space, AGENT_SPACE_REFUSAL);
  if (known.has(space)) return;
  if (await spaceExists(client, space)) {
    known.add(space);
    return;
  }
  await ensureRepositorySpace(client, space, label);
}

/** Run `write` against a client whose coding writes carry the consented
 * repository's Space, creating the Space once if the server does not know it. */
export async function withRepositorySpace<T>(
  client: MindGraph,
  runtime: { hosted?: boolean; consent?: OnDecision },
  write: (client: MindGraph) => Promise<T>,
): Promise<T> {
  const space = repositorySpace(runtime);
  if (!space || !runtime.consent) return write(client);
  const scoped = clientWithSpace(client, space);
  try {
    return await write(scoped);
  } catch (e) {
    if (!isScopeNotFound(e) || known.has(space)) throw e;
    await ensureRepositorySpace(client, space, spaceLabel(runtime.consent));
    return await write(scoped);
  }
}

/** The answer to a write whose repository Space does not exist and cannot
 * be created by this credential. It never suggests saving elsewhere: the
 * item belongs to this repository. */
export function repositorySpaceUnavailableText(
  space: string,
  credential?: CredentialSource,
  refusal?: string,
): string {
  if (refusal === AGENT_SPACE_REFUSAL) {
    return `${space} is a coding app's own Space, not a repository Space, so nothing can be anchored in it. Nothing was saved.`;
  }
  if (credential === "api_key" || credential === "none") {
    return `This repository's Space (${space}) does not exist yet, and this server refused to create it with this credential. Nothing was saved. Use a credential that may create Spaces, or ask an organization admin to create it.`;
  }
  return `This repository's Space (${space}) does not exist yet, and this sign-in cannot create it until a MindGraph Cloud update ships. Nothing was saved. Repository memory starts working after that update, with no action from you.`;
}

/** The answer to a repository-scoped write in an unlinked repository. Like
 * every refusal here, it names no other place to save the item. */
export const REPOSITORY_UNLINKED_TEXT =
  "This repository is not linked to a shared project Space, so nothing can be scoped to it. Nothing was saved.";

/** The tool answer for a repository-Space refusal, or undefined for any
 * other error. */
export function repositorySpaceResult(
  e: unknown,
  credential?: CredentialSource,
): { content: Array<{ type: "text"; text: string }>; structuredContent: Record<string, unknown>; isError: true } | undefined {
  let payload: Record<string, unknown>;
  if (e instanceof RepositorySpaceUnavailable) {
    payload = {
      error: repositorySpaceUnavailableText(e.spaceUid, credential, e.refusal),
      code: "repository_space_unavailable",
      space_uid: e.spaceUid,
      retriable: false,
    };
  } else if (e instanceof RepositoryUnlinkedError) {
    payload = { error: REPOSITORY_UNLINKED_TEXT, code: "repository_unlinked", repo_id: e.repoId, retriable: false };
  } else {
    return undefined;
  }
  return { content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload, isError: true };
}
