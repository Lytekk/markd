import type { SearchOptions } from "@/lib/search-and-replace";

/**
 * Plain-string search core, shared with the ProseMirror extension: ONE regex
 * builder (case / whole-word / user-regex semantics) drives both the rendered
 * editor's findMatches and the source-mode textarea backend, so the two modes
 * can never drift on what "a match" means.
 */

export interface TextRange {
  start: number;
  end: number;
}

// Keep an exact repeated replacement available to source projection, even
// when the visible diff would look like a series of unrelated insertions.
export const REPLACE_ALL_META = "markdReplaceAll";
export interface Replacement { spellings: string[]; inserted: string }

export function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function buildSearchRegex(
  opts: SearchOptions,
): { regex: RegExp | null; error: string | null } {
  try {
    const flags = opts.caseSensitive ? "gu" : "giu";
    const pattern = opts.useRegex ? opts.searchTerm : escapeRegex(opts.searchTerm);
    // Validate before grouping so stray parentheses cannot escape the wrapper.
    if (opts.useRegex && opts.wholeWord) new RegExp(pattern, flags);
    const bounded = opts.wholeWord ? "\\b(?:" + pattern + ")\\b" : pattern;
    return { regex: new RegExp(bounded, flags), error: null };
  } catch (e) {
    return { regex: null, error: e instanceof Error ? e.message : "Invalid regex" };
  }
}

export function findTextRanges(
  text: string,
  opts: SearchOptions,
): { results: TextRange[]; error: string | null } {
  if (!opts.searchTerm) return { results: [], error: null };
  const { regex, error } = buildSearchRegex(opts);
  if (!regex) return { results: [], error };

  return { results: [...matchingRanges(text, regex)], error: null };
}

/** Unicode regexes consume code points, but match indices remain UTF-16 offsets
 * for both PM and textarea selection. matchAll advances even on empty matches,
 * without restarting halfway through a surrogate pair. */
export function* matchingRanges(text: string, regex: RegExp): Generator<TextRange> {
  for (const match of text.matchAll(regex)) {
    if (match[0].length) yield { start: match.index, end: match.index + match[0].length };
  }
}

export function validReplacement(text: string): boolean {
  // In Unicode mode a valid pair is a single code point outside this range.
  return !/[\uD800-\uDFFF]/u.test(text);
}

function splitsPair(text: string, offset: number): boolean {
  const before = text.charCodeAt(offset - 1);
  const after = text.charCodeAt(offset);
  return before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff;
}

/** Replace a sorted, non-overlapping batch or leave the original intact. */
export function replaceAllRanges(
  text: string,
  ranges: TextRange[],
  replacement: string,
): string {
  if (!validReplacement(replacement)) return text;
  let out = "";
  let cursor = 0;
  for (const r of ranges) {
    if (!Number.isInteger(r.start) || !Number.isInteger(r.end) ||
        r.start < cursor || r.end <= r.start || r.end > text.length ||
        splitsPair(text, r.start) || splitsPair(text, r.end)) return text;
    out += text.slice(cursor, r.start) + replacement;
    cursor = r.end;
  }
  return out + text.slice(cursor);
}

/** The \w-word under `index`, for Ctrl+F3 search-word-under-caret seeding. */
export function wordAt(text: string, index: number): string {
  let start = Math.min(index, text.length);
  let end = start;
  while (start > 0 && /\w/.test(text[start - 1]!)) start--;
  while (end < text.length && /\w/.test(text[end]!)) end++;
  return text.slice(start, end);
}
