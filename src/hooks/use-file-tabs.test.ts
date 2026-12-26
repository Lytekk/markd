import { describe, it, expect, beforeEach } from "vitest";
import { loadClosedStack, persistClosedStack, CLOSED_STACK_KEY, CLOSED_STACK_CAP } from "./use-file-tabs";

describe("closed-tab stack persistence", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("returns [] when nothing is persisted", () => {
    expect(loadClosedStack()).toEqual([]);
  });

  it("round-trips a single closed tab", () => {
    const stack = [
      { id: "a", fileName: "a.md", filePath: "/tmp/a.md", scrollTop: 0, content: null },
    ];
    persistClosedStack(stack);
    expect(loadClosedStack()).toEqual(stack);
  });

  it("caps persistence at CLOSED_STACK_CAP entries (most recent kept)", () => {
    const oversized = Array.from({ length: CLOSED_STACK_CAP + 3 }, (_, i) => ({
      id: `id-${i}`,
      fileName: `f-${i}.md`,
      filePath: `/tmp/f-${i}.md`,
      scrollTop: 0,
      content: null,
    }));
    persistClosedStack(oversized);
    const loaded = loadClosedStack();
    expect(loaded.length).toBe(CLOSED_STACK_CAP);
    expect(loaded[loaded.length - 1]!.id).toBe(`id-${CLOSED_STACK_CAP + 2}`);
  });

  it("returns [] when JSON is malformed", () => {
    localStorage.setItem(CLOSED_STACK_KEY, "{not json");
    expect(loadClosedStack()).toEqual([]);
  });

  it("uses storage key 'markd-closed-tabs'", () => {
    expect(CLOSED_STACK_KEY).toBe("markd-closed-tabs");
  });
});

import { renderHook, act } from "@testing-library/react";
import { useFileTabs, type FileTab } from "./use-file-tabs";

describe("useFileTabs — reopen closed tab", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("exposes reopenLastClosed and closedStack", () => {
    const { result } = renderHook(() => useFileTabs());
    expect(typeof result.current.reopenLastClosed).toBe("function");
    expect(Array.isArray(result.current.closedStack)).toBe(true);
  });

  it("pushes a closed named tab onto the stack", () => {
    const { result } = renderHook(() => useFileTabs());
    act(() => {
      result.current.openInTab("doc.md", "/tmp/doc.md", "hello");
    });
    const docId = result.current.tabs.find((t) => t.filePath === "/tmp/doc.md")!.id;
    act(() => {
      result.current.closeTab(docId);
    });
    expect(result.current.closedStack.length).toBe(1);
    expect(result.current.closedStack[0]!.filePath).toBe("/tmp/doc.md");
  });

  it("does not push the synthetic 'last tab closed' fresh untitled", () => {
    const { result } = renderHook(() => useFileTabs());
    const onlyId = result.current.tabs[0]!.id;
    act(() => {
      result.current.closeTab(onlyId);
    });
    expect(result.current.closedStack.length).toBe(0);
  });

  it("reopenLastClosed restores a named tab from the stack and pops it", () => {
    const { result } = renderHook(() => useFileTabs());
    act(() => {
      result.current.openInTab("doc.md", "/tmp/doc.md", "hello");
    });
    const docId = result.current.tabs.find((t) => t.filePath === "/tmp/doc.md")!.id;
    act(() => {
      result.current.closeTab(docId);
    });
    expect(result.current.tabs.some((t) => t.filePath === "/tmp/doc.md")).toBe(false);
    let reopened: { tab: { filePath: string | null } | null } = { tab: null };
    act(() => {
      reopened = result.current.reopenLastClosed();
    });
    expect(reopened.tab?.filePath).toBe("/tmp/doc.md");
    expect(result.current.closedStack.length).toBe(0);
  });

  it("reopenLastClosed returns { tab: null } when stack is empty", () => {
    const { result } = renderHook(() => useFileTabs());
    let reopened: { tab: { filePath: string | null } | null } = { tab: { filePath: "x" } };
    act(() => {
      reopened = result.current.reopenLastClosed();
    });
    expect(reopened.tab).toBeNull();
  });

  it("restores a popped named entry when its disk reopen is superseded", () => {
    const { result } = renderHook(() => useFileTabs());
    act(() => {
      result.current.openInTab("doc.md", "/tmp/doc.md", "hello");
    });
    const docId = result.current.tabs.find((tab) => tab.filePath === "/tmp/doc.md")!.id;
    act(() => {
      result.current.closeTab(docId);
    });
    let reopened: ReturnType<typeof result.current.reopenLastClosed> = { tab: null };
    act(() => {
      reopened = result.current.reopenLastClosed();
    });
    act(() => {
      result.current.restoreClosedTab(reopened.tab!);
    });

    expect(result.current.closedStack).toContainEqual(expect.objectContaining({
      id: docId,
      filePath: "/tmp/doc.md",
    }));
  });

  it("caps the in-memory closed stack at CLOSED_STACK_CAP", () => {
    const { result } = renderHook(() => useFileTabs());
    for (let i = 0; i < 12; i++) {
      const path = `/tmp/f-${i}.md`;
      act(() => {
        result.current.openInTab(`f-${i}.md`, path, `content-${i}`);
      });
      const id = result.current.tabs.find((t) => t.filePath === path)!.id;
      act(() => {
        result.current.closeTab(id);
      });
    }
    expect(result.current.closedStack.length).toBe(10);
    expect(result.current.closedStack[result.current.closedStack.length - 1]!.filePath).toBe("/tmp/f-11.md");
    expect(result.current.closedStack.some((t) => t.filePath === "/tmp/f-0.md")).toBe(false);
  });
});

