import { Extension, type Command, type CommandProps, type Editor } from "@tiptap/core";
import { buildSearchRegex, matchingRanges, REPLACE_ALL_META, validReplacement, type Replacement } from "@/lib/text-search";
import { Plugin, PluginKey, TextSelection, type Transaction } from "@tiptap/pm/state";
import { Node as PmNode } from "@tiptap/pm/model";
import { Decoration, DecorationSet } from "@tiptap/pm/view";

export interface SearchResult {
  from: number;
  to: number;
}

export interface SearchState extends SearchOptions {
  active: boolean;
  results: SearchResult[];
  currentIndex: number;
  regexError: string | null;
}

export interface SearchOptions {
  searchTerm: string;
  caseSensitive: boolean;
  useRegex: boolean;
  wholeWord: boolean;
}

interface SearchPluginState {
  search: SearchState;
  decorations: DecorationSet;
}

interface SearchMeta {
  search: SearchState;
  doc: PmNode;
  reveal: boolean;
}

export const searchPluginKey = new PluginKey<SearchPluginState>("searchAndReplace");

function scrollToMatch(editor: Editor, match: SearchResult) {
  const coords = editor.view.coordsAtPos(match.from);
  const scrollEl = editor.view.dom.closest('.markd-editor-scroll');
  if (scrollEl) {
    const rect = scrollEl.getBoundingClientRect();
    scrollEl.scrollTo({
      top: coords.top - rect.top + scrollEl.scrollTop - rect.height / 2,
      behavior: 'smooth',
    });
    return;
  }
  const dom = editor.view.domAtPos(match.from);
  const el = dom.node instanceof HTMLElement ? dom.node : dom.node.parentElement;
  el?.scrollIntoView({ block: "center", behavior: "smooth" });
}

export function findMatches(
  doc: PmNode,
  opts: SearchOptions,
): { results: SearchResult[]; error: string | null } {
  if (!opts.searchTerm) return { results: [], error: null };

  const { regex, error } = buildSearchRegex(opts);
  if (!regex) return { results: [], error };

  // Adjacent text (including mark changes) maps one-to-one to PM positions.
  // End the run at every gap. No match can consume an atom, hard break or
  // block boundary, and whitespace quantifiers cannot swallow the next run.
  const results: SearchResult[] = [];
  let text = "";
  let from = 0;
  const flush = () => {
    if (!text) return;
    for (const range of matchingRanges(text, regex)) {
      results.push({ from: from + range.start, to: from + range.end });
    }
    text = "";
  };
  doc.descendants((node, pos) => {
    if (!node.isText) return !node.isAtom;
    if (pos !== from + text.length) flush();
    if (!text) from = pos;
    text += node.text;
  });
  flush();
  return { results, error: null };
}

function createDecorations(
  doc: PmNode,
  results: SearchResult[],
  currentIndex: number,
): DecorationSet {
  const decorations: Decoration[] = [];

  results.forEach((result, i) => {
    const className =
      i === currentIndex
        ? "markd-search-highlight markd-search-current"
        : "markd-search-highlight";

    decorations.push(
      Decoration.inline(result.from, result.to, { class: className }),
    );
  });

  return DecorationSet.create(doc, decorations);
}

declare module "@tiptap/core" {
  interface Commands<ReturnType> {
    searchAndReplace: {
      setSearchOptions: (opts: SearchOptions) => ReturnType;
      refreshSearch: () => ReturnType;
      setSearchTerm: (term: string) => ReturnType;
      setCaseSensitive: (caseSensitive: boolean) => ReturnType;
      setUseRegex: (useRegex: boolean) => ReturnType;
      setWholeWord: (wholeWord: boolean) => ReturnType;
      nextMatch: () => ReturnType;
      previousMatch: () => ReturnType;
      replaceCurrentMatch: (replacement: string) => ReturnType;
      replaceAllMatches: (replacement: string) => ReturnType;
      clearDecorations: () => ReturnType;
      clearSearch: () => ReturnType;
      findNext: () => ReturnType;
      findPrevious: () => ReturnType;
    };
  }
}

function initialSearch(): SearchState {
  return {
    active: false, searchTerm: "", caseSensitive: false, useRegex: false, wholeWord: false,
    results: [], currentIndex: -1, regexError: null,
  };
}

function searchDocument(doc: PmNode, opts: SearchOptions, index = 0): SearchState {
  const { results, error } = findMatches(doc, opts);
  return {
    ...opts, active: !!opts.searchTerm, results, regexError: error,
    currentIndex: results.length ? Math.max(0, Math.min(index, results.length - 1)) : -1,
  };
}

function setSearch(tr: Transaction, search: SearchState, reveal = false) {
  tr.setMeta(searchPluginKey, { doc: tr.doc, search, reveal } satisfies SearchMeta);
}

// A preceding chained command may have changed the query or the document.
// Only reuse ranges computed against this exact immutable PM document.
function currentSearch({ tr, state }: CommandProps): SearchState {
  const pending: SearchMeta | undefined = tr.getMeta(searchPluginKey);
  const search = pending?.search ?? searchPluginKey.getState(state)!.search;
  return search.active && (pending?.doc ?? tr.before) !== tr.doc
    ? searchDocument(tr.doc, search, search.currentIndex)
    : search;
}

