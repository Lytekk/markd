import type { Editor } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import { parseSavedDoc } from "./dirty-check";
import { splitFrontmatter } from "./frontmatter";
import { keepDefinitions, parseSource, type Definition } from "./markdown-references";
import { escapeRegex, type Replacement } from "./text-search";
import { lineStartOffsets } from "./textarea-metrics";

/** One immutable source/document pair, shared by a run of rendered edits. */
export interface SourceBase {
  text: string;
  doc: PMNode;
}

interface Span { start: number; end: number }

/**
 * markdown-it maps use exclusive line ends. Keep separators and invisible
 * source (especially reference definitions) OUTSIDE the replaceable spans.
 * Tokenization must use the editor's configured math, list and HTML rules.
 */
export function sourceBlocks(editor: Editor, text: string, definitions?: Definition[]): Span[] {
  const { frontmatter, body } = splitFrontmatter(text);
  const lines = body.includes("\r")
    ? [0, ...Array.from(body.matchAll(/\r\n?|\n/g), m => m.index! + m[0].length)]
    : lineStartOffsets(body);
  const tokens = parseSource(editor.storage.markdown.parser.md, body, definitions);
  const spans: Span[] = [];
  for (const token of tokens) {
    if (token.level !== 0 || token.nesting === -1 || !token.map) continue;
    const start = lines[token.map[0]] ?? body.length;
    let end = lines[token.map[1]] ?? body.length;
    while (end > start && (body[end - 1] === "\n" || body[end - 1] === "\r")) end--;
    spans.push({ start: frontmatter.length + start, end: frontmatter.length + end });
  }
  return spans;
}

function serialize(editor: Editor, doc: PMNode): string {
  return editor.storage.markdown.serializer.serialize(doc);
}

/** Top-level block ranges [start, split) and [split, end) trade places. */
interface SectionMove { start: number; split: number; end: number }

