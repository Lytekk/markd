import { Editor } from "@tiptap/core";
import { describe, expect, it } from "vitest";
import { getExtensions } from "./editor-extensions";
import { appShortcut, formatChords, keyboardRows, keyLabel } from "./keyboard-shortcuts";
import { sourceShortcut } from "./source-commands";

describe("shortcut reference", () => {
  it("labels physical modifiers separately from platform editing commands", () => {
    const win = keyboardRows(false);
    const mac = keyboardRows(true);
    const keys = (rows: typeof win, action: string) => rows.find(row => row.action === action)?.keys;
    expect(keys(win, "Save As")).toEqual(["Ctrl+Shift+S"]);
    expect(keys(mac, "Save As")).toEqual(["Cmd+Shift+S"]);
    expect(keys(mac, "Heading 4")).toEqual(["Cmd+Option+4"]);
    expect(keys(mac, "Show Outline")).toEqual(["Option+2"]);
    expect(keys(mac, "Previous tab")).toEqual(["Ctrl+Shift+Tab"]);
    expect(keys(mac, "Show formatting hints")).toEqual(["Hold Ctrl"]);
    expect(keys(mac, "Redo")).toEqual(["Cmd+Shift+Z", "Cmd+Y"]);
    expect(keys(win, "Next match")).toEqual(["F3"]);
    expect(win.flatMap(r => r.keys)).not.toContain("Ctrl+P");
    for (const rows of [win, mac]) {
      const scopedKeys = rows.flatMap(r => r.keys.map(k => r.where + " " + k));
      expect(new Set(scopedKeys).size).toBe(scopedKeys.length);
    }
  });

  it("keeps editor and IME keys out of the app dispatcher", () => {
    const event = (key: string, extras: KeyboardEventInit = {}) =>
      new KeyboardEvent("keydown", { ctrlKey: true, key, ...extras });
    expect(appShortcut(event("e"))).toBeNull();
    expect(appShortcut(event("p"))).toBeNull();
    expect(appShortcut(event("E", { shiftKey: true }))).toBe("switchTab");
    expect(appShortcut(event("S", { ctrlKey: false, metaKey: true, shiftKey: true }))).toBe("saveAs");
    expect(appShortcut(event(" ", { isComposing: true }))).toBeNull();
    expect(appShortcut(event("0", { altKey: true }))).toBeNull();
    expect(appShortcut(event("+", { shiftKey: true }))).toBe("zoomIn");
    expect(appShortcut(event("F3"))).toBe("findSelection");
    expect(appShortcut(event("F3", { ctrlKey: false, shiftKey: true }))).toBe("previous");
    expect(appShortcut(event("2", { ctrlKey: false, altKey: true }))).toBe("outline");
    expect(appShortcut(event("Tab", { metaKey: true, ctrlKey: false }))).toBe("nextTab");
  });

  const rich: Record<string, string> = {
    Bold: "bold", Italic: "italic", Strikethrough: "strike", Code: "code",
    Blockquote: "blockquote", "Ordered List": "orderedList", "Bullet List": "bulletList",
    "Task List": "taskList", "Code Block": "codeBlock",
  };

  it.each(Object.entries(formatChords))("runs the listed %s chord in Source and the installed Rich keymap", (action, chord) => {
    const label = keyLabel(chord, false);
    const last = label.slice(-1);
    const shiftKey = label.includes("Shift+");
    const shifted: Record<string, string> = { "7": "&", "8": "*", "9": "(" };
    const event = new KeyboardEvent("keydown", {
      ctrlKey: true, shiftKey, altKey: label.includes("Alt+"),
      key: shiftKey ? shifted[last] ?? last : last.toLowerCase(),
      code: (/\d/.test(last) ? "Digit" : "Key") + last,
      keyCode: last.charCodeAt(0), bubbles: true, cancelable: true,
    });
    expect(appShortcut(event)).toBeNull();
    expect(sourceShortcut(event)).toBe(action);
    const editor = new Editor({
      extensions: getExtensions({ getFileDir: () => "", editingBridge: {
        travel: () => false, isSource: () => false,
      } }),
      content: "<p>sample</p>",
    });
    try {
      editor.commands.selectAll();
      editor.view.dom.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
      const heading = action.startsWith("Heading ");
      expect(heading ? editor.isActive("heading", { level: Number(last) }) : editor.isActive(rich[action]!)).toBe(true);
    } finally {
      editor.destroy();
    }
  });
});
