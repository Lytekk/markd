import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Profiler } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EventCallback } from "@tauri-apps/api/event";
import type { Editor } from "@tiptap/core";
import type { DiskVersion } from "@/lib/file-system";
import * as dirtyCheck from "@/lib/dirty-check";
import { App } from "./App";

// Exercise the actual app, tab hooks, dialogs, search, history and Markdown
// adapters. Only the native transport and browser layout are simulated here.
const A = "C:\\fixtures\\a.md";
const B = "C:\\fixtures\\b.md";
const C = "C:\\fixtures\\c.md";
const disk = new Map<string, string>();
const writes: { path: string; content: string; expected: DiskVersion }[] = [];
let picker: string | null;
let beforeRead: ((path: string) => Promise<void> | undefined) | undefined;
let onOpenFile: EventCallback<string> | undefined;
let onDiskEvent: EventCallback<string> | undefined;
let afterWrite: (() => Promise<void>) | undefined;
let beforeWrite: (() => Promise<void>) | undefined;
let beforePicker: (() => Promise<void>) | undefined;
let updateIpc: ((action: string) => unknown) | undefined;
let rename: ((from: string, to: string) => Promise<void>) | undefined;
let folder: string | undefined;
let opened: string;
let ready: boolean;
let launch: { name: string; path: string; content: string } | null;
const reads: string[] = [];

function pending() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { release, promise };
}

