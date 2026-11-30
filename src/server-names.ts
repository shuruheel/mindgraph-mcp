/**
 * The MCP server names MindGraph registers under, and how their tools are
 * named in a harness. Claude Code and Codex call a tool of server `<name>`
 * `mcp__<name>__<tool>`. A plain install registers `mindgraph`; desktop setup
 * registers `mindgraph-desktop`. A hosted connector (for example Claude.ai's
 * `mcp__claude_ai_MindGraph__*`) is not this process's server and never
 * matches.
 */
export const MINDGRAPH_SERVER_NAMES = ["mindgraph", "mindgraph-desktop"] as const;

/** Matches the tool-name prefix of either server MindGraph registers. */
export const MINDGRAPH_TOOL_PREFIX_RE = /^mcp__mindgraph(-desktop)?__/;

/** The same rule as a harness matcher (a regular expression over the tool
 * name) that matches every tool of either server. */
export const MINDGRAPH_TOOL_MATCHER = "mcp__mindgraph(-desktop)?__.*";

/** True when `toolName` is a tool of a MindGraph server this package runs. */
export function isMindgraphTool(toolName: string | undefined): boolean {
  return typeof toolName === "string" && MINDGRAPH_TOOL_PREFIX_RE.test(toolName);
}
