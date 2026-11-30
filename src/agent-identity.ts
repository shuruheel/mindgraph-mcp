/**
 * Agent identity under a desktop sign-in.
 *
 * An API key leaves the agent identity to the client, which sends its stored
 * id as `agent_id`. A token from the browser sign-in is bound to one identity
 * by the server (`mcp:<client>:<user>`), and a request that names any other
 * is refused with 403 `agent_identity_mismatch`. The server uses the bound
 * identity when the request names none.
 *
 * The SDK has no per-client request hook and `agent_id` is set in many
 * places, some from tool arguments, so the rule is applied once, where every
 * request leaves the process.
 */

const INSTALLED = Symbol.for("mindgraph.boundAgentFetch");

/**
 * The routes (each a POST) where a top-level `agent_id` selects whose nodes
 * to act on instead of naming the author. The server does not check it
 * against the bound identity, so it is sent as given: removing it would
 * widen a search, make `/search/agent` (where it is required) a 400, or turn
 * a filtered delete the server refuses into an unfiltered one.
 */
export const AGENT_FILTER_ROUTES: readonly string[] = Object.freeze(["/search", "/search/agent", "/nodes/delete"]);

function isAgentFilterRoute(url: string): boolean {
  try {
    return AGENT_FILTER_ROUTES.includes(new URL(url).pathname);
  } catch {
    return false;
  }
}

/** Claims of an OAuth API token, or nothing for an API key or any other token. */
function oauthApiClaims(authorization: string | null): Record<string, unknown> | undefined {
  const token = authorization?.match(/^Bearer\s+(\S+)$/i)?.[1];
  const parts = token?.split(".");
  if (parts?.length !== 3) return;
  try {
    const claims: unknown = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    if (!claims || typeof claims !== "object" || Array.isArray(claims)) return;
    return (claims as Record<string, unknown>).token_use === "api" ? (claims as Record<string, unknown>) : undefined;
  } catch {
    return;
  }
}

/**
 * The request body the server will accept for this credential. Under an
 * agent-bound token a top-level `agent_id` becomes the identity the token
 * carries, or is removed so the server fills in the bound one. A creator
 * filter (`AGENT_FILTER_ROUTES`) and anything else is returned unchanged.
 */
export function bindAgentIdentity(body: string, authorization: string | null, url: string): string {
  if (!body.includes('"agent_id"') || isAgentFilterRoute(url)) return body;
  const claims = oauthApiClaims(authorization);
  if (!claims) return body;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return body;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !("agent_id" in parsed)) return body;
  const request = parsed as Record<string, unknown>;
  if (typeof claims.agent_id === "string" && claims.agent_id.trim()) request.agent_id = claims.agent_id;
  else delete request.agent_id;
  return JSON.stringify(request);
}

/** Wrap a fetch so requests under an agent-bound token name no other agent. */
export function withBoundAgent(fetchFn: typeof fetch): typeof fetch {
  return ((input: RequestInfo | URL, init?: RequestInit) => {
    if (typeof init?.body !== "string") return fetchFn(input, init);
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const authorization = new Headers(init.headers).get("authorization");
    const body = bindAgentIdentity(init.body, authorization, url);
    return fetchFn(input, body === init.body ? init : { ...init, body });
  }) as typeof fetch;
}

/** Apply the rule to every request this process makes. Safe to call twice. */
export function installBoundAgentFetch(): void {
  const current = globalThis.fetch as typeof fetch & { [INSTALLED]?: true };
  if (current[INSTALLED]) return;
  const wrapped = withBoundAgent(current.bind(globalThis)) as typeof fetch & { [INSTALLED]?: true };
  wrapped[INSTALLED] = true;
  globalThis.fetch = wrapped;
}
