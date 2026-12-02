// The answer a coding-profile MCP server gives where MindGraph is not on.
// No filesystem access here: the server module and the tool handlers build
// these from a decision they were handed.
import type { ConsentDecision, OnDecision } from "./consent.js";

export const TURN_ON = "npx -y mindgraph-mcp@latest on";

/** What a repository without an origin says instead of turning on: with no
 * origin there is no name every clone would share. */
export const NO_REMOTE_TEXT = `This repository has no remote, so it has no shared project Space. Add a remote, or run ${TURN_ON} to keep a link on this machine only.`;

export interface NotOptedInPayload {
  [key: string]: unknown;
  error: string;
  code: "not_opted_in";
  retriable: false;
  state: string;
  reason: string;
  directory: string;
  command: string;
}

/** The repository could not be checked just now (offline, slow, a server
 * error): neither on nor off, and worth asking again. */
export interface CouldNotCheckPayload {
  [key: string]: unknown;
  error: string;
  code: "could_not_check";
  retriable: true;
  state: string;
  reason: "could_not_check";
  directory: string;
}

export const COULD_NOT_CHECK_TEXT =
  "MindGraph could not check this repository just now (offline or slow); try again.";

/** What the coding server's gate returns for one request. `organization`
 * marks a call in a session that started outside every repository and named
 * no repository folder: it runs with no repository Space, and
 * repository-scoped actions ask for the folder instead. */
export type ConsentCheck =
  | { allowed: true; decision: OnDecision; organization?: undefined }
  | { allowed: true; decision?: undefined; organization: true }
  | { allowed: false; payload: NotOptedInPayload | CouldNotCheckPayload };

/** A repository-scoped action asked for at organization level. */
export interface RepositoryFolderNeededPayload {
  [key: string]: unknown;
  error: string;
  code: "repository_folder_needed";
  retriable: false;
  reason: "organization_level";
}

export const ORGANIZATION_LEVEL_TEXT =
  "This session did not start in a repository, so MindGraph works here at organization level, with no repository Space.";

export function repositoryFolderNeeded(what: string): RepositoryFolderNeededPayload {
  return {
    error: `${ORGANIZATION_LEVEL_TEXT} ${what} needs a repository: call it again with invocation_context.cwd set to the repository's folder. Nothing was sent.`,
    code: "repository_folder_needed",
    retriable: false,
    reason: "organization_level",
  };
}

/** A write asked for at organization level, which has no Space private to
 * the person yet. */
export interface PersonalSpaceNeededPayload {
  [key: string]: unknown;
  error: string;
  code: "personal_space_unavailable";
  retriable: false;
  reason: "organization_level";
}

export function personalSpaceNeeded(what: string): PersonalSpaceNeededPayload {
  return {
    error: `This session did not start in a repository. Reading works here, but ${what} would write to the whole organization, and MindGraph has no personal Space for you yet. To write for a repository, call it again with invocation_context.cwd set to the repository's folder. Nothing was sent.`,
    code: "personal_space_unavailable",
    retriable: false,
    reason: "organization_level",
  };
}

/** The gate's answer for a decision that is not on: "could not check" for
 * a failed lookup, which is never allowed and never read as off; otherwise
 * the not-opted-in refusal. */
export function refusalFor(
  decision: Pick<ConsentDecision, "state" | "reason" | "directory" | "root">,
  requested?: string,
): NotOptedInPayload | CouldNotCheckPayload {
  if (decision.reason === "could_not_check") {
    return {
      error: `${COULD_NOT_CHECK_TEXT} Nothing was sent.`,
      code: "could_not_check",
      retriable: true,
      state: decision.state,
      reason: "could_not_check",
      directory: decision.directory ?? requested ?? "",
    };
  }
  return notOptedIn(decision, requested);
}

/** Quoted unless every character is safe. A leading `~` or `=` is quoted
 * too: a shell would expand it (`~user`, zsh's `=cmd`) into another path. */
