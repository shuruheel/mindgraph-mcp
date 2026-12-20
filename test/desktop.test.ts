import fs from "node:fs";
import path from "node:path";
import { parse } from "jsonc-parser";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runOff, runOn, type ConsentIo } from "../src/consent-cli.js";
import { barServer, isCloudApiUrl, runDesktop, SHELL_SYNC_TICK_MS, startShellSync } from "../src/desktop.js";
import { configureSelectedAgents, selectCodingApps } from "../src/desktop-agent.js";
import { sessionConsent } from "../src/session-consent.js";
import { loadConsentStore, writeConsent } from "../src/consent.js";
import { connection, graphClient, linkProject, setupConnection } from "../src/desktop-setup.js";
import { loadDeviceAuth, saveDeviceAuth, tokenLockPath } from "../src/device-auth.js";
import { loadHookEnv, mindgraphRuntimeDir } from "../src/hook-env.js";
import { updateMenu } from "../src/omarchy-menu.js";
import { loadDesktopExclusions, projectSpaceUid } from "../src/checkout-recognition.js";
import { NO_REMOTE_TEXT } from "../src/consent-refusal.js";
import { clearRepositorySpaceCache } from "../src/repository-space.js";
import { git, makeWorkspace, makeRepo, tempDir } from "./fixtures/consent.js";

let tmp: string;
let io: ConsentIo;
let answers: string[];
let shown: string[];
let calls: Array<{ route: string; body: any }>;
const space = "space:project:display";
const source = "drivers/display config.conf";

function respond(handler: (route: string, body: any) => object): void {
  vi.stubGlobal("fetch", async (url: string, options: RequestInit) => {
    const route = new URL(url).pathname;
    const body = options.body ? JSON.parse(String(options.body)) : undefined;
    calls.push({ route, body });
    const result = handler(route, body);
    return Response.json(result, { headers: { "x-mindgraph-contract": "memory.v1" } });
  });
}

beforeEach(async () => {
  tmp = tempDir("mg-desktop-");
  const store = path.join(tmp, "store");
  fs.mkdirSync(store, { mode: 0o700 });
  fs.writeFileSync(path.join(store, "hooks.json"), '{"baseUrl":"http://127.0.0.1:18900"}', { mode: 0o600 });
  answers = ["1"];
  shown = [];
  calls = [];
  io = {
    cwd: makeRepo(path.join(tmp, "display")), env: { MINDGRAPH_HOME: store, MINDGRAPH_EVAL: "1" },
    stdin: { isTTY: true }, stdout: { isTTY: true },
    out: line => shown.push(line), err: line => shown.push(line),
    ask: async () => answers.shift() ?? "",
  };
  expect(await runOn(undefined, io, space)).toBe(0);
  shown.length = 0;
  respond(() => { throw new Error("Unexpected request"); });
});
afterEach(() => {
  clearRepositorySpaceCache();
  vi.unstubAllGlobals();
  fs.rmSync(tmp, { recursive: true, force: true });
});

it("previews note, source and destination, and sends nothing on cancellation", async () => {
  answers = ["Pin the driver", source, ""];
  await runDesktop(["remember"], io);
  expect(shown.join("\n")).toContain(space);
  expect(shown.join("\n")).toContain(source);
  expect(calls).toEqual([]);
});

it("keeps the source before a long selection and uses the same scoped key on replay", async () => {
  const note = "Monitor settings ".repeat(100);
  respond(() => ({ contract: "memory.v1", scope: { space_uid: space }, uid: "n1" }));
  for (let i = 0; i < 2; i++) {
    answers = [note, source, "y"];
    await runDesktop(["remember"], io);
  }
  expect(calls[0]).toEqual(calls[1]);
  expect(calls[0]).toMatchObject({ route: "/memory/v1/remember", body: {
    scope: { space_uid: space }, text: `Source: ${source}\n\n${note}`, custom_id: expect.stringMatching(/^desktop:/),
  } });
});

it("refuses a changed project between preview and confirmation", async () => {
  answers = ["note", source, "y"];
  io.ask = async prompt => {
    if (prompt.startsWith("Save this note")) fs.unlinkSync(path.join(io.env.MINDGRAPH_HOME!, "hooks.json"));
    return answers.shift() ?? "";
  };
  await expect(runDesktop(["remember"], io)).rejects.toThrow("Project settings changed");
  expect(calls).toEqual([]);
});

it("reads only the selected Space and displays its cited context", async () => {
  respond(() => ({ contract: "memory.v1", scope: { space_uid: space }, include_org_space: false,
    context_text: "Pin the driver\nSource: " + source }));
  answers = ["driver"];
  await runDesktop(["recall"], io);
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({ route: "/memory/v1/context", body: { query: "driver", scope: { space_uid: space } } });
  expect(shown.join("\n")).toContain(source);
});

it("answers a recall of a Space that does not exist yet, or of a failing index, without an error", async () => {
  const answer = (status: number, body: object) =>
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify(body), {
      status, headers: { "content-type": "application/json", "x-mindgraph-contract": "memory.v1" },
    }));
  answer(404, { error: "scope not found", code: "scope_not_found" });
  answers = ["driver"];
  await runDesktop(["recall"], io);
  expect(shown.at(-1)).toBe("This repository has no saved memory yet.");

  answer(500, { error: "failed to compute FTS candidates" });
  answers = ["driver"];
  await runDesktop(["recall"], io);
  expect(shown.at(-1)).toBe("Search in this repository's Space is unavailable on the server (known issue); nothing is lost.");
});

