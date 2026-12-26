import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent, within } from "@testing-library/react";
import { Menubar } from "./Menubar";
import { ModalHost } from "./ModalHost";

function renderMenubar(overrides: Record<string, unknown> = {}) {
  const props = {
    editor: null,
    sidebarCollapsed: false,
    sourceMode: false,
    focusMode: false,
    fullWidth: true,
    activeTheme: "day",
    themes: [{ id: "day", name: "Day" }] as const,
    onNew: vi.fn(),
    onOpen: vi.fn(),
    onOpenFolder: vi.fn(),
    onSave: vi.fn(),
    onSaveAs: vi.fn(),
    onExportHtml: vi.fn(),
    onExportPdf: vi.fn(),
    onFind: vi.fn(),
    onReplace: vi.fn(),
    onToggleSidebar: vi.fn(),
    onToggleSource: vi.fn(),
    onToggleFocusMode: vi.fn(),
    onToggleFullWidth: vi.fn(),
    onThemeSelect: vi.fn(),
    onNewTab: vi.fn(),
    onCloseTab: vi.fn(),
    onNextTab: vi.fn(),
    onPrevTab: vi.fn(),
    onCheckForUpdates: vi.fn(),
    ...overrides,
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  render(
    <>
      <Menubar {...(props as any)} />
      <ModalHost />
    </>,
  );
  return props;
}

describe("Menubar", () => {
  it("opens the shortcut table from the keyboard and returns focus to Help", async () => {
    renderMenubar();
    const help = screen.getByRole("button", { name: "Help" });
    help.focus();
    fireEvent.keyDown(help, { key: "ArrowDown" });
    const item = screen.getByRole("button", { name: "Keyboard Shortcuts" });
    expect(item).toHaveFocus();
    expect(help).toHaveAttribute("aria-expanded", "true");
    fireEvent.keyDown(item, { key: "ArrowDown" });
    expect(screen.getByRole("button", { name: "Check for Updates…" })).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: "ArrowUp" });
    expect(item).toHaveFocus();
    fireEvent.click(item);

    const dialog = await screen.findByRole("dialog", { name: "Keyboard Shortcuts" });
    const filter = within(dialog).getByRole("textbox", { name: "Filter shortcuts" });
    expect(filter).toHaveFocus();
    expect(help).toHaveAttribute("aria-expanded", "false");
    const table = within(dialog).getByRole("table");
    expect(within(table).getAllByRole("columnheader").map(el => el.textContent))
      .toEqual(["Action", "Shortcut", "Where"]);
    const close = within(dialog).getByRole("button", { name: "Close" });
    fireEvent.keyDown(filter, { key: "Tab", shiftKey: true });
    expect(close).toHaveFocus();
    fireEvent.keyDown(close, { key: "Tab" });
    expect(filter).toHaveFocus();
    fireEvent.change(filter, { target: { value: "tab" } });
    fireEvent.keyDown(filter, { key: "Enter" });
    const rows = within(table).getAllByRole("row").slice(1);
    expect(rows[0]).toHaveFocus();
    fireEvent.keyDown(rows[0]!, { key: "ArrowDown" });
    expect(rows[1]).toHaveFocus();
    fireEvent.keyDown(rows[1]!, { key: "End" });
    expect(rows[rows.length - 1]).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(help).toHaveFocus();
  });

  it("filters by chord or context, announces an empty result and closes by button", async () => {
    renderMenubar();
    fireEvent.click(screen.getByRole("button", { name: "Help" }));
    fireEvent.click(screen.getByText("Keyboard Shortcuts"));
    const dialog = await screen.findByRole("dialog");
    const filter = within(dialog).getByRole("textbox");
    fireEvent.change(filter, { target: { value: "ctrl+shift+s" } });
    expect(within(dialog).getByRole("rowheader")).toHaveTextContent("Save As");
    fireEvent.change(filter, { target: { value: "Outline" } });
    expect(within(dialog).getByText("Move section up")).toBeInTheDocument();
    fireEvent.change(filter, { target: { value: "no such mapping" } });
    expect(within(dialog).getByRole("status")).toHaveTextContent("No matching shortcuts");
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("exposes Help > Check for Updates… and invokes the callback", () => {
    const props = renderMenubar();
    fireEvent.click(screen.getByRole("button", { name: "Help" }));
    fireEvent.click(screen.getByText("Check for Updates…"));
    expect(props.onCheckForUpdates).toHaveBeenCalledTimes(1);
  });

  it("renders the standard top-level menus", () => {
    renderMenubar();
    for (const label of ["File", "Edit", "View", "Help"]) {
      expect(screen.getByRole("button", { name: label })).toBeTruthy();
    }
  });

  it("opens About Markd in the app modal instead of a native popup", async () => {
    renderMenubar();
    fireEvent.click(screen.getByRole("button", { name: "Help" }));
    fireEvent.click(screen.getByText("About Markd"));
    expect(await screen.findByRole("dialog", { name: "About Markd" })).toBeTruthy();
    expect(screen.getByText(/A distraction-free markdown editor/)).toBeTruthy();
  });
});
