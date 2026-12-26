import type { useFileTabs } from "./use-file-tabs";
import { samePath } from "@/lib/path-identity";
import type { EditHistory } from "@/lib/edit-history";
import type { EditorState } from "@tiptap/pm/state";
import { useState, useCallback, useRef, useEffect } from "react";
import type { JSONContent } from "@tiptap/core";
import { resolveSaveContent } from "@/lib/markdown-fidelity";
import {
  FileEntry,
  openFile,
  openDirectory,
  readDirTree,
  saveToFile,
  saveFileAs,
  readFileByPath,
} from "@/lib/file-system";
import { queueFileWrite } from "@/lib/file-write-queue";
import type { SaveOutcome } from "@/lib/save-outcome";

function dirname(filePath: string): string {
  const lastSep = Math.max(filePath.lastIndexOf("/"), filePath.lastIndexOf("\\"));
  return lastSep >= 0 ? filePath.slice(0, lastSep) : "";
}

const AUTO_SAVE_DELAY_MS = 30_000;
const AUTO_SAVE_RETRY_DELAY_MS = 5_000;
const AUTO_SAVE_MAX_RETRIES = 3;

interface ScheduledSave {
  revision: number;
  filePath: string;
  attempt: number;
  due: number;
}

export interface AutoSavePause {
  id: symbol;
  // undefined covers tab switches during a filesystem rename.
  filePath: string | null | undefined;
}

export interface FileState {
  fileName: string;
  filePath: string | null;
  isDirty: boolean;
  dirTree: FileEntry[];
  /** The opened folder's root path, for refreshing the tree after CRUD. */
  dirRoot: string | null;
  savedContent: string;
  lastSaved: number | null;
  /**
   * Monotonic open-class load count, bumped by open / open-by-path /
   * file-select / new and NEVER by tab-switch restores. App uses zero to
   * distinguish untouched initial state from a real empty/untitled buffer.
   */
  openCount: number;
}

const INITIAL_FILE_STATE: FileState = {
  fileName: "Untitled",
  filePath: null,
  isDirty: false,
  dirTree: [],
  dirRoot: null,
  savedContent: "",
  lastSaved: null,
  openCount: 0,
};

type TabOwners = Pick<ReturnType<typeof useFileTabs>, "getActiveTabId" | "getLoadRevision" | "isPathOpen" | "recordDiskWrite" | "adoptSaveAs">;

