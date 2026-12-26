import { act, cleanup, render, fireEvent } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SourceEditor } from "./SourceEditor";
import { sourceSyntax } from "@/lib/source-syntax";

const metrics = vi.hoisted(() => ({
  measureLineHeights: vi.fn(() => [27, 27, 216]),
}));

vi.mock("@/lib/textarea-metrics", () => ({
  lineStartOffsets: (text: string) => {
    const starts = [0];
    for (let i = 0; i < text.length; i += 1) {
      if (text[i] === "\n") starts.push(i + 1);
    }
    return starts;
  },
  measureLineHeights: metrics.measureLineHeights,
}));

let resizeCallback: ResizeObserverCallback;

class ResizeObserverMock {
  constructor(callback: ResizeObserverCallback) {
    resizeCallback = callback;
  }

  observe() {}
  disconnect() {}
  unobserve() {}
}

function notifyWidth(target: Element, width: number) {
  resizeCallback(
    [
      {
        target,
        contentRect: { width } as DOMRectReadOnly,
      } as ResizeObserverEntry,
    ],
    {} as ResizeObserver,
  );
}

describe("SourceEditor line-number gutter", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    metrics.measureLineHeights.mockClear();
    vi.stubGlobal("ResizeObserver", ResizeObserverMock);
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) =>
      window.setTimeout(() => callback(performance.now()), 0),
    );
    vi.stubGlobal("cancelAnimationFrame", (id: number) => window.clearTimeout(id));
    Object.defineProperty(HTMLTextAreaElement.prototype, "clientWidth", {
      configurable: true,
      get: () => 1000,
    });
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("applies the measured height to a wrapped final logical line", () => {
    const { container } = render(
      <SourceEditor
        markdown={"first\nsecond\nwrapped final line"}
        onMarkdownChange={() => {}}
        lineNumbers
        zoom={100}
      />,
    );

    act(() => vi.advanceTimersByTime(80));

    const rows = container.querySelectorAll<HTMLElement>(".markd-line-number");
    expect(rows).toHaveLength(3);
    expect(rows[2]!.style.height).toBe("216px");
  });

  it("recolors bounded groups without losing a match across groups or disturbing the caret", () => {
    const text = ("**bold** and [link](https://example.org) with *雪* 🚀\n\n").repeat(90);
    const tokens = sourceSyntax(text);
    const range = { start: tokens[125]!.start, end: tokens[132]!.end };
    const props = { onMarkdownChange: vi.fn(), lineNumbers: false, zoom: 100,
      searchRanges: [range], searchCurrent: 0 };
    const view = render(<SourceEditor {...props} markdown={text} />);
    const ta = view.container.querySelector("textarea")!;
    const backdrop = view.container.querySelector(".markd-source-backdrop")!;
    const verify = (md: string) => {
      const spans = sourceSyntax(md);
      expect(spans.length).toBeGreaterThan(512);
      expect(backdrop.childElementCount).toBeLessThanOrEqual(Math.ceil(spans.length / 128));
      const leaves = Array.from(backdrop.querySelectorAll("span")).filter(s => !s.querySelector("span"));
      expect(leaves.map(s => [s.textContent, s.className])).toEqual(
        spans.map(s => [md.slice(s.start, s.end), s.className]),
      );
      const hits = Array.from(backdrop.querySelectorAll("mark.markd-search-current"));
      expect(hits.map(m => m.textContent).join("")).toBe(md.slice(range.start, range.end));
      expect(hits[0]!.parentElement!.parentElement).not.toBe(hits[hits.length - 1]!.parentElement!.parentElement);
      expect(backdrop.textContent).toBe(md + "\n");
    };
    verify(text);
    view.rerender(<SourceEditor {...props} markdown={text + "q"} />);
    expect(backdrop.textContent).toBe(text + "q\n");
    expect(backdrop.querySelector(".source-strong")).toBeNull();
    ta.setSelectionRange(range.start, range.end);
    act(() => vi.advanceTimersByTime(60));
    verify(text + "q");
    expect(view.container.querySelector("textarea")).toBe(ta);
    expect([ta.selectionStart, ta.selectionEnd]).toEqual([range.start, range.end]);
    expect(props.onMarkdownChange).not.toHaveBeenCalled();
  });

  it("remeasures once after content-box width changes settle at a stable clientWidth", () => {
    const { container } = render(
      <SourceEditor
        markdown={"one\ntwo\nthree"}
        onMarkdownChange={() => {}}
        lineNumbers
        zoom={100}
      />,
    );
    act(() => vi.advanceTimersByTime(80));
    metrics.measureLineHeights.mockClear();

    const textarea = container.querySelector("textarea")!;
    act(() => {
      notifyWidth(textarea, 800);
      notifyWidth(textarea, 700);
      notifyWidth(textarea, 700);
      vi.advanceTimersByTime(79);
    });
    expect(metrics.measureLineHeights).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(1));

    expect(metrics.measureLineHeights).toHaveBeenCalledTimes(1);

    metrics.measureLineHeights.mockClear();
    act(() => {
      notifyWidth(textarea, 700);
      vi.advanceTimersByTime(80);
    });
    expect(metrics.measureLineHeights).not.toHaveBeenCalled();
  });
});


it("preserves independent source undo and redo across tab switches", () => {
  const a = { past: [], future: [], current: { text: "alpha", start: 0, end: 0 } };
  const b = { past: [], future: [], current: { text: "beta", start: 0, end: 0 } };
  const onChange = vi.fn();
  const props = { onMarkdownChange: onChange, lineNumbers: false, zoom: 100 };
  const view = render(<SourceEditor {...props} markdown="alpha" history={a} />);
  let active = a;
  const display = (history: typeof a, markdown: string) => {
    active = history;
    view.rerender(<SourceEditor {...props} markdown={markdown} history={history} />);
  };
  onChange.mockImplementation((markdown: string) => display(active, markdown));
  const textarea = () => view.container.querySelector("textarea")!;
  fireEvent.change(textarea(), { target: { value: "alpha edit" } });
  display(b, "beta");
  fireEvent.change(textarea(), { target: { value: "beta edit" } });
  fireEvent.keyDown(textarea(), { key: "z", ctrlKey: true });
  expect(textarea().value).toBe("beta");
  display(a, "alpha edit");
  fireEvent.keyDown(textarea(), { key: "z", ctrlKey: true });
  expect(textarea().value).toBe("alpha");
  expect(onChange).toHaveBeenLastCalledWith("alpha");
  fireEvent.keyDown(textarea(), { key: "z", ctrlKey: true });
  expect(textarea().value).toBe("alpha");
  display(b, "beta");
  fireEvent.keyDown(textarea(), { key: "z", ctrlKey: true, shiftKey: true });
  expect(textarea().value).toBe("beta edit");
  view.unmount();
});

it("restores the arriving tab selection after its longer text has committed", () => {
  const a = { past: [], future: [], current: { text: "longer document selection", start: 16, end: 25 } };
  const b = { past: [], future: [], current: { text: "short", start: 0, end: 5 } };
  const props = { onMarkdownChange: () => {}, lineNumbers: false, zoom: 100 };
  const view = render(<SourceEditor {...props} markdown={b.current.text} history={b} />);
  view.rerender(<SourceEditor {...props} markdown={a.current.text} history={a} />);
  const ta = view.container.querySelector("textarea")!;
  expect(ta.value.slice(ta.selectionStart, ta.selectionEnd)).toBe("selection");
  view.unmount();
});
