import { useState, useEffect, useLayoutEffect, useCallback, useMemo, useRef } from "react";
import type { Editor } from "@tiptap/react";
import { extractHeadings, siblingMove, type HeadingEntry, type RichHeading } from "@/lib/section-commands";
import { computeHiddenSet, hasChildren } from "@/lib/outline-tree";
import { clampActiveHeading } from "@/lib/outline-active";
import { textOffsetTops } from "@/lib/textarea-metrics";
import { flashWhenInView } from "@/lib/heading-flash";

interface OutlinePanelProps {
  editor: Editor | null;
  /** Source mode: headings parsed live from the textarea buffer (the PM doc
   * is stale there). Click-to-jump goes through onSourceHeadingClick; drag
   * reorder and Alt+arrows are PM-bound and disabled. */
  sourceHeadings?: HeadingEntry[] | null;
  onSourceHeadingClick?: (pos: number) => void;
}

const COLLAPSED_KEY = "markd-outline-collapsed";
const DRAG_TYPE = "application/x-markd-outline";

// A section move (including undo/redo) permutes immutable heading nodes.
// Keep the persisted position IDs, but transfer folds with the nodes.
function reorderFolds(ids: Set<string>, before: RichHeading[], after: RichHeading[]) {
  if (!ids.size || before.length !== after.length) return ids;
  if (before.every((h, i) => h.node === after[i]!.node)) return ids;
  const oldIds = new Map(before.map(h => [h.node, h.id]));
  if (oldIds.size !== before.length || !after.every(h => oldIds.has(h.node))) return ids;
  const next = new Set(ids);
  for (const h of before) next.delete(h.id);
  for (const h of after) {
    if (ids.has(oldIds.get(h.node)!)) next.add(h.id);
    else next.delete(h.id);
  }
  return next;
}

