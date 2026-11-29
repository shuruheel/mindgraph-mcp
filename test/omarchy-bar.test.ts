import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  BAR_PLUGIN_ID,
  barPluginSource,
  installBarPlugin,
  uninstallBarPlugin,
} from "../src/omarchy-bar.js";

const repoPlugin = path.resolve(__dirname, "..", "packaging", "omarchy", "quickshell");

let home: string;
let calls: string[][];
let rescans: number;
const run = (args: string[]) => {
  calls.push(args);
};
const rescan = () => {
  rescans += 1;
};

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "mg-bar-"));
  calls = [];
  rescans = 0;
});

afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

describe("Omarchy bar plugin", () => {
  it("ships a manifest Omarchy accepts for a bar widget", () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(repoPlugin, "manifest.json"), "utf8"));
    expect(manifest).toMatchObject({
      schemaVersion: 1,
      id: BAR_PLUGIN_ID,
      kinds: ["bar-widget"],
      entryPoints: { barWidget: "Panel.qml" },
    });
    expect(fs.existsSync(path.join(repoPlugin, manifest.entryPoints.barWidget))).toBe(true);
    expect(barPluginSource(path.resolve(__dirname, "..", "dist"))).toBe(repoPlugin);
  });

  it("installs into the user plugin folder, validates the copy and enables it", () => {
    const out = installBarPlugin({ home, source: repoPlugin, run, rescan });
    const target = path.join(home, ".config", "omarchy", "plugins", BAR_PLUGIN_ID);
    expect(out).toContain("Added");
    expect(fs.readFileSync(path.join(target, "Panel.qml"), "utf8")).toBe(
      fs.readFileSync(path.join(repoPlugin, "Panel.qml"), "utf8"),
    );
    expect(fs.existsSync(path.join(target, "i18n", "en.json"))).toBe(true);
    expect(calls[0][0]).toBe("plugin");
    expect(calls[0][1]).toBe("validate");
    expect(path.basename(calls[0][2])).toBe(`.${BAR_PLUGIN_ID}.new`);
    expect(calls[1]).toEqual(["plugin", "enable", BAR_PLUGIN_ID]);
    expect(rescans).toBe(1);
    expect(fs.readdirSync(path.dirname(target))).toEqual([BAR_PLUGIN_ID]);
  });

  it("replaces an older copy without a rescan and leaves other plugins alone", () => {
    const plugins = path.join(home, ".config", "omarchy", "plugins");
    fs.mkdirSync(path.join(plugins, BAR_PLUGIN_ID), { recursive: true });
    fs.writeFileSync(path.join(plugins, BAR_PLUGIN_ID, "Stale.qml"), "old");
    fs.mkdirSync(path.join(plugins, "someone.else"));
    const out = installBarPlugin({ home, source: repoPlugin, run, rescan });
    expect(out).toContain("Updated");
    expect(out).toContain("omarchy restart shell");
    expect(fs.existsSync(path.join(plugins, BAR_PLUGIN_ID, "Stale.qml"))).toBe(false);
    expect(fs.existsSync(path.join(plugins, "someone.else"))).toBe(true);
    expect(rescans).toBe(0);
  });

  it("keeps the installed copy when the new one fails validation", () => {
    const plugins = path.join(home, ".config", "omarchy", "plugins");
    fs.mkdirSync(path.join(plugins, BAR_PLUGIN_ID), { recursive: true });
    fs.writeFileSync(path.join(plugins, BAR_PLUGIN_ID, "Panel.qml"), "installed");
    const failing = (args: string[]) => {
      if (args[1] === "validate") throw new Error("invalid");
    };
    expect(() => installBarPlugin({ home, source: repoPlugin, run: failing, rescan })).toThrow("invalid");
    expect(fs.readFileSync(path.join(plugins, BAR_PLUGIN_ID, "Panel.qml"), "utf8")).toBe("installed");
    expect(fs.readdirSync(plugins)).toEqual([BAR_PLUGIN_ID]);
  });

  it("refuses to copy a symlink", () => {
    const source = path.join(home, "src");
    fs.cpSync(repoPlugin, source, { recursive: true });
    fs.symlinkSync("/etc/passwd", path.join(source, "link"));
    expect(() => installBarPlugin({ home, source, run, rescan })).toThrow("symlink");
    expect(calls).toEqual([]);
  });

  it("uninstalls only its own folder", () => {
    installBarPlugin({ home, source: repoPlugin, run, rescan });
    calls = [];
    expect(uninstallBarPlugin({ home, run })).toContain("Removed");
    expect(calls).toEqual([["plugin", "disable", BAR_PLUGIN_ID]]);
    expect(fs.existsSync(path.join(home, ".config", "omarchy", "plugins", BAR_PLUGIN_ID))).toBe(false);
    expect(uninstallBarPlugin({ home, run })).toContain("not installed");
  });
});
