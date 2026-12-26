import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Editor } from "@tiptap/core";
import { Markdown } from "tiptap-markdown";
import { getExtensions } from "./editor-extensions";
import { splitFrontmatter } from "./frontmatter";
import { resolveSaveContent } from "./markdown-fidelity";
import { parseSavedDoc } from "./dirty-check";
import { textareaText } from "./source-truth";
import { sourceSelectionForSnapshot } from "./edit-selection";
import {
  attachRenderedState, createEditHistory, recordRenderedEdit, travelEditHistory, type EditHistory,
} from "./edit-history";

const reference = '[link][id]\n\n[id]: https://example.com "hover"';
let editor: Editor;
let history: EditHistory;
let original: string;

beforeEach(() => {
  editor = new Editor({
    extensions: [
      ...getExtensions({ getFileDir: () => "", getSnapshot: () => history.current }),
      Markdown.configure({ html: true, tightLists: true, bulletListMarker: "-" }),
    ],
  });
});
afterEach(() => editor.destroy());

function load(markdown: string) {
  original = markdown;
  history = createEditHistory(textareaText(markdown));
  editor.commands.setContent(splitFrontmatter(markdown).body, false);
  attachRenderedState(history.current, editor.state);
}

function change(text: string, from = editor.state.doc.content.size - 1, to = from) {
  const tr = editor.state.tr.insertText(text, from, to);
  editor.view.dispatch(tr);
  recordRenderedEdit(history, editor, splitFrontmatter(original).frontmatter, tr);
}

function saved() {
  return resolveSaveContent(true, original, () => history.current.text);
}

function check(expected: string) {
  expect(saved()).toBe(expected);
  expect(history.current.text).toBe(textareaText(expected));
  expect(parseSavedDoc(editor, splitFrontmatter(saved()).body)?.eq(editor.state.doc)).toBe(true);
}

function replaceAll(replacement: string) {
  editor.once("update", ({ transaction }) => recordRenderedEdit(history, editor, "", transaction));
  editor.chain().setSearchTerm("cat").replaceAllMatches(replacement).clearDecorations().run();
}

function moveSection(from: number, to: number) {
  editor.once("update", ({ transaction }) => recordRenderedEdit(history, editor, splitFrontmatter(original).frontmatter, transaction));
  expect(editor.commands.moveSection(from, to)).toBe(true);
}

