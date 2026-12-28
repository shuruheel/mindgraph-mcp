// The MCP server wiring shared by the stdio entry (`index.ts`) and the hosted
// Streamable HTTP mode (`mindgraph-mcp/server`, spec D5/D6). This module has
// no load-time side effects: everything the handlers close over arrives in a
// `ServerWiring`, so a hosted route can build one Server per request.
import {
  createMcpHandler,
  isLegacyRequest,
  Server,
  WebStandardStreamableHTTPServerTransport,
} from "@modelcontextprotocol/server";
import type { MindGraph } from "mindgraph";
import {
  createGeneratedToolsEntry,
  getGeneratedTools,
  handleGeneratedTool,
  type GeneratedToolsEntry,
} from "./generated-tools.js";
import {
  checkMcpGovernance,
  createGovernanceLatch,
  type CredentialSource,
  type GovernanceConfig,
  type GovernanceLatch,
} from "./governance.js";
import {
  decorateHostedTool,
  handleHostedTool,
  hostedInstructions,
  HOSTED_TOOL_NAMES,
  HOSTED_TOOLS,
  type HostedIdentity,
} from "./hosted-tools.js";
import type { MemoryRuntimeConfig } from "./memory-tool.js";
import { getPrompt, PROMPTS } from "./prompts.js";
import { RESOURCES, RESOURCE_TEMPLATES, readGovernedResource } from "./resources.js";
import { SKILL_TOOL, describeCaptureForSuggestions, handleSkillTool, skillsAvailable } from "./skill-tool.js";
import { handleTool, localCodingToolRefusal, repositoryScopedAction, toolsForProfile } from "./tools.js";
import { handlePeersTool, type PeerToolRuntime, type ResolvedPeerCaller } from "./peers-tool.js";
import { attachClaudeChannelLifecycle, type ClaudeChannelConfig } from "./claude-channel.js";
import type { ToolRuntime } from "./job-wait.js";
import { withCallSignal } from "./call-signal.js";
import { isLongOperation } from "./long-operations.js";
import type { OnDecision } from "./consent.js";
import {
  noConsentDecision,
  refusalResult,
  repositoryFolderNeeded,
  type ConsentCheck,
} from "./consent-refusal.js";
import { signInRefusalResult, type SignInRefusalPayload } from "./sign-in-refusal.js";

export type { GeneratedToolsEntry, GovernanceLatch };

/** Everything the request handlers close over. */
export interface ServerWiring {
  client: MindGraph;
  /** Serves the operations long-operations.ts lists, with a longer request
   * deadline; omitted → `client` serves them too. */
  longClient?: MindGraph;
  /** Fields a local harness hook recorded for a call (see call-ledger.ts).
   * Injected by the stdio entry so this module stays free of node:fs for the
   * hosted bundle. */
  resolveHookFields?: (
    name: string,
    args: Record<string, unknown>,
    meta?: { toolUseId?: string },
  ) => Record<string, unknown> | undefined;
  /** Local peer messaging wiring (stdio coding profile only). */
  peers?: Omit<PeerToolRuntime, "consent" | "signal" | "caller"> & {
    resolveCaller?: (
      args: Record<string, unknown>,
      meta: { toolUseId?: string; hookFields?: Record<string, unknown> },
    ) => ResolvedPeerCaller;
  };
  /** Opt-in Claude Code live channel push wiring (stdio coding profile + MINDGRAPH_CLAUDE_CHANNEL=1 only). */
  claudeChannel?: ClaudeChannelConfig;
  serverVersion: string;
  instructions: string;
  /** "coding" lists and runs mindgraph_code / mindgraph_sync (stdio only:
   * hosted mode refuses them whatever this says). The stdio entry passes
   * MINDGRAPH_PROFILE read once at start; the hosted entry passes "general". */
  profile: string;
  /** Trusted agent identity: the default in stdio mode, the only one in hosted mode. */
  agentId: string;
  governance: GovernanceConfig;
  memory: MemoryRuntimeConfig;
  /** Manifest cache; omitted → the process-wide entry (stdio). */
  generatedTools?: GeneratedToolsEntry;
  /** Present in hosted mode: adds search/fetch/whoami and the attribution rule (D4). */
  hosted?: HostedIdentity & { log?: (event: Record<string, unknown>) => void };
  /** The local coding profile's consent gate, asked on every tools/list,
   * tools/call and resources/read. `callCwd` is a call's
   * invocation_context.cwd when it carries one. The stdio entry supplies it
   * for the coding profile; a local coding server without it refuses
   * everything. Hosted mode and the general profile are not gated. */
  consent?: (callCwd?: unknown) => ConsentCheck | Promise<ConsentCheck>;
  /** The desktop sign-in, asked before the consent gate on every tools/list,
   * tools/call and resources/read: undefined when a usable credential
   * exists, else the answer each of them gives (sign in again, unreachable).
   * Supplied by the stdio entry for the desktop-agent only. */
  signInCheck?: () => Promise<SignInRefusalPayload | undefined>;
}

