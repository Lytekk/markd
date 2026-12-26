import { readFileSync } from "node:fs";
import { appShortcut } from "./lib/keyboard-shortcuts";
import { describe, expect, it } from "vitest";

const app = readFileSync("src/App.tsx", "utf8");

describe("application save shortcuts", () => {
  it("routes Ctrl+Shift+S exclusively to Save As", () => {
    const saveShortcut = app.slice(
      app.indexOf('case "save":'),
      app.indexOf('case "reload":'),
    );

    const save = (shiftKey: boolean) => appShortcut(new KeyboardEvent("keydown", {
      key: "s", ctrlKey: true, shiftKey,
    }));
    expect(save(false)).toBe("save");
    expect(save(true)).toBe("saveAs");
    expect(saveShortcut).toMatch(/case "saveAs":\s*e\.preventDefault\(\);\s*void saveActiveTabAs\(\);\s*break;/);
    expect(saveShortcut).toMatch(/case "save":\s*e\.preventDefault\(\);\s*void saveActiveTab\(\);\s*break;/);
    expect(saveShortcut).not.toContain("saveAllDirtyTabs");
  });
});
