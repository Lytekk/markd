import type MarkdownIt from "markdown-it";

// tiptap-markdown calls setup on every parse with the same markdown-it instance.
const configured = new WeakSet<MarkdownIt>();

export function setupMarkdownTasks(md: MarkdownIt) {
  if (configured.has(md)) return;
  configured.add(md);

  // Consume the marker before inline parsing (even when [x] is a reference).
  // Carry state directly on the list tokens. No generated HTML input and no
  // exception to the raw HTML policy for lookalike user-supplied checkboxes.
  md.core.ruler.before("inline", "markd_tasks", ({ tokens }) => {
    const lists: typeof tokens = [];
    tokens.forEach((token, i) => {
      if (token.type === "bullet_list_open" || token.type === "ordered_list_open") {
        lists[token.level] = token;
      }
      if (token.type !== "list_item_open") return;
      const list = lists[token.level - 1];
      const inline = tokens[i + 2];
      if (!list || tokens[i + 1]?.type !== "paragraph_open" || inline?.type !== "inline") return;

      const marker = /^\[([ xX])\](?:[ \t]+|$)/.exec(inline.content);
      if (!marker) return;
      if (list.type === "bullet_list_open") list.attrSet("data-type", "taskList");
      token.attrSet("data-type", "taskItem");
      token.attrSet("data-checked", String(marker[1] !== " "));
      inline.content = inline.content.slice(marker[0].length);
    });
  });
}
