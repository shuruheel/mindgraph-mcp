import { DesktopCredentialError, getValidDesktopToken, normalizeBaseUrl } from "./device-auth.js";
import { signInRefusal, type SignInRefusalPayload, type SignInState } from "./sign-in-refusal.js";

/**
 * The desktop-agent's credential, read for every request.
 *
 * The server starts from whatever sign-in is stored, or none, and refreshes
 * nothing before it answers `initialize`. A refused refresh, a Cloud that does
 * not answer, or a desktop that is signed out then shows up as a tool answer
 * the model can pass on, instead of a server the app lists as failed; and a
 * later sign-in (`desktop welcome`) or a returning network takes effect
 * without restarting the app.
 */

/** How long a tool call waits for a usable credential before it answers
 * "unreachable". A refresh still running then finishes in the background. */
export const CREDENTIAL_CHECK_BUDGET_MS = 5_000;

/** Settle with `work`, or report that it has not settled within `ms`. A
 * rejection after that point is handled (and ignored), never left unhandled. */
export function withinBudget<T>(
  work: Promise<T>,
  ms: number,
): Promise<{ settled: true; value: T } | { settled: false }> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve({ settled: false }), ms);
    timer.unref?.();
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve({ settled: true, value });
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/** The stored connection names another server than this session's. */
class ConnectionChangedError extends Error {
  readonly code = "connection_changed" as const;
}

function stateOf(error: unknown): SignInState | undefined {
  if (error instanceof DesktopCredentialError) return error.code;
  if (error instanceof ConnectionChangedError) return error.code;
  return undefined;
}

export interface DesktopSessionAuth {
  /** A usable bearer for this session's server, refreshed when needed.
   * Throws a `DesktopCredentialError` (signed out, refused, unreachable) or
   * a connection-changed error; never returns a stale token. */
  credential(): Promise<{ token: string; orgId?: string }>;
  /** Undefined when a usable credential exists, else the refusal every tool
   * call answers with. Waits at most the budget. */
  check(): Promise<SignInRefusalPayload | undefined>;
  /** Wrap `globalThis.fetch`: every request to this session's server carries
   * the current credential, and none is sent without one. */
  install(): void;
}

export function createDesktopSessionAuth(options: {
  /** The server this session talks to (MINDGRAPH_BASE_URL). */
  baseUrl: string;
  env?: NodeJS.ProcessEnv;
  budgetMs?: number;
  /** Carries the token request; default: the fetch in place now, which must
   * not be the wrapper `install()` adds. */
  fetchFn?: typeof fetch;
  log?: (line: string) => void;
}): DesktopSessionAuth {
  const env = options.env ?? process.env;
  const base = options.baseUrl.replace(/\/+$/, "");
  const server = normalizeBaseUrl(options.baseUrl);
  const budgetMs = options.budgetMs ?? CREDENTIAL_CHECK_BUDGET_MS;
  const inner = options.fetchFn ?? globalThis.fetch.bind(globalThis);
  const log = options.log ?? ((line: string) => console.error(line));
  let reported: SignInState | "ok" = "ok";

  const report = (state: SignInState | "ok", detail?: string) => {
    if (state === reported) return;
    reported = state;
    log(
      state === "ok"
        ? "[mindgraph-mcp] MindGraph sign-in is usable again."
        : `[mindgraph-mcp] MindGraph sign-in is not usable (${state})${detail ? `: ${detail}` : ""}`,
    );
  };

  const credential = async (): Promise<{ token: string; orgId?: string }> => {
    const valid = await getValidDesktopToken(env, { fetchFn: inner });
    // Only the browser sign-in is substituted. A hooks.json API key is never
    // put on this session's requests: it may be for another server or
    // account, and this session was started for the sign-in.
    if (!valid || valid.authMode !== "device_grant") {
      throw new DesktopCredentialError("needs_sign_in", "MindGraph is signed out on this desktop.");
    }
    // Never send one server's token to another.
    if (normalizeBaseUrl(valid.baseUrl) !== server) {
      throw new ConnectionChangedError(`The stored connection is for ${valid.baseUrl}, not ${base}.`);
    }
    return { token: valid.token, ...(valid.orgId ? { orgId: valid.orgId } : {}) };
  };

  const check = async (): Promise<SignInRefusalPayload | undefined> => {
    let state: SignInState | undefined;
    let detail: string | undefined;
    try {
      const outcome = await withinBudget(credential(), budgetMs);
      if (!outcome.settled) {
        state = "unreachable";
        detail = `no usable sign-in within ${budgetMs / 1000} s`;
      }
    } catch (error) {
      state = stateOf(error);
      if (!state) throw error;
      detail = error instanceof Error ? error.message : String(error);
    }
    report(state ?? "ok", detail);
    return state ? signInRefusal(state) : undefined;
  };

  const ours = (url: string) => url === base || url.startsWith(`${base}/`) || url.startsWith(`${base}?`);

  const install = () => {
    const next = globalThis.fetch.bind(globalThis);
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (!ours(url)) return next(input, init);
      // Throws instead of sending the request unauthenticated or with an
      // expired token, so nothing reaches the server without a sign-in.
      const current = await credential();
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      headers.set("Authorization", `Bearer ${current.token}`);
      // The token's own org: a new sign-in may have chosen another one.
      if (current.orgId) headers.set("X-MindGraph-Org", current.orgId);
      else headers.delete("X-MindGraph-Org");
      return next(input, { ...init, headers });
    }) as typeof fetch;
  };

  return { credential, check, install };
}