it("never runs an unscoped resume when the repository has no graph identity", async () => {
  respond(() => ({ status: "absent" }));
  answers = ["1"];
  await runDesktop(["resume"], io);
  expect(calls.map(c => c.route)).toEqual(["/reality/entity"]);
  expect(shown.join("\n")).toContain("No durable work");
});

it("withholds a task that lacks the selected repository scope", async () => {
  respond(route => route === "/reality/entity" ? { status: "existing", uid: "repo1" } :
    { task: { uid: "task1", label: "Other project" }, task_scope_uids: ["repo2"] });
  answers = ["1"];
  await expect(runDesktop(["resume"], io)).rejects.toThrow("verified for this repository");
  expect(calls[1]).toMatchObject({ route: "/agent/plan", body: { scope_uids: ["repo1"] } });
  expect(shown.join("\n")).not.toContain("Other project");
});

it("preserves symlinked JSONC byte-for-byte across repeat install and removal", () => {
  const dir = path.join(tmp, "omarchy/extensions");
  fs.mkdirSync(dir, { recursive: true });
  const menu = path.join(dir, "omarchy-menu.jsonc");
  const dotfile = path.join(tmp, "stowed");
  fs.symlinkSync(dotfile, menu);
  const original = '{\n "items": {\n // "spare": {"label":"Personal"},\n "mine": {"action":"true"},\n }\n}\n';
  fs.writeFileSync(dotfile, original);
  updateMenu(true, tmp);
  const installed = fs.readFileSync(menu, "utf8");
  expect(parse(installed, [], { allowTrailingComma: true }).items["trigger.mindgraph.resume"].action).toContain("desktop resume");
  updateMenu(true, tmp);
  expect(fs.readFileSync(menu, "utf8")).toBe(installed);
  updateMenu(false, tmp);
  expect(fs.lstatSync(menu).isSymbolicLink()).toBe(true);
  expect(fs.readFileSync(menu, "utf8")).toBe(original);
});

it("keeps conflicting menu actions and refuses to modify desktop configuration in eval mode", async () => {
  const dir = path.join(tmp, "omarchy/extensions");
  fs.mkdirSync(dir, { recursive: true });
  const menu = path.join(dir, "omarchy-menu.jsonc");
  const mine = '{"trigger.mindgraph.recall":{"action":"my-recall"}}';
  fs.writeFileSync(menu, mine);
  expect(() => updateMenu(true, tmp)).toThrow("already exists");
  expect(fs.readFileSync(menu, "utf8")).toBe(mine);
  await expect(runDesktop(["install-menu"], io)).rejects.toThrow("MINDGRAPH_EVAL");
});

it("shows a verified task and reads its rationale from the selected Space", async () => {
  respond(route => {
    if (route === "/reality/entity") return { status: "existing", uid: "repo1" };
    if (route === "/agent/plan") return {
      task: { uid: "task-display", label: "Resume monitor" }, task_scope_uids: ["repo1"],
      next_steps: [{ label: "Test suspend" }], blockers: [{ label: "Missing dock" }],
    };
    return { contract: "memory.v1", scope: { space_uid: space }, include_org_space: false,
      graph: { nodes: [{ uid: "note" }] }, context_text: "Source: drivers/display.conf" };
  });
  answers = [""];
  await runDesktop(["resume"], io);
  expect(calls.map(c => c.route)).toEqual(["/reality/entity", "/agent/plan", "/memory/v1/context"]);
  expect(calls[2].body.scope.space_uid).toBe(space);
  for (const detail of ["Resume monitor", "Test suspend", "Missing dock", "drivers/display.conf"]) {
    expect(shown.join("\n")).toContain(detail);
  }
});

it("reuses a personal submenu and leaves its custom children intact", () => {
  const dir = path.join(tmp, "omarchy/extensions");
  fs.mkdirSync(dir, { recursive: true });
  const menu = path.join(dir, "omarchy-menu.jsonc");
  const original = '{"trigger.mindgraph":{"label":"My memory"},"trigger.mindgraph.notes":{"action":"notes"}}';
  fs.writeFileSync(menu, original);
  updateMenu(true, tmp);
  const parsed = parse(fs.readFileSync(menu, "utf8"), [], { allowTrailingComma: true });
  expect(parsed["trigger.mindgraph"]).toEqual({ label: "My memory" });
  expect(parsed["trigger.mindgraph.recall"].action).toContain("desktop recall");
  updateMenu(false, tmp);
  expect(fs.readFileSync(menu, "utf8")).toBe(original);
});

it("installs the submenu under Trigger with the bar widget's icon", () => {
  const dir = path.join(tmp, "omarchy/extensions");
  fs.mkdirSync(dir, { recursive: true });
  const menu = path.join(dir, "omarchy-menu.jsonc");
  // A root submenu of the person's own named mindgraph is not MindGraph's.
  const original = '{\n  "mindgraph": {"label":"Mine"},\n  "mindgraph.notes": {"action":"notes"},\n}\n';
  fs.writeFileSync(menu, original);
  updateMenu(true, tmp, { connected: true });
  const parsed = parse(fs.readFileSync(menu, "utf8"), [], { allowTrailingComma: true });
  expect(parsed["trigger.mindgraph"]).toEqual({ icon: "\u{F09D1}", label: "MindGraph" });
  expect(parsed["trigger.mindgraph.dashboard"].action).toBe("mindgraph-mcp desktop dashboard");
  for (const action of ["dashboard", "remember", "recall", "resume", "private", "setup"]) {
    expect(parsed[`trigger.mindgraph.${action}`].icon, action).toMatch(/^[\u{F0000}-\u{FFFFD}]$/u);
  }
  expect(parsed.mindgraph).toEqual({ label: "Mine" });
  expect(parsed["mindgraph.dashboard"]).toBeUndefined();
  updateMenu(false, tmp);
  expect(fs.readFileSync(menu, "utf8")).toBe(original);
});