/** A call's own directory: `invocation_context.cwd` when the key is there
 * (any value, so a malformed one is refused rather than ignored). */
function callDirectory(args: Record<string, unknown> | undefined): unknown {
  const context = args?.invocation_context;
  if (!context || typeof context !== "object" || Array.isArray(context)) return undefined;
  return (context as Record<string, unknown>).cwd;
}

export function buildMindGraphServer(wiring: ServerWiring): Server {
  const { client, hosted } = wiring;
  // Fail closed: the local coding profile never runs ungated.
  const gate = hosted
    ? undefined
    : (wiring.consent ??
      (wiring.profile === "coding"
        ? (): ConsentCheck => ({ allowed: false, payload: noConsentDecision() })
        : undefined));
  const claudeChannelActive =
    !hosted && wiring.profile === "coding" && Boolean(wiring.claudeChannel);
  const server = new Server(
    { name: "mindgraph", version: wiring.serverVersion },
    {
      capabilities: {
        tools: {},
        resources: {},
        prompts: {},
        ...(claudeChannelActive ? { experimental: { "claude/channel": {} } } : {}),
      },
      instructions: wiring.instructions,
    },
  );
  if (claudeChannelActive && wiring.claudeChannel) {
    attachClaudeChannelLifecycle(server, wiring.claudeChannel);
  }

  server.setRequestHandler('tools/list', async () => {
    // Where MindGraph is off, or has no usable sign-in, only the static list:
    // fetching the ontology's tools is a request.
    if (wiring.signInCheck && (await wiring.signInCheck())) return { tools: toolsForProfile(wiring.profile) };
    if (gate && !(await gate()).allowed) return { tools: toolsForProfile(wiring.profile) };
    // Static tools + per-object-type read tools generated from the active
    // ontology (never throws — empty set if the manifest endpoint is absent).
    // A chat app is offered the member's skills only where the organization
    // has them: asked alongside the ontology's tools and remembered.
    const [generated, skills] = await Promise.all([
      getGeneratedTools(client, wiring.generatedTools),
      hosted ? skillsAvailable(client, hosted.orgId) : Promise.resolve(false),
    ]);
    const tools = [...toolsForProfile(wiring.profile), ...generated.tools];
    if (!hosted) return { tools };
    return {
      tools: [
        ...tools.map((tool) =>
          decorateHostedTool(skills ? describeCaptureForSuggestions(tool) : tool, generated.byName.has(tool.name)),
        ),
        ...HOSTED_TOOLS.map((tool) => decorateHostedTool(tool)),
        ...(skills ? [decorateHostedTool(SKILL_TOOL)] : []),
      ],
    };
  });

  server.setRequestHandler('tools/call', async (request, ctx) => {
    const { name, arguments: args } = request.params;
    const requestMeta =
      (request.params as { _meta?: Record<string, unknown> })._meta ??
      ((ctx as CallContext | undefined)?.mcpReq?._meta as Record<string, unknown> | undefined);
    const toolUseId =
      typeof requestMeta?.["claudecode/toolUseId"] === "string"
        ? requestMeta["claudecode/toolUseId"]
        : undefined;

    // mindgraph_code, mindgraph_sync, and mindgraph_peers are local-only coding
    // tools. Refused in every other profile and always in hosted mode, before
    // any hook lookup, governance probe or graph call.
    const refusal = localCodingToolRefusal(name, {
      profile: wiring.profile,
      hosted: Boolean(hosted),
    });
    if (refusal) {
      hosted?.log?.({ event: "tool_refused", tool: name, agent_id: wiring.agentId, code: "not_available" });
      return refusal;
    }

    // Without a usable sign-in nothing is looked up or sent: recognition,
    // governance and the tool all need one. Local same-machine peers stay
    // usable when Cloud is merely unreachable.
    const signIn = await wiring.signInCheck?.();
    if (signIn && !(name === "mindgraph_peers" && signIn.code === "unreachable")) {
      return signInRefusalResult(signIn);
    }

    // Where MindGraph is off nothing else runs: no hook lookup, governance
    // probe, ontology fetch or tool. Reads are refused too; each one is a
    // request. A call that names its own directory must be on as well,
    // under the same root as this server's session.
    let decision: OnDecision | undefined;
    let organization = false;
    const modelCwd = callDirectory(args as Record<string, unknown> | undefined);
    if (gate) {
      const check = await gate(modelCwd);
      if (!check.allowed) return refusalResult(check.payload);
      decision = check.decision;
      organization = check.organization === true;
    }

    const originalArgs = (args as Record<string, unknown>) || {};
    const hookFields =
      hosted || name === "mindgraph_peers"
        ? undefined
        : wiring.resolveHookFields?.(name, originalArgs, { toolUseId });
    const rawArgs = {
      ...originalArgs,
      // H1: session, lease and invocation fields the local hook recorded for
      // this exact call (stdio only; hosted mode has no local hook).
      ...(hookFields ?? {}),
    };
    // The hook may have supplied the call's directory; check it the same way.
    if (gate) {
      const hookCwd = callDirectory(rawArgs);
      if (hookCwd !== modelCwd) {
        const check = await gate(hookCwd);
        if (!check.allowed) return refusalResult(check.payload);
        decision = check.decision;
        organization = check.organization === true;
      }
    }
    // At organization level (a session started outside every repository,
    // and a call that names no repository folder), an action that needs a
    // repository asks for its folder before anything is sent.
    if (organization) {
      const folderNeeded = repositoryScopedAction(name, rawArgs);
      if (folderNeeded) return refusalResult(repositoryFolderNeeded(folderNeeded));
    }

    // Local peer messaging reads/writes zero graph nodes and enforces its own
    // consent, namespace, hop-cap, and pause controls. Short-circuit before
    // getGeneratedTools / checkMcpGovernance so local peers work 100% offline.
    if (!hosted && name === "mindgraph_peers") {
      const caller = wiring.peers?.resolveCaller
        ? wiring.peers.resolveCaller(originalArgs, { toolUseId, hookFields })
        : ({ status: "unresolved" } as ResolvedPeerCaller);
      if (gate && caller.status === "resolved" && caller.projectDir && caller.projectDir !== modelCwd) {
        const check = await gate(caller.projectDir);
        if (!check.allowed) return refusalResult(check.payload);
        decision = check.decision;
        organization = check.organization === true;
        if (organization) {
          const folderNeeded = repositoryScopedAction(name, rawArgs);
          if (folderNeeded) return refusalResult(repositoryFolderNeeded(folderNeeded));
        }
      }
      const runtime = toolRuntime(ctx, false, wiring.profile, decision, wiring.governance.credential, organization);
      return withCallSignal(runtime.signal, () =>
        handlePeersTool(rawArgs, {
          harness: wiring.peers?.harness ?? wiring.memory.harness ?? "generic",
          baseUrl: wiring.peers?.baseUrl ?? wiring.governance.baseUrl,
          orgId: wiring.peers?.orgId ?? wiring.governance.orgId,
          apiKey: wiring.peers?.apiKey ?? wiring.governance.apiKey,
          desktopAuth: wiring.peers?.desktopAuth,
          env: wiring.peers?.env,
          harnessPid: wiring.peers?.harnessPid,
          harnessPidAuthoritative: wiring.peers?.harnessPidAuthoritative,
          broker: wiring.peers?.broker,
          tenantNs: wiring.peers?.tenantNs,
          consent: decision,
          signal: runtime.signal,
          caller,
        }),
      );
    }
    // Inject default agent_id if not provided. Static tools declare agent_id;
    // generated ontology tools do not, and their schemas reject it — so the
    // injected copy is kept separate from the args they receive.
    const toolArgs = { ...rawArgs };
    let governanceConfig = wiring.governance;
    if (hosted) {
      // D4: in hosted mode the argument is model output and prompt-injectable.
      // The identity is always the signed-in member; a supplied value is kept
      // only as an untrusted label in the call metadata.
      const requested = rawArgs.agent_id;
      delete rawArgs.agent_id;
      toolArgs.agent_id = wiring.agentId;
      if (requested !== undefined) {
        governanceConfig = {
          ...governanceConfig,
          context: { ...governanceConfig.context, requested_agent_id: String(requested) },
        };
      }
      hosted.log?.({
        event: "tool_call",
        tool: name,
        agent_id: wiring.agentId,
        ...(requested !== undefined ? { requested_agent_id: String(requested) } : {}),
      });
      // whoami reads nothing from the graph; there is nothing to govern.
      if (name === "whoami") return handleHostedTool(name, toolArgs, client, hosted);
    } else if (!toolArgs.agent_id) {
      toolArgs.agent_id = wiring.agentId;
    }

    // The manifest is read first (it is cached, and tools/list has usually
    // fetched it): a generated tool's descriptor says what it does, which is
    // what governance classifies, since its name carries a hash, not a verb.
    const generated = await getGeneratedTools(client, wiring.generatedTools);
    const desc = generated.byName.get(name);
    const governance = await checkMcpGovernance(name, toolArgs, governanceConfig, desc);
    if (!governance.allowed) {
      return {
        content: [{ type: "text", text: JSON.stringify({ error: governance.message, ...governance }) }],
        isError: true,
      };
    }

    // From here on the call's requests are aborted when the caller cancels it.
    const runtime = toolRuntime(ctx, Boolean(hosted), wiring.profile, decision, wiring.governance.credential, organization);
    return withCallSignal(runtime.signal, async () => {
      // Route schema-qualified generated ontology tools, including relation-role
      // reads and the structured composite.
      if (desc) {
        return handleGeneratedTool(client, desc, rawArgs);
      }

      if (hosted && HOSTED_TOOL_NAMES.has(name)) {
        return handleHostedTool(name, toolArgs, client, hosted);
      }
      if (hosted && name === SKILL_TOOL.name) return handleSkillTool(toolArgs, client);
      const callClient = wiring.longClient && isLongOperation(name, toolArgs) ? wiring.longClient : client;
      return handleTool(callClient, name, toolArgs, wiring.memory, runtime);
    });
  });

  server.setRequestHandler('prompts/list', async () => {
    return { prompts: PROMPTS };
  });

  server.setRequestHandler('prompts/get', async (request) => {
    const { name, arguments: args } = request.params;
    return getPrompt(name, args);
  });

  server.setRequestHandler('resources/list', async () => {
    return { resources: RESOURCES };
  });

  server.setRequestHandler('resources/templates/list', async () => {
    return { resourceTemplates: RESOURCE_TEMPLATES };
  });

  server.setRequestHandler('resources/read', async (request) => {
    const signIn = await wiring.signInCheck?.();
    if (signIn) throw new Error(JSON.stringify(signIn));
    const check = await gate?.();
    if (check && !check.allowed) throw new Error(JSON.stringify(check.payload));
    return readGovernedResource(
      client,
      request.params.uri,
      wiring.governance,
      wiring.memory,
    );
  });

  return server;
}

