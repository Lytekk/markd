import { SharedEditing, type EditingBridge } from "@/lib/shared-editing";
import type { EditSnapshot } from "@/lib/edit-history";
import StarterKit from "@tiptap/starter-kit";
import { Extension } from "@tiptap/core";
import { MarkdownCodeBlock } from "@/lib/code-block-markdown";
import TableRow from "@tiptap/extension-table-row";
import TableCell from "@tiptap/extension-table-cell";
import TableHeader from "@tiptap/extension-table-header";
import TaskList from "@tiptap/extension-task-list";
import { listItemMarkdown } from "@/lib/list-item-markdown";
import { setupMarkdownTasks } from "@/lib/task-list-markdown";
import TaskItem from "@tiptap/extension-task-item";
import Placeholder from "@tiptap/extension-placeholder";
import { PathAwareLink } from "@/lib/path-aware-link";
import { common, createLowlight } from "lowlight";
import { SearchAndReplace } from "@/lib/search-and-replace";
import { SectionCommands } from "@/lib/section-commands";
import { ImagePasteDrop } from "@/lib/image-paste-drop";
import { ResolvedImage } from "@/lib/resolved-image";
import { CodeBlockEnhance } from "@/lib/code-block-enhance";
import { ExternalLinkOpen } from "@/lib/external-link-open";
import { SlashMenu } from "@/lib/slash-menu";
import { FocusMode } from "@/lib/focus-mode";
import { MermaidPreview } from "@/lib/mermaid-preview";
import { InlineMath, BlockMath } from "@/lib/math";
import { OutlineHeading } from "@/lib/outline-heading";
import { HeadingFlash } from "@/lib/heading-flash";
import { applyMinimalEscaping, FaithfulCode, FaithfulText } from "@/lib/markdown-fidelity";
import { RawInlineHTML, RawBlockHTML } from "@/lib/raw-html";
import { FaithfulTable } from "@/lib/table-fidelity";

const lowlight = createLowlight(common);

const MarkdownImage = ResolvedImage.extend({
  addAttributes() {
    // These must remain strings even when they look like numbers or booleans.
    return {
      ...this.parent?.(),
      src: { default: null, parseHTML: el => el.getAttribute("src") },
      alt: { default: null, parseHTML: el => el.getAttribute("alt") },
      title: { default: null, parseHTML: el => el.getAttribute("title") },
    };
  },
});

const MarkdownTaskList = TaskList.extend({
  // Mixed bullets are legal. Require at least one task so toggleTaskList
  // cannot simply relabel a plain bullet list without creating any tasks.
  content: "(taskItem | listItem+ taskItem) (taskItem | listItem)*",

  addAttributes() {
    return {
      tight: {
        default: true,
        rendered: false,
        parseHTML: el => el.dataset.tight === "true" || !el.querySelector(":scope > li > p"),
      },
    };
  },

  addStorage() {
    return { markdown: { parse: { setup: setupMarkdownTasks } } };
  },
});

const StrikeShortcut = Extension.create({
  name: "strikeShortcut",
  addKeyboardShortcuts() {
    return {
      "Mod-Shift-x": () => this.editor.commands.toggleStrike(),
    };
  },
});

export interface ExtensionOptions {
  getFileDir: () => string;
  getSnapshot?: () => EditSnapshot | null;
  editingBridge?: EditingBridge;
}

export function getExtensions(opts: ExtensionOptions) {
  // Round-trip fidelity: swap prosemirror-markdown's over-eager escaping for
  // the minimal policy before any serializer exists (see markdown-fidelity.ts).
  applyMinimalEscaping();
  return [
    StarterKit.configure({
      history: opts.editingBridge ? false : undefined,
      codeBlock: false, // replaced by CodeBlockLowlight
      text: false, // replaced by FaithfulText (no HTML-entity escaping on save)
      code: false, // replaced by FaithfulCode (bold/italic may wrap code spans)
    }).extend({
      // Allow numbered tasks without changing the ordered list commands or start number.
      addExtensions() {
        return (this.parent?.() ?? []).map(ext => {
          if (ext.type !== "node") return ext;
          if (ext.name === "orderedList") return ext.extend({ content: "(listItem | taskItem)+" });
          if (ext.name === "listItem") {
            return ext.extend({ addStorage: () => ({ markdown: listItemMarkdown }) });
          }
          return ext;
        });
      },
    }),
    ...(opts.editingBridge ? [SharedEditing.configure({ bridge: opts.editingBridge })] : []),
    FaithfulText,
    FaithfulCode,
    RawInlineHTML,
    RawBlockHTML,
    MarkdownCodeBlock.configure({
      lowlight,
      defaultLanguage: "plaintext",
    }),
    MarkdownImage.configure({
      inline: true,
      allowBase64: true,
      getFileDir: opts.getFileDir,
    }),
    FaithfulTable.configure({
      resizable: true,
    }),
    TableRow,
    TableCell,
    TableHeader,
    MarkdownTaskList,
    TaskItem.configure({
      nested: true,
    }),
    Placeholder.configure({
      placeholder: "Start writing…",
    }),
    PathAwareLink.configure({
      // Don't navigate the webview on click (that would leave the app). Opening
      // in the system browser is a separate, capability-gated follow-up.
      openOnClick: false,
      autolink: true,
      linkOnPaste: true,
      HTMLAttributes: { rel: "noopener noreferrer nofollow", target: "_blank" },
    }),
    SearchAndReplace,
    ImagePasteDrop,
    SectionCommands.configure({ getSnapshot: opts.getSnapshot }),
    StrikeShortcut,
    CodeBlockEnhance,
    ExternalLinkOpen,
    SlashMenu,
    FocusMode,
    HeadingFlash,
    OutlineHeading,
    MermaidPreview,
    InlineMath,
    BlockMath,
  ];
}