describe("useFileTabs — MRU / quick-switch ordering", () => {
  beforeEach(() => localStorage.clear());

  it("exposes getMru with the active tab most-recent first", () => {
    const { result } = renderHook(() => useFileTabs());
    const first = result.current.tabs[0]!.id;
    expect(result.current.getMru()[0]).toBe(first);
  });

  it("moves a switched-to tab to the front of the MRU", () => {
    const { result } = renderHook(() => useFileTabs());
    act(() => { result.current.openInTab("a.md", "/tmp/a.md", "A"); });
    act(() => { result.current.openInTab("b.md", "/tmp/b.md", "B"); });
    const aId = result.current.tabs.find((t) => t.filePath === "/tmp/a.md")!.id;
    act(() => { result.current.switchTab(aId); });
    expect(result.current.getMru()[0]).toBe(aId);
  });

  it("prunes a closed (non-active) tab from the MRU list", () => {
    const { result } = renderHook(() => useFileTabs());
    act(() => { result.current.openInTab("a.md", "/tmp/a.md", "A"); });
    const aId = result.current.tabs.find((t) => t.filePath === "/tmp/a.md")!.id;
    act(() => { result.current.openInTab("b.md", "/tmp/b.md", "B"); });
    act(() => { result.current.closeTab(aId); });
    expect(result.current.getMru()).not.toContain(aId);
  });
});

describe("useFileTabs — updateTabPath (file renamed/moved on disk)", () => {
  beforeEach(() => localStorage.clear());

  it("updates the target tab's path and name in place", () => {
    const { result } = renderHook(() => useFileTabs());
    act(() => { result.current.openInTab("a.md", "/tmp/a.md", "A"); });
    const id = result.current.tabs.find((t) => t.filePath === "/tmp/a.md")!.id;
    act(() => { result.current.updateTabPath(id, "/tmp/renamed.md", "renamed.md"); });
    const tab = result.current.tabs.find((t) => t.id === id)!;
    expect(tab.filePath).toBe("/tmp/renamed.md");
    expect(tab.fileName).toBe("renamed.md");
  });

  it("leaves other tabs untouched", () => {
    const { result } = renderHook(() => useFileTabs());
    act(() => { result.current.openInTab("a.md", "/tmp/a.md", "A"); });
    act(() => { result.current.openInTab("b.md", "/tmp/b.md", "B"); });
    const aId = result.current.tabs.find((t) => t.filePath === "/tmp/a.md")!.id;
    act(() => { result.current.updateTabPath(aId, "/tmp/a2.md", "a2.md"); });
    const b = result.current.tabs.find((t) => t.filePath === "/tmp/b.md");
    expect(b!.fileName).toBe("b.md");
  });

  it("persists a renamed background tab so restart hydration follows its new path", async () => {
    const { result } = renderHook(() => useFileTabs());
    act(() => { result.current.openInTab("a.md", "/tmp/a.md", "A"); });
    const id = result.current.tabs.find((t) => t.filePath === "/tmp/a.md")!.id;
    act(() => { result.current.updateTabPath(id, "/tmp/renamed.md", "renamed.md"); });
    await act(async () => {
      await Promise.resolve();
    });

    const persisted = JSON.parse(localStorage.getItem("markd-tabs")!);
    expect(persisted.tabs).toContainEqual(expect.objectContaining({
      id,
      filePath: "/tmp/renamed.md",
      fileName: "renamed.md",
    }));
  });
});