it("moves the root submenu of 0.39.1 and earlier to Trigger", () => {
  const dir = path.join(tmp, "omarchy/extensions");
  fs.mkdirSync(dir, { recursive: true });
  const menu = path.join(dir, "omarchy-menu.jsonc");
  const row = (id: string, label: string, action: string) => `  "${id}": ${JSON.stringify({ label, action })},`;
  const tui = (a: string) => `omarchy-launch-tui mindgraph-mcp desktop ${a} --from-menu`;
  const rootBlock = [
    "", "  // MindGraph desktop menu",
    '  "mindgraph": {"label":"MindGraph"},',
    row("mindgraph.dashboard", "Dashboard", "mindgraph-mcp desktop dashboard"),
    row("mindgraph.remember", "Save a note", tui("remember")),
    row("mindgraph.recall", "Search memory", tui("recall")),
    row("mindgraph.resume", "Continue next task", tui("resume")),
    row("mindgraph.private", "Private folders", tui("private")),
    row("mindgraph.setup", "Settings", tui("setup")),
    "  // End MindGraph desktop menu", "",
  ].join("\n");
  const tail = '\n  "personal": {"label":"Personal"},\n}\n';
  fs.writeFileSync(menu, "{" + rootBlock + tail);
  updateMenu(true, tmp, { connected: true });
  const moved = fs.readFileSync(menu, "utf8");
  const parsed = parse(moved, [], { allowTrailingComma: true });
  expect(Object.keys(parsed).filter(id => id === "mindgraph" || id.startsWith("mindgraph."))).toEqual([]);
  expect(parsed["trigger.mindgraph"].icon).toBe("\u{F09D1}");
  expect(parsed["trigger.mindgraph.private"].label).toBe("Private folders");
  expect(moved.match(/\/\/ MindGraph desktop menu/g)).toHaveLength(1);
  expect(moved.endsWith(tail)).toBe(true);
  updateMenu(true, tmp, { connected: true });
  expect(fs.readFileSync(menu, "utf8")).toBe(moved);
  updateMenu(false, tmp);
  expect(fs.readFileSync(menu, "utf8")).toBe("{" + tail);
});

it("keeps a root heading for rows the person added under the old submenu", () => {
  const dir = path.join(tmp, "omarchy/extensions");
  fs.mkdirSync(dir, { recursive: true });
  const menu = path.join(dir, "omarchy-menu.jsonc");
  const tui = (a: string) => `omarchy-launch-tui mindgraph-mcp desktop ${a} --from-menu`;
  const rootBlock = [
    "", "  // MindGraph desktop menu",
    '  "mindgraph": {"label":"MindGraph"},',
    `  "mindgraph.connect": ${JSON.stringify({ label: "Connect", action: tui("setup") })},`,
    "  // End MindGraph desktop menu", "",
  ].join("\n");
  fs.writeFileSync(menu, "{" + rootBlock + '  "mindgraph.mine": {"action":"my-tool"},\n}\n');
  updateMenu(true, tmp, { connected: false });
  const parsed = parse(fs.readFileSync(menu, "utf8"), [], { allowTrailingComma: true });
  expect(parsed.mindgraph).toEqual({ label: "MindGraph" });
  expect(parsed["mindgraph.mine"].action).toBe("my-tool");
  expect(parsed["mindgraph.connect"]).toBeUndefined();
  expect(parsed["trigger.mindgraph.connect"]).toEqual({
    icon: "\u{F0342}", label: "Connect", action: tui("setup"),
  });
});

it("leaves rows in a personal root submenu where an earlier version put them", () => {
  const dir = path.join(tmp, "omarchy/extensions");
  fs.mkdirSync(dir, { recursive: true });
  const menu = path.join(dir, "omarchy-menu.jsonc");
  const tui = (a: string) => `omarchy-launch-tui mindgraph-mcp desktop ${a} --from-menu`;
  // The block without its heading: the heading is the person's.
  const rows = [
    "", "  // MindGraph desktop menu",
    `  "mindgraph.connect": ${JSON.stringify({ label: "Connect", action: tui("setup") })},`,
    "  // End MindGraph desktop menu", "",
  ].join("\n");
  fs.writeFileSync(menu, '{\n  "mindgraph": {"label":"My memory"},' + rows + "}\n");
  updateMenu(true, tmp, { connected: true });
  const parsed = parse(fs.readFileSync(menu, "utf8"), [], { allowTrailingComma: true });
  expect(parsed.mindgraph.label).toBe("My memory");
  expect(parsed["mindgraph.dashboard"].action).toBe("mindgraph-mcp desktop dashboard");
  expect(Object.keys(parsed).some(id => id.startsWith("trigger."))).toBe(false);
});

