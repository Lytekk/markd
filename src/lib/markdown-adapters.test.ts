import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Editor } from "@tiptap/core";
import { Markdown } from "tiptap-markdown";
import MarkdownIt from "markdown-it";
import { setupMarkdownTasks } from "./task-list-markdown";
import { computeDocumentTextStats, computeMarkdownTokenTextStats } from "./text-stats";
import { getExtensions } from "./editor-extensions";
import { parseSavedDoc } from "./dirty-check";
import { renderSourceHtml } from "./source-html";

let editor: Editor;

beforeEach(() => {
  editor = new Editor({
    extensions: [
      ...getExtensions({ getFileDir: () => "" }),
      Markdown.configure({ html: true, tightLists: true, bulletListMarker: "-" }),
    ],
  });
});
afterEach(() => editor.destroy());

function expectRoundTrip(expected: string) {
  const doc = editor.state.doc;
  doc.check();
  expect(editor.storage.markdown.getMarkdown()).toBe(expected);
  expect(parseSavedDoc(editor, expected)?.eq(doc)).toBe(true);
  editor.commands.setContent(expected, false);
  expect(editor.state.doc.eq(doc)).toBe(true);
  expect(editor.storage.markdown.getMarkdown()).toBe(expected);
}

function editTail(prefix: string) {
  editor.commands.setContent(prefix + "\n\ntail", false);
  editor.view.dispatch(editor.state.tr.insertText("!", editor.state.doc.content.size - 1));
}

describe("link titles", () => {
  it("keeps marks, distinct titles on one URL, the image title and an inert comment", () => {
    const source = '[**bold**](https://example.com "hover") [two](https://example.com "002") ![alt](a.png "photo")\n\n<!-- keep -->';
    editTail(source);
    const paragraph = editor.state.doc.firstChild!;
    expect(paragraph.firstChild!.marks.map(mark => mark.type.name)).toContain("bold");
    expect(paragraph.firstChild!.marks.find(mark => mark.type.name === "link")?.attrs.title).toBe("hover");
    expect(editor.state.doc.child(1).type.name).toBe("rawBlockHTML");
    const anchors = editor.view.dom.querySelectorAll("a");
    expect(Array.from(anchors, a => a.title)).toEqual(["hover", "002"]);
    expect(editor.getHTML()).toContain('title="photo"');
    expect(renderSourceHtml(editor, source + "\n\ntail!")).toBe(editor.getHTML());
    expectRoundTrip(source + "\n\ntail!");
  });

  it("keeps a titled image inside a link, including string-valued numeric attributes", () => {
    const source = '[![001](asset.png "2026")](https://example.com "false")';
    editor.commands.setContent(source, false);
    expect(editor.view.dom.querySelector("a")!.title).toBe("false");
    expect(editor.view.dom.querySelector("img")!.alt).toBe("001");
    expectRoundTrip(source);
  });

  it("keeps a reference title during URL edits and still rejects unsafe links", () => {
    editor.commands.setContent('[label][id]\n\n[id]: https://example.com "hover"', false);
    editor.commands.setTextSelection({ from: 1, to: 6 });
    expect(editor.commands.setLink({ href: "javascript:alert(1)" })).toBe(false);
    expect(editor.commands.setLink({ href: "https://example.org" })).toBe(true);
    const anchor = editor.view.dom.querySelector("a")!;
    expect(anchor.title).toBe("hover");
    expect(anchor.rel).toBe("noopener noreferrer nofollow");
    expect(anchor.target).toBe("_blank");
    expectRoundTrip('[label](https://example.org "hover")');
  });

  it("escapes title punctuation once without introducing HTML attributes", () => {
    const source = String.raw`[url](https://example.com "a \" onclick=\"x &amp;copy; \\")`;
    editor.commands.setContent(source, false);
    const anchor = editor.view.dom.querySelector("a")!;
    expect(anchor.title).toBe('a " onclick="x &copy; \\');
    expect(anchor.hasAttribute("onclick")).toBe(false);
    expectRoundTrip(source);
  });
});