describe("useFileTabs — markTabClean (revert-to-saved clears the indicator)", () => {
  beforeEach(() => localStorage.clear());

  it("clears the active tab's dirty flag", () => {
    const { result } = renderHook(() => useFileTabs());
    act(() => { result.current.markTabDirty(); });
    const activeId = result.current.activeTabId;
    expect(result.current.tabs.find((t) => t.id === activeId)!.isDirty).toBe(true);
    act(() => { result.current.markTabClean(); });
    expect(result.current.tabs.find((t) => t.id === activeId)!.isDirty).toBe(false);
  });

  it("leaves other tabs' dirty flags untouched", () => {
    const { result } = renderHook(() => useFileTabs());
    act(() => { result.current.openInTab("a.md", "/tmp/a.md", "A"); });
    const aId = result.current.tabs.find((t) => t.filePath === "/tmp/a.md")!.id;
    act(() => { result.current.markTabDirty(aId); });
    act(() => { result.current.openInTab("b.md", "/tmp/b.md", "B"); });
    act(() => { result.current.markTabDirty(); });
    act(() => { result.current.markTabClean(); });
    expect(result.current.tabs.find((t) => t.id === aId)!.isDirty).toBe(true);
    const activeId = result.current.activeTabId;
    expect(result.current.tabs.find((t) => t.id === activeId)!.isDirty).toBe(false);
  });
});

describe("useFileTabs — background write ownership", () => {
  beforeEach(() => localStorage.clear());

  it("refuses to settle a background save after that tab changed", () => {
    const { result } = renderHook(() => useFileTabs());
    act(() => { result.current.openInTab("a.md", "/tmp/a.md", "A"); });
    const id = result.current.tabs.find((tab) => tab.filePath === "/tmp/a.md")!.id;
    const revision = result.current.getTabRevision(id);

    act(() => { result.current.markTabDirty(id); });
    let saved = true;
    act(() => {
      saved = result.current.markTabSaved(id, {
        savedContent: "A",
        expectedRevision: revision,
      });
    });

    expect(saved).toBe(false);
    expect(result.current.tabs.find((tab) => tab.id === id)!.isDirty).toBe(true);
  });

  it("does not advance ownership when a saved-state mirror repeats settled data", () => {
    const { result } = renderHook(() => useFileTabs());
    act(() => { result.current.openInTab("a.md", "/tmp/a.md", "A"); });
    const id = result.current.tabs.find((tab) => tab.filePath === "/tmp/a.md")!.id;

    act(() => { result.current.markTabSaved(id, { savedContent: "A" }); });
    const settledRevision = result.current.getTabRevision(id);
    act(() => { result.current.markTabSaved(id, { savedContent: "A" }); });

    expect(result.current.getTabRevision(id)).toBe(settledRevision);
  });
});