it("links a recognized checkout on first recall and continues the original action", async () => {
  writeConsent(store => { store.roots = []; }, { env: io.env });
  git(["remote", "add", "origin", "git@example.org:team/display.git"], io.cwd);
  const wrong = { uid: "space:other", label: "Another Space" };
  const right = { uid: space, label: "Display project" };
  const prompts: string[] = [];
  io.ask = async prompt => {
    prompts.push(prompt);
    if (prompt.startsWith("Link a local")) return String(shown.findLast(s => /^\d+\. /.test(s) && s.endsWith(io.cwd))?.split(".")[0]);
    if (prompt.startsWith("Look up")) return "y";
    if (prompt.startsWith("Reconnect") || prompt.startsWith("Set up the MindGraph")) return "";
    if (prompt.startsWith("What would")) return "monitor marker";
    return "1";
  };
  respond((route, body) => {
    if (route === "/nodes") return { items: [wrong, right], has_more: false };
    if (route === "/reality/entity" && body.action === "resolve_identity") return { status: "existing", uid: "repo:display" };
    if (route === "/node/repo%3Adisplay/provenance") return { node: { uid: "repo:display", space_uid: space } };
    if (route === "/agent/plan") return { task: { uid: "task:fixture", label: "Monitor check" }, task_scope_uids: ["repo:display"] };
    if (route === "/memory/v1/context") return { contract: "memory.v1", scope: { space_uid: space }, include_org_space: false, context_text: "Source: drivers/display.conf" };
    throw new Error("Unexpected route: " + route);
  });
  await runDesktop(["recall"], io);
  expect(shown.join("\n")).toContain("Existing task: Monitor check");
  expect(shown.join("\n")).toContain("1. Display project (" + space + ") · existing repository Space");
  expect(shown.join("\n")).toContain("Source: drivers/display.conf");
  expect(loadConsentStore(io.env).store?.roots[0].repositories[0].space_uid).toBe(space);
  expect(prompts.filter(p => p.startsWith("Choose a project"))).toHaveLength(0);
});

it("declining enable creates neither the proposed Space nor a local approval", async () => {
  writeConsent(s => { s.roots = []; }, { env: io.env });
  git(["remote", "add", "origin", "git@example.org:team/display.git"], io.cwd);
  respond(route => route === "/reality/entity" ? { status: "absent" } : { items: [], has_more: false });
  answers = ["y", "2"]; // look it up; no Spaces yet, so no Space picker; then not now
  const saved = connection(io);
  expect(await linkProject(io, saved, graphClient(saved), io.cwd)).toBeUndefined();
  expect(calls.map(c => c.route)).toEqual(["/reality/entity", "/nodes"]);
  // The proposed Space is the origin's shared project Space, not one named
  // from this machine's folder.
  expect(shown.join("\n")).toContain(`Create Space “repository display” (${projectSpaceUid("example.org/team/display")}) when you enable this project.`);
  expect(loadConsentStore(io.env).store?.roots).toEqual([]);
});

it("offers no Space to create for a repository without an origin", async () => {
  writeConsent(s => { s.roots = []; }, { env: io.env });
  respond(() => ({ items: [], has_more: false }));
  const saved = connection(io);
  expect(await linkProject(io, saved, graphClient(saved), io.cwd)).toBeUndefined();
  expect(calls.map(c => c.route)).toEqual(["/nodes"]);
  expect(shown.join("\n")).toContain(NO_REMOTE_TEXT);
  expect(loadConsentStore(io.env).store?.roots).toEqual([]);
});

it("offers no Space to create when the origin's shared Space is already listed", async () => {
  writeConsent(s => { s.roots = []; }, { env: io.env });
  git(["remote", "add", "origin", "git@example.org:team/display.git"], io.cwd);
  const shared = projectSpaceUid("example.org/team/display");
  respond((route, body) => {
    if (route === "/reality/entity" && body.action === "resolve_identity") return { status: "absent" };
    if (route === "/nodes") return { items: [{ uid: shared, label: "Display" }], has_more: false };
    throw new Error("Unexpected route: " + route);
  });
  answers = ["y", "1", "2"]; // look it up; pick the listed Space; then not now
  const saved = connection(io);
  expect(await linkProject(io, saved, graphClient(saved), io.cwd)).toBeUndefined();
  expect(shown.join("\n")).toContain(`1. Display (${shared}) · existing repository Space`);
  expect(shown.join("\n")).not.toContain("Create a project Space");
  expect(calls.map(c => c.route)).toEqual(["/reality/entity", "/nodes"]);
});

