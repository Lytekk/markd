import { normalizePathKey } from "./path-identity";

const windowsKey = /^(?:[a-z]:|\\\\)/i;

/**
 * True when `path` is `root` itself or lives underneath it.
 *
 * Compares on normalized keys, so the two spellings the app produces for one
 * file agree, and on whole segments, so `/notes-archive` is not treated as
 * living inside `/notes` the way a bare `startsWith` would.
 */
export function isPathInside(
  path: string | null | undefined,
  root: string | null | undefined,
): boolean {
  if (!path || !root) return false;
  const target = normalizePathKey(path);
  const base = normalizePathKey(root);
  if (!target || !base) return false;
  if (target === base) return true;
  if (base === "/") return target.startsWith("/");
  const separator = windowsKey.test(base) ? "\\" : "/";
  return target.startsWith(base + separator);
}

/** Only the comparison key is case-folded. Take suffix components from
 * the original path, even when only one spelling has a verbatim prefix. */
export function pathAfterRename(
  path: string | null, from: string, to: string,
): string | null {
  if (!path || !isPathInside(path, from)) return null;
  const key = normalizePathKey(path);
  const windows = windowsKey.test(key);
  const depth = key.slice(normalizePathKey(from).length).split(windows ? "\\" : "/").filter(Boolean).length;
  if (!depth) return to;
  const parts = path.split(windows ? /[\\/]+/ : /\/+/).filter(Boolean).slice(-depth);
  const sep = windows && to.includes("\\") ? "\\" : "/";
  return [to, ...parts].join(sep);
}
