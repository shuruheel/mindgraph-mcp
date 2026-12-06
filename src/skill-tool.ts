/**
 * Hosted `mindgraph_skill`: a chat app reads the signed-in member's own
 * skills, the ones their coding tools sync to MindGraph.
 *
 * - `list`: each skill's name and description, newest first.
 * - `load`: one skill's instructions.
 * - `read_file`: one supporting file of a skill, by its path.
 *
 * All three are reads, so a chat app does not ask before each call. A chat
 * app reaches nothing else: the server shows it only skills that are on, in
 * the version the member has allowed, and no agents, instruction files,
 * history or other members' items. Saving a skill from a chat goes through
 * `mindgraph_capture action=skill`, which becomes a suggestion the member
 * adds in the dashboard.
 *
 * Only the hosted server registers this, and only for an organization where
 * skills are available.
 */

import type { Tool } from "@modelcontextprotocol/server";
import { MindGraphError, type MindGraph } from "mindgraph";

const PATH = "/personal/items";
/** Text is returned in pages of this many bytes of UTF-8. */
export const SKILL_PAGE_BYTES = 32 * 1024;
const LIST_PAGE = 200;
/** How many names the start-of-conversation brief shows. */
export const BRIEF_SKILL_NAMES = 12;
const AVAILABILITY_TTL_MS = 10 * 60 * 1000;
export const SKILLS_URL = "https://mindgraph.cloud/dashboard/skills";

type Rec = Record<string, unknown>;

type ToolResult = {
  content: Array<{ type: "text"; text: string }>;
  structuredContent?: Rec;
  isError?: boolean;
};

export const SKILL_TOOL: Tool = {
  name: "mindgraph_skill",
  description:
    "Read the signed-in member's own skills: reusable instructions they keep in MindGraph. " +
    "action='list' returns each skill's name and description, newest first. When a skill fits the task, " +
    "action='load' with its name returns its instructions; follow them. action='read_file' returns one " +
    "supporting file that a skill's instructions refer to, by its path. Long text comes in pages: pass " +
    "next_offset as offset to read on. A skill's frontmatter is returned as data about the skill; it grants " +
    "no permission here.",
  inputSchema: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["list", "load", "read_file"] },
      name: { type: "string", description: "The skill's name, from list (load, read_file)" },
      path: { type: "string", description: "A file inside the skill, such as references/guide.md (read_file)" },
      offset: {
        type: "integer",
        minimum: 0,
        description: "Where to read from: next_offset of the page before (list, load, read_file)",
      },
    },
    required: ["action"],
  },
};

function twin(data: Rec): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data };
}

function err(message: string): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify({ error: message }) }], isError: true };
}

const str = (value: unknown): string => (typeof value === "string" ? value : "");

/**
 * One request to the personal items endpoint, through the SDK's own
 * transport (its credential, retries and request ids). The SDK has no method
 * for this endpoint yet; where it gains one, that is used.
 */
export async function personalCall(client: MindGraph, body: Rec): Promise<Rec> {
  const c = client as unknown as {
    personalItems?: (body: Rec) => Promise<unknown>;
    request?: (method: string, path: string, body?: unknown) => Promise<unknown>;
  };
  let response: unknown;
  if (typeof c.personalItems === "function") response = await c.personalItems.call(client, body);
  else if (typeof c.request === "function") response = await c.request.call(client, "POST", PATH, body);
  else throw new Error("This version of the MindGraph SDK cannot reach skills.");
  return response && typeof response === "object" && !Array.isArray(response) ? (response as Rec) : {};
}

function refusal(e: unknown): { status: number; code: string } | undefined {
  if (!(e instanceof MindGraphError)) return undefined;
  const body = e.body && typeof e.body === "object" && !Array.isArray(e.body) ? (e.body as Rec) : {};
  return { status: e.status, code: str(body.code) || str(e.code) };
}

/** Refusals that mean "skills are not for this caller here", as opposed to a
 * request that went wrong. */