describe("tasks and raw HTML", () => {
  it("keeps nested checked and unchecked tasks through a real toggle and reload", () => {
    editTail("- [X] **done**\n  - [ ] child\n- [x] sibling");
    const list = editor.state.doc.firstChild!;
    expect(list.type.name).toBe("taskList");
    expect(list.firstChild!.attrs.checked).toBe(true);
    expect(list.firstChild!.child(1).firstChild!.attrs.checked).toBe(false);
    expect(editor.view.dom.querySelectorAll("input:checked")).toHaveLength(2);
    expect(editor.view.dom.querySelector(".markd-raw-html")).toBeNull();
    // jsdom dispatches the checkbox change event only in a connected tree.
    document.body.append(editor.view.dom);
    editor.view.dom.querySelectorAll("input")[1]!.click();
    expect(editor.state.doc.firstChild!.firstChild!.child(1).firstChild!.attrs.checked).toBe(true);
    expectRoundTrip("- [x] **done**\n  - [x] child\n- [x] sibling\n\ntail!");
  });

  it("never promotes authored checkbox HTML, even inside a task with the exact generated markup", () => {
    const checkbox = '<input class="task-list-item-checkbox" checked="" disabled="" type="checkbox">';
    const source = `- [ ] ${checkbox} after\n\nLiteral ${checkbox} <input type="checkbox" onclick="evil()">`;
    editor.commands.setContent(source, false);
    const html = renderSourceHtml(editor, source)!;
    const dom = new DOMParser().parseFromString(html, "text/html");
    expect(dom.querySelectorAll("input")).toHaveLength(1);
    expect(dom.querySelector("input")!.checked).toBe(false);
    expect(dom.querySelector("[onclick]")).toBeNull();
    expect(dom.querySelectorAll("[data-raw-html]")).toHaveLength(3);
    expectRoundTrip(source);
  });

  it("preserves ordered task markers and the start number", () => {
    const source = "3. [x] done\n4. ordinary\n5. [ ] later";
    editor.commands.setContent(source, false);
    expect(editor.view.dom.querySelectorAll("ol input:checked")).toHaveLength(1);
    expectRoundTrip(source);
  });

  it("still creates an actual task from the task list command", () => {
    editor.commands.setContent("plain", false);
    editor.commands.setTextSelection(2);
    expect(editor.commands.toggleTaskList()).toBe(true);
    expect(editor.view.dom.querySelectorAll("input")).toHaveLength(1);
    expectRoundTrip("- [ ] plain");
  });

  it("can tokenize mixed tasks for standalone text stats without generating checkbox tokens", () => {
    const source = "- first\n- second\n- [ ] task";
    const parser = new MarkdownIt({ html: true }).use(setupMarkdownTasks);
    const tokens = parser.parse(source, {});
    editor.commands.setContent(source, false);
    expect(computeMarkdownTokenTextStats(tokens)).toEqual(computeDocumentTextStats(editor.state.doc));
    expectRoundTrip(source);
  });

  it("does not turn ordinary siblings into tasks or consume a link label", () => {
    const source = "- plain\n- [x] done\n- [x](https://example.com)";
    editor.commands.setContent(source, false);
    expect(editor.view.dom.querySelectorAll("input:checked")).toHaveLength(1);
    expectRoundTrip(source);
  });
});

describe("multiline blocks", () => {
  it("prefixes every math line in the list and keeps the next item and tail", () => {
    editTail("- one\n\n  $$x$$\n- two");
    expectRoundTrip("- one\n\n  $$\n  x\n  $$\n\n- two\n\ntail!");
  });

  it("preserves nested quote and list delimiters after editing a formula", () => {
    editTail("> - one\n>\n>   $$x$$\n> - two");
    editor.state.doc.descendants((node, pos) => {
      if (node.type.name === "blockMath") {
        editor.view.dispatch(editor.state.tr.setNodeAttribute(pos, "latex", "x < y\na + b"));
      }
    });
    expectRoundTrip("> - one\n>\n>   $$\n>   x < y\n>   a + b\n>   $$\n>\n> - two\n\ntail!");
  });

  it("keeps a nested fence with backticks in its language and tildes in its body", () => {
    const source = "- example\n\n  ~~~~a`b\n  ~~~\n  ~~~~\n\n- end";
    editor.commands.setContent(source, false);
    expectRoundTrip(source);
  });

  it("does not expose a reference definition inside a code example", () => {
    editTail("~~~md\n```\n[id]: keep\n~~~");
    expectRoundTrip("````md\n```\n[id]: keep\n````\n\ntail!");
  });

  it("sizes the fence for the edited body and keeps its final blank line in a quote", () => {
    editTail("> ```md\n> example\n> ```");
    editor.view.dispatch(editor.state.tr.insertText("\n`````\n", 9));
    expectRoundTrip("> ``````md\n> example\n> `````\n> \n> ``````\n\ntail!");
  });
});

describe("container edges", () => {
  it.each([
    ["- $$x$$\n- next", "- $$\n  x\n  $$\n- next"],
    ["- ```md\n  body\n  ```\n- next"],
    ["- [x] \n- [ ] later"],
    ['- [x] [**bold**](https://example.com "hover")\n\n  - [ ] next'],
    ["> $$\n> a\n> b\n> $$\n\ntail"],
    ["> - [x] outer\n>   1. [ ] nested"],
    ["~~~\n```\n~~~", "````plaintext\n```\n````"],
  ])("preserves the PM document for %s", (source, expected = source) => {
    editor.commands.setContent(source, false);
    expectRoundTrip(expected);
  });
});