it("creating the shared Space reads first, and a refused ensure_space anchors nothing and says why", async () => {
  // Failure prevented: ensure_space went first, unconditionally, so a
  // browser sign-in got a raw 403 even when another clone had made the Space.
  writeConsent(s => { s.roots = []; }, { env: io.env });
  git(["remote", "add", "origin", "git@example.org:team/display.git"], io.cwd);
  const shared = projectSpaceUid("example.org/team/display");
  vi.stubGlobal("fetch", async (url: string, options: RequestInit) => {
    const route = new URL(url).pathname;
    const body = options.body ? JSON.parse(String(options.body)) : undefined;
    calls.push({ route, body });
    const json = (status: number, value: object) => Response.json(value, { status, headers: { "x-mindgraph-contract": "memory.v1" } });
    if (route === "/reality/entity" && body.action === "resolve_identity") return json(200, { status: "absent" });
    if (route === "/nodes") return json(200, { items: [{ uid: "space:other", label: "Another Space" }], has_more: false });
    if (route === `/node/${encodeURIComponent(shared)}`) return json(404, { error: "not found", code: "node_not_found" });
    if (route === "/memory/v1/list") return json(404, { error: "no such Space", code: "scope_not_found" });
    if (route === "/memory/config") return json(403, { error: "needs an unscoped principal", code: "unscoped_principal_required" });
    throw new Error("Unexpected route: " + route);
  });
  answers = ["y", "2", "1"]; // look it up; Create a project Space; turn on
  const saved = connection(io);
  await expect(linkProject(io, saved, graphClient(saved), io.cwd)).rejects.toThrow(
    `This repository's Space (${shared}) does not exist yet, and this sign-in cannot create it`,
  );
  expect(calls.map(c => [c.route, c.body?.action ?? null])).toEqual([
    ["/reality/entity", "resolve_identity"],
    ["/nodes", null],
    [`/node/${encodeURIComponent(shared)}`, null],
    ["/memory/v1/list", null],
    ["/memory/config", "ensure_space"],
  ]);
  expect(loadConsentStore(io.env).store?.roots).toEqual([]);
});

it("checks the chosen server before saving any credentials", async () => {
  const file = path.join(io.env.MINDGRAPH_HOME!, "hooks.json");
  const before = fs.readFileSync(file);
  vi.stubGlobal("fetch", () => Promise.resolve(new Response("denied", { status: 401 })));
  answers = ["3", "http://localhost:18791", ""];
  const desktop = { ...io, secret: async () => "mg_only_for_this_test" };
  await expect(setupConnection(desktop, connection(io))).rejects.toThrow();
  expect(fs.readFileSync(file)).toEqual(before);
  expect(shown.join("\n")).not.toContain("mg_only_for_this_test");
});

it("keeps setup approvals in a human terminal and evaluation traffic on loopback", async () => {
  const saved = connection(io);
  await expect(linkProject({ ...io, env: { ...io.env, CLAUDECODE: "1" } }, saved, graphClient(saved), io.cwd)).rejects.toThrow("approve desktop setup");
  answers = ["2"];
  await expect(setupConnection(io, saved)).rejects.toThrow("eval_requires_loopback");
  expect(calls).toEqual([]);
});

it("reconnects only matching sibling clones after opt-in and honors off", async () => {
  const remote = "git@example.org:team/display.git";
  git(["remote", "add", "origin", remote], io.cwd);
  const sibling = makeRepo(path.join(tmp, "fresh-clone"));
  git(["remote", "add", "origin", remote], sibling);
  const elsewhere = makeRepo(path.join(tmp, "elsewhere", "other-clone"));
  git(["remote", "add", "origin", remote], elsewhere);
  writeConsent(s => { s.roots[0].repositories[0].repo_id = "example.org/team/display"; }, { env: io.env });
  expect(sessionConsent(sibling, io.env).state).toBe("off");
  writeConsent(s => { s.reconnectSiblings = true; }, { env: io.env });
  expect(sessionConsent(sibling, io.env)).toMatchObject({ reason: "reconnected", repo: { root: sibling, space_uid: space } });
  expect(sessionConsent(elsewhere, io.env).state).toBe("off");
  expect(sessionConsent(sibling, { ...io.env, MINDGRAPH_HOOKS: "off" }).state).toBe("off");
  const nested = makeRepo(path.join(sibling, "nested"));
  git(["remote", "add", "origin", remote], nested);
  expect(sessionConsent(nested, io.env).state).toBe("off");
  expect(await runOff(sibling, io)).toBe(0);
  expect(sessionConsent(sibling, io.env).state).toBe("off");
  expect(sessionConsent(io.cwd, io.env).state).toBe("on");
});

it("allows choosing a Space by name for an approved workspace member with no mapping", async () => {
  const ws = path.join(tmp, "workspace");
  const member = makeRepo(path.join(ws, "driver"));
  makeWorkspace(ws, [{ root: "driver" }]);
  const saved = connection(io);
  respond((route, body) => {
    if (route === "/nodes") return { items: [{ uid: space, label: "Display" }], has_more: false };
    // The anchor goes in only after a read confirms the Space exists.
    if (route === `/node/${encodeURIComponent(space)}`) return { uid: space, node_type: "Space", label: "Display" };
    if (route === "/reality/entity") return body.action === "create" ? { status: "created", uid: "repo1" } : { status: "absent" };
    throw new Error(route);
  });
  answers = ["1", "y", "1", "y"];
  expect(await linkProject(io, saved, graphClient(saved), member)).toMatchObject({ root: member, space_uid: space });
  expect(sessionConsent(member, io.env)).toMatchObject({ kind: "workspace", space_uid: space });
});

it("upgrades the previously installed menu block and preserves personal rows", () => {
  const menu = path.join(tmp, "omarchy/extensions/omarchy-menu.jsonc");
  fs.mkdirSync(path.dirname(menu), { recursive: true });
  const original = '{\n  "personal": {"label":"Personal"},\n}\n';
  fs.writeFileSync(menu, original);
  updateMenu(true, tmp);
  const current = fs.readFileSync(menu, "utf8");
  fs.writeFileSync(menu, current.split("\n").filter(l => !l.includes('"trigger.mindgraph.setup"')).join("\n"));
  updateMenu(true, tmp);
  expect(fs.readFileSync(menu, "utf8")).toBe(current);
  updateMenu(false, tmp);
  expect(fs.readFileSync(menu, "utf8")).toBe(original);
});