describe("source-backed rendered history", () => {
  describe.each(["up", "down"])("moving %s through Source, save and reopen", direction => {
    it.each([
      ["Setext after a paragraph", 1, "# Root\nA\n---\nfoo\n## B\nbar", "# Root\n## B\nbar\n\nA\n---\nfoo"],
      ["HTML before a heading", 0, "# A\nbody\n# B\n<div>keep</div>", "# B\n<div>keep</div>\n\n# A\nbody"],
      ["Setext at the leading edge", 1, "# Root\nintro\n## A\n\nB\n---\nbar", "# Root\nintro\n\nB\n---\nbar\n\n## A"],
      ["HTML at the trailing edge", 1, "# Root\n## A\n<div>a</div>\n\n## B\nbar\n## C", "# Root\n## B\nbar\n\n## A\n<div>a</div>\n\n## C"],
    ])("separates %s", (_label, first, input, expected) => {
      load(input);
      if (direction === "up") moveSection(first + 1, first);
      else moveSection(first, first + 1);
      const target = editor.state.doc;
      recordRenderedEdit(history, editor, "");
      sourceSelectionForSnapshot(editor, history.current);
      expect(history.past).toHaveLength(1);
      const source = textareaText(history.current.text);
      const disk = resolveSaveContent(true, original, () => source);
      editor.commands.setContent(splitFrontmatter(disk).body, false);
      expect(editor.state.doc.toJSON(), disk).toEqual(target.toJSON());
      expect(disk).toBe(expected);
      expect(travelEditHistory(history, false)?.text).toBe(input);
      expect(travelEditHistory(history, true)?.text).toBe(expected);
    });
  });

  it.each([1, 2])("retains the task spelling and reference across a Setext move from row %i", from => {
    const a = "A\n---\n[link][ref]";
    const b = "## B\n* [X] todo";
    const tail = '\n\n[ref]: https://example.org "title"\n';
    load("# Root\n\n" + a + "\n" + b + tail);
    moveSection(from, 3 - from);
    check("# Root\n\n" + b + "\n\n" + a + tail);
  });

  it.each([1, 2])("keeps CRLF, metadata and reference syntax when moving row %i", from => {
    const prefix = "\uFEFF---\r\ntitle: test\r\n---\r\n# Root\r\n";
    const a = 'A\r\n---\r\n* [X] [cat](/url "hover")';
    const b = "## B\r\n[dog][id]";
    const tail = '\r\n\r\n[id]: /dog "title"\r\n[unused]: /keep\r\n';
    load(prefix + a + "\r\n" + b + tail);
    moveSection(from, 3 - from);
    check(prefix + b + "\r\n\r\n" + a + tail);
  });

  it.each(["\r\n", "\r"])("preserves complete %j separators in an unnormalized snapshot", eol => {
    original = "# Root\nA\n---\nfoo\n## B\nbar".replace(/\n/g, eol);
    history = createEditHistory(original);
    editor.commands.setContent(original, false);
    attachRenderedState(history.current, editor.state);
    moveSection(2, 1);
    expect(history.current.text).toBe("# Root\n## B\nbar\n\nA\n---\nfoo".replace(/\n/g, eol));
    expect(parseSavedDoc(editor, saved())?.eq(editor.state.doc)).toBe(true);
  });

  it("separates a definition in the old gap from its new preceding paragraph", () => {
    const definition = '[id]: /dest "hover"\n[unused]: /other';
    load("# A\n" + definition + "\n# B\n[link][id]");
    moveSection(1, 0);
    check("# B\n[link][id]\n\n" + definition + "\n# A");
  });

  it("keeps a moved fence's info, code blank line and the other section's spelling", () => {
    const a = "# A\n* [X] first";
    const b = "# B\n~~~~md extra\nlast\n\n";
    load(a + "\n" + b);
    moveSection(1, 0);
    check(b + "~~~~\n" + a + "\n");
  });

  it.each([
    ["unclosed HTML", "# A\nfirst\n# B\n<!-- unfinished"],
    ["a change of reference target", "# A\n\n[id]: /one\n\n[a][id]\n\n# B\n\n[id]: /two\n\n[b][id]"],
  ])("refuses a move with %s without changing the document or history", (_case, input) => {
    load(input);
    const before = editor.state.doc;
    editor.on("update", ({ transaction }) => recordRenderedEdit(history, editor, "", transaction));
    expect(editor.can().moveSection(1, 0)).toBe(true);
    expect(editor.commands.moveSection(1, 0)).toBe(false);
    expect(editor.state.doc).toBe(before);
    expect(history.past).toHaveLength(0);
    check(original);
  });

  it("projects edits on both sides of chained moves in one history entry", () => {
    const a = "# A\n* [X] first";
    const b = "# B\n[cat][id]";
    const c = "# C\nlast";
    const tail = '\n\n[id]: /cat "title"';
    load([a, b, c].join("\n\n") + tail);
    editor.once("update", ({ transaction }) => recordRenderedEdit(history, editor, "", transaction));
    expect(editor.chain().insertContentAt(2, "!").moveSection(0, 1).moveSection(1, 2)
      .insertContentAt(2, "?").run()).toBe(true);
    check([b.replace("B", "B?"), c, a.replace("A", "A!")].join("\n\n") + tail);
    expect(history.past).toHaveLength(1);
    expect(travelEditHistory(history, false)?.text).toBe(original);
  });

  it.each([0, 2])("keeps the original Markdown in both sibling subtrees when moving row %i", from => {
    const a = '# Alpha\n\n[cat](https://example.com "hover")\n\n## child\n\n* [X] keep';
    const b = '# Bravo\n\n[cat][id]\n\n## sub\n\n![alt][pic]';
    const tail = '# Charlie\n\ntail\n\n[id]: https://example.org "ref title"\n[pic]: /p.png "picture"';
    load([a, b, tail].join("\n\n"));
    editor.on("update", ({ transaction }) => recordRenderedEdit(history, editor, "", transaction));
    expect(editor.commands.moveSection(from, 2 - from)).toBe(true);
    check([b, a, tail].join("\n\n"));
    expect(editor.commands.moveSection(0, 2)).toBe(true);
    check(original);
  });

  it("moves equal rendered sections with different spelling and keeps the result on the next edit", () => {
    const a = "# Same\n\n[cat][id]";
    const b = '# Same\n\n[cat](https://example.com "hover")';
    const tail = '[id]: https://example.com "hover"\n\n# Last\n\nend';
    load([a, b, tail].join("\n\n"));
    editor.once("update", ({ transaction }) => recordRenderedEdit(history, editor, "", transaction));
    expect(editor.commands.moveSection(0, 1)).toBe(true);
    const reordered = [b, a, tail].join("\n\n");
    check(reordered);
    change("!");
    check(reordered + "!");
    expect(travelEditHistory(history, false)?.text).toBe(reordered);
    expect(travelEditHistory(history, false)?.text).toBe(original);
  });

  it("keeps the section after a moved unterminated fence visible on reopen", () => {
    load("# A\n\nfirst\n\n# B\n\n~~~md\nlast");
    editor.once("update", ({ transaction }) => recordRenderedEdit(history, editor, "", transaction));
    expect(editor.commands.moveSection(1, 0)).toBe(true);
    expect(parseSavedDoc(editor, saved())?.eq(editor.state.doc)).toBe(true);
  });

  it("preserves the BOM, frontmatter, CRLF, references and internal spacing on a non-adjacent drag", () => {
    const prefix = "\uFEFF---\r\na: 1\r\n---\r\n";
    const a = "# A\r\nquoted \\*star\\*\r\n\r\n<!-- keep -->";
    const b = "# B\r\n\r\n$z$\r\n## child\r\n\r\n[ref][id]";
    const c = "# C\r\n\r\n* [X] a task";
    const defs = '\r\n\r\n[id]: /keep "the title"\r\n';
    load(prefix + [a, b, c].join("\r\n\r\n") + defs);
    editor.once("update", ({ transaction }) => recordRenderedEdit(history, editor, prefix, transaction));
    expect(editor.commands.moveSection(0, 3)).toBe(true);
    check(prefix + [b, c, a].join("\r\n\r\n") + defs);
  });

  it.each([
    ['inline title', '[link](https://example.com "hover")'],
    ['reference and definition', reference],
    ['invisible definitions', '[unused]: /keep "title"\n\n[other]: /also-keep'],
    ['comment', '<!-- keep me -->'],
    ['inline and display math', 'Eq $x+1$\n\n$$2+3$$'],
    ['nested math', '- one\n\n  $$x$$\n- two'],
    ['titled image references', '![alt][pic]\n\n[pic]: <images/a b.png> "hover"'],
    ['nested tasks', '* [X] done\n  * [ ] open\n* prose'],
    ['escapes and spaces', '\\[note]: keep\n\n\\*not emphasis\\*   &amp;   `x  y`'],
    ['fences', '~~~md meta\n```\n[id]: keep\n~~~'],
    ['table', '|head|title|\n|:---|---:|\n|a|b|'],
    ['setext', 'Heading\n======='],
    ['Unicode', '你好 👩🏽‍💻 e\u0301'],
  ])("keeps %s verbatim through an unrelated edit, undo, redo and reopen", (_label, prefix) => {
    load(prefix + "\n\ntail");
    change("!");
    check(original + "!");
    expect(travelEditHistory(history, false)?.text).toBe(original);
    expect(travelEditHistory(history, true)?.text).toBe(original + "!");
    change("?");
    check(original + "!?");
  });

  it.each([
    "a\r\n\r\nb\n\ntail\n",
    "p\r\rtail\r",
    "\uFEFF---\r\ntitle: Test\r\n---\r\n\r\ntail\r\n",
    "\uFEFF# Title\r\n\r\ntail\r\n",
    "a\n\n\ntail\n\n\n",
  ])("keeps BOM, line endings, separators and trailing whitespace in %j", (raw) => {
    load(raw);
    change("!");
    check(raw.replace("tail", "tail!"));
  });

  it.each([
    "[link][id] tail",
    "tail [link][id]",
    "![alt](<asset a.png> 'caption') tail",
    "<b>hi</b> $x$ [link][id] tail",
    "- [X] [link][id] tail",
    "> __bold__   tail",
    "\\[note]: keep   tail",
    "[tail][id] tail",
  ])("keeps unrelated in-block syntax when editing %s", (line) => {
    load(line + '\n\n[id]: /url "hover"\n\n[unused]: /keep');
    let at = -1;
    editor.state.doc.descendants((node, pos) => {
      if (node.isText && node.text?.includes("tail")) at = pos + node.text.indexOf("tail") + 4;
    });
    expect(at).toBeGreaterThan(0);
    change("!", at);
    const offset = original.lastIndexOf("tail") + 4;
    check(original.slice(0, offset) + "!" + original.slice(offset));
  });

  it("keeps definitions in gaps and the exact block between separate edits", () => {
    load('one\n\n' + reference + '\n\nthree');
    change("!", 4);
    change("?");
    check(original.replace("one", "one!") + "?");
  });

  it("restores the exact raw spelling after manually reversing an edit", () => {
    load(reference + "\n\ntail");
    change("!");
    const end = editor.state.doc.content.size - 1;
    change("", end - 1, end);
    check(original);
  });

  it("maps a rendered caret using the original definition and title bytes", () => {
    load(reference + "\n\ntail");
    editor.commands.setTextSelection(editor.state.doc.content.size - 1);
    attachRenderedState(history.current, editor.state);
    sourceSelectionForSnapshot(editor, history.current);
    expect(history.current.start).toBe(original.length);
    expect(history.current.end).toBe(original.length);
  });

  it.each(["<foo>", "$x$", "&amp;", "**dog**", "[link](/url)", "# heading", "😀 <i>猫</i>"])(
    "saves literal replacement text %j so it reopens as text",
    (literal) => {
      load("cat");
      change(literal, 1, 4);
      const parsed = parseSavedDoc(editor, saved());
      expect(parsed?.eq(editor.state.doc), saved()).toBe(true);
      expect(parsed?.textContent).toBe(literal);
    },
  );
});

