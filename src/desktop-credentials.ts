import { isLoopbackUrl } from "./eval-guard.js";
import { getValidDesktopToken, loadDeviceAuth, type TokenRefreshFn } from "./device-auth.js";
import { loadHookEnv, mindgraphConfigDir, stableAgentId } from "./hook-env.js";

export const DEFAULT_CLOUD_API = "https://api.mindgraph.cloud";

export interface DesktopCredentials {
  baseUrl: string;
  apiKey?: string;
  orgId?: string;
  agentId: string;
  source: "device_grant" | "api_key" | "loopback" | "none";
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
 * Resolve desktop credentials for runtime callers (MCP `desktop-agent`, hooks,
 * checkout resolver). When a PKCE device grant is present, transparently
 * refreshes expiring tokens under `token.lock`.
 */
export async function resolveDesktopCredentials(
  env: NodeJS.ProcessEnv = process.env,
  opts: { refresh?: TokenRefreshFn; now?: () => number; fetchFn?: typeof fetch } = {},
): Promise<DesktopCredentials> {
  const dir = mindgraphConfigDir(env).dir;
  const stored = loadHookEnv(dir);
  const agentId = stored.agentId || stableAgentId();
  const device = loadDeviceAuth(env);
  if (device) {
    const valid = await getValidDesktopToken(env, opts);
    if (valid) {
      return {
        baseUrl: valid.baseUrl,
        apiKey: valid.token,
        orgId: valid.orgId ?? stored.orgId,
        agentId,
        source: valid.authMode,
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