it("disconnects locally, clears runtime caches, and preserves repository exclusions", async () => {
  const storeDir = io.env.MINDGRAPH_HOME!;
  const hookFile = path.join(storeDir, "hooks.json");
  const raw = JSON.parse(fs.readFileSync(hookFile, "utf8"));
  raw.apiKey = "mg_secret_desktop_key";
  raw.orgId = "org_demo";
  raw.agentId = "u-preserved";
  fs.writeFileSync(hookFile, JSON.stringify(raw), { mode: 0o600 });

  const runtimeDir = mindgraphRuntimeDir(io.env);
  fs.mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
  const widgetCache = path.join(runtimeDir, "widget-cache.json");
  const healthFile = path.join(runtimeDir, "hook-health.json");
  fs.writeFileSync(widgetCache, '{"blockers":[]}', { mode: 0o600 });
  fs.writeFileSync(healthFile, '{"consecutiveFailures":1}', { mode: 0o600 });

  const excluded = makeRepo(path.join(tmp, "private-client"));
  expect(await runOff(excluded, io)).toBe(0);

  answers = ["y"];
  await runDesktop(["disconnect"], { ...io, env: { ...io.env, MINDGRAPH_HOOKS: "off" } });

  const after = loadHookEnv(storeDir);
  expect(after.apiKey).toBeUndefined();
  expect(after.orgId).toBeUndefined();
  expect(after.baseUrl).toBeUndefined();
  expect(after.agentId).toBe("u-preserved");
  expect(fs.existsSync(widgetCache)).toBe(false);
  expect(fs.existsSync(healthFile)).toBe(false);
  expect(loadConsentStore(io.env).store?.roots.length).toBeGreaterThan(0);
  expect(sessionConsent(excluded, io.env).state).toBe("off");
  expect(shown.join("\n")).toContain("Disconnected locally");

  // Running disconnect again reports already disconnected without prompting.
  shown.length = 0;
  answers = [];
  await runDesktop(["disconnect"], io);
  expect(shown.join("\n")).toContain("already disconnected");
});

it("selects one or several coding applications, or dashboard only, during onboarding", async () => {
  answers = ["2"];
  expect(await selectCodingApps(io)).toEqual(["claude"]);
  answers = ["3, 1"];
  expect(await selectCodingApps(io)).toEqual(["codex", "agy"]);
  expect(shown.join("\n")).toContain("3. Antigravity (tools only, no automatic capture");
  answers = [""];
  expect(await selectCodingApps(io)).toBeUndefined();
  answers = ["5"];
  expect(await selectCodingApps(io)).toEqual([]);
  answers = ["1,5"];
  await expect(selectCodingApps(io)).rejects.toThrow("Dashboard only by itself");
  answers = ["7"];
  await expect(selectCodingApps(io)).rejects.toThrow("Select numbers from the list");

  const repo = loadConsentStore(io.env).store!.roots[0].repositories[0];
  answers = ["5"];
  const result = await configureSelectedAgents(io, connection(io), repo);
  expect(result).toEqual({ selection: [], configured: [], failed: [] });
  expect(shown.join("\n")).toContain("Dashboard-only mode selected");

  // An evaluation run never changes an application's real configuration.
  const agy = await configureSelectedAgents(io, connection(io), undefined, ["agy"]);
  expect(agy.configured).toEqual([]);
  expect(agy.failed[0]).toMatchObject({ agent: "agy" });
  expect(agy.failed[0].error).toContain("Antigravity's configuration has no trial directory");
});

it("reports local desktop connection status without requiring a TTY or network call", async () => {
  const nonTty = { ...io, stdin: { isTTY: false }, stdout: { isTTY: false } };
  await runDesktop(["status", "--json"], nonTty);
  expect(JSON.parse(shown.at(-1)!)).toMatchObject({
    connected: true,
    authMode: "loopback",
  });
  expect(calls).toEqual([]);

  // Disconnect and confirm signed_out status.
  answers = ["y"];
  await runDesktop(["disconnect"], io);
  shown.length = 0;
  await runDesktop(["status"], nonTty);
  expect(shown).toEqual(["signed_out"]);
});

it("transitions Omarchy menu entries between signed-out and connected states while preserving personal rows", () => {
  const dir = path.join(tmp, "omarchy/extensions");
  fs.mkdirSync(dir, { recursive: true });
  const menu = path.join(dir, "omarchy-menu.jsonc");
  const original = '{\n  "mindgraph": {"label":"MindGraph"},\n  "mindgraph.custom": {"action":"my-tool"},\n}\n';
  fs.writeFileSync(menu, original);

  updateMenu(true, tmp, { connected: false });
  const signedOutParsed = parse(fs.readFileSync(menu, "utf8"), [], { allowTrailingComma: true });
  expect(signedOutParsed["trigger.mindgraph.connect"].label).toBe("Connect");
  expect(signedOutParsed["trigger.mindgraph.disconnect"]).toBeUndefined();
  expect(signedOutParsed["mindgraph.custom"].action).toBe("my-tool");

  updateMenu(true, tmp, { connected: true });
  const connectedParsed = parse(fs.readFileSync(menu, "utf8"), [], { allowTrailingComma: true });
  expect(connectedParsed["trigger.mindgraph.dashboard"].action).toBe("mindgraph-mcp desktop dashboard");
  expect(connectedParsed["trigger.mindgraph.setup"].label).toBe("Settings");
  expect(connectedParsed["trigger.mindgraph.private"].action).toBe("omarchy-launch-tui mindgraph-mcp desktop private --from-menu");
  expect(connectedParsed["trigger.mindgraph.disconnect"]).toBeUndefined();
  expect(connectedParsed["trigger.mindgraph.widgets"]).toBeUndefined();
  expect(connectedParsed["trigger.mindgraph.exclude"]).toBeUndefined();
  expect(connectedParsed["trigger.mindgraph.connect"]).toBeUndefined();
  expect(connectedParsed["mindgraph.custom"].action).toBe("my-tool");

  updateMenu(false, tmp);
  expect(fs.readFileSync(menu, "utf8")).toBe(original);
});

