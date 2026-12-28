import { resolveRuntimeConsent, worksAtOrganizationLevel } from "./checkout-recognition.js";
import { installBoundAgentFetch } from "./agent-identity.js";
import { createDesktopSessionAuth, withinBudget } from "./desktop-session-auth.js";
import { queryShellDaemon, shellSocketPath } from "./shell-daemon.js";
import { sessionConsent } from "./session-consent.js";
import fs from "node:fs";
import {
  consumePendingCallForSession,
  consumeUniquePendingCall,
  resolvePendingCall,
  resolvePendingCallByToolUseId,
} from "./call-ledger.js";
import { resolveServerHarnessPid } from "./peer-client.js";
import { ClaudeLegacyShimTransport, claudeChannelEnabled } from "./claude-channel.js";
import type { ResolvedPeerCaller } from "./peers-tool.js";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import type { MindGraph } from "mindgraph";
import { installCallSignalFetch } from "./call-signal.js";
import { createMindGraphClients } from "./long-operations.js";
import { BUILD_ID } from "./build-info.js";
import {
  HOME_REFUSED_EXIT_CODE,
  homeIsAccountHome,
  loadHookEnv,
  mindgraphHomeRefusal,
  stableAgentId,
} from "./hook-env.js";
import { buildMindGraphServer } from "./server.js";
import type { CredentialSource } from "./governance.js";
import { buildInstructions, CONSENT_OFF_INSTRUCTION, ORGANIZATION_LEVEL_INSTRUCTION } from "./instructions.js";
import { resolveRepositoryScope, type ScopeClient } from "./workspace-scope.js";
import path from "node:path";
import {
  gateFloorWarning,
  installedRunnerSource,
  refreshHookRunner,
  refreshOwnedAgyHooks,
  refreshOwnedClaudeHooks,
  refreshOwnedCodexHooks,
  runnerPredatesGate,
  runnerRefreshScopes,
  versionSkewNote,
} from "./hook-installer.js";
import { type ConsentDecision, type OnDecision } from "./consent.js";
import { otherRoot, refusalFor, type ConsentCheck } from "./consent-refusal.js";
import { evalBaseUrlRefusal, evalHomeRefusal, evalMode, isLoopbackUrl } from "./eval-guard.js";
import { startSkillSync } from "./skill-sync-start.js";

declare const __PACKAGE_VERSION__: string;

// ── Configuration ─────────────────────────────────────────────────────

const API_KEY = process.env.MINDGRAPH_API_KEY || "";
const BASE_URL =
  process.env.MINDGRAPH_BASE_URL || "https://api.mindgraph.cloud";

// A refused MINDGRAPH_HOME (or MINDGRAPH_REQUIRE_HOME=1 without an accepted
// one) stops the server before any MindGraph file is read.
const HOME_REFUSAL = mindgraphHomeRefusal();
if (HOME_REFUSAL) {
  console.error(`Error: ${HOME_REFUSAL.message}`);
  process.exit(HOME_REFUSED_EXIT_CODE);
}

// An evaluation run (MINDGRAPH_EVAL=1) talks only to a loopback server and
// keeps its state in its own MINDGRAPH_HOME. The server exits here, before
// hooks.json is read or any client exists, so nothing is read from the real
// ~/.mindgraph, no request is made, and the host lists this server as failed.
const EVAL_REFUSAL = evalHomeRefusal() ?? evalBaseUrlRefusal(BASE_URL);
if (EVAL_REFUSAL) {
  console.error(`Error: ${EVAL_REFUSAL}`);
  process.exit(1);
}
// Must resolve to the SAME identity as the hooks (hook-env resolution): the
// hooks claim/heartbeat leases under this id, and every tool call carries it
// as agent_id. Two different defaults meant the model's fenced writes fought
// the hook's lease on the server — an unwinnable 409 ping-pong.
const AGENT_ID =
  process.env.MINDGRAPH_AGENT_ID || loadHookEnv().agentId || stableAgentId();
