/**
 * A loopback fake of MindGraph Cloud that enforces the server rules the
 * desktop client depends on, so a test fails where production would refuse.
 *
 * The rules, status codes and body shapes live in
 * `test/fixtures/cloud-rules-v0.json` (client-facing behaviour only). This
 * file serves them over real HTTP on 127.0.0.1:
 *
 * - the token endpoint (`authorization_code` and rotating `refresh_token`,
 *   a 30 s grace that returns the same pair, reuse revoking the family), and
 *   the two dashboard steps of the browser sign-in;
 * - ES256 access tokens shaped like production's (`token_use: "api"`, no
 *   `agent_id` unless stamped), bound to `mcp:127.0.0.1:<sub>`;
 * - the identity rule (a foreign `agent_id`, `?agent_id`, `by` or
 *   `mapping.agent_id` is 403 `agent_identity_mismatch`), checked on every
 *   graph route, which is stricter than production on reads; memory.v1
 *   bodies instead refuse any field they do not define with 400;
 * - the management deny for OAuth tokens under `/v1/`, with two allowlists;
 * - the scope gate, Space admission and `ensure_space` profiles, including
 *   the writes that tag an unknown Space into being without a Space node;
 * - checkout recognition, the work-dashboard routes and the monthly quota;
 * - a recorder of every request (never a token or a body).
 *
 * Modes: in `device` and `apikey` the fake is Cloud and recognises both
 * credential kinds, as Cloud does; the mode names the one the test
 * provisions (`issueDeviceSession()` or `apiKey`). What differs between them
 * follows from the credential: an unbound API key's body `agent_id` is
 * honoured and it may call `ensure_space`. `local` is a keyless graph server
 * on this machine: no auth, no identity binding, and no `/v1` or `/oauth`.
 *
 * Every switch can be flipped mid-test with `configure`, and the fake's
 * clock can be moved with `advanceClock` instead of waiting.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { DeviceAuthRecord } from "../../src/device-auth.js";

// ---- The rules file ---------------------------------------------------------

interface RuleShape {
  status: number;
  body: Record<string, unknown>;
}

interface TokenErrorShape {
  status: number;
  error: string;
  error_description: string;
}

interface RouteEntry {
  method: string;
  path: string;
}

interface TypedWriteRoute {
  field: string;
  placement?: "*" | string[];
  refused?: string[];
  /** The `{action}` label of `space_uid_unsupported` on this route. */
  unsupported?: string;
}

/** A write that checks only the Space grant, never that the Space exists. */
interface GrantCheckedWrite {
  /** The body field naming the Space. */
  field: string;
  /** Only this `action` places a node. */
  action?: string;
  /** Only a body carrying this object places a node (an identity anchor). */
  requires?: string;
  /** No node is placed when this body flag is true. */
  skipped_by?: string;
  /** The write also needs `identity:write:<namespace>`, which a Space-scoped key never carries. */
  namespace_capability?: boolean;
}

interface MemoryV1Body {
  fields: string[];
  required: string[];
}

export interface CloudRules {
  contract: string;
  revision: number;
  token: {
    token_endpoint: string;
    revocation_endpoint: string;
    client_id: string;
    offered_scopes: string[];
    default_scope: string;
    access_token_ttl_seconds: number;
    refresh_ttl_days: number;
    family_ttl_days: number;
    code_ttl_seconds: number;
    rotation_grace_seconds: number;
    response_keys: string[];
    response_headers: Record<string, string>;
    errors: Record<string, TokenErrorShape>;
  };
  jwt: {
    header: { alg: string; typ: string };
    claims: string[];
    token_use: string;
    stamped_claim: string;
    expiry_leeway_seconds: number;
    bound_agent: string;
    client_host: string;
    stamped_agent: string;
    token_scope_map: Record<string, string>;
  };
  rules: Record<string, RuleShape>;
  allowlists: Record<FakeAllowlist, RouteEntry[]>;
  scopes: {
    none: string[];
    admin_exact: string[];
    admin_prefix: string[];
    evolve: string[];
    read_only_post: string[];
  };
  identity: {
    fields: string[];
    creator_filters: (RouteEntry & { field: string })[];
    tolerant_header: string;
  };
  spaces: {
    always_known: string[];
    typed_write_routes: Record<string, TypedWriteRoute>;
    scoped_read_routes: string[];
    tagging_routes: string[];
    grant_checked_writes: { routes: Record<string, GrantCheckedWrite> };
    memory_v1: {
      prefix: string;
      headers: Record<string, string>;
      bodies: Record<string, MemoryV1Body | string>;
    };
    ensure_space: { route: string; action: string; kinds: Record<string, string> };
  };
  recognition: {
    matched: Record<string, unknown>;
    ambiguous: Record<string, unknown>;
    new_identity: Record<string, unknown>;
  };
  work_dashboard: {
    widgets: Record<string, unknown>;
    feed: Record<string, unknown>;
    sessions: Record<string, unknown>;
    presence_put: Record<string, unknown>;
    device_presence_put: Record<string, unknown>;
    device_commands: Record<string, unknown>;
    device_id_pattern: string;
  };
  ontology_tools: Record<string, unknown>;
  governance_permit: Record<string, unknown>;
}

export const CLOUD_RULES_PATH = fileURLToPath(new URL("../fixtures/cloud-rules-v0.json", import.meta.url));
export const CLOUD_RULES: CloudRules = JSON.parse(fs.readFileSync(CLOUD_RULES_PATH, "utf8")) as CloudRules;

/** Preload for spawned children that tags their requests for the recorder. */
export const PROCESS_TAG_PRELOAD = path.join(path.dirname(fileURLToPath(import.meta.url)), "process-tag.cjs");
export const PROCESS_TAG_HEADER = "x-mindgraph-test-process";
export const PROCESS_TAG_ENV = "MINDGRAPH_TEST_PROCESS_TAG";

/**
 * Fill a rules-file template: a string that is exactly `{name}` becomes the
 * value itself (a number stays a number); `{name}` inside a longer string is
 * replaced by its text. Unknown names are left as written.
 */
export function fillTemplate<T>(template: T, vars: Record<string, unknown>): T {
  const fill = (value: unknown): unknown => {
    if (typeof value === "string") {
      const whole = /^\{(\w+)\}$/.exec(value);
      if (whole && whole[1] in vars) return vars[whole[1]];
      return value.replace(/\{(\w+)\}/g, (match, name: string) => (name in vars ? String(vars[name]) : match));
    }
    if (Array.isArray(value)) return value.map(fill);
    if (value && typeof value === "object") {
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, fill(item)]));
    }
    return value;
  };
  return fill(template) as T;
}

// ---- Public types -----------------------------------------------------------

export type FakeMode = "device" | "apikey" | "local";
/** `base`: today's production allowlist. `device-sessions`: the allowlist that
 * adds the device-session and execution-session routes; those routes exist
 * only under it, and only under it does Cloud carry a viewer role. */
export type FakeAllowlist = "base" | "device-sessions";
/** How `ensure_space` answers a device token (and an agent-bound key). */
export type SpaceProfile = "member-with-roles" | "space-creator";
export type CredentialKind = "device" | "apikey" | "none" | "invalid";

export interface FakeApiKey {
  /** Must start with `mg_live_`, as Cloud's API keys do. */
  key: string;
  /** An agent-bound key: a different `agent_id` is refused, tolerant or not. */
  boundAgent?: string;
  /** Path scopes (`read`, `write`, `evolve`, `admin`, `board:read`, `*`). Default read, write and evolve. */
  scopes?: string[];
  /** A Space-scoped key: it reads and writes only these Spaces and never creates one. */
  spaces?: string[];
}

