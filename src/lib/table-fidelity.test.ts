import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Editor } from "@tiptap/core";
import { Markdown } from "tiptap-markdown";
import { getExtensions } from "./editor-extensions";
import { renderSourceHtml } from "./source-html";

const table = "| A | B |\n| --- | --- |\n| left | right |";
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

function selectLeft() {
  let pos = -1;
  editor.state.doc.descendants((node, start) => {
    if (node.text === "left") pos = start + 2;
  });
  expect(pos).toBeGreaterThan(0);
  editor.commands.setTextSelection(pos);
}

function parseHTML(html: string) {
  return new DOMParser().parseFromString(html, "text/html");
}

describe("tables that cannot be written as GFM", () => {
  it("saves both rows after Toggle Header Row and reopens the HTML as inert source", () => {
    editor.commands.setContent(table + "\n\ntail", false);
    selectLeft();
    expect(editor.commands.toggleHeaderRow()).toBe(true);
    const markdown = editor.storage.markdown.getMarkdown();
    const html = parseHTML(markdown);
    expect(html.querySelectorAll("tr")).toHaveLength(2);
    expect(html.querySelector("th")).toBeNull();
    expect(Array.from(html.querySelectorAll("td"), td => td.textContent)).toEqual(["A", "B", "left", "right"]);

    editor.commands.setContent(markdown, false);
    expect(editor.state.doc.firstChild!.type.name).toBe("rawBlockHTML");
    expect(editor.state.doc.lastChild!.textContent).toBe("tail");
    expect(editor.storage.markdown.getMarkdown()).toBe(markdown);
    expect(parseHTML(editor.getHTML()).querySelector("table")).toBeNull();
  });

  it("preserves split cell paragraphs and the enclosing blockquote", () => {
    editor.commands.setContent(table.replace(/^/gm, "> ") + "\n\ntail", false);
    selectLeft();
    expect(editor.commands.splitBlock()).toBe(true);
    const markdown = editor.storage.markdown.getMarkdown() as string;
    const quoted = markdown.split("\n\ntail")[0]!;
    expect(quoted.split("\n").every(line => line.startsWith("> "))).toBe(true);
    const html = parseHTML(quoted.replace(/^> /gm, ""));
    expect(Array.from(html.querySelectorAll("td:first-child p"), p => p.textContent)).toEqual(["le", "ft"]);
    editor.commands.setContent(markdown, false);
    expect(editor.state.doc.firstChild!.firstChild!.type.name).toBe("rawBlockHTML");
    expect(editor.storage.markdown.getMarkdown()).toBe(markdown);
  });

  it("keeps a multiline code cell intact without creating a second Markdown block", () => {
    editor.commands.setContent(table, false);
    selectLeft();
    expect(editor.commands.setCodeBlock({ language: "txt" })).toBe(true);
    editor.view.dispatch(editor.state.tr.insertText("\n\n# title\n"));
    const markdown = editor.storage.markdown.getMarkdown();
    expect(parseHTML(markdown).querySelector("pre code")?.textContent).toBe("le\n\n# title\nft");
    editor.commands.setContent(markdown, false);
    expect(editor.state.doc.childCount).toBe(1);
    expect(editor.state.doc.firstChild!.type.name).toBe("rawBlockHTML");
    expect(editor.storage.markdown.getMarkdown()).toBe(markdown);
  });

  it("never promotes raw tags inside cells or authored table HTML to live elements", () => {
    const tag = '<img src=x onerror="evil()">';
    const authored = `<table><tr><td>${tag}</td></tr></table>`;
    editor.commands.setContent(table.replace("right", tag) + "\n\n" + authored, false);
    selectLeft();
    expect(editor.commands.toggleHeaderRow()).toBe(true);
    const markdown = editor.storage.markdown.getMarkdown() as string;
    expect(markdown.endsWith(authored)).toBe(true);
    const fallback = parseHTML(markdown.slice(0, -authored.length));
    expect(fallback.querySelector("img, [onerror]")).toBeNull();
    expect(fallback.querySelector("[data-raw-html]")?.textContent).toBe(tag);
    editor.commands.setContent(markdown, false);
    expect(editor.storage.markdown.getMarkdown()).toBe(markdown);
    for (const html of [editor.getHTML(), renderSourceHtml(editor, markdown)!]) {
      expect(parseHTML(html).querySelector("table, img, [onerror]")).toBeNull();
    }
  });
});