describe("useFileTabs — unsaved-edit snapshots survive tab creation (batching clobber)", () => {
  beforeEach(() => localStorage.clear());

  it("newTab preserves the departing tab's unsaved content", () => {
    const { result } = renderHook(() => useFileTabs());
    act(() => { result.current.registerGetMarkdown(() => "EDITED CONTENT"); });
    const firstId = result.current.activeTabId;
    // snapshot + create are batched into one React flush — the snapshot's
    // functional update must not be clobbered by the create's setTabs.
    act(() => { result.current.newTab(); });
    expect(result.current.tabs.find((t) => t.id === firstId)!.content).toBe("EDITED CONTENT");
  });

  it("openInTab (new file) preserves the departing tab's unsaved content", () => {
    const { result } = renderHook(() => useFileTabs());
    act(() => { result.current.registerGetMarkdown(() => "EDITED"); });
    // dirty first tab → openInTab's untitled-reuse branch is skipped (mirrors
    // the real app, where typing marks the tab dirty)
    act(() => { result.current.markTabDirty(); });
    const firstId = result.current.activeTabId;
    act(() => { result.current.openInTab("a.md", "/tmp/a.md", "A"); });
    expect(result.current.tabs.find((t) => t.id === firstId)!.content).toBe("EDITED");
  });

  it("reopenLastClosed (untitled) preserves the departing tab's unsaved content", () => {
    localStorage.setItem(
      CLOSED_STACK_KEY,
      JSON.stringify([{ id: "z", fileName: "Untitled", filePath: null, scrollTop: 0, content: "old" }]),
    );
    const { result } = renderHook(() => useFileTabs());
    act(() => { result.current.registerGetMarkdown(() => "KEEP ME"); });
    act(() => { result.current.markTabDirty(); });
    const firstId = result.current.activeTabId;
    act(() => { result.current.reopenLastClosed(); });
    expect(result.current.tabs.find((t) => t.id === firstId)!.content).toBe("KEEP ME");
  });
});

describe("useFileTabs — skip markdown serialize when the buffer is clean", () => {
  beforeEach(() => localStorage.clear());

  it("keeps the departing tab's existing content (skips getMarkdown) when clean, and still caches docJSON", () => {
    const { result } = renderHook(() => useFileTabs());
    act(() => { result.current.openInTab("a.md", "/tmp/a.md", "AAA"); });
    act(() => { result.current.openInTab("b.md", "/tmp/b.md", "BBB"); });
    let getMarkdownCalls = 0;
    act(() => {
      result.current.registerGetMarkdown(() => { getMarkdownCalls++; return "SERIALIZED"; });
      result.current.registerGetJSON(() => ({ type: "doc", content: [{ type: "paragraph" }] }));
      result.current.registerIsClean(() => true);
    });
    const aId = result.current.tabs.find((t) => t.filePath === "/tmp/a.md")!.id;
    const bId = result.current.tabs.find((t) => t.filePath === "/tmp/b.md")!.id;
    act(() => { result.current.switchTab(aId); }); // leaving b (active + clean)
    const b = result.current.tabs.find((t) => t.id === bId)!;
    expect(b.content).toBe("BBB"); // existing content kept, NOT the serialize
    expect(getMarkdownCalls).toBe(0); // serialize skipped
    expect(b.docJSON).toEqual({ type: "doc", content: [{ type: "paragraph" }] }); // JSON still cached
  });

  it("serializes via getMarkdown when the buffer is NOT clean", () => {
    const { result } = renderHook(() => useFileTabs());
    act(() => { result.current.openInTab("a.md", "/tmp/a.md", "AAA"); });
    act(() => { result.current.openInTab("b.md", "/tmp/b.md", "BBB"); });
    act(() => {
      result.current.registerGetMarkdown(() => "SERIALIZED");
      result.current.registerIsClean(() => false);
    });
    const aId = result.current.tabs.find((t) => t.filePath === "/tmp/a.md")!.id;
    const bId = result.current.tabs.find((t) => t.filePath === "/tmp/b.md")!.id;
    act(() => { result.current.switchTab(aId); });
    expect(result.current.tabs.find((t) => t.id === bId)!.content).toBe("SERIALIZED");
  });

  it("defaults to serialize (getMarkdown) when no isClean is registered — the safe default", () => {
    const { result } = renderHook(() => useFileTabs());
    act(() => { result.current.openInTab("a.md", "/tmp/a.md", "AAA"); });
    act(() => { result.current.openInTab("b.md", "/tmp/b.md", "BBB"); });
    act(() => { result.current.registerGetMarkdown(() => "SERIALIZED"); }); // no registerIsClean
    const aId = result.current.tabs.find((t) => t.filePath === "/tmp/a.md")!.id;
    const bId = result.current.tabs.find((t) => t.filePath === "/tmp/b.md")!.id;
    act(() => { result.current.switchTab(aId); });
    expect(result.current.tabs.find((t) => t.id === bId)!.content).toBe("SERIALIZED");
  });
});

