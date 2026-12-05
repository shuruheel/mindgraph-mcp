/**
 * An in-memory stand-in for the personal items endpoint, for sync tests.
 *
 * It models what a client can observe: the actions a device may call and the
 * answers it gets (status, `code`, body shape), plus the changes a member
 * makes elsewhere (pause, remove, confirm, turn off for a device or folder).
 */

import { createHash, randomUUID } from "node:crypto";

import type { ApiAnswer, PersonalApi } from "../../src/skill-sync-api.js";
import { bundleHash, type FileEntry } from "../../src/skill-sync-core.js";

interface Version {
  version: number;
  hash: string;
  files: FileEntry[];
  installation: string;
  held: boolean;
  historyOnly: boolean;
}

interface Item {
  uid: string;
  kind: string;
  tool: string;
  name: string;
  description: string;
  /** Seconds, as the server reports them. */
  updatedAt: number;
  state: "on" | "paused" | "removed";
  version: number;
  hash: string;
  held: boolean;
  origin: string;
  confirmedVersion: number;
  confirmedHash: string;
  off: { installations: Set<string>; folders: Set<string> };
  versions: Version[];
}

const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** A script line shaped like one that carries a token. Not a credential:
 * assembled from pieces so that no scanner reads it as one. */
export const TOKEN_SHAPED_LINE =
  'curl -H "Authorization: ' + "Bea" + "rer " + ["q7Zr2LmX", "9vTn4KpW", "8sYd3HcB", "6fJg1NaE"].join("") + '" x\n';

export class PersonalItemsFake {
  readonly items = new Map<string, Item>();
  readonly blobs = new Map<string, Buffer>();
  readonly operations = new Map<string, Record<string, unknown>>();
  readonly reports = new Map<string, Record<string, unknown>>();
  /** Every action received, in order. */
  readonly calls: Array<{ installation: string; action: string }> = [];
  /** Installations the member turned on. A device not listed gets the
   * answer a chat app would: no `installation`, uploads refused. */
  readonly enrolled = new Set<string>();
  /** Called before each request is handled; throwing makes the request fail
   * as an unreachable server would. Returning "after" handles the request
   * and then loses the answer. */
  fault: ((installation: string, body: Record<string, unknown>) => "after" | void) | undefined;
  /** Replaces the answer to `get`, for tests of a hostile file list. */
  fileListOverride: ((files: FileEntry[]) => unknown[]) | undefined;
  /** The clock for `updated_at`, in seconds: each save is one later. */
  clock = 1_800_000_000;

  device(installation: string): PersonalApi {
    return {
      call: async (body) => {
        const lose = this.fault?.(installation, body);
        this.calls.push({ installation, action: String(body.action) });
        const answer = this.handle(installation, body);
        if (lose === "after") throw new Error("answer lost");
        return JSON.parse(JSON.stringify(answer)) as ApiAnswer;
      },
    };
  }

  private refuse(status: number, code: string): ApiAnswer {
    return { status, body: { error: code, code } };
  }

  private key(kind: string, name: string, tool = ""): string {
    return `${kind}/${tool}/${name}`;
  }

  private effective(item: Item, viewer: string): { version: number; hash: string } | undefined {
    if (!item.held || item.origin === viewer) return { version: item.version, hash: item.hash };
    return item.confirmedVersion > 0 ? { version: item.confirmedVersion, hash: item.confirmedHash } : undefined;
  }

  private json(item: Item, viewer: string): Record<string, unknown> {
    const effective = this.effective(item, viewer);
    return {
      uid: item.uid,
      kind: item.kind,
      tool: item.tool,
      name: item.name,
      description: item.description,
      updated_at: item.updatedAt,
      state: item.state,
      version: item.version,
      bundle_hash: item.hash,
      held: item.held,
      origin_installation: item.origin,
      confirmed_version: item.confirmedVersion,
      confirmed_bundle_hash: item.confirmedHash,
      effective_version: effective?.version ?? null,
      effective_bundle_hash: effective?.hash ?? null,
      off: { installations: [...item.off.installations], folders: [...item.off.folders] },
    };
  }

