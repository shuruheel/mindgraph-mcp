import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { resolveRuntimeConsent } from "./checkout-recognition.js";
import { recordPendingCall } from "./call-ledger.js";
import type { ConsentDecision, OnDecision } from "./consent.js";
import { ackPeerDelivery, type PeerDeliveryAck } from "./hook-core.js";
import {
  queryPeerBrokerIfRunning,
  resolveHookHarnessPid,
  resolveLocalTenantNamespace,
} from "./peer-client.js";
import {
  formatPeerHumanNotice,
  formatPeerMessagesContext,
  type PeerMessageEnvelope,
} from "./peer-format.js";
import { isMindgraphTool } from "./server-names.js";

/** Internal shell.sock timeout budget for Antigravity hooks (D4.3 / I7). */
export const AGY_HOOK_PEER_TIMEOUT_MS = 100;
const AGY_PEER_ACK_TIMEOUT_MS = 100;

export interface AgyToolCall {
  name?: string;
  id?: string;
  args?: Record<string, unknown>;
}

export interface AgyHookInput {
  hookEventName: string;
  conversationId?: string;
  rootConversationId?: string;
  cwd?: string;
  workspacePaths?: string[];
  invocationNum?: number;
  stepIdx?: number;
  modelName?: string;
  lastUserInput?: string;
  toolCall?: AgyToolCall;
  continuationActive?: boolean;
  fullyIdle?: boolean;
  terminationReason?: string;
}

export interface AgyPreInvocationHookResult {
  injectSteps: Array<{
    systemMessage: {
      systemMessage: string;
      metadata: {
        user_markdown: string;
      };
    };
  }>;
  terminationBehavior: "";
}

export type AgyStopHookResult =
  | { decision: "stop" }
  | { decision: "continue"; reason: string };