describe("useFileTabs — source-mode snapshots (content-truth accessors)", () => {
  beforeEach(() => localStorage.clear());

  it("a getJSON returning undefined (source mode) overwrites a prior docJSON cache", () => {
    const { result } = renderHook(() => useFileTabs());
    act(() => { result.current.openInTab("a.md", "/tmp/a.md", "AAA"); });
    act(() => { result.current.openInTab("b.md", "/tmp/b.md", "BBB"); });
    // Rendered mode first: leaving b caches its PM JSON.
    act(() => {
      result.current.registerGetMarkdown(() => "RENDERED");
      result.current.registerGetJSON(() => ({ type: "doc", content: [] }));
      result.current.registerIsClean(() => false);
    });
    const aId = result.current.tabs.find((t) => t.filePath === "/tmp/a.md")!.id;
    const bId = result.current.tabs.find((t) => t.filePath === "/tmp/b.md")!.id;
    act(() => { result.current.switchTab(aId); }); // leaving b caches its JSON
    expect(result.current.tabs.find((t) => t.id === bId)!.docJSON).toEqual({ type: "doc", content: [] });
    // Source mode: App registers accessors that answer from the textarea and
    // report NO cache (source-truth.ts). Leaving b again must DROP the stale
    // cache — otherwise switch-back would restore the stale JSON over the
    // verbatim textarea content (data loss via the fast path).
    act(() => {
      result.current.registerGetMarkdown(() => "TEXTAREA VERBATIM");
      result.current.registerGetJSON(() => undefined);
      result.current.registerIsClean(() => false);
    });
    act(() => { result.current.switchTab(bId); });
    act(() => { result.current.switchTab(aId); }); // leave b in "source mode"
    const b = result.current.tabs.find((t) => t.id === bId)!;
    expect(b.content).toBe("TEXTAREA VERBATIM");
    expect(b.docJSON).toBeUndefined();
  });
});