export interface CloudRulesFakeSwitches {
  allowlist: FakeAllowlist;
  profile: SpaceProfile;
  /** The 30 s rotation grace; off models a server that cannot open its sealed grace cache. */
  rotationGrace: boolean;
  /** Delay every token-endpoint answer, after its state change, to model a slow refresh. */
  tokenDelayMs: number;
  /** Stamp an `agent_id` claim on new tokens: `true` for the canonical desktop identity, or an explicit id. */
  stampAgentId: boolean | string;
  /** Ignore a foreign agent id under a device token and answer with `x-mindgraph-agent-id`. */
  tolerant: boolean;
  /** The account is an org viewer (effective only under the `device-sessions` allowlist). */
  viewer: boolean;
  /** Who the presence routes say can read presence. `"member"` adds
   * `presence_visibility: "member"` to their answers, and `scope: "member"`
   * to the read; `null` is a Cloud that says nothing about it. */
  presenceVisibility: "member" | null;
  /** What the browser consent step does. */
  consent: "approve" | "deny";
  /** Monthly API-call quota; `null` is unlimited. */
  quota: { plan: string; limit: number; used: number } | null;
  /** Lifetime of new access tokens. */
  accessTokenTtlSeconds: number;
}

export interface CloudRulesFakeOptions extends Partial<CloudRulesFakeSwitches> {
  mode?: FakeMode;
  /** The signed-in account. Random UUIDs by default. */
  account?: { sub?: string; org?: string };
  /** API keys Cloud knows. Default: one unbound org key. */
  apiKeys?: FakeApiKey[];
  /** Spaces that exist besides `space:org`. */
  spaces?: string[];
  /** Repositories connected to the org, for checkout recognition. */
  repositories?: { id: string; fullName: string }[];
}

export interface RecordedRequest {
  seq: number;
  /** The fake's clock, in epoch milliseconds. */
  at: number;
  method: string;
  path: string;
  host: string;
  /** From the `x-mindgraph-test-process` header (see `process-tag.cjs`), else `untagged`. */
  process: string;
  credential: CredentialKind;
  /** `bound`: names the bound agent; `foreign`: names another one; `unbound`: the credential binds no agent. */
  agentId: "absent" | "bound" | "foreign" | "unbound";
  agentIdSources: string[];
  status: number;
  /** An error answer's `code` (the OAuth `error` on the token endpoint). */
  code?: string;
  /** The body's `action` (`output_type` for distill), or the token request's `grant_type`. */
  action?: string;
  spaceUid?: string;
}

export interface FakeRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  body: unknown;
  headers: http.IncomingHttpHeaders;
  credential: CredentialKind;
  boundAgent?: string;
  /** The Space a typed write was admitted to, if it named one. */
  appliedSpace?: string;
}

export interface FakeReply {
  status?: number;
  body?: unknown;
  /** A body sent as written, in place of `body`; it may be empty or not JSON. */
  text?: string;
  headers?: Record<string, string>;
}

export type FakeRouteHandler = (request: FakeRequest) => FakeReply | Promise<FakeReply>;

export interface SpaceRecord {
  uid: string;
  /**
   * `seed`: existed at start; `ensure_space`: created by ensure_space;
   * `tagged`: a write placed a node there, so routes admit the Space, but it
   * has no Space node (`GET /node` is 404 and `ensure_space` creates one).
   */
  origin: "seed" | "ensure_space" | "tagged";
  label?: string;
}

// ---- Internals --------------------------------------------------------------

interface Reply {
  status: number;
  body?: unknown;
  text?: string;
  headers?: Record<string, string>;
  delayMs?: number;
}

interface Grant {
  id: string;
  sub: string;
  org: string;
  clientId: string;
  deviceId: string | null;
  scopes: string[];
  createdAt: number;
  active: boolean;
}

interface Authorization {
  id: string;
  clientId: string;
  redirectUri: string;
  scope: string;
  challenge: string;
  grantId: string;
  status: "approved" | "consumed";
  issuedAt: number;
  cache?: { familyId: string; verifierHash: string; redeemedAt: number; sealed?: TokenResponse };
}

interface RefreshRow {
  grantId: string;
  familyId: string;
  clientId: string;
  expiresAt: number;
  familyExpiresAt: number;
  rotatedAt?: number;
  revoked: boolean;
  sealed?: TokenResponse;
}

type TokenResponse = Record<string, unknown>;

interface Tenant {
  kind: "device" | "apikey" | "local";
  sub?: string;
  org?: string;
  scopes: string[];
  boundAgent?: string;
  spaces?: string[];
}

class TokenFailure extends Error {
  constructor(readonly shape: TokenErrorShape) {
    super(shape.error_description);
  }
}

const DAY_MS = 86_400_000;
/** The sign-in's device id, as Cloud's authorize step validates it. */
const DEVICE_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
/** What the desktop client asks for at sign-in. */
const DESKTOP_SCOPE = "graph:read graph:write board:read";