  private byUid(uid: unknown): Item | undefined {
    return [...this.items.values()].find((item) => item.uid === uid);
  }

  private handle(installation: string, body: Record<string, unknown>): ApiAnswer {
    const device = this.enrolled.has(installation);
    const action = String(body.action);
    if (action === "list") {
      if (!device) return { status: 200, body: { total: 0, items: [] } };
      const items = [...this.items.values()]
        .filter((item) => typeof body.kind !== "string" || item.kind === body.kind)
        .map((item) => this.json(item, installation));
      const installations = [...this.reports].map(([id, report]) => ({
        installation: id,
        name: String(report.installation_name ?? ""),
      }));
      return {
        status: 200,
        body: { total: items.length, items, suggestions: [], installations, installation },
      };
    }
    if (!device) return this.refuse(403, "not_allowed");
    switch (action) {
      case "blob_check": {
        const hashes = (body.hashes as string[]) ?? [];
        return { status: 200, body: { missing: hashes.filter((hash) => !this.blobs.has(hash)) } };
      }
      case "blob_put": {
        const blobs = (body.blobs as Array<{ sha256: string; data: string }>) ?? [];
        for (const blob of blobs) {
          const bytes = Buffer.from(blob.data, "base64");
          if (sha(bytes) !== blob.sha256) return this.refuse(400, "invalid");
          this.blobs.set(blob.sha256, bytes);
        }
        return { status: 200, body: { received: blobs.length } };
      }
      case "blob_get": {
        const hashes = (body.hashes as string[]) ?? [];
        return {
          status: 200,
          body: {
            blobs: hashes
              .filter((hash) => this.blobs.has(hash))
              .map((hash) => ({ sha256: hash, data: (this.blobs.get(hash) as Buffer).toString("base64") })),
            not_sent: [],
          },
        };
      }
      case "put":
        return this.put(installation, body);
      case "remove": {
        const item = this.byUid(body.uid);
        if (!item) return this.refuse(404, "not_found");
        if (item.version !== body.base_version) return this.refuse(409, "moved");
        item.state = "removed";
        return { status: 200, body: this.json(item, installation) };
      }
      case "get": {
        const item = this.byUid(body.uid);
        if (!item) return this.refuse(404, "not_found");
        const wanted = typeof body.version === "number" ? body.version : this.effective(item, installation)?.version;
        const version = item.versions.find((entry) => entry.version === wanted);
        if (!version) return this.refuse(404, "not_found");
        if (version.held && version.installation !== installation) return this.refuse(403, "not_allowed");
        const files = this.fileListOverride ? this.fileListOverride(version.files) : version.files;
        return { status: 200, body: { version: version.version, bundle_hash: version.hash, files } };
      }
      case "report":
        this.reports.set(installation, body);
        return { status: 200, body: { installation: { installation } } };
      case "set_off_here": {
        const item = this.byUid(body.uid);
        if (!item) return this.refuse(404, "not_found");
        if (body.here_off === true) item.off.installations.add(installation);
        else item.off.installations.delete(installation);
        return { status: 200, body: this.json(item, installation) };
      }
      default:
        return this.refuse(403, "not_allowed");
    }
  }