function configure(options: Partial<SearchOptions>): Command {
  return props => {
    if (props.dispatch) {
      const opts = { ...currentSearch(props), ...options };
      setSearch(props.tr, searchDocument(props.tr.doc, opts), true);
    }
    return true;
  };
}

function navigate(direction: number, resume = false): Command {
  return props => {
    const { tr, dispatch } = props;
    let search = currentSearch(props);
    if (resume && !search.active && search.searchTerm) {
      search = searchDocument(tr.doc, search);
      if (dispatch) setSearch(tr, search);
    }
    const count = search.results.length;
    if (!count) return false;
    if (dispatch) {
      const currentIndex = (search.currentIndex + direction + count) % count;
      tr.setSelection(TextSelection.create(tr.doc, search.results[currentIndex]!.from));
      setSearch(tr, { ...search, currentIndex }, true);
    }
    return true;
  };
}

function replaceMatches(replacement: string, all: boolean): Command {
  return props => {
    const { tr, dispatch } = props;
    const { results, currentIndex } = currentSearch(props);
    if (!results[currentIndex] || !validReplacement(replacement)) return false;
    if (!dispatch) return true;

    // Use the command manager's transaction exclusively. Each range is in
    // the original doc's coordinates, so edit right to left exactly once.
    const first = all ? 0 : currentIndex;
    const last = all ? results.length - 1 : currentIndex;
    // Keep a bounded set of the literal matches for source projection.
    // Never run the user's regular expression over hidden Markdown syntax.
    const spellings = new Set<string>();
    let budget = 4096;
    for (let i = last; i >= first; i--) {
      const { from, to } = results[i]!;
      const deleted = tr.doc.textBetween(from, to);
      if (deleted === replacement) continue;
      if (all && budget >= 0 && !spellings.has(deleted)) {
        budget -= deleted.length;
        if (budget >= 0) spellings.add(deleted);
      }
      // Pending typing marks belong to the caret. insertText must inherit
      // marks at the match instead, or a caret toggle can strip a link.
      if (tr.storedMarks) tr.setStoredMarks(null);
      tr.insertText(replacement, from, to);
      tr.setMeta("uiEvent", "replace");
      if (!all) tr.setSelection(TextSelection.create(tr.doc, from + replacement.length));
    }
    if (budget >= 0 && spellings.size) {
      tr.setMeta(REPLACE_ALL_META, {
        spellings: Array.from(spellings).sort((a, b) => b.length - a.length), inserted: replacement,
      } satisfies Replacement);
    }
    return true;
  };
}

export const SearchAndReplace = Extension.create({
  name: "searchAndReplace",

  addCommands() {
    return {
      setSearchOptions: configure,
      setSearchTerm: searchTerm => configure({ searchTerm }),
      setCaseSensitive: caseSensitive => configure({ caseSensitive }),
      setUseRegex: useRegex => configure({ useRegex }),
      setWholeWord: wholeWord => configure({ wholeWord }),
      refreshSearch: () => props => {
        const search = currentSearch(props);
        if (!search.active) return false;
        if (props.dispatch) {
          setSearch(props.tr, searchDocument(props.tr.doc, search, search.currentIndex));
        }
        return true;
      },
      nextMatch: () => navigate(1),
      previousMatch: () => navigate(-1),
      findNext: () => navigate(1, true),
      findPrevious: () => navigate(-1, true),
      replaceCurrentMatch: replacement => replaceMatches(replacement, false),
      replaceAllMatches: replacement => replaceMatches(replacement, true),
      clearDecorations: () => props => {
        if (props.dispatch) setSearch(props.tr, {
          ...currentSearch(props), active: false, results: [], currentIndex: -1, regexError: null,
        });
        return true;
      },
      clearSearch: () => ({ tr, dispatch }) => {
        if (dispatch) setSearch(tr, initialSearch());
        return true;
      },
    };
  },

  onTransaction({ editor, transaction }) {
    const meta: SearchMeta | undefined = transaction.getMeta(searchPluginKey);
    if (!meta?.reveal) return;
    const search = searchPluginKey.getState(editor.state)!.search;
    const match = search.results[search.currentIndex];
    if (match) scrollToMatch(editor, match);
  },

  addProseMirrorPlugins() {
    const editor = this.editor;
    return [new Plugin<SearchPluginState>({
      key: searchPluginKey,
      state: {
        init: () => ({ search: initialSearch(), decorations: DecorationSet.empty }),
        apply(tr, previous) {
          const meta: SearchMeta | undefined = tr.getMeta(searchPluginKey);
          if (!meta && (!tr.docChanged || !previous.search.active)) return previous;
          let search = meta?.search ?? previous.search;
          if (search.active && meta?.doc !== tr.doc) {
            search = searchDocument(tr.doc, search, search.currentIndex);
          }
          return { search, decorations: createDecorations(tr.doc, search.results, search.currentIndex) };
        },
      },
      // TipTap can reuse one extension object across editors. Expose only
      // this view's committed search, even when other snapshots are applied.
      view(view) {
        const publish = () => {
          editor.storage.searchAndReplace = searchPluginKey.getState(view.state)!.search;
        };
        publish();
        return { update: publish };
      },
      props: {
        decorations: state => searchPluginKey.getState(state)?.decorations,
      },
    })];
  },
});