describe("overlapping edits and source-only content", () => {
  it.each([
    "cat [link][id] cat",
    "* [X] cat [link][id]\n* [ ] cat",
    "> cat [link][id] cat",
    "cat  \\*literal\\* [link][id]   cat",
    'cat $x$ ![name](<img/a b.png> "T") <b>cat</b>',
    "cat __bold__   cat",
    "| cat | [link][id] |\n|:---|---:|\n| cat | cat |",
  ])("keeps syntax between Replace All matches in %s", (block) => {
    load(block + '\n\n[id]: /url "hover"\n\n[unused]: /keep');
    replaceAll("dog");
    check(original.replace(/cat/g, "dog"));
  });

  it.each(["$x$", "&amp;", "<foo>", "[new](url)", "**bold**"])(
    "preserves literal replacement %s on both sides of a reference",
    (value) => {
      load("cat [link][id] cat\n\n[id]: /url");
      replaceAll(value);
      expect(saved()).toContain("[link][id]");
      expect(parseSavedDoc(editor, saved())?.eq(editor.state.doc), saved()).toBe(true);
    },
  );

  it("can change just a task's checked state without reformatting every list item", () => {
    load('* [X] [link][id]\n* [ ] __keep__\n\n[id]: /url "T"');
    const item = editor.state.doc.firstChild!.firstChild!;
    editor.view.dispatch(editor.state.tr.setNodeMarkup(1, undefined, { ...item.attrs, checked: false }));
    recordRenderedEdit(history, editor, "");
    check(original.replace("[X]", "[ ]"));
  });

  it("retains the definition after replacing a reference label", () => {
    load(reference);
    change("different", 1, 5);
    check(original.replace("[link]", "[different]"));
  });

  it("preserves an unused definition in an otherwise empty document", () => {
    load("[unused]: /external");
    change("hello");
    check("[unused]: /external\n\nhello");
  });

  it("preserves the first and last blocks around an inserted paragraph", () => {
    load(reference + "\n\n__last__");
    const insert = editor.schema.node("paragraph", null, editor.schema.text("middle"));
    editor.view.dispatch(editor.state.tr.insert(editor.state.doc.firstChild!.nodeSize, insert));
    recordRenderedEdit(history, editor, "");
    expect(saved()).toContain("[link][id]");
    expect(saved()).toContain('[id]: https://example.com "hover"');
    expect(saved()).toContain("__last__");
    expect(parseSavedDoc(editor, saved())?.eq(editor.state.doc)).toBe(true);
  });

  it("preserves spelling in a surviving block when a preceding block is removed", () => {
    load("one\n\n" + reference);
    editor.view.dispatch(editor.state.tr.delete(0, editor.state.doc.firstChild!.nodeSize));
    recordRenderedEdit(history, editor, "");
    check(reference);
  });

  it("keeps all remaining references when the first two paragraphs are joined", () => {
    load("first\n\n[link][id] tail\n\n[id]: /url");
    editor.view.dispatch(editor.state.tr.join(editor.state.doc.firstChild!.nodeSize));
    recordRenderedEdit(history, editor, "");
    check("first[link][id] tail\n\n[id]: /url");
  });
});