function sha256Hex(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function randomToken(): string {
  return crypto.randomBytes(32).toString("base64url");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function rule(name: string, vars: Record<string, unknown> = {}): Reply {
  const shape = CLOUD_RULES.rules[name];
  if (!shape) throw new Error(`cloud-rules-v0.json has no rule ${name}`);
  return { status: shape.status, body: fillTemplate(shape.body, vars) };
}

function tokenError(name: string, vars: Record<string, unknown> = {}): TokenFailure {
  const shape = CLOUD_RULES.token.errors[name];
  if (!shape) throw new Error(`cloud-rules-v0.json has no token error ${name}`);
  return new TokenFailure(fillTemplate(shape, vars));
}

/** `/a/{id}/b` matches `/a/x/b`: each parameter is one non-empty segment. */
function pathMatches(pattern: string, actual: string): boolean {
  const source = pattern
    .split(/\{\w+\}/)
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("[^/]+");
  return new RegExp(`^${source}$`).test(actual);
}

function validSpaceUid(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.trim() === value && Buffer.byteLength(value) <= 512;
}

/** The JWS algorithms a JWT header may name; anything else (`none`) does not decode. */
const JWS_ALGS = new Set(["HS256", "HS384", "HS512", "ES256", "ES384", "RS256", "RS384", "RS512", "PS256", "PS384", "PS512", "EdDSA"]);

/** A JWT's header, if it decodes: at least three parts and a JWS `alg`. */
function jwtHeader(token: string): Record<string, unknown> | undefined {
  const parts = token.split(".");
  if (parts.length < 3) return undefined;
  try {
    const header: unknown = JSON.parse(Buffer.from(parts.slice(0, -2).join("."), "base64url").toString("utf8"));
    return isRecord(header) && typeof header.alg === "string" && JWS_ALGS.has(header.alg) ? header : undefined;
  } catch {
    return undefined;
  }
}

function b64urlJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---- The fake ---------------------------------------------------------------

export class CloudRulesFake {
  readonly mode: FakeMode;
  readonly account: { sub: string; org: string };
  readonly apiKeys: FakeApiKey[];
  readonly switches: CloudRulesFakeSwitches;

  private readonly server: http.Server;
  private readonly keyPair = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  private readonly kid = `fake-${crypto.randomBytes(4).toString("hex")}`;
  private origin = "";
  private clockOffsetMs = 0;
  private seq = 0;
  private uidCounter = 0;
  private readonly records: RecordedRequest[] = [];
  private readonly grants = new Map<string, Grant>();
  private readonly authorizations = new Map<string, Authorization>();
  private readonly refreshRows = new Map<string, RefreshRow>();
  private readonly deviceApprovals = new Map<string, { status: "authorized" | "denied" | "claimed"; code?: string }>();
  private readonly knownSpaces = new Map<string, SpaceRecord>();
  private readonly repositories: { id: string; fullName: string }[];
  private readonly customRoutes: { method: string; path: string | RegExp; handler: FakeRouteHandler }[] = [];
  private presence: { updated_at: string | null; sessions: unknown[] } = { updated_at: null, sessions: [] };

  private constructor(options: CloudRulesFakeOptions) {
    this.mode = options.mode ?? "device";
    this.account = {
      sub: options.account?.sub ?? crypto.randomUUID(),
      org: options.account?.org ?? crypto.randomUUID(),
    };
    this.apiKeys = options.apiKeys ?? [{ key: `mg_live_fake_${crypto.randomBytes(12).toString("hex")}` }];
    for (const key of this.apiKeys) {
      if (!key.key.startsWith("mg_live_")) throw new Error("A fake API key must start with mg_live_.");
    }
    this.switches = {
      allowlist: options.allowlist ?? "base",
      profile: options.profile ?? "member-with-roles",
      rotationGrace: options.rotationGrace ?? true,
      tokenDelayMs: options.tokenDelayMs ?? 0,
      stampAgentId: options.stampAgentId ?? false,
      tolerant: options.tolerant ?? false,
      viewer: options.viewer ?? false,
      presenceVisibility: options.presenceVisibility ?? null,
      consent: options.consent ?? "approve",
      quota: options.quota ? { ...options.quota } : null,
      accessTokenTtlSeconds: options.accessTokenTtlSeconds ?? CLOUD_RULES.token.access_token_ttl_seconds,
    };
    for (const uid of CLOUD_RULES.spaces.always_known) this.knownSpaces.set(uid, { uid, origin: "seed" });
    for (const uid of options.spaces ?? []) this.knownSpaces.set(uid, { uid, origin: "seed" });
    this.repositories = [...(options.repositories ?? [])];
    this.server = http.createServer((req, res) => {
      void this.handle(req, res);
    });
  }

  /** Start a fake on 127.0.0.1 with an ephemeral port. */
  static async start(options: CloudRulesFakeOptions = {}): Promise<CloudRulesFake> {
    const fake = new CloudRulesFake(options);
    await new Promise<void>((resolve, reject) => {
      fake.server.once("error", reject);
      fake.server.listen(0, "127.0.0.1", () => resolve());
    });
    const { port } = fake.server.address() as AddressInfo;
    fake.origin = `http://127.0.0.1:${port}`;
    return fake;
  }

  async close(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  /** The API base URL (and, for sign-in, the dashboard URL). Also the token issuer. */
  get baseUrl(): string {
    return this.origin;
  }

  get tokenEndpoint(): string {
    return `${this.origin}${CLOUD_RULES.token.token_endpoint}`;
  }

  get revocationEndpoint(): string {
    return `${this.origin}${CLOUD_RULES.token.revocation_endpoint}`;
  }

  /** The default API key. */
  get apiKey(): string {
    return this.apiKeys[0].key;
  }

  /** The agent a token issued now is bound to. */
  get boundAgent(): string {
    return this.stampedAgent() ?? this.derivedAgent(this.account.sub);
  }

  /** Flip switches mid-test. */
  configure(changes: Partial<CloudRulesFakeSwitches>): void {
    Object.assign(this.switches, changes);
    if (changes.quota) this.switches.quota = { ...changes.quota };
  }

  /** Move the fake's clock (token lifetimes, grace windows, code expiry). */
  advanceClock(ms: number): void {
    this.clockOffsetMs += ms;
  }

  now(): number {
    return Date.now() + this.clockOffsetMs;
  }

  // ---- Test helpers ----

  /** A signed-in desktop record, as `browserDeviceSignIn` returns it, without a browser. */
  issueDeviceSession(options: { scopes?: string[]; deviceId?: string } = {}): DeviceAuthRecord {
    const scope = options.scopes ? options.scopes.join(" ") : DESKTOP_SCOPE;
    const grant = this.ensureGrant(options.deviceId ?? null, scope.split(" "));
    const familyId = crypto.randomUUID();
    const response = this.issuePair(grant, scope, familyId, grant.createdAt + CLOUD_RULES.token.family_ttl_days * DAY_MS);
    return {
      v: 1,
      baseUrl: this.origin,
      dashboardUrl: this.origin,
      orgId: grant.org,
      accountId: grant.sub,
      grantId: grant.id,
      signInId: crypto.randomUUID(),
      clientId: CLOUD_RULES.token.client_id,
      accessToken: String(response.access_token),
      refreshToken: String(response.refresh_token),
      expiresAt: Date.now() + Number(response.expires_in) * 1000,
      scopes: scope.split(" "),
      tokenEndpoint: this.tokenEndpoint,
      revocationEndpoint: this.revocationEndpoint,
      updatedAt: new Date().toISOString(),
    };
  }

  /** An access token with chosen claims, for tests of the token checks. */
  mintAccessToken(
    overrides: {
      ttlSeconds?: number;
      tokenUse?: string;
      agentId?: string;
      scope?: string;
      sub?: string;
      org?: string;
      iss?: string;
      kid?: string;
      typ?: string;
    } = {},
  ): string {
    const iat = Math.floor(this.now() / 1000);
    const claims: Record<string, unknown> = {
      iss: overrides.iss ?? this.origin,
      sub: overrides.sub ?? this.account.sub,
      org: overrides.org ?? this.account.org,
      client_id: CLOUD_RULES.token.client_id,
      grant_id: crypto.randomUUID(),
      jti: crypto.randomUUID(),
      iat,
      exp: iat + (overrides.ttlSeconds ?? this.switches.accessTokenTtlSeconds),
      aud: [overrides.iss ?? this.origin],
      token_use: overrides.tokenUse ?? CLOUD_RULES.jwt.token_use,
      scope: overrides.scope ?? DESKTOP_SCOPE,
    };
    if (overrides.agentId) claims[CLOUD_RULES.jwt.stamped_claim] = overrides.agentId;
    return this.sign(claims, { kid: overrides.kid, typ: overrides.typ });
  }

  /** Decode a token's claims (no verification). */
  static claimsOf(token: string): Record<string, unknown> {
    return JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8")) as Record<string, unknown>;
  }

  /** Revoke every refresh family (of one grant, or all): the next refresh is `invalid_grant`. */
  revokeRefreshFamilies(grantId?: string): void {
    for (const row of this.refreshRows.values()) {
      if (!grantId || row.grantId === grantId) row.revoked = true;
    }
  }

  /** Deactivate a grant (or all) without touching its families: the next refresh is `invalid_grant`. */
  deactivateGrant(grantId?: string): void {
    for (const grant of this.grants.values()) {
      if (!grantId || grant.id === grantId) grant.active = false;
    }
  }

  addSpace(uid: string, label?: string): void {
    this.knownSpaces.set(uid, { uid, origin: "seed", ...(label ? { label } : {}) });
  }

  hasSpace(uid: string): boolean {
    return this.knownSpaces.has(uid);
  }

  spaces(): SpaceRecord[] {
    return [...this.knownSpaces.values()].map((space) => ({ ...space }));
  }

  connectRepository(fullName: string, id: string): void {
    this.repositories.push({ id, fullName });
  }

  /**
   * Answer a `/v1` or graph route once every rule has passed. The latest
   * registration wins. Token and dashboard routes cannot be replaced.
   */
  route(method: string, pathOrPattern: string | RegExp, handler: FakeRouteHandler): void {
    this.customRoutes.unshift({ method: method.toUpperCase(), path: pathOrPattern, handler });
  }

  get requests(): RecordedRequest[] {
    return this.records.map((record) => ({ ...record, agentIdSources: [...record.agentIdSources] }));
  }

  count(predicate: (record: RecordedRequest) => boolean): number {
    return this.records.filter(predicate).length;
  }

  clearRequests(): void {
    this.records.length = 0;
  }

  // ---- HTTP plumbing ----

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const method = (req.method ?? "GET").toUpperCase();
    const chunks: Buffer[] = [];
    try {
      for await (const chunk of req) chunks.push(chunk as Buffer);
    } catch {
      // The client went away before sending its body.
      res.destroy();
      return;
    }
    const raw = Buffer.concat(chunks).toString("utf8");
    const tag = req.headers[PROCESS_TAG_HEADER];
    const record: RecordedRequest = {
      seq: ++this.seq,
      at: this.now(),
      method,
      path: url.pathname,
      host: req.headers.host ?? "",
      process: typeof tag === "string" && tag ? tag : "untagged",
      credential: this.classifyCredential(req.headers.authorization),
      agentId: "absent",
      agentIdSources: [],
      status: 0,
    };
    this.records.push(record);
    let reply: Reply;
    try {
      reply = await this.dispatch({ method, url, raw, headers: req.headers, record });
    } catch (error) {
      reply = { status: 500, body: { error: error instanceof Error ? error.message : String(error) } };
    }
    record.status = reply.status;
    // Only an error answer's code: a successful sign-in poll carries the authorization code itself.
    if (reply.status >= 400 && isRecord(reply.body)) {
      if (typeof reply.body.code === "string") record.code = reply.body.code;
      else if (typeof reply.body.error === "string" && record.path.startsWith("/oauth/")) record.code = reply.body.error;
    }
    if (reply.delayMs) await sleep(reply.delayMs);
    const headers: Record<string, string> = { ...(reply.headers ?? {}) };
    let payload = "";
    if (reply.text !== undefined) {
      payload = reply.text;
      headers["content-type"] ??= "text/plain; charset=utf-8";
    } else if (reply.body !== undefined) {
      payload = JSON.stringify(reply.body);
      headers["content-type"] ??= "application/json";
    }
    if (res.destroyed) return;
    res.writeHead(reply.status, headers);
    res.end(payload);
  }

  private async dispatch(ctx: {
    method: string;
    url: URL;
    raw: string;
    headers: http.IncomingHttpHeaders;
    record: RecordedRequest;
  }): Promise<Reply> {
    const { method, url, record } = ctx;
    const pathname = url.pathname;
    const isDashboard = pathname === "/dashboard/connect/device" || pathname === "/api/connect/device";

    if (this.mode === "local") {
      // A keyless graph server: no Cloud routes, no token endpoint, no dashboard.
      if (pathname.startsWith("/v1/") || pathname.startsWith("/oauth/") || isDashboard) return { status: 404 };
      if (pathname === "/health") return { status: 200, text: "ok" };
      return this.graphRoute(ctx, { kind: "local", scopes: ["*"] });
    }

    if (method === "GET" && pathname === "/dashboard/connect/device") return this.approveDevice(url);
    if (method === "GET" && pathname === "/api/connect/device") return this.pollDevice(url);
    if (pathname === "/health") {
      return {
        status: 200,
        body: { status: "ok", service: "mindgraph-cloud", version: "0.0.0", build_ts: "fake", ready: true, oauth_issuer: true },
      };
    }
    if (method === "POST" && pathname === CLOUD_RULES.token.token_endpoint) return this.tokenEndpointReply(ctx, record);
    if (method === "POST" && pathname === CLOUD_RULES.token.revocation_endpoint) return this.revokeReply(ctx);

    const auth = this.authenticate(ctx.headers);
    if ("reply" in auth) return auth.reply;
    const tenant = auth.tenant;
    const denied = this.authorize(tenant, method, pathname);
    if (denied) return denied;
    const quota = this.switches.quota;
    if (quota) {
      if (quota.used >= quota.limit) return rule("quota_monthly_calls", { plan: quota.plan, limit: quota.limit });
      quota.used += 1;
    }
    if (pathname.startsWith("/v1/")) return this.cloudRoute(ctx, tenant);
    return this.graphRoute(ctx, tenant);
  }

  // ---- Credentials ----

  private bearer(authorization: string | undefined): string | undefined {
    const match = /^Bearer\s+(\S+)\s*$/i.exec(authorization ?? "");
    return match?.[1];
  }

  private classifyCredential(authorization: string | undefined): CredentialKind {
    const token = this.bearer(authorization);
    if (!token) return "none";
    if (token.startsWith("mg_live_")) return this.apiKeys.some((k) => k.key === token) ? "apikey" : "invalid";
    return this.verify(token) ? "device" : "invalid";
  }

  private authenticate(headers: http.IncomingHttpHeaders): { tenant: Tenant } | { reply: Reply } {
    const token = this.bearer(headers.authorization);
    if (!token) return { reply: rule("auth_missing_bearer") };
    if (token.startsWith("mg_live_")) {
      const key = this.apiKeys.find((k) => k.key === token);
      if (!key) return { reply: rule("auth_invalid_api_key") };
      return {
        tenant: {
          kind: "apikey",
          sub: this.account.sub,
          org: this.account.org,
          scopes: key.scopes ?? ["read", "write", "evolve"],
          ...(key.boundAgent ? { boundAgent: key.boundAgent } : {}),
          ...(key.spaces ? { spaces: [...key.spaces] } : {}),
        },
      };
    }
    // Cloud tells its own tokens apart by kid; any other bearer is checked as
    // a dashboard session JWT, which the fake never accepts.
    const header = jwtHeader(token);
    if (!header) return { reply: rule("auth_invalid_jwt") };
    if (header.kid !== this.kid) return { reply: rule("auth_invalid_session_jwt") };
    const claims = this.verify(token);
    if (!claims) return { reply: rule("auth_invalid_token") };
    const org = headers["x-mindgraph-org"];
    if (typeof org === "string" && org !== claims.org) return { reply: rule("auth_org_mismatch") };
    const map = CLOUD_RULES.jwt.token_scope_map;
    const stamped = claims[CLOUD_RULES.jwt.stamped_claim];
    return {
      tenant: {
        kind: "device",
        sub: String(claims.sub),
        org: String(claims.org),
        scopes: String(claims.scope ?? "")
          .split(/\s+/)
          .filter((s) => s in map)
          .map((s) => map[s]),
        boundAgent: typeof stamped === "string" && stamped ? stamped : this.derivedAgent(String(claims.sub)),
      },
    };
  }

  private derivedAgent(sub: string): string {
    return fillTemplate(CLOUD_RULES.jwt.bound_agent, { client_host: CLOUD_RULES.jwt.client_host, sub });
  }

  private stampedAgent(): string | undefined {
    const stamp = this.switches.stampAgentId;
    if (typeof stamp === "string" && stamp) return stamp;
    if (stamp === true) return fillTemplate(CLOUD_RULES.jwt.stamped_agent, { sub: this.account.sub });
    return undefined;
  }

  private sign(claims: Record<string, unknown>, header: { kid?: string; typ?: string } = {}): string {
    const head = b64urlJson({
      alg: CLOUD_RULES.jwt.header.alg,
      typ: header.typ ?? CLOUD_RULES.jwt.header.typ,
      kid: header.kid ?? this.kid,
    });
    const body = b64urlJson(claims);
    const signature = crypto.sign("sha256", Buffer.from(`${head}.${body}`), {
      key: this.keyPair.privateKey,
      dsaEncoding: "ieee-p1363",
    });
    return `${head}.${body}.${signature.toString("base64url")}`;
  }

  /** Cloud's check: ES256, our kid, typ at+jwt, iss, aud, sub, exp (60 s leeway), token_use api. */
  private verify(token: string): Record<string, unknown> | undefined {
    const parts = token.split(".");
    if (parts.length !== 3) return undefined;
    try {
      const header = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8")) as Record<string, unknown>;
      if (header.alg !== "ES256" || header.kid !== this.kid || header.typ !== CLOUD_RULES.jwt.header.typ) return undefined;
      const valid = crypto.verify(
        "sha256",
        Buffer.from(`${parts[0]}.${parts[1]}`),
        { key: this.keyPair.publicKey, dsaEncoding: "ieee-p1363" },
        Buffer.from(parts[2], "base64url"),
      );
      if (!valid) return undefined;
      const claims = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as Record<string, unknown>;
      const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
      if (claims.iss !== this.origin || !aud.includes(this.origin) || typeof claims.sub !== "string") return undefined;
      if (typeof claims.exp !== "number" || claims.exp < Math.floor(this.now() / 1000) - CLOUD_RULES.jwt.expiry_leeway_seconds) {
        return undefined;
      }
      if (claims.token_use !== CLOUD_RULES.jwt.token_use) return undefined;
      return claims;
    } catch {
      return undefined;
    }
  }

  // ---- Authorization (the order Cloud applies) ----

  private allowlistEntry(method: string, pathname: string): RouteEntry | undefined {
    return CLOUD_RULES.allowlists[this.switches.allowlist].find(
      (entry) => entry.method === method && pathMatches(entry.path, pathname),
    );
  }

  private allows(tenant: Tenant, scope: string): boolean {
    return tenant.scopes.includes("*") || tenant.scopes.includes(scope);
  }

  private requiredScope(method: string, pathname: string): string | undefined {
    const scopes = CLOUD_RULES.scopes;
    if (scopes.none.includes(pathname)) return undefined;
    if (scopes.admin_exact.includes(pathname) || scopes.admin_prefix.some((p) => pathname.startsWith(p))) return "admin";
    if (scopes.evolve.includes(pathname)) return "evolve";
    if (method === "GET" || method === "HEAD") return "read";
    if (method === "POST" && scopes.read_only_post.includes(pathname)) return "read";
    return "write";
  }

  private authorize(tenant: Tenant, method: string, pathname: string): Reply | undefined {
    const entry = this.allowlistEntry(method, pathname);
    if (tenant.kind === "device" && pathname.startsWith("/v1/") && !entry) return rule("management_denied");
    if (entry && pathname.startsWith("/v1/work-dashboard/")) {
      if (method === "GET") {
        if (this.allows(tenant, "board:read")) return undefined;
      } else if (method === "PUT") {
        return this.allows(tenant, "write") || this.allows(tenant, "board:read") ? undefined : rule("presence_scope_missing");
      } else {
        return this.allows(tenant, "write") ? undefined : rule("scope_missing", { scope: "write" });
      }
    }
    if (method === "POST" && pathname === "/v1/checkouts/resolve") {
      return this.allows(tenant, "read") ? undefined : rule("scope_missing", { scope: "read" });
    }
    const required = this.requiredScope(method, pathname);
    if (required && !this.allows(tenant, required)) return rule("scope_missing", { scope: required });
    return undefined;
  }

  // ---- Browser sign-in (the dashboard's two steps) ----

  /** The browser visit plus consent: approve (or deny) and park a code under `state`. */
  private approveDevice(url: URL): Reply {
    const q = url.searchParams;
    const state = q.get("state") ?? "";
    if (!state) return { status: 400, text: "missing state" };
    if (q.get("client_id") !== CLOUD_RULES.token.client_id) return { status: 400, text: "unknown client" };
    const challenge = q.get("code_challenge") ?? "";
    if (q.get("code_challenge_method") !== "S256" || !challenge) return { status: 400, text: "PKCE S256 is required" };
    const requested = q.get("scope")?.trim();
    const scope = requested ? this.normalizeScope(requested) : CLOUD_RULES.token.default_scope;
    if (!scope) return { status: 400, text: "invalid_scope" };
    const deviceId = q.get("device_id");
    if (deviceId !== null && !DEVICE_ID_RE.test(deviceId)) return { status: 400, text: "invalid_request" };
    if (this.switches.consent === "deny") {
      this.deviceApprovals.set(state, { status: "denied" });
      return { status: 200, text: "denied" };
    }
    const grant = this.ensureGrant(deviceId, scope.split(" "));
    const code = randomToken();
    this.authorizations.set(sha256Hex(code), {
      id: crypto.randomUUID(),
      clientId: CLOUD_RULES.token.client_id,
      redirectUri: `${this.origin}/oauth/device/callback`,
      scope,
      challenge,
      grantId: grant.id,
      status: "approved",
      issuedAt: this.now(),
    });
    this.deviceApprovals.set(state, { status: "authorized", code });
    return { status: 200, text: "approved" };
  }

  private pollDevice(url: URL): Reply {
    const state = url.searchParams.get("state") ?? "";
    const approval = this.deviceApprovals.get(state);
    if (!approval) return { status: 200, body: { status: "pending" } };
    if (approval.status === "authorized") {
      approval.status = "claimed";
      return { status: 200, body: { status: "authorized", state, code: approval.code } };
    }
    return { status: 200, body: { status: approval.status, state } };
  }

  private normalizeScope(raw: string | null): string | undefined {
    const value = raw?.trim();
    if (!value) return undefined;
    const seen: string[] = [];
    for (const token of value.split(/\s+/)) {
      if (!CLOUD_RULES.token.offered_scopes.includes(token)) return undefined;
      if (!seen.includes(token)) seen.push(token);
    }
    return seen.join(" ");
  }

  /** One active grant per (user, client, device); the same org unions scopes. */
  private ensureGrant(deviceId: string | null, scopes: string[]): Grant {
    const existing = [...this.grants.values()].find(
      (g) => g.active && g.sub === this.account.sub && g.deviceId === deviceId && g.org === this.account.org,
    );
    if (existing) {
      for (const scope of scopes) if (!existing.scopes.includes(scope)) existing.scopes.push(scope);
      return existing;
    }
    const grant: Grant = {
      id: crypto.randomUUID(),
      sub: this.account.sub,
      org: this.account.org,
      clientId: CLOUD_RULES.token.client_id,
      deviceId,
      scopes: [...scopes],
      createdAt: this.now(),
      active: true,
    };
    this.grants.set(grant.id, grant);
    return grant;
  }

  // ---- Token endpoint ----

  private issuePair(grant: Grant, scope: string, familyId: string, familyExpiresAt: number): TokenResponse {
    const iat = Math.floor(this.now() / 1000);
    const ttl = this.switches.accessTokenTtlSeconds;
    const claims: Record<string, unknown> = {
      iss: this.origin,
      sub: grant.sub,
      org: grant.org,
      client_id: grant.clientId,
      grant_id: grant.id,
      jti: crypto.randomUUID(),
      iat,
      aud: [this.origin],
      token_use: CLOUD_RULES.jwt.token_use,
      scope,
      exp: iat + ttl,
    };
    const stamped = this.stampedAgent();
    if (stamped) claims[CLOUD_RULES.jwt.stamped_claim] = stamped;
    const refreshToken = randomToken();
    this.refreshRows.set(sha256Hex(refreshToken), {
      grantId: grant.id,
      familyId,
      clientId: grant.clientId,
      expiresAt: this.now() + CLOUD_RULES.token.refresh_ttl_days * DAY_MS,
      familyExpiresAt,
      revoked: false,
    });
    return {
      access_token: this.sign(claims),
      token_type: "Bearer",
      expires_in: ttl,
      scope,
      refresh_token: refreshToken,
      org_id: grant.org,
      account_id: grant.sub,
      grant_id: grant.id,
    };
  }

  private revokeFamily(familyId: string): void {
    for (const row of this.refreshRows.values()) if (row.familyId === familyId) row.revoked = true;
  }

  private parseForm(ctx: { raw: string; headers: http.IncomingHttpHeaders }): Map<string, string> {
    const contentType = String(ctx.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
    if (contentType !== "application/x-www-form-urlencoded") throw tokenError("form_required");
    const form = new Map<string, string>();
    for (const [key, value] of new URLSearchParams(ctx.raw)) {
      if (form.has(key)) throw tokenError("repeated_parameter");
      form.set(key, value);
    }
    return form;
  }

  private required(form: Map<string, string>, name: string): string {
    const value = form.get(name);
    if (!value) throw tokenError("missing_parameter", { name });
    return value;
  }

  private authenticateClient(form: Map<string, string>): string {
    const clientId = form.get("client_id");
    if (!clientId) throw tokenError("missing_parameter", { name: "client_id" });
    if (clientId !== CLOUD_RULES.token.client_id) throw tokenError("unknown_client");
    if (form.has("client_secret")) throw tokenError("public_client_secret");
    return clientId;
  }

  private tokenReply(status: number, body: unknown): Reply {
    return {
      status,
      body,
      headers: { ...CLOUD_RULES.token.response_headers },
      delayMs: this.switches.tokenDelayMs,
    };
  }

  private tokenEndpointReply(ctx: { raw: string; headers: http.IncomingHttpHeaders }, record: RecordedRequest): Reply {
    try {
      const form = this.parseForm(ctx);
      const grantType = this.required(form, "grant_type");
      record.action = grantType;
      if (!["authorization_code", "refresh_token", "urn:ietf:params:oauth:grant-type:token-exchange"].includes(grantType)) {
        throw tokenError("unsupported_grant_type");
      }
      const clientId = this.authenticateClient(form);
      if (grantType === "authorization_code") return this.tokenReply(200, this.redeemCode(form, clientId));
      if (grantType === "refresh_token") return this.tokenReply(200, this.refresh(form, clientId));
      throw tokenError("exchange_not_allowed");
    } catch (error) {
      if (!(error instanceof TokenFailure)) throw error;
      return this.tokenReply(error.shape.status, { error: error.shape.error, error_description: error.shape.error_description });
    }
  }

  private redeemCode(form: Map<string, string>, clientId: string): TokenResponse {
    const code = this.required(form, "code");
    const verifier = this.required(form, "code_verifier");
    const redirectUri = this.required(form, "redirect_uri");
    const row = this.authorizations.get(sha256Hex(code));
    if (!row) throw tokenError("unknown_code");
    if (row.clientId !== clientId || row.redirectUri !== redirectUri) throw tokenError("code_client_mismatch");
    const verifierHash = sha256Hex(verifier);
    const graceMs = CLOUD_RULES.token.rotation_grace_seconds * 1000;
    if (row.status === "consumed") {
      const cache = row.cache;
      const fresh = cache !== undefined && this.now() - cache.redeemedAt < graceMs;
      if (cache && fresh && cache.verifierHash === verifierHash) {
        if (this.switches.rotationGrace && cache.sealed) return cache.sealed;
        throw tokenError("code_used");
      }
      if (cache) this.revokeFamily(cache.familyId);
      throw tokenError("code_used");
    }
    if (this.now() - row.issuedAt >= CLOUD_RULES.token.code_ttl_seconds * 1000) throw tokenError("code_expired");
    const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
    if (verifier.length < 43 || verifier.length > 128 || challenge !== row.challenge) {
      row.status = "consumed";
      throw tokenError("verifier_mismatch");
    }
    const grant = this.grants.get(row.grantId);
    if (!grant?.active) throw tokenError("grant_inactive");
    const scope = row.scope.split(" ").filter((s) => s !== "offline_access");
    if (scope.some((s) => !grant.scopes.includes(s))) throw tokenError("scope_not_covered");
    const familyId = crypto.randomUUID();
    const response = this.issuePair(
      grant,
      scope.join(" "),
      familyId,
      grant.createdAt + CLOUD_RULES.token.family_ttl_days * DAY_MS,
    );
    row.status = "consumed";
    row.cache = {
      familyId,
      verifierHash,
      redeemedAt: this.now(),
      ...(this.switches.rotationGrace ? { sealed: response } : {}),
    };
    return response;
  }

  private refresh(form: Map<string, string>, clientId: string): TokenResponse {
    const presented = this.required(form, "refresh_token");
    const hash = sha256Hex(presented);
    const row = this.refreshRows.get(hash);
    if (!row || row.clientId !== clientId) throw tokenError("unknown_refresh_token");
    const graceMs = CLOUD_RULES.token.rotation_grace_seconds * 1000;
    let reuse = row.revoked;
    if (!reuse && row.rotatedAt !== undefined) {
      if (this.switches.rotationGrace && row.sealed && this.now() - row.rotatedAt < graceMs) return row.sealed;
      reuse = true;
    }
    if (reuse) {
      this.revokeFamily(row.familyId);
      throw tokenError("refresh_revoked");
    }
    if (row.expiresAt <= this.now() || row.familyExpiresAt <= this.now()) throw tokenError("refresh_expired");
    const grant = this.grants.get(row.grantId);
    if (!grant?.active) {
      this.revokeFamily(row.familyId);
      throw tokenError("grant_inactive");
    }
    const requested = form.get("scope");
    let scope = grant.scopes.filter((s) => s !== "offline_access");
    if (requested !== undefined) {
      const narrowed = this.normalizeScope(requested)
        ?.split(" ")
        .filter((s) => s !== "offline_access");
      if (!narrowed || narrowed.some((s) => !grant.scopes.includes(s))) throw tokenError("scope_widened");
      scope = narrowed;
    }
    const response = this.issuePair(grant, scope.join(" "), row.familyId, row.familyExpiresAt);
    row.rotatedAt = this.now();
    if (this.switches.rotationGrace) row.sealed = response;
    return response;
  }

  /** RFC 7009: a refresh token presented by its own client revokes its family; anything else is 200. */
  private revokeReply(ctx: { raw: string; headers: http.IncomingHttpHeaders }): Reply {
    try {
      const form = this.parseForm(ctx);
      const token = this.required(form, "token");
      const clientId = this.authenticateClient(form);
      const row = this.refreshRows.get(sha256Hex(token));
      if (row && row.clientId === clientId && !row.revoked) this.revokeFamily(row.familyId);
      return { status: 200, headers: { "cache-control": "no-store" } };
    } catch (error) {
      if (!(error instanceof TokenFailure)) throw error;
      return this.tokenReply(error.shape.status, { error: error.shape.error, error_description: error.shape.error_description });
    }
  }

  // ---- Cloud routes under /v1 ----

  private async custom(method: string, pathname: string, request: FakeRequest): Promise<Reply | undefined> {
    const match = this.customRoutes.find(
      (r) => r.method === method && (typeof r.path === "string" ? r.path === pathname : r.path.test(pathname)),
    );
    if (!match) return undefined;
    const answer = await match.handler(request);
    if (answer.text !== undefined) return { status: answer.status ?? 200, text: answer.text, headers: answer.headers };
    return { status: answer.status ?? 200, body: answer.body ?? {}, headers: answer.headers };
  }

  private parseJson(raw: string): { ok: true; value: unknown } | { ok: false } {
    if (!raw) return { ok: true, value: undefined };
    try {
      return { ok: true, value: JSON.parse(raw) as unknown };
    } catch {
      return { ok: false };
    }
  }

  private async cloudRoute(
    ctx: { method: string; url: URL; raw: string; headers: http.IncomingHttpHeaders; record: RecordedRequest },
    tenant: Tenant,
  ): Promise<Reply> {
    const { method, url, record } = ctx;
    const pathname = url.pathname;
    const parsed = this.parseJson(ctx.raw);
    if (!parsed.ok) return { status: 400, body: { error: "the request body is not valid JSON" } };
    const body = parsed.value;
    const request: FakeRequest = {
      method,
      path: pathname,
      query: url.searchParams,
      body,
      headers: ctx.headers,
      credential: record.credential,
      ...(tenant.boundAgent ? { boundAgent: tenant.boundAgent } : {}),
    };
    const deviceSessions = this.switches.allowlist === "device-sessions";
    const viewerBlocked = deviceSessions && tenant.kind === "device" && this.switches.viewer;
    const nowIso = new Date(this.now()).toISOString();
    const wd = CLOUD_RULES.work_dashboard;
    const deviceIdOk = (id: string) => new RegExp(wd.device_id_pattern).test(decodeURIComponent(id));
    const visible = this.switches.presenceVisibility;
    const visibility = visible ? { presence_visibility: visible } : {};

    const custom = await this.custom(method, pathname, request);
    if (custom) return custom;

    if (method === "GET" && pathname === "/v1/ontology/tools") return { status: 200, body: CLOUD_RULES.ontology_tools };
    if (method === "GET" && pathname === "/v1/work-dashboard/widgets") {
      return {
        status: 200,
        body: fillTemplate(wd.widgets, { now: nowIso, member: tenant.sub ?? "unknown", org: tenant.org }),
      };
    }
    if (method === "GET" && pathname === "/v1/work-dashboard/feed") {
      return { status: 200, body: fillTemplate(wd.feed, { org: tenant.org }) };
    }
    if (method === "GET" && pathname === "/v1/work-dashboard/sessions") {
      return { status: 200, body: { ...this.presence, ...visibility, ...(visible ? { scope: "member" } : {}) } };
    }
    if (method === "PUT" && pathname === "/v1/work-dashboard/sessions") {
      if (viewerBlocked) return rule("viewer_denied");
      const sessions = isRecord(body) && Array.isArray(body.sessions) ? body.sessions : [];
      this.presence = { updated_at: nowIso, sessions };
      return {
        status: 200,
        body: { ...fillTemplate(wd.presence_put, { accepted: sessions.length, now: nowIso }), ...visibility },
      };
    }
    if (method === "POST" && pathname === "/v1/checkouts/resolve") return this.resolveCheckout(body, tenant);

    if (deviceSessions) {
      const deviceSessionsPath = /^\/v1\/work-dashboard\/devices\/([^/]+)\/sessions$/.exec(pathname);
      if (method === "PUT" && deviceSessionsPath) {
        if (viewerBlocked) return rule("viewer_denied");
        if (!deviceIdOk(deviceSessionsPath[1])) return rule("invalid_device_id");
        const sessions = isRecord(body) && Array.isArray(body.sessions) ? body.sessions : [];
        this.presence = { updated_at: nowIso, sessions };
        return {
          status: 200,
          body: {
            ...fillTemplate(wd.device_presence_put, {
              accepted: sessions.length,
              device_id: decodeURIComponent(deviceSessionsPath[1]),
              lease_expires_at: new Date(this.now() + 180_000).toISOString(),
              now: nowIso,
            }),
            ...visibility,
          },
        };
      }
      const commandsPath = /^\/v1\/work-dashboard\/devices\/([^/]+)\/commands$/.exec(pathname);
      if (method === "GET" && commandsPath) {
        if (!deviceIdOk(commandsPath[1])) return rule("invalid_device_id");
        return { status: 200, body: fillTemplate(wd.device_commands, { device_id: decodeURIComponent(commandsPath[1]) }) };
      }
      if (method === "GET" && pathname === "/v1/work-dashboard/execution-sessions") {
        return { status: 200, body: { updated_at: null, sessions: [] } };
      }
      if (this.allowlistEntry(method, pathname)) {
        // Binding, enqueue, ack and promote: admitted, not modelled further.
        if (viewerBlocked) return rule("viewer_denied");
        return { status: 200, body: {} };
      }
    }
    // A route this Cloud does not have.
    return { status: 404 };
  }

  private resolveCheckout(body: unknown, tenant: Tenant): Reply {
    const raw = isRecord(body) ? (body.normalized_origin ?? body.normalizedOrigin) : undefined;
    const message = this.originProblem(typeof raw === "string" ? raw : "");
    if (message) return rule("invalid_origin", { message });
    const origin = String(raw).trim();
    const wanted = origin.toLowerCase();
    const matches = this.repositories.filter((repo) => {
      const name = repo.fullName.replace(/^\/+|\/+$/g, "").toLowerCase();
      return `github.com/${name}` === wanted || name === wanted;
    });
    const recognition = CLOUD_RULES.recognition;
    if (matches.length === 1) {
      return { status: 200, body: fillTemplate(recognition.matched, { org: tenant.org, repo_id: matches[0].id }) };
    }
    if (matches.length > 1) return { status: 200, body: fillTemplate(recognition.ambiguous, { count: matches.length }) };
    const digest16 = sha256Hex(`${tenant.org}:${tenant.sub}:${wanted}`).slice(0, 16);
    return { status: 200, body: fillTemplate(recognition.new_identity, { digest16 }) };
  }

  private originProblem(raw: string): string | undefined {
    const trimmed = raw.trim();
    if (
      !trimmed ||
      trimmed.length > 256 ||
      trimmed.startsWith("/") ||
      trimmed.startsWith("\\") ||
      trimmed.includes("://") ||
      /[@?#]/.test(trimmed) ||
      trimmed.includes("..") ||
      /\s/.test(trimmed)
    ) {
      return "normalized_origin must be a credential-free host/owner/repo identifier";
    }
    const segments = trimmed.split("/");
    if (segments.length < 3 || segments.some((s) => !s)) {
      return "normalized_origin must include host, owner, and repository segments";
    }
    if (!segments[0].includes(".") && !segments[0].startsWith("localhost")) {
      return "normalized_origin host must be a valid domain";
    }
    return undefined;
  }

  // ---- Graph routes ----

  private identityFields(method: string, pathname: string, query: URLSearchParams, body: unknown): { source: string; value: unknown }[] {
    const filter = (field: string) =>
      CLOUD_RULES.identity.creator_filters.some((f) => f.method === method && f.path === pathname && f.field === field);
    const fields: { source: string; value: unknown }[] = [];
    for (const value of query.getAll("agent_id")) fields.push({ source: "query.agent_id", value });
    if (isRecord(body)) {
      if ("agent_id" in body && !filter("body.agent_id")) fields.push({ source: "body.agent_id", value: body.agent_id });
      if ("by" in body) fields.push({ source: "body.by", value: body.by });
      if (isRecord(body.mapping) && "agent_id" in body.mapping) {
        fields.push({ source: "body.mapping.agent_id", value: body.mapping.agent_id });
      }
    }
    // A null or blank id is an omitted one.
    return fields.filter((f) => f.value !== null && f.value !== undefined && !(typeof f.value === "string" && !f.value.trim()));
  }

  /**
   * The field a refused memory.v1 body is reported under, read in body
   * order as the server does: an unknown or missing field is `request`, a bad
   * `scope` is `scope`, and a required string that is not one names itself.
   * Other value and type errors are not modelled.
   */
  private memoryV1BodyProblem(pathname: string, body: unknown): string | undefined {
    const shape = CLOUD_RULES.spaces.memory_v1.bodies[pathname];
    if (!shape || typeof shape === "string") return undefined;
    if (!isRecord(body)) return "request";
    for (const [key, value] of Object.entries(body)) {
      if (!shape.fields.includes(key)) return "request";
      if (key === "scope") {
        if (!isRecord(value) || Object.keys(value).some((k) => k !== "space_uid") || typeof value.space_uid !== "string") {
          return "scope";
        }
      } else if (shape.required.includes(key) && typeof value !== "string") {
        return key;
      }
    }
    return shape.required.some((key) => !(key in body)) ? "request" : undefined;
  }

  private async graphRoute(
    ctx: { method: string; url: URL; raw: string; headers: http.IncomingHttpHeaders; record: RecordedRequest },
    tenant: Tenant,
  ): Promise<Reply> {
    const { method, url, record } = ctx;
    const pathname = url.pathname;
    const headers: Record<string, string> = {};
    // memory.v1 answers, errors included, name their contract.
    const memoryV1 = pathname.startsWith(CLOUD_RULES.spaces.memory_v1.prefix);
    if (memoryV1) Object.assign(headers, CLOUD_RULES.spaces.memory_v1.headers);
    if (tenant.kind === "device" && this.switches.tolerant && tenant.boundAgent) {
      headers[CLOUD_RULES.identity.tolerant_header] = tenant.boundAgent;
    }
    const withHeaders = (reply: Reply): Reply => ({ ...reply, headers: { ...headers, ...(reply.headers ?? {}) } });

    const parsed = this.parseJson(ctx.raw);
    const body = parsed.ok ? parsed.value : undefined;
    if (isRecord(body)) {
      if (typeof body.action === "string") record.action = body.action;
      else if (pathname === "/memory/distill" && typeof body.output_type === "string") record.action = body.output_type;
      if (typeof body.space_uid === "string") record.spaceUid = body.space_uid;
      else if (isRecord(body.scope) && typeof body.scope.space_uid === "string") record.spaceUid = body.scope.space_uid;
      else if (typeof body.identity_space_uid === "string") record.spaceUid = body.identity_space_uid;
    }
    const fields = this.identityFields(method, pathname, url.searchParams, body);
    const foreign = tenant.boundAgent ? fields.find((f) => f.value !== tenant.boundAgent) : undefined;
    record.agentIdSources = fields.map((f) => f.source);
    if (fields.length > 0) record.agentId = !tenant.boundAgent ? "unbound" : foreign ? "foreign" : "bound";

    // A memory.v1 body admits only the fields it defines, before any other rule.
    if (memoryV1 && method === "POST") {
      const field = this.memoryV1BodyProblem(pathname, parsed.ok ? body : undefined);
      if (field) return withHeaders(rule("memory_v1_invalid_request", { field }));
    }
    if (!parsed.ok) return withHeaders({ status: 400, body: { error: "the request body is not valid JSON" } });

    // Identity: the bound agent wins; naming another is refused.
    if (foreign && !(tenant.kind === "device" && this.switches.tolerant)) {
      return withHeaders(rule("agent_identity_mismatch", { agent_id: String(foreign.value) }));
    }

    // Space admission.
    const admitted = this.admitSpace(method, pathname, body, tenant);
    if ("reply" in admitted) return withHeaders(admitted.reply);

    const request: FakeRequest = {
      method,
      path: pathname,
      query: url.searchParams,
      body,
      headers: ctx.headers,
      credential: record.credential,
      ...(tenant.boundAgent ? { boundAgent: tenant.boundAgent } : {}),
      ...(admitted.applied ? { appliedSpace: admitted.applied } : {}),
    };
    const custom = await this.custom(method, pathname, request);
    if (custom) return withHeaders(custom);
    return withHeaders(this.defaultGraphReply(method, pathname, body, admitted.applied));
  }

  private canCreateSpaces(tenant: Tenant): boolean {
    if (tenant.kind === "local") return true;
    if (tenant.spaces) return false;
    if (tenant.kind === "apikey" && !tenant.boundAgent) return true;
    return this.switches.profile === "space-creator";
  }

  private readable(tenant: Tenant, uid: string): boolean {
    return !tenant.spaces || tenant.spaces.includes(uid) || CLOUD_RULES.spaces.always_known.includes(uid);
  }

  private admitSpace(
    method: string,
    pathname: string,
    body: unknown,
    tenant: Tenant,
  ): { applied?: string } | { reply: Reply } {
    if (method !== "POST" || !isRecord(body)) return {};
    const spaces = CLOUD_RULES.spaces;

    if (pathname === spaces.ensure_space.route && body.action === spaces.ensure_space.action) {
      return { reply: this.ensureSpace(body, tenant) };
    }

    const typed = spaces.typed_write_routes[pathname];
    if (typed && body.space_uid !== undefined && body.space_uid !== null) {
      const action = typeof body[typed.field] === "string" ? String(body[typed.field]) : "";
      const placed = typed.refused
        ? !typed.refused.includes(action)
        : typed.placement === "*" || (typed.placement ?? []).includes(action);
      if (!placed) {
        return { reply: rule("space_uid_unsupported", { action: fillTemplate(typed.unsupported ?? pathname, { action }) }) };
      }
      if (!validSpaceUid(body.space_uid)) return { reply: rule("space_uid_invalid") };
      if (!this.readable(tenant, body.space_uid) || !this.knownSpaces.has(body.space_uid)) {
        return { reply: rule("scope_not_found") };
      }
      return { applied: body.space_uid };
    }

    // Writes that check only the grant: an unknown Space is tagged into being.
    const checked = spaces.grant_checked_writes.routes[pathname];
    const anchor = checked?.requires ? body[checked.requires] : undefined;
    if (checked && (!checked.action || body.action === checked.action) && (!checked.requires || isRecord(anchor))) {
      const raw = body[checked.field];
      const uid = typeof raw === "string" ? raw.trim() : "";
      if (!uid) return {};
      if (tenant.spaces && !tenant.spaces.includes(uid)) return { reply: rule("space_write_forbidden") };
      if (checked.namespace_capability && tenant.spaces) {
        const namespace = isRecord(anchor) && typeof anchor.namespace === "string" ? anchor.namespace : "";
        return { reply: rule("identity_namespace_forbidden", { namespace }) };
      }
      const skipped = checked.skipped_by !== undefined && body[checked.skipped_by] === true;
      if (!skipped && !this.knownSpaces.has(uid)) this.knownSpaces.set(uid, { uid, origin: "tagged" });
      return { applied: uid };
    }

    const scope = isRecord(body.scope) ? body.scope : undefined;
    if (scope && (spaces.scoped_read_routes.includes(pathname) || spaces.tagging_routes.includes(pathname))) {
      if (!validSpaceUid(scope.space_uid)) return { reply: rule("scope_space_uid_invalid") };
      const uid = scope.space_uid;
      if (!this.readable(tenant, uid)) return { reply: rule("scope_not_found") };
      if (!this.knownSpaces.has(uid)) {
        // A remember by an unscoped caller skips the existence check, and the
        // node it places makes the Space known to every other route.
        if (spaces.tagging_routes.includes(pathname) && !tenant.spaces) {
          this.knownSpaces.set(uid, { uid, origin: "tagged" });
          return { applied: uid };
        }
        return { reply: rule("scope_not_found") };
      }
      return { applied: uid };
    }
    return {};
  }

  private ensureSpace(body: Record<string, unknown>, tenant: Tenant): Reply {
    if (!this.canCreateSpaces(tenant)) return rule("unscoped_principal_required", { operation: "ensure_space" });
    const uid = body.space_uid;
    if (!validSpaceUid(uid)) return rule("ensure_space_invalid_uid");
    if (uid === "space:org" || uid.startsWith("space:agent:")) return rule("ensure_space_reserved");
    // A tag-only Space has no Space node yet, so ensure_space creates it.
    const existing = this.knownSpaces.get(uid);
    if (existing && existing.origin !== "tagged") return { status: 200, body: { space_uid: uid, created: false } };
    const kinds = CLOUD_RULES.spaces.ensure_space.kinds;
    const prefix = Object.keys(kinds).find((p) => p !== "default" && uid.startsWith(p));
    const kind = prefix ? kinds[prefix] : kinds.default;
    const label = typeof body.label === "string" && body.label.trim() ? body.label.trim() : uid;
    this.knownSpaces.set(uid, { uid, origin: "ensure_space", label });
    return { status: 200, body: { space_uid: uid, created: true, kind } };
  }

  private defaultGraphReply(method: string, pathname: string, body: unknown, applied: string | undefined): Reply {
    const nodePath = /^\/node\/([^/]+)$/.exec(pathname);
    if (method === "GET" && nodePath) {
      const uid = decodeURIComponent(nodePath[1]);
      if (uid.startsWith("space:")) {
        const space = this.knownSpaces.get(uid);
        // A tag-only Space is admitted by every route but has no node.
        if (!space || space.origin === "tagged") return rule("node_not_found", { uid });
        return { status: 200, body: { uid, node_type: "Space", label: space.label ?? uid, tombstone_at: null } };
      }
    }
    if (method === "POST" && pathname === "/agent/governance" && isRecord(body) && body.action === "check") {
      return { status: 200, body: CLOUD_RULES.governance_permit };
    }
    if (method === "POST" && pathname.startsWith(CLOUD_RULES.spaces.memory_v1.prefix) && isRecord(body)) {
      // The SDK accepts a memory.v1 answer only if it echoes the contract and the scope.
      const echo: Record<string, unknown> = { contract: "memory.v1", scope: body.scope };
      if (pathname === "/memory/v1/context" || pathname === "/memory/v1/profile") {
        echo.include_org_space = body.include_org_space ?? false;
      }
      if (pathname === "/memory/v1/list") return { status: 200, body: { ...echo, items: [], next_cursor: null } };
      if (CLOUD_RULES.spaces.tagging_routes.includes(pathname)) return { status: 200, body: { ...echo, uid: this.nextUid() } };
      return { status: 200, body: echo };
    }
    if (CLOUD_RULES.spaces.typed_write_routes[pathname] && method === "POST") {
      return { status: 200, body: { uid: this.nextUid(), space_uid: applied ?? null } };
    }
    if (method === "GET" || method === "DELETE" || (method === "POST" && CLOUD_RULES.scopes.read_only_post.includes(pathname))) {
      return { status: 200, body: {} };
    }
    return { status: 200, body: { uid: this.nextUid() } };
  }

  private nextUid(): string {
    this.uidCounter += 1;
    return `fake-node-${this.uidCounter}`;
  }
}
