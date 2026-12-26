import { shortcut } from "@/lib/keyboard-shortcuts";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Editor as TiptapEditor } from "@tiptap/react";
import { keyboardShortcutsModal, messageModal } from "@/lib/modal";

export interface MenuItem {
  label: string;
  shortcut?: string;
  onSelect?: () => void;
  disabled?: boolean;
  checked?: boolean;
  children?: MenuEntry[];
}

export type MenuEntry = MenuItem | "separator";

export interface Menu {
  label: string;
  items: MenuEntry[];
}

interface MenubarProps {
  editor: TiptapEditor | null;
  sidebarCollapsed: boolean;
  sourceMode: boolean;
  focusMode: boolean;
  fullWidth: boolean;
  activeTheme: string;
  themes: readonly { id: string; name: string }[];
  onNew: () => void;
  onOpen: () => void;
  onOpenFolder: () => void;
  onSave: () => void;
  onSaveAs: () => void;
  onExportHtml: () => void;
  onExportPdf: () => void;
  onFind: () => void;
  onReplace: () => void;
  onToggleSidebar: () => void;
  onToggleSource: () => void;
  onToggleFocusMode: () => void;
  onToggleFullWidth: () => void;
  onThemeSelect: (id: string) => void;
  onCheckForUpdates: () => void;
  onNewTab: () => void;
  onCloseTab: () => void;
  onNextTab: () => void;
  onPrevTab: () => void;
}

function runExec(cmd: "cut" | "copy" | "paste"): void {
  // document.execCommand is deprecated in spec but still supported by WebView2
  // and WKWebView; it remains the simplest way to trigger clipboard ops on the
  // focused editor without requiring clipboard-read permissions.
  // eslint-disable-next-line @typescript-eslint/no-deprecated
  (document as Document).execCommand(cmd);
}

export function Menubar(props: MenubarProps) {
  const {
    editor,
    sidebarCollapsed,
    sourceMode,
    focusMode,
    fullWidth,
    activeTheme,
    themes,
    onNew,
    onOpen,
    onOpenFolder,
    onSave,
    onSaveAs,
    onExportHtml,
    onExportPdf,
    onFind,
    onReplace,
    onToggleSidebar,
    onToggleSource,
    onToggleFocusMode,
    onToggleFullWidth,
    onThemeSelect,
    onCheckForUpdates,
    onNewTab,
    onCloseTab,
    onNextTab,
    onPrevTab,
  } = props;

  const [openIndex, setOpenIndex] = useState<number | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);

  const focusActive = () => {
    if (sourceMode) document.querySelector<HTMLTextAreaElement>(".markd-source-textarea")?.focus({ preventScroll: true });
    else editor?.commands.focus(undefined, { scrollIntoView: false });
  };
  const clipboard = (command: "cut" | "copy" | "paste") => { focusActive(); runExec(command); };
  const menus: Menu[] = [
    {
      label: "File",
      items: [
        { label: "New", shortcut: shortcut("newFile"), onSelect: onNew },
        { label: "Open…", shortcut: shortcut("open"), onSelect: onOpen },
        { label: "Open Folder…", onSelect: onOpenFolder },
        "separator",
        { label: "Save", shortcut: shortcut("save"), onSelect: onSave },
        { label: "Save As…", shortcut: shortcut("saveAs"), onSelect: onSaveAs },
        "separator",
        { label: "New Tab", shortcut: shortcut("newTab"), onSelect: onNewTab },
        { label: "Close Tab", shortcut: shortcut("closeTab"), onSelect: onCloseTab },
        { label: "Next Tab", shortcut: shortcut("nextTab"), onSelect: onNextTab },
        { label: "Previous Tab", shortcut: shortcut("prevTab"), onSelect: onPrevTab },
        "separator",
        { label: "Export as HTML…", onSelect: onExportHtml },
        { label: "Export as PDF…", onSelect: onExportPdf },
      ],
    },
    {
      label: "Edit",
      items: [
        {
          label: "Undo",
          shortcut: shortcut("undo"),
          onSelect: () => { focusActive(); editor?.commands.undo(); },
          disabled: !editor?.can().undo(),
        },
        {
          label: "Redo",
          shortcut: shortcut("redo"),
          onSelect: () => { focusActive(); editor?.commands.redo(); },
          disabled: !editor?.can().redo(),
        },
        "separator",
        {
          label: "Cut",
          shortcut: shortcut("cut"),
          onSelect: () => clipboard("cut"),
        },
        {
          label: "Copy",
          shortcut: shortcut("copy"),
          onSelect: () => clipboard("copy"),
        },
        {
          label: "Paste",
          shortcut: shortcut("paste"),
          onSelect: () => clipboard("paste"),
        },
        {
          label: "Select All",
          shortcut: shortcut("selectAll"),
          onSelect: () => { focusActive(); if (sourceMode) document.querySelector<HTMLTextAreaElement>(".markd-source-textarea")?.select(); else editor?.commands.selectAll(); },
        },
        "separator",
        { label: "Find…", shortcut: shortcut("find"), onSelect: onFind },
        { label: "Replace…", shortcut: shortcut("replace"), onSelect: onReplace },
      ],
    },
    {
      label: "View",
      items: [
        {
          label: sidebarCollapsed ? "Show Sidebar" : "Hide Sidebar",
          shortcut: shortcut("sidebar"),
          onSelect: onToggleSidebar,
          checked: !sidebarCollapsed,
        },
        {
          label: "Toggle Source Mode",
          shortcut: shortcut("source"),
          onSelect: onToggleSource,
          checked: sourceMode,
        },
        {
          label: "Full Width",
          onSelect: onToggleFullWidth,
          checked: fullWidth,
        },
        {
          label: "Focus Mode",
          onSelect: onToggleFocusMode,
          checked: focusMode,
        },
        "separator",
        {
          label: "Theme",
          children: themes.map((t) => ({
            label: t.name,
            onSelect: () => onThemeSelect(t.id),
            checked: t.id === activeTheme,
          })),
        },
      ],
    },
    {
      label: "Help",
      items: [
        { label: "Keyboard Shortcuts", onSelect: keyboardShortcutsModal },
        { label: "Check for Updates…", onSelect: onCheckForUpdates },
        "separator",
        {
          label: "About Markd",
          onSelect: () =>
            void messageModal(
              `Markd ${__APP_VERSION__}\n\nA distraction-free markdown editor.`,
              { title: "About Markd" },
            ),
        },
      ],
    },
  ];

  const close = useCallback(() => setOpenIndex(null), []);
  const focusMenu = useRef<"first" | "last" | null>(null);
  const restoreTrigger = useCallback(() => {
    const root = rootRef.current;
    if (root?.contains(document.activeElement)) {
      root.querySelector<HTMLButtonElement>(".open .markd-menubar-label")?.focus();
    }
  }, []);

  useLayoutEffect(() => {
    if (openIndex === null || !focusMenu.current) return;
    const items = rootRef.current?.querySelectorAll<HTMLButtonElement>(".open .markd-menubar-item:enabled");
    if (items?.length) items[focusMenu.current === "first" ? 0 : items.length - 1]?.focus();
    focusMenu.current = null;
  }, [openIndex]);

  useEffect(() => {
    if (openIndex === null) return;
    const onDocClick = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) close();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        restoreTrigger();
        close();
      }
    };
    document.addEventListener("mousedown", onDocClick);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDocClick);
      document.removeEventListener("keydown", onKey);
    };
  }, [openIndex, close, restoreTrigger]);

  const handleTopEnter = (i: number) => {
    if (openIndex !== null) setOpenIndex(i);
  };

  const handleSelect = (item: MenuItem) => {
    if (item.disabled || item.children) return;
    restoreTrigger();
    item.onSelect?.();
    close();
  };

  return (
    <div className="markd-menubar" ref={rootRef}
      onMouseDown={(e) => e.preventDefault()}
      onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) close(); }}
    >
      {menus.map((menu, i) => (
        <div
          key={menu.label}
          className={`markd-menubar-root ${openIndex === i ? "open" : ""}`}
        >
          <button
            className="markd-menubar-label"
            type="button"
            aria-expanded={openIndex === i}
            onFocus={() => { if (openIndex !== i) close(); }}
            onKeyDown={e => {
              if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
              e.preventDefault();
              const edge = e.key === "ArrowDown" ? "first" : "last";
              if (openIndex === i) {
                const items = e.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>(".markd-menubar-item:enabled");
                if (items?.length) items[edge === "first" ? 0 : items.length - 1]?.focus();
              } else {
                focusMenu.current = edge;
                setOpenIndex(i);
              }
            }}
            onClick={e => {
              focusMenu.current = e.detail === 0 && openIndex !== i ? "first" : null;
              setOpenIndex(openIndex === i ? null : i);
            }}
            onMouseEnter={() => handleTopEnter(i)}
          >
            {menu.label}
          </button>
          {openIndex === i && (
            <DropdownList items={menu.items} onSelect={handleSelect} />
          )}
        </div>
      ))}
    </div>
  );
}