describe("useFileTabs — clean-skip snapshots store savedContent, not stale open-time content", () => {
  beforeEach(() => localStorage.clear());

  it("switchTab clean path refreshes content to savedContent (post-save leave)", () => {
    const { result } = renderHook(() => useFileTabs());
    act(() => { result.current.openInTab("a.md", "/tmp/a.md", "AAA"); });
    act(() => { result.current.openInTab("b.md", "/tmp/b.md", "BBB v1"); });
    const aId = result.current.tabs.find((t) => t.filePath === "/tmp/a.md")!.id;
    const bId = result.current.tabs.find((t) => t.filePath === "/tmp/b.md")!.id;
    // User edits b, saves (savedContent advances; content still holds open-time
    // text), buffer now equals saved → clean. Leaving must NOT snapshot the
    // stale open-time content over the newer saved state.
    act(() => { result.current.markTabSaved(bId, { savedContent: "BBB v2" }); });
    act(() => {
      result.current.registerGetMarkdown(() => { throw new Error("clean path must not serialize"); });
      result.current.registerIsClean(() => true);
    });
    act(() => { result.current.switchTab(aId); });
    expect(result.current.tabs.find((t) => t.id === bId)!.content).toBe("BBB v2");
  });

  it("snapshotActiveTab clean path (via newTab) refreshes content to savedContent", () => {
    const { result } = renderHook(() => useFileTabs());
    act(() => { result.current.openInTab("a.md", "/tmp/a.md", "AAA v1"); });
    const aId = result.current.tabs.find((t) => t.filePath === "/tmp/a.md")!.id;
    act(() => { result.current.markTabSaved(aId, { savedContent: "AAA v2" }); });
    act(() => { result.current.registerIsClean(() => true); });
    act(() => { result.current.newTab(); });
    expect(result.current.tabs.find((t) => t.id === aId)!.content).toBe("AAA v2");
  });

  it("keeps a dirty tab dirty when only its path changes", () => {
    // Rename, or "Keep in Editor" after the file is deleted outside Markd, both
    // change the active file's path while the buffer still holds unsaved edits.
    // Routing that through markTabSaved marked the tab clean, so the close guard
    // stopped asking and the only copy of those edits could be discarded.
    const { result } = renderHook(() => useFileTabs());
    const id = result.current.activeTabId;
    act(() => { result.current.markTabDirty(id); });
    expect(result.current.tabs[0]!.isDirty).toBe(true);

    act(() => { result.current.updateTabPath(id, "/tmp/renamed.md", "renamed.md"); });
    expect(result.current.tabs[0]!.filePath).toBe("/tmp/renamed.md");
    expect(result.current.tabs[0]!.fileName).toBe("renamed.md");
    expect(result.current.tabs[0]!.isDirty).toBe(true);

    act(() => { result.current.updateTabPath(id, null, "renamed.md"); });
    expect(result.current.tabs[0]!.filePath).toBeNull();
    expect(result.current.tabs[0]!.isDirty).toBe(true);
  });

  it("closeAllTabs remembers every tab so Ctrl+Shift+T can walk the session back", () => {
    // Close All wiped the tab set AND localStorage without pushing anything to
    // the closed stack, so one misclick — with no prompt at all when every tab
    // was clean — left the session rebuildable only by hand from Recent Files.
    const { result } = renderHook(() => useFileTabs());
    act(() => { result.current.openInTab("a.md", "/tmp/a.md", "AAA"); });
    act(() => { result.current.openInTab("b.md", "/tmp/b.md", "BBB"); });
    act(() => { result.current.registerIsClean(() => true); });

    act(() => { result.current.closeAllTabs(); });

    expect(result.current.tabs).toHaveLength(1);
    expect(result.current.tabs[0]!.filePath).toBeNull();

    // Most recent first, so repeated reopen walks backwards through the session.
    let first: FileTab | null = null;
    act(() => { first = result.current.reopenLastClosed().tab; });
    expect(first!.filePath).toBe("/tmp/b.md");
    let second: FileTab | null = null;
    act(() => { second = result.current.reopenLastClosed().tab; });
    expect(second!.filePath).toBe("/tmp/a.md");
  });

  it("closeAllTabs keeps an untitled buffer's text so it is not lost outright", () => {
    const { result } = renderHook(() => useFileTabs());
    const id = result.current.activeTabId;
    act(() => { result.current.registerGetMarkdown(() => "unsaved scratch"); });
    act(() => { result.current.markTabDirty(id); });

    act(() => { result.current.closeAllTabs(); });

    let reopened: FileTab | null = null;
    act(() => { reopened = result.current.reopenLastClosed().tab; });
    expect(reopened!.content).toBe("unsaved scratch");
  });

  it("marks a tab restored from persistence as not yet hydrated", () => {
    localStorage.setItem("markd-tabs", JSON.stringify({
      tabs: [{ id: "t1", fileName: "a.md", filePath: "/tmp/a.md", scrollTop: 0, isDirty: false }],
      activeTabId: "t1",
    }));
    const { result } = renderHook(() => useFileTabs());
    expect(result.current.tabs[0]!.isHydrated).toBe(false);
  });

  it("treats a freshly opened tab and a hydrated tab as loaded", () => {
    const { result } = renderHook(() => useFileTabs());
    expect(result.current.tabs[0]!.isHydrated).toBe(true);
    act(() => { result.current.openInTab("a.md", "/tmp/a.md", "AAA"); });
    expect(result.current.tabs.find((t) => t.filePath === "/tmp/a.md")!.isHydrated).toBe(true);
  });

  it("never snapshots the editor buffer into a tab whose file was never read", () => {
    // The editor holds a DIFFERENT document (or the blank startup one) while an
    // unhydrated tab is active. Writing that buffer into the tab would bind
    // foreign text to a real file path, and the next save would overwrite it.
    localStorage.setItem("markd-tabs", JSON.stringify({
      tabs: [{ id: "t1", fileName: "a.md", filePath: "/tmp/a.md", scrollTop: 0, isDirty: false }],
      activeTabId: "t1",
    }));
    const { result } = renderHook(() => useFileTabs());
    act(() => {
      result.current.registerGetMarkdown(() => "text belonging to some other document");
      result.current.registerIsClean(() => false);
    });

    act(() => { result.current.newTab(); });

    const restored = result.current.tabs.find((t) => t.id === "t1")!;
    expect(restored.isHydrated).toBe(false);
    expect(restored.content).toBe("");
    expect(restored.savedContent).toBe("");
  });

  it("hydrateTab marks the tab loaded", () => {
    localStorage.setItem("markd-tabs", JSON.stringify({
      tabs: [{ id: "t1", fileName: "a.md", filePath: "/tmp/a.md", scrollTop: 0, isDirty: false }],
      activeTabId: "t1",
    }));
    const { result } = renderHook(() => useFileTabs());
    act(() => { result.current.hydrateTab("t1", "from disk"); });
    expect(result.current.tabs[0]!.isHydrated).toBe(true);
    expect(result.current.tabs[0]!.content).toBe("from disk");
  });

  it("exposes the live active id, not the one frozen into the last render", () => {
    // The startup effect captures the hook's return object once and then awaits.
    // `tabs` and `activeTabId` on that object are useState VALUES, so they never
    // follow a mutation made after the capture — reading them post-open made the
    // session restore push a DIFFERENT document over the one the user opened,
    // and later saved that document's bytes to the opened file's path.
    // A restored session, then a launch file — the real cold-open shape. (With
    // no session openInTab reuses the empty untitled tab and the id legitimately
    // does not move, which would not exercise the bug.)
    localStorage.setItem("markd-tabs", JSON.stringify({
      tabs: [{ id: "t1", fileName: "a.md", filePath: "/tmp/a.md", scrollTop: 0, isDirty: false }],
      activeTabId: "t1",
    }));
    const { result } = renderHook(() => useFileTabs());
    const captured = result.current;
    const before = captured.activeTabId;
    expect(before).toBe("t1");

    act(() => { captured.openInTab("launch.md", "/tmp/launch.md", "LAUNCH"); });

    // The frozen field is stale by construction; the accessor must not be.
    expect(captured.activeTabId).toBe(before);
    expect(captured.getActiveTabId()).not.toBe(before);
    expect(captured.getActiveTabId()).toBe(result.current.activeTabId);

    const openedTab = result.current.tabs.find((t) => t.filePath === "/tmp/launch.md")!;
    expect(captured.getActiveTabId()).toBe(openedTab.id);
    // ...and the snapshot must show it hydrated, so it drops out of any
    // "needs hydration" filter computed after the open.
    expect(captured.getTabsSnapshot().find((t) => t.id === openedTab.id)!.isHydrated).toBe(true);
  });
});