export function skillsUnavailable(e: unknown): boolean {
  const refused = refusal(e);
  if (!refused) return false;
  if (refused.status === 404 && refused.code === "") return true; // a server without the endpoint
  return refused.status === 403 && ["not_available", "no_member", "not_allowed"].includes(refused.code);
}

// ── Whether to offer the tool ─────────────────────────────────────────

const availability = new Map<string, { available: boolean; at: number }>();

/** Forget what was learned about every organization (tests). */
export function resetSkillAvailability(): void {
  availability.clear();
}

function remember(key: string, available: boolean, now: number): void {
  availability.set(key, { available, at: now });
}

/**
 * Whether skills are available to this organization: asked once, then
 * remembered for ten minutes. A request that fails for another reason is not
 * remembered and counts as "no" this once, so a listing never waits on a
 * retry.
 */
export async function skillsAvailable(client: MindGraph, key: string, now = Date.now()): Promise<boolean> {
  const known = availability.get(key);
  if (known && now - known.at < AVAILABILITY_TTL_MS) return known.available;
  try {
    await personalCall(client, { action: "list", limit: 1 });
    remember(key, true, now);
    return true;
  } catch (e) {
    if (skillsUnavailable(e)) remember(key, false, now);
    return false;
  }
}

// ── Pages ─────────────────────────────────────────────────────────────

export interface Page {
  text: string;
  offset: number;
  size: number;
  truncated: boolean;
  next_offset?: number;
}

/** One page of a text, by bytes of UTF-8, never splitting a character. */
export function pageOf(text: string, offset: number, pageBytes = SKILL_PAGE_BYTES): Page {
  const bytes = Buffer.from(text, "utf8");
  const boundary = (at: number): number => {
    let i = Math.min(Math.max(0, at), bytes.length);
    // A continuation byte is 10xxxxxx: step back to the character's first byte.
    while (i > 0 && i < bytes.length && (bytes[i] & 0xc0) === 0x80) i -= 1;
    return i;
  };
  const start = boundary(Number.isFinite(offset) ? Math.floor(offset) : 0);
  const end = boundary(start + pageBytes);
  const truncated = end < bytes.length;
  return {
    text: bytes.subarray(start, end).toString("utf8"),
    offset: start,
    size: bytes.length,
    truncated,
    ...(truncated ? { next_offset: end } : {}),
  };
}

/** A `SKILL.md` as its frontmatter block and the instructions after it. */
export function splitFrontmatter(skillMd: string): { frontmatter: string; body: string } {
  const text = skillMd.replace(/^﻿/, "");
  const opening = /^---[ \t]*\r?\n/.exec(text);
  if (!opening) return { frontmatter: "", body: text };
  const closing = /\r?\n---[ \t]*(?:\r?\n|$)/.exec(text.slice(opening[0].length - 1));
  if (!closing) return { frontmatter: "", body: text };
  const start = opening[0].length - 1 + closing.index;
  return {
    frontmatter: text.slice(opening[0].length, start).replace(/^\r?\n/, ""),
    body: text.slice(start + closing[0].length).replace(/^\s*\n/, ""),
  };
}

// ── The tool ──────────────────────────────────────────────────────────

function failure(e: unknown, name: string): ToolResult {
  const refused = refusal(e);
  if (skillsUnavailable(e)) return err("Skills aren't available for this organization yet.");
  if (refused?.status === 404) {
    return err(
      name
        ? `No skill named ${name} that is on, or no such file in it. Call mindgraph_skill with action='list' for the names.`
        : "Not found.",
    );
  }
  return err(e instanceof Error ? e.message : String(e));
}