beforeEach(() => {
  localStorage.clear();
  disk.clear();
  writes.length = 0;
  beforeRead = undefined;
  onOpenFile = undefined;
  onDiskEvent = undefined;
  beforeWrite = afterWrite = beforePicker = undefined;
  updateIpc = undefined;
  rename = folder = undefined;
  const callbacks: EventCallback<string>[] = [];
  picker = null;
  ready = false;
  launch = null;
  reads.length = 0;
  opened = A;
  // jsdom has no layout. PM scrolls to the restored selection on tab changes.
  const rect = new DOMRect();
  Range.prototype.getClientRects = () => [rect] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = () => rect;
  Element.prototype.scrollIntoView = () => {};
  Element.prototype.scrollTo = () => {};
  vi.stubGlobal("scrollBy", () => {});
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} unobserve() {} });
  vi.stubGlobal("__TAURI_EVENT_PLUGIN_INTERNALS__", { unregisterListener() {} });
  vi.stubGlobal("__TAURI_INTERNALS__", {
    metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main", windowLabel: "main" } },
    transformCallback: (fn: EventCallback<string>) => callbacks.push(fn),
    unregisterCallback() {},
    convertFileSrc: (path: string) => "data:," + path,
    async invoke(cmd: string, args: ((typeof writes)[number] & { from: string; to: string }) | { event: string; handler: number }) {
      if (cmd.startsWith("plugin:updater|")) return updateIpc?.(cmd.split("|")[1]!);
      if (args && "event" in args) {
        if (cmd === "plugin:event|listen" && args.event === "open-file-in-tab") {
          onOpenFile = callbacks[args.handler - 1];
        }
        if (cmd === "plugin:event|listen" && args.event === "file-changed-on-disk") {
          onDiskEvent = callbacks[args.handler - 1];
        }
        return args.handler;
      }
      switch (cmd) {
        case "plugin:window|inner_size": return { width: 1280, height: 800 };
        case "plugin:window|scale_factor": return 1;
        case "plugin:dialog|open": return opened;
        case "read_dir": return folder && args.path === "C:\\fixtures"
          ? [{ name: folder, path: args.path + "\\" + folder, is_directory: true }] : [];
        case "rename_path": return rename!(args.from, args.to);
        case "plugin:dialog|save":
          await beforePicker?.();
          return picker;
        case "get_opened_file": return launch;
        case "take_pending_opens": ready = true; return [];
        case "watch_file": reads.push("watch " + args.path); return;
        case "read_file":
          reads.push(args.path);
          if (beforeRead) await beforeRead(args.path);
          if (!disk.has(args.path)) throw new Error("missing");
          return disk.get(args.path);
        case "path_exists": return disk.has(args.path);
        case "save_target":
          return { path: args.path, expected: disk.has(args.path)
            ? { kind: "existing", content: disk.get(args.path) } : { kind: "missing" } };
        case "write_file": {
          writes.push(args);
          await beforeWrite?.();
          const { path, content, expected } = args;
          if (expected.kind === "existing" ? disk.get(path) !== expected.content : disk.has(path)) {
            throw new Error("MARKD_DISK_CONFLICT");
          }
          disk.set(path, content);
          if (afterWrite) await afterWrite();
          return;
        }
        default: return null;
      }
    },
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function key(key: string, shiftKey = false) {
  await act(async () => { fireEvent.keyDown(source() ?? window, { key, ctrlKey: true, shiftKey }); });
}

const tabs = () => Array.from(document.querySelectorAll<HTMLElement>(".markd-tab"));
const source = () => document.querySelector<HTMLTextAreaElement>(".markd-source-textarea")!;
const active = () => document.querySelector<HTMLElement>(".markd-tab.active")!;
const editor = () => (document.querySelector("#write") as HTMLElement & { editor: Editor }).editor;
const type = (value: string) => fireEvent.change(source(), { target: { value } });

async function open(path: string) {
  opened = path;
  await key("o");
  await waitFor(() => expect(active().title).toBe(path));
}

async function start(markdown: string) {
  disk.set(A, markdown);
  render(<App />);
  await waitFor(() => expect(ready).toBe(true));
  await open(A);
  await key("/");
  expect(source().value).toBe(markdown.replace(/\r\n?/g, "\n"));
}

it("never commits the departing Source text under a newly opened file's name", async () => {
  disk.set(A, "draft A");
  disk.set(B, "draft B");
  const displayed: string[] = [];
  render(<Profiler id="source" onRender={() => {
    if (active()?.title === B && source()) displayed.push(source().value);
  }}><App /></Profiler>);
  await waitFor(() => expect(ready).toBe(true));
  await open(A);
  await key("/");
  expect(source().value).toBe("draft A");
  await open(B);
  expect(source().value).toBe("draft B");
  expect(new Set(displayed)).toEqual(new Set(["draft B"]));
});

it("reuses the loaded baseline on the first edit but reparses a new Source save", async () => {
  await start("# Original");
  const parse = vi.spyOn(dirtyCheck, "parseSavedDoc");
  try {
    type("# New");
    expect(active()).toHaveClass("dirty");
    expect(parse).not.toHaveBeenCalled();
    await key("s");
    expect(disk.get(A)).toBe("# New");
    expect(parse).toHaveBeenCalledWith(expect.anything(), "# New");
    parse.mockClear();
    type("# Original");
    expect(active()).toHaveClass("dirty");
    expect(parse).not.toHaveBeenCalled();
    await key("z");
    expect(source().value).toBe("# New");
    expect(active()).not.toHaveClass("dirty");
    await key("/");
    expect(editor().getText()).toBe("New");
    // Rendering the new Source text maps its selection through the parser.
    // Measure the subsequent edit independently of that required conversion.
    parse.mockClear();
    await act(async () => { editor().commands.insertContent("!"); });
    expect(active()).toHaveClass("dirty");
    expect(parse).not.toHaveBeenCalled();
    await act(async () => { editor().commands.undo(); });
    await waitFor(() => expect(active()).not.toHaveClass("dirty"));
    expect(editor().getText()).toBe("New");
  } finally {
    parse.mockRestore();
  }
});

async function click(label: string) {
  const button = await screen.findByRole("button", { name: label });
  await act(async () => { fireEvent.click(button); });
}

describe("updater exit protection", () => {
  async function chooseInstall(download?: Promise<number>, install?: () => void) {
    const calls: string[] = [];
    updateIpc = action => {
      calls.push(action);
      if (action === "check") return { rid: 20, version: "99.0.0" };
      if (action === "download") return download ?? 21;
      if (action === "install") return install?.();
    };
    fireEvent.click(screen.getByText("Help"));
    fireEvent.click(screen.getByText("Check for Updates…"));
    const installButton = await screen.findByText("Install Now");
    await act(async () => { fireEvent.click(installButton); });
    return calls;
  }

  it.each(["active", "background"])("does not exit over an unsaved %s draft", async owner => {
    await start("disk");
    type("local draft");
    if (owner === "background") {
      disk.set(B, "other");
      await open(B);
    }
    expect(await chooseInstall()).toEqual(["check"]);
    expect(screen.getByText("Update Postponed")).toBeInTheDocument();
    await click("OK");
    if (owner === "background") await key("Tab");
    expect(source().value).toBe("local draft");
    expect(disk.get(A)).toBe("disk");
    expect(writes).toHaveLength(0);
  });

  it("rechecks the actual tab set after a download", async () => {
    await start("disk");
    const gate = pending();
    const calls = await chooseInstall(gate.promise.then(() => 21));
    expect(calls).toEqual(["check", "download"]);
    await key("n");
    type("new untitled draft");
    await act(async () => gate.release());
    expect(screen.getByText("Update Postponed")).toBeInTheDocument();
    expect(calls).toEqual(["check", "download"]);
    await click("OK");
    expect(source().value).toBe("new untitled draft");
    expect(writes).toHaveLength(0);
  });

  it("waits for an HTML export started during an update download", async () => {
    await start("export this");
    const download = pending();
    const writing = pending();
    picker = "C:\\fixtures\\export.html";
    beforeWrite = () => writing.promise;
    const calls = await chooseInstall(download.promise.then(() => 21));
    fireEvent.click(screen.getByText("File"));
    fireEvent.click(screen.getByText("Export as HTML…"));
    await waitFor(() => expect(writes[0]?.path).toBe(picker));
    try {
      await act(async () => download.release());
      expect(calls).toEqual(["check", "download"]);
      expect(screen.getByText("Update Postponed")).toBeInTheDocument();
      await click("OK");
    } finally {
      await act(async () => writing.release());
    }
    expect(disk.get(picker)).toContain("export this");
    expect(await chooseInstall()).toEqual(["check", "download", "install"]);
  });

  it("blocks an in-flight write even after undo returns to the disk text", async () => {
    await start("disk");
    const gate = pending();
    beforeWrite = () => gate.promise;
    type("saving");
    await key("s");
    await waitFor(() => expect(writes).toHaveLength(1));
    await key("z");
    expect(active()).not.toHaveClass("dirty");
    try {
      expect(await chooseInstall()).toEqual(["check"]);
      expect(screen.getByText("Update Postponed")).toBeInTheDocument();
      await click("OK");
    } finally {
      await act(async () => gate.release());
    }
  });

  it("hands off a clean session and restores editing if installation fails", async () => {
    await start("disk");
    const root = document.querySelector<HTMLElement>(".markd-app")!;
    const gate = pending();
    const calls = await chooseInstall(undefined, async () => {
      await gate.promise;
      throw Error("installer unavailable");
    });
    expect(calls).toEqual(["check", "download", "install"]);
    expect(root.inert).toBe(true);
    await key("n");
    expect(tabs()).toHaveLength(1);
    await act(async () => gate.release());
    expect(await screen.findByText("Update Error")).toBeInTheDocument();
    await click("OK");
    expect(root.inert).toBe(false);
    type("still editing");
    expect(active()).toHaveClass("dirty");
  });
});

describe("application shortcuts with editor focus", () => {
  const richKey = async (key: string, keyCode: number, extra: KeyboardEventInit = {}) => {
    const view = editor().view;
    await act(async () => {
      view.focus();
      fireEvent.keyDown(view.dom, { key, keyCode, ctrlKey: true, ...extra });
    });
  };

  it.each(["Rich", "Source"])("returns focus and selection on Escape from every picker and search in %s", async mode => {
    await start("another");
    disk.set(B, "one cat two");
    await open(B);
    if (mode === "Rich") {
      await key("/");
      await waitFor(() => expect(editor().view.dom).toHaveFocus());
      act(() => { editor().commands.setTextSelection({ from: 5, to: 8 }); });
    } else {
      source().focus();
      source().setSelectionRange(4, 7);
    }
    const origin = mode === "Rich" ? editor().view.dom : source();
    for (const [chord, shift, placeholder] of [
      ["f", false, "Find..."],
      ["h", false, "Replace..."],
      ["p", true, "Type a command…"],
      ["e", true, "Search tabs by name…"],
      [" ", false, "Insert a snippet…"],
    ] as const) {
      fireEvent.keyDown(origin, { key: chord, ctrlKey: true, shiftKey: shift });
      const input = await screen.findByPlaceholderText(placeholder);
      if (chord === "h") input.focus();
      await waitFor(() => expect(input).toHaveFocus());
      fireEvent.keyDown(input, { key: "Escape" });
      expect(input).not.toBeInTheDocument();
      expect(origin).toHaveFocus();
      if (mode === "Rich") expect(editor().state.selection).toMatchObject({ from: 5, to: 8 });
      else expect([source().selectionStart, source().selectionEnd]).toEqual([4, 7]);
    }
    expect(active()).not.toHaveClass("dirty");
    expect(writes).toHaveLength(0);
  });

  it("returns to a focused search field when a picker is dismissed over it", async () => {
    await start("cat");
    await key("h");
    const replacement = screen.getByPlaceholderText("Replace...");
    replacement.focus();
    fireEvent.keyDown(replacement, { key: "p", ctrlKey: true, shiftKey: true });
    const input = await screen.findByPlaceholderText("Type a command…");
    await waitFor(() => expect(input).toHaveFocus());
    fireEvent.keyDown(input, { key: "Escape" });
    expect(replacement).toHaveFocus();
    fireEvent.keyDown(replacement, { key: "Escape" });
    expect(source()).toHaveFocus();
  });

  it("saves the Setext sibling move under its own tab and reopens with the same heading and body structure", async () => {
    await start("# Root\nA\n---\nfoo\n## B\nbar");
    disk.set(B, "# Other\n\nuntouched");
    await open(B);
    await key("Tab");
    await waitFor(() => expect(active().title).toBe(A));
    await key("/");
    const rows = () => Array.from(document.querySelectorAll<HTMLElement>(".markd-outline-item"));
    await waitFor(() => expect(rows()).toHaveLength(3));
    await act(async () => {
      rows()[2]!.focus();
      fireEvent.keyDown(document.activeElement!, { altKey: true, key: "ArrowUp" });
    });
    expect(rows()[1]).toHaveFocus();
    const target = editor().getJSON();
    expect(editor().view.dom.querySelectorAll("h2")[1]?.textContent).toBe("A");
    await key("s");
    await waitFor(() => expect(active()).not.toHaveClass("dirty"));
    expect(disk.get(A)).toContain("bar\n\nA\n---");
    await key("w");
    await open(A);
    expect(editor().getJSON()).toEqual(target);
    expect(disk.get(B)).toBe("# Other\n\nuntouched");
    expect(writes.map(w => w.path)).toEqual([A]);
  });

  it("keeps the palette focused when it opens before the mode switch frame", async () => {
    await start("alpha");
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) => frames.push(fn));
    await key("/");
    await key("p", true);
    const palette = screen.getByPlaceholderText("Type a command…");
    expect(palette).toHaveFocus();
    await act(async () => { frames.splice(0).forEach(fn => fn(performance.now())); });
    expect(palette).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(palette).not.toBeInTheDocument();
    expect(editor().view.dom).toHaveFocus();
    expect(active()).not.toHaveClass("dirty");
  });

  it("does not give a deferred Source undo focus over the snippet picker", async () => {
    await start("alpha");
    type("bravo");
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) => frames.push(fn));
    await key("z");
    await key(" ");
    const picker = screen.getByPlaceholderText("Insert a snippet…");
    await act(async () => { frames.splice(0).forEach(fn => fn(performance.now())); });
    expect(picker).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(source()).toHaveFocus();
    expect(source().value).toBe("alpha");
  });

  it("uses the new tab's selection after canceling a previous Source snippet", async () => {
    await start("alpha");
    source().setSelectionRange(0, 5);
    await key(" ");
    fireEvent.keyDown(screen.getByPlaceholderText("Insert a snippet…"), { key: "Escape" });
    disk.set(B, "BRAVO tail");
    await open(B);
    source().focus();
    source().setSelectionRange(10, 10);
    await key("p", true);
    const commands = screen.getByPlaceholderText("Type a command…");
    fireEvent.change(commands, { target: { value: "insert snippet" } });
    fireEvent.keyDown(commands, { key: "Enter" });
    const picker = screen.getByPlaceholderText("Insert a snippet…");
    fireEvent.change(picker, { target: { value: "h1" } });
    fireEvent.keyDown(picker, { key: "Enter" });
    await key("s");
    await waitFor(() => expect(disk.get(B)).toBe("BRAVO tail# "));
    expect(disk.get(A)).toBe("alpha");
  });

  it.each(["Rich", "Source"])("invalidates an open %s snippet on a native tab switch", async mode => {
    await start("original");
    if (mode === "Rich") await key("/");
    await key(" ");
    const picker = screen.getByPlaceholderText("Insert a snippet…");
    disk.set(B, "new file");
    await act(async () => { onOpenFile?.({ event: "open-file-in-tab", id: 2, payload: B }); });
    await waitFor(() => expect(active().title).toBe(B));
    expect(picker).not.toBeInTheDocument();
    if (mode === "Rich") await key("/");
    expect(source().value).toBe("new file");
    expect(active()).not.toHaveClass("dirty");
    expect(writes).toHaveLength(0);
  });

  it.each(["Rich", "Source"])("closes immediately after undo to disk in %s without a stale dirty prompt", async mode => {
    await start("cat");
    if (mode === "Rich") {
      await key("/");
      act(() => { editor().view.dispatch(editor().state.tr.insertText("x", 4)); });
    } else type("catx");
    expect(active()).toHaveClass("dirty");
    const surface = mode === "Rich" ? editor().view.dom : source();
    // Send both events before a React effect or the Rich revert debounce can run.
    await act(async () => {
      fireEvent.keyDown(surface, { key: "z", keyCode: 90, ctrlKey: true });
      fireEvent.keyDown(surface, { key: "w", keyCode: 87, ctrlKey: true });
    });
    expect(screen.queryByText("Unsaved Changes")).toBeNull();
    // A single, new Untitled buffer has no tab strip.
    expect(tabs().some(tab => tab.title === A)).toBe(false);
    expect(mode === "Rich" ? editor().getText() : source().value).toBe("");
    expect(writes).toHaveLength(0);
    await open(A);
    if (mode === "Rich") await key("/");
    expect(source().value).toBe("cat");
  });

  it("protects a still-dirty Rich history target even when only link spelling differs", async () => {
    const original = '[cat](https://example.com "one")';
    const changed = '[cat](https://example.com "two")';
    await start(original);
    type(changed);
    await key("/");
    act(() => { editor().view.dispatch(editor().state.tr.insertText("!", 4)); });
    await act(async () => {
      editor().commands.undo();
      fireEvent.keyDown(window, { key: "w", ctrlKey: true });
    });
    expect(screen.getByText("Unsaved Changes")).toBeInTheDocument();
    await click("Cancel");
    await key("/");
    expect(source().value).toBe(changed);
    expect(disk.get(A)).toBe(original);
    expect(writes).toHaveLength(0);
  });

  it("cycles tabs from Source without replacing either selection with spaces", async () => {
    await start("first");
    disk.set(B, "second");
    await open(B);
    source().select();
    await key("Tab");
    expect(active().title).toBe(A);
    source().select();
    await key("Tab", true);
    expect(active().title).toBe(B);
    expect(source().value).toBe("second");
    expect(tabs().some(tab => tab.classList.contains("dirty"))).toBe(false);
    await key("s");
    await key("w");
    expect(source().value).toBe("first");
    await open(B);
    expect(source().value).toBe("second");
    expect(writes).toHaveLength(0);
    source().setSelectionRange(0, 0);
    fireEvent.keyDown(source(), { key: "Tab" });
    expect(source().value).toBe("  second");
  });

  it("saves the unformatted selection under a new name with Ctrl+Shift+S", async () => {
    await start("select me");
    await key("/");
    await act(async () => { editor().commands.selectAll(); });
    picker = B;
    await richKey("S", 83, { shiftKey: true });
    await waitFor(() => expect(active().title).toBe(B));
    expect(disk.get(B)).toBe("select me");
    expect(disk.get(A)).toBe("select me");
    await key("w");
    await open(B);
    await key("/");
    expect(source().value).toBe("select me");
  });

  it("keeps the tab switcher separate from Rich inline code", async () => {
    await start("first");
    disk.set(B, "second");
    await open(B);
    await key("/");
    await act(async () => { editor().commands.selectAll(); });
    await richKey("e", 69, { shiftKey: true });
    const dialog = await screen.findByRole("dialog");
    expect(editor().getHTML()).toBe("<p>second</p>");
    expect(active()).not.toHaveClass("dirty");
    fireEvent.keyDown(dialog, { key: "Escape" });
    await richKey("e", 69);
    expect(editor().getHTML()).toBe("<p><code>second</code></p>");
  });

  it("keeps Rich paragraph formatting separate from zoom reset", async () => {
    await start("# Title");
    await key("/");
    await key("=");
    const zoom = localStorage.getItem("markd-zoom");
    expect(zoom).toBe("110");
    await richKey("0", 48, { altKey: true });
    expect(editor().getHTML()).toBe("<p>Title</p>");
    expect(localStorage.getItem("markd-zoom")).toBe(zoom);
    await key("0");
    expect(localStorage.getItem("markd-zoom")).toBe("100");
  });

  it("keeps app shortcuts out of the command palette until Escape", async () => {
    await start("unchanged");
    source().focus();
    await key("p", true);
    const input = await screen.findByPlaceholderText("Type a command…");
    await waitFor(() => expect(input).toHaveFocus());
    fireEvent.keyDown(input, { key: "P", ctrlKey: true, shiftKey: true });
    fireEvent.keyDown(input, { key: "n", ctrlKey: true });
    expect(input).toHaveFocus();
    expect(tabs()).toHaveLength(1);
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(active()).not.toHaveClass("dirty");
  });

  it("finds the shortcut table from Source and restores the caret without leaking shortcuts", async () => {
    await start("alpha beta");
    source().focus();
    source().setSelectionRange(1, 4);
    await key("p", true);
    const palette = await screen.findByPlaceholderText("Type a command…");
    await waitFor(() => expect(palette).toHaveFocus());
    fireEvent.change(palette, { target: { value: "hotkeys" } });
    fireEvent.keyDown(palette, { key: "Enter" });
    const filter = await screen.findByRole("textbox", { name: "Filter shortcuts" });
    expect(filter).toHaveFocus();
    fireEvent.keyDown(filter, { key: "/", ctrlKey: true });
    fireEvent.keyDown(window, { key: "n", ctrlKey: true });
    fireEvent.keyDown(filter, { key: "Escape" });
    expect(source()).toHaveFocus();
    expect([source().selectionStart, source().selectionEnd]).toEqual([1, 4]);
    expect(tabs()).toHaveLength(1);
    expect(active()).not.toHaveClass("dirty");
    expect(source().value).toBe("alpha beta");
  });

  it("does not treat a Meta+Alt heading shortcut as a sidebar key", async () => {
    await start("alpha");
    fireEvent.keyDown(window, { key: "2", altKey: true });
    source().select();
    fireEvent.keyDown(source(), { key: "1", altKey: true, metaKey: true });
    expect(source().value).toBe("# alpha");
    expect(document.querySelector(".markd-sidebar-tab.active")).toHaveTextContent("Outline");
  });

  it.each(["Rich", "Source"])("navigates matches from a Replace field without editing in %s", async mode => {
    await start("alpha beta alpha");
    if (mode === "Rich") await key("/");
    await key("h");
    const find = screen.getByPlaceholderText("Find...");
    const replacement = screen.getByPlaceholderText("Replace...");
    fireEvent.change(find, { target: { value: "alpha" } });
    fireEvent.change(replacement, { target: { value: "another" } });
    await screen.findByText("1 of 2");
    fireEvent.keyDown(replacement, { key: "Enter" });
    await screen.findByText("2 of 2");
    fireEvent.keyDown(replacement, { key: "Enter", shiftKey: true });
    await screen.findByText("1 of 2");
    fireEvent.keyDown(replacement, { key: "Escape" });
    expect(screen.queryByRole("search")).toBeNull();
    fireEvent.keyDown(window, { key: "F3" });
    await waitFor(() => expect(document.querySelector(".markd-search-current")).toHaveTextContent("alpha"));
    expect(active()).not.toHaveClass("dirty");
    expect(writes).toHaveLength(0);
  });
});