function DropdownList({
  items,
  onSelect,
}: {
  items: MenuEntry[];
  onSelect: (item: MenuItem) => void;
}) {
  return (
    <div className="markd-menubar-dropdown" onKeyDown={e => {
      if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
      e.preventDefault();
      e.stopPropagation();
      const buttons = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>(
        ":scope > .markd-menubar-entry > button:enabled",
      ));
      const current = buttons.indexOf(e.target as HTMLButtonElement);
      const next = current + (e.key === "ArrowDown" ? 1 : -1);
      buttons[(next + buttons.length) % buttons.length]?.focus();
    }}>
      {items.map((entry, i) => {
        if (entry === "separator") {
          return <div key={`sep-${i}`} className="markd-menubar-separator" />;
        }
        return (
          <MenuItemRow key={entry.label} item={entry} onSelect={onSelect} />
        );
      })}
    </div>
  );
}

function MenuItemRow({
  item,
  onSelect,
}: {
  item: MenuItem;
  onSelect: (item: MenuItem) => void;
}) {
  const [submenuOpen, setSubmenuOpen] = useState(false);
  const hasChildren = !!item.children?.length;

  return (
    <div
      className="markd-menubar-entry"
      onMouseEnter={() => hasChildren && setSubmenuOpen(true)}
      onMouseLeave={() => hasChildren && setSubmenuOpen(false)}
      onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) setSubmenuOpen(false); }}
    >
      <button type="button" disabled={item.disabled}
        className={`markd-menubar-item ${item.disabled ? "disabled" : ""}`}
        aria-expanded={hasChildren ? submenuOpen : undefined}
        onClick={() => hasChildren ? setSubmenuOpen(!submenuOpen) : onSelect(item)}
      >
        <span className="markd-menubar-check" aria-hidden="true">{item.checked ? "\u2713" : ""}</span>
        <span className="markd-menubar-item-label">{item.label}</span>
        {item.shortcut && <span className="markd-menubar-shortcut">{item.shortcut}</span>}
        {hasChildren && <span className="markd-menubar-chevron" aria-hidden="true">{"\u25B8"}</span>}
      </button>
      {hasChildren && submenuOpen && item.children && (
        <div className="markd-menubar-submenu">
          <DropdownList items={item.children} onSelect={onSelect} />
        </div>
      )}
    </div>
  );
}
