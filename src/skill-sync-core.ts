/**
 * Personal skill sync: the parts with no file system and no network.
 *
 * - the folder hash and the path rules, which must agree with the server's;
 * - the checks that stop a folder from being uploaded;
 * - the ordered rule list that decides what one pass does with one item.
 *
 * Everything here is a pure function so the rule list can be tested as a
 * table. `skill-sync.ts` supplies the facts and carries the decisions out.
 */

import { createHash } from "node:crypto";

// ── Limits (the server enforces the same numbers) ─────────────────────

export const MAX_FILES = 500;
export const MAX_FILE_BYTES = 1024 * 1024;
export const MAX_BUNDLE_BYTES = 8 * 1024 * 1024;
export const MAX_PATH_BYTES = 255;
/** Raw bytes one `blob_put` or `blob_get` request may carry. */
export const MAX_REQUEST_BYTES = 4 * 1024 * 1024;

// ── Files and the folder hash ─────────────────────────────────────────

export interface FileEntry {
  /** Relative, `/`-separated. */
  path: string;
  sha256: string;
  size: number;
  executable: boolean;
}

export function sha256Hex(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * The hash that identifies one version of a folder: SHA-256 over the file
 * list sorted by path bytes, each entry `path NUL sha256 NUL size NUL x|- LF`.
 * The executable bit is part of it, so a mode-only change is a new version.
 */
export function bundleHash(files: FileEntry[]): string {
  const sorted = [...files].sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
  const hash = createHash("sha256");
  for (const file of sorted) {
    hash.update(file.path);
    hash.update("\0");
    hash.update(file.sha256);
    hash.update("\0");
    hash.update(String(file.size));
    hash.update("\0");
    hash.update(file.executable ? "x" : "-");
    hash.update("\n");
  }
  return hash.digest("hex");
}

// ── Path rules ────────────────────────────────────────────────────────

const WINDOWS_RESERVED = new Set([
  "con", "prn", "aux", "nul",
  "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8", "com9",
  "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9",
]);

/** How a path compares on a file system that ignores case and composition. */
export function folded(path: string): string {
  return path.normalize("NFC").toUpperCase().toLowerCase();
}

/** Whether one path segment is a name every system can hold. */
export function validSegment(segment: string): boolean {
  if (segment === "" || segment === "." || segment === "..") return false;
  // A separator, a colon, a character Windows refuses, or a control character.
  // eslint-disable-next-line no-control-regex
  if (/[/\\:<>"|?*\u0000-\u001f\u007f-\u009f]/.test(segment)) return false;
  if (segment.endsWith(".") || segment.endsWith(" ") || segment.startsWith(" ")) return false;
  if (segment.startsWith("-")) return false;
  if (folded(segment) === ".git") return false;
  const stem = segment.split(".")[0].toLowerCase();
  return !WINDOWS_RESERVED.has(stem);
}

/** Whether a relative `/`-separated path is one every system can hold. */
export function validPath(path: string): boolean {
  if (path === "" || Buffer.byteLength(path) > MAX_PATH_BYTES) return false;
  if (path.startsWith("/")) return false;
  return path.split("/").every(validSegment);
}

/** An item's name is one safe segment. */
export function validName(name: string): boolean {
  return Buffer.byteLength(name) <= MAX_PATH_BYTES && validSegment(name);
}

/**
 * Why a file list cannot be written to disk or uploaded, or undefined when it
 * can: a path that fails the rules, two paths that are one file on a
 * case-insensitive system, or a path that is also a directory of another.
 */
export function fileListProblem(paths: string[]): { reason: "bad_path"; file: string } | undefined {
  const seen = new Map<string, string>();
  for (const path of paths) {
    if (!validPath(path)) return { reason: "bad_path", file: path };
    const key = folded(path);
    if (seen.has(key)) return { reason: "bad_path", file: path };
    seen.set(key, path);
  }
  for (const path of paths) {
    const parts = folded(path).split("/");
    for (let i = 1; i < parts.length; i += 1) {
      if (seen.has(parts.slice(0, i).join("/"))) return { reason: "bad_path", file: path };
    }
  }
  return undefined;
}

// ── Checks before upload ──────────────────────────────────────────────

export type BlockReason =
  | "secret"
  | "secret_file"
  | "not_text"
  | "hidden_characters"
  | "too_many_files"
  | "file_too_large"
  | "too_large"
  | "bad_path"
  | "link_outside"
  | "unreadable"
  | "refused";

export interface Blocked {
  name: string;
  kind: string;
  /** The tool an agent, command or instruction file belongs to. */
  tool?: string;
  reason: BlockReason;
  /** The file the check stopped at, when one file is the cause. */
  file?: string;
  /** For `refused`: the server's code. */
  detail?: string;
}

/** The sentence for one blocked item (UX S5). */
export function blockedSentence(blocked: Blocked): string {
  const file = blocked.file ?? "a file";
  const why: Record<BlockReason, string> = {
    secret: `${file} looks like it contains a secret.`,
    secret_file: `${file} is a credentials file.`,
    not_text: `${file} isn't text, an image or a font.`,
    hidden_characters: `${file} contains hidden characters.`,
    too_many_files: `it has more than ${MAX_FILES} files.`,
    file_too_large: `${file} is larger than 1 MB.`,
    too_large: "the folder is larger than 8 MB.",
    bad_path: `the name of ${file} can't be used on every system.`,
    link_outside: `${file} links outside the folder.`,
    unreadable: `${file} couldn't be read.`,
    refused: `MindGraph refused it${blocked.detail ? ` (${blocked.detail})` : ""}.`,
  };
  return `Can't sync ${blocked.name}: ${why[blocked.reason]}`;
}

/** File names that are credentials whatever they contain. */
export function secretFileName(path: string): boolean {
  const base = path.split("/").pop() ?? path;
  const lower = base.toLowerCase();
  if (lower === ".env" || (lower.startsWith(".env.") && !/\.(example|sample|template)$/.test(lower))) return true;
  if (/^id_(rsa|dsa|ecdsa|ed25519)$/.test(lower)) return true;
  if (lower === "credentials" || lower === ".netrc" || lower === ".npmrc" || lower === ".pgpass") return true;
  return /\.(pem|p12|pfx|key|keystore|jks)$/.test(lower);
}

/** Values that documentation uses in place of a secret. They do not count. */
const PLACEHOLDER =
  /(example|placeholder|changeme|change[-_]me|redacted|your[-_]?(api[-_]?)?(key|token|secret|password)|xxxx|\*\*\*\*|<[^>]+>|\$\{[^}]+\}|\$[A-Z_][A-Z0-9_]*|dummy|not[-_]real|fake|sample|test[-_]?(key|token))/i;

const URL_CREDENTIALS = /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@"'`]+:([^\s/@"'`]+)@[^\s/"'`]+/gi;
/** Passwords that documentation writes into a URL to show its shape. */
const URL_PASSWORD_WORDS = new Set(["password", "passwd", "pass", "pwd", "secret", "pw"]);

/** Token shapes that are secrets wherever they appear. */
const TOKEN_SHAPES: RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY/,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/,
  /\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/,
  /\bsk-ant-[A-Za-z0-9_-]{20,}/,
  /\bAIza[0-9A-Za-z_-]{35}\b/,
  /\bhf_[A-Za-z0-9]{30,}\b/,
  /\bSG\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}/,
  /\bdop_v1_[a-f0-9]{40,}\b/,
  /\bsbp_[a-f0-9]{40}\b/,
  /\bsb_secret_[A-Za-z0-9_-]{20,}/,
  /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{20,})/,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/,
  /\bnpm_[A-Za-z0-9]{36}\b/,
  /\bglpat-[A-Za-z0-9_-]{20,}/,
  /\bGOCSPX-[A-Za-z0-9_-]{16,}/,
  /\bFlyV1 fm\d/,
];

/** Shapes that are a secret only when the token has both letters and digits:
 * without that, `mg_some_function_name` and `Bearer authorization_header`
 * would count. */
const MIXED_TOKEN_SHAPES: RegExp[] = [
  /\b(?:mg|sk|pk|rk)[_-](?:(?:live|test|ant|proj)[_-])?([A-Za-z0-9_-]{16,})/g,
  /\bBearer\s+([A-Za-z0-9._~+/=-]{16,})/gi,
];

/** A name that says its value is a credential, then `=` or `:`. */
const CREDENTIAL_ASSIGNMENT =
  /[A-Za-z0-9_-]*(?:secret|token|password|passwd|api[_-]?key|access[_-]?key|private[_-]?key)["'`]?\s*[:=]\s*/gi;

/** Tokens that page through results. They are not credentials. */
const PAGING_TOKEN = /(?:next|page|paging|pagination|continuation|cursor|resume|sync)[_-]?token["'`]?\s*[:=]\s*$/i;

function mixed(value: string): boolean {
  return /[0-9]/.test(value) && /[A-Za-z]/.test(value);
}

/** Whether a value is a name a program would use, not a secret: snake_case,
 * camelCase, CONSTANT_CASE, kebab-case words, or a dotted name or file. */
function looksLikeName(value: string): boolean {
  // A name carries a version or a size (`apiKeyV2`, `sha256Hash`), not a
  // digit in every part.
  if ((value.match(/[0-9]+/g) ?? []).length > 2) return false;
  if (/^[a-z][a-z0-9]*(_[a-z0-9]+)+$/.test(value)) return true;
  if (/^[A-Za-z][a-z]*\d*([A-Z][a-z]*\d*)+$/.test(value)) return true;
  if (/^[A-Z][A-Z0-9]*(_[A-Z0-9]+)+$/.test(value)) return true;
  if (/^[a-z]+[0-9]*(-[a-z]+[0-9]*)+$/.test(value)) return true;
  if (/^[\w-]+(\.[\w-]+)+$/.test(value) && value.split(".").every((part) => part.length < 20)) return true;
  return false;
}

/**
 * Whether what follows `password =` (and the like) is a secret written out,
 * as opposed to code that computes or looks one up. A written-out secret is
 * one token with letters and digits and no code punctuation: not a call, an
 * index, a member access, a type, a path, a URL or a sentence.
 */
function literalSecret(rest: string): boolean {
  const quote = rest[0] === '"' || rest[0] === "'" || rest[0] === "`" ? rest[0] : "";
  let value: string;
  if (quote) {
    const close = rest.indexOf(quote, 1);
    if (close < 0) return false;
    value = rest.slice(1, close);
  } else {
    value = (/^[^\s,;]+/.exec(rest) ?? [""])[0];
  }
  if (value.length < (quote ? 8 : 12)) return false;
  if (!/^[A-Za-z0-9+/=_.~!@#%^&*-]+$/.test(value)) return false;
  if (!mixed(value)) return false;
  if (value.startsWith("/") || value.startsWith("./") || value.startsWith("~")) return false;
  if (value.includes("/") && value.length < 20) return false;
  return !looksLikeName(value);
}

/**
 * Whether a file's text holds a secret. Known token shapes, a password
 * inside a URL, and a credential written out after its name. Code that
 * computes or looks a credential up (`token = makeToken()`,
 * `apiKey: process.env.KEY`) is not one. A line whose only match is a
 * documentation placeholder does not count.
 */
export function textHasSecret(text: string): boolean {
  for (const line of text.split(/\r?\n/)) {
    if (line.length > 4000) {
      // A very long line is data, not prose: check it whole, with no excuse.
      if (lineHasSecret(line)) return true;
      continue;
    }
    if (!lineHasSecret(line)) continue;
    if (PLACEHOLDER.test(line)) continue;
    return true;
  }
  return false;
}

function lineHasSecret(line: string): boolean {
  if (TOKEN_SHAPES.some((pattern) => pattern.test(line))) return true;
  for (const pattern of MIXED_TOKEN_SHAPES) {
    pattern.lastIndex = 0;
    for (let match = pattern.exec(line); match; match = pattern.exec(line)) {
      if (mixed(match[1])) return true;
    }
  }
  URL_CREDENTIALS.lastIndex = 0;
  for (let match = URL_CREDENTIALS.exec(line); match; match = URL_CREDENTIALS.exec(line)) {
    if (match[1].length >= 3 && !URL_PASSWORD_WORDS.has(match[1].toLowerCase())) return true;
  }
  CREDENTIAL_ASSIGNMENT.lastIndex = 0;
  for (let match = CREDENTIAL_ASSIGNMENT.exec(line); match; match = CREDENTIAL_ASSIGNMENT.exec(line)) {
    if (PAGING_TOKEN.test(match[0])) continue;
    if (literalSecret(line.slice(match.index + match[0].length))) return true;
  }
  return false;
}

/** Extensions that may be stored without being text. */
const BINARY_OK = new Set([
  "png", "jpg", "jpeg", "gif", "webp", "avif", "bmp", "ico", "svg", "tif", "tiff",
  "woff", "woff2", "ttf", "otf", "eot",
]);

export function binaryAllowed(path: string): boolean {
  const dot = path.lastIndexOf(".");
  return dot >= 0 && BINARY_OK.has(path.slice(dot + 1).toLowerCase());
}

export function isUtf8(bytes: Uint8Array): boolean {
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return !bytes.includes(0);
  } catch {
    return false;
  }
}

/**
 * The first hidden character in a text, if any: bidirectional controls, tag
 * characters, zero-width characters, variation selectors other than the two
 * emoji ones, and a byte-order mark anywhere but the start.
 */
export function hiddenCharacter(text: string): number | undefined {
  let index = 0;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    const hidden =
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069) ||
      code === 0x200e ||
      code === 0x200f ||
      code === 0x061c ||
      (code >= 0xe0000 && code <= 0xe007f) ||
      code === 0x200b ||
      code === 0x200c ||
      code === 0x200d ||
      code === 0x2060 ||
      code === 0x00ad ||
      (code >= 0xfe00 && code <= 0xfe0d) ||
      (code >= 0xe0100 && code <= 0xe01ef) ||
      (code === 0xfeff && index > 0);
    if (hidden) return code;
    index += 1;
  }
  return undefined;
}

/** One file as read from disk, for the checks. */
export interface ReadFile extends FileEntry {
  bytes: Uint8Array;
}

/**
 * The first check a folder fails, or undefined when it may be uploaded. A
 * failed check stops the whole item: nothing of it is sent.
 */
export function checkFolder(
  name: string,
  kind: string,
  files: ReadFile[],
): Blocked | undefined {
  const blocked = (reason: BlockReason, file?: string): Blocked => ({ name, kind, reason, ...(file ? { file } : {}) });
  if (files.length > MAX_FILES) return blocked("too_many_files");
  const listProblem = fileListProblem(files.map((file) => file.path));
  if (listProblem) return blocked(listProblem.reason, listProblem.file);
  let total = 0;
  for (const file of files) {
    if (file.size > MAX_FILE_BYTES) return blocked("file_too_large", file.path);
    total += file.size;
  }
  if (total > MAX_BUNDLE_BYTES) return blocked("too_large");
  for (const file of files) {
    if (secretFileName(file.path)) return blocked("secret_file", file.path);
    if (!isUtf8(file.bytes)) {
      if (!binaryAllowed(file.path)) return blocked("not_text", file.path);
      continue;
    }
    const text = Buffer.from(file.bytes).toString("utf8");
    if (textHasSecret(text)) return blocked("secret", file.path);
    // A skill's instructions, every file of an agent or command definition,
    // and an instruction file: text a model reads as instructions.
    const instructions =
      kind === "skill" ? file.path === "SKILL.md" : kind === "agent" || kind === "command" || kind === "instructions";
    if (instructions && hiddenCharacter(text) !== undefined) {
      return blocked("hidden_characters", file.path);
    }
  }
  return undefined;
}

/** Whether a `SKILL.md` is an organization skill fetched by `skills pull`:
 * its frontmatter carries `metadata.mindgraph-uid`. Such a folder is never
 * read as a personal skill. */
export function isOrganizationSkill(skillMd: string): boolean {
  if (!skillMd.startsWith("---")) return false;
  const end = skillMd.indexOf("\n---", 3);
  if (end < 0) return false;
  const front = skillMd.slice(3, end);
  return /^\s+mindgraph-uid\s*:/m.test(front) || /^metadata\.mindgraph-uid\s*:/m.test(front);
}

// ── The rule list ─────────────────────────────────────────────────────

export interface RuleInput {
  /** The folder is skipped, its root is unavailable, or its home failed the
   * link check. */
  skipped: boolean;
  /** The folder belongs to another program and is only ever read. */
  foreign: boolean;
  /** The local folder and its hash (L). */
  folder: { present: boolean; hash?: string };
  /** What the record holds for this item: the hash at the last sync (R), and
   * whether MindGraph moved the folder or began to. */
  record?: { hash?: string; moved: boolean };
  /** The server's item: its state, its current hash (S), the hash this
   * installation should hold (T, absent when it should hold none), and
   * whether the item is off for this installation. */
  server?: { state: "on" | "paused" | "removed"; hash: string; target?: string; offHere: boolean };
}

export type RuleAction =
  | "nothing"
  /** Leave the folder alone and say it was removed elsewhere. */
  | "removed_elsewhere"
  | "upload"
  /** The folder already equals the server's version: write the record. */
  | "record"
  | "drop_record"
  /** Tell the server the folder was deleted. */
  | "remove"
  /** Make the folder hold T: move a parked copy back, or download. */
  | "restore"
  /** Move the folder to the local removed folder. */
  | "to_removed"
  | "park";

export interface Decision {
  rule: number;
  action: RuleAction;
  /** Evaluation resumes at rule 8 after the action, with fresh facts. For
   * `remove` it resumes only if the server answers that the item moved. */
  continueAt8: boolean;
}

/**
 * The first rule of D4 that matches, starting at `from` (0, or 8 when an
 * earlier rule said to continue there). Exactly one rule applies to every
 * input.
 */
export function decide(input: RuleInput, from: 0 | 8 = 0): Decision {
  const { folder, record, server } = input;
  const present = folder.present;
  const changed = present && (!record || folder.hash !== record.hash);
  const removed = server?.state === "removed";
  const target = server && server.state === "on" && !server.offHere ? server.target : undefined;
  const done = (rule: number, action: RuleAction, continueAt8 = false): Decision => ({ rule, action, continueAt8 });

  if (from === 0) {
    if (input.skipped) return done(0, "nothing");
    if (input.foreign) {
      if (changed) return done(1, "upload");
      if (!present && record) return done(1, "drop_record");
      return done(1, "nothing");
    }
    if (present && !record && removed) return done(2, "removed_elsewhere");
    if (changed && !server) return done(3, "upload");
    if (changed && record && removed) return done(4, "upload");
    if (changed && server && folder.hash === server.hash) return done(5, "record", true);
    if (changed) return done(6, "upload", true);
    if (!present && record) {
      if (record.moved) return decide(input, 8);
      if (!server || removed) return done(7, "drop_record");
      if (!target) return done(7, "nothing");
      if (server.hash === record.hash) return done(7, "remove", true);
      return decide(input, 8);
    }
  }
  if (target && (!present || (!changed && folder.hash !== target))) return done(8, "restore");
  if (removed && present && !changed) return done(9, "to_removed");
  if (server && (server.state === "paused" || server.offHere) && present && !changed) return done(10, "park");
  if (present && !changed && !server) return done(11, "upload");
  return done(12, "nothing");
}