describe("document ownership through the application", () => {
  it("restores a deliberately emptied neighbor, including undo, then saves and reopens zero bytes", async () => {
    await start("original");
    type("");
    disk.set(B, "second");
    await open(B);
    await key("w");
    expect(active().title).toBe(A);
    expect(active()).toHaveClass("dirty");
    expect(source().value).toBe("");
    await key("z");
    expect(source().value).toBe("original");
    type("");
    await key("s");
    expect(disk.get(A)).toBe("");
    await key("w");
    await open(A);
    expect(source().value).toBe("");
    expect(active()).not.toHaveClass("dirty");
  });

  it.each(["save", "save as", "save all"])("retains the draft and explains an unsafe WSL replacement on %s", async kind => {
    await start("original");
    type("draft");
    beforeWrite = async () => { throw new Error("MARKD_WSL_PERMISSIONS"); };
    if (kind === "save all") {
      disk.set(B, "other");
      await open(B);
      await key("w", true);
      await click("Save All");
    } else {
      picker = A;
      await key("s", kind === "save as");
    }
    expect(await screen.findByText(/preserve WSL file permissions/)).toBeInTheDocument();
    expect(tabs()[0]).toHaveClass("dirty");
    expect(disk.get(A)).toBe("original");
    await click("OK");
  });

  it("blocks Save All against changed disk contents and keeps both the original and the edit", async () => {
    await start("original");
    type("original!");
    disk.set(B, "second");
    await open(B);
    disk.set(A, "outside");
    await key("w", true);
    await click("Save All");
    expect(await screen.findByText(/file on disk changed/)).toBeInTheDocument();
    expect(disk.get(A)).toBe("outside");
    expect(tabs()).toHaveLength(2);
    expect(tabs()[0]).toHaveClass("dirty");
    await click("OK");
    fireEvent.click(tabs()[0]!);
    expect(source().value).toBe("original!");
  });

  it("refuses Save As to an open dirty tab, including a Windows alias, before any write", async () => {
    await start("base");
    type("A changes");
    disk.set(B, "bee");
    await open(B);
    type("B changes");
    picker = "\\\\?\\C:\\FIXTURES\\A.md";
    await key("s", true);
    expect(await screen.findByText(/already open in another tab/)).toBeInTheDocument();
    expect(writes).toHaveLength(0);
    expect(disk.get(A)).toBe("base");
    expect(disk.get(B)).toBe("bee");
    expect(tabs().map((t) => t.title)).toEqual([A, B]);
    expect(tabs().every((tab) => tab.classList.contains("dirty"))).toBe(true);
    expect(source().value).toBe("B changes");
    await click("OK");
  });

  it("cancels a stale picker, then creates a fresh destination and reopens the chosen bytes", async () => {
    await start("base");
    type("first");
    picker = C;
    const gate = pending();
    beforePicker = () => gate.promise;
    await key("s", true);
    type("latest");
    await act(async () => gate.release());
    expect(writes).toHaveLength(0);
    expect(active().title).toBe(A);
    await click("OK");
    await key("s", true);
    expect(writes).toEqual([{ path: C, expected: { kind: "missing" }, content: "latest" }]);
    expect(active().title).toBe(C);
    expect(disk.get(A)).toBe("base");
    await key("w");
    await open(C);
    expect(source().value).toBe("latest");
  });

  it("protects a newer disk version on clean Ctrl+S and on a racing dirty save", async () => {
    await start("original");
    disk.set(A, "newer");
    await key("s");
    expect(writes).toHaveLength(0);
    type("local");
    await key("s");
    expect(await screen.findByText(/file on disk changed/)).toBeInTheDocument();
    expect(disk.get(A)).toBe("newer");
    expect(active()).toHaveClass("dirty");
    await click("OK");
    picker = A;
    await key("s", true);
    expect(await screen.findByText(/file on disk changed/)).toBeInTheDocument();
    expect(disk.get(A)).toBe("newer");
    await click("OK");
  });

  it("rechecks the exact Save As version after overwrite consent", async () => {
    await start("base");
    type("local");
    disk.set(C, "replace me");
    picker = C;
    await key("s", true);
    expect(await screen.findByText("Replace Existing File?")).toBeInTheDocument();
    disk.set(C, "later");
    await click("Replace");
    expect(await screen.findByText(/file on disk changed/)).toBeInTheDocument();
    expect(active().title).toBe(A);
    expect(disk.get(C)).toBe("later");
    await click("OK");
  });

  it("orders two Ctrl+S operations, including an edit during the earlier write, through reopen", async () => {
    await start("v0");
    const gate = pending();
    beforeWrite = () => gate.promise;
    type("v1");
    await key("s");
    type("v2");
    await key("s");
    expect(writes).toHaveLength(1);
    await act(async () => gate.release());
    expect(writes.map(w => [w.expected, w.content])).toEqual([
      [{ kind: "existing", content: "v0" }, "v1"],
      [{ kind: "existing", content: "v1" }, "v2"],
    ]);
    expect(active()).not.toHaveClass("dirty");
    await key("w");
    await open(A);
    expect(source().value).toBe("v2");
  });

  it("keeps an inactive writer's new disk baseline without marking a subsequent edit clean", async () => {
    await start("v0");
    const gate = pending();
    beforeWrite = () => gate.promise;
    type("v1");
    await key("s");
    type("v2");
    disk.set(B, "second");
    await open(B);
    await act(async () => gate.release());
    expect(disk.get(A)).toBe("v1");
    expect(active().title).toBe(B);
    expect(tabs()[0]).toHaveClass("dirty");
    await key("w", true);
    await click("Save All");
    expect(disk.get(A)).toBe("v2");
    expect(disk.get(B)).toBe("second");
    await open(A);
    expect(source().value).toBe("v2");
    expect(active()).not.toHaveClass("dirty");
  });

  it("resolves source replacements against the current text after a reload", async () => {
    await start("cat");
    await key("h");
    fireEvent.change(screen.getByPlaceholderText("Find..."), { target: { value: "cat" } });
    fireEvent.change(screen.getByPlaceholderText("Replace..."), { target: { value: "X" } });
    disk.set(A, "dog cat");
    await key("r");
    expect(source().value).toBe("dog cat");
    fireEvent.click(screen.getByTitle("Replace All"));
    await key("s");
    expect(disk.get(A)).toBe("dog X");
    await key("w");
    await open(A);
    expect(source().value).toBe("dog X");
  });

  it("restores the deliberately empty rendered buffer too", async () => {
    await start("original");
    await key("/");
    act(() => { editor().chain().selectAll().deleteSelection().run(); });
    disk.set(B, "second");
    await open(B);
    await key("w");
    expect(editor().state.doc.textContent).toBe("");
    expect(active()).toHaveClass("dirty");
    await key("s");
    expect(disk.get(A)).toBe("");
  });
});

