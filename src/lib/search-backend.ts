import type { Editor, EditorEvents } from "@tiptap/core";
import { searchPluginKey, type SearchOptions } from "@/lib/search-and-replace";
import { findTextRanges, replaceAllRanges, type TextRange } from "@/lib/text-search";
import { revealRange } from "@/lib/textarea-metrics";

/**
 * One find/replace panel, two buffers. The panel (FindReplace.tsx) speaks
 * only this interface; the backend decides where matches live — the rendered
 * ProseMirror doc (decorations + commands) or the source-mode textarea
 * (ranges + backdrop highlights). Semantics are pinned to the PM extension's:
 * apply resets to the first match, next/prev wrap, replace clamps the index,
 * clear drops highlights but keeps the term for F3.
 */

export interface SearchViewState {
  count: number;
  currentIndex: number;
  error: string | null;
}

export interface SearchBackend {
  apply(opts: SearchOptions): void;
  next(): void;
  prev(): void;
  replace(replacement: string): void;
  replaceAll(replacement: string): void;
  /** F3 semantics: adopt fallbackTerm if none retained, re-run dry, advance. */
  findNext(fallbackTerm?: string): void;
  findPrevious(fallbackTerm?: string): void;
  /** Re-run the current search against the live buffer. The panel calls this
   * one frame after apply: a mount-time apply can land inside the editor-view
   * attach window (observed live — decorations valid only after the next
   * tick). Refresh preserves navigation and never reactivates a cleared query. */
  refresh(): void;
  clear(): void;
  getState(): SearchViewState;
  subscribe(onChange: () => void): () => void;
}

export function editorSearchBackend(editor: Editor, recall?: SearchOptions): SearchBackend {
  const state = () => searchPluginKey.getState(editor.state)!.search;
  // The PM instance is shared across tabs, but each backend owns its recall.
  let recalled: SearchOptions | null = recall ?? null;
  const resume = (fallbackTerm: string | undefined, previous: boolean) => {
    const seed = !recalled?.searchTerm;
    if (seed && fallbackTerm) {
      recalled = { searchTerm: fallbackTerm, caseSensitive: false, useRegex: false, wholeWord: false };
    }
    if (!recalled?.searchTerm) return;
    const chain = editor.chain();
    if (seed || !state().active) chain.setSearchOptions(recalled);
    if (previous) chain.findPrevious().run();
    else chain.findNext().run();
  };
  return {
    apply(opts) {
      recalled = { ...opts };
      editor.commands.setSearchOptions(opts);
    },
    next: () => void editor.commands.nextMatch(),
    prev: () => void editor.commands.previousMatch(),
    replace: (replacement) => void editor.commands.replaceCurrentMatch(replacement),
    replaceAll: (replacement) => void editor.commands.replaceAllMatches(replacement),
    findNext: fallbackTerm => resume(fallbackTerm, false),
    findPrevious: fallbackTerm => resume(fallbackTerm, true),
    refresh() {
      if (state().active) editor.commands.refreshSearch();
    },
    clear: () => void editor.commands.clearDecorations(),
    getState: () => ({
      count: state().results.length,
      currentIndex: state().currentIndex,
      error: state().regexError,
    }),
    subscribe(onChange) {
      const handler = ({ transaction }: EditorEvents["transaction"]) => {
        if (transaction.docChanged || transaction.getMeta(searchPluginKey)) onChange();
      };
      editor.on("transaction", handler);
      return () => { editor.off("transaction", handler); };
    },
  };
}

export interface TextareaBackendDeps {
  recall?: SearchOptions;
  /** Live buffer text (App reads sourceMarkdownRef). */
  getText: () => string;
  /** Routes through handleSourceMarkdownChange so dirty/stats stay correct. */
  setText: (text: string) => void;
  getTextarea: () => HTMLTextAreaElement | null;
  /** Ranges + current index for the SourceEditor highlight backdrop. */
  onResults?: (ranges: TextRange[], currentIndex: number) => void;
  /** Injectable for tests (default selects + centers via textarea-metrics). */
  reveal?: (ta: HTMLTextAreaElement, range: TextRange, afterEdit: boolean) => void;
  /**
   * Controlled textareas should report edits through their React onChange
   * handler. Direct native input listeners run before React's controlled-value
   * bookkeeping and can clobber the edit; standalone consumers may retain the
   * legacy listener by leaving this enabled.
   */
  listenToInput?: boolean;
}