describe("independent edits within one source region", () => {
  function addParagraph(text: string, at = editor.state.doc.content.size) {
    const node = editor.schema.node("paragraph", null, editor.schema.text(text));
    const tr = editor.state.tr.insert(at, node);
    editor.view.dispatch(tr);
    recordRenderedEdit(history, editor, "", tr);
  }

  it.each(["[id]: /new", "[id]", "[change][id]", "<foo>", "![img](x)", "$x$", "&amp;", "# title"])(
    "never lets a literal inserted paragraph %j change an existing link", (text) => {
      load('See [docs][id]\n\n[id]: /old "hover"');
      addParagraph(text);
      expect(saved()).toContain('See [docs][id]');
      expect(saved()).toContain('[id]: /old "hover"');
      expect(parseSavedDoc(editor, saved())?.eq(editor.state.doc), saved()).toBe(true);
    },
  );

  it.each(["\\$x\\$", "&lt;tag&gt;", "\\*stars\\*", "![pic][id]", "a    space"])("keeps %s and a reference intact across typing and a change of marks", (middle) => {
    load("foo [docs][id] " + middle + ' bar\n\n[id]: /doc "title"');
    change("!", 4);
    const end = editor.state.doc.content.size - 1;
    const tr = editor.state.tr.addMark(end - 3, end, editor.schema.marks.bold!.create());
    editor.view.dispatch(tr);
    recordRenderedEdit(history, editor, "", tr);
    check(original.replace("foo", "foo!").replace("bar", "**bar**"));
  });

  it.each(["\\$x\\$", "&lt;tag&gt;", "\\*stars\\*", "\\[literal\\]", "a    space", "&#8364;"])(
    "keeps the raw text %s between replacements in one text leaf", (middle) => {
      load("cat " + middle + " cat");
      editor.chain().setSearchTerm("cat").replaceAllMatches("dog").clearDecorations().run();
      recordRenderedEdit(history, editor, "");
      check(original.replace(/cat/g, "dog"));
    },
  );

  it("preserves a nested definition after a checkbox change and typing", () => {
    load("- [ ] foo\n- [ ] bar\n\n  [id]: /doc\n\nSee [read][id]");
    const item = editor.state.doc.firstChild!.firstChild!;
    const tr = editor.state.tr.setNodeMarkup(1, undefined, { ...item.attrs, checked: true });
    editor.view.dispatch(tr);
    recordRenderedEdit(history, editor, "", tr);
    editor.state.doc.descendants((node, pos) => {
      if (node.isText && node.text === "bar") change("!", pos + 3);
    });
    check(original.replace("[ ] foo", "[x] foo").replace("bar", "bar!"));
  });

  it.each(["> quote\n>\n> [id]: /doc 'title'", "- item\n\n  [id]: /doc 'title'"])(
    "keeps a reference used by another block when deleting its original container %s", (container) => {
      load(container + "\n\nSee [read][id]");
      const tr = editor.state.tr.delete(0, editor.state.doc.firstChild!.nodeSize);
      editor.view.dispatch(tr);
      recordRenderedEdit(history, editor, "", tr);
      expect(saved()).toContain("See [read][id]");
      expect(saved()).toContain("[id]: /doc 'title'");
      expect(parseSavedDoc(editor, saved())?.eq(editor.state.doc), saved()).toBe(true);
    },
  );

  it.each(["First\n# Mid\nLast", "# Mid\nLast", "First\n# Mid", "First\n\n# Mid\n\nLast"])(
    "keeps separate paragraphs after removing a heading in %j", (raw) => {
      load(raw);
      editor.state.doc.forEach((node, pos) => {
        if (node.type.name !== "heading") return;
        const tr = editor.state.tr.setNodeMarkup(pos, editor.schema.nodes.paragraph!);
        editor.view.dispatch(tr);
        recordRenderedEdit(history, editor, "", tr);
      });
      check(raw.replace("# Mid", "Mid").replace(/\n+/g, "\n\n"));
    },
  );

  it("keeps the paragraphs on both sides of a deleted heading separate", () => {
    load("First\n# Mid\nLast");
    const start = editor.state.doc.firstChild!.nodeSize;
    const tr = editor.state.tr.delete(start, start + editor.state.doc.child(1).nodeSize);
    editor.view.dispatch(tr);
    recordRenderedEdit(history, editor, "", tr);
    check("First\n\nLast");
  });

  it.each(["    ", "\t", "---\ntitle: Hi\n---", "[unused]: /doc"])(
    "keeps text typed into %j from becoming code or metadata", (prefix) => {
      load(prefix);
      change("hello");
      expect(saved().startsWith(prefix)).toBe(true);
      expect(parseSavedDoc(editor, splitFrontmatter(saved()).body)?.eq(editor.state.doc), saved()).toBe(true);
    },
  );
});