// Hold just one read. A later watcher read of the same path must still run.
function holdRead(path: string) {
  const gate = pending();
  beforeRead = target => {
    if (target !== path) return;
    beforeRead = undefined;
    return gate.promise;
  };
  return gate;
}

async function advance(ms: number) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

describe("renaming an open subtree", () => {
  const root = "C:\\fixtures";
  const from = root + "\\old";
  const to = root + "\\moved";
  const child = "\\a.md";
  const nested = "\\sub\\Mixed.md";
  const sibling = from + "-other\\b.md";

  async function setup() {
    await start("unrelated");
    disk.set(from + child, "before A");
    disk.set(from + nested, "before B");
    disk.set(sibling, "before sibling");
    opened = root;
    folder = "old";
    fireEvent.click(document.querySelector(".markd-sidebar-tab")!);
    fireEvent.click(screen.getAllByTitle("Open Folder")[0]!);
    await screen.findByText("old");
    rename = vi.fn(async (oldRoot, newRoot) => {
      expect([oldRoot, newRoot]).toEqual([from, to]);
      folder = "moved";
      // A different file with identical baseline bytes immediately reuses
      // each old path. A content precondition alone cannot catch this.
      for (const file of [child, nested]) disk.set(to + file, disk.get(from + file)!);
    });
  }

  async function move() {
    fireEvent.contextMenu(screen.getByText("old"));
    fireEvent.click(screen.getByText(/^Rename/));
    const input = document.querySelector(".markd-modal input")!;
    fireEvent.change(input, { target: { value: "moved" } });
    await click("Rename");
  }

  it("moves the active and background owners, retains dirty drafts and reopens the saved children", async () => {
    await setup();
    await open(sibling);
    await open(from + child);
    type("new A");
    await open(from + nested);
    type("new B");
    await move();
    expect(active().title).toBe(to + nested);
    expect(tabs().map(t => t.title)).toEqual([A, sibling, to + child, to + nested]);
    expect(tabs().filter(t => t.classList.contains("dirty"))).toHaveLength(2);
    expect(source().value).toBe("new B");
    expect(reads).toContain("watch " + to + nested);
    expect(localStorage.getItem("markd-tabs")).toContain(JSON.stringify(to + child));
    expect(localStorage.getItem("markd-recent-files")).toContain(JSON.stringify(to + child));
    expect(localStorage.getItem("markd-recent-files")).not.toContain(JSON.stringify(from + child));
    await key("w", true);
    await click("Save All");
    expect(writes.map(w => w.path)).toEqual([to + nested, to + child]);
    expect(disk.get(from + child)).toBe("before A");
    expect(disk.get(from + nested)).toBe("before B");
    expect(disk.get(sibling)).toBe("before sibling");
    await open(to + child);
    expect(source().value).toBe("new A");
    await open(to + nested);
    expect(source().value).toBe("new B");
  });

  it("leaves a clean document clean and resolves relative images in its new directory", async () => {
    await setup();
    const md = "![alt](cat.png)\n\ntail";
    disk.set(from + child, md);
    await open(from + child);
    await key("/");
    const src = () => document.querySelector("#write img")?.getAttribute("src");
    expect(src()).toContain(from + "\\cat.png");
    await move();
    expect(src()).toContain(to + "\\cat.png");
    expect(active()).not.toHaveClass("dirty");
    await key("/");
    expect(source().value).toBe(md);
    expect(writes).toHaveLength(0);
  });

  it("refuses a destination owned by another tab even if its disk file disappeared", async () => {
    await setup();
    disk.set(to + child, "other");
    await open(to + child);
    type("other draft");
    await open(from + child);
    disk.delete(to + child);
    await move();
    expect(rename).not.toHaveBeenCalled();
    expect(active().title).toBe(from + child);
    expect(screen.getByText("File operation failed")).toBeInTheDocument();
  });

  it("does not rename underneath a pending save", async () => {
    await setup();
    await open(from + child);
    type("draft");
    const gate = pending();
    beforeWrite = () => gate.promise;
    await key("s");
    await waitFor(() => expect(writes).toHaveLength(1));
    await move();
    expect(rename).not.toHaveBeenCalled();
    await act(async () => gate.release());
    expect(disk.get(from + child)).toBe("draft");
    expect(active().title).toBe(from + child);
  });

  it("protects a switched draft against a manual save, watcher and due timer during a move", async () => {
    await setup();
    await open(from + child);
    type("draft");
    await open(from + nested);
    const gate = pending();
    const finish = rename!;
    rename = async (...args) => { await gate.promise; await finish(...args); };
    await move();
    await act(async () => { fireEvent.click(tabs()[1]!); });
    expect(source().value).toBe("draft");
    type("newer");
    await key("s");
    expect(await screen.findByText("Rename in Progress")).toBeInTheDocument();
    await click("OK");
    expect(writes).toHaveLength(0);
    vi.useFakeTimers();
    type("newer!");
    await act(async () => { onDiskEvent!({ event: "file-changed-on-disk", payload: from + child, id: 1 }); });
    await advance(35_000);
    expect(writes).toHaveLength(0);
    await act(async () => gate.release());
    await advance(30_000);
    expect(active().title).toBe(to + child);
    expect(disk.get(to + child)).toBe("newer!");
    expect(disk.get(from + child)).toBe("before A");
  });

  it("does not adopt a changed baseline when moving a background draft", async () => {
    await setup();
    await open(from + child);
    type("draft");
    await open(A);
    disk.set(from + child, "outside");
    await move();
    await key("w", true);
    await click("Save All");
    expect(await screen.findByText(/file on disk changed/)).toBeInTheDocument();
    expect(writes).toEqual([{
      path: to + child, content: "draft", expected: { kind: "existing", content: "before A" },
    }]);
    expect(disk.get(to + child)).toBe("outside");
    expect(tabs()[1]).toHaveClass("dirty");
    await click("OK");
  });

  it("keeps a failed move dirty at the original path and still checks for conflicts", async () => {
    await setup();
    await open(from + child);
    type("draft");
    rename = async () => { throw new Error("denied"); };
    await move();
    expect(screen.getByText("denied")).toBeInTheDocument();
    await click("OK");
    expect(active().title).toBe(from + child);
    disk.set(from + child, "external");
    await key("s");
    expect(await screen.findByText(/file on disk changed/)).toBeInTheDocument();
    expect(disk.get(from + child)).toBe("external");
    expect(active()).toHaveClass("dirty");
  });
});

