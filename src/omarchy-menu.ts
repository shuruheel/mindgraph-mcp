import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { findNodeAtLocation, parseTree, type ParseError } from "jsonc-parser";

type MenuRow = { icon?: string; label: string; action?: string };

// The rows live in Go › Trigger, beside Omarchy's other quick actions. Apps
// cannot hold them: choosing Apps opens the dock's app grid, so rows under it
// are only found by search. 0.38.2 and earlier put the submenu at the root.
const PARENT = "trigger.mindgraph";
const ROOT_PARENT = "mindgraph";
// The bar widget's glyph (nf-md-brain), so the menu and the bar match.
const ICON = "\u{F09D1}";
// Nerd Font Material Design glyphs, one per action, as Omarchy's own rows have.
const ACTION_ICONS: Record<string, string> = {
  dashboard: "\u{F056E}", // md-view_dashboard
  remember: "\u{F039C}", // md-note_plus
  recall: "\u{F0349}", // md-magnify
  resume: "\u{F040C}", // md-play_circle
  private: "\u{F0250}", // md-folder_lock
  setup: "\u{F0493}", // md-cog
  connect: "\u{F0342}", // md-login
};

const defaultRows: Record<string, MenuRow> = {
  mindgraph: { label: "MindGraph" },
  "mindgraph.remember": { label: "Remember this", action: "omarchy-launch-tui mindgraph-mcp desktop remember --from-menu" },
  "mindgraph.recall": { label: "Recall", action: "omarchy-launch-tui mindgraph-mcp desktop recall --from-menu" },
  "mindgraph.setup": { label: "Set up MindGraph", action: "omarchy-launch-tui mindgraph-mcp desktop setup --from-menu" },
  "mindgraph.resume": { label: "Resume project", action: "omarchy-launch-tui mindgraph-mcp desktop resume --from-menu" },
};

const signedOutRows: Record<string, MenuRow> = {
  mindgraph: { label: "MindGraph" },
  "mindgraph.connect": { label: "Connect", action: "omarchy-launch-tui mindgraph-mcp desktop setup --from-menu" },
};

const connectedRows: Record<string, MenuRow> = {
  mindgraph: { label: "MindGraph" },
  "mindgraph.dashboard": { label: "Dashboard", action: "mindgraph-mcp desktop dashboard" },
  "mindgraph.remember": { label: "Save a note", action: "omarchy-launch-tui mindgraph-mcp desktop remember --from-menu" },
  "mindgraph.recall": { label: "Search memory", action: "omarchy-launch-tui mindgraph-mcp desktop recall --from-menu" },
  "mindgraph.resume": { label: "Continue next task", action: "omarchy-launch-tui mindgraph-mcp desktop resume --from-menu" },
  "mindgraph.private": { label: "Private folders", action: "omarchy-launch-tui mindgraph-mcp desktop private --from-menu" },
  "mindgraph.setup": { label: "Settings", action: "omarchy-launch-tui mindgraph-mcp desktop setup --from-menu" },
};

// Rows installed by 0.35.0 and earlier; kept so an upgrade replaces that block.
// Its "Exclusions" row ran `desktop exclude` with no folder, which excluded
// whatever folder the terminal opened in.
const previousConnectedRows: Record<string, MenuRow> = {
  mindgraph: { label: "MindGraph" },
  "mindgraph.dashboard": { label: "Dashboard", action: "mindgraph-mcp desktop dashboard" },
  "mindgraph.resume": { label: "Resume work", action: "omarchy-launch-tui mindgraph-mcp desktop resume --from-menu" },
  "mindgraph.remember": { label: "Remember this", action: "omarchy-launch-tui mindgraph-mcp desktop remember --from-menu" },
  "mindgraph.recall": { label: "Recall", action: "omarchy-launch-tui mindgraph-mcp desktop recall --from-menu" },
  "mindgraph.widgets": { label: "Desktop widgets", action: "omarchy-launch-tui mindgraph-mcp desktop widgets --from-menu" },
  "mindgraph.exclude": { label: "Exclusions", action: "omarchy-launch-tui mindgraph-mcp desktop exclude --from-menu" },
  "mindgraph.disconnect": { label: "Disconnect", action: "omarchy-launch-tui mindgraph-mcp desktop disconnect --from-menu" },
};