const ORG_ID = process.env.MINDGRAPH_ORG_ID;
const PROFILE = process.env.MINDGRAPH_PROFILE || "general";
const HARNESS = process.env.MINDGRAPH_HARNESS || "generic";
// The coding profile reads the checkout and runs on the user's repositories,
// so it works only where the user turned MindGraph on. The general profile
// is not gated.
const GATED = PROFILE === "coding";
// The desktop-agent under a browser sign-in, or signed out: the credential
// is read for every request, so the server starts without a usable one.
const DESKTOP_AUTH = process.env.MINDGRAPH_DESKTOP_AUTH === "1";

if (!API_KEY && !DESKTOP_AUTH && !(GATED && isLoopbackUrl(BASE_URL))) {
  console.error(
    "Error: MINDGRAPH_API_KEY environment variable is required.\n" +
      "Get your API key at https://mindgraph.cloud/dashboard/settings/api-keys\n" +
      "(or skip the key: add the hosted connector https://mindgraph.cloud/mcp to your app)\n" +
      "Or run: npx mindgraph-mcp init"
  );
  process.exit(1);
}

// ── MindGraph Client ──────────────────────────────────────────────────

// Installed first, so it sees the token the refresh below puts on the request.
installBoundAgentFetch();

// Long-lived desktop-agent sessions read the sign-in on every MindGraph API
// request, refreshing an expiring token then. A request with no usable
// sign-in is not sent; every tool call answers why (desktop-session-auth.ts).
const DESKTOP_SESSION = DESKTOP_AUTH ? createDesktopSessionAuth({ baseUrl: BASE_URL }) : undefined;
DESKTOP_SESSION?.install();
// Installed last: a cancelled tool call aborts its requests, but never the
// sign-in's token refresh, which uses the fetch captured before the wrapper above.
installCallSignalFetch();

// Every request has a deadline: 60 s on the default client, 300 s on the
// client that serves the long operations (long-operations.ts).
const { client, longClient } = createMindGraphClients({
  baseUrl: BASE_URL,
  apiKey: API_KEY,
  orgId: ORG_ID,
  // Available in the companion mindgraph SDK from the D6 telemetry batch.
  // Cast keeps this repository buildable during the cross-package release
  // window where npm may still resolve the preceding SDK declaration file.
  telemetrySurface: "mcp",
} as ConstructorParameters<typeof MindGraph>[0] & { telemetrySurface: "mcp" });

// ── Server Instructions ───────────────────────────────────────────────

// The session directory is where the host started this server.
const sessionDecision = (): ConsentDecision => sessionConsent(process.cwd());
const sessionDecisionAsync = (): Promise<ConsentDecision> => resolveRuntimeConsent(process.cwd());
const START_DECISION = GATED ? sessionDecision() : undefined;
// A session that starts outside every git repository (the home folder, say)
// is not off: it works at organization level, and a call that names a
// repository folder is decided for that repository. Only for a desktop
// sign-in, or a person who has run on or off once (worksAtOrganizationLevel).
const ORGANIZATION_OPTIONS = { desktopSignIn: DESKTOP_AUTH };
const organizationLevel = (decision: ConsentDecision, cwd: unknown): boolean =>
  worksAtOrganizationLevel(decision, cwd, process.env, ORGANIZATION_OPTIONS);
const ORGANIZATION_SESSION =
  GATED && START_DECISION !== undefined && organizationLevel(START_DECISION, process.cwd());
// An organization-level session has no hook-supplied invocation_context (the
// hooks do nothing outside a repository), so its instructions drop the line
// that tells the model to omit it. Built from named sections in
// instructions.ts; test/instructions.test.ts holds every profile and harness
// under Claude Code's 4,096-character cut.
let INSTRUCTIONS = buildInstructions(PROFILE, HARNESS, { organization: ORGANIZATION_SESSION });
if (ORGANIZATION_SESSION) {
  INSTRUCTIONS += `\n\n${ORGANIZATION_LEVEL_INSTRUCTION}`;
} else if (GATED && START_DECISION?.state !== "on") {
  INSTRUCTIONS += `\n\n${CONSENT_OFF_INSTRUCTION}`;
}