describe("watcher and autosave deadlines", () => {
  async function notify() {
    await act(async () => {
      onDiskEvent!({ event: "file-changed-on-disk", payload: A, id: 1 });
    });
  }

  async function edit() {
    await start("base");
    await waitFor(() => expect(onDiskEvent).toBeDefined());
    vi.useFakeTimers();
    type("local");
  }

  it("keeps the original deadline across repeated identical notifications", async () => {
    await edit();
    for (let i = 0; i < 6; i++) {
      await advance(4_900);
      await notify();
    }
    await advance(599);
    expect(writes).toHaveLength(0);
    await advance(1);
    expect(disk.get(A)).toBe("local");
    expect(active()).not.toHaveClass("dirty");
    await advance(31_000);
    expect(writes).toHaveLength(1);
  });

  it.each([false, true])("waits for a late check before an overdue write (external change %s)", async changed => {
    await edit();
    await advance(29_000);
    const gate = holdRead(A);
    await notify();
    await advance(5_000);
    expect(writes).toHaveLength(0);
    if (changed) disk.set(A, "outside");
    await act(async () => gate.release());
    await advance(1);
    if (changed) {
      expect(screen.getByText("File Changed on Disk")).toBeInTheDocument();
      await advance(60_000);
      expect(writes).toHaveLength(0);
      expect(active()).toHaveClass("dirty");
      expect(source().value).toBe("local");
      expect(disk.get(A)).toBe("outside");
    } else {
      expect(disk.get(A)).toBe("local");
      expect(writes).toHaveLength(1);
    }
  });

  it("debounces from a newer edit made during a disk read", async () => {
    await edit();
    await advance(29_000);
    const gate = holdRead(A);
    await notify();
    type("newer edit");
    await advance(15_000);
    await act(async () => gate.release());
    await advance(14_999);
    expect(writes).toHaveLength(0);
    await advance(1);
    expect(disk.get(A)).toBe("newer edit");
  });

  it("retains the five-second retry and the retry limit on unchanged events", async () => {
    await edit();
    beforeWrite = async () => { throw new Error("busy"); };
    await advance(30_000);
    for (let i = 1; i <= 3; i++) {
      expect(writes).toHaveLength(i);
      await advance(4_999);
      await notify();
      await advance(1);
    }
    expect(writes).toHaveLength(4);
    await notify();
    await advance(60_000);
    expect(writes).toHaveLength(4);
    expect(disk.get(A)).toBe("base");
    expect(active()).toHaveClass("dirty");
  });
});

