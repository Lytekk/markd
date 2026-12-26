/**
 * What actually happened to a save.
 *
 * A boolean cannot carry this: "false" used to mean the user cancelled the Save
 * As dialog, the write failed, *and* the write succeeded but was superseded by a
 * later keystroke. Callers guessed, and guessed wrong in both directions — a
 * successful save on a slow share raised a "could not be saved" alarm, while a
 * genuinely failed Save As of an untitled buffer was completely silent.
 */
export type SaveOutcome =
  /** Bytes are on disk and this call settled the buffer's saved state. */
  | "written"
  /** The user dismissed the Save As dialog. Nothing was written, by choice. */
  | "cancelled"
  /**
   * The buffer moved on while the write was in flight (a keystroke, a tab
   * switch, a path change). The write itself was not reported as failing; this
   * call simply no longer owns the state, so it must not clear dirty — and must
   * not claim a failure either.
   */
  | "superseded"
  /** The target disappeared or no longer has the bytes this edit started from. */
  | "conflict"
  /** The Linux permissions on a WSL share could not be safely transferred. */
  | "wsl-permissions"
  /** Another open buffer already owns the chosen destination. */
  | "in-use"
  /** The write was attempted and did not succeed. The document is unsaved. */
  | "failed";

/** True only when the document is genuinely unsaved because a write failed. */
export function isSaveFailure(outcome: SaveOutcome): boolean {
  return outcome === "failed" || outcome === "wsl-permissions" || outcome === "conflict" || outcome === "in-use";
}

/**
 * A manual save may retry once after its own buffer changed during a slow
 * write. It must never retry after the user switched to another tab or after
 * the tab was detached/renamed: the shared active-buffer state no longer owns
 * the original named file.
 */
export function shouldRetrySupersededActiveSave(
  outcome: SaveOutcome,
  isSaveAs: boolean,
  activeTabId: string,
  ownerTabId: string,
  hasOriginalNamedPath: boolean,
): boolean {
  return (
    outcome === "superseded" &&
    !isSaveAs &&
    activeTabId === ownerTabId &&
    hasOriginalNamedPath
  );
}

/**
 * The message to show for a save outcome, or null when the user should not be
 * interrupted. Untitled documents get the same treatment as named ones.
 */
export function saveOutcomeMessage(outcome: SaveOutcome, fileName: string): string | null {
  if (outcome === "wsl-permissions") {
    return '"' + fileName + '" remains unsaved. Markd could not preserve WSL file permissions. ' +
      "Check the file owner, access permissions and Python 3 in the distribution, or use Save As to create a separate file.";
  }
  if (outcome === "conflict") {
    return `"${fileName}" could not be saved because the file on disk changed or was removed. Your edits are still in Markd. Use Save As to keep a separate copy, or reload to use the disk version.`;
  }
  if (outcome === "in-use") {
    return `The destination is already open in another tab. Choose a different location for "${fileName}" or close the other tab first.`;
  }
  if (!isSaveFailure(outcome)) return null;
  return `"${fileName}" could not be saved. Its contents remain unsaved.`;
}
