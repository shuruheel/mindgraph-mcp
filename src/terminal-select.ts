import { emitKeypressEvents } from "node:readline";

/**
 * A checkbox list for a person at a terminal: arrows or j/k move, Space
 * toggles, `a` toggles all, Enter confirms, Esc or q closes.
 *
 * Returns the checked indexes in list order, or undefined when closed. The
 * caller checks that both streams are terminals; anything else uses a typed
 * answer instead.
 */
export interface CheckboxItem {
  label: string;
  hint?: string;
  checked?: boolean;
}

export interface KeyInput extends NodeJS.ReadableStream {
  isTTY?: boolean;
  setRawMode?: (mode: boolean) => unknown;
}

type Key = { name?: string; ctrl?: boolean; sequence?: string };

export function canCheckbox(stdin: { isTTY?: boolean; setRawMode?: unknown }, stdout: { isTTY?: boolean }): boolean {
  return Boolean(stdin.isTTY && stdout.isTTY && typeof stdin.setRawMode === "function");
}

export function checkboxPrompt(
  stdin: KeyInput,
  stdout: NodeJS.WritableStream,
  question: string,
  items: CheckboxItem[],
  footer = "Space selects, Enter confirms, Esc closes.",
): Promise<number[] | undefined> {
  const checked = items.map(item => item.checked === true);
  let cursor = 0;
  // The list is drawn on the terminal's alternate screen and repainted whole,
  // so a resize or a wrapped line never leaves rows behind, whatever the
  // terminal does when it rewraps. The answer is printed on the normal screen.
  const draw = () => {
    const lines = [
      question,
      "",
      ...items.map((item, i) =>
        `${i === cursor ? "\x1b[1m›" : " "} ${checked[i] ? "[x]" : "[ ]"} ${item.label}\x1b[0m${item.hint ? `\x1b[2m  ${item.hint}\x1b[0m` : ""}`),
      "",
      `\x1b[2m${footer}\x1b[0m`,
    ];
    stdout.write(`\x1b[H\x1b[2J${lines.join("\r\n")}`);
  };
  return new Promise(resolve => {
    emitKeypressEvents(stdin);
    stdin.setRawMode?.(true);
    stdin.resume();
    const restore = () => stdout.write("\x1b[?25h\x1b[?1049l");
    stdout.write("\x1b[?1049h\x1b[?25l");
    const onResize = () => draw();
    // Leave the alternate screen even if the process ends while it is open.
    process.once("exit", restore);
    const finish = (result: number[] | undefined) => {
      stdin.off("keypress", onKey);
      stdout.off("resize", onResize);
      process.off("exit", restore);
      stdin.setRawMode?.(false);
      stdin.pause();
      restore();
      stdout.write(`${question} ${result === undefined ? "closed" : result.map(i => items[i].label).join(", ") || "none"}\n`);
      resolve(result);
    };
    const onKey = (_text: string | undefined, key: Key = {}) => {
      if (key.name === "return" || key.name === "enter") return finish(checked.flatMap((on, i) => (on ? [i] : [])));
      if (key.name === "escape" || key.name === "q" || (key.ctrl && (key.name === "c" || key.name === "d"))) return finish(undefined);
      if (key.name === "up" || key.name === "k") cursor = (cursor + items.length - 1) % items.length;
      else if (key.name === "down" || key.name === "j" || key.name === "tab") cursor = (cursor + 1) % items.length;
      else if (key.name === "space") checked[cursor] = !checked[cursor];
      else if (key.name === "a") checked.fill(!checked.every(Boolean));
      else return;
      draw();
    };
    stdin.on("keypress", onKey);
    stdout.on("resize", onResize);
    draw();
  });
}