describe("sequential rich edits", () => {
  it("retains earlier formatting, literal punctuation and references after a later edit on the other side", () => {
    load("foo [docs][id] \\$x\\$ bar\n\n[id]: /docs 'Title'");
    change("!", 4);
    const end = editor.state.doc.content.size - 1;
    const tr = editor.state.tr.addMark(end - 3, end, editor.schema.marks.bold!.create());
    editor.view.dispatch(tr);
    recordRenderedEdit(history, editor, "", tr);
    change("X", 1);
    change("Y", 2);
    check(original.replace("foo", "XYfoo!").replace("bar", "**bar**"));
  });

  it("retains the exact original spelling when edits are reversed after a materialized checkpoint", () => {
    load("__old__ and [docs][id]\n\n[id]: /docs");
    editor.view.dispatch(editor.state.tr.removeMark(1, 4, editor.schema.marks.bold!));
    recordRenderedEdit(history, editor, "");
    check(original.replace("__old__", "old"));
    editor.view.dispatch(editor.state.tr.addMark(1, 4, editor.schema.marks.bold!.create()));
    recordRenderedEdit(history, editor, "");
    check(original);
  });

  it("keeps a multiline nested reference when deleting a list, ignoring lookalikes inside code", () => {
    load('~~~text\n[id]: /example\n~~~\n\n- sample\n\n  [id]: <a b>\n    "original"\n\n[link][id]');
    const from = editor.state.doc.firstChild!.nodeSize;
    editor.view.dispatch(editor.state.tr.delete(from, from + editor.state.doc.child(1).nodeSize));
    recordRenderedEdit(history, editor, "");
    expect(saved()).toContain('~~~text\n[id]: /example\n~~~');
    expect(saved()).toContain("[link][id]");
    expect(saved()).toContain('[id]: <a b>');
    expect(parseSavedDoc(editor, saved())?.eq(editor.state.doc)).toBe(true);
  });

  it("does not treat private-use marker lookalikes as the selected text", () => {
    load("\ue000markdStart\ue001 prefix \ue000markdEnd\ue001\n\ntail");
    editor.commands.setTextSelection(editor.state.doc.content.size - 1);
    attachRenderedState(history.current, editor.state);
    sourceSelectionForSnapshot(editor, history.current);
    expect(history.current.start).toBe(original.length);
    expect(history.current.end).toBe(original.length);
  });

  it.each([" ", "  ", "!", " $$$", " &amp;"])(
    "keeps every preceding byte while appending %j to a reference paragraph", (suffix) => {
      load("[docs][id] \\$x\\$ tail\n\n[id]: /docs 'Title'");
      change(suffix);
      expect(saved().startsWith("[docs][id] \\$x\\$ tail")).toBe(true);
      expect(saved()).toContain("[id]: /docs 'Title'");
    },
  );
});

