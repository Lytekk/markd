import type { Editor } from "@tiptap/core";
import type { EditorState, Transaction } from "@tiptap/pm/state";
import { textareaText } from "./source-truth";
import { joinFrontmatter } from "./frontmatter";
import { movedSectionSource, preserveSource, type SourceBase } from "./source-preservation";
import { SECTION_MOVE_META, type SectionMove } from "./section-commands";
import { REPLACE_ALL_META, type Replacement } from "./text-search";

/** One session-only history per tab, shared by both editing surfaces. Rendered
 * snapshots keep persistent PM nodes; markdown is serialized only on demand. */
export interface EditSnapshot {
  text: string;
  start: number;
  end: number;
  rendered?: EditorState;
  origin?: "rendered" | "source";
  sourceSelectionMapped?: boolean;
  /** Shared immutable anchor, never a linked chain of past snapshots. */
  sourceBase?: SourceBase;
  /** A typing run shares one immutable input. A change of marks ends it. */
  basis?: SourceBase;
  finishRun?: boolean;
  projection?: SourceBase;
}
export interface EditHistory {
  past: EditSnapshot[];
  current: EditSnapshot;
  future: EditSnapshot[];
  group?: { kind: string; time: number; end: number };
  /** The exact disk version for which save added the editor's missing LF. */
  implicitFinalNewline?: string;
}

export function rememberSavedView(history: EditHistory, disk: string): void {
  const view = history.current.text;
  history.implicitFinalNewline = view && !view.endsWith("\n") && disk.length > view.length && view + "\n" === textareaText(disk)
    ? disk : undefined;
}

export function matchesSavedView(history: EditHistory, disk: string, saved = textareaText(disk)): boolean {
  const view = history.current.text;
  return view === saved || (history.implicitFinalNewline === disk && saved.length === view.length + 1 && saved.startsWith(view));
}

export function createEditHistory(text: string): EditHistory {
  return { past: [], current: { text, start: 0, end: 0, origin: "source" }, future: [] };
}
export function attachRenderedState(snapshot: EditSnapshot, state: EditorState): void {
  snapshot.rendered = state;
}
function record(history: EditHistory, snapshot: EditSnapshot, group?: { kind: string; from: number; end: number }): void {
  const time = Date.now();
  const previous = history.group;
  const merge = group && previous && previous.kind === group.kind && time - previous.time < 500 && group.from === previous.end && history.future.length === 0;
  if (!merge) history.past.push(history.current);
  history.group = group ? { kind: group.kind, time, end: group.end } : undefined;
  // Bound the entry count without forcing lazy rendered snapshots to serialize.
  if (history.past.length > 100) history.past.shift();
  let sourceBytes = 0;
  for (let i = history.past.length - 1; i >= 0; i--) {
    const entry = history.past[i]!;
    sourceBytes += entry.origin === "rendered" ? entry.projection?.text.length ?? 0 : entry.text.length;
    if (i < history.past.length - 1 && sourceBytes > 2_000_000) {
      history.past.splice(0, i + 1);
      break;
    }
  }
  history.current = snapshot;
  history.future = [];
}
export function recordSourceEdit(history: EditHistory, text: string, start = text.length, end = start, inputType?: string): void {
  if (text === history.current.text) return;
  const current = history.current;
  const typing = current.start === current.end && start === end && ["insertText", "deleteContentBackward", "deleteContentForward"].includes(inputType ?? "");
  record(history, { text, start, end, origin: "source", sourceSelectionMapped: true }, typing ? { kind: `source:${inputType}`, from: current.end, end } : undefined);
}
export function recordRenderedEdit(history: EditHistory, editor: Editor, frontmatter: string, transaction?: Transaction): void {
  const state = editor.state;
  const move: SectionMove | undefined = transaction?.getMeta(SECTION_MOVE_META);
  if (move && history.current.rendered) {
    const text = movedSectionSource(editor, {
      text: history.current.text, doc: history.current.rendered.doc,
    }, state.doc, move);
    if (text !== null) {
      // Even identical rendered sections can use different source spellings.
      // Make the reordered text the anchor for the next unrelated Rich edit.
      const sourceBase = { text, doc: state.doc };
      record(history, { text, rendered: state, origin: "rendered", start: 0, end: 0, sourceBase, projection: sourceBase });
      return;
    }
  }
  if (history.current.rendered?.doc.eq(state.doc)) return;
  const doc = state.doc;
  const prior = history.current.rendered?.doc ?? transaction?.before;
  const sourceBase = history.current.sourceBase ??
    (prior ? { text: history.current.text, doc: prior } : undefined);
  const step = transaction?.steps.length === 1 ? transaction.steps[0]!.toJSON() : null;
  const replacement: Replacement | undefined = transaction?.getMeta(REPLACE_ALL_META);
  const inline = !replacement && step?.stepType === "replace" && (!step.slice || step.slice.content?.every((node: { type: string }) => node.type === "text"));
  // Preserve a completed run of typing before a change of marks or structure:
  // otherwise a single diff could span all the unrelated syntax in between.
  // Adjacent typing remains lazy. Never close over previous snapshots.
  const previous = history.current;
  if (prior && previous.origin === "rendered" && (!inline || previous.finishRun) && !previous.projection) {
    void previous.text;
  }
  const basis = previous.projection ?? previous.basis ?? sourceBase;
  const inserted = step?.slice?.content?.reduce((n: number, node: { text?: string }) => n + (node.text?.length ?? 0), 0) ?? 0;
  const typing = inline && !transaction?.getMeta("uiEvent") && !transaction?.getMeta("paste") && state.selection.empty &&
    history.current.rendered?.selection.empty && ((inserted === 1 && step.from === step.to) || (inserted === 0 && step.to - step.from === 1));
  const group = typing ? { kind: inserted ? "rendered:insert" : "rendered:delete", from: history.current.rendered!.selection.head, end: state.selection.head } : undefined;
  const snapshot: EditSnapshot = {
    sourceBase, basis,
    finishRun: !inline && prior?.childCount === doc.childCount,
    get text() {
      if (!this.projection) {
        const text = sourceBase && doc.eq(sourceBase.doc)
          ? sourceBase.text
          : basis ? preserveSource(editor, basis, doc, replacement)
          : textareaText(joinFrontmatter(frontmatter, editor.storage.markdown.serializer.serialize(doc)));
        this.projection = { text, doc };
      }
      return this.projection.text;
    },
    start: 0, end: 0, rendered: state, origin: "rendered",
  };
  record(history, snapshot, group);
}
export function travelEditHistory(history: EditHistory, redo: boolean): EditSnapshot | undefined {
  history.group = undefined;
  const next = (redo ? history.future : history.past).pop();
  if (!next) return;
  (redo ? history.past : history.future).push(history.current);
  history.current = next;
  return next;
}