// Outline rotates two adjacent ranges of whole blocks. A monotone diff sees
// one of them as a deletion plus an insertion and would serialize it afresh,
// losing the original reference syntax, escapes and other invisible markup.
export function movedSectionSource(
  editor: Editor, base: SourceBase, after: PMNode, { start, split, end }: SectionMove,
): string | null {
  const { doc: before, text } = base;
  if (before.childCount !== after.childCount || start < 0 || start >= split ||
      split >= end || end > before.childCount) return null;
  // The projection is valid only for a pure rotation of these nodes.
  for (let i = 0; i < before.childCount; i++) {
    const target = i < start || i >= end ? i : i < split ? i + end - split : i - (split - start);
    if (before.child(i) !== after.child(target)) return null;
  }
  const spans = sourceBlocks(editor, text);
  if (spans.length !== before.childCount) return null;
  const a = spans[start]!.start;
  const b = spans[split - 1]!.end;
  const c = spans[split]!.start;
  const d = spans[end - 1]!.end;
  // Leave the gap between sections (which can contain definitions) in
  // place, and move the internal whitespace with its subtree.
  const prefix = text.slice(0, a);
  const right = text.slice(c, d);
  const gap = text.slice(b, c);
  const left = text.slice(a, b);
  let suffix = text.slice(d);
  const result = prefix + right + gap + left + suffix;
  const header = splitFrontmatter(text).frontmatter;
  const accepts = (candidate: string) => {
    const { frontmatter, body } = splitFrontmatter(candidate);
    return header === frontmatter && parseSavedDoc(editor, body)?.eq(after);
  };
  if (accepts(result)) return result;

  // A Setext underline can claim the preceding paragraph, and a raw HTML
  // block can swallow the next heading. Ask the configured parser which
  // block ends disappeared at the three new joins. Insert before any
  // definitions in a gap so they, too, stay separate from the previous block.
  const ends = new Set(sourceBlocks(editor, result).map(span => span.end));
  const leading = start ? spans[start - 1]!.end : 0;
  const middle = a + right.length;
  const extra = (at: number) => {
    if (!at || ends.has(at)) return "";
    return /^(\r\n?|\n)/.exec(result.slice(at))?.[0] ?? "";
  };
  let boundary = extra(middle);
  // At EOF a closing fence is optional. Supply just the missing delimiter
  // when moving it inside the document, keeping the opener and info intact.
  if (boundary && end === before.childCount && before.lastChild?.type.name === "codeBlock") {
    const fence = /^ {0,3}(`{3,}|~{3,})/.exec(text.slice(spans[end - 1]!.start, d))?.[1];
    if (fence && !suffix.trim()) {
      // Blank lines at EOF belong to the code. Keep them inside the fence
      // and preserve the file's final line-ending convention separately.
      boundary = (suffix || boundary) + fence;
      suffix = /(?:\r\n?|\n)$/.exec(suffix)?.[0] ?? "";
    }
  }
  const repaired = prefix.slice(0, leading) + extra(leading) + prefix.slice(leading) +
    right + boundary + gap + left + extra(d) + suffix;
  return repaired !== result && accepts(repaired) ? repaired : null;
}

// A change to a text leaf can be smaller than the difference between two
// serialized blocks, particularly for references, code and collapsed spaces.
interface Change {
  left: string;
  right: string;
  deleted: string;
  inserted: string;
}

function difference(before: string, after: string): Change {
  let start = 0;
  let end = before.length;
  let afterEnd = after.length;
  while (start < end && start < afterEnd && before[start] === after[start]) start++;
  while (end > start && afterEnd > start && before[end - 1] === after[afterEnd - 1]) {
    end--;
    afterEnd--;
  }
  return {
    left: before.slice(Math.max(0, start - 64), start),
    right: before.slice(end, end + 64),
    deleted: before.slice(start, end),
    inserted: after.slice(start, afterEnd),
  };
}

// A single PM text leaf can span several Replace All matches and differently
// spelled escapes/entities. Find unchanged islands with bounded lookahead. If
// ambiguous, the same reparse check as for every other splice decides.
function textChanges(before: string, after: string, changes: Change[]) {
  const change = difference(before, after);
  const { deleted, inserted } = change;
  if (Math.min(deleted.length, inserted.length) < 4) {
    changes.push(change);
    return;
  }
  let a = 0;
  let b = 0;
  while (a < deleted.length || b < inserted.length) {
    const positions = new Map<string, number>();
    for (let i = b; i < b + 64 && i + 3 <= inserted.length; i++) {
      const key = inserted.slice(i, i + 3);
      if (!positions.has(key)) positions.set(key, i);
    }
    let endA = deleted.length;
    let endB = inserted.length;
    for (let i = a; i < a + 64 && i + 3 <= deleted.length; i++) {
      const match = positions.get(deleted.slice(i, i + 3));
      if (match !== undefined && i + match < endA + endB) {
        endA = i;
        endB = match;
      }
    }
    changes.push({
      left: (a < 64 ? change.left : "") + deleted.slice(Math.max(0, a - 64), a),
      right: deleted.slice(endA, endA + 64) + (deleted.length - endA < 64 ? change.right : ""),
      deleted: deleted.slice(a, endA),
      inserted: inserted.slice(b, endB),
    });
    a = endA;
    b = endB;
    while (a < deleted.length && deleted[a] === inserted[b]) { a++; b++; }
  }
}

// Collect separate edits in document order, even for Replace All on both
// sides of an atom or link. Never serialize the intervening unchanged leaves.
function leafChanges(before: PMNode, after: PMNode, changes: Change[]): boolean {
  if (before.eq(after)) return true;
  const task = before.type.name === "taskItem" && before.type === after.type;
  if ((!task && !before.sameMarkup(after)) || before.childCount !== after.childCount) return false;
  if (before.isText) {
    textChanges(before.text!, after.text!, changes);
    return true;
  }
  for (let i = 0; i < before.childCount; i++) {
    if (!leafChanges(before.child(i), after.child(i), changes)) return false;
  }
  return true;
}

function* offsets(raw: string, { left, right, deleted }: Change, cursor: number) {
  // Longest context first, shortening through a run of whitespace or a
  // differently spelled mark. Never index a string by code point here:
  // PM offsets and the textarea both use UTF-16 code units.
  const seen = new Set<number>();
  for (const width of [64, 16, 4, 1, 0]) {
    for (const useLeft of [true, false]) {
      const prefix = useLeft && width ? left.slice(-width) : "";
      const suffix = useLeft ? "" : right.slice(0, width);
      const needle = prefix + deleted + suffix;
      if (!needle) continue;
      const first = raw.indexOf(needle, Math.max(0, cursor - prefix.length));
      if (first < 0) continue;
      const offset = first + prefix.length;
      if (!seen.has(offset)) yield offset;
      seen.add(offset);
      const last = raw.lastIndexOf(needle) + prefix.length;
      if (!seen.has(last)) yield last;
      seen.add(last);
      // Short repeated labels may have no unique PM context. Check interior
      // occurrences too, with a fixed ceiling on speculative reparses.
      let at = first;
      while (seen.size < 16) {
        at = raw.indexOf(needle, at + 1);
        if (at < 0 || at + prefix.length >= last) break;
        const middle = at + prefix.length;
        if (!seen.has(middle)) yield middle;
        seen.add(middle);
      }
    }
  }
  if (!deleted && !left && cursor === 0) yield 0;
  if (!deleted && !right) yield raw.length;
}

function literalText(text: string) {
  return text.replace(/[!-/:-@[-`{-~]/g, "\\$&");
}

/**
 * A match in raw text may be in a URL or title instead of the visible word.
 * Accept a patch only when reparsing recovers the intended document, including
 * marks and atoms. Escape punctuation only if it would introduce new syntax.
 */
function spliceChanges(
  raw: string, changes: Change[], literal: boolean, accepts: (value: string) => boolean,
): string | undefined {
  if (changes.length === 1) {
    const change = changes[0]!;
    const variants = new Set([change.inserted]);
    if (literal) variants.add(literalText(change.inserted));
    for (const offset of offsets(raw, change, 0)) {
      for (const value of variants) {
        const candidate = raw.slice(0, offset) + value + raw.slice(offset + change.deleted.length);
        if (accepts(candidate)) return candidate;
      }
    }
    return undefined;
  }

  // Avoid a combinatorial search (and a parse per match) for Replace All.
  const plain: string[] = [];
  const escaped: string[] = [];
  let cursor = 0;
  for (const change of changes) {
    const offset = offsets(raw, change, cursor).next().value;
    if (offset === undefined) return undefined;
    const gap = raw.slice(cursor, offset);
    plain.push(gap, change.inserted);
    escaped.push(gap, literalText(change.inserted));
    cursor = offset + change.deleted.length;
  }
  const suffix = raw.slice(cursor);
  const candidate = plain.join("") + suffix;
  if (accepts(candidate)) return candidate;
  const encoded = escaped.join("") + suffix;
  return encoded !== candidate && accepts(encoded) ? encoded : undefined;
}

// A repeated word can also occur inside a title, URL, image, math or raw
// HTML. If the quick splice was ambiguous, label occurrences in a detached
// parse. Only labels that came back as text are candidates for Replace All.
// Reparse the *actual* result too: the labels may have affected tokenization.
function replaceVisible(
  raw: string, { spellings, inserted }: Replacement,
  parse: (value: string) => PMNode | null, accepts: (value: string) => boolean,
): string | undefined {
  let id = 0;
  let prefix: string;
  do { prefix = "\ue000markd" + id++ + "-"; } while (raw.includes(prefix));
  const matches: string[] = [];
  const pattern = new RegExp(spellings.map(escapeRegex).join("|"), "gu");
  const tagged = raw.replace(pattern, match => prefix + (matches.push(match) - 1) + "\ue001");
  if (!matches.length) return;
  const visible = parse(tagged)?.textContent;
  if (!visible) return;
  const token = prefix + "(\\d+)\ue001";
  const labels = new RegExp(token, "g");
  const positions = new Set(Array.from(visible.matchAll(labels), match => Number(match[1])));
  if (!positions.size) return;
  // Removing a complete linked label also removes its empty reference
  // wrapper. The definition and any other uses still belong to the source.
  const source = inserted ? tagged : tagged.replace(
    new RegExp("\\[" + token + "\\]\\[[^\\]\\n]*\\]", "g"),
    (match, index) => positions.has(Number(index)) ? "" : match,
  );
  for (const value of new Set([inserted, literalText(inserted)])) {
    const candidate = source.replace(labels, (_, index) => positions.has(Number(index)) ? value : matches[Number(index)]!);
    if (accepts(candidate)) return candidate;
  }
}

function checkedTasks(raw: string, doc: PMNode): string {
  const checked: boolean[] = [];
  doc.descendants(node => {
    if (node.type.name === "taskItem") checked.push(node.attrs.checked);
  });
  if (!checked.length) return raw;
  let index = 0;
  return raw.replace(/^([ \t>]*(?:[*+-]|\d+[.)])[ \t]+\[)([ xX])\]/gm, (_, prefix, flag) => {
    const next = checked[index++];
    return prefix + (next === undefined || next === (flag !== " ") ? flag : next ? "x" : " ") + "]";
  });
}