describe("precise rich edit locations", () => {
  it("edits only the middle repeated link label", () => {
    load("[x][id] [x][id] [x][id]\n\n[id]: /doc 'caption'");
    change("!", 4);
    check(original.replace(" [x][id] ", " [x!][id] "));
  });

  it("changes a task next to code containing a lookalike marker", () => {
    load("* [ ] first\n\n  ~~~text\n  - [x] code example\n  ~~~\n\n* [ ] [read][id]\n\n[id]: /page");
    let pos = -1;
    editor.state.doc.descendants((node, offset) => {
      if (node.type.name === "taskItem") pos = offset;
    });
    expect(pos).toBeGreaterThan(1);
    editor.view.dispatch(editor.state.tr.setNodeMarkup(pos, undefined, { checked: true }));
    recordRenderedEdit(history, editor, "");
    check(original.replace("[ ] [read]", "[x] [read]"));
  });

  it.each(["alphaBeta", "alpha beta"])("keeps the unedited item intact when splitting %s", word => {
    load("* [read][id]\n* " + word + "\n\n[id]: /doc 'title'");
    let pos = -1;
    editor.state.doc.descendants((node, at) => {
      if (node.text === word) pos = at + 5;
    });
    editor.commands.setTextSelection(pos);
    expect(editor.commands.splitListItem("listItem")).toBe(true);
    recordRenderedEdit(history, editor, "");
    const expected = original.replace("alpha", "alpha\n* ");
    if (word === "alphaBeta") {
      check(expected);
    } else {
      // The existing space becomes part of the list marker on import. It
      // must survive on disk and the reopened third item still reads beta.
      expect(saved()).toBe(expected);
      const list = parseSavedDoc(editor, saved())!.firstChild!;
      expect(list.child(0).eq(editor.state.doc.firstChild!.child(0))).toBe(true);
      expect(list.child(1).textContent).toBe("alpha");
      expect(list.child(2).textContent).toBe("beta");
    }
  });
});