export function useFileState(tabs?: TabOwners) {
  const { getActiveTabId, getLoadRevision, isPathOpen, recordDiskWrite, adoptSaveAs } = tabs ?? {};
  const stateRef = useRef<FileState>(INITIAL_FILE_STATE);
  const [state, setState] = useState<FileState>(() => stateRef.current);
  const updateState = useCallback((updater: (current: FileState) => FileState) => {
    const next = updater(stateRef.current);
    stateRef.current = next;
    setState(next);
    return next;
  }, []);

  // Every buffer replacement and editor mutation advances this generation. A
  // filesystem write is allowed to settle state only if it still owns the exact
  // buffer revision it captured; otherwise it wrote an older snapshot and the
  // visible buffer must stay dirty for a later save.
  const contentRevisionRef = useRef(0);
  const scheduledSave = useRef<ScheduledSave | null>(null);
  const autoSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const autoSavePausesRef = useRef(new Map<symbol, AutoSavePause["filePath"]>());
  const scheduleAutoSaveRef = useRef<(revision: number, filePath: string | null, attempt?: number) => void>(
    () => {},
  );
  const stopTimer = useCallback(() => {
    if (autoSaveTimerRef.current !== null) {
      clearTimeout(autoSaveTimerRef.current);
      autoSaveTimerRef.current = null;
    }
  }, []);
  const clearAutoSave = useCallback(() => {
    stopTimer();
    scheduledSave.current = null;
  }, [stopTimer]);
  const isAutoSavePaused = useCallback((filePath: string | null) => {
    for (const pausedPath of autoSavePausesRef.current.values()) {
      if (pausedPath === undefined || pausedPath === filePath) return true;
    }
    return false;
  }, []);

  const getMarkdownRef = useRef<(() => string) | null>(null);
  const setContentRef = useRef<
    ((md: string, fileDir: string, docJSON?: JSONContent, isDirty?: boolean, editorState?: EditorState, editHistory?: EditHistory) => void) | null
  >(null);

  const registerGetMarkdown = useCallback((fn: () => string) => {
    getMarkdownRef.current = fn;
  }, []);

  const registerSetContent = useCallback(
    (fn: (md: string, fileDir: string, docJSON?: JSONContent, isDirty?: boolean, editorState?: EditorState, editHistory?: EditHistory) => void) => {
      setContentRef.current = fn;
    },
    [],
  );

  /** Exact active-buffer generation; advances on every edit and replacement. */
  const getContentRevision = useCallback(() => contentRevisionRef.current, []);

  const getCurrentState = useCallback(() => stateRef.current, []);

  // An undo can match the old savedContent while its replacement is in
  // flight. A clean-looking tab cannot be closed until that write settles.
  const pendingWrites = useRef(new Map<symbol, string | undefined>());
  const picking = useRef(new Set<string | undefined>());
  const hasPendingWrites = useCallback((id?: string) => id === undefined
    ? pendingWrites.current.size > 0
    : Array.from(pendingWrites.current.values()).includes(id), []);
  const trackWrite = useCallback(<T,>(id: string | undefined, write: Promise<T>) => {
    const token = Symbol("write");
    pendingWrites.current.set(token, id);
    return write.finally(() => { pendingWrites.current.delete(token); });
  }, []);

  // Publication and settlement are separate. Even a superseded write changed
  // the bytes on disk. Carry that fact to the owning tab before releasing the
  // path queue, without declaring a newer edit (including an undo) clean.
  const published = useCallback((
    owner: string | undefined, path: string, expected: string, content: string, fromEditor = false,
  ) => {
    if (owner) recordDiskWrite?.(owner, path, expected, content, fromEditor);
    const current = stateRef.current;
    if (
      owner !== getActiveTabId?.() || !samePath(current.filePath, path) ||
      current.savedContent !== expected || expected === content
    ) return;
    updateState((prev) => ({ ...prev, savedContent: content, isDirty: true }));
    if (!current.isDirty) scheduleAutoSaveRef.current(contentRevisionRef.current, current.filePath);
  }, [getActiveTabId, recordDiskWrite, updateState]);

  const writeNamed = useCallback((
    path: string, md: string, revision: number, automatic?: ScheduledSave,
  ): Promise<SaveOutcome> => {
    const owner = getActiveTabId?.();
    const load = owner ? getLoadRevision?.(owner) : stateRef.current.openCount;
    const ownsRevision = () => revision === contentRevisionRef.current &&
      owner === getActiveTabId?.() && stateRef.current.filePath === path;
    if (picking.current.has(owner)) return Promise.resolve("superseded");
    return trackWrite(owner, queueFileWrite<SaveOutcome>(path, async () => {
      if (!ownsRevision() || (automatic && (isAutoSavePaused(path) || scheduledSave.current !== automatic))) {
        return "superseded";
      }
      if (automatic) clearAutoSave();
      if (isPathOpen?.(path, owner)) return "in-use";
      const current = stateRef.current;
      if (!current.isDirty) return "written"; // Clean Ctrl+S must not replace a newer disk version.
      const expected = current.savedContent;
      const ok = await saveToFile(path, md, { kind: "existing", content: expected });
      if (ok !== true) return ok === false ? "failed" : ok;
      // A reload may have observed the old bytes just before publication.
      // That new buffer must not auto-write stale data over a later version.
      if ((owner ? getLoadRevision?.(owner) : stateRef.current.openCount) !== load) return "superseded";
      published(owner, path, expected, md, true);
      if (!ownsRevision()) return "superseded";
      contentRevisionRef.current += 1;
      clearAutoSave();
      updateState((prev) => ({ ...prev, isDirty: false, savedContent: md, lastSaved: Date.now() }));
      return "written";
    }));
  }, [clearAutoSave, getActiveTabId, getLoadRevision, isAutoSavePaused, isPathOpen, published, trackWrite, updateState]);

  const markdownForSave = useCallback((snapshot: FileState) => resolveSaveContent(
    snapshot.isDirty,
    snapshot.savedContent,
    () => {
      if (!getMarkdownRef.current) throw new Error("Editor is not ready");
      return getMarkdownRef.current();
    },
  ), []);

  const scheduleAutoSave = useCallback(
    (revision: number, filePath: string | null, attempt = 0,
      due = performance.now() + (attempt === 0 ? AUTO_SAVE_DELAY_MS : AUTO_SAVE_RETRY_DELAY_MS)) => {
      clearAutoSave();
      if (!filePath) return;
      // Keep the edit's deadline even while a disk check has suspended its
      // timer. A later edit or retry replaces this plan, including mid-read.
      const plan = { revision, filePath, attempt, due };
      scheduledSave.current = plan;
      if (isAutoSavePaused(filePath)) return;

      const run = async () => {
        const current = stateRef.current;
        if (
          scheduledSave.current !== plan || isAutoSavePaused(filePath) || contentRevisionRef.current !== revision ||
          !current.isDirty || current.filePath !== filePath
        ) return;
        let outcome: SaveOutcome;
        try {
          outcome = await writeNamed(filePath, markdownForSave(current), revision, plan);
        } catch (error) {
          console.error("[autosave] document remains unsaved", error);
          return;
        }
        // A conflict needs user action. Never retry against newly observed bytes.
        if (outcome !== "failed" || contentRevisionRef.current !== revision ||
            stateRef.current.filePath !== filePath || !stateRef.current.isDirty) return;
        if (attempt < AUTO_SAVE_MAX_RETRIES) {
          scheduleAutoSaveRef.current(revision, filePath, attempt + 1);
        } else {
          console.error("[autosave] failed; document remains unsaved");
        }
      };
      const remaining = Math.ceil(due - performance.now());
      if (remaining <= 0) void run();
      else autoSaveTimerRef.current = setTimeout(run, remaining);
    },
    [clearAutoSave, isAutoSavePaused, markdownForSave, writeNamed],
  );
  scheduleAutoSaveRef.current = scheduleAutoSave;

  const pauseAutoSave = useCallback((scope: "active" | "all" = "active"): AutoSavePause => {
    const pause = { id: Symbol("autosave-pause"), filePath: scope === "all" ? undefined : stateRef.current.filePath };
    autoSavePausesRef.current.set(pause.id, pause.filePath);
    stopTimer();
    return pause;
  }, [stopTimer]);

  const resumeAutoSave = useCallback(
    (pause: AutoSavePause, mode: "restart" | "unchanged" = "restart") => {
      if (!autoSavePausesRef.current.delete(pause.id)) return;
      const current = stateRef.current;
      if (!current.isDirty || (pause.filePath !== undefined && current.filePath !== pause.filePath)) return;
      if (mode === "unchanged") {
        const plan = scheduledSave.current;
        if (plan && plan.filePath === current.filePath && plan.revision === contentRevisionRef.current) {
          scheduleAutoSave(plan.revision, plan.filePath, plan.attempt, plan.due);
        }
      } else {
        // Actual user decisions (e.g. cancelling a close) get a fresh delay.
        scheduleAutoSave(contentRevisionRef.current, current.filePath);
      }
    },
    [scheduleAutoSave],
  );

  const cancelAutoSavePause = useCallback((pause: AutoSavePause) => {
    if (!autoSavePausesRef.current.delete(pause.id)) return;
    if (pause.filePath === stateRef.current.filePath && !isAutoSavePaused(pause.filePath)) {
      clearAutoSave();
    }
  }, [clearAutoSave, isAutoSavePaused]);

  const markDirty = useCallback(() => {
    const revision = ++contentRevisionRef.current;
    const filePath = stateRef.current.filePath;
    updateState((prev) => (prev.isDirty ? prev : { ...prev, isDirty: true }));
    // Reset the debounce on EVERY edit. Depending only on isDirty would arm it
    // once, then save a stale mid-typing snapshot 30 seconds later.
    scheduleAutoSave(revision, filePath);
  }, [scheduleAutoSave, updateState]);

  // Inverse of markDirty — used when the buffer returns to the saved state
  // (Ctrl+Z back to the last save), so the dirty indicator can clear without
  // an actual save.
  const markClean = useCallback(() => {
    contentRevisionRef.current += 1;
    clearAutoSave();
    updateState((prev) => (prev.isDirty ? { ...prev, isDirty: false } : prev));
  }, [clearAutoSave, updateState]);

  const handleOpen = useCallback(async () => {
    const result = await openFile();
    if (!result) return;

    contentRevisionRef.current += 1;
    clearAutoSave();
    setContentRef.current?.(result.content, dirname(result.path));
    updateState((prev) => ({
      ...prev,
      fileName: result.name,
      filePath: result.path,
      isDirty: false,
      savedContent: result.content,
      openCount: prev.openCount + 1,
    }));
  }, [clearAutoSave, updateState]);

  const handleOpenFolder = useCallback(async () => {
    const result = await openDirectory();
    if (!result) return;
    updateState((prev) => ({
      ...prev,
      dirTree: result.tree,
      dirRoot: result.path,
    }));
  }, [updateState]);

  const handleSaveAs = useCallback(async (): Promise<SaveOutcome> => {
    const snapshot = stateRef.current;
    const revision = contentRevisionRef.current;
    const owner = getActiveTabId?.();
    const load = owner ? getLoadRevision?.(owner) : snapshot.openCount;
    const sameLoad = () => (owner ? getLoadRevision?.(owner) : stateRef.current.openCount) === load;
    const md = markdownForSave(snapshot);
    const isCurrent = () => contentRevisionRef.current === revision &&
      getActiveTabId?.() === owner && stateRef.current.filePath === snapshot.filePath;
    const isOpen = (path: string) => isPathOpen?.(path, owner) ?? false;
    if (picking.current.has(owner)) return "superseded";
    picking.current.add(owner);
    const pause = pauseAutoSave();
    try {
      const result = await trackWrite(owner, saveFileAs(md, snapshot.fileName, {
        isCurrent,
        isOpen,
        source: snapshot.filePath ? {
          path: snapshot.filePath,
          getBaseline: () => stateRef.current.savedContent,
          published: (expected, content) => {
            if (sameLoad()) published(owner, snapshot.filePath!, expected, content);
          },
        } : undefined,
      }));
      if (result.status !== "saved") {
        if (result.status === "conflict" || result.status === "wsl-permissions") cancelAutoSavePause(pause);
        return isCurrent() ? result.status : "superseded";
      }
      if (!sameLoad()) return "superseded";
      if (isOpen(result.path)) return "in-use";
      const exact = isCurrent();
      if (!exact) {
        // The picker completed while the original buffer was current, then a
        // keystroke or switch raced the write. Adopt its destination even for
        // an inactive tab. Autosave must never resume against the old source.
        if (!owner || !adoptSaveAs?.(owner, snapshot.filePath, result.path, result.name, md) ||
            getActiveTabId?.() !== owner) return "superseded";
      }
      const nextRevision = ++contentRevisionRef.current;
      clearAutoSave();
      updateState((prev) => ({
        ...prev,
        filePath: result.path,
        fileName: result.name,
        isDirty: !exact,
        savedContent: md,
        lastSaved: Date.now(),
      }));
      if (!exact) scheduleAutoSave(nextRevision, result.path);
      return exact ? "written" : "superseded";
    } finally {
      picking.current.delete(owner);
      resumeAutoSave(pause);
    }
  }, [adoptSaveAs, cancelAutoSavePause, clearAutoSave, getActiveTabId, getLoadRevision, isPathOpen, markdownForSave,
    pauseAutoSave, published, resumeAutoSave, scheduleAutoSave, trackWrite, updateState]);

  const handleSave = useCallback(async (): Promise<SaveOutcome> => {
    const snapshot = stateRef.current;
    if (!snapshot.filePath) return handleSaveAs();
    const revision = contentRevisionRef.current;
    const md = markdownForSave(snapshot);
    clearAutoSave();
    const outcome = await writeNamed(snapshot.filePath, md, revision);
    if (outcome === "failed" && stateRef.current.isDirty && contentRevisionRef.current === revision) {
      scheduleAutoSave(revision, snapshot.filePath);
    }
    return outcome;
  }, [clearAutoSave, handleSaveAs, markdownForSave, scheduleAutoSave, writeNamed]);

  const handleFileSelect = useCallback(async (entry: FileEntry) => {
    if (entry.kind !== "file") return;
    const content = await readFileByPath(entry.path);

    contentRevisionRef.current += 1;
    clearAutoSave();
    setContentRef.current?.(content, dirname(entry.path));
    updateState((prev) => ({
      ...prev,
      fileName: entry.name,
      filePath: entry.path,
      isDirty: false,
      savedContent: content,
      openCount: prev.openCount + 1,
    }));
  }, [clearAutoSave, updateState]);

  const handleNew = useCallback(() => {
    contentRevisionRef.current += 1;
    clearAutoSave();
    setContentRef.current?.("", "");
    updateState((prev) => ({
      fileName: "Untitled",
      filePath: null,
      isDirty: false,
      dirTree: prev.dirTree,
      dirRoot: prev.dirRoot,
      savedContent: "",
      lastSaved: null,
      openCount: prev.openCount + 1,
    }));
  }, [clearAutoSave, updateState]);

  const handleOpenByPath = useCallback(async (filePath: string, preloadedContent?: string) => {
    const content = preloadedContent ?? await readFileByPath(filePath);
    const name = filePath.split(/[/\\]/).pop() ?? "untitled.md";

    contentRevisionRef.current += 1;
    clearAutoSave();
    setContentRef.current?.(content, dirname(filePath));
    updateState((prev) => ({
      ...prev,
      fileName: name,
      filePath,
      isDirty: false,
      savedContent: content,
      openCount: prev.openCount + 1,
    }));
  }, [clearAutoSave, updateState]);

  // Restore state from a tab snapshot — sets editor content + file state without FS reads.
  const restoreState = useCallback(
    (snapshot: {
      fileName: string;
      filePath: string | null;
      content: string;
      isDirty: boolean;
      savedContent: string;
      lastSaved?: number | null;
      /** Cached PM JSON of content's body — restore via this (fast) when present. */
      docJSON?: JSONContent;
      editorState?: EditorState;
      editHistory?: EditHistory;
    }) => {
      const revision = ++contentRevisionRef.current;
      clearAutoSave();
      setContentRef.current?.(
        snapshot.content,
        snapshot.filePath ? dirname(snapshot.filePath) : "",
        snapshot.docJSON,
        // The arriving buffer's dirty flag — the setContent callback needs it
        // to seed source mode's entry-dirty baseline (a dirty tab arriving in
        // source mode must not inherit the previous tab's entry flag).
        snapshot.isDirty,
        snapshot.docJSON ? snapshot.editorState : undefined,
        snapshot.editHistory,
      );
      updateState((prev) => ({
        ...prev,
        fileName: snapshot.fileName,
        filePath: snapshot.filePath,
        isDirty: snapshot.isDirty,
        savedContent: snapshot.savedContent,
        lastSaved: snapshot.lastSaved ?? null,
      }));
      if (snapshot.isDirty) scheduleAutoSave(revision, snapshot.filePath);
    },
    [clearAutoSave, scheduleAutoSave, updateState],
  );

  // Re-read the opened folder into the tree (after a create/rename/trash).
  const refreshTree = useCallback(async () => {
    const root = stateRef.current.dirRoot;
    if (!root) return;
    const tree = await readDirTree(root);
    if (stateRef.current.dirRoot !== root) return;
    updateState((prev) => ({ ...prev, dirTree: tree }));
  }, [updateState]);

  // Rename of the ACTIVE file: point state (and the autosave target) at the new
  // path so autosave writes to the new file, never resurrecting a ghost at the
  // old path.
  const updateActiveFilePath = useCallback((newPath: string, newName: string) => {
    const revision = ++contentRevisionRef.current;
    const wasDirty = stateRef.current.isDirty;
    clearAutoSave();
    updateState((prev) => ({ ...prev, filePath: newPath, fileName: newName }));
    if (wasDirty) scheduleAutoSave(revision, newPath);
  }, [clearAutoSave, scheduleAutoSave, updateState]);

  // Trash of the ACTIVE file: detach from disk (filePath -> null) so the autosave
  // effect (gated on filePath) clears its timer and can't recreate the trashed
  // file. Content stays in the editor as an unsaved buffer.
  const detachActiveFile = useCallback(() => {
    contentRevisionRef.current += 1;
    clearAutoSave();
    updateState((prev) => ({ ...prev, filePath: null, isDirty: true }));
  }, [clearAutoSave, updateState]);

  useEffect(
    () => () => {
      clearAutoSave();
      autoSavePausesRef.current.clear();
    },
    [clearAutoSave],
  );

  return {
    ...state,
    markDirty,
    markClean,
    getContentRevision,
    hasPendingWrites,
    trackWrite,
    published,
    pauseAutoSave,
    resumeAutoSave,
    cancelAutoSavePause,
    handleOpen,
    handleOpenFolder,
    handleSave,
    handleSaveAs,
    handleFileSelect,
    handleNew,
    handleOpenByPath,
    registerGetMarkdown,
    registerSetContent,
    getCurrentState,
    restoreState,
    refreshTree,
    updateActiveFilePath,
    detachActiveFile,
  };
}