// CommonMark collapses plain spaces on import. A user can still type a
// trailing space in the live editor. Preserve that spelling locally without
// allowing any change to the marks, atoms, or non-whitespace text.
function sameVisibleContent(a: PMNode, b: PMNode, atStart = false, atEnd = false): boolean {
  if (a.eq(b)) return true;
  if (!a.sameMarkup(b)) return false;
  if (a.isText) {
    if (a.marks.some(mark => mark.type.spec.code)) return false;
    const normalize = (value: string) => {
      let text = value.replace(/[ \t]+/g, " ");
      if (atStart) text = text.replace(/^ /, "");
      if (atEnd) text = text.replace(/ $/, "");
      return text;
    };
    return normalize(a.text!) === normalize(b.text!);
  }
  if (a.type.spec.code) return false;
  let from = 0;
  let end = b.childCount;
  if (b.isTextblock && a.childCount < end) {
    // Deleting the first/last word next to a marked span or image can
    // leave an entire unmarked whitespace leaf that import will trim.
    const blank = (node: PMNode) => node.isText && !node.marks.length && /^[ \t]+$/.test(node.text!);
    if (blank(b.firstChild!)) from++;
    if (end > from && blank(b.lastChild!)) end--;
  }
  if (a.childCount !== end - from) return false;
  for (let i = 0; i < a.childCount; i++) {
    if (!sameVisibleContent(a.child(i), b.child(i + from), i === 0, i + 1 === a.childCount)) return false;
  }
  return true;
}