// ── Hosted mode ───────────────────────────────────────────────────────

export interface MindGraphServerOptions {
  /** SDK client already authenticated with the exchanged API token. */
  client: MindGraph;
  /** The exchanged API token; used by the governance probe in place of an API key. */
  bearer: string;
  baseUrl: string;
  orgId: string;
  orgName?: string;
  /** `mcp:{client_host}:{user_id}`; overwrites agent_id on every call (D4). */
  agentId: string;
  user: { id: string; name?: string; email?: string };
  profile: "general";
  harness: "hosted";
  instructions?: string;
  serverVersion: string;
  /** Skip the governance checkpoint (the stdio MINDGRAPH_GOVERNANCE=off knob). */
  governanceDisabled?: boolean;
  /** Per-org caches owned by the route; one entry per org, same TTLs as stdio. */
  caches: {
    generatedTools: Map<string, GeneratedToolsEntry>;
    governance: Map<string, GovernanceLatch>;
  };
  /** Structured call log (never receives the bearer). */
  log?: (event: Record<string, unknown>) => void;
}

function perOrg<T>(map: Map<string, T>, orgId: string, create: () => T): T {
  let entry = map.get(orgId);
  if (!entry) {
    entry = create();
    map.set(orgId, entry);
  }
  return entry;
}