/** The gate for a session that started outside every repository. A call
 * that names a folder is decided for that folder exactly as a session
 * started there would be (recognition, opt-outs, the recognition file);
 * a call that names none, or names another folder outside every
 * repository, works at organization level. */
async function organizationGate(callCwd: unknown): Promise<ConsentCheck> {
  if (callCwd === undefined) return { allowed: true, organization: true };
  const call = await resolveRuntimeConsent(callCwd);
  if (call.state === "on") return { allowed: true, decision: call };
  if (organizationLevel(call, callCwd)) return { allowed: true, organization: true };
  // A call's directory that did not resolve is never echoed back.
  return { allowed: false, payload: refusalFor(call) };
}

/** Asked on every request: `on` and `off` can run mid-session, or a desktop
 * device grant may recognize the repository automatically on open. A lookup
 * that could not be made is its own answer (`could_not_check`, retriable),
 * never "allowed" and never "off". */
const consentGate = GATED
  ? async (callCwd?: unknown): Promise<ConsentCheck> => {
      const session = await sessionDecisionAsync();
      if (session.state !== "on") {
        if (organizationLevel(session, process.cwd())) return organizationGate(callCwd);
        return { allowed: false, payload: refusalFor(session, process.cwd()) };
      }
      if (callCwd === undefined) return { allowed: true, decision: session };
      const call = await resolveRuntimeConsent(callCwd);
      if (call.state !== "on") {
        // A call's directory that did not resolve is never echoed back.
        return { allowed: false, payload: refusalFor(call) };
      }
      if (call.root !== session.root) {
        return { allowed: false, payload: otherRoot(session, call) };
      }
      return { allowed: true, decision: call };
    }
  : undefined;

// Self-heal the pinned hook runner: the registration floats on `npx
// @latest`, so the freshest code in the system is this server — let it
// refresh the runner (and the owned hook entries' timeout budgets) instead
// of asking every machine to re-run install-hooks after each release. The
// bundled cli.js ships as a sibling of this file; in dev/test there is no
// sibling bundle and the refresh is a no-op.
//
// Which entries it may rewrite is decided in runnerRefreshScopes; it never
// writes when $HOME is not the account's home directory. An evaluation run
// never self-heals: the trial's runner and settings are the ones its harness
// installed, whatever MINDGRAPH_HOOK_AUTOUPDATE says.
const INSIDE_CONSENT = START_DECISION?.state === "on";
// The runner is copied only from an installed bundle (the package's or
// npm's), never from a working tree, and only when its build id differs.
const RUNNER_SOURCE = path.join(__dirname, "cli.js");
const REFRESH_SCOPES = (() => {
  if (evalMode() || !installedRunnerSource(RUNNER_SOURCE)) return undefined;
  try {
    return runnerRefreshScopes(
      INSIDE_CONSENT,
      !INSIDE_CONSENT && runnerPredatesGate(),
      homeIsAccountHome(),
    );
  } catch {
    return undefined;
  }
})();
const RUNNER_REFRESH = (() => {
  if (!REFRESH_SCOPES) return undefined;
  try {
    return refreshHookRunner(BUILD_ID, RUNNER_SOURCE);
  } catch {
    return undefined;
  }
})();
if (RUNNER_REFRESH?.refreshed && REFRESH_SCOPES) {
  const refreshedSettings = (() => {
    try {
      return [
        ...refreshOwnedClaudeHooks(undefined, undefined, REFRESH_SCOPES),
        ...refreshOwnedCodexHooks(undefined, undefined, REFRESH_SCOPES),
        ...refreshOwnedAgyHooks(undefined, undefined, REFRESH_SCOPES),
      ];
    } catch {
      return [] as string[];
    }
  })();
  console.error(
    `[mindgraph-mcp] refreshed pinned hook runner ` +
      `${RUNNER_REFRESH.runnerVersion ? `v${RUNNER_REFRESH.runnerVersion}` : "(pre-sidecar)"}` +
      ` → v${__PACKAGE_VERSION__}` +
      (refreshedSettings.length > 0
        ? `; refreshed owned hook entries in ${refreshedSettings.join(", ")}`
        : ""),
  );
}

