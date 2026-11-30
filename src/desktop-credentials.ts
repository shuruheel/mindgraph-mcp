import { isLoopbackUrl } from "./eval-guard.js";
import {
  DesktopCredentialError,
  desktopSignInRequired,
  getValidDesktopToken,
  loadDeviceAuth,
  type DesktopCredentialProblem,
  type TokenRefreshFn,
} from "./device-auth.js";
import { loadHookEnv, mindgraphConfigDir, stableAgentId } from "./hook-env.js";

export const DEFAULT_CLOUD_API = "https://api.mindgraph.cloud";

export interface DesktopCredentials {
  baseUrl: string;
  apiKey?: string;
  orgId?: string;
  agentId: string;
  source: "device_grant" | "api_key" | "loopback" | "none";
  /** For a device grant: the grant and account it was issued for. These, not
   * the rotating token, say whether the connection changed. */
  grantId?: string;
  accountId?: string;
  /**
   * Set when the stored sign-in could not be refreshed: `needs_sign_in`
   * (refused; only a new sign-in helps) or `unreachable` (try again later).
   * `apiKey` is then the stored, expired token, as the synchronous resolver
   * reports it, and must not be used for a request.
   */
  problem?: DesktopCredentialProblem;
  /** The refresh failure, for logs and health records. */
  problemDetail?: string;
}

/**
 * Synchronously resolve desktop credentials, preferring a PKCE device grant in
 * `device-auth.json` over static `hooks.json` credentials. Does not refresh an
 * expired device token; use `resolveDesktopCredentials()` in async call sites.
 */
export function resolveDesktopCredentialsSync(
  env: NodeJS.ProcessEnv = process.env,
): DesktopCredentials {
  const dir = mindgraphConfigDir(env).dir;
  const stored = loadHookEnv(dir);
  const agentId = stored.agentId || stableAgentId();
  const device = loadDeviceAuth(env);
  if (device) {
    return {
      baseUrl: device.baseUrl,
      apiKey: device.accessToken,
      orgId: device.orgId ?? stored.orgId,
      agentId,
      source: "device_grant",
      ...(device.grantId ? { grantId: device.grantId } : {}),
      ...(device.accountId ? { accountId: device.accountId } : {}),
    };
  }
  const baseUrl = stored.baseUrl || DEFAULT_CLOUD_API;
  if (stored.apiKey) {
    return {
      baseUrl,
      apiKey: stored.apiKey,
      orgId: stored.orgId,
      agentId,
      source: "api_key",
    };
  }
  if (isLoopbackUrl(baseUrl)) {
    return {
      baseUrl,
      orgId: stored.orgId,
      agentId,
      source: "loopback",
    };
  }
  return {
    baseUrl,
    orgId: stored.orgId,
    agentId,
    source: "none",
  };
}

/**
 * Resolve desktop credentials for runtime callers (hooks, `desktop welcome`
 * and the desktop menu). When a PKCE device grant is present, transparently
 * refreshes expiring tokens under `token.lock`.
 *
 * A refresh that fails does not throw: the stored record comes back with
 * `problem` set, so a caller can offer a new sign-in, or fail open, instead
 * of stopping. Any other error (a refused `MINDGRAPH_HOME`) still throws.
 *
 * `refresh: "never"` (hooks): no refresh and no network call. An expired
 * token comes back with `problem` set and a `token-expired` detail.
 */
export async function resolveDesktopCredentials(
  env: NodeJS.ProcessEnv = process.env,
  opts: { refresh?: TokenRefreshFn | "auto" | "never"; now?: () => number; fetchFn?: typeof fetch } = {},
): Promise<DesktopCredentials> {
  const dir = mindgraphConfigDir(env).dir;
  const stored = loadHookEnv(dir);
  const agentId = stored.agentId || stableAgentId();
  const device = loadDeviceAuth(env);
  if (device) {
    let valid: Awaited<ReturnType<typeof getValidDesktopToken>>;
    try {
      valid = await getValidDesktopToken(env, opts);
    } catch (error) {
      if (!(error instanceof DesktopCredentialError)) throw error;
      return { ...resolveDesktopCredentialsSync(env), problem: error.code, problemDetail: error.message };
    }
    if (valid) {
      return {
        ...resolveDesktopCredentialsSync(env),
        baseUrl: valid.baseUrl,
        apiKey: valid.token,
        orgId: valid.orgId ?? stored.orgId,
        agentId,
        source: valid.authMode,
      };
    }
    if (opts.refresh === "never") {
      const refused = desktopSignInRequired(env);
      return {
        ...resolveDesktopCredentialsSync(env),
        problem: refused ? "needs_sign_in" : "unreachable",
        problemDetail: refused
          ? `MindGraph refused the stored sign-in (${refused.reason}).`
          : "token-expired: the stored MindGraph token has expired; the MindGraph service renews it.",
      };
    }
    return {
      baseUrl: device.baseUrl,
      apiKey: device.accessToken,
      orgId: device.orgId ?? stored.orgId,
      agentId,
      source: "device_grant",
    };
  }
  return resolveDesktopCredentialsSync(env);
}
