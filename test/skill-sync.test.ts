import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  ROOT_MARKER,
  SKIP_MARKER,
  acquireLock,
  discover,
  itemKey,
  loadRecord,
  readFolder,
  readItem,
  releaseLock,
  runPass,
  writeRootMarkers,
  type PassResult,
  type SyncPaths,
} from "../src/skill-sync.js";
import { tempDir } from "./fixtures/consent.js";
import { PersonalItemsFake, TOKEN_SHAPED_LINE } from "./support/personal-items-fake.js";

const cleanup: string[] = [];
afterEach(() => {
  for (const dir of cleanup.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const ACCOUNT = { baseUrl: "http://127.0.0.1:1", orgId: "org-test", accountId: "member-test" };
const ENV = { ...process.env, MINDGRAPH_EVAL: undefined } as NodeJS.ProcessEnv;

interface Device {
  id: string;
  dir: string;
  paths: SyncPaths;
  claude: string;
  agents: string;
  pass(checkpoint?: (step: string) => void): Promise<PassResult>;
  write(root: "claude" | "agents" | "codex", name: string, files: Record<string, string>, executable?: string[]): string;
}

function device(fake: PersonalItemsFake, id: string, opts: { enrolled?: boolean } = {}): Device {
  const dir = tempDir(`mindgraph-skillsync-${id}-`);
  cleanup.push(dir);
  const paths: SyncPaths = {
    roots: [
      { id: "claude", dir: path.join(dir, "claude", "skills"), place: true },
      { id: "agents", dir: path.join(dir, "agents", "skills"), place: true },
      { id: "codex", dir: path.join(dir, "codex", "skills"), place: false },
    ],
    foreign: path.join(dir, "claude", "skills", "synced"),
    own: path.join(dir, "mg", "skills"),
    held: path.join(dir, "mg", "skills-held"),
    removed: path.join(dir, "mg", "skills-removed"),
    staging: path.join(dir, "mg", "skills-staging"),
    record: path.join(dir, "mg", "skill-sync.json"),
    lock: path.join(dir, "mg", "skill-sync.lock"),
    again: path.join(dir, "mg", "skill-sync.again"),
  };
  writeRootMarkers(paths);
  if (opts.enrolled !== false) fake.enrolled.add(id);
  const rootDir = (root: "claude" | "agents" | "codex") => paths.roots.find((entry) => entry.id === root)!.dir;
  return {
    id,
    dir,
    paths,
    claude: rootDir("claude"),
    agents: rootDir("agents"),
    pass: (checkpoint) => runPass({ paths, api: fake.device(id), account: ACCOUNT, deviceName: id, checkpoint }, ENV),
    write(root, name, files, executable = []) {
      const folder = path.join(rootDir(root), name);
      for (const [rel, text] of Object.entries(files)) {
        const file = path.join(folder, rel);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, text);
        fs.chmodSync(file, executable.includes(rel) ? 0o755 : 0o644);
      }
      return folder;
    },
  };
}

const SKILL = (name: string, body = "Steps.\n") => `---\nname: ${name}\ndescription: What ${name} does.\n---\n${body}`;

function tree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (current: string, rel: string) => {
    for (const name of fs.readdirSync(current).sort()) {
      const full = path.join(current, name);
      const logical = rel ? `${rel}/${name}` : name;
      const stat = fs.statSync(full);
      if (stat.isDirectory()) walk(full, logical);
      else out[logical] = `${(stat.mode & 0o111) !== 0 ? "x" : "-"}:${fs.readFileSync(full, "utf8")}`;
    }
  };
  walk(dir, "");
  return out;
}

const exists = (file: string) => fs.existsSync(file);
const isLink = (file: string) => fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink() === true;
const actions = (fake: PersonalItemsFake, id: string) =>
  fake.calls.filter((call) => call.installation === id).map((call) => call.action);

describe("a skill travels between devices", () => {
  it("round-trips nested files and the executable bit, and reaches every tool folder", async () => {
    const fake = new PersonalItemsFake();
    const a = device(fake, "dev-a");
    const b = device(fake, "dev-b");
    const made = a.write(
      "claude",
      "land",
      { "SKILL.md": SKILL("land"), "scripts/run.sh": "#!/bin/sh\necho ok\n", "notes/état.md": "x\n" },
      ["scripts/run.sh"],
    );

    const first = await a.pass();
    expect(first).toMatchObject({ ok: true, uploaded: 1, blocked: [] });
    // On the device it was made on: present for the other tools through a link.
    expect(isLink(path.join(a.agents, "land"))).toBe(true);
    expect(fs.realpathSync(path.join(a.agents, "land"))).toBe(made);

    const second = await b.pass();
    expect(second).toMatchObject({ ok: true, downloaded: 1 });
    const home = path.join(b.paths.own, "land");
    expect(tree(home)).toEqual(tree(made));
    for (const root of [b.claude, b.agents]) {
      expect(isLink(path.join(root, "land"))).toBe(true);
      expect(fs.realpathSync(path.join(root, "land"))).toBe(home);
    }
    expect(fake.currentVersions("land")).toEqual([1]);
  });

  it("does nothing on a second pass: no upload, no download, no new version", async () => {
    const fake = new PersonalItemsFake();
    const a = device(fake, "dev-a");
    const b = device(fake, "dev-b");
    a.write("claude", "land", { "SKILL.md": SKILL("land") });
    await a.pass();
    await b.pass();
    fake.calls.length = 0;
    expect(await a.pass()).toMatchObject({ ok: true, uploaded: 0, downloaded: 0 });
    expect(await b.pass()).toMatchObject({ ok: true, uploaded: 0, downloaded: 0 });
    expect(actions(fake, "dev-a")).toEqual(["list", "report"]);
    expect(actions(fake, "dev-b")).toEqual(["list", "report"]);
    expect(fake.currentVersions("land")).toEqual([1]);
  });

  it("carries an edit, and keeps the folder it replaced", async () => {
    const fake = new PersonalItemsFake();
    const a = device(fake, "dev-a");
    const b = device(fake, "dev-b");
    const folder = a.write("claude", "land", { "SKILL.md": SKILL("land", "v1\n") });
    await a.pass();
    await b.pass();
    fs.writeFileSync(path.join(folder, "SKILL.md"), SKILL("land", "v2\n"));
    await a.pass();
    expect(await b.pass()).toMatchObject({ downloaded: 1 });
    expect(fs.readFileSync(path.join(b.paths.own, "land", "SKILL.md"), "utf8")).toContain("v2");
    const kept = fs.readdirSync(b.paths.removed);
    expect(kept).toHaveLength(1);
    expect(fs.readFileSync(path.join(b.paths.removed, kept[0], "SKILL.md"), "utf8")).toContain("v1");
    // The link still reaches the new content.
    expect(fs.readFileSync(path.join(b.agents, "land", "SKILL.md"), "utf8")).toContain("v2");
  });

  it("uploads a mode-only change", async () => {
    const fake = new PersonalItemsFake();
    const a = device(fake, "dev-a");
    const folder = a.write("claude", "land", { "SKILL.md": SKILL("land"), "run.sh": "echo\n" });
    await a.pass();
    fs.chmodSync(path.join(folder, "run.sh"), 0o755);
    expect(await a.pass()).toMatchObject({ uploaded: 1 });
    expect(fake.currentVersions("land")).toEqual([1, 2]);
  });
});

describe("two devices and one skill", () => {
  it("keeps the edit that synced last, and the other in history", async () => {
    const fake = new PersonalItemsFake();
    const a = device(fake, "dev-a");
    const b = device(fake, "dev-b");
    const onA = a.write("claude", "land", { "SKILL.md": SKILL("land", "base\n") });
    await a.pass();
    await b.pass();
    const onB = path.join(b.paths.own, "land");
    fs.writeFileSync(path.join(onA, "SKILL.md"), SKILL("land", "from a\n"));
    fs.writeFileSync(path.join(onB, "SKILL.md"), SKILL("land", "from b\n"));
    await a.pass();
    await b.pass();
    await a.pass();
    await b.pass();
    for (const folder of [onA, onB]) {
      expect(fs.readFileSync(path.join(folder, "SKILL.md"), "utf8")).toContain("from b");
    }
    expect(fake.currentVersions("land")).toEqual([1, 2, 3]);
    // A's folder was replaced only after its edit had been saved as version 2.
    expect(fs.readdirSync(a.paths.removed)).toHaveLength(1);
  });

  it("uploads a device's own different copy as current and overwrites nothing there", async () => {
    const fake = new PersonalItemsFake();
    const a = device(fake, "dev-a");
    const b = device(fake, "dev-b");
    a.write("claude", "land", { "SKILL.md": SKILL("land", "a's\n") });
    await a.pass();
    const mine = b.write("agents", "land", { "SKILL.md": SKILL("land", "b's own\n") });
    expect(await b.pass()).toMatchObject({ uploaded: 1, downloaded: 0 });
    expect(fs.readFileSync(path.join(mine, "SKILL.md"), "utf8")).toContain("b's own");
    expect(fake.currentVersions("land")).toEqual([1, 2]);
  });

  it("never reads or writes a second real folder of the same name that differs", async () => {
    const fake = new PersonalItemsFake();
    const a = device(fake, "dev-a");
    a.write("claude", "land", { "SKILL.md": SKILL("land", "one\n") });
    const other = a.write("agents", "land", { "SKILL.md": SKILL("land", "two\n") });
    const first = await a.pass();
    expect(first.notes.join("\n")).toContain("Another copy of land differs");
    await a.pass();
    await a.pass();
    expect(fake.currentVersions("land")).toEqual([1]);
    expect(fs.readFileSync(path.join(other, "SKILL.md"), "utf8")).toContain("two");
  });

  it("holds a tool-granting skill on other devices until it is confirmed", async () => {
    const fake = new PersonalItemsFake();
    const a = device(fake, "dev-a");
    const b = device(fake, "dev-b");
    a.write("claude", "deploy", { "SKILL.md": "---\nname: deploy\nallowed-tools: Bash\n---\nrun it\n" });
    await a.pass();
    expect(await b.pass()).toMatchObject({ downloaded: 0 });
    expect(exists(path.join(b.paths.own, "deploy"))).toBe(false);
    expect(loadRecord(a.paths.record).last?.waiting).toEqual(["deploy"]);
    // Still live where it was made.
    expect(isLink(path.join(a.agents, "deploy"))).toBe(true);
    fake.confirm("deploy");
    expect(await b.pass()).toMatchObject({ downloaded: 1 });
    expect(exists(path.join(b.claude, "deploy", "SKILL.md"))).toBe(true);
  });
});

describe("removal", () => {
  it("moves the other device's copy to its removed folder", async () => {
    const fake = new PersonalItemsFake();
    const a = device(fake, "dev-a");
    const b = device(fake, "dev-b");
    const folder = a.write("claude", "land", { "SKILL.md": SKILL("land") });
    await a.pass();
    await b.pass();
    fs.rmSync(folder, { recursive: true });
    expect(await a.pass()).toMatchObject({ removed: 1 });
    expect(fake.item("land").state).toBe("removed");
    expect(isLink(path.join(a.agents, "land"))).toBe(false);
    expect(await b.pass()).toMatchObject({ removed: 1 });
    expect(exists(path.join(b.paths.own, "land"))).toBe(false);
    expect(isLink(path.join(b.claude, "land"))).toBe(false);
    expect(fs.readdirSync(b.paths.removed)).toHaveLength(1);
  });

  it("removes nothing when a root is renamed, unmounted or replaced", async () => {
    const fake = new PersonalItemsFake();
    const a = device(fake, "dev-a");
    a.write("claude", "land", { "SKILL.md": SKILL("land") });
    a.write("claude", "fmt", { "SKILL.md": SKILL("fmt") });
    await a.pass();
    fs.renameSync(a.claude, `${a.claude}.away`);
    const gone = await a.pass();
    expect(gone).toMatchObject({ ok: true, removed: 0 });
    expect(gone.notes.join("\n")).toContain("is missing or was replaced. Nothing was removed.");
    // Replaced by an empty folder without the marker: still nothing.
    fs.mkdirSync(a.claude, { recursive: true });
    expect(await a.pass()).toMatchObject({ removed: 0 });
    expect(fake.item("land").state).toBe("on");
    expect(fake.item("fmt").state).toBe("on");
    expect(actions(fake, "dev-a")).not.toContain("remove");
  });

  it("propagates deleting the last skill in a root", async () => {
    const fake = new PersonalItemsFake();
    const a = device(fake, "dev-a");
    const folder = a.write("claude", "land", { "SKILL.md": SKILL("land") });
    await a.pass();
    fs.rmSync(folder, { recursive: true });
    expect(exists(path.join(a.claude, ROOT_MARKER))).toBe(true);
    expect(await a.pass()).toMatchObject({ removed: 1 });
  });

  it("keeps an edit made elsewhere when a folder is deleted here", async () => {
    const fake = new PersonalItemsFake();
    const a = device(fake, "dev-a");
    const b = device(fake, "dev-b");
    const onA = a.write("claude", "land", { "SKILL.md": SKILL("land", "v1\n") });
    await a.pass();
    await b.pass();
    fs.writeFileSync(path.join(b.paths.own, "land", "SKILL.md"), SKILL("land", "edited on b\n"));
    await b.pass();
    fs.rmSync(onA, { recursive: true });
    const pass = await a.pass();
    expect(pass).toMatchObject({ removed: 0, downloaded: 1 });
    expect(fake.item("land").state).toBe("on");
    expect(fs.readFileSync(path.join(a.paths.own, "land", "SKILL.md"), "utf8")).toContain("edited on b");
  });

  it("leaves an unrecorded folder alone when its item was removed, and does not upload it", async () => {
    const fake = new PersonalItemsFake();
    const a = device(fake, "dev-a");
    const c = device(fake, "dev-c");
    const folder = a.write("claude", "land", { "SKILL.md": SKILL("land") });
    await a.pass();
    fs.rmSync(folder, { recursive: true });
    await a.pass();
    const copy = c.write("claude", "land", { "SKILL.md": SKILL("land") });
    const pass = await c.pass();
    expect(pass).toMatchObject({ uploaded: 0, removed: 0 });
    expect(pass.notes.join("\n")).toContain("land was removed on another device");
    expect(exists(path.join(copy, "SKILL.md"))).toBe(true);
    expect(fake.item("land").state).toBe("removed");
  });

  it("treats a rename as a removal and a new skill", async () => {
    const fake = new PersonalItemsFake();
    const a = device(fake, "dev-a");
    const b = device(fake, "dev-b");
    const folder = a.write("claude", "land", { "SKILL.md": SKILL("land") });
    await a.pass();
    await b.pass();
    fs.renameSync(folder, path.join(a.claude, "ship"));
    await a.pass();
    await b.pass();
    expect(fake.item("land").state).toBe("removed");
    expect(fake.item("ship").state).toBe("on");
    expect(exists(path.join(b.claude, "ship", "SKILL.md"))).toBe(true);
    expect(exists(path.join(b.claude, "land"))).toBe(false);
  });
});

describe("pausing and turning off", () => {
  it("parks a paused skill, including a real home folder, and brings it back", async () => {
    const fake = new PersonalItemsFake();
    const a = device(fake, "dev-a");
    const home = a.write("claude", "land", { "SKILL.md": SKILL("land") });
    await a.pass();
    fake.setState("land", "paused");
    expect(await a.pass()).toMatchObject({ parked: 1 });
    expect(exists(home)).toBe(false);
    expect(isLink(path.join(a.agents, "land"))).toBe(false);
    expect(exists(path.join(a.paths.held, "land", "SKILL.md"))).toBe(true);
    // Still paused: nothing more happens, and no removal is ever sent.
    await a.pass();
    fake.setState("land", "on");
    await a.pass();
    expect(exists(path.join(home, "SKILL.md"))).toBe(true);
    expect(isLink(path.join(a.agents, "land"))).toBe(true);
    expect(exists(path.join(a.paths.held, "land"))).toBe(false);
    expect(actions(fake, "dev-a")).not.toContain("remove");
    expect(fake.currentVersions("land")).toEqual([1]);
  });

  it("uploads an edit to a paused skill and leaves it paused", async () => {
    const fake = new PersonalItemsFake();
    const a = device(fake, "dev-a");
    const home = a.write("claude", "land", { "SKILL.md": SKILL("land", "v1\n") });
    await a.pass();
    fake.setState("land", "paused");
    fs.writeFileSync(path.join(home, "SKILL.md"), SKILL("land", "v2\n"));
    expect(await a.pass()).toMatchObject({ uploaded: 1, parked: 1 });
    expect(fake.item("land").state).toBe("paused");
    expect(fake.currentVersions("land")).toEqual([1, 2]);
  });

  it("turns a skill off for one device only", async () => {
    const fake = new PersonalItemsFake();
    const a = device(fake, "dev-a");
    const b = device(fake, "dev-b");
    a.write("claude", "land", { "SKILL.md": SKILL("land") });
    await a.pass();
    await b.pass();
    fake.offForDevice("land", "dev-b");
    expect(await b.pass()).toMatchObject({ parked: 1 });
    expect(exists(path.join(b.claude, "land"))).toBe(false);
    expect(await a.pass()).toMatchObject({ parked: 0 });
    expect(exists(path.join(a.claude, "land", "SKILL.md"))).toBe(true);
    fake.offForDevice("land", "dev-b", false);
    await b.pass();
    expect(exists(path.join(b.claude, "land", "SKILL.md"))).toBe(true);
  });

  it("turns a skill off for one tool folder and keeps it working in the other, wherever its home was", async () => {
    const fake = new PersonalItemsFake();
    const a = device(fake, "dev-a");
    const home = a.write("claude", "land", { "SKILL.md": SKILL("land") });
    await a.pass();
    fake.offForFolder("land", "claude");
    await a.pass();
    expect(exists(home)).toBe(false);
    expect(exists(path.join(a.paths.own, "land", "SKILL.md"))).toBe(true);
    expect(fs.realpathSync(path.join(a.agents, "land"))).toBe(path.join(a.paths.own, "land"));
    expect(actions(fake, "dev-a")).not.toContain("remove");
    // Off for the other folder instead: the link goes, the home stays.
    fake.offForFolder("land", "claude", false);
    fake.offForFolder("land", "agents");
    await a.pass();
    expect(exists(path.join(a.agents, "land"))).toBe(false);
    expect(isLink(path.join(a.claude, "land"))).toBe(true);
    expect(fake.currentVersions("land")).toEqual([1]);
  });
});

describe("what is never uploaded", () => {
  it("stops a folder with a secret, stores none of it, and says why", async () => {
    const fake = new PersonalItemsFake();
    const a = device(fake, "dev-a");
    a.write("claude", "deploy-helper", {
      "SKILL.md": SKILL("deploy-helper"),
      "scripts/deploy.sh": TOKEN_SHAPED_LINE,
    });
    a.write("claude", "fmt", { "SKILL.md": SKILL("fmt") });
    const pass = await a.pass();
    expect(pass.blocked).toEqual([
      { name: "deploy-helper", kind: "skill", reason: "secret", file: "scripts/deploy.sh" },
    ]);
    expect(fake.items.has("skill//deploy-helper")).toBe(false);
    expect(fake.blobs.size).toBe(1);
    expect(fake.reports.get("dev-a")?.blocked).toEqual([
      { name: "deploy-helper", kind: "skill", reason: "secret", file: "scripts/deploy.sh" },
    ]);
    expect(loadRecord(a.paths.record).last).toMatchObject({ synced: 1, total: 2 });
  });

  it("skips a folder with the skip marker, an organization skill and a linked folder", async () => {
    const fake = new PersonalItemsFake();
    const a = device(fake, "dev-a");
    const skipped = a.write("claude", "private", { "SKILL.md": SKILL("private") });
    fs.writeFileSync(path.join(skipped, SKIP_MARKER), "");
    a.write("claude", "org-skill", {
      "SKILL.md": "---\nname: org-skill\nmetadata:\n  mindgraph-uid: abc\n---\nbody\n",
    });
    const elsewhere = path.join(a.dir, "dotfiles", "linked");
    fs.mkdirSync(elsewhere, { recursive: true });
    fs.writeFileSync(path.join(elsewhere, "SKILL.md"), SKILL("linked"));
    fs.symlinkSync(elsewhere, path.join(a.claude, "linked"));
    expect(await a.pass()).toMatchObject({ uploaded: 0, blocked: [] });
    expect(fake.items.size).toBe(0);
  });

  it("cannot sync a folder with a link that leaves it", async () => {
    const fake = new PersonalItemsFake();
    const a = device(fake, "dev-a");
    const folder = a.write("claude", "land", { "SKILL.md": SKILL("land") });
    fs.writeFileSync(path.join(a.dir, "outside.txt"), "x");
    fs.symlinkSync(path.join(a.dir, "outside.txt"), path.join(folder, "peek.txt"));
    const pass = await a.pass();
    expect(pass.blocked).toEqual([{ name: "land", kind: "skill", reason: "link_outside", file: "peek.txt" }]);
    expect(fake.items.size).toBe(0);
    // A link that stays inside is stored as the file it points to.
    fs.rmSync(path.join(folder, "peek.txt"));
    fs.symlinkSync(path.join(folder, "SKILL.md"), path.join(folder, "alias.md"));
    expect(await a.pass()).toMatchObject({ uploaded: 1 });
  });

  it("reads another program's folder and never writes it", async () => {
    const fake = new PersonalItemsFake();
    const a = device(fake, "dev-a");
    const bucket = path.join(a.paths.foreign!, "bucket-1");
    const mine = path.join(bucket, "from-claude-ai");
    fs.mkdirSync(mine, { recursive: true });
    fs.writeFileSync(path.join(mine, "SKILL.md"), SKILL("from-claude-ai", "v1\n"));
    fs.mkdirSync(path.join(bucket, "builtin"), { recursive: true });
    fs.writeFileSync(path.join(bucket, "builtin", "SKILL.md"), SKILL("builtin"));
    fs.writeFileSync(
      path.join(bucket, "manifest.json"),
      JSON.stringify({
        skills: [
          { skillId: "from-claude-ai", name: "from-claude-ai", source: "plugin" },
          { skillId: "builtin", name: "builtin", source: "anthropic" },
        ],
      }),
    );
    expect(await a.pass()).toMatchObject({ uploaded: 1 });
    expect([...fake.items.keys()]).toEqual(["skill//from-claude-ai"]);
    // Present for the other tools through a link; Claude Code already has it.
    expect(fs.realpathSync(path.join(a.agents, "from-claude-ai"))).toBe(mine);
    expect(exists(path.join(a.claude, "from-claude-ai"))).toBe(false);
    // Another device edits it: this copy belongs to another program and stays.
    const b = device(fake, "dev-b");
    await b.pass();
    fs.writeFileSync(path.join(b.paths.own, "from-claude-ai", "SKILL.md"), SKILL("from-claude-ai", "v2\n"));
    await b.pass();
    await a.pass();
    expect(fs.readFileSync(path.join(mine, "SKILL.md"), "utf8")).toContain("v1");
    // Paused or removed: still untouched.
    fake.setState("from-claude-ai", "removed");
    await a.pass();
    expect(exists(path.join(mine, "SKILL.md"))).toBe(true);
    expect(actions(fake, "dev-a")).not.toContain("remove");
  });
});

describe("a server answer is not trusted with the disk", () => {
  const hostile: Array<[string, (files: any[]) => unknown[]]> = [
    ["a parent path", (files) => [...files, { ...files[0], path: "../x" }]],
    ["an absolute path", (files) => [...files, { ...files[0], path: "/tmp/x" }]],
    ["two names that are one file", (files) => [...files, { ...files[0], path: "skill.md" }]],
    ["a file under a file", (files) => [...files, { ...files[0], path: "SKILL.md/x" }]],
    ["a list that does not hash to the version", (files) => [{ ...files[0], size: files[0].size + 1 }]],
    ["no files", () => []],
  ];
  it.each(hostile)("refuses %s and writes nothing", async (_name, override) => {
    const fake = new PersonalItemsFake();
    const a = device(fake, "dev-a");
    const b = device(fake, "dev-b");
    a.write("claude", "land", { "SKILL.md": SKILL("land") });
    await a.pass();
    fake.fileListOverride = override;
    const pass = await b.pass();
    expect(pass).toMatchObject({ ok: true, downloaded: 0 });
    expect(pass.notes.join("\n")).toContain("Couldn't download land");
    expect(fs.readdirSync(b.paths.own).filter((name) => name !== ROOT_MARKER)).toEqual([]);
    expect(fs.readdirSync(b.paths.staging)).toEqual([]);
    expect(exists(path.join(b.dir, "x"))).toBe(false);
  });
});

describe("edits are never lost to a move", () => {
  it("drops a download when the folder is edited between the last look and the swap", async () => {
    const fake = new PersonalItemsFake();
    const a = device(fake, "dev-a");
    const b = device(fake, "dev-b");
    const onA = a.write("claude", "land", { "SKILL.md": SKILL("land", "v1\n") });
    await a.pass();
    await b.pass();
    fs.writeFileSync(path.join(onA, "SKILL.md"), SKILL("land", "v2 from a\n"));
    await a.pass();
    const onB = path.join(b.paths.own, "land");
    await b.pass((step) => {
      if (step === "swap_begun") fs.writeFileSync(path.join(onB, "SKILL.md"), SKILL("land", "late edit on b\n"));
    });
    expect(fs.readFileSync(path.join(onB, "SKILL.md"), "utf8")).toContain("late edit on b");
    expect(fs.readdirSync(b.paths.staging)).toEqual([]);
    await b.pass();
    expect(fake.currentVersions("land")).toEqual([1, 2, 3]);
    expect(fs.readFileSync(path.join(onB, "SKILL.md"), "utf8")).toContain("late edit on b");
  });

  it("saves an edit that lands in a replaced folder to history", async () => {
    const fake = new PersonalItemsFake();
    const a = device(fake, "dev-a");
    const b = device(fake, "dev-b");
    const onA = a.write("claude", "land", { "SKILL.md": SKILL("land", "v1\n") });
    await a.pass();
    await b.pass();
    fs.writeFileSync(path.join(onA, "SKILL.md"), SKILL("land", "v2\n"));
    await a.pass();
    await b.pass();
    const kept = path.join(b.paths.removed, fs.readdirSync(b.paths.removed)[0]);
    // An editor that still had the old file open saves into the kept folder.
    fs.writeFileSync(path.join(kept, "SKILL.md"), SKILL("land", "saved late\n"));
    await b.pass();
    expect(fake.historyOnly("land")).toBe(1);
    expect(fake.currentVersions("land")).toEqual([1, 2]);
    await b.pass();
    expect(fake.historyOnly("land")).toBe(1);
  });

  it("undoes parking when the folder changes during the move", async () => {
    const fake = new PersonalItemsFake();
    const a = device(fake, "dev-a");
    const home = a.write("claude", "land", { "SKILL.md": SKILL("land", "v1\n") });
    await a.pass();
    fake.setState("land", "paused");
    await a.pass((step) => {
      if (step === "park_begun") fs.writeFileSync(path.join(home, "SKILL.md"), SKILL("land", "edited\n"));
    });
    expect(fs.readFileSync(path.join(home, "SKILL.md"), "utf8")).toContain("edited");
    expect(await a.pass()).toMatchObject({ uploaded: 1, parked: 1 });
    expect(fake.currentVersions("land")).toEqual([1, 2]);
  });
});

describe("a lost answer", () => {
  it("is asked for again before anything else, and makes no second version", async () => {
    const fake = new PersonalItemsFake();
    const a = device(fake, "dev-a");
    const b = device(fake, "dev-b");
    const onA = a.write("claude", "land", { "SKILL.md": SKILL("land", "v1\n") });
    await a.pass();
    await b.pass();
    fs.writeFileSync(path.join(onA, "SKILL.md"), SKILL("land", "a's edit\n"));
    fake.fault = (installation, body) => (installation === "dev-a" && body.action === "put" ? "after" : undefined);
    const lost = await a.pass();
    expect(lost.ok).toBe(false);
    fake.fault = undefined;
    expect(fake.currentVersions("land")).toEqual([1, 2]);
    // B commits meanwhile.
    fs.writeFileSync(path.join(b.paths.own, "land", "SKILL.md"), SKILL("land", "b's edit\n"));
    await b.pass();
    expect(fake.currentVersions("land")).toEqual([1, 2, 3]);
    fake.calls.length = 0;
    const retry = await a.pass();
    expect(retry.ok).toBe(true);
    expect(actions(fake, "dev-a")[0]).toBe("put");
    // The retry got its first answer back: no new version, B's stays current.
    expect(fake.currentVersions("land")).toEqual([1, 2, 3]);
    expect(fake.item("land").version).toBe(3);
    expect(fs.readFileSync(path.join(onA, "SKILL.md"), "utf8")).toContain("b's edit");
    expect(loadRecord(a.paths.record).pending).toEqual([]);
  });

  it("backs off after a failure and records why", async () => {
    const fake = new PersonalItemsFake();
    const a = device(fake, "dev-a");
    a.write("claude", "land", { "SKILL.md": SKILL("land") });
    fake.fault = () => {
      throw new Error("unreachable");
    };
    const first = await a.pass();
    expect(first).toMatchObject({ ok: false, uploaded: 0 });
    const one = loadRecord(a.paths.record).last!;
    expect(one).toMatchObject({ ok: false, failures: 1 });
    await a.pass();
    const two = loadRecord(a.paths.record).last!;
    expect(two.failures).toBe(2);
    expect(Date.parse(two.retryAfter!) - Date.parse(two.at)).toBe(20 * 60 * 1000);
    fake.fault = undefined;
    expect(await a.pass()).toMatchObject({ ok: true, uploaded: 1 });
  });
});

describe("a pass that is killed converges", () => {
  class Killed extends Error {}

  /** Run `act` to completion once to count its steps, then again from the
   * same start killing it after each step in turn, and check each run ends
   * where the uninterrupted one did. */
  async function survives(
    setup: (fake: PersonalItemsFake) => Promise<{ target: Device; fake: PersonalItemsFake }>,
    observe: (target: Device, fake: PersonalItemsFake) => unknown,
  ): Promise<number> {
    const clean = await setup(new PersonalItemsFake());
    let steps = 0;
    await clean.target.pass(() => {
      steps += 1;
    });
    await clean.target.pass();
    const expected = observe(clean.target, clean.fake);
    for (let kill = 1; kill <= steps; kill += 1) {
      const run = await setup(new PersonalItemsFake());
      let seen = 0;
      const killed = await run.target.pass(() => {
        seen += 1;
        if (seen === kill) throw new Killed(`killed at step ${kill}`);
      });
      expect(killed.ok, `step ${kill}`).toBe(false);
      for (let again = 0; again < 3; again += 1) await run.target.pass();
      expect(observe(run.target, run.fake), `killed at step ${kill} of ${steps}`).toEqual(expected);
    }
    return steps;
  }

  const view = (target: Device, fake: PersonalItemsFake) => {
    const record = loadRecord(target.paths.record);
    const folders: Record<string, unknown> = {};
    for (const root of [target.claude, target.agents, target.paths.own, target.paths.held]) {
      for (const name of fs.existsSync(root) ? fs.readdirSync(root).sort() : []) {
        if (name === ROOT_MARKER || name === "synced") continue;
        const full = path.join(root, name);
        const key = `${path.relative(target.dir, root)}/${name}`;
        folders[key] = isLink(full) ? `link:${path.relative(target.dir, fs.realpathSync(full))}` : tree(full);
      }
    }
    return {
      folders,
      staging: fs.readdirSync(target.paths.staging),
      pending: record.pending.length,
      moves: Object.values(record.items).filter((item) => item.move || item.parked === "parking").length,
      server: [...fake.items.values()].map((item) => ({
        name: item.name,
        state: item.state,
        current: item.versions.filter((version) => !version.historyOnly).length,
        history: item.versions.filter((version) => version.historyOnly).length,
      })),
      removes: fake.calls.filter((call) => call.action === "remove").length,
    };
  };

  it("while uploading new skills", async () => {
    const steps = await survives(async (fake) => {
      const a = device(fake, "dev-a");
      a.write("claude", "land", { "SKILL.md": SKILL("land") });
      a.write("agents", "fmt", { "SKILL.md": SKILL("fmt"), "x.sh": "echo\n" }, ["x.sh"]);
      return { target: a, fake };
    }, view);
    expect(steps).toBeGreaterThan(4);
  });

  it("while a new skill arrives", async () => {
    await survives(async (fake) => {
      const a = device(fake, "dev-a");
      const b = device(fake, "dev-b");
      a.write("claude", "land", { "SKILL.md": SKILL("land"), "s/run.sh": "x\n" }, ["s/run.sh"]);
      await a.pass();
      return { target: b, fake };
    }, view);
  });

  it("while an update replaces a folder", async () => {
    await survives(async (fake) => {
      const a = device(fake, "dev-a");
      const b = device(fake, "dev-b");
      const onA = a.write("claude", "land", { "SKILL.md": SKILL("land", "v1\n") });
      await a.pass();
      await b.pass();
      fs.writeFileSync(path.join(onA, "SKILL.md"), SKILL("land", "v2\n"));
      await a.pass();
      return { target: b, fake };
    }, (target, fake) => {
      const seen = view(target, fake);
      // The folder that was replaced is kept exactly once.
      return { ...seen, kept: fs.readdirSync(target.paths.removed).length };
    });
  });

  it("while parking, and again while resuming", async () => {
    const parked = async (fake: PersonalItemsFake) => {
      const a = device(fake, "dev-a");
      a.write("claude", "land", { "SKILL.md": SKILL("land") });
      await a.pass();
      fake.setState("land", "paused");
      return { target: a, fake };
    };
    await survives(parked, view);
    await survives(async (fake) => {
      const run = await parked(fake);
      await run.target.pass();
      fake.setState("land", "on");
      return run;
    }, view);
  });

  it("while moving a removed skill away", async () => {
    await survives(async (fake) => {
      const a = device(fake, "dev-a");
      const b = device(fake, "dev-b");
      const onA = a.write("claude", "land", { "SKILL.md": SKILL("land") });
      await a.pass();
      await b.pass();
      fs.rmSync(onA, { recursive: true });
      await a.pass();
      return { target: b, fake };
    }, (target, fake) => ({ ...view(target, fake), kept: fs.readdirSync(target.paths.removed).length }));
  });

  it("while a confirmed version arrives beside one that is waiting", async () => {
    await survives(async (fake) => {
      const a = device(fake, "dev-a");
      const b = device(fake, "dev-b");
      const onA = a.write("claude", "deploy", { "SKILL.md": SKILL("deploy", "v1\n") });
      await a.pass();
      // A's next version grants tools, so it waits; B should hold version 1.
      fs.writeFileSync(path.join(onA, "SKILL.md"), "---\nname: deploy\nallowed-tools: Bash\n---\nv2\n");
      await a.pass();
      return { target: b, fake };
    }, (target, fake) => ({
      ...view(target, fake),
      // B never uploads the confirmed version back over the waiting one.
      current: fake.item("deploy").version,
      held: fake.item("deploy").held,
      text: fs.readFileSync(path.join(target.paths.own, "deploy", "SKILL.md"), "utf8"),
    }));
  });

  it("while a home is being relocated", async () => {
    await survives(async (fake) => {
      const a = device(fake, "dev-a");
      a.write("claude", "land", { "SKILL.md": SKILL("land") });
      await a.pass();
      fake.offForFolder("land", "claude");
      return { target: a, fake };
    }, view);
  });
});

describe("which folder is a skill's home", () => {
  it("stays where the record says, even when another folder of that name sorts first", async () => {
    const fake = new PersonalItemsFake();
    const a = device(fake, "dev-a");
    fs.mkdirSync(a.paths.roots[2].dir, { recursive: true });
    a.write("claude", "land", { "SKILL.md": SKILL("land", "mine\n") });
    const other = a.write("codex", "land", { "SKILL.md": SKILL("land", "a different one\n") });
    await a.pass();
    // Off for Claude Code: the home moves to MindGraph's own folder.
    fake.offForFolder("land", "claude");
    await a.pass();
    const home = path.join(a.paths.own, "land");
    expect(fs.readFileSync(path.join(home, "SKILL.md"), "utf8")).toContain("mine");
    await a.pass();
    await a.pass();
    expect(loadRecord(a.paths.record).items[itemKey("land")].home).toBe(home);
    expect(fake.currentVersions("land")).toEqual([1]);
    expect(fs.readFileSync(path.join(other, "SKILL.md"), "utf8")).toContain("a different one");
  });

  it("follows a folder the member moved to another tool folder", async () => {
    const fake = new PersonalItemsFake();
    const a = device(fake, "dev-a");
    const first = a.write("claude", "land", { "SKILL.md": SKILL("land") });
    await a.pass();
    fs.rmSync(path.join(a.agents, "land"));
    fs.renameSync(first, path.join(a.agents, "land"));
    expect(await a.pass()).toMatchObject({ ok: true, uploaded: 0, removed: 0 });
    expect(loadRecord(a.paths.record).items[itemKey("land")].home).toBe(path.join(a.agents, "land"));
    expect(fs.realpathSync(path.join(a.claude, "land"))).toBe(path.join(a.agents, "land"));
    expect(fake.item("land").state).toBe("on");
  });
});

describe("links stay while a skill is on", () => {
  it("keeps a skill in the tool folders when an edit to it can't sync", async () => {
    const fake = new PersonalItemsFake();
    const a = device(fake, "dev-a");
    const b = device(fake, "dev-b");
    a.write("claude", "land", { "SKILL.md": SKILL("land") });
    await a.pass();
    await b.pass();
    const home = path.join(b.paths.own, "land");
    fs.mkdirSync(path.join(home, "scripts"));
    fs.writeFileSync(path.join(home, "scripts", "deploy.sh"), TOKEN_SHAPED_LINE);
    const pass = await b.pass();
    expect(pass.blocked).toHaveLength(1);
    for (const root of [b.claude, b.agents]) expect(isLink(path.join(root, "land"))).toBe(true);
    expect(fake.currentVersions("land")).toEqual([1]);
  });
});

describe("a name the server sends", () => {
  it("is never used when it is not one safe folder name", async () => {
    const fake = new PersonalItemsFake();
    const a = device(fake, "dev-a");
    const b = device(fake, "dev-b");
    a.write("claude", "land", { "SKILL.md": SKILL("land") });
    await a.pass();
    const real = fake.item("land");
    for (const name of ["../evil", "a/b", ".git", "-rf"]) {
      fake.items.set(`skill/${name}`, { ...real, uid: `uid-${name}`, name });
    }
    const pass = await b.pass();
    expect(pass).toMatchObject({ ok: true, downloaded: 1 });
    expect(fs.readdirSync(b.paths.own).sort()).toEqual([ROOT_MARKER, "land"]);
    expect(exists(path.join(b.dir, "mg", "evil"))).toBe(false);
    await b.pass();
    expect(actions(fake, "dev-b")).not.toContain("remove");
    expect(actions(fake, "dev-b")).not.toContain("put");
  });
});

describe("who may sync", () => {
  it("syncs nothing on a device that is not turned on", async () => {
    const fake = new PersonalItemsFake();
    const a = device(fake, "dev-a", { enrolled: false });
    a.write("claude", "land", { "SKILL.md": SKILL("land") });
    expect(await a.pass()).toMatchObject({ ok: false, reason: "not_enrolled", uploaded: 0 });
    expect(actions(fake, "dev-a")).toEqual(["list"]);
    expect(exists(path.join(a.agents, "land"))).toBe(false);
  });

  it("does not sync a second account on the same device", async () => {
    const fake = new PersonalItemsFake();
    const a = device(fake, "dev-a");
    a.write("claude", "land", { "SKILL.md": SKILL("land") });
    await a.pass();
    fake.calls.length = 0;
    const other = await runPass(
      { paths: a.paths, api: fake.device("dev-a"), account: { ...ACCOUNT, accountId: "someone-else" } },
      ENV,
    );
    expect(other).toMatchObject({ ok: false, reason: "another_account" });
    expect(fake.calls).toEqual([]);
  });

  it("refuses to run in an evaluation", async () => {
    const fake = new PersonalItemsFake();
    const a = device(fake, "dev-a");
    a.write("claude", "land", { "SKILL.md": SKILL("land") });
    const result = await runPass(
      { paths: a.paths, api: fake.device("dev-a"), account: ACCOUNT },
      { ...ENV, MINDGRAPH_EVAL: "1" },
    );
    expect(result).toMatchObject({ ok: false, reason: "eval" });
    expect(fake.calls).toEqual([]);
    expect(exists(a.paths.record)).toBe(false);
  });

  it("counts what it would upload before anything is turned on", () => {
    const fake = new PersonalItemsFake();
    const a = device(fake, "dev-a");
    a.write("claude", "land", { "SKILL.md": SKILL("land") });
    a.write("agents", "land", { "SKILL.md": SKILL("land") });
    a.write("agents", "fmt", { "SKILL.md": SKILL("fmt") });
    fs.mkdirSync(path.join(a.claude, "not-a-skill"));
    expect(discover(a.paths)).toEqual({ folders: 2, roots: 2, agents: 0, commands: 0, instructions: 0 });
  });
});

describe("the lock and the folder reader", () => {
  it("lets one pass run and takes over a lock whose process is gone", () => {
    const dir = tempDir("mindgraph-skillsync-lock-");
    cleanup.push(dir);
    const lock = path.join(dir, "skill-sync.lock");
    expect(acquireLock(lock)).toBe(true);
    expect(acquireLock(lock)).toBe(false);
    releaseLock(lock);
    expect(exists(lock)).toBe(false);
    fs.writeFileSync(lock, "2147483646");
    expect(acquireLock(lock)).toBe(true);
    // The lock is never empty, and nothing is left beside it.
    expect(fs.readFileSync(lock, "utf8")).toBe(String(process.pid));
    expect(fs.readdirSync(dir)).toEqual(["skill-sync.lock"]);
    releaseLock(lock);
    // A lock that cannot be read is stale too.
    fs.writeFileSync(lock, "");
    expect(acquireLock(lock)).toBe(true);
    releaseLock(lock);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it("skips hashing a file whose size, mode and times are unchanged", () => {
    const dir = tempDir("mindgraph-skillsync-read-");
    cleanup.push(dir);
    fs.writeFileSync(path.join(dir, "SKILL.md"), "one");
    // Read as if a minute later: the file has had time to settle.
    const first = readFolder(dir, {}, Date.now() + 60_000);
    if ("reason" in first) throw new Error("unreadable");
    const cached = { ...first.cache, "SKILL.md": [...first.cache["SKILL.md"]] as (typeof first.cache)[string] };
    cached["SKILL.md"][4] = "0".repeat(64);
    const second = readFolder(dir, cached);
    if ("reason" in second) throw new Error("unreadable");
    // The cached hash was used: the file was not read again.
    expect(second.files[0].sha256).toBe("0".repeat(64));
    expect(itemKey("land")).toBe("skill//land");
  });

  it("reads again a file that had changed moments before the last read", () => {
    // Two writes can share one recorded time, so a same-size edit right
    // after a read would otherwise go unseen for good.
    const dir = tempDir("mindgraph-skillsync-read-");
    cleanup.push(dir);
    fs.writeFileSync(path.join(dir, "SKILL.md"), "one");
    const first = readFolder(dir);
    if ("reason" in first) throw new Error("unreadable");
    const cached = { ...first.cache, "SKILL.md": [...first.cache["SKILL.md"]] as (typeof first.cache)[string] };
    cached["SKILL.md"][4] = "0".repeat(64);
    const second = readFolder(dir, cached);
    if ("reason" in second) throw new Error("unreadable");
    expect(second.files[0].sha256).toBe(first.files[0].sha256);
    // The same holds for an item that is one file.
    const file = path.join(dir, "SKILL.md");
    const one = readItem(file);
    if ("reason" in one) throw new Error("unreadable");
    const stale = { "SKILL.md": [...one.cache["SKILL.md"]] as (typeof one.cache)[string] };
    stale["SKILL.md"][4] = "0".repeat(64);
    const again = readItem(file, stale);
    if ("reason" in again) throw new Error("unreadable");
    expect(again.files[0].sha256).toBe(one.files[0].sha256);
  });
});