it("does not keep installing tokenizer rules during Replace All and source validation", () => {
  load(Array.from({ length: 24 }, (_, i) => "cat $x$ " + i).join("\n\n"));
  const md = editor.storage.markdown.parser.md;
  // Let the first source mapping install its reference observer.
  sourceSelectionForSnapshot(editor, history.current);
  const counts = () => [md.core, md.block, md.inline].map(parser => parser.ruler.getRules("").length);
  const before = counts();
  editor.chain().setSearchTerm("cat").replaceAllMatches("dog").clearDecorations().run();
  recordRenderedEdit(history, editor, "");
  check(original.replace(/cat/g, "dog"));
  expect(counts()).toEqual(before);
});

it.each([false, true])("preserves first-definition wins when deleting a container (nested first %s)", nestedFirst => {
  const nested = "> remove this\n>\n> [LABEL]: /nested 'nested'";
  const top = "[label]: /first 'first'";
  load((nestedFirst ? [nested, top] : [top, nested]).join("\n\n") + "\n\n[link][label]");
  editor.view.dispatch(editor.state.tr.delete(0, editor.state.doc.firstChild!.nodeSize));
  recordRenderedEdit(history, editor, "");
  expect(saved()).toContain("[LABEL]: /nested 'nested'");
  expect(saved()).toContain(top);
  expect(saved()).toContain("[link][label]");
  expect(parseSavedDoc(editor, saved())?.eq(editor.state.doc), saved()).toBe(true);
});

