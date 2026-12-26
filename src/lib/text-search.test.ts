import { describe, it, expect } from "vitest";
import {
  buildSearchRegex,
  findTextRanges,
  replaceAllRanges,
  wordAt,
} from "./text-search";

// Plain-string twin of search-and-replace.ts's findMatches — one regex builder
// shared by both backends so PM and textarea search can never drift on
// case/word/regex semantics.

describe("buildSearchRegex", () => {
  it("escapes literals (a $5 \\| price is a literal, not a regex)", () => {
    const { regex, error } = buildSearchRegex({ searchTerm: "a $5 |", caseSensitive: false, useRegex: false, wholeWord: false });
    expect(error).toBeNull();
    expect("costs a $5 | fee".match(regex!)![0]).toBe("a $5 |");
  });

  it("case flag and whole-word boundaries behave like the PM extension", () => {
    const ci = buildSearchRegex({ searchTerm: "cat", caseSensitive: false, useRegex: false, wholeWord: true }).regex!;
    expect("Cat scatter cat".match(ci)).not.toBeNull();
    expect("scatter".match(ci)).toBeNull();
    const cs = buildSearchRegex({ searchTerm: "cat", caseSensitive: true, useRegex: false, wholeWord: false }).regex!;
    expect("Cat".match(cs)).toBeNull();
  });

  it("reports invalid user regex as error, not a throw", () => {
    const { regex, error } = buildSearchRegex({ searchTerm: "(", caseSensitive: false, useRegex: true, wholeWord: false });
    expect(regex).toBeNull();
    expect(error).toBeTruthy();
  });
});

describe("findTextRanges", () => {
  const opts = { caseSensitive: false, useRegex: false, wholeWord: false };

  it("finds all ranges with correct offsets", () => {
    const { results, error } = findTextRanges("abc ABC abc", { ...opts, searchTerm: "abc" });
    expect(error).toBeNull();
    expect(results).toEqual([
      { start: 0, end: 3 },
      { start: 4, end: 7 },
      { start: 8, end: 11 },
    ]);
  });

  it("returns empty for empty term and guards zero-length regex matches", () => {
    expect(findTextRanges("abc", { ...opts, searchTerm: "" }).results).toEqual([]);
    // a* matches zero-length everywhere — must terminate and only return real spans
    const { results } = findTextRanges("baaab", { ...opts, useRegex: true, searchTerm: "a*" });
    expect(results).toEqual([{ start: 1, end: 4 }]);
  });

  it("surfaces regex errors like the PM path", () => {
    const { results, error } = findTextRanges("x", { ...opts, useRegex: true, searchTerm: "[" });
    expect(results).toEqual([]);
    expect(error).toBeTruthy();
  });
});

describe("replaceAllRanges", () => {
  it("replaces every range in one pass without offset drift", () => {
    const text = "cat cathedral cat";
    const { results } = findTextRanges(text, { searchTerm: "cat", caseSensitive: false, useRegex: false, wholeWord: true });
    expect(replaceAllRanges(text, results, "dog")).toBe("dog cathedral dog");
  });

  it("handles replacement text longer and shorter than the match", () => {
    const text = "aa bb aa";
    const { results } = findTextRanges(text, { searchTerm: "aa", caseSensitive: false, useRegex: false, wholeWord: false });
    expect(replaceAllRanges(text, results, "cccc")).toBe("cccc bb cccc");
    expect(replaceAllRanges(text, results, "")).toBe(" bb ");
  });
});

describe("wordAt", () => {
  it("expands to the word under the caret (Ctrl+F3 seed)", () => {
    expect(wordAt("hello brave world", 8)).toBe("brave");
    expect(wordAt("hello brave world", 6)).toBe("brave"); // at word start
  });

  it("returns empty between words and at boundaries with no word", () => {
    expect(wordAt("a  b", 2)).toBe("");
    expect(wordAt("", 0)).toBe("");
  });
});

describe("Unicode and regex boundaries", () => {
  const opts = { caseSensitive: false, useRegex: true, wholeWord: false };

  it("consumes whole code points while retaining UTF-16 offsets", () => {
    const text = "😀𐐀a";
    const { results } = findTextRanges(text, { ...opts, searchTerm: "." });
    expect(results).toEqual([{ start: 0, end: 2 }, { start: 2, end: 4 }, { start: 4, end: 5 }]);
    expect(replaceAllRanges(text, results, "X")).toBe("XXX");
    for (const searchTerm of ["\\uD83D", "\\uDE00", "[\\uD800-\\uDFFF]"]) {
      expect(findTextRanges(text, { ...opts, searchTerm }).results).toEqual([]);
    }
  });

  it("advances past zero-width hits beside astral characters", () => {
    expect(findTextRanges("😀a😀", { ...opts, searchTerm: "a*" }).results)
      .toEqual([{ start: 2, end: 3 }]);
    expect(findTextRanges("😀", { ...opts, searchTerm: "(?=.)|$" }).results).toEqual([]);
  });

  it("applies Whole Word to the entire regex, including alternation", () => {
    const text = "cat scat cat_ cat9 cat. cat猫 dog doggy";
    const { results } = findTextRanges(text, { ...opts, searchTerm: "cat|dog", wholeWord: true });
    expect(replaceAllRanges(text, results, "X")).toBe("X scat cat_ cat9 X. X猫 X doggy");
  });
});

it("rejects invalid raw regexes even when the whole-word wrapper would balance them", () => {
  const { regex, error } = buildSearchRegex({
    searchTerm: "cat)|(?:dog", caseSensitive: false, useRegex: true, wholeWord: true,
  });
  expect(regex).toBeNull();
  expect(error).toBeTruthy();
});

it("never applies a partial, overlapping, or surrogate-splitting batch of offsets", () => {
  const text = "😀abc";
  for (const ranges of [
    [{ start: 0, end: 1 }],
    [{ start: 1, end: 2 }],
    [{ start: 0, end: 2 }, { start: 2, end: 9 }],
    [{ start: 2, end: 4 }, { start: 3, end: 5 }],
  ]) {
    expect(replaceAllRanges(text, ranges, "X")).toBe(text);
  }
  expect(replaceAllRanges(text, [{ start: 2, end: 5 }], "\udc00")).toBe(text);
});