function shellArg(p: string): string {
  return /^[A-Za-z0-9_@%+:,./-][A-Za-z0-9_@%+=:,./~-]*$/.test(p)
    ? p
    : `'${p.replace(/'/g, `'\\''`)}'`;
}

const FROM_A_TERMINAL =
  "in a terminal outside this session; it cannot be done from here.";

/** The refusal for a directory whose decision is not on. `requested` is a
 * real directory the caller knows (the session's); a call's own directory
 * that did not resolve is never echoed back. */
export function notOptedIn(
  decision: Pick<ConsentDecision, "state" | "reason" | "directory" | "root">,
  requested?: string,
): NotOptedInPayload {
  const directory = decision.directory ?? requested;
  if (directory === undefined) {
    return {
      error: `The directory this call came from could not be resolved, so MindGraph treats it as off. Nothing was sent.`,
      code: "not_opted_in",
      retriable: false,
      state: decision.state,
      reason: decision.reason,
      directory: "",
      command: TURN_ON,
    };
  }
  if (decision.reason === "no_remote") {
    return {
      error: `MindGraph is off in ${directory}. ${NO_REMOTE_TEXT} Nothing was sent.`,
      code: "not_opted_in",
      retriable: false,
      state: decision.state,
      reason: decision.reason,
      directory,
      command: `${TURN_ON} ${shellArg(directory)}`,
    };
  }
  if (decision.state === "needs_reapproval" && decision.root) {
    const command = `${TURN_ON} ${shellArg(decision.root)}`;
    return {
      error: `MindGraph is paused in ${decision.root}: .mindgraph/workspace.json changed since it was turned on. Nothing was sent. The developer can review it by running \`${command}\` ${FROM_A_TERMINAL}`,
      code: "not_opted_in",
      retriable: false,
      state: decision.state,
      reason: decision.reason,
      directory,
      command,
    };
  }
  return {
    error: `MindGraph is off in ${directory}. Nothing was sent. The developer can turn it on by running \`${TURN_ON}\` ${FROM_A_TERMINAL}`,
    code: "not_opted_in",
    retriable: false,
    state: decision.state,
    reason: decision.reason,
    directory,
    command: `${TURN_ON} ${shellArg(directory)}`,
  };
}

/** A call whose own directory is on, but under a different root than the
 * one this server's session runs in. */
export function otherRoot(session: OnDecision, call: OnDecision): NotOptedInPayload {
  return {
    error: `This call came from ${call.directory}, which is outside ${session.root}, where this MindGraph server runs. Nothing was sent. Start a session in ${call.root} to use MindGraph there.`,
    code: "not_opted_in",
    retriable: false,
    state: "off",
    reason: "outside_root",
    directory: call.directory,
    command: `${TURN_ON} ${shellArg(call.directory)}`,
  };
}

/** A repository, ref path or name outside the pinned set of an on decision. */
export function outsidePinnedSet(
  decision: Pick<OnDecision, "directory" | "root">,
  message: string,
): NotOptedInPayload {
  return {
    error: `${message} Nothing was read or sent. Here MindGraph works only with the repositories turned on for ${decision.root}; the developer can review that list by running \`${TURN_ON} ${shellArg(decision.root)}\` ${FROM_A_TERMINAL}`,
    code: "not_opted_in",
    retriable: false,
    state: "on",
    reason: "outside_pinned_set",
    directory: decision.directory,
    command: `${TURN_ON} ${shellArg(decision.root)}`,
  };
}

/** A local coding tool reached with no consent decision at all (a caller
 * that did not wire the gate). Fails closed. */
export function noConsentDecision(): NotOptedInPayload {
  return {
    error: `MindGraph could not check whether it is on here, so nothing was sent. The developer can turn it on by running \`${TURN_ON}\` ${FROM_A_TERMINAL}`,
    code: "not_opted_in",
    retriable: false,
    state: "off",
    reason: "no_consent_check",
    directory: "",
    command: TURN_ON,
  };
}

export function refusalResult(payload: NotOptedInPayload | CouldNotCheckPayload | RepositoryFolderNeededPayload | PersonalSpaceNeededPayload) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload) }],
    structuredContent: payload as Record<string, unknown>,
    isError: true as const,
  };
}
