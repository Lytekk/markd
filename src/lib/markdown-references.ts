import type MarkdownIt from "markdown-it";
import reference from "markdown-it/lib/rules_block/reference.mjs";

// Definitions have document scope but markdown-it emits no token for them.
// During source mapping only, record the lines consumed by the same rule,
// while the parser still knows which indentation and quote prefixes to omit.
// Normal editor parsing and rendering keep using the original rule.
const capture = Symbol("source references");
const configured = new WeakSet<MarkdownIt>();

export interface Definition {
  source: string;
  nested: boolean;
}

export function parseSource(md: MarkdownIt, body: string, definitions?: Definition[]) {
  if (!configured.has(md)) {
    md.block.ruler.before("reference", "markd_reference_lines", (state, start, end, silent) => {
      const found: Definition[] | undefined = state.env[capture];
      if (!found || silent || !reference(state, start, end, false)) return false;
      const lines = [];
      for (let i = start; i < state.line; i++) {
        lines.push(state.src.slice(state.bMarks[i]! + state.tShift[i]!, state.eMarks[i]));
      }
      found.push({ source: lines.join("\n"), nested: state.level > 0 });
      return true;
    });
    configured.add(md);
  }
  return md.parse(body, { [capture]: definitions });
}

// A deleted list/quote may contain an invisible definition still used by
// another paragraph. Recover only definitions actually lost on projection.
// A definition inside a code fence never passes the reference rule.
export function keepDefinitions(md: MarkdownIt, before: Definition[], body: string, whole = false): string {
  if (!before.length || (!whole && !before.some(def => def.nested))) return body;
  const after: Definition[] = [];
  parseSource(md, body, after);
  const counts = new Map<string, number>();
  for (const { source } of after) counts.set(source, (counts.get(source) ?? 0) + 1);
  // A definition that was shadowed must never move in front of the
  // effective one. All these lines already passed the reference rule.
  const seen = new Set<string>();
  const first: string[] = [];
  const shadowed: string[] = [];
  for (const { source } of before) {
    const label = md.utils.normalizeReference(/^\[((?:\\[\s\S]|[^\]\\])+)\]:/.exec(source)?.[1] ?? source);
    const count = counts.get(source) ?? 0;
    if (count) counts.set(source, count - 1);
    else (seen.has(label) ? shadowed : first).push(source);
    seen.add(label);
  }
  return [first.join("\n"), body, shadowed.join("\n")].filter(Boolean).join("\n\n");
}