it("manages desktop widgets and blocker notification muting via CLI flags without requiring a TTY", async () => {
  const nonTty = { ...io, stdin: { isTTY: false }, stdout: { isTTY: false } };
  await runDesktop(["widgets", "--enable", "objectives", "--enable", "lanes", "--mute", "--json"], nonTty);
  expect(JSON.parse(shown.at(-1)!)).toEqual({
    v: 1,
    enabledWidgets: ["blockers", "decisions", "lanes", "objectives"],
    notifyBlockers: false,
  });

  await runDesktop(["widgets", "--disable", "blockers", "--notify", "--json"], nonTty);
  expect(JSON.parse(shown.at(-1)!)).toEqual({
    v: 1,
    enabledWidgets: ["decisions", "lanes", "objectives"],
    notifyBlockers: true,
  });
});

it("tells cloud API hosts apart from self-hosted servers", () => {
  expect(isCloudApiUrl("https://api.mindgraph.cloud")).toBe(true);
  expect(isCloudApiUrl("https://mindgraph.cloud/")).toBe(true);
  expect(isCloudApiUrl(undefined)).toBe(true);
  expect(isCloudApiUrl("http://127.0.0.1:18790")).toBe(false);
  expect(isCloudApiUrl("https://mindgraph.example.org")).toBe(false);
  expect(isCloudApiUrl("https://mindgraph.cloud.example.org")).toBe(false);
});

it("classifies the bar's server as Cloud, this computer or self-hosted", () => {
  expect(barServer("device_grant", "http://127.0.0.1:18900")).toEqual({ server: "cloud" });
  expect(barServer("api_key", "https://api.mindgraph.cloud")).toEqual({ server: "cloud" });
  expect(barServer("loopback", "http://127.0.0.1:18790")).toEqual({ server: "local", serverHost: "127.0.0.1:18790" });
  expect(barServer("api_key", "https://mg.example.org")).toEqual({ server: "self-hosted", serverHost: "mg.example.org" });
});

it("replaces the 0.35.0 connected menu block, including its Exclusions row", () => {
  const dir = path.join(tmp, "omarchy/extensions");
  fs.mkdirSync(dir, { recursive: true });
  const menu = path.join(dir, "omarchy-menu.jsonc");
  const row = (id: string, label: string, action: string) => `  "${id}": ${JSON.stringify({ label, action })},`;
  const tui = (a: string) => `omarchy-launch-tui mindgraph-mcp desktop ${a} --from-menu`;
  const previous = [
    "{", "", "  // MindGraph desktop menu",
    '  "mindgraph": {"label":"MindGraph"},',
    row("mindgraph.dashboard", "Dashboard", "mindgraph-mcp desktop dashboard"),
    row("mindgraph.resume", "Resume work", tui("resume")),
    row("mindgraph.remember", "Remember this", tui("remember")),
    row("mindgraph.recall", "Recall", tui("recall")),
    row("mindgraph.widgets", "Desktop widgets", tui("widgets")),
    row("mindgraph.exclude", "Exclusions", tui("exclude")),
    row("mindgraph.disconnect", "Disconnect", tui("disconnect")),
    "  // End MindGraph desktop menu", "", "}", "",
  ].join("\n");
  fs.writeFileSync(menu, previous);
  updateMenu(true, tmp, { connected: true });
  const text = fs.readFileSync(menu, "utf8");
  expect(text.match(/\/\/ MindGraph desktop menu/g)).toHaveLength(1);
  const parsed = parse(text, [], { allowTrailingComma: true });
  expect(parsed["mindgraph.exclude"]).toBeUndefined();
  expect(parsed["mindgraph.remember"]).toBeUndefined();
  expect(parsed["trigger.mindgraph.exclude"]).toBeUndefined();
  expect(parsed["trigger.mindgraph.remember"].label).toBe("Save a note");
});

it("private folders lists exclusions and never excludes the folder it opens in", async () => {
  const client = path.join(tmp, "client-work");
  fs.mkdirSync(client);
  answers = ["1", client];
  await runDesktop(["private"], io);
  expect(loadDesktopExclusions(io.env).excludedDirectories).toEqual([client]);
  expect(shown.join("\n")).toContain("Private folders: ");

  answers = ["2", "github.com/acme/secret"];
  await runDesktop(["private"], io);
  expect(loadDesktopExclusions(io.env).excludedRemotes).toEqual(["github.com/acme/secret"]);

  answers = ["3", "1"];
  await runDesktop(["private"], io);
  expect(loadDesktopExclusions(io.env)).toMatchObject({ excludedDirectories: [], excludedRemotes: ["github.com/acme/secret"] });

  answers = [""];
  await runDesktop(["private"], io);
  expect(loadDesktopExclusions(io.env).excludedDirectories).not.toContain(io.cwd);
});

