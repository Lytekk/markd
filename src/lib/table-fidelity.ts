import Table from "@tiptap/extension-table";
import { getHTMLFromFragment, type Editor } from "@tiptap/core";
import { Fragment, type Node as PMNode } from "@tiptap/pm/model";

/**
 * Table extension whose markdown serialize rule forks tiptap-markdown's
 * (src/extensions/nodes/table.js) to fix two cell-level data losses
 * (review-caught, pre-existing):
 *
 * 1. Their cell guard `if (cellContent.textContent.trim())` skips cells whose
 *    only content is an ATOM (raw-HTML chip, math) — the cell was emptied on
 *    save. Guard on childCount instead.
 * 2. Nothing pipe-escapes cell content. A literal `|` inside a code span or
 *    raw HTML (which bypass esc(); escape:false) split the row on the next
 *    parse — structural, non-idempotent corruption. Per GFM, `\|` is the
 *    escape for a pipe ANYWHERE in a row, including inside other inline
 *    spans (the table parser unescapes before inline parsing), so a uniform
 *    post-pass over each rendered cell segment is correct for text, code and
 *    chips alike. Mutating state.out is the lib's own pattern (trimInline).
 *
 * Headerless, spanning and multi-block tables use an HTML fallback.
 * The inTable flag lets hardBreak emit <br> as it does upstream.
 * Override lands via getMarkdownSpec's `{...default, ...extensionStorage}`
 * precedence; @tiptap/extension-table defines no storage of its own.
 */

interface TableState {
  out: string;
  inTable: boolean;
  write(s: string): void;
  renderInline(node: PMNode): void;
  ensureNewLine(): void;
  closeBlock(node: PMNode): void;
}

function childNodes(node: PMNode): PMNode[] {
  const out: PMNode[] = [];
  node.forEach((c) => out.push(c));
  return out;
}

/** GFM cells contain inline content in a single paragraph, without spans. */
function isMarkdownSerializable(node: PMNode): boolean {
  return node.childCount > 0 && childNodes(node).every((row, index) =>
    childNodes(row).every(cell =>
      cell.type.name === (index === 0 ? "tableHeader" : "tableCell") &&
      cell.attrs.colspan === 1 && cell.attrs.rowspan === 1 &&
      cell.childCount === 1 && cell.firstChild?.type.name === "paragraph",
    ),
  );
}

// TipTap already returns a complete, schema-escaped fragment. Do not
// reparse it through a div (which drops a body wrapper). Keep the HTML on
// one line so blank lines in cell data cannot terminate the raw HTML block
// or escape a containing list/quote. Reopening uses the inert raw HTML node.
function serializeTableAsHTML(node: PMNode): string {
  return getHTMLFromFragment(Fragment.from(node), node.type.schema)
    .replace(/\r/g, "&#13;")
    .replace(/\n/g, "&#10;");
}

export const FaithfulTable = Table.extend({
  addStorage() {
    return {
      markdown: {
        serialize(this: { editor: Editor }, state: TableState, node: PMNode) {
          if (!isMarkdownSerializable(node)) {
            if (this.editor.storage.markdown.options.html) {
              state.write(serializeTableAsHTML(node));
            } else {
              state.write("[table]");
            }
            state.closeBlock(node);
            return;
          }
          state.inTable = true;
          node.forEach((row, _rowOffset, i) => {
            state.write("| ");
            row.forEach((col, _colOffset, j) => {
              if (j) state.write(" | ");
              const cellContent = col.firstChild;
              if (cellContent && cellContent.childCount > 0) {
                const start = state.out.length;
                state.renderInline(cellContent);
                state.out =
                  state.out.slice(0, start) + state.out.slice(start).replace(/\|/g, "\\|");
              }
            });
            state.write(" |");
            state.ensureNewLine();
            if (!i) {
              const delimiterRow = Array.from({ length: row.childCount })
                .map(() => "---")
                .join(" | ");
              state.write(`| ${delimiterRow} |`);
              state.ensureNewLine();
            }
          });
          state.closeBlock(node);
          state.inTable = false;
        },
        parse: {
          // handled by markdown-it
        },
      },
    };
  },
});
