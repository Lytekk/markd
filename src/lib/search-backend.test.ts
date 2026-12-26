import { describe, it, expect, vi } from "vitest";
import { textareaSearchBackend } from "./search-backend";
import type { TextRange } from "./text-search";

// The textarea backend must mirror the PM extension's semantics exactly
// (search-and-replace.ts): apply resets to the first match; next/prev wrap;
// replace clamps the index; replaceAll recomputes; clear keeps the term so F3
// can resume; findNext re-runs a dry search then ADVANCES (PM parity).

const OPTS = { caseSensitive: false, useRegex: false, wholeWord: false };

function makeBackend(initialText: string) {
  let text = initialText;
  const setText = vi.fn((t: string) => { text = t; });
  const reveal = vi.fn();
  const onResults = vi.fn();
  const ta = document.createElement("textarea");
  ta.value = text;
  const backend = textareaSearchBackend({
    getText: () => text,
    setText,
    getTextarea: () => ta,
    onResults,
    reveal,
  });
  return { backend, setText, reveal, onResults, ta, text: () => text };
}

describe("textareaSearchBackend", () => {
  it("apply finds ranges, selects the first, reports results", () => {
    const { backend, onResults, reveal } = makeBackend("cat dog cat");
    backend.apply({ ...OPTS, searchTerm: "cat" });
    expect(backend.getState()).toEqual({ count: 2, currentIndex: 0, error: null });
    expect(onResults).toHaveBeenLastCalledWith(
      [{ start: 0, end: 3 }, { start: 8, end: 11 }] as TextRange[],
      0,
    );
    expect(reveal).toHaveBeenCalled();
  });

  it("next and prev wrap around like nextMatch/previousMatch", () => {
    const { backend } = makeBackend("a b a b a");
    backend.apply({ ...OPTS, searchTerm: "a" });
    backend.next();
    expect(backend.getState().currentIndex).toBe(1);
    backend.next();
    backend.next();
    expect(backend.getState().currentIndex).toBe(0); // wrapped
    backend.prev();
    expect(backend.getState().currentIndex).toBe(2); // wrapped back
  });

  it("replace splices the current match and clamps the index (PM parity)", () => {
    const { backend, setText, text } = makeBackend("cat dog cat");
    backend.apply({ ...OPTS, searchTerm: "cat" });
    backend.next(); // current = last match
    backend.replace("bird");
    expect(setText).toHaveBeenCalledWith("cat dog bird");
    expect(text()).toBe("cat dog bird");
    // one match left; index clamped from 1 to 0
    expect(backend.getState()).toEqual({ count: 1, currentIndex: 0, error: null });
  });

  it("replaceAll rewrites every match in one setText and clears exhausted results", () => {
    const { backend, setText } = makeBackend("cat dog cat");
    backend.apply({ ...OPTS, searchTerm: "cat" });
    backend.replaceAll("bird");
    expect(setText).toHaveBeenCalledTimes(1);
    expect(setText).toHaveBeenCalledWith("bird dog bird");
    expect(backend.getState()).toEqual({ count: 0, currentIndex: -1, error: null });
  });

  it("clear drops results but keeps the term; findNext resumes with it (F3)", () => {
    const { backend } = makeBackend("x y x");
    backend.apply({ ...OPTS, searchTerm: "x" });
    backend.clear();
    expect(backend.getState().count).toBe(0);
    backend.findNext();
    // PM findNext: dry runSearch (index 0) then advance → index 1 of 2
    expect(backend.getState()).toEqual({ count: 2, currentIndex: 1, error: null });
  });

  it("findNext seeds the fallback term when none is retained", () => {
    const { backend } = makeBackend("q w q");
    backend.findNext("q");
    expect(backend.getState().count).toBe(2);
  });

  it("recomputes on textarea input, preserving the index when still valid", async () => {
    const { backend, ta } = makeBackend("m m m");
    backend.apply({ ...OPTS, searchTerm: "m" });
    const onChange = vi.fn();
    backend.subscribe(onChange);
    backend.next();
    ta.value = "m m m m";
    ta.dispatchEvent(new Event("input"));
    await Promise.resolve();
    expect(onChange).toHaveBeenCalled();
    expect(backend.getState()).toEqual({ count: 4, currentIndex: 1, error: null });
  });

  it("projects input results after the controlled textarea records the edit", async () => {
    let controlledValue = "cat dog";
    const ta = document.createElement("textarea");
    ta.value = controlledValue;
    const onResults = vi.fn(() => {
      // Model React writing the last committed prop during a render. If the
      // search listener runs before the textarea's input handler, this
      // clobbers the just-typed value and sends the caret to the end.
      ta.value = controlledValue;
    });
    const backend = textareaSearchBackend({
      getText: () => controlledValue,
      setText: vi.fn(),
      getTextarea: () => ta,
      onResults,
    });

    backend.apply({ ...OPTS, searchTerm: "cat" });
    ta.addEventListener("input", () => {
      controlledValue = ta.value;
    });
    ta.value = "cat\n dog";
    ta.dispatchEvent(new Event("input"));

    expect(controlledValue).toBe("cat\n dog");
    await Promise.resolve();
    expect(ta.value).toBe("cat\n dog");
  });

  it("surfaces regex errors through getState", () => {
    const { backend } = makeBackend("abc");
    backend.apply({ ...OPTS, useRegex: true, searchTerm: "(" });
    expect(backend.getState().count).toBe(0);
    expect(backend.getState().error).toBeTruthy();
  });
});