it("asks the shell daemon at once and then on every tick whether a sync is due, surviving failed syncs", async () => {
  vi.useFakeTimers();
  try {
    let calls = 0;
    const daemon = { syncIfDue: () => { calls += 1; return calls === 2 ? Promise.reject(new Error("offline")) : Promise.resolve(undefined); } };
    const stop = startShellSync(daemon);
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(SHELL_SYNC_TICK_MS * 2);
    expect(calls).toBe(3);
    stop();
    await vi.advanceTimersByTimeAsync(SHELL_SYNC_TICK_MS * 2);
    expect(calls).toBe(3);
  } finally {
    vi.useRealTimers();
  }
});

it("asks the shell daemon at once and then on every tick to renew the presence it holds, surviving a failure", async () => {
  vi.useFakeTimers();
  try {
    let asked = 0;
    const daemon = {
      syncIfDue: async () => undefined,
      renewPresenceIfDue: () => { asked += 1; return asked === 2 ? Promise.reject(new Error("offline")) : Promise.resolve(false); },
    };
    const stop = startShellSync(daemon);
    expect(asked).toBe(1);
    await vi.advanceTimersByTimeAsync(SHELL_SYNC_TICK_MS * 2);
    expect(asked).toBe(3);
    stop();
    await vi.advanceTimersByTimeAsync(SHELL_SYNC_TICK_MS * 2);
    expect(asked).toBe(3);
  } finally {
    vi.useRealTimers();
  }
});

it("stores the shell cadence and keeps bar-status's flags strict", async () => {
  const nonTty = { ...io, stdin: { isTTY: false }, stdout: { isTTY: false } };
  await runDesktop(["shell-cadence"], nonTty);
  expect(shown.at(-1)).toMatch(/^Shell cadence: normal\. The work feed syncs every minute/);
  await runDesktop(["shell-cadence", "slow"], nonTty);
  expect(shown.at(-1)).toMatch(/^Shell cadence: slow\. The work feed syncs every 5 minutes/);
  await runDesktop(["shell-cadence"], nonTty);
  expect(shown.at(-1)).toMatch(/^Shell cadence: slow\./);
  await expect(runDesktop(["shell-cadence", "fast"], nonTty)).rejects.toThrow("shell-cadence [normal|slow]");
  await expect(runDesktop(["shell-cadence", "slow", "normal"], nonTty)).rejects.toThrow("shell-cadence [normal|slow]");
  await runDesktop(["shell-cadence", "normal"], nonTty);

  // The bar sends --panel while its panel is open; anything else is still refused.
  for (const args of [["bar-status"], ["bar-status", "--json"], ["bar-status", "--json", "--panel"], ["bar-status", "--panel", "--json"]]) {
    await runDesktop(args, nonTty);
  }
  expect(JSON.parse(shown.at(-1)!)).toMatchObject({ connected: true, state: "connected" });
  for (const args of [["bar-status", "--json", "--json"], ["bar-status", "--bogus"], ["status", "--panel"]]) {
    await expect(runDesktop(args, nonTty)).rejects.toThrow("Usage: mindgraph-mcp desktop");
  }
});

it("removes a stored browser sign-in holding the token lock when another connection is chosen", async () => {
  saveDeviceAuth(
    {
      v: 1,
      baseUrl: "http://127.0.0.1:18900",
      dashboardUrl: "http://127.0.0.1:18900",
      clientId: "client-1",
      accessToken: "atk_not_real",
      expiresAt: Date.now() + 3_600_000,
      scopes: [],
      signInId: "sign-in-1",
      updatedAt: new Date().toISOString(),
    },
    io.env,
  );
  // A lock that a process which is gone left behind: whoever takes the lock next clears it away.
  const lock = tokenLockPath(io.env);
  fs.mkdirSync(path.dirname(lock), { recursive: true, mode: 0o700 });
  fs.writeFileSync(lock, "999999:crashed\n", { mode: 0o600 });
  respond(route => {
    if (route === "/nodes") return { items: [], has_more: false };
    throw new Error(route);
  });
  answers = ["3", "http://127.0.0.1:18901", "", "y"];
  expect(await setupConnection({ ...io, secret: async () => "" }, connection(io))).toMatchObject({ baseUrl: "http://127.0.0.1:18901" });
  expect(loadDeviceAuth(io.env)).toBeUndefined();
  expect(fs.existsSync(lock)).toBe(false);
});

it("keeps the saved connection when the person declines moving the enabled checkouts", async () => {
  const file = path.join(io.env.MINDGRAPH_HOME!, "hooks.json");
  const before = fs.readFileSync(file);
  respond(route => {
    if (route === "/nodes") return { items: [], has_more: false };
    throw new Error(route);
  });
  const desktop = { ...io, secret: async () => "" };
  answers = ["3", "http://127.0.0.1:18901", "", ""];
  expect(await setupConnection(desktop, connection(io))).toBeUndefined();
  expect(fs.readFileSync(file)).toEqual(before);
  expect(shown.join("\n")).toContain("Nothing was changed; the saved connection stays in use.");

  answers = ["3", "http://127.0.0.1:18901", "", "y"];
  expect(await setupConnection(desktop, connection(io))).toMatchObject({ baseUrl: "http://127.0.0.1:18901" });
  expect(loadHookEnv(io.env.MINDGRAPH_HOME!).baseUrl).toBe("http://127.0.0.1:18901");
});