export interface AgyHookRuntimeOptions {
  env?: NodeJS.ProcessEnv;
  runtimeDir?: string;
  now?: () => number;
  consent?: ConsentDecision | ((cwd: string) => ConsentDecision | Promise<ConsentDecision>);
  peerSocketPath?: string;
  peerTenantNs?: string;
  deferPeerAck?: boolean;
  onPeerAck?: (ack: PeerDeliveryAck) => void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Strictly resolve the Antigravity workspace directory from stdin fields
 * (`input.cwd || input.workspacePaths?.[0]`), NEVER `process.cwd()`.
 * Live probe confirmed Antigravity launches hooks with OS cwd set to the
 * directory holding `hooks.json` (e.g. `~/.gemini/config` or `<ws>/.agents`).
 */
export function agyEventDirectory(input: AgyHookInput): string {
  if (typeof input.cwd === "string" && input.cwd.trim()) {
    return input.cwd.trim();
  }
  if (Array.isArray(input.workspacePaths)) {
    for (const p of input.workspacePaths) {
      if (typeof p === "string" && p.trim()) return p.trim();
    }
  }
  return "";
}

export function agySessionId(input: AgyHookInput): string {
  if (typeof input.conversationId === "string" && input.conversationId.trim()) {
    return input.conversationId.trim();
  }
  if (typeof input.rootConversationId === "string" && input.rootConversationId.trim()) {
    return input.rootConversationId.trim();
  }
  return "";
}

function quickGitBranch(dir: string): string {
  if (!dir) return "";
  try {
    const out = execFileSync("git", ["-C", dir, "symbolic-ref", "--short", "HEAD"], {
      encoding: "utf8",
      timeout: 80,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (out) return out;
  } catch {
    // Detached HEAD or minimal fixture without git objects: fall back to rev-parse / .git/HEAD.
  }
  try {
    const head = execFileSync("git", ["-C", dir, "rev-parse", "--abbrev-ref", "HEAD"], {
      encoding: "utf8",
      timeout: 80,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (head && head !== "HEAD") return head;
  } catch {
    // Minimal .git directory without refs/objects (e.g., unborn repo).
  }
  try {
    const headRaw = fs.readFileSync(path.join(dir, ".git", "HEAD"), "utf8").trim();
    const prefix = "ref: refs/heads/";
    if (headRaw.startsWith(prefix)) return headRaw.slice(prefix.length).trim();
  } catch {
    // Not a .git directory or unreadable.
  }
  return "";
}

function peerMeta(dir: string, decision: OnDecision): {
  checkoutRoot: string;
  repo: string;
  branch: string;
} {
  const checkoutRoot = decision.repo?.root ?? decision.root;
  const repo = path.basename(checkoutRoot);
  const branch = quickGitBranch(dir || checkoutRoot);
  return { checkoutRoot, repo, branch };
}

function isAgyMindgraphToolName(name: string): boolean {
  return name.startsWith("mindgraph_") || isMindgraphTool(name);
}

/**
 * Extract a MindGraph MCP tool call from Antigravity's `PreToolUse` payload.
 * Handles both lazy MCP invocations (`toolCall.name === "call_mcp_tool"` with
 * PascalCase `toolCall.args.{ServerName, ToolName, Arguments}`) and direct
 * `mindgraph_*` calls.
 */
export function extractAgyMindgraphToolCall(
  toolCall: AgyToolCall | undefined,
): { toolName: string; toolArgs: Record<string, unknown>; callId?: string } | undefined {
  if (!toolCall || typeof toolCall.name !== "string") return undefined;
  const callId = typeof toolCall.id === "string" && toolCall.id.trim() ? toolCall.id.trim() : undefined;

  if (toolCall.name === "call_mcp_tool") {
    const args = isRecord(toolCall.args) ? toolCall.args : {};
    const serverName =
      typeof args.ServerName === "string"
        ? args.ServerName
        : typeof args.serverName === "string"
          ? args.serverName
          : "";
    const toolName =
      typeof args.ToolName === "string"
        ? args.ToolName
        : typeof args.toolName === "string"
          ? args.toolName
          : "";
    const rawToolArgs = args.Arguments ?? args.arguments;
    const toolArgs = isRecord(rawToolArgs) ? rawToolArgs : {};
    if (!toolName || !isAgyMindgraphToolName(toolName)) return undefined;
    if (serverName && !serverName.toLowerCase().includes("mindgraph")) return undefined;
    return { toolName, toolArgs, callId };
  }

  if (isAgyMindgraphToolName(toolCall.name)) {
    return {
      toolName: toolCall.name,
      toolArgs: isRecord(toolCall.args) ? toolCall.args : {},
      callId,
    };
  }

  return undefined;
}

async function resolveAgyConsent(
  dir: string,
  options: AgyHookRuntimeOptions,
): Promise<ConsentDecision> {
  if (typeof options.consent === "function") return options.consent(dir);
  if (options.consent) return options.consent;
  return resolveRuntimeConsent(dir, {
    env: options.env ?? process.env,
    refresh: "never",
    local: true,
  });
}

export async function readAgyHookInput(
  stream: NodeJS.ReadableStream = process.stdin,
): Promise<AgyHookInput> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (!isRecord(parsed)) {
    throw new Error("Antigravity hook input is not a JSON object");
  }
  return parsed as unknown as AgyHookInput;
}

/**
 * Antigravity peer-only hook runner (Batch 1c).
 * - Zero memory-brief injection, zero Cloud calls, never spawns shell-daemon.
 * - Fails open (`{}` on SessionStart/PreInvocation/PreToolUse, `{"decision":"stop"}` on Stop).
 */
export async function runAgyHook(
  input: AgyHookInput,
  options: AgyHookRuntimeOptions = {},
): Promise<Record<string, unknown>> {
  const event = typeof input.hookEventName === "string" ? input.hookEventName : "";
  const failOpen = (): Record<string, unknown> =>
    event === "Stop" ? ({ decision: "stop" } satisfies AgyStopHookResult) : {};

  try {
    const dir = agyEventDirectory(input);
    const sessionId = agySessionId(input);
    if (!dir || !sessionId) return failOpen();

    const decision = await resolveAgyConsent(dir, options);
    if (decision.state !== "on") return failOpen();

    const env = options.env ?? process.env;
    const tenantNs = options.peerTenantNs ?? resolveLocalTenantNamespace(env);
    const pid = resolveHookHarnessPid("antigravity", env);

    switch (event) {
      case "SessionStart": {
        const { checkoutRoot, repo, branch } = peerMeta(dir, decision);
        await queryPeerBrokerIfRunning(
          {
            id: "agy-peer-reg",
            method: "register_peer",
            params: {
              tenant_ns: tenantNs,
              harness_session_id: sessionId,
              harness: "antigravity",
              repo,
              branch,
              checkout_root: checkoutRoot,
              ...(pid ? { pid } : {}),
              run_state: "active",
            },
          },
          { env, socketPath: options.peerSocketPath, timeoutMs: AGY_HOOK_PEER_TIMEOUT_MS },
        );
        return {};
      }

      case "PreInvocation": {
        const started = Date.now();
        const { checkoutRoot, repo, branch } = peerMeta(dir, decision);
        // Verified on live agy 1.6.4: reactive background-task wakeups fire at
        // invocationNum >= 1; only invocationNum === 0 is a new human turn.
        const isHumanTurn = input.invocationNum === 0;
        const hb = await queryPeerBrokerIfRunning(
          {
            id: "agy-peer-hb",
            method: "heartbeat_peer",
            params: {
              tenant_ns: tenantNs,
              harness_session_id: sessionId,
              harness: "antigravity",
              repo,
              branch,
              checkout_root: checkoutRoot,
              ...(pid ? { pid } : {}),
              run_state: "active",
              reset_human_turn: isHumanTurn,
            },
          },
          { env, socketPath: options.peerSocketPath, timeoutMs: AGY_HOOK_PEER_TIMEOUT_MS },
        );
        if (!hb) return {};

        const remainingBudget = Math.max(20, AGY_HOOK_PEER_TIMEOUT_MS - (Date.now() - started));
        const lease = await queryPeerBrokerIfRunning<{
          delivery_id: string | null;
          messages: PeerMessageEnvelope[];
          paused?: boolean;
        }>(
          {
            id: "agy-peer-lease",
            method: "lease_peer_inbox",
            params: {
              tenant_ns: tenantNs,
              harness_session_id: sessionId,
              lease_ms: 10_000,
              max_messages: 10,
            },
          },
          { env, socketPath: options.peerSocketPath, timeoutMs: remainingBudget },
        );
        if (!lease?.ok || !lease.result || lease.result.paused || lease.result.messages.length === 0) {
          return {};
        }

        const messages = lease.result.messages;
        const ack: PeerDeliveryAck = {
          tenantNs,
          sessionId,
          deliveryId: lease.result.delivery_id,
          messageIds: messages.map((m) => m.message_id),
          socketPath: options.peerSocketPath,
          env,
        };
        if (options.deferPeerAck) options.onPeerAck?.(ack);
        else await ackPeerDelivery(ack, AGY_PEER_ACK_TIMEOUT_MS);

        const result: AgyPreInvocationHookResult = {
          injectSteps: [
            {
              systemMessage: {
                systemMessage: formatPeerMessagesContext(messages),
                metadata: {
                  user_markdown: formatPeerHumanNotice(messages[0]),
                },
              },
            },
          ],
          terminationBehavior: "",
        };
        return result as unknown as Record<string, unknown>;
      }

      case "PreToolUse": {
        const extracted = extractAgyMindgraphToolCall(input.toolCall);
        if (!extracted || !extracted.toolName.includes("mindgraph_peers")) {
          return {};
        }
        const { checkoutRoot, repo, branch } = peerMeta(dir, decision);
        recordPendingCall(
          extracted.toolName,
          extracted.toolArgs,
          sessionId,
          {
            invocation_context: {
              harness: "antigravity",
              harnessSessionId: sessionId,
              cwd: dir,
              repoId: decision.repo?.repo_id,
              branch,
              model: input.modelName,
              injectedBy: "hook",
            },
          },
          {
            runtimeDir: options.runtimeDir,
            now: options.now,
            projectDir: dir,
            toolUseId: extracted.callId,
          },
        );
        // Best-effort heartbeat so the peer stays registered if the broker started mid-session.
        await queryPeerBrokerIfRunning(
          {
            id: "agy-peer-pretool-hb",
            method: "heartbeat_peer",
            params: {
              tenant_ns: tenantNs,
              harness_session_id: sessionId,
              harness: "antigravity",
              repo,
              branch,
              checkout_root: checkoutRoot,
              ...(pid ? { pid } : {}),
              run_state: "active",
            },
          },
          { env, socketPath: options.peerSocketPath, timeoutMs: AGY_HOOK_PEER_TIMEOUT_MS },
        );
        return {};
      }

      case "Stop": {
        if (!input.continuationActive && input.terminationReason === "NO_TOOL_CALL") {
          const lease = await queryPeerBrokerIfRunning<{
            delivery_id: string | null;
            messages: PeerMessageEnvelope[];
            paused?: boolean;
          }>(
            {
              id: "agy-peer-stop-lease",
              method: "lease_peer_inbox",
              params: {
                tenant_ns: tenantNs,
                harness_session_id: sessionId,
                lease_ms: 10_000,
                max_messages: 10,
                reply_expected_only: true,
                for_stop_hook: true,
              },
            },
            { env, socketPath: options.peerSocketPath, timeoutMs: AGY_HOOK_PEER_TIMEOUT_MS },
          );
          if (lease?.ok && lease.result && !lease.result.paused && lease.result.messages.length > 0) {
            const messages = lease.result.messages;
            const ack: PeerDeliveryAck = {
              tenantNs,
              sessionId,
              deliveryId: lease.result.delivery_id,
              messageIds: messages.map((m) => m.message_id),
              socketPath: options.peerSocketPath,
              env,
            };
            if (options.deferPeerAck) options.onPeerAck?.(ack);
            else await ackPeerDelivery(ack, AGY_PEER_ACK_TIMEOUT_MS);

            return {
              decision: "continue",
              reason: formatPeerMessagesContext(messages),
            } satisfies AgyStopHookResult;
          }
        }

        // Mark run_state idle (broker preserves dynamic `listening` if `peers watch` is attached).
        await queryPeerBrokerIfRunning(
          {
            id: "agy-peer-stop-idle",
            method: "heartbeat_peer",
            params: {
              tenant_ns: tenantNs,
              harness_session_id: sessionId,
              run_state: "idle",
            },
          },
          { env, socketPath: options.peerSocketPath, timeoutMs: AGY_HOOK_PEER_TIMEOUT_MS },
        );
        return { decision: "stop" } satisfies AgyStopHookResult;
      }

      default:
        return failOpen();
    }
  } catch {
    return failOpen();
  }
}