// A runner below the consent floor that stayed (MINDGRAPH_HOOK_AUTOUPDATE=off,
// or a failed refresh) ignores consent: say so.
const GATE_WARNING = (() => {
  try {
    return gateFloorWarning();
  } catch {
    return undefined;
  }
})();
if (GATE_WARNING) console.error(`[mindgraph-mcp] ${GATE_WARNING}`);

// Hook/server version skew: after a successful refresh the sidecar matches
// and this stays silent; it fires only when the self-heal was opted out,
// guarded (downgrade), or failed — a 0.14-era runner silently served
// 0.17-era sessions for two weeks before these checks existed.
const HOOK_SKEW_NOTE = (() => {
  try {
    return versionSkewNote(__PACKAGE_VERSION__);
  } catch {
    return undefined;
  }
})();
if (HOOK_SKEW_NOTE) {
  INSTRUCTIONS += `\n\n${HOOK_SKEW_NOTE}`;
  console.error(`[mindgraph-mcp] ${HOOK_SKEW_NOTE}`);
}

// ── MCP Server ────────────────────────────────────────────────────────

// Picks the remedy a refused call names: sign in again, or another key.
const CREDENTIAL: CredentialSource =
  process.env.MINDGRAPH_DESKTOP_AUTH === "1" ? "device_grant" : API_KEY ? "api_key" : "none";

const GOVERNANCE_CONFIG = {
  baseUrl: BASE_URL,
  apiKey: API_KEY,
  orgId: ORG_ID,
  agentId: AGENT_ID,
  credential: CREDENTIAL,
  get disabled() {
    return process.env.MINDGRAPH_GOVERNANCE === "off";
  },
};

const MEMORY_RUNTIME_CONFIG = {
  serverVersion: __PACKAGE_VERSION__,
  baseUrl: BASE_URL,
  profile: PROFILE,
  harness: HARNESS,
  orgId: ORG_ID,
  agentId: AGENT_ID,
  // Workspace scope is a coding-setup feature, and comes from the pinned set
  // only: no workspace file is discovered and no git runs. The general
  // profile has none.
  ...(GATED
    ? {
        resolveWorkspaceScope: async (agentId: string, callDecision?: OnDecision) => {
          // A session started outside every repository uses the decision of
          // the repository folder the call named.
          const session = await sessionDecisionAsync();
          const decision = session.state === "on" ? session : (callDecision ?? session);
          if (decision.state !== "on") {
            return { uids: [], names: {}, failures: ["MindGraph is off here"] };
          }
          return resolveRepositoryScope(
            decision.directory,
            client as unknown as ScopeClient,
            agentId,
            { repositories: decision.repositories },
          );
        },
      }
    : {}),
};

// Tools, prompts and resources are wired in server.ts, shared with the hosted
// mode; this entry only supplies what it reads from the environment.
// A factory, not an instance: the stdio entry pins one server per connection
// to the era the client opens with (2026-07-28 envelope, or the 2025
// `initialize` handshake), and may build a discarded probe instance first.
const HARNESS_PID = resolveServerHarnessPid(HARNESS, process.env);
const CLAUDE_CHANNEL_ON = claudeChannelEnabled({
  profile: PROFILE,
  hosted: false,
  harness: HARNESS,
  env: process.env,
});