describe("single ownership of save destinations", () => {
  beforeEach(() => localStorage.clear());

  it("coalesces old duplicate Windows owners and keeps the selected tab's identity", () => {
    localStorage.setItem("markd-tabs", JSON.stringify({
      tabs: [
        { id: "one", filePath: "C:\\notes\\A.md", fileName: "A.md" },
        { id: "two", filePath: "\\\\?\\C:\\NOTES\\a.md", fileName: "a.md", scrollTop: 123 },
      ],
      activeTabId: "two",
    }));
    const { result } = renderHook(() => useFileTabs());
    expect(result.current.tabs).toHaveLength(1);
    expect(result.current.activeTab).toMatchObject({ id: "two", scrollTop: 123, isHydrated: false });
  });

  it("rejects late saves, adoptions and renames onto a different tab's path", () => {
    const { result } = renderHook(() => useFileTabs());
    act(() => {
      result.current.openInTab("a.md", "C:\\notes\\a.md", "alpha");
      result.current.openInTab("b.md", "C:\\notes\\b.md", "bravo");
      result.current.markTabDirty();
    });
    const id = result.current.activeTabId;
    const target = "c:/NOTES/A.md";
    act(() => {
      expect(result.current.markTabSaved(id, { filePath: target, savedContent: "bravo!" })).toBe(false);
      expect(result.current.adoptSaveAs(id, "C:\\notes\\b.md", target, "a.md", "bravo!")).toBe(false);
      result.current.updateTabPath(id, target, "a.md");
    });
    expect(result.current.activeTab).toMatchObject({
      filePath: "C:\\notes\\b.md", savedContent: "bravo", isDirty: true,
    });
    expect(result.current.tabs[0]?.savedContent).toBe("alpha");
  });
});