/** Build one hosted Server (one request, one member, one org). */
export function createMindGraphServer(opts: MindGraphServerOptions): Server {
  const { baseUrl, orgId, agentId } = opts;
  return buildMindGraphServer({
    client: opts.client,
    serverVersion: opts.serverVersion,
    instructions: opts.instructions ?? hostedInstructions(),
    profile: opts.profile,
    agentId,
    governance: {
      baseUrl,
      apiKey: opts.bearer,
      orgId,
      agentId,
      disabled: opts.governanceDisabled ?? false,
      latch: perOrg(opts.caches.governance, orgId, createGovernanceLatch),
      context: { harness: opts.harness },
      credential: "hosted",
    },
    memory: {
      serverVersion: opts.serverVersion,
      baseUrl,
      profile: opts.profile,
      harness: opts.harness,
      orgId,
      agentId,
    },
    generatedTools: perOrg(opts.caches.generatedTools, orgId, createGeneratedToolsEntry),
    hosted: { user: opts.user, orgId, orgName: opts.orgName, log: opts.log },
  });
}

/** Hosted requests are served as one JSON body by a function that is billed
 * while it waits, so a hosted wait is shorter and carries no progress. */
const HOSTED_MAX_JOB_WAIT_SECONDS = 25;

interface CallContext {
  mcpReq: {
    _meta?: { progressToken?: string | number };
    signal?: AbortSignal;
    notify?: (notification: { method: string; params: Record<string, unknown> }) => Promise<void>;
  };
}

