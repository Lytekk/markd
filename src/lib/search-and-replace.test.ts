import { afterEach, describe, it, expect, vi } from "vitest";
import { Editor } from "@tiptap/core";
import { Markdown } from "tiptap-markdown";
import { getExtensions, type ExtensionOptions } from "./editor-extensions";
import { attachRenderedState, createEditHistory, recordRenderedEdit, travelEditHistory } from "./edit-history";
import { loadEditorContent } from "./editor-load";
import { editorSearchBackend } from "./search-backend";
import { findMatches } from "./search-and-replace";
import { createTestDoc } from "@/test/editor-helpers";

describe("findMatches", () => {
  const doc = createTestDoc([
    { type: "heading", text: "Hello World", level: 1 },
    { type: "paragraph", text: "foo bar baz foo" },
    { type: "paragraph", text: "hello again" },
  ]);

  it("finds literal matches case-insensitive", () => {
    const { results } = findMatches(doc, {
      searchTerm: "foo",
      caseSensitive: false,
      useRegex: false,
      wholeWord: false,
    });
    expect(results).toHaveLength(2);
  });

  it("finds literal matches case-sensitive", () => {
    const { results } = findMatches(doc, {
      searchTerm: "Hello",
      caseSensitive: true,
      useRegex: false,
      wholeWord: false,
    });
    expect(results).toHaveLength(1);
  });

  it("finds case-insensitive matches across blocks", () => {
    const { results } = findMatches(doc, {
      searchTerm: "hello",
      caseSensitive: false,
      useRegex: false,
      wholeWord: false,
    });
    expect(results).toHaveLength(2);
  });

  it("returns empty for empty search term", () => {
    const { results } = findMatches(doc, {
      searchTerm: "",
      caseSensitive: false,
      useRegex: false,
      wholeWord: false,
    });
    expect(results).toHaveLength(0);
  });

  it("supports regex alternation", () => {
    const { results } = findMatches(doc, {
      searchTerm: "foo|bar",
      caseSensitive: false,
      useRegex: true,
      wholeWord: false,
    });
    expect(results).toHaveLength(3);
  });

  it("returns error for invalid regex", () => {
    const { results, error } = findMatches(doc, {
      searchTerm: "[unclosed",
      caseSensitive: false,
      useRegex: true,
      wholeWord: false,
    });
    expect(results).toHaveLength(0);
    expect(error).toBeTruthy();
  });

  it("handles regex with empty match gracefully", () => {
    const { results } = findMatches(doc, {
      searchTerm: "(?:)",
      caseSensitive: false,
      useRegex: true,
      wholeWord: false,
    });
    expect(results).toHaveLength(0);
  });

  it("supports whole word matching", () => {
    const { results } = findMatches(doc, {
      searchTerm: "bar",
      caseSensitive: false,
      useRegex: false,
      wholeWord: true,
    });
    expect(results).toHaveLength(1);
  });

  it("whole word does not match partial words", () => {
    const doc2 = createTestDoc([
      { type: "paragraph", text: "foobar foo bar" },
    ]);
    const { results } = findMatches(doc2, {
      searchTerm: "foo",
      caseSensitive: false,
      useRegex: false,
      wholeWord: true,
    });
    expect(results).toHaveLength(1);
  });

  it("returns correct positions spanning doc structure", () => {
    const { results } = findMatches(doc, {
      searchTerm: "baz",
      caseSensitive: false,
      useRegex: false,
      wholeWord: false,
    });
    expect(results).toHaveLength(1);
    expect(results[0]!.from).toBeGreaterThan(0);
    expect(results[0]!.to).toBeGreaterThan(results[0]!.from);
  });
});

