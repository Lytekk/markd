import { afterEach, describe, it, expect, vi } from "vitest";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { Markdown } from "tiptap-markdown";
import { getExtensions } from "./editor-extensions";
import { attachRenderedState, createEditHistory, recordRenderedEdit, travelEditHistory } from "./edit-history";
import { extractHeadings, getSectionEnd, SectionCommands, type HeadingEntry } from "./section-commands";
import { createTestDoc } from "@/test/editor-helpers";

describe("getSectionEnd", () => {
  const doc = createTestDoc([
    { type: "heading", text: "Intro", level: 1 },
    { type: "paragraph", text: "content" },
    { type: "heading", text: "Getting Started", level: 2 },
    { type: "paragraph", text: "content" },
    { type: "heading", text: "Install", level: 2 },
    { type: "paragraph", text: "content" },
    { type: "heading", text: "Prereqs", level: 3 },
    { type: "paragraph", text: "content" },
    { type: "heading", text: "Config", level: 2 },
  ]);

  function getHeadings(): HeadingEntry[] {
    const headings: HeadingEntry[] = [];
    doc.descendants((node, pos) => {
      if (node.type.name === "heading") {
        headings.push({
          id: `heading-${pos}`,
          text: node.textContent,
          level: node.attrs.level as number,
          pos,
        });
      }
    });
    return headings;
  }

  it("H1 section ends at doc size (only H1)", () => {
    const headings = getHeadings();
    const end = getSectionEnd(headings, 0, doc.content.size);
    expect(end).toBe(doc.content.size);
  });

  it("H2 section ends at next H2", () => {
    const headings = getHeadings();
    const gsIdx = headings.findIndex((h) => h.text === "Getting Started");
    const installIdx = headings.findIndex((h) => h.text === "Install");
    const end = getSectionEnd(headings, gsIdx, doc.content.size);
    expect(end).toBe(headings[installIdx]!.pos);
  });

  it("H2 with H3 child includes child in section", () => {
    const headings = getHeadings();
    const installIdx = headings.findIndex((h) => h.text === "Install");
    const configIdx = headings.findIndex((h) => h.text === "Config");
    const end = getSectionEnd(headings, installIdx, doc.content.size);
    expect(end).toBe(headings[configIdx]!.pos);
  });

  it("H3 section ends at next H2 (higher level)", () => {
    const headings = getHeadings();
    const prereqIdx = headings.findIndex((h) => h.text === "Prereqs");
    const configIdx = headings.findIndex((h) => h.text === "Config");
    const end = getSectionEnd(headings, prereqIdx, doc.content.size);
    expect(end).toBe(headings[configIdx]!.pos);
  });

  it("last heading section ends at doc size", () => {
    const headings = getHeadings();
    const configIdx = headings.findIndex((h) => h.text === "Config");
    const end = getSectionEnd(headings, configIdx, doc.content.size);
    expect(end).toBe(doc.content.size);
  });
});