function changedBlock(
  editor: Editor, raw: string, before: PMNode, after: PMNode, definitions: string, replacementHint?: Replacement,
): string {
  const parse = (candidate: string) =>
    parseSavedDoc(editor, candidate.includes("[") ? candidate + definitions : candidate);
  const accepts = (candidate: string) => {
    const parsed = parse(candidate);
    return !!parsed && sameVisibleContent(parsed, after);
  };
  const checked = checkedTasks(raw, after);
  const changes: Change[] = [];
  if (leafChanges(before, after, changes)) {
    const text = spliceChanges(checked, changes, true, accepts);
    if (text !== undefined) return text;
  }
  if (replacementHint) {
    const visible = replaceVisible(checked, replacementHint, parse, accepts);
    if (visible !== undefined) return visible;
  }
  if (checked !== raw && accepts(checked)) return checked;
  const replacement = serialize(editor, after);
  // Mark and block changes can also be a single raw operation (e.g. a
  // heading prefix). A different bullet would split the list on reopen.
  const diff = difference(serialize(editor, before), replacement);
  const local = spliceChanges(raw, [diff], false, accepts);
  if (local !== undefined) return local;
  const bullet = /^([*+])(?=\s)/.exec(raw)?.[1];
  if (bullet && /(?:^|\n)[ \t]*- /.test(diff.inserted)) {
    const inserted = diff.inserted.replace(/(^|\n)([ \t]*)- /g, "$1$2" + bullet + " ");
    const split = spliceChanges(raw, [{ ...diff, inserted }], false, accepts);
    if (split !== undefined) return split;
  }
  // Emphasis delimiters have two spellings, indistinguishable in PM.
  if (diff.deleted.includes("*")) {
    const alt = { ...diff, deleted: diff.deleted.replace(/\*/g, "_") };
    const unmarked = spliceChanges(raw, [alt], false, accepts);
    if (unmarked !== undefined) return unmarked;
  }
  return serializedBlock(editor, after, definitions, replacement);
}