export function textareaSearchBackend(deps: TextareaBackendDeps): SearchBackend {
  let opts: SearchOptions = deps.recall ?? {
    searchTerm: "",
    caseSensitive: false,
    useRegex: false,
    wholeWord: false,
  };
  let results: TextRange[] = [];
  let currentIndex = -1;
  let error: string | null = null;
  const listeners = new Set<() => void>();

  // A live query can have zero results. Clear deactivates it without
  // forgetting its options, so only apply or F3 can bring highlights back.
  let active = false;
  let searchedText: string | null = null;
  let revealVersion = 0;
  const doReveal = deps.reveal ?? revealRange;
  const reveal = () => {
    const version = ++revealVersion;
    const range = results[currentIndex];
    const ta = deps.getTextarea();
    if (!range || !ta) return;
    const text = searchedText;
    // SourceEditor may commit the controlled value after paint. A delayed
    // selection belongs only to this buffer, textarea and navigation command.
    let tries = 0;
    const attempt = () => {
      if (version !== revealVersion || ta !== deps.getTextarea()) return;
      if (ta.value === text && deps.getText() === text) doReveal(ta, range, false);
      else if (++tries <= 10) requestAnimationFrame(attempt);
    };
    attempt();
  };

  let boundTa: HTMLTextAreaElement | null = null;
  const onInput = () => {
    recompute(boundTa?.value ?? deps.getText(), false);
    // The textarea is controlled by React. Its native input listener runs on
    // the target before React's delegated onChange handler; publishing the
    // highlight state synchronously would re-render SourceEditor first and
    // write the old value back, losing an Enter/newline and clamping the
    // caret to EOF. Let the controlled handler commit the edit first.
    notify(true);
  };
  const syncInputBinding = () => {
    const want = deps.listenToInput !== false && active ? deps.getTextarea() : null;
    if (boundTa === want) return;
    boundTa?.removeEventListener("input", onInput);
    boundTa = want;
    boundTa?.addEventListener("input", onInput);
  };
  let resultNotification = 0;
  const notify = (deferResults = false) => {
    syncInputBinding();
    const token = ++resultNotification;
    const publish = () => {
      if (token !== resultNotification) return;
      deps.onResults?.(results, currentIndex);
      listeners.forEach((l) => l());
    };
    if (deferResults) queueMicrotask(publish);
    else publish();
  };
  const recompute = (text: string, resetIndex = false) => {
    if (resetIndex || searchedText !== text) revealVersion++;
    searchedText = text;
    const found = findTextRanges(text, opts);
    results = found.results;
    error = found.error;
    currentIndex = results.length
      ? resetIndex ? 0 : Math.max(0, Math.min(currentIndex, results.length - 1))
      : -1;
  };

  const navigate = (direction: number, resume = false, fallbackTerm?: string) => {
    if (resume && !opts.searchTerm && fallbackTerm) {
      opts = { ...opts, searchTerm: fallbackTerm };
      searchedText = null;
    }
    if (resume && opts.searchTerm) active = true;
    if (!active) return;
    const text = deps.getText();
    if (searchedText !== text) recompute(text);
    if (results.length) {
      currentIndex = (currentIndex + direction + results.length) % results.length;
      reveal();
    }
    notify();
  };

  const replace = (replacement: string, all: boolean) => {
    if (!active) return;
    const text = deps.getText();
    // Reload, undo and even an edit affecting just a regex lookaround can
    // invalidate positions before the next React effect. Match the very
    // string we splice, including when the previous search had no results.
    recompute(text);
    const current = results[currentIndex];
    if (!current) {
      notify();
      return;
    }
    const next = replaceAllRanges(text, all ? results : [current], replacement);
    if (next !== text) {
      deps.setText(next);
      // The controlled ref can lag, or a synchronous callback may have
      // already superseded this edit with another buffer.
      if (!active) return;
      const live = deps.getText();
      recompute(live === text ? next : live);
    }
    if (!all) reveal();
    notify();
  };

  return {
    apply(next) {
      opts = { ...next };
      active = !!opts.searchTerm;
      recompute(deps.getText(), true);
      reveal();
      notify();
    },
    next: () => navigate(1),
    prev: () => navigate(-1),
    replace: replacement => replace(replacement, false),
    replaceAll: replacement => replace(replacement, true),
    findNext: fallbackTerm => navigate(1, true, fallbackTerm),
    findPrevious: fallbackTerm => navigate(-1, true, fallbackTerm),
    refresh() {
      if (!active) return;
      recompute(deps.getText());
      notify();
    },
    clear() {
      active = false;
      searchedText = null;
      revealVersion++;
      results = [];
      currentIndex = -1;
      error = null;
      notify();
    },
    getState: () => ({ count: results.length, currentIndex, error }),
    subscribe(onChange) {
      listeners.add(onChange);
      return () => { listeners.delete(onChange); };
    },
  };
}
