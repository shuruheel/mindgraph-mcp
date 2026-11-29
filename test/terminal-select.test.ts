import { PassThrough } from "node:stream";
import { expect, it } from "vitest";
import { selectCodingApps } from "../src/desktop-agent.js";
import { canCheckbox, checkboxPrompt, type KeyInput } from "../src/terminal-select.js";

function terminal() {
  const stdin = new PassThrough() as PassThrough & KeyInput & { raw: boolean[] };
  stdin.isTTY = true;
  stdin.raw = [];
  stdin.setRawMode = (mode: boolean) => stdin.raw.push(mode);
  const stdout = new PassThrough();
  let screen = "";
  stdout.on("data", chunk => { screen += chunk; });
  const keys = async (...sequence: string[]) => {
    for (const key of sequence) {
      stdin.write(key);
      await new Promise(resolve => setImmediate(resolve));
    }
  };
  return { stdin, stdout, keys, screen: () => screen };
}
const DOWN = "\x1b[B";
const UP = "\x1b[A";
const items = () => [{ label: "Codex", checked: true }, { label: "Claude Code" }, { label: "Antigravity", hint: "tools only" }];

it("toggles with Space, moves with arrows, and returns the checked rows in list order", async () => {
  const t = terminal();
  const result = checkboxPrompt(t.stdin, t.stdout, "Which?", items());
  await t.keys(DOWN, DOWN, " ", UP, " ", UP, " ", "\r");
  expect(await result).toEqual([1, 2]);
  expect(t.stdin.raw).toEqual([true, false]);
  expect(t.screen()).toContain("[x] Codex");
  expect(t.screen()).toContain("tools only");
  expect(t.screen()).toMatch(/Which\? Claude Code, Antigravity\n$/);
});

it("confirms the ticked defaults, wraps around, and toggles all with a", async () => {
  let t = terminal();
  let result = checkboxPrompt(t.stdin, t.stdout, "Which?", items());
  await t.keys("\r");
  expect(await result).toEqual([0]);

  t = terminal();
  result = checkboxPrompt(t.stdin, t.stdout, "Which?", items());
  await t.keys(UP, " ", "a", "\r");
  expect(await result).toEqual([0, 1, 2]);

  t = terminal();
  result = checkboxPrompt(t.stdin, t.stdout, "Which?", items());
  await t.keys("a", "a", "\r");
  expect(await result).toEqual([]);
});

it("closes on q or Ctrl-C and leaves the terminal in line mode", async () => {
  for (const key of ["q", "\x03"]) {
    const t = terminal();
    const result = checkboxPrompt(t.stdin, t.stdout, "Which?", items());
    await t.keys(" ", key);
    expect(await result).toBeUndefined();
    expect(t.stdin.raw.at(-1)).toBe(false);
    expect(t.screen()).toContain("\x1b[?25h");
  }
});

it("is offered only where single keys can be read", () => {
  expect(canCheckbox({ isTTY: true, setRawMode: () => {} }, { isTTY: true })).toBe(true);
  expect(canCheckbox({ isTTY: true }, { isTTY: true })).toBe(false);
  expect(canCheckbox({ isTTY: false, setRawMode: () => {} }, { isTTY: true })).toBe(false);
});

it("selectCodingApps uses the checkbox list when the terminal offers one", async () => {
  const asked: Array<{ label: string; hint?: string; checked?: boolean }[]> = [];
  const io: any = {
    env: { PATH: "" }, out: () => { throw new Error("no numbered list"); }, ask: async () => { throw new Error("no typed answer"); },
    choose: async (_q: string, rows: any[]) => { asked.push(rows); return [0, 2]; },
  };
  expect(await selectCodingApps(io)).toEqual(["codex", "agy"]);
  expect(asked[0].map(row => row.label)).toEqual(["Codex", "Claude Code", "Antigravity", "OpenCode"]);
  expect(asked[0][2].hint).toContain("tools only");
  expect(await selectCodingApps({ ...io, choose: async () => [] })).toEqual([]);
  expect(await selectCodingApps({ ...io, choose: async () => undefined })).toBeUndefined();
});

it("draws on the alternate screen, repaints on resize, and prints the answer after leaving it", async () => {
  const t = terminal();
  const out = t.stdout as unknown as { emit: (e: string) => void; listenerCount: (e: string) => number };
  const exits = process.listenerCount("exit");
  const result = checkboxPrompt(t.stdin, t.stdout, "Which?", [{ label: "One" }], "x".repeat(200));
  expect(out.listenerCount("resize")).toBe(1);
  expect(process.listenerCount("exit")).toBe(exits + 1);
  out.emit("resize");
  await t.keys(" ", "\r");
  expect(await result).toEqual([0]);
  const screen = t.screen();
  // First paint, the resize, and the toggle: each clears the whole screen.
  expect(screen.match(/\x1b\[H\x1b\[2J/g)).toHaveLength(3);
  expect(screen.startsWith("\x1b[?1049h")).toBe(true);
  expect(screen.endsWith("\x1b[?25h\x1b[?1049lWhich? One\n")).toBe(true);
  expect(out.listenerCount("resize")).toBe(0);
  expect(process.listenerCount("exit")).toBe(exits);
});