describe("overlapping document operations", () => {
  it("adopts a published Save As destination without cleaning a later edit or autosaving over the original", async () => {
    await start("original");
    type("draft-1");
    picker = C;
    const ack = pending();
    afterWrite = () => ack.promise;
    await key("s", true);
    expect(disk.get(C)).toBe("draft-1");

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    type("draft-2");
    await act(async () => ack.release());
    expect.soft(active().title).toBe(C);
    expect(active()).toHaveClass("dirty");
    expect(source().value).toBe("draft-2");
    expect(disk.get(C)).toBe("draft-1");
    await advance(31_000);
    expect(disk.get(A)).toBe("original");
    expect(writes.every(write => write.path === C)).toBe(true);
    expect(disk.get(C)).toBe("draft-2");
  });

  it.each([["w", "Don't Save"], ["r", "Discard and Reload"]])(
    "suspends autosave while Ctrl+%s awaits %s", async (shortcut, choice) => {
      await start("original");
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      type("discard me");
      await advance(29_000);
      await key(shortcut);
      expect(screen.getByRole("button", { name: choice })).toBeInTheDocument();
      expect(writes).toHaveLength(0);
      await advance(2_000);
      vi.useRealTimers();
      await click(choice);
      expect(disk.get(A)).toBe("original");
      expect(writes).toHaveLength(0);
      if (shortcut === "w") expect(tabs().some(tab => tab.title === A)).toBe(false);
      else expect(source().value).toBe("original");
    },
  );

  it.each(["Ctrl+S", "autosave"])("protects undo across close before %s is acknowledged", async mode => {
    await start("v0");
    const ack = pending();
    afterWrite = () => ack.promise;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    type("v1");
    if (mode === "autosave") await advance(30_000);
    else await key("s");
    vi.useRealTimers();
    expect(disk.get(A)).toBe("v1");
    await key("z");
    expect(source().value).toBe("v0");
    await key("w");
    await act(async () => ack.release());

    // A blocked close or a fresh confirmation is safe while the undo is
    // visibly dirty. A completed close or clean tab requires v0 on disk.
    if (active()?.title === A) {
      expect(source().value).toBe("v0");
      if (disk.get(A) !== "v0") expect(active()).toHaveClass("dirty");
    } else {
      expect(disk.get(A)).toBe("v0");
      await open(A);
      expect(source().value).toBe("v0");
    }
  });

  it("preserves edits made before startup hydration across a tab round trip", async () => {
    disk.set(A, "on disk");
    localStorage.setItem("markd-tabs", JSON.stringify({
      activeTabId: "a", tabs: [{ id: "a", fileName: "a.md", filePath: A }],
    }));
    const read = holdRead(A);
    render(<App />);
    await waitFor(() => expect(beforeRead).toBeUndefined());
    await key("/");
    type("early edit");
    expect(source().value).toBe("early edit");
    await act(async () => read.release());
    expect(active().title).toBe("Untitled");
    await key("s"); // cancelled picker must leave both owners intact
    expect(writes).toHaveLength(0);
    await key("n");
    const restored = tabs().find(tab => tab.title === A)!;
    await act(async () => { fireEvent.click(restored); });
    await waitFor(() => expect(source().value).toBe("on disk"));
    expect(active()).not.toHaveClass("dirty");
    const edited = tabs().find(tab => tab.classList.contains("dirty"));
    if (!edited) throw new Error("Startup discarded the dirty tab");
    await act(async () => { fireEvent.click(edited); });
    await waitFor(() => expect(source().value).toBe("early edit"));
    expect(active()).toHaveClass("dirty");
    picker = C;
    await key("s");
    expect(disk.get(C)).toBe("early edit\n");
    await key("w");
    await open(C);
    expect(source().value).toBe("early edit\n");
    expect(disk.get(A)).toBe("on disk");
  });

  it("rechecks the owner of a delayed second-instance open after Save As", async () => {
    await start("original");
    type("first");
    disk.set(C, "old");
    const read = holdRead(C);
    await act(async () => { onOpenFile?.({ event: "open-file-in-tab", id: 1, payload: C }); });
    await waitFor(() => expect(beforeRead).toBeUndefined());
    picker = C;
    await key("s", true);
    await click("Replace");
    await waitFor(() => expect(active().title).toBe(C));
    type("latest");
    expect(active()).toHaveClass("dirty");
    await act(async () => read.release());
    expect(tabs().map(tab => tab.title)).toEqual([C]);
    expect(source().value).toBe("latest");
    expect(active()).toHaveClass("dirty");
    expect(disk.get(C)).toBe("first");
    expect(disk.get(A)).toBe("original");
  });

  it("does not retry a superseded Ctrl+S against a new edit after Discard and Reload", async () => {
    await start("v0");
    const gate = pending();
    beforeWrite = () => gate.promise;
    type("v1");
    await key("s");
    expect(writes).toHaveLength(1);
    await key("r");
    await click("Discard and Reload");
    await waitFor(() => expect(source().value).toBe("v0"));
    type("new unsaved edit");
    await act(async () => gate.release());
    expect(disk.get(A)).toBe("v1");
    expect(writes.map(write => write.content)).toEqual(["v1"]);
    expect(source().value).toBe("new unsaved edit");
    expect(active()).toHaveClass("dirty");
  });
});

