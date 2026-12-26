import { Extension, type Editor } from "@tiptap/core";
import type { Node } from "@tiptap/pm/model";
import { Transform } from "@tiptap/pm/transform";
import type { EditSnapshot } from "./edit-history";
import { movedSectionSource, preserveSource, type SourceBase } from "./source-preservation";

export const SECTION_SOURCE_META = "markdSectionSource";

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

export const SectionCommands = Extension.create<{
  getSnapshot?: () => Pick<EditSnapshot, "text" | "rendered"> | null | undefined;
}>({
  name: "sectionCommands",

  addCommands() {
    return {
      moveSection:
        (fromIndex: number, toIndex: number) =>
        ({ editor, tr, dispatch }) => {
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
          // Dragover asks only about structure. Read the active tab and parse
          // its Markdown once the user actually requests a move.
          if (!dispatch) return true;

          const down = fromIndex < toIndex;
          // TipTap can dispatch even when a command returns false. Prepare
          // the actual steps separately until the Markdown is safe to use.
          const section = tr.doc.slice(from.pos, fromEnd);
          const destination = down ? targetEnd : to.pos;
          const swap = new Transform(tr.doc).delete(from.pos, fromEnd);
          swap.insert(swap.mapping.map(destination), section.content);
          let text: string | null = null;
          if (this.options.getSnapshot) {
            const snapshot = this.options.getSnapshot();
            if (snapshot?.rendered?.doc !== tr.before || !editor.storage.markdown) return false;
            // A chain can already contain another move or a text edit.
            const base: SourceBase = tr.getMeta(SECTION_SOURCE_META) ?? { doc: tr.before, text: snapshot.text };
            const source = base.doc === tr.doc ? base : { doc: tr.doc, text: preserveSource(editor, base, tr.doc) };
            text = movedSectionSource(editor, source, swap.doc, {
              start: tr.doc.resolve(first).index(0),
              split: tr.doc.resolve(down ? fromEnd : from.pos).index(0),
              end: tr.doc.resolve(down ? targetEnd : fromEnd).index(0),
            });
            if (text === null) return false;
          }
          for (const step of swap.steps) tr.step(step);
          if (text !== null) tr.setMeta(SECTION_SOURCE_META, { doc: tr.doc, text } satisfies SourceBase);
          return true;
        },
    };
  },
});