export function OutlinePanel({ editor, sourceHeadings, onSourceHeadingClick }: OutlinePanelProps) {
  const [pmHeadings, setPmHeadings] = useState<RichHeading[]>([]);
  const headings = sourceHeadings ?? pmHeadings;
  const [activeHeadingIndex, setActiveHeadingIndex] = useState<number | null>(null);
  const [dragOverIndex, setDragOverIndex] = useState<number | null>(null);
  const [drag, setDrag] = useState<{ index: number; headings: RichHeading[] } | null>(null);
  const draggingIndex = drag && drag.headings === headings ? drag.index : null;
  const outlineRef = useRef<HTMLDivElement>(null);
  const pendingFocus = useRef<{ index: number; caret: boolean } | null>(null);
  const activeItemRef = useRef<HTMLDivElement>(null);
  const headingsRef = useRef<RichHeading[]>([]);
  // Holds the scroll-spy back briefly after an outline click so the programmatic
  // smooth-scroll's own scroll events can't overwrite the clicked heading before
  // it settles. Time-window idiom mirrors Editor.tsx's TYPING_PRIORITY_MS.
  const suppressSpyUntilRef = useRef(0);
  // Cancels a pending "flash once in view" from a prior click, so a rapid second
  // click can't flash the previous heading when its scroll finally lands.
  const cancelFlashRef = useRef<(() => void) | null>(null);
  useEffect(() => () => cancelFlashRef.current?.(), []);

  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(() => {
    try {
      const raw = localStorage.getItem(COLLAPSED_KEY);
      if (!raw) return new Set();
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? new Set(parsed) : new Set();
    } catch {
      return new Set();
    }
  });

  const savedFolds = useRef(collapsedIds);
  useEffect(() => {
    if (savedFolds.current === collapsedIds) return;
    savedFolds.current = collapsedIds;
    try {
      localStorage.setItem(COLLAPSED_KEY, JSON.stringify(Array.from(collapsedIds)));
    } catch {
      // Quota exceeded — collapse state is non-critical, drop silently
    }
  }, [collapsedIds]);

  const toggleCollapsed = useCallback((id: string) => {
    setCollapsedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const hiddenSet = useMemo(
    () => computeHiddenSet(headings, collapsedIds),
    [headings, collapsedIds],
  );

  useEffect(() => {
    if (!editor) return;

    const update = () => {
      const before = headingsRef.current;
      const h = extractHeadings(editor);
      setCollapsedIds(ids => reorderFolds(ids, before, h));
      setPmHeadings(h);
      headingsRef.current = h;
    };
    update();

    const onTransaction = ({ transaction }: { transaction: { docChanged: boolean } }) => {
      if (transaction.docChanged) update();
    };
    editor.on("transaction", onTransaction);
    return () => {
      editor.off("transaction", onTransaction);
    };
  }, [editor]);

  useEffect(() => {
    if (!editor || headings.length === 0) {
      setActiveHeadingIndex(null);
      return;
    }

    const scrollContainer = sourceHeadings
      ? document.querySelector<HTMLTextAreaElement>(".markd-source-textarea")
      : editor.view.dom.closest(".markd-editor-scroll");
    if (!scrollContainer) return;

    let sourceTops: number[] | null = null;
    const measureSource = () => {
      if (sourceHeadings) sourceTops = textOffsetTops(scrollContainer as HTMLTextAreaElement, sourceHeadings.map(h => h.pos));
    };
    measureSource();
    let frame: number | null = null;
    const updateActive = () => {
      frame = null;
      // After an outline click we pin the clicked heading active and ignore the
      // smooth-scroll's transient scroll events for ~700ms (see handleClick).
      if (performance.now() < suppressSpyUntilRef.current) return;
      const h = sourceHeadings ?? headingsRef.current;
      if (h.length === 0) return;

      const containerRect = scrollContainer.getBoundingClientRect();
      const containerTop = containerRect.top + containerRect.height * 0.4;
      let candidate = 0;

      for (let i = h.length - 1; i >= 0; i--) {
        if (sourceTops) {
          if (sourceTops[i]! <= scrollContainer.scrollTop + scrollContainer.clientHeight * 0.4) { candidate = i; break; }
          continue;
        }
        const dom = editor.view.nodeDOM(h[i]!.pos);
        const el = dom instanceof HTMLElement ? dom : (dom as Node)?.parentElement;
        if (el instanceof HTMLElement) {
          const rect = el.getBoundingClientRect();
          if (rect.top <= containerTop) {
            candidate = i;
            break;
          }
        }
      }

      // Force first/last at the scroll extremes: the 40%-line rule alone misses
      // the first heading at the very top (lower clustered headings win) and the
      // last heading at the very bottom (a short final section never crosses the
      // line). Clamp so scroll-top highlights heading 0 and scroll-bottom the last.
      const EDGE_EPS = 2;
      const atTop = scrollContainer.scrollTop <= EDGE_EPS;
      const atBottom =
        scrollContainer.scrollTop + scrollContainer.clientHeight >= scrollContainer.scrollHeight - EDGE_EPS;
      setActiveHeadingIndex(clampActiveHeading(candidate, h.length, atTop, atBottom));
    };

    const onScroll = () => {
      if (frame === null) frame = requestAnimationFrame(updateActive);
    };

    // NOTE: rAF deduplication (not throttling) — coalesces multiple scroll events into one computation per frame
    scrollContainer.addEventListener("scroll", onScroll, { passive: true });
    const resizeObserver = typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => { measureSource(); onScroll(); }) : null;
    resizeObserver?.observe(scrollContainer);
    updateActive();

    return () => {
      resizeObserver?.disconnect();
      scrollContainer.removeEventListener("scroll", onScroll);
      if (frame !== null) cancelAnimationFrame(frame);
    };
  }, [editor, headings, sourceHeadings]);

  // One owner for both highlights: mirror the sidebar state rather than running
  // another scroll spy in the document. Decorations survive editor rerenders.
  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    const pos = !sourceHeadings && activeHeadingIndex !== null
      ? headings[activeHeadingIndex]?.pos ?? null : null;
    editor.commands.setOutlineHeading(pos);
  }, [editor, sourceHeadings, headings, activeHeadingIndex]);

  useEffect(() => () => {
    if (editor && !editor.isDestroyed) editor.commands.setOutlineHeading(null);
  }, [editor]);

  useEffect(() => {
    activeItemRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [activeHeadingIndex]);

  const handleClick = useCallback(
    (index: number, pos: number) => {
      // Source mode: jump the textarea caret — the PM scroll/flash machinery
      // below targets a detached view there.
      if (sourceHeadings) {
        suppressSpyUntilRef.current = performance.now() + 700;
        setActiveHeadingIndex(index);
        onSourceHeadingClick?.(pos);
        return;
      }
      if (!editor) return;

      // Highlight the clicked row at once and hold the scroll-spy back for the
      // smooth-scroll's duration — the scroll lands the heading at viewport
      // centre, below the 40%-line spy threshold, so without this the spy would
      // re-pick the previous heading. After the window lapses with no further
      // user scroll, the clicked heading stays active.
      setActiveHeadingIndex(index);
      suppressSpyUntilRef.current = performance.now() + 700;

      editor.chain().focus().setTextSelection(pos + 1).run();

      const dom = editor.view.nodeDOM(pos);
      const element = dom instanceof HTMLElement ? dom : (dom as Node)?.parentElement ?? null;

      // Defer the flash until the heading has actually scrolled into view, then
      // play it once. Firing at click time would burn the ~1.4s pulse off-screen
      // while the smooth-scroll is still travelling for any off-viewport heading.
      // flashHeadingAt(pos) re-resolves the node BY POSITION, so it still targets
      // the right element even if PM re-rendered it during the scroll. A fallback
      // (in flashWhenInView) still flashes if the observer never reports in view.
      if (element) {
        cancelFlashRef.current?.();
        cancelFlashRef.current = flashWhenInView({
          element,
          root: element.closest(".markd-editor-scroll"),
          threshold: 0.6,
          onInView: () => editor.commands.flashHeadingAt(pos),
          createObserver: (cb, opts) =>
            new IntersectionObserver(
              (entries) =>
                cb(
                  entries.map((e) => ({
                    isIntersecting: e.isIntersecting,
                    intersectionRatio: e.intersectionRatio,
                    intersectionHeight: e.intersectionRect.height,
                    rootHeight: e.rootBounds?.height,
                  })),
                ),
              opts,
            ),
          scheduleFallback: (run) => {
            // Only matters if the observer never reports in view (heading detached
            // by a re-render). 2000ms gives a very long smooth-scroll headroom to
            // land first, so the fallback doesn't flash mid-travel.
            const id = window.setTimeout(run, 2000);
            return () => window.clearTimeout(id);
          },
        });
      }
      element?.scrollIntoView({ behavior: "smooth", block: "center" });
    },
    // sourceHeadings/onSourceHeadingClick in deps: a stale null here silently
    // routed source-mode clicks to the PM branch (caught live 2026-07-05).
    [editor, sourceHeadings, onSourceHeadingClick],
  );

  const handleDragEnd = useCallback(() => {
    setDrag(null);
    setDragOverIndex(null);
  }, []);

  // A drag is local to one snapshot. Ignore external text drops, and cancel
  // if the document, editor or editing surface changes underneath the drag.
  useEffect(handleDragEnd, [editor, headings, handleDragEnd]);

  const handleDragStart = (e: React.DragEvent, index: number) => {
    if (sourceHeadings || !editor || headingsRef.current !== pmHeadings) {
      e.preventDefault();
      return;
    }
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData(DRAG_TYPE, String(index));
    setDrag({ index, headings: pmHeadings });
  };

  const handleDragOver = (e: React.DragEvent, index: number) => {
    e.preventDefault();
    const valid = !sourceHeadings && draggingIndex !== null && headingsRef.current === pmHeadings &&
      (dragOverIndex === index || editor?.can().moveSection(draggingIndex, index));
    e.dataTransfer.dropEffect = valid ? "move" : "none";
    setDragOverIndex(valid ? index : null);
  };

  const handleDrop = (e: React.DragEvent, toIndex: number) => {
    e.preventDefault();
    if (!sourceHeadings && draggingIndex !== null && headingsRef.current === pmHeadings &&
        e.dataTransfer.getData(DRAG_TYPE) === String(draggingIndex)) {
      editor?.commands.moveSection(draggingIndex, toIndex);
    }
    handleDragEnd();
  };

  // Row keys are document positions and may now identify a different heading.
  // Restore focus after React commits, before the next repeated key event.
  useLayoutEffect(() => {
    const pending = pendingFocus.current;
    pendingFocus.current = null;
    if (!pending || sourceHeadings) return;
    const row = outlineRef.current?.querySelector<HTMLElement>(`[data-heading-index="${pending.index}"]`);
    const target = pending.caret ? row?.querySelector("button") : row;
    target?.focus();
  }, [pmHeadings, sourceHeadings]);

  const handleKeyDown = (e: React.KeyboardEvent, index: number) => {
    if (sourceHeadings || !editor || !e.altKey || headingsRef.current !== pmHeadings) return;
    if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
    e.preventDefault();
    const move = siblingMove(pmHeadings, index, e.key === "ArrowUp" ? -1 : 1);
    if (!move) return;
    pendingFocus.current = { index: move.focusIndex, caret: e.target !== e.currentTarget };
    if (!editor.commands.moveSection(index, move.toIndex)) pendingFocus.current = null;
  };

  if (headings.length === 0) {
    return (
      <div className="markd-outline-empty">
        No headings in this document
      </div>
    );
  }

  const minLevel = Math.min(...headings.map((h) => h.level));

  return (
    <div className="markd-outline" ref={outlineRef}>
      {headings.map((heading, index) => {
        if (hiddenSet.has(index)) return null;
        const isParent = hasChildren(headings, index);
        const isCollapsed = collapsedIds.has(heading.id);
        return (
          <div
            key={heading.id}
            data-heading-index={index}
            className={`markd-outline-item ${index === activeHeadingIndex ? "active" : ""} ${index === draggingIndex ? "dragging" : ""} ${index === dragOverIndex ? "drag-over" : ""}`}
            style={{ paddingLeft: 16 + (heading.level - minLevel) * 16 }}
            onClick={() => handleClick(index, heading.pos)}
            aria-current={index === activeHeadingIndex ? "true" : undefined}
            ref={index === activeHeadingIndex ? activeItemRef : undefined}
            draggable={!sourceHeadings}
            onDragStart={(e) => handleDragStart(e, index)}
            onDragEnd={handleDragEnd}
            onDragEnter={(e) => handleDragOver(e, index)}
            onDragOver={(e) => handleDragOver(e, index)}
            onDragLeave={() => setDragOverIndex(null)}
            onDrop={(e) => handleDrop(e, index)}
            tabIndex={0}
            onKeyDown={(e) => handleKeyDown(e, index)}
          >
            {isParent ? (
              <button
                type="button"
                className="markd-outline-caret"
                aria-label={isCollapsed ? "Expand section" : "Collapse section"}
                aria-expanded={!isCollapsed}
                onClick={(e) => {
                  e.stopPropagation();
                  toggleCollapsed(heading.id);
                }}
              >
                {isCollapsed ? "▸" : "▾"}
              </button>
            ) : (
              <span className="markd-outline-caret markd-outline-caret-empty" aria-hidden="true" />
            )}
            <span className="markd-outline-level">H{heading.level}</span>
            <span className="markd-outline-text">{heading.text}</span>
          </div>
        );
      })}
    </div>
  );
}