function resolvePeerCallerForStdio(
  originalArgs: Record<string, unknown>,
  meta: { toolUseId?: string },
): ResolvedPeerCaller {
  const projectDir = process.env.CLAUDE_PROJECT_DIR || process.cwd();
  // 1. Claude Code exact `_meta["claudecode/toolUseId"]` <-> `PreToolUse.tool_use_id` (consumed on resolve).
  if (meta.toolUseId) {
    const matched = resolvePendingCallByToolUseId(meta.toolUseId, {
      consume: true,
      projectDir: ORGANIZATION_SESSION ? projectDir : undefined,
      requireProjectDir: ORGANIZATION_SESSION,
    });
    if (matched) {
      return {
        status: "resolved",
        harnessSessionId: matched.harnessSessionId,
        projectDir: matched.projectDir,
        source: "tool_use_id",
      };
    }
  }

  // 2. Codex adapter-injected `invocation_context.harnessSessionId` from `PreToolUse.updatedInput`,
  // verified and consumed against the per-session call-ledger record so models on 1:N hosts cannot forge it.
  if (HARNESS === "codex") {
    const inv =
      originalArgs.invocation_context &&
      typeof originalArgs.invocation_context === "object" &&
      !Array.isArray(originalArgs.invocation_context)
        ? (originalArgs.invocation_context as Record<string, unknown>)
        : undefined;
    const candidateId =
      inv && inv.injectedBy === "hook" && typeof inv.harnessSessionId === "string"
        ? inv.harnessSessionId
        : undefined;
    if (candidateId) {
      const stripped = Object.fromEntries(
        Object.entries(originalArgs).filter(([k]) => k !== "invocation_context"),
      );
      const verified = consumePendingCallForSession(
        "mindgraph_peers",
        stripped,
        candidateId,
        { consume: true },
      );
      if (verified) {
        return {
          status: "resolved",
          harnessSessionId: verified.harnessSessionId,
          harness: "codex",
          projectDir: verified.projectDir,
          source: "codex_hook",
        };
      }
    }
  }

  // 3. Antigravity consumed PreToolUse call-ledger correlation (matching
  // `call_mcp_tool` or direct `mindgraph_peers` recorded with conversationId + input.cwd).
  if (HARNESS === "antigravity") {
    const stripped = Object.fromEntries(
      Object.entries(originalArgs).filter(([k]) => k !== "invocation_context"),
    );
    const matched = consumeUniquePendingCall("mindgraph_peers", stripped, {
      projectDir: process.cwd(),
      consume: true,
    });
    if (matched.status === "unique") {
      return {
        status: "resolved",
        harnessSessionId: matched.call.harnessSessionId,
        harness: "antigravity",
        projectDir: matched.call.projectDir,
        source: "agy_hook",
      };
    }
    if (matched.status === "ambiguous") {
      return {
        status: "ambiguous",
        reason:
          "Multiple Antigravity sessions have pending identical mindgraph_peers calls in this checkout.",
      };
    }
  }

  return { status: "unresolved" };
}

const buildServer = () => buildMindGraphServer({
  client,
  longClient,
  serverVersion: __PACKAGE_VERSION__,
  instructions: INSTRUCTIONS,
  profile: PROFILE,
  agentId: AGENT_ID,
  governance: GOVERNANCE_CONFIG,
  memory: MEMORY_RUNTIME_CONFIG,
  // An organization-level session takes a hook record only from its own
  // project directory: a record from a session in some repository, for the
  // same call, would otherwise decide which repository this call runs for.
  resolveHookFields: (name, args, meta) => {
    if (meta?.toolUseId) {
      const exact = resolvePendingCallByToolUseId(meta.toolUseId, {
        consume: false,
        ...(ORGANIZATION_SESSION
          ? { projectDir: process.env.CLAUDE_PROJECT_DIR || process.cwd(), requireProjectDir: true }
          : {}),
      });
      if (exact) return exact.fills;
    }
    return resolvePendingCall(
      name,
      args,
      ORGANIZATION_SESSION
        ? { projectDir: process.env.CLAUDE_PROJECT_DIR || process.cwd(), requireProjectDir: true }
        : {},
    );
  },
  peers: {
    harness: HARNESS,
    baseUrl: process.env.MINDGRAPH_BASE_URL || undefined,
    orgId: ORG_ID,
    apiKey: API_KEY || undefined,
    desktopAuth: DESKTOP_AUTH,
    harnessPid: HARNESS_PID.pid,
    harnessPidAuthoritative: HARNESS_PID.authoritative,
    resolveCaller: resolvePeerCallerForStdio,
  },
  ...(CLAUDE_CHANNEL_ON
    ? {
        claudeChannel: {
          env: process.env,
          cwd: process.cwd(),
          harnessPid: HARNESS_PID.pid,
          harnessPidAuthoritative: HARNESS_PID.authoritative,
          baseUrl: process.env.MINDGRAPH_BASE_URL || undefined,
          orgId: ORG_ID,
          apiKey: API_KEY || undefined,
          desktopAuth: DESKTOP_AUTH,
          checkConsent: sessionDecisionAsync,
        },
      }
    : {}),
  ...(consentGate ? { consent: consentGate } : {}),
  ...(DESKTOP_SESSION ? { signInCheck: DESKTOP_SESSION.check } : {}),
});