// A literal shortcut such as [id] only becomes a link in the presence of
// a matching definition. Validate newly emitted text in that environment.
function serializedBlock(editor: Editor, doc: PMNode, definitions: string, md = serialize(editor, doc)) {
  const node = doc.firstChild;
  if (definitions && md.includes("[") && doc.childCount === 1 && node?.type.name === "paragraph" &&
      node.childCount === 1 && node.firstChild?.isText && !node.firstChild.marks.length &&
      !parseSavedDoc(editor, md + definitions)?.eq(doc)) {
    const encoded = literalText(node.firstChild.text!);
    if (parseSavedDoc(editor, encoded + definitions)?.eq(doc)) return encoded;
  }
  return md;
}

/**
 * Align unchanged top-level nodes using ProseMirror's structural sharing.
 * Retain equal prefixes/suffixes too, since a tab restore can rebuild nodes
 * from JSON. This avoids a quadratic longest-common-subsequence pass.
 */
function unchangedBlocks(before: PMNode, after: PMNode): [number, number][] {
  const matches: [number, number][] = [];
  let left = 0;
  let a = before.childCount;
  let b = after.childCount;
  // Equal rendered nodes can have very different Markdown spellings.
  // For an insertion/deletion, give surviving identities first claim.
  const oldNodes = a !== b ? new Set(before.content.content) : null;
  const newNodes = a !== b ? new Set(after.content.content) : null;
  const same = (x: PMNode, y: PMNode) =>
    x === y || (!oldNodes?.has(y) && !newNodes?.has(x) && x.eq(y));
  while (left < a && left < b && same(before.child(left), after.child(left))) {
    matches.push([left, left]);
    left++;
  }
  while (a > left && b > left && same(before.child(a - 1), after.child(b - 1))) {
    a--; b--;
  }
  const positions = new Map<PMNode, number>();
  for (let i = left; i < b; i++) positions.set(after.child(i), i);
  let next = left;
  for (let i = left; i < a; i++) {
    const j = positions.get(before.child(i)) ?? (a === b && before.child(i).eq(after.child(i)) ? i : -1);
    if (j < next) continue;
    matches.push([i, j]);
    next = j + 1;
  }
  // A final sentinel also flushes a changed or inserted last block.
  while (a <= before.childCount) matches.push([a++, b++]);
  return matches;
}