it("retains reference spellings when dropping a heading prefix", () => {
  load("# [see][id] __bar__ \\$x\\$\n\n[id]: /doc 'hint'");
  editor.view.dispatch(editor.state.tr.setNodeMarkup(0, editor.schema.nodes.paragraph!));
  recordRenderedEdit(history, editor, "");
  check(original.slice(2));
});

it("preserves the surviving spelling when deleting one of two identically rendered paragraphs", () => {
  load("[link][id]\n\n[link](/doc)\n\n[id]: /doc");
  editor.view.dispatch(editor.state.tr.delete(0, editor.state.doc.firstChild!.nodeSize));
  recordRenderedEdit(history, editor, "");
  check("[link](/doc)\n\n[id]: /doc");
});

it("adds a single paragraph separator when inserting at the beginning", () => {
  load("[link][id]\n\n[id]: /doc");
  const paragraph = editor.schema.nodes.paragraph!.create(null, editor.schema.text("start"));
  editor.view.dispatch(editor.state.tr.insert(0, paragraph));
  recordRenderedEdit(history, editor, "");
  check("start\n\n" + original);
});

describe("repeated words in source-only syntax", () => {
  it.each([
    '![cat][id]', '![pic](<art cat.gif> "cat")', '[name](https://example.org "cat")',
    '<!-- cat -->', '$cat$', '   ', '\\*', '&amp;',
  ])("changes only visible text around %s", hidden => {
    load("__cat__ " + hidden + " [cat][id]\n\n[id]: /file 'cat'");
    replaceAll("dog");
    check("__dog__ " + hidden + " [dog][id]\n\n[id]: /file 'cat'");
  });

  it.each(["   ", "\\*", "&amp;", "&#x21;"])("preserves the spelling of short gaps like %s", gap => {
    load("* [X] cat " + gap + " cat and cat " + gap + " cat");
    replaceAll("dog");
    check(original.replace(/cat/g, "dog"));
  });
});

describe("the replacement transaction", () => {
  it.each(["cater", "one kitten", "dog", "🐈"])("keeps markup and spacing for %s", replacement => {
    load("xx cat [name][id] cat     cat ![cat][id] [cat][id]\n\n[id]: /file 'cat'");
    replaceAll(replacement);
    check(("xx ZZZ [name][id] ZZZ     ZZZ ![cat][id] [ZZZ][id]\n\n[id]: /file 'cat'").replace(/ZZZ/g, replacement));
  });

  it("deletes linked text and a plain match without flattening neighboring references", () => {
    load("xx [cat][id] [name][id] cat yy\n\n[id]: /file 'cat'");
    replaceAll("");
    expect(saved()).toBe("xx  [name][id]  yy\n\n[id]: /file 'cat'");
    expect(parseSavedDoc(editor, saved())!.textContent).toBe("xx name yy");
  });
});

it.each(["[name][id]", "![cat][id]"])("retains %s when deletion leaves whitespace at a task edge", node => {
  load("* [X] cat " + node + " cat yy\n\n[id]: /file 'cat'");
  replaceAll("");
  expect(saved()).toBe("* [X]  " + node + "  yy\n\n[id]: /file 'cat'");
  const reopened = parseSavedDoc(editor, saved())!.firstChild!.firstChild!;
  expect(reopened.attrs.checked).toBe(true);
  const inline = reopened.firstChild!.firstChild!;
  expect(inline.type.name === "image" ? inline.attrs.title : inline.marks[0]?.attrs.title).toBe("cat");
});

it.each(["cat", "c[aA]t", "c(?:at|ats)"])("preserves mixed spellings inside and outside %s matches", pattern => {
  load('__cat__ [name](https://example.org "Cat") <!-- Cat --> [Cat][id]\n\n* [X] cat     CAT\n\n[id]: /doc "Cat"');
  editor.once("update", ({ transaction }) => recordRenderedEdit(history, editor, "", transaction));
  editor.chain().setSearchOptions({
    searchTerm: pattern, useRegex: pattern !== "cat", caseSensitive: false, wholeWord: false,
  }).replaceAllMatches("dog").clearDecorations().run();
  check('__dog__ [name](https://example.org "Cat") <!-- Cat --> [dog][id]\n\n* [X] dog     dog\n\n[id]: /doc "Cat"');
});
