import { afterEach, describe, it, expect } from "vitest";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { OutlineHeading } from "@/lib/outline-heading";
import { extractHeadings, SectionCommands } from "@/lib/section-commands";
import { OutlinePanel } from "./OutlinePanel";
import { clampActiveHeading } from "@/lib/outline-active";

describe("OutlinePanel", () => {
  it("is exported as a function component", () => {
    expect(typeof OutlinePanel).toBe("function");
  });
});

describe("clampActiveHeading (scroll-spy edge clamping)", () => {
  it("forces the first heading at the very top, ignoring the 40%-line candidate", () => {
    expect(clampActiveHeading(3, 5, true, false)).toBe(0);
  });

  it("forces the last heading at the very bottom", () => {
    expect(clampActiveHeading(1, 5, false, true)).toBe(4);
  });

  it("uses the candidate when not at an extreme", () => {
    expect(clampActiveHeading(2, 5, false, false)).toBe(2);
  });

  it("prefers top over bottom when both are true (tiny doc that fits)", () => {
    expect(clampActiveHeading(3, 5, true, true)).toBe(0);
  });

  it("returns 0 for an empty outline", () => {
    expect(clampActiveHeading(0, 0, false, false)).toBe(0);
  });
});

describe("Outline section moves", () => {
  let editor: Editor;
  const nested = "<h1>Alpha</h1><p>body Alpha</p><h2>child A</h2><p>body child A</p>" +
    "<h1>Bravo</h1><p>body Bravo</p><h1>Charlie</h1><p>body Charlie</p>";

  function mount(content: string) {
    editor = new Editor({ extensions: [StarterKit, SectionCommands, OutlineHeading], content });
    return render(<OutlinePanel editor={editor} />);
  }

  afterEach(() => {
    cleanup();
    editor.destroy();
    localStorage.removeItem("markd-outline-collapsed");
  });

  const rows = () => Array.from(document.querySelectorAll<HTMLElement>(".markd-outline-item"));
  const order = () => extractHeadings(editor).map(h => h.text);
  const press = (key: string) => fireEvent.keyDown(document.activeElement!, { key, altKey: true });

  it.each([false, true])("swaps a parent and its next sibling in either direction (collapsed %s)", collapsed => {
    const panel = mount(nested);
    if (collapsed) fireEvent.click(panel.getByRole("button", { name: "Collapse section" }));
    const original = editor.getHTML();
    const bravo = panel.getByText("Bravo").closest<HTMLElement>(".markd-outline-item")!;
    bravo.focus();
    press("ArrowUp");
    expect(order()).toEqual(["Bravo", "Alpha", "child A", "Charlie"]);
    expect(document.activeElement).toBe(rows()[0]);
    expect(!!panel.queryByText("child A")).toBe(!collapsed);
    press("ArrowDown");
    expect(editor.getHTML()).toBe(original);
    expect(document.activeElement).toBe(rows()[collapsed ? 1 : 2]);
    rows()[0]!.focus();
    press("ArrowDown");
    expect(order()).toEqual(["Bravo", "Alpha", "child A", "Charlie"]);
    expect(document.activeElement).toBe(rows()[1]);
    expect(!!panel.queryByText("child A")).toBe(!collapsed);
  });

  it.each([
    ["ArrowDown", 0, 2, ["B", "C", "A"]],
    ["ArrowUp", 2, 0, ["C", "A", "B"]],
  ] as const)("keeps the moved row focused for repeated Alt+%s", (key, start, end, result) => {
    mount("<h1>A</h1><p>body A</p><h1>B</h1><p>body B</p><h1>C</h1><p>body C</p>");
    rows()[start]!.focus();
    press(key);
    expect.soft(document.activeElement).toBe(rows()[1]);
    press(key);
    expect(order()).toEqual(result);
    expect(document.activeElement).toBe(rows()[end]);
    press(key);
    expect(order()).toEqual(result);
  });

  it("keeps duplicate labels distinct across unequal subtrees and respects both parent boundaries", () => {
    const first = "<h2>Same</h2><p>short</p><h4>Leaf</h4>";
    const second = "<h2>Same</h2><p>a much longer body</p><h3>Branch</h3><h4>Tip</h4>";
    const last = "<h2>Last</h2><p>tail</p>";
    const prefix = "<h1>P</h1>";
    const suffix = "<h1>Q</h1><h2>Other</h2>";
    const original = prefix + first + second + last + suffix;
    mount(original);
    rows()[1]!.focus();
    press("ArrowUp");
    expect(editor.getHTML()).toBe(original);
    press("ArrowDown");
    expect(editor.getHTML()).toBe(prefix + second + first + last + suffix);
    expect(document.activeElement).toBe(rows()[4]);
    press("ArrowDown");
    expect(editor.getHTML()).toBe(prefix + second + last + first + suffix);
    expect(document.activeElement).toBe(rows()[5]);
    press("ArrowDown");
    expect(editor.getHTML()).toBe(prefix + second + last + first + suffix);
    press("ArrowUp");
    press("ArrowUp");
    expect(document.activeElement).toBe(rows()[1]);
    expect(editor.getHTML()).toBe(original);
  });

  it("tracks a particular occurrence even if two headings share an immutable node", () => {
    mount("<h1>A</h1><p>first</p><h1>B</h1><p>second</p><h1>C</h1>");
    const doc = editor.state.doc;
    const pos = extractHeadings(editor)[1]!.pos;
    act(() => { editor.view.dispatch(editor.state.tr.replaceWith(pos, pos + doc.child(2).nodeSize, doc.child(0))); });
    expect(editor.state.doc.child(0)).toBe(editor.state.doc.child(2));
    rows()[1]!.focus();
    press("ArrowDown");
    expect(editor.getHTML()).toBe("<h1>A</h1><p>first</p><h1>C</h1><h1>A</h1><p>second</p>");
    expect(document.activeElement).toBe(rows()[2]);
  });

  it("keeps a collapsed parent's button focused and follows its fold through undo/redo", () => {
    const panel = mount(nested);
    const button = panel.getByRole("button");
    fireEvent.click(button);
    button.focus();
    press("ArrowDown");
    expect(document.activeElement).toBe(rows()[1]!.querySelector("button"));
    press("ArrowDown");
    expect(document.activeElement).toBe(rows()[2]!.querySelector("button"));
    expect(order()).toEqual(["Bravo", "Charlie", "Alpha", "child A"]);
    expect(panel.queryByText("child A")).toBeNull();
    act(() => { editor.commands.undo(); });
    expect(panel.queryByText("child A")).toBeNull();
    act(() => { editor.commands.redo(); });
    expect(panel.queryByText("child A")).toBeNull();
    fireEvent.click(panel.getByRole("button", { name: "Expand section" }));
    expect(panel.getByText("child A")).toBeVisible();
  });

  function transfer() {
    const data = new Map<string, string>();
    return {
      dropEffect: "none",
      setData: (format: string, value: string) => data.set(format, value),
      getData: (format: string) => data.get(format) ?? "",
    };
  }

  function drag(from: number, to: number, effect: "move" | "none") {
    const dataTransfer = transfer();
    fireEvent.dragStart(rows()[from]!, { dataTransfer });
    fireEvent.dragOver(rows()[to]!, { dataTransfer });
    expect(dataTransfer.dropEffect).toBe(effect);
    fireEvent.drop(rows()[to]!, { dataTransfer });
  }

  it("drags across siblings with their children, rejecting different levels and parents", () => {
    mount(nested + "<h2>child C</h2>");
    const original = editor.getHTML();
    drag(0, 1, "none");
    drag(1, 0, "none");
    drag(1, 4, "none");
    drag(2, 1, "none");
    expect(editor.getHTML()).toBe(original);
    expect(editor.can().undo()).toBe(false);
    drag(0, 3, "move");
    expect(order()).toEqual(["Bravo", "Charlie", "child C", "Alpha", "child A"]);
    drag(3, 0, "move");
    expect(editor.getHTML()).toBe(original);
  });

  it("ignores external numeric text drops and a drag across a document replacement", () => {
    mount(nested);
    const dataTransfer = transfer();
    dataTransfer.setData("text/plain", "0");
    fireEvent.drop(rows()[2]!, { dataTransfer });
    expect(order()).toEqual(["Alpha", "child A", "Bravo", "Charlie"]);
    fireEvent.dragStart(rows()[0]!, { dataTransfer });
    act(() => { editor.commands.setContent("<h1>X</h1><h1>Y</h1>"); });
    fireEvent.drop(rows()[1]!, { dataTransfer });
    expect(order()).toEqual(["X", "Y"]);
  });

  it("disables keyboard and drops in Source, including a drag started in Rich", () => {
    const panel = mount(nested);
    const dataTransfer = transfer();
    const original = editor.state.doc;
    fireEvent.dragStart(rows()[0]!, { dataTransfer });
    panel.rerender(<OutlinePanel editor={editor} sourceHeadings={extractHeadings(editor)} />);
    expect(rows()[0]!.draggable).toBe(false);
    fireEvent.drop(rows()[2]!, { dataTransfer });
    rows()[0]!.focus();
    press("ArrowDown");
    drag(0, 2, "none");
    expect(editor.state.doc).toBe(original);
    expect(editor.can().undo()).toBe(false);
  });
});