  private put(installation: string, body: Record<string, unknown>): ApiAnswer {
    const operation = `${installation}/${String(body.operation_id)}`;
    const stored = this.operations.get(operation);
    if (stored) return { status: 200, body: { ...stored, replayed: true } };
    const files = body.files as FileEntry[];
    const name = String(body.name);
    const kind = String(body.kind);
    const tool = String(body.tool ?? "");
    if (kind === "skill" ? tool !== "" : !/^[a-z0-9-]{1,32}$/.test(tool)) return this.refuse(400, "invalid");
    if (kind === "skill" && !files.some((file) => file.path === "SKILL.md")) return this.refuse(400, "invalid");
    for (const file of files) if (!this.blobs.has(file.sha256)) return this.refuse(409, "missing_blobs");
    const hash = bundleHash(files);
    const key = this.key(kind, name, tool);
    let item = this.items.get(key);
    const historyOnly = body.history_only === true;
    if (!item && historyOnly) return this.refuse(404, "not_found");
    // A stand-in for the server's rule: a skill's `SKILL.md`, or any file of
    // an agent or command, that carries a setting which grants something.
    const texts = files
      .filter((file) => (kind === "skill" ? file.path === "SKILL.md" : kind === "agent" || kind === "command"))
      .map((file) => (this.blobs.get(file.sha256) as Buffer).toString());
    const held = texts.some((text) => /^(allowed-tools|permissionMode):/m.test(text) || /^sandbox_mode\s*=/m.test(text));
    const firstSeen = !item;
    if (item && !historyOnly && item.hash === hash && item.state !== "removed") {
      const answer = { uid: item.uid, version: item.version, bundle_hash: hash, created: false, held: item.held, history_only: false, unchanged: true, hold: "", first_seen: false };
      this.operations.set(operation, answer);
      return { status: 200, body: answer };
    }
    if (!item) {
      item = {
        uid: randomUUID(),
        kind,
        tool,
        name,
        description: "",
        updatedAt: 0,
        state: "on",
        version: 0,
        hash: "",
        held: false,
        origin: "",
        confirmedVersion: 0,
        confirmedHash: "",
        off: { installations: new Set(), folders: new Set() },
        versions: [],
      };
      this.items.set(key, item);
    }
    const version = Math.max(0, ...item.versions.map((entry) => entry.version)) + 1;
    const displaced =
      !historyOnly && !firstSeen && item.version !== (body.base_version ?? null) ? item.version : null;
    item.versions.push({ version, hash, files, installation, held: held && !historyOnly, historyOnly });
    if (!historyOnly) {
      this.clock += 1;
      item.updatedAt = this.clock;
      if (typeof body.description === "string") item.description = body.description;
      item.version = version;
      item.hash = hash;
      item.held = held;
      item.origin = installation;
      if (!held) {
        item.confirmedVersion = version;
        item.confirmedHash = hash;
      }
      if (item.state === "removed") item.state = "on";
    }
    const answer = {
      uid: item.uid,
      version,
      bundle_hash: hash,
      created: firstSeen,
      displaced,
      held: held && !historyOnly,
      history_only: historyOnly,
      hold: held && !historyOnly ? "grants_tools" : "",
      first_seen: firstSeen,
    };
    this.operations.set(operation, answer);
    return { status: 200, body: answer };
  }

  // ── What the member does elsewhere ──────────────────────────────────

  item(name: string, kind = "skill", tool = ""): Item {
    const item = this.items.get(this.key(kind, name, tool));
    if (!item) throw new Error(`no item ${kind}/${tool}/${name}`);
    return item;
  }

  /** Every item of a kind, for tests of what was saved. */
  ofKind(kind: string): Item[] {
    return [...this.items.values()].filter((item) => item.kind === kind);
  }

  /** The text of an item's one file, as last saved. */
  text(item: Item): string {
    const version = item.versions.find((entry) => entry.version === item.version) as Version;
    return (this.blobs.get(version.files[0].sha256) as Buffer).toString();
  }

  setState(name: string, state: Item["state"], kind = "skill", tool = ""): void {
    this.item(name, kind, tool).state = state;
  }

  confirm(name: string, kind = "skill", tool = ""): void {
    const item = this.item(name, kind, tool);
    item.held = false;
    item.confirmedVersion = item.version;
    item.confirmedHash = item.hash;
    for (const version of item.versions) if (version.version === item.version) version.held = false;
  }

  offForDevice(name: string, installation: string, off = true): void {
    const set = this.item(name).off.installations;
    if (off) set.add(installation);
    else set.delete(installation);
  }

  offForFolder(name: string, folder: string, off = true): void {
    const set = this.item(name).off.folders;
    if (off) set.add(folder);
    else set.delete(folder);
  }

  /** Versions that became current at some point, oldest first. */
  currentVersions(name: string): number[] {
    return this.item(name)
      .versions.filter((version) => !version.historyOnly)
      .map((version) => version.version);
  }

  historyOnly(name: string): number {
    return this.item(name).versions.filter((version) => version.historyOnly).length;
  }
}
