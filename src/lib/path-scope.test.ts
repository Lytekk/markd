import { describe, expect, it } from "vitest";
import { isPathInside, pathAfterRename } from "./path-scope";

describe("isPathInside", () => {
  it("matches the path itself", () => {
    expect(isPathInside("/notes/a.md", "/notes/a.md")).toBe(true);
  });

  it("matches a descendant of a folder", () => {
    expect(isPathInside("/notes/sub/a.md", "/notes")).toBe(true);
    expect(isPathInside("D:\\notes\\sub\\a.md", "D:\\notes")).toBe(true);
  });

  it("does not match a sibling that merely shares a name prefix", () => {
    // "/notes-archive" starts with "/notes" as a string but is a different tree.
    expect(isPathInside("/notes-archive/a.md", "/notes")).toBe(false);
    expect(isPathInside("D:\\notes-archive\\a.md", "D:\\notes")).toBe(false);
  });

  it("ignores separator style and Windows path spelling", () => {
    expect(isPathInside("\\\\?\\D:\\notes\\a.md", "D:/notes")).toBe(true);
    expect(isPathInside("D:/notes/a.md", "D:\\notes")).toBe(true);
  });

  it("is case-insensitive on Windows paths and case-sensitive on POSIX", () => {
    expect(isPathInside("D:\\Notes\\A.md", "d:\\notes")).toBe(true);
    expect(isPathInside("/Notes/a.md", "/notes")).toBe(false);
  });

  it("treats a missing path as inside nothing", () => {
    expect(isPathInside(null, "/notes")).toBe(false);
    expect(isPathInside("/notes/a.md", "")).toBe(false);
  });

  it("tolerates a trailing separator on the root", () => {
    expect(isPathInside("/notes/a.md", "/notes/")).toBe(true);
  });
});

describe("pathAfterRename", () => {
  it.each([
    ["\\\\?\\D:\\Old\\Sub\\TeSt.md", "d:/old", "D:\\New", "D:\\New\\Sub\\TeSt.md"],
    ["D:/Old/a.md", "\\\\?\\d:\\Old", "d:/New", "d:/New/a.md"],
    ["D:\\old\\a.md", "d:\\OLD\\a.md", "d:\\old\\b.md", "d:\\old\\b.md"],
    ["D:\\Old\\A.md", "D:\\old", "D:\\OLD", "D:\\OLD\\A.md"],
    ["D:\\old-ish\\a.md", "D:\\old", "D:\\new", null],
    ["\\\\?\\UNC\\HOST\\share\\Old\\区\\A.md", "\\\\host\\Share\\Old", "\\\\host\\Share\\new", "\\\\host\\Share\\new\\区\\A.md"],
    ["\\\\host\\share\\old\\a.md", "\\\\host\\Share\\Old", "\\\\host\\Share\\new", null],
    ["/old/Sub\\name.md", "/old", "/new", "/new/Sub\\name.md"],
    ["/old\\different/a.md", "/old", "/new", null],
    [
      "\\\\wsl$\\Ubuntu\\Old\\Sub\\A.md", "\\\\wsl.localhost\\Ubuntu\\Old",
      "\\\\wsl.localhost\\Ubuntu\\Moved", "\\\\wsl.localhost\\Ubuntu\\Moved\\Sub\\A.md",
    ],
    ["/Old/a.md", "/old", "/new", null],
    [null, "/old", "/new", null],
  ])("maps %s relative to %s", (path, from, to, result) => {
    expect(pathAfterRename(path, from!, to!)).toBe(result);
  });
});
