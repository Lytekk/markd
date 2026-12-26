import Link from "@tiptap/extension-link";
import { PasteRule } from "@tiptap/core";
import { defaultMarkdownSerializer } from "prosemirror-markdown";

const link = defaultMarkdownSerializer.marks.link!;
const serialize: typeof link = {
  ...link,
  close(state, mark, parent, index) {
    // The stock closer escapes quotes, but a literal backslash can escape
    // that quote and a literal entity can decode again on the next import.
    const title: string | null = mark.attrs.title;
    if (title) {
      const escaped = title.replace(/\\/g, "\\\\").replace(/&(?=#?\w+;)/g, "&amp;").replace(/\n/g, "&#10;");
      if (escaped !== title) mark = mark.type.create({ ...mark.attrs, title: escaped });
    }
    return typeof link.close === "string" ? link.close : link.close(state, mark, parent, index);
  },
};

/** `.md` is a real TLD. Keep upstream URL detection and safety checks, but
 * don't turn the tail of a filesystem path into a separate domain link. */
export const PathAwareLink = Link.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      // TipTap's default attribute parser coerces "002" and "false".
      title: { default: null, parseHTML: el => el.getAttribute("title") },
    };
  },

  addStorage() {
    return { markdown: { serialize } };
  },

  addPasteRules() {
    return (this.parent?.() ?? []).map(rule => new PasteRule({
      find: rule.find,
      handler: props => {
        // Read the document, not only the clipboard: the path prefix may have
        // already been typed before its filename was pasted.
        const from = props.state.doc.resolve(props.range.from);
        const preceding = from.parent.textBetween(Math.max(0, from.parentOffset - 1), from.parentOffset);
        if (preceding === "/" || preceding === "\\") return;
        return rule.handler(props);
      },
    }));
  },
});