/** The same rows under the Trigger submenu, each with its icon. The root
 * rows stay as earlier versions wrote them, so those blocks are still found. */
function underTrigger(rows: Record<string, MenuRow>): Record<string, MenuRow> {
  return Object.fromEntries(Object.entries(rows).map(([id, row]) => {
    if (id === ROOT_PARENT) return [PARENT, { icon: ICON, ...row }];
    const action = id.slice(ROOT_PARENT.length + 1);
    const icon = ACTION_ICONS[action];
    return [`${PARENT}.${action}`, icon ? { icon, ...row } : row];
  }));
}

const ALL_OWNED_IDS = new Set(
  [defaultRows, signedOutRows, connectedRows, previousConnectedRows]
    .flatMap(rows => [...Object.keys(rows), ...Object.keys(underTrigger(rows))]),
);

// Omarchy strips whole-line comments and accepts trailing commas. Keeping a
// recognizable block lets uninstall preserve every byte of neighboring entries.
const marker = "// MindGraph desktop menu";

function formatBlock(rows: Record<string, MenuRow>, includeParent: boolean, parent: string): string {
  const entries = Object.entries(rows).filter(([id]) => includeParent || id !== parent);
  return [
    "", "  " + marker,
    ...entries.map(([id, row]) => `  "${id}": ${JSON.stringify(row)},`),
    "  // End MindGraph desktop menu", "",
  ].join("\n");
}

function legacyDefaultRows(): Record<string, MenuRow> {
  return Object.fromEntries(Object.entries(defaultRows).filter(([id]) => id !== "mindgraph.setup"));
}

/** The rows to install, still keyed under the root submenu. */
function targetRowsFor(options?: { connected?: boolean }): Record<string, MenuRow> {
  if (options?.connected === true) return connectedRows;
  if (options?.connected === false) return signedOutRows;
  return defaultRows;
}

function legacyConnectedRows(): Record<string, MenuRow> {
  const { "mindgraph.exclude": _omitted, ...legacy } = previousConnectedRows;
  return legacy;
}

type KnownBlock = { text: string; includeParent: boolean; parent: string; ids: string[] };

function knownBlocks(): KnownBlock[] {
  const rowSets = [defaultRows, legacyDefaultRows(), connectedRows, previousConnectedRows, legacyConnectedRows(), signedOutRows];
  const blocks: KnownBlock[] = [];
  for (const [parent, place] of [[PARENT, underTrigger], [ROOT_PARENT, (rows: Record<string, MenuRow>) => rows]] as const) {
    for (const base of rowSets) {
      const rows = place(base);
      for (const includeParent of [true, false]) {
        blocks.push({
          text: formatBlock(rows, includeParent, parent),
          includeParent,
          parent,
          ids: Object.keys(rows).filter(id => includeParent || id !== parent),
        });
      }
    }
  }
  return blocks;
}

/** A heading kept so the person's own rows under it still have a submenu. */
function keptParent(parent: string): string {
  const row = parent === PARENT ? { icon: ICON, label: "MindGraph" } : { label: "MindGraph" };
  return `\n  "${parent}": ${JSON.stringify(row)},\n`;
}

export function menuFile(configHome = path.join(os.homedir(), ".config")): string {
  return path.join(configHome, "omarchy/extensions/omarchy-menu.jsonc");
}

/** The menu holds a MindGraph block (any version, or an edited one). */
export function hasMenuBlock(configHome = path.join(os.homedir(), ".config")): boolean {
  try {
    return fs.readFileSync(menuFile(configHome), "utf8").includes(marker);
  } catch {
    return false;
  }
}

/** Install, update or remove the MindGraph block. The file is written only
 * when its content changes; `dryRun` reports what would change and writes
 * nothing. */
