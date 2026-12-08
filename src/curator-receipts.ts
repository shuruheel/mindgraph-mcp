import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { CuratorSkipReason } from "./hook-memory.js";

/** Per-turn receipts of the session curator hook in shadow mode.
 *
 * One JSON line per evaluated turn, appended to
 * `<runtime dir>/curator-shadow-receipts.jsonl` (the directory that holds the
 * hook's session ledgers), file mode 0600. A receipt carries no session text
 * and no memory text: the turn is named by a hash of its idempotency key, and
 * every other field is a number, a boolean, null or a short machine code.
 *
 * Bounded: before an append that would take the file past
 * `CURATOR_RECEIPT_MAX_BYTES` (2 MiB, about 7,000 lines), the file is renamed
 * to `curator-shadow-receipts.1.jsonl`, replacing the previous one. At most
 * two generations exist, so receipts never hold more than about 4 MiB plus one
 * dispatch's lines. */

export const CURATOR_RECEIPT_FILE = "curator-shadow-receipts.jsonl";
export const CURATOR_RECEIPT_ROTATED_FILE = "curator-shadow-receipts.1.jsonl";
export const CURATOR_RECEIPT_MAX_BYTES = 2 * 1024 * 1024;

/** Failure of a sent turn, from the hook's side. `rejected` is the server
 * refusing a shadow request (HTTP 403): a normal outcome, not retried. */
export type CuratorReceiptFailure =
  | "rejected"
  | "http_error"
  | "timeout"
  | "network"
  | "invalid_response";

export interface CuratorReceipt {
  v: 1;
  ts: string;
  /** Hook event that dispatched the turn (Stop, PreCompact, SessionEnd). */
  event: string;
  /** First 32 hex characters of sha256(idempotency key). */
  turn_id: string;
  /** Why the turn was not sent; null when it was. */
  skip_reason: CuratorSkipReason | null;
  latency_ms: number | null;
  http_status: number | null;
  /** The reply was an object with `accepted_ops` and `refused_ops` arrays and no `shadow_failure`. */
  parsed_ok: boolean | null;
  accepted_ops: number | null;
  refused_ops: number | null;
  /** The reply said the shadow route served it (`shadow_route: true`). */
  shadow_route: boolean | null;
  failure: CuratorReceiptFailure | null;
  /** The server's machine-readable error code, when it sent a safe one. */
  error_code: string | null;
}

export function curatorReceiptPath(dir: string): string {
  return path.join(dir, CURATOR_RECEIPT_FILE);
}

export function curatorReceiptTurnId(idempotencyKey: string): string {
  return crypto.createHash("sha256").update(idempotencyKey).digest("hex").slice(0, 32);
}

const SAFE_CODE = /^[a-z][a-z0-9_]{0,63}$/;

/** A server error code is kept only when it is a short snake_case token, so a
 * receipt can never carry free text from an error body. */
export function safeErrorCode(code: unknown): string | null {
  return typeof code === "string" && SAFE_CODE.test(code) ? code : null;
}

/** Append receipts, rotating first when the append would pass `maxBytes`.
 * Creates the directory (0700) and file (0600) when missing, refuses to
 * follow a symlink at the file's path, and never throws: receipts are
 * bookkeeping and must not change what a hook does. */
export function appendCuratorReceipts(
  dir: string,
  receipts: CuratorReceipt[],
  opts: { maxBytes?: number } = {},
): void {
  if (receipts.length === 0) return;
  const maxBytes = opts.maxBytes ?? CURATOR_RECEIPT_MAX_BYTES;
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = curatorReceiptPath(dir);
    const data = receipts.map((r) => `${JSON.stringify(r)}\n`).join("");
    let size = 0;
    try {
      size = fs.lstatSync(file).size;
    } catch {
      // No file yet.
    }
    if (size > 0 && size + Buffer.byteLength(data) > maxBytes) {
      fs.renameSync(file, path.join(dir, CURATOR_RECEIPT_ROTATED_FILE));
    }
    const flags =
      fs.constants.O_WRONLY |
      fs.constants.O_APPEND |
      fs.constants.O_CREAT |
      (fs.constants.O_NOFOLLOW ?? 0);
    const fd = fs.openSync(file, flags, 0o600);
    try {
      try {
        fs.fchmodSync(fd, 0o600);
      } catch {
        // Best effort on filesystems without POSIX modes.
      }
      fs.writeSync(fd, data);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // Receipts are bookkeeping; a failed write never changes the hook.
  }
}
