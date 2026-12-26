import type { Node } from "@tiptap/pm/model";
import type { MarkdownSerializerState } from "prosemirror-markdown";

// The listItem schema requires an initial paragraph. Without it PM moves
// a leading code or math block outside the list and splits off the siblings.
function updateDOM(root: HTMLElement) {
  for (const block of root.querySelectorAll("li > pre:first-child, li > div[data-latex]:first-child")) {
    const item = block.parentElement!;
    if (item.firstChild !== block) continue; // tight item with preceding bare prose
    const list = item.parentElement!;
    if (!list.querySelector("p")) list.setAttribute("data-tight", "true");
    item.prepend(root.ownerDocument.createElement("p"));
  }
}

function serialize(state: MarkdownSerializerState, node: Node) {
  // Emitting the empty schema paragraph would leave a blank line after
  // the bullet, which ends the item before its first real block.
  const second = node.maybeChild(1)?.type.name;
  const skipFirst = !node.firstChild?.content.size && (second === "codeBlock" || second === "blockMath");
  if (!skipFirst) return state.renderContent(node);
  for (let i = 1; i < node.childCount; i++) state.render(node.child(i), node, i);
}

export const listItemMarkdown = { parse: { updateDOM }, serialize };
