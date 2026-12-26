import type { FileTab } from "@/hooks/use-file-tabs";
import { queueFileWrite } from "./file-write-queue";
import { resolveSaveContent } from "./markdown-fidelity";
import type { saveToFile, saveFileAs } from "./file-system";
import type { SaveOutcome } from "./save-outcome";

type BackgroundTab = Pick<FileTab, "fileName" | "filePath" | "content" | "savedContent">;

export interface BackgroundTabSaveDeps {
  saveToFile: typeof saveToFile;
  saveFileAs: typeof saveFileAs;
  isOpen?: (path: string) => boolean;
  getBaseline?: () => string;
  published?: (path: string, expected: string, content: string) => void;
}

export interface SavedBackgroundTab {
  filePath: string;
  fileName: string;
  savedContent: string;
}

/**
 * What a background save did, and — only when it wrote — the tab's new identity.
 *
 * A bare `null` for "did not write" collapsed a disk-full or permission failure
 * into the same value as a superseded write and a cancelled dialog, so Close All
 * and the quit guard aborted on a REAL failure with nothing shown to the user.
 */
export interface BackgroundTabSaveResult {
  outcome: SaveOutcome;
  saved?: SavedBackgroundTab;
}

/**
 * Persist an inactive dirty tab without ever claiming it is safe to close when
 * its write or Save As dialog failed. Inactive tabs already hold their own
 * authoritative snapshot, unlike the active editor buffer.
 */
export async function saveBackgroundTab(
  tab: BackgroundTab,
  { saveToFile, saveFileAs, isOpen = () => false, getBaseline, published }: BackgroundTabSaveDeps,
  shouldWrite: () => boolean = () => true,
): Promise<BackgroundTabSaveResult> {
  const savedContent = resolveSaveContent(true, tab.savedContent, () => tab.content);

  const path = tab.filePath;
  if (path) {
    const ok = await queueFileWrite(path, async () => {
      if (!shouldWrite()) return null;
      const expected = getBaseline?.() ?? tab.savedContent;
      const result = await saveToFile(path, savedContent, { kind: "existing", content: expected });
      if (result === true) published?.(path, expected, savedContent);
      return result;
    });
    if (ok === null || !shouldWrite()) return { outcome: "superseded" };
    if (ok !== true) return { outcome: ok === "conflict" ? "conflict" : "failed" };
    return {
      outcome: "written",
      saved: { filePath: path, fileName: tab.fileName, savedContent },
    };
  }

  if (!shouldWrite()) return { outcome: "superseded" };
  const result = await saveFileAs(savedContent, tab.fileName, { isCurrent: shouldWrite, isOpen });
  if (!shouldWrite()) return { outcome: "superseded" };
  if (result.status !== "saved") return { outcome: result.status };
  if (isOpen(result.path)) return { outcome: "in-use" };
  return {
    outcome: "written",
    saved: { filePath: result.path, fileName: result.name, savedContent },
  };
}