export function updateMenu(
  install: boolean,
  configHome = path.join(os.homedir(), ".config"),
  options?: { connected?: boolean; dryRun?: boolean },
): string {
  const menu = menuFile(configHome);
  if (!install && !fs.existsSync(menu)) return "Menu already removed.";
  if (!options?.dryRun) fs.mkdirSync(path.dirname(menu), { recursive: true });
  // Follow an existing dotfile symlink so a Stow-managed menu stays linked.
  const existing = fs.lstatSync(menu, { throwIfNoEntry: false });
  const target = existing ? fs.realpathSync(menu) : menu;
  const original = existing ? fs.readFileSync(target, "utf8") : "{}\n";
  const errors: ParseError[] = [];
  const tree = parseTree(original, errors, { allowTrailingComma: true });
  if (errors.length || tree?.type !== "object") throw new Error(`Invalid JSONC object in ${menu}`);
  const items = findNodeAtLocation(tree, ["items"]);
  const parent = items?.type === "object" ? items : tree;
  const ids = (parent.children ?? []).map(property => String(property.children?.[0].value));
  const baseRows = targetRowsFor(options);
  let next = original;
  const matched = knownBlocks().find(candidate => original.includes(candidate.text));
  if (matched) {
    // The person's own rows under the submenu (not ones MindGraph wrote).
    const customChild = ids.some(id => id.startsWith(matched.parent + ".") && !ALL_OWNED_IDS.has(id));
    if (install) {
      // A root submenu MindGraph wrote moves to Trigger. Rows placed in a
      // submenu the person made themselves stay in it.
      const parentId = matched.includeParent ? PARENT : matched.parent;
      const targetRows = parentId === PARENT ? underTrigger(baseRows) : baseRows;
      const desired = formatBlock(targetRows, matched.includeParent, parentId);
      if (matched.text !== desired) {
        const previousOwned = new Set(matched.ids);
        const newIds = Object.keys(targetRows).filter(id => (matched.includeParent || id !== parentId) && !previousOwned.has(id));
        const collision = newIds.find(id => ids.includes(id));
        if (collision) throw new Error(`Menu entry ${collision} already exists.`);
        // Rows the person added under the old root submenu keep a heading.
        const kept = matched.parent !== parentId && customChild ? keptParent(matched.parent) : "";
        next = original.replace(matched.text, desired + kept);
      }
    } else {
      // A custom child still needs its submenu after our actions are removed.
      next = original.replace(matched.text, matched.includeParent && customChild ? keptParent(matched.parent) : "");
    }
  } else if (original.includes(marker)) {
    throw new Error(`The MindGraph menu block in ${menu} was edited. Review or remove that block manually.`);
  } else if (install) {
    const targetRows = underTrigger(baseRows);
    const submenu = findNodeAtLocation(parent, [PARENT]);
    const useExistingParent = submenu?.type === "object" &&
      !["action", "target", "provider"].some(field => findNodeAtLocation(submenu, [field]));
    const collision = ids.find(id => Object.hasOwn(targetRows, id) && !(id === PARENT && useExistingParent));
    if (collision) throw new Error(`Menu entry ${collision} already exists in ${menu}.`);
    const afterBrace = parent.offset + 1;
    next = original.slice(0, afterBrace) + formatBlock(targetRows, !useExistingParent, PARENT) + original.slice(afterBrace);
  }
  if (next === original) return install ? "Menu already installed." : "Menu already removed.";
  if (options?.dryRun) return `Would ${install ? "update" : "remove"} MindGraph entries in ${menu}.`;
  const temp = `${target}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, next, { flag: "wx", mode: existing ? fs.statSync(target).mode & 0o777 : 0o600 });
    if (existing) {
      if (fs.readFileSync(target, "utf8") !== original) throw new Error("Menu changed during installation. Try again.");
      fs.renameSync(temp, target);
    } else {
      fs.linkSync(temp, target);
    }
  } finally {
    fs.rmSync(temp, { force: true });
  }
  return `${install ? "Installed" : "Removed"} MindGraph entries in ${menu}.`;
}