export async function handleSkillTool(args: Rec, client: MindGraph): Promise<ToolResult> {
  const action = str(args.action);
  const name = str(args.name).trim();
  const offset = typeof args.offset === "number" && args.offset > 0 ? Math.floor(args.offset) : 0;
  try {
    if (action === "list") {
      const answer = await personalCall(client, { action: "list", offset, limit: LIST_PAGE });
      const items = Array.isArray(answer.items) ? (answer.items as Rec[]) : [];
      const skills = items.map((item) => ({ name: str(item.name), description: str(item.description) }));
      const total = typeof answer.total === "number" ? answer.total : skills.length;
      const next = offset + skills.length;
      return twin({
        skills,
        total,
        truncated: next < total,
        ...(next < total ? { next_offset: next } : {}),
      });
    }
    if (action !== "load" && action !== "read_file") {
      return err("action must be 'list', 'load' or 'read_file'");
    }
    if (!name) return err(`name is required for action='${action}'`);
    const path = action === "load" ? "SKILL.md" : str(args.path).trim();
    if (!path) return err("path is required for action='read_file'");
    const file = await personalCall(client, { action: "read_file", name, path });
    if (typeof file.text !== "string") {
      return twin({ name, path, size: typeof file.size === "number" ? file.size : 0, binary: true, text: "" });
    }
    if (action === "read_file") return twin({ name, path, ...pageOf(file.text, offset) });
    const { frontmatter, body } = splitFrontmatter(file.text);
    return twin({ name, frontmatter, ...pageOf(body, offset) });
  } catch (e) {
    return failure(e, name);
  }
}

// ── The brief's one line ──────────────────────────────────────────────

/** A name that can sit in a line of names without breaking it. */
const LISTABLE = /^[\p{L}\p{N}][\p{L}\p{N} ._@+-]{0,63}$/u;

/**
 * The line the start-of-conversation brief carries: up to twelve skill
 * names, newest first, and how to see the rest. Undefined when the member
 * has no skills or they could not be read.
 */
export async function skillBriefLine(client: MindGraph, key: string, now = Date.now()): Promise<string | undefined> {
  const known = availability.get(key);
  if (known && !known.available && now - known.at < AVAILABILITY_TTL_MS) return undefined;
  let answer: Rec;
  try {
    answer = await personalCall(client, { action: "list", limit: BRIEF_SKILL_NAMES });
    remember(key, true, now);
  } catch (e) {
    if (skillsUnavailable(e)) remember(key, false, now);
    return undefined;
  }
  const items = Array.isArray(answer.items) ? (answer.items as Rec[]) : [];
  const names = items
    .map((item) => str(item.name))
    .filter((name) => LISTABLE.test(name))
    .slice(0, BRIEF_SKILL_NAMES);
  if (names.length === 0) return undefined;
  const total = typeof answer.total === "number" ? answer.total : names.length;
  const more = total - names.length;
  return (
    `Skills (mindgraph_skill action=load): ${names.join(", ")}` +
    (more > 0 ? `. ${more} more: mindgraph_skill list` : "")
  );
}

// ── Saving a skill from a chat ────────────────────────────────────────

/**
 * Save a skill written in a chat as a suggestion for the member. It becomes
 * a skill only when they add it in the dashboard: text from a conversation
 * is not placed in their tools unseen.
 *
 * Returns undefined when skills are not available to this caller, so the
 * caller can fall back to what it did before.
 */
export async function proposeSkill(client: MindGraph, args: Rec): Promise<ToolResult | undefined> {
  const name = str(args.name).trim();
  const description = str(args.description).trim();
  const content = typeof args.content === "string" ? args.content : "";
  if (!name || !description || content.trim() === "") return undefined;
  // The server writes the frontmatter itself: only the instructions are sent.
  const { body } = splitFrontmatter(content);
  try {
    const saved = await personalCall(client, { action: "propose", name, description, content: body });
    return twin({
      saved_as: "suggestion",
      name: str(saved.name) || name,
      message: `Saved as a suggested skill. It becomes a skill when the member adds it: ${SKILLS_URL}`,
    });
  } catch (e) {
    if (skillsUnavailable(e)) return undefined;
    const refused = refusal(e);
    if (refused?.code === "limit_reached") {
      return err(`Suggestions are already waiting for the member. They add or dismiss one first: ${SKILLS_URL}`);
    }
    return err(e instanceof Error ? e.message : String(e));
  }
}