/** Project the edited PM document onto its source, lazily at a text boundary. */
export function preserveSource(
  editor: Editor, base: SourceBase, doc: PMNode, replacementHint?: Replacement,
): string {
  const { text, doc: before } = base;
  if (before.eq(doc)) return text;
  const { frontmatter, body } = splitFrontmatter(text);
  const references: Definition[] = [];
  const spans = sourceBlocks(editor, text, references);
  const definitions = references.length ? "\n\n" + references.map(r => r.source).join("\n") : "";
  const finish = (result: string) => frontmatter + keepDefinitions(
    editor.storage.markdown.parser.md, references, result, spans.length !== before.childCount,
  );
  if (spans.length === 0) {
    // Whitespace and definitions can leave PM with just its empty paragraph.
    const separator = body && !body.endsWith("\n\n")
      ? (body.endsWith("\n") ? "\n" : "\n\n")
      : (frontmatter.length > 1 && !frontmatter.endsWith("\n") ? "\n" : "");
    return text + separator + serializedBlock(editor, doc, definitions);
  }
  if (spans.length !== before.childCount) {
    // A DOM repair can split one token into several nodes. Never assume
    // positional correspondence in that case.
    return finish(changedBlock(editor, body, before, doc, definitions, replacementHint));
  }

  const gaps = spans.map((span, i) => text.slice(spans[i - 1]?.end ?? frontmatter.length, span.start));
  gaps.push(text.slice(spans[spans.length - 1]!.end));
  const invisible = gaps.filter(gap => gap.trim()).join("\n\n");

  if (doc.childCount === 1 && doc.firstChild!.type.name === "paragraph" && !doc.firstChild!.content.size) {
    return finish(invisible);
  }

  const output: string[] = [];
  const single = (node: PMNode) => doc.type.create(null, node);
  let i = 0;
  let j = 0;
  let lastOriginal = -1;
  // A heading, fence or list can interrupt a paragraph without a blank
  // line. A new pair of paragraphs needs a real Markdown block boundary.
  const gapBefore = () => {
    const gap = gaps[i]!;
    const adjacent = lastOriginal === i - 1;
    const bothParagraphs = j > 0 && j < doc.childCount &&
      doc.child(j - 1).type.name === "paragraph" && doc.child(j).type.name === "paragraph";
    lastOriginal = i;
    if (i === 0 && j > 0) return "\n\n" + gap;
    if (bothParagraphs && !gap.trim() && !/\n[ \t]*\n/.test(gap) &&
        (!adjacent || i === 0 || i === before.childCount ||
         before.child(i - 1).type !== doc.child(j - 1).type || before.child(i).type !== doc.child(j).type)) {
      return gap + (gap.includes("\n") ? "\n" : "\n\n");
    }
    return gap;
  };
  for (const [oldEnd, newEnd] of unchangedBlocks(before, doc)) {
    // A split or join edits a separator. Try that edit as one contiguous
    // change when all internal gaps are whitespace, leaving definitions alone.
    if (i < oldEnd && j < newEnd && oldEnd - i !== newEnd - j &&
        gaps.slice(i + 1, oldEnd).every(gap => !gap.trim())) {
      const section = (node: PMNode, from: number, end: number) =>
        doc.type.create(null, node.content.content.slice(from, end));
      output.push(gapBefore(), changedBlock(editor,
        text.slice(spans[i]!.start, spans[oldEnd - 1]!.end),
        section(before, i, oldEnd), section(doc, j, newEnd), definitions, replacementHint));
      i = oldEnd;
      j = newEnd;
    }
    while (i < oldEnd && j < newEnd) {
      const span = spans[i]!;
      output.push(gapBefore(), changedBlock(editor, text.slice(span.start, span.end),
        single(before.child(i++)), single(doc.child(j++)), definitions, replacementHint));
    }
    // A definition between deleted blocks still belongs to the source.
    while (i < oldEnd) {
      const gap = gaps[i++]!;
      if (gap.trim()) output.push(gap);
    }
    while (j < newEnd) {
      if (j > 0) output.push("\n\n");
      output.push(serializedBlock(editor, single(doc.child(j++)), definitions));
    }
    if (j > 0 || i === 0 || gaps[i]!.trim()) output.push(gapBefore());
    if (i < spans.length) {
      output.push(text.slice(spans[i]!.start, spans[i]!.end));
      i++; j++;
    }
  }
  return finish(output.join(""));
}