// ── Start ─────────────────────────────────────────────────────────────

/** The longest the startup lookup may hold the app's `initialize` (Codex
 * gives a server about 10 s). Whatever it has not learned by then, every
 * call checks again. */
const STARTUP_LOOKUP_BUDGET_MS = 2_500;

/** This directory's decision before serving, or undefined when it cannot be
 * known yet: signed out, a refused sign-in, or a Cloud that is slow or
 * unreachable. Signed out, nothing is looked up at all. */
async function startupDecision(): Promise<ConsentDecision | undefined> {
  if (!DESKTOP_SESSION) return sessionDecisionAsync();
  const session = DESKTOP_SESSION;
  const lookup = (async () => ((await session.check()) ? undefined : sessionDecisionAsync()))();
  try {
    const outcome = await withinBudget(lookup, STARTUP_LOOKUP_BUDGET_MS);
    return outcome.settled ? outcome.value : undefined;
  } catch (error) {
    // Never a reason not to start: each call meets the same failure and reports it.
    console.error(`[mindgraph-mcp] startup check failed: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}

/** How long after the server starts the first skill sync pass is started. */
const SKILL_SYNC_START_DELAY_MS = 2_000;

async function main() {
  if (GATED) {
    const resolved = START_DECISION?.state === "on" ? START_DECISION : await startupDecision();
    if (!resolved || (resolved.state !== "on" && resolved.reason === "could_not_check")) {
      // "Off" would be a guess (a lookup that did not finish, or failed), and
      // the instructions hold for the whole connection; each call checks
      // again and answers for itself.
      INSTRUCTIONS = INSTRUCTIONS.replace(`\n\n${CONSENT_OFF_INSTRUCTION}`, "");
    } else if (resolved.state === "on") {
      if (START_DECISION?.state !== "on") {
        INSTRUCTIONS = INSTRUCTIONS.replace(`\n\n${CONSENT_OFF_INSTRUCTION}`, "");
      }
      if (!evalMode()) {
        // Best-effort fire-and-forget notification so the Omarchy bar shows the active repo.
        // Only connect when shell.sock actually exists, preserving zero-socket invariants elsewhere.
        const sock = shellSocketPath();
        if (fs.existsSync(sock)) {
          void queryShellDaemon(
            sock,
            {
              id: "active-project",
              method: "report_active_project",
              params: {
                name: path.basename(resolved.root),
                repo_id: resolved.repo?.repo_id,
                space_uid: resolved.space_uid,
                harness: HARNESS,
              },
            },
            250,
          ).catch(() => {});
        }
      }
    }
  }
  serveStdio(buildServer, {
    ...(CLAUDE_CHANNEL_ON ? { transport: new ClaudeLegacyShimTransport() } : {}),
    onerror: (error) => console.error("MindGraph MCP transport error:", error.message),
  });
  // Personal skill sync: one detached pass shortly after the server starts
  // and one as this process exits. Each is a single spawn; nothing here
  // waits for it or reads it. The first is held back so that neither the
  // spawn nor the new process's start-up sits in front of the app's first
  // requests (measured: about 3 ms on the first answer when it was not).
  setTimeout(() => startSkillSync(), SKILL_SYNC_START_DELAY_MS).unref();
  process.once("exit", () => {
    startSkillSync();
  });
  console.error(
    `MindGraph MCP server v${__PACKAGE_VERSION__} running on stdio (${BASE_URL})`
  );
}

/** Settles once the server answers on stdio; the desktop-agent starts its
 * background work (the automatic link) after it. */
export const serving: Promise<void> = main().catch((error) => {
  console.error("Fatal error:", error);
  process.exit(1);
});