describe("saved Markdown at the editor boundary", () => {
  it.each([
    '[link](https://example.com "hover")',
    '[link][id]\n\n[id]: https://example.com "hover"',
    '<!-- keep me -->',
    '* [X] [link][id] $x$ ![img](picture.png "title")\n\n[id]: /path "hint"',
    '\\[note]: keep\n\n~~~md\n```\n[id]: text\n~~~',
  ])("preserves %s through toggle, tail edit, save, close and reopen", async (prefix) => {
    const raw = prefix + "\n\ntail";
    await start(raw);
    await key("/");
    const end = editor().state.doc.content.size - 1;
    act(() => { editor().commands.setTextSelection(end); });
    await key("/");
    expect(source().value).toBe(raw);
    expect(source().selectionStart).toBe(raw.length);
    await key("/");
    act(() => {
      editor().commands.setTextSelection(end);
      editor().commands.insertContent("!");
    });
    const edited = editor().state.doc.toJSON();
    await key("/");
    expect(source().value).toBe(raw + "!");
    await key("s");
    expect(disk.get(A)).toBe(raw + "!");
    await key("w");
    await open(A);
    expect(source().value).toBe(raw + "!");
    await key("/");
    expect(editor().state.doc.toJSON()).toEqual(edited);
  });

  it("compares source spelling even when successive rich edits cancel out", async () => {
    await start("**bold**\r\n\r\ntail\r\n");
    type("__bold__\n\ntail\n");
    await key("/");
    const end = editor().state.doc.content.size - 1;
    act(() => { editor().view.dispatch(editor().state.tr.insertText("!", end)); });
    act(() => { editor().view.dispatch(editor().state.tr.delete(end, end + 1)); });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 310)); });
    expect(active()).toHaveClass("dirty");
    disk.set(B, "second");
    await open(B);
    await key("w");
    await key("s");
    expect(disk.get(A)).toBe("__bold__\r\n\r\ntail\r\n");
  });

  it("uses the same source-preserving bytes for Save All while this tab is inactive", async () => {
    const raw = '[link][id]\n\n[id]: https://example.com "hover"\n\ntail';
    await start(raw);
    await key("/");
    act(() => {
      const ed = editor();
      ed.view.dispatch(ed.state.tr.insertText("!", ed.state.doc.content.size - 1));
    });
    disk.set(B, "second");
    await open(B);
    await key("w", true);
    // Let the departing editor’s pending revert-check deadline pass while
    // confirmation is open. It must not invalidate the active revision.
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 310)); });
    await click("Save All");
    expect(disk.get(A)).toBe(raw + "!");
    await open(A);
    await key("/");
    expect(source().value).toBe(raw + "!");
  });
});

describe("save and search across tab transitions", () => {
  it.each(["changed", "deleted"])("does not let a timer overwrite a %s file", async change => {
    await start("v0");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    type("local");
    if (change === "changed") disk.set(A, "v1");
    else disk.delete(A);
    await advance(60_000);
    expect(writes).toEqual([{ path: A, content: "local", expected: { kind: "existing", content: "v0" } }]);
    expect(disk.get(A)).toBe(change === "changed" ? "v1" : undefined);
    expect(source().value).toBe("local");
    expect(active()).toHaveClass("dirty");
  });

  it("does not accept an external change by selecting the original in Save As", async () => {
    await start("v0");
    type("my changes");
    disk.set(A, "v1");
    picker = A;
    await key("s", true);
    expect(await screen.findByText(/file on disk changed/)).toBeInTheDocument();
    expect(disk.get(A)).toBe("v1");
    expect(active()).toHaveClass("dirty");
    await click("OK");
  });

  it("keeps the correct target and revision when Save As finishes after a switch", async () => {
    await start("original");
    type("first edit");
    picker = C;
    const ack = pending();
    afterWrite = () => ack.promise;
    await key("s", true);
    type("second edit");
    disk.set(B, "second tab");
    await open(B);
    await act(async () => ack.release());
    expect(active().title).toBe(B);
    expect(source().value).toBe("second tab");
    expect(tabs()[0]?.title).toBe(C);
    expect(tabs()[0]).toHaveClass("dirty");
    await key("w");
    expect(source().value).toBe("second edit");
    await key("s");
    expect(disk.get(A)).toBe("original");
    expect(disk.get(C)).toBe("second edit");
    expect(active()).not.toHaveClass("dirty");
  });

  it("never writes a stale later tab from a Save All paused on an earlier tab", async () => {
    await start("a");
    type("a1");
    disk.set(B, "b");
    await open(B);
    type("b1");
    disk.set(C, "c");
    await open(C);
    const gate = pending();
    beforeWrite = () => gate.promise;
    await key("w", true);
    await click("Save All");
    expect(writes.map(w => w.path)).toEqual([A]);
    await act(async () => { fireEvent.click(tabs()[1]!); });
    type("b2");
    await act(async () => { fireEvent.click(tabs()[2]!); });
    await act(async () => gate.release());
    expect(disk.get(A)).toBe("a1");
    expect(disk.get(B)).toBe("b");
    expect(tabs()[1]).toHaveClass("dirty");
    await key("w", true);
    await click("Save All");
    await open(B);
    expect(source().value).toBe("b2");
    expect(disk.get(B)).toBe("b2");
  });

  it("checks disk again after the first of two saves wins and an external writer intervenes", async () => {
    await start("v0");
    const ack = pending();
    afterWrite = () => ack.promise;
    type("v1");
    await key("s");
    type("v2");
    await key("s");
    expect(disk.get(A)).toBe("v1");
    disk.set(A, "outside");
    await act(async () => ack.release());
    expect(await screen.findByText(/file on disk changed/)).toBeInTheDocument();
    expect(writes[1]?.expected).toEqual({ kind: "existing", content: "v1" });
    expect(disk.get(A)).toBe("outside");
    expect(source().value).toBe("v2");
    expect(active()).toHaveClass("dirty");
    await click("OK");
  });

  it("cancels the departing tab's F3 highlights and restores its query only on return", async () => {
    await start("cat cat");
    await key("f");
    fireEvent.change(screen.getByPlaceholderText("Find..."), { target: { value: "cat" } });
    fireEvent.click(screen.getByTitle("Close (Escape)"));
    const next = () => fireEvent.keyDown(window, { key: "F3" });
    next();
    expect(document.querySelectorAll("mark")).toHaveLength(2);
    disk.set(B, "cat");
    await open(B);
    next();
    expect(document.querySelectorAll("mark")).toHaveLength(0);
    await key("w");
    next();
    expect(document.querySelectorAll("mark")).toHaveLength(2);
  });

  it("keeps a literal rendered Replace All and intervening syntax through save and reopen", async () => {
    const raw = "cat \\$x\\$ cat [name][id] cat $z$ ![alt](p.png) <!-- note -->\n\n[id]: /u 'title'";
    await start(raw);
    await key("/");
    await key("h");
    fireEvent.change(screen.getByPlaceholderText("Find..."), { target: { value: "cat" } });
    fireEvent.change(screen.getByPlaceholderText("Replace..."), { target: { value: "dog" } });
    fireEvent.click(screen.getByTitle("Replace All"));
    fireEvent.click(screen.getByTitle("Close (Escape)"));
    const doc = editor().state.doc.toJSON();
    await key("s");
    expect(disk.get(A)).toBe(raw.replace(/cat/g, "dog"));
    await key("w");
    await open(A);
    expect(editor().state.doc.toJSON()).toEqual(doc);
  });
});

