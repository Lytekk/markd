// YAML frontmatter is invisible to tiptap-markdown's markdown-it (it runs with
// no plugins), so a leading ---\nkey: val\n--- block parses as a thematic break
// plus headings and getMarkdown() re-emits it as garbled "## key: val" — silently
// corrupting every Obsidian/Hugo/Jekyll file on first save.
//
// We keep frontmatter out of the editor entirely: strip it on load, store it
// verbatim, and re-prepend it byte-for-byte on serialize. The editor never sees
// it, so it can never be normalized or corrupted.

export interface SplitMarkdown {
  /** Optional UTF-8 BOM followed by any YAML fences and their closing newline. */
  frontmatter: string;
  /** Everything after the frontmatter block (unchanged if there was none). */
  body: string;
}

// The closing fence is the first standalone --- or ... after the opener.
const OPENING = /^\uFEFF?---[ \t]*(?:\r\n?|\n)/;
const CLOSING = /(?:^|[\r\n])(?:---|\.\.\.)[ \t]*(?:\r\n?|\n|$)/;

/** Split a leading YAML frontmatter block off the markdown, preserving it verbatim. */
export function splitFrontmatter(md: string): SplitMarkdown {
  const opening = OPENING.exec(md)?.[0];
  const closing = opening && CLOSING.exec(md.slice(opening.length));
  const length = opening && closing
    ? opening.length + closing.index + closing[0].length
    : md.startsWith("\uFEFF") ? 1 : 0;
  return { frontmatter: md.slice(0, length), body: md.slice(length) };
}

/** Re-attach previously-stripped frontmatter to serialized body markdown. */
export function joinFrontmatter(frontmatter: string, body: string): string {
  return frontmatter ? frontmatter + body : body;
}
