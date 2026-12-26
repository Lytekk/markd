import type { SourceCommand } from "./source-commands";

// The first chord is also the menu/palette hint. Mod means the platform's
// primary editing modifier. Physical Control and Alt are written explicitly.
type Binding = readonly [chord: string, action: string, where: string, ...alternatives: string[]];

const app = {
  newFile: ["Mod+N", "New file", "App"],
  open: ["Mod+O", "Open file", "App"],
  save: ["Mod+S", "Save", "Active tab"],
  saveAs: ["Mod+Shift+S", "Save As", "Active tab"],
  reload: ["Mod+R", "Reload from disk", "Active file"],
  reloadAll: ["Mod+Shift+R", "Reload all files", "Tabs with files on disk"],
  newTab: ["Mod+T", "New tab", "App"],
  closeTab: ["Mod+W", "Close tab", "Active tab"],
  closeAll: ["Mod+Shift+W", "Close all tabs", "App"],
  reopen: ["Mod+Shift+T", "Reopen closed tab", "Closed tab history"],
  nextTab: ["Mod+Tab", "Next tab", "Multiple tabs"],
  prevTab: ["Mod+Shift+Tab", "Previous tab", "Multiple tabs"],
  switchTab: ["Mod+Shift+E", "Search open tabs", "Multiple tabs"],
  palette: ["Mod+Shift+P", "Command palette", "App"],
  snippet: ["Mod+Space", "Insert snippet", "When an input method is idle"],
  source: ["Mod+/", "Switch Rich / Source", "Active tab"],
  sidebar: ["Mod+\\", "Show or hide sidebar", "App"],
  zoomIn: ["Mod+=", "Zoom in", "App", "Mod++"],
  zoomOut: ["Mod+-", "Zoom out", "App"],
  zoomReset: ["Mod+0", "Reset zoom", "App"],
  find: ["Mod+F", "Find", "Active tab"],
  replace: ["Mod+H", "Find and replace", "Active tab"],
  findSelection: ["Mod+F3", "Find selection or word", "Rich or Source · ASCII word"],
  link: ["Mod+K", "Add or edit link", "Rich · Source adds only"],
  next: ["F3", "Next match", "Current search"],
  previous: ["Shift+F3", "Previous match", "Current search"],
  files: ["Alt+1", "Show Recent", "Sidebar"],
  outline: ["Alt+2", "Show Outline", "Sidebar"],
} as const satisfies Record<string, Binding>;

// Only these commands take priority over editor keymaps. In particular,
// unshifted Mod+E belongs to the editor and Mod+Alt+0 is not zoom reset.
type AppAction = keyof typeof app;
const appChords = new Map<string, AppAction>();
for (const id of Object.keys(app) as AppAction[]) {
  const [first, , , ...rest] = app[id];
  for (const chord of [first, ...rest]) appChords.set(chord, id);
}

export function appShortcut(event: KeyboardEvent): AppAction | null {
  const mod = event.ctrlKey || event.metaKey;
  if (mod && event.altKey) return null;
  if (event.isComposing && event.key === " ") return null;
  const key = event.key;
  const name = key === " " ? "Space" : key.length === 1 ? key.toUpperCase() : key;
  const prefix = mod ? "Mod+" : event.altKey ? "Alt+" : "";
  // Shifted characters such as + may already include the modifier.
  const shifted = event.shiftKey && appChords.get(prefix + "Shift+" + name);
  return shifted || appChords.get(prefix + name) || null;
}

export const formatChords = {
  Bold: "Mod+B",
  Italic: "Mod+I",
  Code: "Mod+E",
  Strikethrough: "Mod+Shift+X",
  Blockquote: "Mod+Shift+B",
  "Ordered List": "Mod+Shift+7",
  "Bullet List": "Mod+Shift+8",
  "Task List": "Mod+Shift+9",
  "Code Block": "Mod+Alt+C",
  "Heading 1": "Mod+Alt+1",
  "Heading 2": "Mod+Alt+2",
  "Heading 3": "Mod+Alt+3",
  "Heading 4": "Mod+Alt+4",
  "Heading 5": "Mod+Alt+5",
  "Heading 6": "Mod+Alt+6",
} as const satisfies Partial<Record<SourceCommand, string>>;

const local = {
  enter: ["Enter", "Next match", "Find or Replace field"],
  enterBack: ["Shift+Enter", "Previous match", "Find or Replace field"],
  endSearch: ["Escape", "Close search", "Find panel focused"],
  undo: ["Mod+Z", "Undo", "Rich and Source"],
  redo: ["Mod+Shift+Z", "Redo", "Rich and Source", "Mod+Y"],
  cut: ["Mod+X", "Cut", "Text selection"],
  copy: ["Mod+C", "Copy", "Text selection"],
  paste: ["Mod+V", "Paste", "Editable text"],
  selectAll: ["Mod+A", "Select all", "Focused editor or field"],
  paragraph: ["Mod+Alt+0", "Set paragraph", "Rich"],
  lineBreak: ["Shift+Enter", "Line break or exit code block", "Rich", "Mod+Enter"],
  split: ["Enter", "Split item or exit empty item", "Rich list"],
  indent: ["Tab", "Indent list item", "Rich list · after another item"],
  outdent: ["Shift+Tab", "Outdent list item", "Rich list"],
  cell: ["Tab", "Next cell or add row", "Rich table"],
  prevCell: ["Shift+Tab", "Previous cell", "Rich table"],
  spaces: ["Tab", "Insert two spaces", "Source · replaces selection", "Shift+Tab"],
  moveUp: ["Alt+↑", "Move section up", "Rich · Outline heading focused"],
  moveDown: ["Alt+↓", "Move section down", "Rich · Outline heading focused"],
  select: ["↑", "Change selection", "Palette or picker", "↓"],
  run: ["Enter", "Choose selected item", "Palette or picker"],
  dismiss: ["Escape", "Dismiss", "Palette, picker or dialog"],
  toolbarHints: ["Hold Ctrl", "Show formatting hints", "Toolbar"],
  sidebarHints: ["Hold Alt", "Show sidebar hints", "Sidebar"],
  wheel: ["Mod+Wheel", "Zoom in or out", "Mouse wheel"],
  openLink: ["Mod+Click", "Open link externally", "Rich link"],
} as const satisfies Record<string, Binding>;

const hints = { ...app, ...local };
export const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/i.test(navigator.platform);

export function keyLabel(chord: string, mac = isMac): string {
  // The app accepts Control as well as Command. Prefer Control where
  // macOS normally owns the equivalent Command shortcut (e.g. Cmd+Tab).
  const control = /^(Mod\+(Shift\+)?Tab|Mod\+H|Mod\+Space)$/.test(chord);
  return chord.replace("Mod+", mac && !control ? "Cmd+" : "Ctrl+")
    .replace("Alt", mac ? "Option" : "Alt");
}

export function shortcut(id: keyof typeof hints): string {
  return keyLabel(hints[id][0]);
}

const formatting: Binding[] = Object.entries(formatChords).map(([command, chord]) =>
  [chord, command === "Code" ? "Inline code" : command, "Rich and Source"],
);
const bindings: Binding[] = [...Object.values(app), ...Object.values(local), ...formatting];

export function keyboardRows(mac = isMac) {
  return bindings.map(([chord, action, where, ...others]) => ({
    action, where, keys: [chord, ...others].map(combo => keyLabel(combo, mac)),
  }));
}
