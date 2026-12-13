import type { HookScope } from "./hook-installer.js";
import type { CuratorMode } from "./hook-env.js";

/** Commands that parse their own arguments: everything after the command
 * word reaches them untouched (`desktop bar-status --json`, `desktop exclude
 * --remote <origin>`, `desktop-agent <harness>`). */
export const PASS_THROUGH_COMMANDS: ReadonlySet<string> = new Set(["desktop", "desktop-agent", "hook-curator-worker", "curator-review"]);

/** Flags some command reads itself from `process.argv`, on top of the ones
 * parsed here. Any other dash flag is refused, so a typo is never ignored. */
const COMMAND_FLAGS: ReadonlySet<string> = new Set([
  "--all",
  "--dry-run",
  "--include-user",
  "--allow-downgrade",
  "--clear-org",
  // `skills on --yes`, and `skills sync --background` (what the MCP server's
  // detached starter runs: refusing it would stop every background pass).
  "--yes",
  "--background",
]);

/**
 * argv parsing for the mindgraph-mcp CLI. Lives in its own module so tests
 * can exercise the REAL parser against the REAL installer output without
 * importing the CLI entrypoint (whose import runs main()).
 *
 * Command-aware: `desktop` and `desktop-agent` get their arguments untouched
 * (as positionals); every other command's flags are owned here, and an
 * unknown dash flag throws. `--version` and `-V` select the version command.
 */
export function parseArgs(argv: string[]): {
  command: string;
  apiKey?: string;
  baseUrl?: string;
  scope: HookScope;
  projectDir?: string;
  harness?: string;
  hooks: boolean;
  agentId?: string;
  positionals: string[];
  dir?: string;
  spaceUid?: string;
  /** --prompt-recall / --no-prompt-recall; undefined = keep stored choice. */
  promptRecall?: boolean;
  /** --capture / --no-capture; undefined = keep stored choice. */
  capture?: boolean;
  /** --curator / --curator-shadow / --curator-live / --no-curator; undefined = keep stored choice. */
  curatorMode?: CuratorMode;
  sessionId?: string;
  /** install-hooks: replace a newer hook runner. */
  allowDowngrade: boolean;
  /** install-hooks: clear the stored organization pin. */
  clearOrg: boolean;
} {
  const args = argv.slice(2);
  let command = "serve";
  let apiKey = process.env.MINDGRAPH_API_KEY;
  let baseUrl: string | undefined = process.env.MINDGRAPH_BASE_URL;
  let scope: HookScope = "project";
  let projectDir: string | undefined;
  let harness: string | undefined;
  let hooks = false;
  let agentId: string | undefined = process.env.MINDGRAPH_AGENT_ID;
  const positionals: string[] = [];
  let dir: string | undefined;
  let spaceUid: string | undefined;
  let promptRecall: boolean | undefined;
  let capture: boolean | undefined;
  let curatorMode: CuratorMode | undefined;
  let sessionId: string | undefined;
  let allowDowngrade = false;
  let clearOrg = false;
  const unknownFlags: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (PASS_THROUGH_COMMANDS.has(command)) {
      positionals.push(arg);
      continue;
    }
    switch (arg) {
      case "--api-key":
        apiKey = args[++i];
        break;
      case "--base-url":
        baseUrl = args[++i];
        break;
      case "--scope": {
        const value = args[++i];
        if (value !== "user" && value !== "project") {
          throw new Error("--scope must be user or project");
        }
        scope = value;
        break;
      }
      case "--project-dir":
        projectDir = args[++i];
        break;
      case "--space":
        spaceUid = args[++i];
        if (!spaceUid || !/^space:[A-Za-z0-9_.:-]+$/.test(spaceUid) || spaceUid.length > 512) {
          throw new Error("--space requires a Space UID such as space:project:display");
        }
        break;
      case "--dir":
        dir = args[++i];
        break;
      case "--harness":
        harness = args[++i];
        break;
      case "--agent-id":
        agentId = args[++i];
        break;
      case "--hooks":
        hooks = true;
        break;
      case "--prompt-recall":
        promptRecall = true;
        break;
      case "--no-prompt-recall":
        promptRecall = false;
        break;
      case "--capture":
        capture = true;
        break;
      case "--no-capture":
        capture = false;
        break;
      case "--curator":
      case "--curator-shadow":
        curatorMode = "shadow";
        break;
      case "--curator-live":
        curatorMode = "live";
        break;
      case "--no-curator":
        curatorMode = "off";
        break;
      case "--session-id":
        sessionId = args[++i];
        break;
      case "--owner":
        // Ownership marker the installer embeds so uninstall can recognize
        // its own entries. The value must be consumed here or it is mistaken
        // for a command ("Unknown command: mindgraph" — every installed hook
        // died on first run before this arm existed).
        ++i;
        break;
      case "--help":
      case "-h":
        command = "help";
        break;
      case "--version":
      case "-V":
        command = "version";
        break;
      case "--allow-downgrade":
        allowDowngrade = true;
        break;
      case "--clear-org":
        clearOrg = true;
        break;
      default:
        if (arg.startsWith("-")) {
          if (!COMMAND_FLAGS.has(arg)) unknownFlags.push(arg);
        } else {
          // First bare token is the command; the rest are positionals
          // (subcommands and paths, e.g. `skills pull`).
          if (command === "serve") {
            command = arg;
          } else {
            positionals.push(arg);
          }
        }
        break;
    }
  }
  if (unknownFlags.length > 0 && !PASS_THROUGH_COMMANDS.has(command)) {
    throw new Error(`Unknown option${unknownFlags.length > 1 ? "s" : ""} for ${command}: ${unknownFlags.join(", ")}. Run mindgraph-mcp --help.`);
  }

  return {
    command,
    apiKey,
    baseUrl,
    scope,
    projectDir,
    harness,
    hooks,
    agentId,
    positionals,
    dir,
    spaceUid,
    promptRecall,
    capture,
    curatorMode,
    sessionId,
    allowDowngrade,
    clearOrg,
  };
}

export type McpAddFailure = "already-exists" | "missing-cli" | "other";

export function mcpAddFailureOutput(e: unknown): string {
  const err = e as { stdout?: Buffer | string; stderr?: Buffer | string };
  return `${err.stdout ?? ""}${err.stderr ?? ""}`.trim();
}

/** Distinguish "the CLI is missing" from "the registration already exists"
 * from real failures — they need opposite handling. */
export function classifyMcpAddFailure(e: unknown): McpAddFailure {
  if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return "missing-cli";
  if (mcpAddFailureOutput(e).toLowerCase().includes("already exists")) {
    return "already-exists";
  }
  return "other";
}

