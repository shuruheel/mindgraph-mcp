// The answer the desktop's MCP server gives when it has no usable sign-in.
// No filesystem access here: server.ts, which the hosted bundle also uses,
// builds these from a state it was handed.

export const NEEDS_SIGN_IN_TEXT =
  "MindGraph needs you to sign in again: open MindGraph in the app launcher, or run /usr/bin/mindgraph-mcp desktop welcome. Nothing was saved.";

export const UNREACHABLE_TEXT =
  "MindGraph Cloud is unreachable right now; nothing was saved. Try again in a moment.";

export const CONNECTION_CHANGED_TEXT =
  "MindGraph is now connected to a different server than the one this app session started with; nothing was saved. Restart the session to use the new connection.";

/**
 * - `needs_sign_in`: signed out, or the sign-in was refused; only a new
 *   sign-in helps, and it takes effect without restarting the app.
 * - `unreachable`: the sign-in could not be renewed just now; the same call
 *   may work in a moment.
 * - `connection_changed`: the stored connection now names another server.
 */
export type SignInState = "needs_sign_in" | "unreachable" | "connection_changed";

export interface SignInRefusalPayload {
  [key: string]: unknown;
  error: string;
  code: SignInState;
  retriable: boolean;
}

export function signInRefusal(state: SignInState): SignInRefusalPayload {
  switch (state) {
    case "needs_sign_in":
      return { error: NEEDS_SIGN_IN_TEXT, code: state, retriable: false };
    case "unreachable":
      return { error: UNREACHABLE_TEXT, code: state, retriable: true };
    case "connection_changed":
      return { error: CONNECTION_CHANGED_TEXT, code: state, retriable: false };
  }
}

export function signInRefusalResult(payload: SignInRefusalPayload) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload) }],
    structuredContent: payload as Record<string, unknown>,
    isError: true as const,
  };
}
