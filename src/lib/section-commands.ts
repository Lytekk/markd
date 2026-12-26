import { Extension, type Editor } from "@tiptap/core";
import type { Node } from "@tiptap/pm/model";

export const SECTION_MOVE_META = "markdSectionMove";

/** Top-level block indices in the pre-move document. The two adjacent
 * ranges [start, split) and [split, end) trade places. */
export interface SectionMove {
  start: number;
  split: number;
  end: number;
}

export interface HeadingEntry {
  id: string;
  text: string;
  level: number;
  pos: number;
}

export interface RichHeading extends HeadingEntry {
  node: Node;
}

function collectHeadings(doc: Node): RichHeading[] {
  const headings: RichHeading[] = [];
  doc.descendants((node, pos) => {
    if (node.type.name === "heading") {
      headings.push({
        id: `heading-${pos}`,
        text: node.textContent,
        level: node.attrs.level as number,
        pos,
        node,
      });
    }
  });
  return headings;
}

export function extractHeadings(editor: Editor): RichHeading[] {
  return collectHeadings(editor.state.doc).filter(h => h.text.trim());
}

function sectionEndIndex(headings: HeadingEntry[], index: number): number {
  const level = headings[index]!.level;
  let end = index + 1;
  while (end < headings.length && headings[end]!.level > level) end++;
  return end;
}

export function getSectionEnd(
  headings: HeadingEntry[],
  index: number,
  docSize: number,
): number {
  return headings[sectionEndIndex(headings, index)]?.pos ?? docSize;
}

/** Keyboard moves cross one peer subtree. Count hidden descendants too,
 * so focus follows the exact occurrence even for identical headings. */
export function siblingMove(headings: HeadingEntry[], index: number, direction: -1 | 1) {
  const current = headings[index];
  if (!current) return null;
  let toIndex = index + direction;
  while (headings[toIndex] && headings[toIndex]!.level > current.level) toIndex += direction;
  if (headings[toIndex]?.level !== current.level) return null;
  const focusIndex = direction < 0 ? toIndex : index + sectionEndIndex(headings, toIndex) - toIndex;
  return { toIndex, focusIndex };
}

declare module "@tiptap/core" {
  interface Commands<ReturnType> {
    sectionCommands: {
      moveSection: (fromIndex: number, toIndex: number) => ReturnType;
    };
  }
}

export const SectionCommands = Extension.create({
  name: "sectionCommands",

  addCommands() {
    return {
      moveSection:
        (fromIndex: number, toIndex: number) =>
        ({ tr, dispatch }) => {
          if (fromIndex === toIndex) return false;

          // Outline indices exclude blank headings, but those headings still
          // delimit sections and can separate two otherwise equal-level rows.
          const all = collectHeadings(tr.doc);
          const visible = all.filter(h => h.text.trim());
          const from = visible[fromIndex];
          const to = visible[toIndex];
          if (!from || !to || from.level !== to.level) return false;
          const first = Math.min(from.pos, to.pos);
          const last = Math.max(from.pos, to.pos);
          if (all.some(h => h.pos > first && h.pos < last && h.level < from.level)) return false;

          const size = tr.doc.content.size;
          const fromEnd = getSectionEnd(all, all.indexOf(from), size);
          const targetEnd = getSectionEnd(all, all.indexOf(to), size);
          // Do not separate a visible subtree at an omitted blank heading.
          if (fromEnd !== getSectionEnd(visible, fromIndex, size) ||
              targetEnd !== getSectionEnd(visible, toIndex, size)) return false;
          // A heading inside a quote/list can be shown for navigation. Never
          // splice an open slice or insert document blocks inside its container.
          if ([from.pos, fromEnd, to.pos, targetEnd].some(pos => tr.doc.resolve(pos).depth !== 0)) return false;
          if (!dispatch) return true;

          const down = fromIndex < toIndex;
          if (tr.steps.length === 0) {
            const start = tr.doc.resolve(first).index(0);
            const split = tr.doc.resolve(down ? fromEnd : from.pos).index(0);
            const end = tr.doc.resolve(down ? targetEnd : fromEnd).index(0);
            tr.setMeta(SECTION_MOVE_META, { start, split, end } satisfies SectionMove);
          } else if (tr.getMeta(SECTION_MOVE_META)) {
            // A second move in a chain is no longer a single range swap.
            tr.setMeta(SECTION_MOVE_META, undefined);
          }

          const section = tr.doc.slice(from.pos, fromEnd);
          const destination = down ? targetEnd : to.pos;
          // Positions are already relative to tr.doc, including any earlier
          // commands in the chain. Map only through this deletion.
          const beforeDelete = tr.steps.length;
          tr.delete(from.pos, fromEnd);
          tr.insert(tr.mapping.slice(beforeDelete).map(destination), section.content);
          return true;
        },
    };
  },
});