describe("moveSection", () => {
  let editor: Editor;
  const a = "<h2>A</h2><p>body A</p><h4>deep</h4><p><strong>child</strong></p>";
  const b = "<h2>Bravo</h2><h3>nested</h3><p>body B</p>";
  const c = "<h2>C</h2><p>body C</p>";
  const prefix = "<p>intro</p><h1>Parent</h1>";
  const suffix = "<h1>Next</h1><h2>D</h2>";

  function open(content: string) {
    editor = new Editor({ extensions: [StarterKit, SectionCommands], content });
  }

  afterEach(() => {
    vi.restoreAllMocks();
    editor.destroy();
  });

  it("moves whole peer subtrees across multiple siblings in one undoable dispatch", () => {
    const original = prefix + a + b + c + suffix;
    const moved = prefix + b + c + a + suffix;
    open(original);
    const dispatch = vi.spyOn(editor.view, "dispatch");
    expect(editor.can().moveSection(1, 5)).toBe(true);
    expect(dispatch).not.toHaveBeenCalled();
    expect(editor.getHTML()).toBe(original);
    expect(editor.commands.moveSection(1, 5)).toBe(true);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(editor.getHTML()).toBe(moved);
    expect(editor.commands.undo()).toBe(true);
    expect(editor.getHTML()).toBe(original);
    expect(editor.commands.redo()).toBe(true);
    expect(editor.getHTML()).toBe(moved);
    expect(editor.commands.moveSection(4, 1)).toBe(true);
    expect(editor.getHTML()).toBe(original);
  });

  it.each([
    [1, 3, 6, 9],
    [3, 1, 6, 9],
    [1, 5, 6, 11],
    [5, 1, 9, 11],
  ])("rotates only the expected blocks for row %i to row %i", (from, to, split, end) => {
    open(prefix + a + b + c + suffix);
    const before = editor.getJSON().content!;
    expect(editor.commands.moveSection(from, to)).toBe(true);
    expect(editor.getJSON().content).toEqual([
      ...before.slice(0, 2), ...before.slice(split, end), ...before.slice(2, split), ...before.slice(end),
    ]);
  });

  it("retains edits earlier in the chain and undoes them together with the move", () => {
    open(prefix + a + b);
    expect(editor.chain().insertContentAt(1, "new ").moveSection(1, 3).run()).toBe(true);
    expect(editor.getHTML()).toBe(prefix.replace("intro", "new intro") + b + a);
    expect(editor.commands.undo()).toBe(true);
    expect(editor.getHTML()).toBe(prefix + a + b);
  });

  it("uses the current chained document and its coordinates", () => {
    open(prefix + a + b + c);
    expect(editor.chain().moveSection(1, 3).moveSection(3, 5).run()).toBe(true);
    expect(editor.getHTML()).toBe(prefix + b + c + a);
    editor.commands.undo();
    expect(editor.getHTML()).toBe(prefix + a + b + c);
  });

  it("rejects invalid indices, ancestors, descendants and peers under another parent", () => {
    open(prefix + a + b + c + suffix);
    const original = editor.state.doc;
    const updated = vi.fn();
    editor.on("update", updated);
    for (const [from, to] of [[-1, 1], [1, 8], [NaN, 1], [1, 1.5], [1, 1], [0, 1],
      [1, 0], [1, 2], [3, 2], [1, 7], [7, 5]] as const) {
      expect(editor.can().moveSection(from, to)).toBe(false);
      expect(editor.commands.moveSection(from, to)).toBe(false);
    }
    expect(editor.state.doc).toBe(original);
    expect(updated).not.toHaveBeenCalled();
    expect(editor.can().undo()).toBe(false);
  });

  it("does not cross an empty parent omitted from the outline", () => {
    open(prefix + a + "<h1></h1>" + b);
    expect(editor.commands.moveSection(1, 3)).toBe(false);
  });

  it("rejects moves that would split a visible subtree at a hidden section boundary", () => {
    open("<h1>A</h1><h1></h1><h2>child</h2><h1>B</h1>");
    const original = editor.state.doc;
    expect(editor.commands.moveSection(0, 2)).toBe(false);
    expect(editor.state.doc).toBe(original);
  });

  it("never cuts through a blockquote to move a heading", () => {
    open("<h1>A</h1><blockquote><h1>B</h1><p>quote</p></blockquote><h1>C</h1>");
    const original = editor.state.doc;
    expect(editor.commands.moveSection(0, 1)).toBe(false);
    expect(editor.commands.moveSection(1, 2)).toBe(false);
    expect(editor.state.doc).toBe(original);
  });

  it("rejects a missing snapshot or one from another tab with equal rendered content", () => {
    const original = "# A\n* [X] first\n\n# B";
    const stale = createEditHistory(original).current;
    const getSnapshot = vi.fn((): typeof stale | null => stale).mockReturnValueOnce(null);
    editor = new Editor({
      extensions: [...getExtensions({ getFileDir: () => "", getSnapshot }), Markdown],
      content: original,
    });
    attachRenderedState(stale, editor.state);
    editor.commands.setContent(original.replace("* [X]", "- [x]"), false);
    const before = editor.state.doc;
    expect(before.eq(stale.rendered!.doc)).toBe(true);
    const update = vi.fn();
    editor.on("update", update);
    expect(editor.commands.moveSection(0, 1)).toBe(false);
    expect(editor.commands.moveSection(0, 1)).toBe(false);
    expect(editor.state.doc).toBe(before);
    expect(update).not.toHaveBeenCalled();
  });

  it("records one shared history entry with the reordered Markdown and restores both orders", () => {
    const alpha = "Alpha\n=====\nbody Alpha\n\n## child A\n\nbody child A";
    const bravo = "# Bravo\n* [X] body Bravo";
    const original = alpha + "\n" + bravo;
    const history = createEditHistory(original);
    const getSnapshot = vi.fn(() => history.current);
    editor = new Editor({
      extensions: [...getExtensions({ getFileDir: () => "", getSnapshot, editingBridge: {
        isSource: () => false,
        travel(redo, { tr, dispatch }) {
          if (!dispatch) return true;
          const target = travelEditHistory(history, redo)?.rendered;
          if (!target) return false;
          tr.replaceWith(0, tr.doc.content.size, target.doc.content);
          tr.setMeta("sharedHistoryRestore", true);
          return true;
        },
      } }), Markdown],
      content: original,
    });
    attachRenderedState(history.current, editor.state);
    editor.on("update", ({ transaction }) => {
      if (transaction.getMeta("sharedHistoryRestore")) return;
      recordRenderedEdit(history, editor, "", transaction);
    });
    expect(editor.can().moveSection(0, 2)).toBe(true);
    expect(getSnapshot).not.toHaveBeenCalled();
    expect(editor.commands.moveSection(0, 2)).toBe(true);
    expect(getSnapshot).toHaveBeenCalledTimes(1);
    expect(history.past).toHaveLength(1);
    expect(history.current.text).toBe(bravo + "\n\n" + alpha);
    expect(editor.commands.undo()).toBe(true);
    expect(history.current.text).toBe(original);
    expect(extractHeadings(editor).map(h => h.text)).toEqual(["Alpha", "child A", "Bravo"]);
    expect(editor.commands.redo()).toBe(true);
    expect(history.current.text).toBe(bravo + "\n\n" + alpha);
    expect(extractHeadings(editor).map(h => h.text)).toEqual(["Bravo", "Alpha", "child A"]);
  });
});
