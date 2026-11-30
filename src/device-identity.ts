import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { defaultDeviceLabel } from "./device-auth.js";
import { evalHomeRefusal, evalMode } from "./eval-guard.js";
import { mindgraphConfigDir } from "./hook-env.js";

/**
 * One device identity per machine. The browser sign-in sends its id as the
 * OAuth `device_id`, so each machine gets its own grant, and the shell daemon
 * reports presence and polls commands under the same id, so Cloud can tie the
 * two together.
 *
 * It lives in `device.json` in the MindGraph configuration directory:
 * `{device_id, display_name, platform, created_at}`, mode 0600. The id is a
 * random UUID and carries no hostname. An id that earlier versions stored
 * (`device-id`, or the daemon's `device.json`) is adopted only when it fits
 * the OAuth rule; anything else is replaced by a fresh id.
 *
 * The directory comes from `mindgraphConfigDir`, so a refused
 * `MINDGRAPH_HOME` throws before anything is read. An evaluation run without
 * its own `MINDGRAPH_HOME` reads and writes nothing; there
 * `MINDGRAPH_DEVICE_ID`, when valid, is used and kept in memory only.
 */

export const DEVICE_FILENAME = "device.json";
/** The id file of the 0.37.0 sign-in; read for adoption, never written. */
export const LEGACY_DEVICE_ID_FILENAME = "device-id";
/** The rule Cloud applies to an OAuth `device_id`. The daemon's older rule
 * also allowed `:`, which the OAuth one refuses. */
export const DEVICE_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;

export interface DeviceIdentity {
  device_id: string;
  display_name: string;
  platform: string;
  /** Absent only for the in-memory evaluation-run identity. */
  created_at?: string;
}

export function deviceIdentityPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(mindgraphConfigDir(env).dir, DEVICE_FILENAME);
}

function validDeviceId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return DEVICE_ID_RE.test(trimmed) && trimmed !== "." && trimmed !== ".." ? trimmed : undefined;
}

function boundedLabel(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, max);
  return cleaned || undefined;
}

function displayName(): string {
  return defaultDeviceLabel().slice(0, 64);
}

type Stored =
  | { kind: "missing" }
  | { kind: "symlink" }
  | { kind: "file"; record: Record<string, unknown> | undefined };

function readStored(file: string): Stored {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(file);
  } catch {
    return { kind: "missing" };
  }
  if (stat.isSymbolicLink()) return { kind: "symlink" };
  if (!stat.isFile()) return { kind: "file", record: undefined };
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
    return {
      kind: "file",
      record:
        parsed && typeof parsed === "object" && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : undefined,
    };
  } catch {
    return { kind: "file", record: undefined };
  }
}

function legacyDeviceId(dir: string): string | undefined {
  const file = path.join(dir, LEGACY_DEVICE_ID_FILENAME);
  try {
    if (!fs.lstatSync(file).isFile()) return undefined;
    return validDeviceId(fs.readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}

/** The identity in `record`, when it was written by this module (it has
 * `created_at`) and its id fits the OAuth rule. */
function currentIdentity(record: Record<string, unknown> | undefined): DeviceIdentity | undefined {
  if (!record || typeof record.created_at !== "string") return undefined;
  const id = validDeviceId(record.device_id);
  if (!id) return undefined;
  return {
    device_id: id,
    display_name: boundedLabel(record.display_name, 64) ?? displayName(),
    platform: boundedLabel(record.platform, 32) ?? process.platform,
    created_at: record.created_at,
  };
}

/** Errors from `link` on a filesystem that has no hard links. */
const NO_HARD_LINKS = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS"]);

/** Write `identity` to `file` from a fresh `wx` temporary file (0600),
 * synced first. With `replace` false the file must not exist yet: the
 * temporary file is hard-linked into place, which fails when another process
 * created `file` first, and `file` is then left as it is. With `replace` the
 * older file is renamed over, never a planted symlink. */
function writeIdentity(file: string, identity: DeviceIdentity, replace: boolean): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  let fd: number | undefined;
  try {
    fd = fs.openSync(temporary, "wx", 0o600);
    fs.writeFileSync(fd, `${JSON.stringify(identity, null, 2)}\n`, "utf8");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    if (!replace) {
      try {
        fs.linkSync(temporary, file);
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "EEXIST") return;
        if (!code || !NO_HARD_LINKS.has(code)) throw error;
      }
    }
    // Checked again just before the rename: never replace a planted link.
    let planted = false;
    try {
      planted = fs.lstatSync(file).isSymbolicLink();
    } catch {
      // ENOENT: the first run.
    }
    if (planted) throw new Error(`${file} is a symbolic link`);
    fs.renameSync(temporary, file);
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // already closed
      }
    }
    // Gone after a rename; after a link (or a refusal) it is removed here.
    fs.rmSync(temporary, { force: true });
  }
}

/**
 * The machine's device identity, created on first use. Undefined when it
 * cannot be persisted (a symlinked `device.json`, a read-only directory, or
 * an evaluation run without its own `MINDGRAPH_HOME`): callers then send no
 * device id at all rather than a new one each time. Throws
 * `MindgraphHomeRefusedError` for a refused home.
 */
export function loadOrCreateDeviceIdentity(
  env: NodeJS.ProcessEnv = process.env,
): DeviceIdentity | undefined {
  // A refused home throws here, in an evaluation run too.
  const file = deviceIdentityPath(env);
  const dir = path.dirname(file);
  if (evalMode(env)) {
    const override = validDeviceId(env.MINDGRAPH_DEVICE_ID);
    if (override) return { device_id: override, display_name: displayName(), platform: process.platform };
    if (evalHomeRefusal(env)) return undefined;
  }
  const stored = readStored(file);
  if (stored.kind === "symlink") return undefined;
  const existing = stored.kind === "file" ? stored.record : undefined;
  const current = currentIdentity(existing);
  if (current) return current;

  // Adopt the 0.37.0 sign-in's id first: a grant may already be keyed to it.
  // Then the daemon's older device.json id, when it fits the OAuth rule.
  const adopted = legacyDeviceId(dir) ?? validDeviceId(existing?.device_id);
  const identity: DeviceIdentity = {
    device_id: adopted ?? crypto.randomUUID(),
    display_name: boundedLabel(existing?.display_name, 64) ?? displayName(),
    platform: boundedLabel(existing?.platform, 32) ?? process.platform,
    created_at: new Date().toISOString(),
  };
  try {
    writeIdentity(file, identity, stored.kind !== "missing");
  } catch {
    return undefined;
  }
  // A first device.json is created only if none exists yet, so when two
  // processes create it at the same moment both use the one that landed.
  // Replacing an older device.json renames over it; two processes doing
  // that at once agree when they adopted its id, and otherwise the last
  // rename wins. Either way, use whichever identity is on disk now.
  const written = readStored(file);
  return written.kind === "file" ? currentIdentity(written.record) : undefined;
}
