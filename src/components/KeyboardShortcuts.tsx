import { useId, useRef, useState, type Ref } from "react";
import { isMac, keyboardRows } from "@/lib/keyboard-shortcuts";
import "@/styles/keyboard-shortcuts.css";

interface Props {
  inputRef: Ref<HTMLInputElement>;
  helpId: string;
  help: string;
}

const rows = keyboardRows();
const normalize = (s: string) => s.toLowerCase().replace(/\s*\+\s*/g, "+");

export function KeyboardShortcuts({ inputRef, helpId, help }: Props) {
  const [query, setQuery] = useState("");
  const [current, setCurrent] = useState(0);
  const tableId = useId();
  const body = useRef<HTMLTableSectionElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const terms = normalize(query.trim()).split(/\s+/);
  const visible = rows.filter(({ action, keys, where }) => {
    const text = normalize([action, ...keys, where].join(" "));
    return terms.every(term => text.includes(term));
  });

  // A single tab stop for the whole table. Focus the real row so screen
  // readers can also navigate by row/column using native table commands.
  const visit = (index: number) => {
    const next = Math.max(0, Math.min(index, visible.length - 1));
    const row = body.current?.rows.item(next);
    if (!row) return;
    setCurrent(next);
    row.focus({ preventScroll: true });
    row.scrollIntoView?.({ block: "nearest" });
  };

  return (
    <>
      <div className="markd-shortcut-filter">
        <input
          ref={inputRef}
          className="markd-modal-input"
          aria-label="Filter shortcuts"
          aria-controls={tableId}
          placeholder="Filter by action, key or context"
          spellCheck={false}
          value={query}
          onChange={e => {
            setQuery(e.target.value);
            setCurrent(0);
            if (scroller.current) scroller.current.scrollTop = 0;
          }}
          onKeyDown={e => {
            if (e.nativeEvent.isComposing) { e.stopPropagation(); return; }
            if (e.key === "ArrowDown" || e.key === "Enter") {
              e.preventDefault();
              visit(0);
            }
          }}
        />
        <span role="status">{visible.length ? visible.length + " of " + rows.length : "No matching shortcuts"}</span>
      </div>
      <div className="markd-shortcut-list" ref={scroller} tabIndex={-1}>
        <table aria-label="Keyboard shortcuts" id={tableId}>
          <thead><tr><th scope="col">Action</th><th scope="col">Shortcut</th><th scope="col">Where</th></tr></thead>
          <tbody ref={body}>
            {visible.map(({ action, where, keys }, index) => (
              <tr key={action + where} tabIndex={index === current ? 0 : -1}
                onFocus={() => setCurrent(index)}
                onKeyDown={e => {
                  const move = { ArrowUp: index - 1, ArrowDown: index + 1, Home: 0, End: visible.length - 1 };
                  if (Object.prototype.hasOwnProperty.call(move, e.key)) {
                    e.preventDefault();
                    visit(move[e.key as keyof typeof move]);
                  }
                }}>
                <th scope="row">{action}</th>
                <td>{keys.map(key => <kbd key={key}>{key}</kbd>)}</td>
                <td>{where}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div id={helpId} className="markd-shortcut-help">
        {help} {isMac && "macOS or your input source may reserve some combinations."}
      </div>
    </>
  );
}