describe("rendered search with Markd's Markdown parser and real transactions", () => {
  const query = { searchTerm: "cat", caseSensitive: false, useRegex: false, wholeWord: false };
  const editors: Editor[] = [];
  function open(content: string, editingBridge?: ExtensionOptions["editingBridge"]) {
    const editor = new Editor({
      content,
      extensions: [
        ...getExtensions({ getFileDir: () => "", editingBridge }),
        Markdown.configure({ html: true, tightLists: true, bulletListMarker: "-",
          transformPastedText: true, transformCopiedText: true }),
      ],
    });
    editors.push(editor);
    return { editor, backend: editorSearchBackend(editor) };
  }
  const rect = new DOMRect();
  Range.prototype.getClientRects = () => [rect] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = () => rect;
  Element.prototype.scrollIntoView = () => {};
  afterEach(() => editors.splice(0).forEach(editor => editor.destroy()));

  it.each([
    ["$x$", "inlineMath"], ["![pic](p)", "image"], ["<foo>", "rawInlineHTML"],
  ])("protects %s through replacement and reparse", (atom, type) => {
    const { editor, backend } = open("a " + atom + " b");
    const original = editor.getJSON();
    expect(original.content?.[0]?.content?.[1]?.type).toBe(type);
    backend.apply({ ...query, useRegex: true, searchTerm: "a[\\s\\S]*b" });
    expect(backend.getState().count).toBe(0);
    backend.replace("X");
    backend.apply({ ...query, useRegex: true, searchTerm: "\\s+" });
    expect(backend.getState().count).toBe(2);
    backend.replaceAll(" ");
    expect(editor.getJSON()).toEqual(original);
    backend.replaceAll("-");
    const expected = editor.getJSON();
    expect(expected.content?.[0]?.content?.[1]).toEqual(original.content?.[0]?.content?.[1]);
    expect(editor.state.doc.textContent).toBe("a--b");
    expect(open(editor.storage.markdown.getMarkdown()).editor.getJSON()).toEqual(expected);
  });

  it("keeps paragraph, rule and hard-break boundaries while searching through marks", () => {
    const { editor, backend } = open("**ca**t\n\ncat  \ncat\n\n---\n\ncat");
    for (const searchTerm of ["\\s*cat", "cat\\s*"]) {
      backend.apply({ ...query, searchTerm, useRegex: true });
      expect(backend.getState().count).toBe(4);
    }
    backend.apply({ ...query, searchTerm: "cat\\s+cat", useRegex: true });
    expect(backend.getState().count).toBe(0);
    backend.apply(query);
    backend.replaceAll("dog");
    expect(editor.state.doc.textContent).toBe("dog".repeat(4));
    expect(editor.storage.markdown.getMarkdown()).toContain("---");
  });

  it.each(["replace", "replaceAll"] as const)("%s inserts literal text in one transaction and supports undo", (action) => {
    const { editor, backend } = open("cat");
    const roundTrips = ["A & B", "1 < 2", "**dog**", "$1"];
    const markdownSyntax = ["<foo>", "$x$", "&amp;", " ", "", "one\ntwo"];
    for (const replacement of [...roundTrips, ...markdownSyntax]) {
      backend.apply(query);
      const update = vi.fn();
      const transaction = vi.fn();
      editor.on("update", update);
      editor.on("transaction", transaction);
      backend[action](replacement);
      expect(transaction).toHaveBeenCalledTimes(1);
      expect(update).toHaveBeenCalledTimes(1);
      editor.off("update", update);
      editor.off("transaction", transaction);
      expect(editor.state.doc.textContent).toBe(replacement);
      expect(editor.state.doc.firstChild?.firstChild?.marks ?? []).toHaveLength(0);
      if (roundTrips.includes(replacement)) {
        expect(open(editor.storage.markdown.getMarkdown()).editor.getJSON()).toEqual(editor.getJSON());
      }
      expect(editor.commands.undo()).toBe(true);
      expect(editor.state.doc.textContent).toBe("cat");
      expect(backend.getState()).toMatchObject({ count: 1, currentIndex: 0 });
    }
  });

  it.each(["replace", "replaceAll"] as const)("%s ignores formatting pending at an unrelated caret", (action) => {
    const { editor, backend } = open("prefix [cat](https://example.com)");
    editor.commands.setTextSelection(1);
    editor.commands.toggleBold();
    expect(editor.state.storedMarks?.[0]?.type.name).toBe("bold");
    backend.apply(query);
    backend[action]("dog");
    expect(editor.storage.markdown.getMarkdown()).toBe("prefix [dog](https://example.com)");
    expect(open(editor.storage.markdown.getMarkdown()).editor.getJSON()).toEqual(editor.getJSON());
  });

  it("tracks the caret, clamps after replacing the last match and resumes after clear", () => {
    const { editor, backend } = open("cat cat cat");
    backend.apply(query);
    backend.next();
    expect(editor.state.selection.from).toBe(5);
    backend.refresh();
    expect(backend.getState().currentIndex).toBe(1);
    backend.findNext();
    expect(editor.state.selection.from).toBe(9);
    backend.replace("dog");
    expect(backend.getState().currentIndex).toBe(1);
    backend.replace("bird");
    expect(editor.state.doc.textContent).toBe("cat bird dog");
    backend.clear();
    loadEditorContent(editor, "cat cat");
    backend.refresh();
    expect(backend.getState().count).toBe(0);
    expect(editor.view.dom.querySelector(".markd-search-highlight")).toBeNull();
    backend.findPrevious();
    expect(editor.state.selection.from).toBe(5);
    editor.commands.insertContent("Z");
    expect(editor.state.doc.textContent).toBe("cat Zcat");
  });

  it("handles zero hits, reload, edits earlier in a chain and a dry-run command", () => {
    const { editor, backend } = open("mat");
    backend.apply(query);
    editor.commands.insertContentAt(1, "cat ");
    expect(backend.getState()).toMatchObject({ count: 1, currentIndex: 0 });
    loadEditorContent(editor, "cat cat");
    expect(editor.can().replaceAllMatches("bad")).toBe(true);
    expect(editor.state.doc.textContent).toBe("cat cat");
    editor.chain().insertContentAt({ from: 1, to: 4 }, "zebra").replaceAllMatches("X").run();
    expect(editor.state.doc.textContent).toBe("zebra X");
    expect(backend.getState().count).toBe(0);
  });

  it("isolates live matches from speculative transactions and other editors", () => {
    const { editor, backend } = open("cat cat");
    backend.apply(query);
    editor.state.apply(editor.state.tr.insertText("dog", 1, 4));
    const other = open("cat");
    other.backend.apply({ ...query, searchTerm: "dog" });
    expect(editor.storage.searchAndReplace.searchTerm).toBe("cat");
    expect(backend.getState().count).toBe(2);
    backend.replaceAll("bird");
    expect(editor.state.doc.textContent).toBe("bird bird");
    expect(other.editor.state.doc.textContent).toBe("cat");
  });

  it("updates shared history once, including undo and redo through a zero-hit state", () => {
    const original = "cat $x$ cat";
    const history = createEditHistory(original);
    const { editor, backend } = open(original, {
      isSource: () => false,
      travel(redo, { tr, dispatch }) {
        if (!dispatch) return true;
        const target = travelEditHistory(history, redo)?.rendered;
        if (!target) return false;
        tr.replaceWith(0, tr.doc.content.size, target.doc.content);
        tr.setMeta("sharedHistoryRestore", true);
        return true;
      },
    });
    attachRenderedState(history.current, editor.state);
    editor.on("update", ({ transaction }) => {
      if (!transaction.getMeta("sharedHistoryRestore")) recordRenderedEdit(history, editor, "", transaction);
    });
    backend.apply(query);
    backend.replaceAll("dog");
    expect(history.past).toHaveLength(1);
    expect(history.current.text).toBe("dog $x$ dog");
    expect(backend.getState().count).toBe(0);
    editor.commands.undo();
    expect(backend.getState()).toMatchObject({ count: 2, currentIndex: 0 });
    expect(editor.storage.markdown.getMarkdown()).toBe(original);
    editor.commands.redo();
    expect(backend.getState().count).toBe(0);
    editor.commands.undo();
    backend.replace("bird");
    expect(history.current.text).toBe("bird $x$ cat");
    expect(history.future).toHaveLength(0);
  });

  it("does not split Unicode, loop on empty hits, or process new matches twice", () => {
    const { editor, backend } = open("😀😀cat");
    backend.apply({ ...query, searchTerm: "c*", useRegex: true });
    expect(backend.getState().count).toBe(1);
    backend.apply({ ...query, searchTerm: "^.", useRegex: true });
    backend.replaceAll("X");
    expect(editor.state.doc.textContent).toBe("X😀cat");
    expect(backend.getState()).toMatchObject({ count: 1, currentIndex: 0 });
    backend.replace("\udc00");
    expect(editor.state.doc.textContent).toBe("X😀cat");
  });
});