function toolRuntime(
  ctx: unknown,
  hosted: boolean,
  profile: string,
  consent?: OnDecision,
  credential?: CredentialSource,
  organization = false,
): ToolRuntime {
  const request = (ctx as CallContext | undefined)?.mcpReq;
  const token = request?._meta?.progressToken;
  const notify = request?.notify;
  return {
    signal: request?.signal,
    profile,
    hosted,
    ...(consent ? { consent } : {}),
    ...(credential ? { credential } : {}),
    ...(organization && !hosted ? { organization: true } : {}),
    ...(hosted ? { maxWaitSeconds: HOSTED_MAX_JOB_WAIT_SECONDS } : {}),
    ...(!hosted && token !== undefined && notify
      ? {
          progress: (update) =>
            notify({
              method: "notifications/progress",
              params: { progressToken: token, ...update },
            }),
        }
      : {}),
  };
}

function jsonRpcError(status: number, code: number, message: string): Response {
  return new Response(
    JSON.stringify({ jsonrpc: "2.0", error: { code, message }, id: null }),
    { status, headers: { "content-type": "application/json" } },
  );
}

/**
 * Serve one Streamable HTTP request statelessly (D6). The caller has already
 * verified the bearer and resolved `opts`; this helper owns only the JSON-RPC
 * surface: non-POST → 405, unparsable → 400, batches → 400, else the SDK —
 * the 2026-07-28 path for requests that carry the per-request envelope, the
 * 2025 stateless path for every other client.
 */
export async function handleHostedRequest(
  request: Request,
  opts: MindGraphServerOptions,
): Promise<Response> {
  if (request.method !== "POST") {
    return new Response(null, { status: 405, headers: { allow: "POST" } });
  }
  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(await request.text());
  } catch {
    return jsonRpcError(400, -32700, "Parse error: body must be a JSON-RPC message");
  }
  if (Array.isArray(parsedBody)) {
    return jsonRpcError(400, -32600, "JSON-RPC batches are not accepted");
  }
  // 2026-07-28 requests carry their protocol version and capabilities in a
  // per-request envelope and never send `initialize`. Everything else is a
  // 2025-era client and keeps the stateless JSON serving it has always had.
  if (!(await isLegacyRequest(request, parsedBody))) {
    const modern = createMcpHandler(() => createMindGraphServer(opts), {
      legacy: "reject",
      // Default response mode: one JSON body unless a handler emits a message
      // before its result. No tool does today; a tool that starts emitting
      // progress must also stop this function closing the handler on return.
    });
    try {
      return await modern.fetch(request, { parsedBody });
    } finally {
      await modern.close();
    }
  }
  const server = createMindGraphServer(opts);
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await server.connect(transport);
  try {
    return await transport.handleRequest(request, { parsedBody });
  } finally {
    await server.close();
  }
}