describe("input rebinding (highlights stay live with the panel closed)", () => {
  it("recomputes on textarea input even with NO subscriber (F3-with-panel-closed parity)", () => {
    const { backend, ta } = makeBackend("z z");
    backend.findNext("z"); // panel closed: results exist, nobody subscribed
    expect(backend.getState().count).toBe(2);
    ta.value = "z z z";
    ta.dispatchEvent(new Event("input"));
    expect(backend.getState().count).toBe(3);
  });

  it("drops the input binding once results are cleared (no idle listener)", () => {
    const { backend, ta } = makeBackend("z z");
    backend.apply({ ...OPTS, searchTerm: "z" });
    backend.clear();
    ta.value = "z z z";
    ta.dispatchEvent(new Event("input"));
    expect(backend.getState().count).toBe(0); // cleared stays cleared
  });
});

describe("refresh", () => {
  it("recomputes from the live buffer and renotifies (mount-window self-heal)", () => {
    const { backend, onResults, ta } = makeBackend("k k");
    backend.apply({ ...OPTS, searchTerm: "k" });
    // Buffer changed behind the backend's back (no input event delivered).
    ta.value = "k k k";
    onResults.mockClear();
    backend.refresh();
    expect(backend.getState().count).toBe(2); // getText still returns old text
    expect(onResults).toHaveBeenCalled();
  });
});

describe("source replacement against the live buffer", () => {
  const query = { ...OPTS, searchTerm: "cat" };

  it.each(["replace", "replaceAll"] as const)("%s never uses pre-reload offsets", (action) => {
    const { backend, setText, text } = makeBackend("cat");
    backend.apply(query);
    setText("dog cat");
    backend[action]("X");
    expect(text()).toBe("dog X");
    setText("dog");
    setText.mockClear();
    backend[action]("Y");
    expect(setText).not.toHaveBeenCalled();
    expect(backend.getState()).toMatchObject({ count: 0, currentIndex: -1 });
    setText("😀cat");
    backend[action]("Z");
    expect(text()).toBe("😀Z");
  });

  it("validates the entire current query even when the old substring is still there", () => {
    const { backend, setText, text } = makeBackend("cat cat");
    backend.apply({ ...query, wholeWord: true });
    setText("cats cat");
    backend.replaceAll("X");
    expect(text()).toBe("cats X");
    setText("cat cat cat");
    backend.findPrevious();
    expect(backend.getState()).toMatchObject({ count: 3, currentIndex: 2 });
    setText("cat");
    backend.replace("Z");
    expect(text()).toBe("Z");
  });

  it("keeps a zero-hit query live through refresh, edits, undo and explicit clear", () => {
    const { backend, setText, ta, text } = makeBackend("mat");
    backend.apply(query);
    ta.value = "cat mat";
    ta.dispatchEvent(new Event("input"));
    expect(backend.getState()).toMatchObject({ count: 1, currentIndex: 0 });
    setText("mat");
    backend.refresh();
    setText("cat mat");
    backend.refresh();
    expect(backend.getState()).toMatchObject({ count: 1, currentIndex: 0 });
    backend.replace("dog");
    expect(text()).toBe("dog mat");
    backend.clear();
    setText("cat mat");
    backend.refresh();
    backend.replaceAll("X");
    expect(text()).toBe("cat mat");
    expect(backend.getState().count).toBe(0);
    backend.findNext();
    expect(backend.getState().count).toBe(1);
  });

  it("cancels a deferred reveal when another action takes ownership", async () => {
    const { backend, ta, reveal, text } = makeBackend("cat cat cat");
    backend.apply(query);
    backend.replace("dog");
    ta.value = text();
    backend.next();
    await new Promise(requestAnimationFrame);
    expect(reveal).toHaveBeenLastCalledWith(ta, { start: 8, end: 11 }, false);
    backend.replace("fox");
    ta.value = text();
    backend.clear();
    reveal.mockClear();
    await new Promise(requestAnimationFrame);
    expect(reveal).not.toHaveBeenCalled();
  });

  it("recomputes once per edit even if the replacement itself matches", () => {
    const { backend, text } = makeBackend("😀😀");
    backend.apply({ ...query, useRegex: true, searchTerm: "^." });
    backend.replaceAll("$1");
    expect(text()).toBe("$1😀");
    expect(backend.getState()).toMatchObject({ count: 1, currentIndex: 0 });
    backend.replace("\ud800");
    expect(text()).toBe("$1😀");
  });
});

it("F3 can seed an empty applied term without a document change", () => {
  const { backend } = makeBackend("a a");
  backend.apply({ ...OPTS, searchTerm: "" });
  backend.findNext("a");
  expect(backend.getState()).toMatchObject({ currentIndex: 1, count: 2 });
});

it("uses a superseding edit when publishing post-replacement results", () => {
  let text = "cat cat";
  const backend = textareaSearchBackend({
    getText: () => text,
    setText: next => { text = "cat " + next; },
    getTextarea: () => null,
    listenToInput: false,
  });
  backend.apply({ ...OPTS, searchTerm: "cat" });
  backend.replaceAll("x");
  expect(text).toBe("cat x x");
  expect(backend.getState()).toMatchObject({ currentIndex: 0, count: 1 });
});
