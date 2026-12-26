import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, render, screen, cleanup, fireEvent } from "@testing-library/react";
import { Editor as TiptapEditor } from "@tiptap/core";
import { getExtensions } from "@/lib/editor-extensions";
import { FindReplace, type FindUiState } from "./FindReplace";
import { editorSearchBackend, textareaSearchBackend } from "@/lib/search-backend";

let editor: TiptapEditor;

// jsdom has no layout engine: ProseMirror's coordsAtPos (used by the
// scroll-to-match path that a non-empty search term triggers) needs
// Range.getClientRects, and the fallback path needs scrollIntoView.
const zeroRect = {
  x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0,
  toJSON: () => ({}),
} as DOMRect;
Range.prototype.getClientRects = () => [zeroRect] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect = () => zeroRect;
Element.prototype.scrollIntoView = () => {};

beforeEach(() => {
  editor = new TiptapEditor({
    extensions: getExtensions({ getFileDir: () => "" }),
    content: "<p>foo bar foo</p>",
  });
});
afterEach(() => {
  cleanup();
  editor.destroy();
});

const savedState: FindUiState = {
  searchTerm: "foo",
  replaceTerm: "qux",
  caseSensitive: true,
  useRegex: false,
  wholeWord: false,
};

describe("FindReplace per-tab state recall", () => {
  it("prefills find and replace inputs from initialState", () => {
    render(
      <FindReplace
        backend={editorSearchBackend(editor)}
        showReplace={true}
        onClose={() => {}}
        initialState={savedState}
      />,
    );
    expect((screen.getByPlaceholderText("Find...") as HTMLInputElement).value).toBe("foo");
    expect((screen.getByPlaceholderText("Replace...") as HTMLInputElement).value).toBe("qux");
  });

  it("restores option toggles from initialState", () => {
    render(
      <FindReplace
        backend={editorSearchBackend(editor)}
        showReplace={false}
        onClose={() => {}}
        initialState={{ ...savedState, useRegex: true, wholeWord: true }}
      />,
    );
    expect(screen.getByTitle("Case Sensitive").classList.contains("active")).toBe(true);
    expect(screen.getByTitle("Regular Expression").classList.contains("active")).toBe(true);
    expect(screen.getByTitle(/Whole Word/).classList.contains("active")).toBe(true);
  });

  it("applies the initial search term to the editor on mount (decorations live)", () => {
    render(
      <FindReplace
        backend={editorSearchBackend(editor)}
        showReplace={false}
        onClose={() => {}}
        initialState={savedState}
      />,
    );
    expect(editor.storage.searchAndReplace.searchTerm).toBe("foo");
  });

  it("reports every state change through onStateChange", () => {
    const onStateChange = vi.fn();
    render(
      <FindReplace
        backend={editorSearchBackend(editor)}
        showReplace={false}
        onClose={() => {}}
        initialState={savedState}
        onStateChange={onStateChange}
      />,
    );
    fireEvent.change(screen.getByPlaceholderText("Find..."), {
      target: { value: "bar" },
    });
    const calls = onStateChange.mock.calls;
    const last = calls[calls.length - 1]![0] as FindUiState;
    expect(last.searchTerm).toBe("bar");
    expect(last.caseSensitive).toBe(true); // untouched options survive
  });

  it("starts empty when no initialState is given (back-compat)", () => {
    render(<FindReplace backend={editorSearchBackend(editor)} showReplace={false} onClose={() => {}} />);
    expect((screen.getByPlaceholderText("Find...") as HTMLInputElement).value).toBe("");
  });
});

describe("rendered panel operations", () => {
  it("publishes navigation immediately and replaces only the numbered result", () => {
    const backend = editorSearchBackend(editor);
    render(<FindReplace backend={backend} showReplace onClose={() => {}} initialState={savedState} />);
    fireEvent.click(screen.getByTitle("Next (Enter)"));
    expect(screen.getByText("2 of 2")).toBeInTheDocument();
    fireEvent.click(screen.getByTitle("Replace"));
    expect(editor.state.doc.textContent).toBe("foo bar qux");
    expect(screen.getByText("1 of 1")).toBeInTheDocument();
    fireEvent.click(screen.getByTitle("Replace All"));
    expect(editor.state.doc.textContent).toBe("qux bar qux");
    expect(screen.getByText("No results")).toBeInTheDocument();
  });
});

it("refreshes a Source panel from zero through reload and honors both query toggles", () => {
  const ta = document.createElement("textarea");
  ta.value = "mat";
  const backend = textareaSearchBackend({
    getTextarea: () => ta,
    getText: () => ta.value,
    setText: text => { ta.value = text; },
    listenToInput: false,
  });
  const { unmount } = render(
    <FindReplace backend={backend} showReplace onClose={() => {}} initialState={{
      ...savedState, searchTerm: "cat|dog", replaceTerm: "$1", useRegex: true, wholeWord: true,
    }} />,
  );
  expect(screen.getByText("No results")).toBeInTheDocument();
  ta.value = "😀 cat scat dog";
  act(() => backend.refresh());
  expect(screen.getByText("1 of 2")).toBeInTheDocument();
  fireEvent.click(screen.getByTitle("Replace"));
  expect(ta.value).toBe("😀 $1 scat dog");
  expect(screen.getByText("1 of 1")).toBeInTheDocument();
  ta.value = "elsewhere cat";
  fireEvent.click(screen.getByTitle("Replace All"));
  expect(ta.value).toBe("elsewhere $1");
  unmount();
  ta.value = "cat";
  backend.refresh();
  expect(backend.getState().count).toBe(0);
  backend.findPrevious();
  expect([ta.selectionStart, ta.selectionEnd]).toEqual([0, 3]);
});