describe("published revisions", () => {
  it("settles the saved bytes when only a tab switch races a named save", async () => {
    await start("v0");
    type("v1");
    const ack = pending();
    afterWrite = () => ack.promise;
    await key("s");
    disk.set(B, "bee");
    await open(B);
    await act(async () => ack.release());
    expect(disk.get(A)).toBe("v1");
    expect(tabs()[0]).not.toHaveClass("dirty");
    await key("w");
    expect(source().value).toBe("v1");
    expect(active()).not.toHaveClass("dirty");
  });

  it("has a single completed result for two saves of the same revision", async () => {
    await start("v0");
    type("v1");
    const ack = pending();
    afterWrite = () => ack.promise;
    await key("s");
    await key("s");
    await act(async () => ack.release());
    expect(disk.get(A)).toBe("v1");
    expect(writes).toHaveLength(1);
    expect(active()).not.toHaveClass("dirty");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("clears dirty when rendered changes to a CRLF frontmatter document cancel out", async () => {
    await start("---\r\ntitle: Café\r\n---\r\n\r\ntext\r\n");
    await key("/");
    const end = editor().state.doc.content.size - 1;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    act(() => { editor().view.dispatch(editor().state.tr.insertText("!", end)); });
    act(() => { editor().view.dispatch(editor().state.tr.delete(end, end + 1)); });
    await advance(350);
    expect(active()).not.toHaveClass("dirty");
    expect(writes).toHaveLength(0);
  });
});

it("hydrates the OS-opened tab before a delayed previous session and keeps its edits", async () => {
  disk.set(A, "previous");
  disk.set(B, "launch");
  launch = { path: B, name: "b.md", content: "launch" };
  localStorage.setItem("markd-tabs", JSON.stringify({
    activeTabId: "a", tabs: [
      { id: "a", fileName: "a.md", filePath: A },
      { id: "b", fileName: "b.md", filePath: B },
    ],
  }));
  const read = holdRead(A);
  render(<App />);
  await waitFor(() => expect(beforeRead).toBeUndefined());
  expect(active().title).toBe(B);
  expect(editor().state.doc.textContent).toBe("launch");
  await key("/");
  type("edited launch");
  await act(async () => read.release());
  // The live watcher performs an independent read on arm. B must already
  // be hydrated from the launch argument before the watcher starts.
  await waitFor(() => expect(reads).toEqual([A, "watch " + B, B]));
  expect(source().value).toBe("edited launch");
  await key("s");
  expect(disk.get(B)).toBe("edited launch");
  expect(disk.get(A)).toBe("previous");
});

it("never autosaves stale reloaded bytes over an earlier save that publishes late", async () => {
  await start("v0");
  const gate = pending();
  beforeWrite = () => gate.promise;
  type("v1");
  await key("s");
  await key("r");
  await click("Discard and Reload");
  expect(source().value).toBe("v0");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  await act(async () => gate.release());
  expect(disk.get(A)).toBe("v1");
  await advance(31_000);
  expect(writes.map(w => w.content)).toEqual(["v1"]);
  expect(disk.get(A)).toBe("v1");
});

it("reports one conflict when a burst of saves loses to an external writer", async () => {
  await start("v0");
  const gate = pending();
  beforeWrite = () => gate.promise;
  type("v1");
  await key("s");
  type("v2");
  await key("s");
  disk.set(A, "external");
  await act(async () => gate.release());
  expect(await screen.findByText(/file on disk changed/)).toBeInTheDocument();
  await click("OK");
  expect(disk.get(A)).toBe("external");
  expect(source().value).toBe("v2");
  expect(screen.queryByText("Save Failed")).toBeNull();
});

it.each(["source", "rendered"])("returns to the published revision after undo in %s for an initially empty file", async mode => {
  await start("");
  type("first");
  await key("s");
  expect(disk.get(A)).toBe("first\n");
  expect(active()).not.toHaveClass("dirty");
  if (mode === "source") type("first edit");
  else {
    await key("/");
    act(() => { editor().view.dispatch(editor().state.tr.insertText(" edit", 6)); });
  }
  expect(active()).toHaveClass("dirty");
  if (mode === "source") await key("z");
  else act(() => { expect(editor().commands.undo()).toBe(true); });
  if (mode === "source") expect(source().value).toBe("first");
  else expect(editor().state.doc.textContent).toBe("first");
  await waitFor(() => expect(active()).not.toHaveClass("dirty"));
  await key("w");
  expect(document.querySelector(".markd-modal")).toBeNull();
  await open(A);
  if (mode === "rendered") await key("/");
  expect(source().value).toBe("first\n");
});

it("keeps an undo stop between two rapid rich keystrokes separated by Ctrl+S", async () => {
  await start("tail");
  await key("/");
  const ed = editor();
  act(() => { ed.commands.setTextSelection(ed.state.doc.content.size - 1); });
  const stamp = vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
  try {
    act(() => { ed.view.dispatch(ed.state.tr.insertText("!")); });
    await key("s");
    expect(disk.get(A)).toBe("tail!");
    act(() => { ed.view.dispatch(ed.state.tr.insertText("?")); });
    expect(ed.state.doc.textContent).toBe("tail!?");
    act(() => { ed.commands.undo(); });
    expect(ed.state.doc.textContent).toBe("tail!");
  } finally {
    stamp.mockRestore();
  }
  await waitFor(() => expect(active()).not.toHaveClass("dirty"));
});

it("preserves the pending source save as an undo stop during rapid typing", async () => {
  await start("tail");
  const ack = pending();
  afterWrite = () => ack.promise;
  const stamp = vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
  try {
    fireEvent.input(source(), { target: { value: "tail!" }, inputType: "insertText", data: "!" });
    await key("s");
    expect(disk.get(A)).toBe("tail!");
    fireEvent.input(source(), { target: { value: "tail!?" }, inputType: "insertText", data: "?" });
    await key("z");
    expect(source().value).toBe("tail!");
  } finally {
    stamp.mockRestore();
    await act(async () => ack.release());
  }
  await waitFor(() => expect(active()).not.toHaveClass("dirty"));
  expect(disk.get(A)).toBe("tail!");
});

it("keeps the source anchor if a rich command omits its final update notification", async () => {
  const raw = '[read][id]\n\n[id]: /doc "hover"\n\ntail';
  await start(raw);
  await key("/");
  const ed = editor();
  act(() => {
    ed.view.dispatch(ed.state.tr.insertText("!", ed.state.doc.content.size - 1));
    // TipTap supports commands that update the view with emitUpdate=false.
    // Reading a dirty buffer before the history catches up must stay lossless.
    ed.view.dispatch(ed.state.tr.insertText("?", ed.state.doc.content.size - 1).setMeta("preventUpdate", true));
  });
  await key("s");
  expect(disk.get(A)).toBe(raw + "!?");
  await key("/");
  expect(source().value).toBe(raw + "!?");
  await key("w");
  await open(A);
  expect(source().value).toBe(raw + "!?");
});

it("protects an undo on an inactive tab when Save All races an earlier acknowledgment", async () => {
  await start("v0");
  const ack = pending();
  afterWrite = () => ack.promise;
  type("v1");
  await key("s");
  expect(disk.get(A)).toBe("v1");
  await key("z");
  expect(source().value).toBe("v0");
  disk.set(B, "b");
  await open(B);
  type("b+");
  afterWrite = undefined;
  await key("w", true);
  await click("Save All");
  expect(disk.get(B)).toBe("b+");
  expect(tabs()).toHaveLength(2);
  expect(await screen.findByText(/save is still in progress/i)).toBeInTheDocument();
  await act(async () => ack.release());
  await click("OK");
  await act(async () => { fireEvent.click(tabs().find(tab => tab.title === A)!); });
  expect(source().value).toBe("v0");
  expect(active()).toHaveClass("dirty");
  await key("w", true);
  await click("Save All");
  expect(disk.get(A)).toBe("v0");
  expect(disk.get(B)).toBe("b+");
  expect(tabs()).toHaveLength(0);
  await open(A);
  expect(source().value).toBe("v0");
});
