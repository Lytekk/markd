import CodeBlockLowlight from "@tiptap/extension-code-block-lowlight";
import type { Node } from "@tiptap/pm/model";
import type { MarkdownSerializerState } from "prosemirror-markdown";

function serialize(state: MarkdownSerializerState, node: Node) {
  const body = node.textContent;
  const language = String(node.attrs.language ?? "").split(/[\r\n]/, 1)[0]!;
  // CommonMark forbids backticks anywhere in a backtick fence's info string.
  const useTildes = language.includes("`");
  let length = 3;
  for (const run of body.matchAll(useTildes ? /~{3,}/g : /`{3,}/g)) {
    length = Math.max(length, run[0].length + 1);
  }
  const fence = (useTildes ? "~" : "`").repeat(length);
  const info = useTildes && language.startsWith("~") ? " " + language : language;
  // The parser strips exactly one final LF. Keep it separate from body LFs
  // and use text() to reapply the current list/quote prefix on every line.
  state.text(fence + info + "\n" + (body ? body + "\n" : "") + fence, false);
  state.closeBlock(node);
}

export const MarkdownCodeBlock = CodeBlockLowlight.extend({
  addStorage() {
    return { markdown: { serialize } };
  },
});
