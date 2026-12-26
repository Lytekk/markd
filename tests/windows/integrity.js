// Runs inside the hidden WebView2 test window only. Check both DOM and bytes
// read independently from the filesystem, including a fresh open after close.
(() => {
  const q = selector => document.querySelector(selector);
  const call = (id, action, text = "") =>
    window.__TAURI_INTERNALS__.invoke("fixture", { id, action, text });
  const read = id => call(id, "read");
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  const source = () => q(".markd-source-textarea");
  const dirty = () => !!q(".markd-tab.active.dirty");
  const active = id => q(".markd-tab.active")?.title.endsWith("case" + id + ".md");
  const prompt = () => q(".markd-modal")?.textContent ?? "";
  const errors = [];
  addEventListener("error", e => errors.push(String(e.message)));
  addEventListener("unhandledrejection", e => errors.push(String(e.reason)));
  let checks = 0;
  function expect(actual, expected, label) {
    if (actual !== expected) throw Error(label + " " + JSON.stringify({ expected, actual }));
    checks++;
  }

  async function wait(test, label, timeout = 8000) {
    const t = performance.now();
    while (!(await test())) {
      if (performance.now() - t > timeout) throw Error("Timeout " + label);
      await pause(30);
    }
  }

  async function shortcut(key, shiftKey = false) {
    window.dispatchEvent(new KeyboardEvent("keydown", {
      key, shiftKey, ctrlKey: true, bubbles: true, cancelable: true,
    }));
    await pause(100);
  }

  // Dispatch through the actual focus surface before reaching the window.
  // Window-only events bypass TipTap and the Source textarea key handlers.
  async function press(element, key, options = {}) {
    element.focus({ preventScroll: true });
    element.dispatchEvent(new KeyboardEvent("keydown", {
      key, bubbles: true, cancelable: true, ...options,
    }));
    await pause(100);
  }

  async function input(el, value) {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value").set.call(el, value);
    el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: value }));
    await pause(80);
  }

  async function button(label) {
    const find = () => Array.from(document.querySelectorAll(".markd-modal-btn"))
      .find(el => el.textContent === label);
    await wait(find, "dialog button " + label);
    find().click();
    await pause(130);
  }

  async function click(title) {
    q('[title="' + title + '"]').click();
    await pause(100);
  }

  async function mode(useSource) {
    if (!!source() !== useSource) await shortcut("/");
    await wait(() => !!source() === useSource, "mode change");
  }

  async function open(id, text) {
    await call(id, text === undefined ? "reopen" : "open", text);
    await wait(() => active(id), "open " + id);
    await pause(150);
  }

  async function append() {
    const ed = q("#write").editor;
    ed.commands.setTextSelection(ed.state.doc.content.size - 1);
    ed.commands.insertContent("!");
    await pause(100);
  }

  async function saved(id, expected) {
    await wait(() => active(id) && !dirty(), "save " + id);
    expect(await read(id), expected, "disk " + id);
  }

  // Measure the actual WebView layout. In particular, increasing the old
  // badge font alone makes adjacent Alt+number hints overlap.
  async function checkHints(editor, key, selector, count) {
    const folder = q('[title="Open Folder"]');
    const folderX = folder.getBoundingClientRect().x;
    const editorY = editor.getBoundingClientRect().y;
    await press(editor, key, key === "Control" ? { ctrlKey: true } : { altKey: true });
    const hints = Array.from(document.querySelectorAll(selector + " .markd-hotkey-hint"));
    expect(hints.length, count, key + " hint count");
    let previous;
    for (const hint of hints) {
      const style = getComputedStyle(hint);
      const box = hint.getBoundingClientRect();
      const button = hint.closest("button");
      const bounds = button.getBoundingClientRect();
      const row = hint.closest(".markd-topbar, .markd-sidebar-header").getBoundingClientRect();
      expect(parseFloat(style.fontSize) >= 13 && style.opacity === "1", true, "readable " + hint.textContent);
      expect(!previous || box.left > previous.right || box.top > previous.bottom,
        true, "separate hint " + hint.textContent);
      expect(box.width > 0 && box.height > 0 && box.left >= row.left && box.right <= row.right,
        true, "visible hint " + hint.textContent);
      expect(box.left >= bounds.left && box.right <= bounds.right &&
        box.top >= bounds.top && box.bottom <= bounds.bottom, true, "hint fits its control");
      expect(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)?.closest("button"),
        button, "visible hint points to " + hint.textContent);
      const icon = button.querySelector("svg");
      if (icon) expect(icon.getBoundingClientRect().bottom <= box.top, true, "icon stays visible");
      previous = box;
    }
    expect(folder.getBoundingClientRect().x, folderX, "folder action stays in place");
    expect(editor.getBoundingClientRect().y, editorY, "editor stays in place");
    expect(document.activeElement, editor, "hints keep editor focus");
    editor.dispatchEvent(new KeyboardEvent("keyup", { key, bubbles: true }));
    await wait(() => !q(".markd-hotkey-hint"), "release " + key);
  }

  async function run() {
    await wait(() => q("#write")?.editor && active(0), "launch", 20000);
    const wsl = /^\\\\wsl(\.localhost|\$)\\/i.test(q(".markd-tab.active").title);
    async function externalChange(id, text) {
      await call(id, "outside", text);
      // Local NTFS must deliver a real OS event. Only the optional WSL
      // run may use the app's focus recovery when that event is absent.
      if (wsl) {
        await pause(400);
        if (!prompt()) await call(id, "refocus");
      }
    }
    const samples = [
      '[link](https://example.com "hover")\n\ntail',
      '[link][id]\n\n[id]: https://example.com "hover"\n\ntail',
      '<!-- keep me -->\n\n- [x] done\n\nliteral \\$x\\$ and $y$\n\ntail',
      '\ufeff---\r\ntitle: 你好\r\n---\r\n\r\ntail\r\n',
      "~~~md\n```\n[id]: keep\n~~~\n\ntail",
      "- one\n\n  $$x$$\n- two\n\ntail",
      "\\[note]: keep\n\ntail",
      "- [x] done\n\ntail",
      "[link](https://example.com)\n\ntail",
      '[inline](https://example.com "Inline title")\n\n[reference][ref]\n\n[ref]: https://example.org "Reference title"\n\n- [x] checked\n\ntail',
    ];
    for (const [id, text] of samples.entries()) {
      if (id) await open(id, text);
      await mode(true);
      expect(source().value, text.replaceAll("\r\n", "\n"), "initial " + id);
      if (id === 0) {
        const input = source();
        input.focus();
        input.setSelectionRange(1, 5);
        const selected = getComputedStyle(input, "::selection");
        expect(input.value.slice(input.selectionStart, input.selectionEnd), "link", "Source selection");
        expect(selected.color.startsWith("rgb("), true, "opaque selected Source text");
        // The system highlight can be translucent in forced-colors mode.
        // There is no syntax layer to cover in that case.
        if (matchMedia("(forced-colors: active)").matches) {
          expect(getComputedStyle(q(".markd-source-backdrop")).visibility, "hidden", "system selection");
        } else {
          expect(selected.backgroundColor.startsWith("rgb("), true, "opaque selection over syntax");
        }
        expect(selected.color === selected.backgroundColor, false, "visible Source selection");
        input.setSelectionRange(0, 0);
      }
      await mode(false);
      await append();
      await mode(true);
      const edited = text.replace("tail", "tail!");
      expect(source().value, edited.replaceAll("\r\n", "\n"), "rendered " + id);
      await shortcut("s");
      await saved(id, edited);
      await shortcut("w");
      await wait(() => !active(id), "close " + id);
      await open(id);
      await mode(true);
      expect(source().value, edited.replaceAll("\r\n", "\n"), "reopen " + id);
      await mode(false);
      if (id < 2) expect(q("#write a")?.title, "hover", "reopened link title");
    }

    // Match the manual Untitled control, including a no-edit mode cycle.
    for (const [i, text] of samples.slice(0, 2).entries()) {
      const id = 30 + i;
      await shortcut("n");
      await mode(true);
      await input(source(), text);
      await mode(false);
      await mode(true);
      expect(source().value, text, "untitled control " + id);
      await mode(false);
      await append();
      await mode(true);
      expect(source().value, text + "!", "untitled tail " + id);
      await call(id, "choose");
      await shortcut("s");
      await saved(id, text + "!\n");
      await shortcut("w");
      await open(id);
      await mode(false);
      expect(q("#write a")?.title, "hover", "new file title " + id);
    }

    await open(40);
    await mode(true);
    expect(source().value, "baseline", "metadata fixture");
    await input(source(), "changed");
    await shortcut("s");
    await saved(40, "changed");
    await shortcut("w");
    await open(40);
    await mode(true);
    expect(source().value, "changed", "metadata fixture reopened");

    await call(41, "children");
    if (wsl) {
      await call(41, "reopen-wsl-alias");
      await wait(() => active(41) && source()?.value === "original A", "open WSL alias");
    } else {
      await open(41);
    }
    await input(source(), "draft A");
    await open(42);
    await input(source(), "draft B");
    q(".markd-sidebar-tab").click();
    await wait(() => q('[title="Open Folder"]'), "folder button");
    await click("Open Folder");
    const folder = name => Array.from(document.querySelectorAll(".markd-file-item:not([title])"))
      .find(el => el.textContent.endsWith(name));
    await wait(() => folder("old-folder"), "folder tree");
    folder("old-folder").dispatchEvent(new MouseEvent("contextmenu", {
      bubbles: true, cancelable: true, button: 2, clientX: 60, clientY: 140,
    }));
    const rename = () => Array.from(document.querySelectorAll(".markd-context-item"))
      .find(el => el.textContent.startsWith("Rename"));
    await wait(rename, "rename menu");
    rename().click();
    await wait(() => q(".markd-modal input"), "rename prompt");
    await input(q(".markd-modal input"), "moved-folder");
    await button("Rename");
    await wait(() => folder("moved-folder"), "native rename");
    await call(41, "children");
    expect(q(".markd-tab.active").title.includes("moved-folder"), true, "active child moved");
    expect(document.querySelectorAll('.markd-tab.dirty[title*="moved-folder"]').length, 2, "two moved drafts");
    expect(source().value, "draft B", "active draft retained");
    await shortcut("s");
    await wait(() => !dirty(), "save moved child");
    expect(await read(44), "draft B", "active destination");
    await shortcut("w", true);
    await button("Save All");
    await wait(() => !q(".markd-tab.dirty"), "save moved background child");
    expect(await read(43), "draft A", "background destination");
    expect(await read(41), "original A", "unchanged old path A");
    expect(await read(42), "original B", "unchanged old path B");
    for (const id of [41, 42]) {
      await call(id + 2, "reopen");
      await wait(() => active(id), "reopen moved child");
      await mode(true);
      expect(source().value, id === 41 ? "draft A" : "draft B", "reopened moved child");
    }
    expect(prompt(), "", "no stale deletion or change prompt");
    if (wsl) {
      await call(43, "reopen-wsl-alias");
      await wait(() => active(41), "reactivate moved child by alias");
      expect(document.querySelectorAll('.markd-tab[title$="case41.md"]').length, 1, "single WSL owner");
      await call(44, "reopen");
      await wait(() => active(42), "reactivate second child");
    }

    const mod = { ctrlKey: true };
    const shifted = { ...mod, shiftKey: true };
    source().select();
    await press(source(), "Tab", mod);
    expect(source().value, "draft A", "cycle to next tab");
    source().select();
    await press(source(), "Tab", shifted);
    expect(source().value, "draft B", "cycle retains selection contents");
    expect(!!q(".markd-tab.dirty"), false, "cycle left both tabs clean");
    await mode(false);
    const richEditor = q("#write");
    richEditor.editor.commands.selectAll();
    await press(richEditor, "E", { ...shifted, keyCode: 69 });
    await wait(() => q('[role="dialog"] input'), "tab switcher");
    expect(dirty(), false, "switcher did not apply code");
    await press(q('[role="dialog"] input'), "Escape");
    richEditor.editor.commands.selectAll();
    await call(46, "choose");
    await press(richEditor, "S", { ...shifted, keyCode: 83 });
    await saved(46, "draft B");
    await shortcut("w");
    await open(46);
    await mode(true);
    expect(source().value, "draft B", "Save As did not strike text");

    await checkHints(source(), "Control", ".markd-toolbar", 12);
    await checkHints(source(), "Alt", ".markd-sidebar-tabs", 2);
    // Minimum 640px window with the 260px sidebar open.
    const topbar = q(".markd-topbar");
    topbar.style.width = "380px";
    try {
      await checkHints(source(), "Control", ".markd-toolbar", 12);
    } finally {
      topbar.style.removeProperty("width");
    }

    // The bridge can't generate a trusted keypress. Use the DOM button's
    // activation behavior and dispatch navigation keys at the focused node.
    const help = Array.from(document.querySelectorAll(".markd-menubar-label"))
      .find(button => button.textContent === "Help");
    await press(help, "ArrowDown");
    const shortcuts = q(".markd-menubar-item");
    expect(shortcuts?.textContent, "Keyboard Shortcuts", "Help item");
    expect(document.activeElement, shortcuts, "Help keyboard access");
    shortcuts.click();
    await wait(() => q(".markd-shortcuts table"), "shortcut table");
    const filter = q(".markd-shortcuts input");
    expect(document.activeElement, filter, "filter focus");
    await press(filter, "n", mod);
    expect(active(46), true, "table blocks app shortcuts");
    await input(filter, "Ctrl+Shift+S");
    expect(q(".markd-shortcuts tbody th")?.textContent, "Save As", "shortcut lookup");
    await press(filter, "ArrowDown");
    expect(document.activeElement?.tagName, "TR", "row focus");
    await press(document.activeElement, "Escape");
    expect(document.activeElement, help, "return to Help");
    expect(source().value, "draft B", "no edit during lookup");
    source().select();
    await press(source(), "b", mod);
    expect(source().value, "**draft B**", "Source bold");
    await press(source(), "z", mod);
    expect(source().value, "draft B", "Source undo");
    await press(source(), "f", mod);
    await wait(() => q('[placeholder="Find..."]'), "Find shortcut");
    await input(q('[placeholder="Find..."]'), "draft");
    expect(q(".markd-find-count").textContent, "1 of 1", "find result");
    await press(q('[placeholder="Find..."]'), "Escape");
    expect(!!q(".markd-find-replace"), false, "Escape in Find field");
    await mode(false);
    await checkHints(q("#write"), "Control", ".markd-toolbar", 12);
    await checkHints(q("#write"), "Alt", ".markd-sidebar-tabs", 2);
    q("#write").editor.commands.selectAll();
    await press(q("#write"), "i", { ...mod, keyCode: 73 });
    expect(q("#write em")?.textContent, "draft B", "Rich italic");
    await press(q("#write"), "z", { ...mod, keyCode: 90 });
    await wait(() => !dirty(), "undo Rich formatting");
    await mode(true);
    expect(source().value, "draft B", "shared undo exact source");

    await open(10, "old contents");
    await mode(true);
    await input(source(), "");
    await open(11, "another tab");
    await shortcut("w");
    await wait(() => active(10), "restore empty tab");
    expect(dirty(), true, "empty remains dirty");
    expect(source().value, "", "empty remains empty");
    await shortcut("s");
    await saved(10, "");

    await open(12, "cat");
    await shortcut("h");
    await input(q('[placeholder="Find..."]'), "cat");
    await input(q('[placeholder="Replace..."]'), "X");
    await externalChange(12, "dog cat");
    await button("Reload from Disk");
    await wait(() => source().value === "dog cat", "watcher reload");
    await click("Replace All");
    await shortcut("s");
    await saved(12, "dog X");
    await click("Close (Escape)");

    await mode(false);
    await open(13, "a $x$ b");
    await shortcut("h");
    await input(q('[placeholder="Find..."]'), "\\s+");
    await input(q('[placeholder="Replace..."]'), " ");
    await click("Regular Expression");
    await click("Replace All");
    await shortcut("s");
    await saved(13, "a $x$ b");
    await click("Close (Escape)");

    await mode(true);
    await open(14, "v0");
    await input(source(), "held edit");
    await shortcut("s");
    await wait(async () => await call(14, "waiting") === "1", "held write");
    await input(source(), "v2");
    await shortcut("s");
    await call(14, "release");
    await saved(14, "v2");
    expect(prompt(), "", "overlapping saves");

    await open(15, "other");
    await input(source(), "mine");
    await call(14, "choose");
    await shortcut("s", true);
    await wait(() => prompt().includes("already open"), "open owner");
    expect(await read(14), "v2", "other owner retained");
    expect(dirty() && active(15), true, "Save As stays dirty");
    await button("OK");
    await call(16, "outside", "original");
    await call(16, "choose");
    await shortcut("s", true);
    await wait(() => prompt().includes("Replace Existing"), "overwrite confirmation");
    await call(16, "outside", "newer");
    await button("Replace");
    await wait(() => prompt().includes("disk changed"), "stale overwrite blocked");
    expect(await read(16), "newer", "changed destination retained");
    await button("OK");
    await call(17, "choose");
    await shortcut("s", true);
    await saved(17, "mine");
    expect(await read(15), "other", "old Save As source intact");

    await open(22, "first version");
    await input(source(), "held edit");
    await call(23, "choose");
    await shortcut("s", true);
    await wait(async () => await call(22, "waiting") === "1", "Save As in flight");
    await input(source(), "later edit");
    await call(22, "release");
    await wait(() => active(23) && dirty(), "new owner with newer edits");
    expect(await read(23), "held edit", "Save As wrote first version");
    expect(source().value, "later edit", "Save As kept new edit");
    if (prompt().includes("Save Interrupted")) await button("OK");
    await shortcut("s");
    await saved(23, "later edit");
    expect(await read(22), "first version", "Save As protected original");

    await open(24, "previous");
    await mode(false);
    q("#write").editor.chain().selectAll().deleteSelection().run();
    await open(25, "neighbor");
    await shortcut("w");
    await wait(() => active(24), "empty rich tab");
    expect(q("#write").editor.state.doc.textContent, "", "empty rendered buffer");
    expect(dirty(), true, "empty rendered buffer is dirty");
    await shortcut("s");
    await saved(24, "");

    const rich = "cat \\$x\\$ cat [name][id] cat $z$ ![alt](p.png) <!-- note -->\n\n[id]: /u 'title'";
    await open(26, rich);
    await shortcut("h");
    await input(q('[placeholder="Find..."]'), "cat");
    await input(q('[placeholder="Replace..."]'), "dog");
    await click("Replace All");
    await click("Close (Escape)");
    await shortcut("s");
    await saved(26, rich.replaceAll("cat", "dog"));
    await shortcut("w");
    await open(26);
    expect(q("#write a")?.title, "title", "mixed rich replacement reopened");

    // Text, a reference label and invisible metadata can all contain
    // the query. The spelling between the visible matches must survive.
    const mixed = "__cat__ ![cat][id] Cat     CAT $cat$ <!-- cat --> [cat][id]\n\n[id]: /doc 'cat'";
    const extended = "__cater__ ![cat][id] cater     cater $cat$ <!-- cat --> [cater][id]\n\n[id]: /doc 'cat'";
    await open(27, mixed);
    await shortcut("h");
    await input(q('[placeholder="Find..."]'), "cat");
    await input(q('[placeholder="Replace..."]'), "cater");
    await click("Replace All");
    await click("Close (Escape)");
    await shortcut("s");
    await saved(27, extended);
    await shortcut("w");
    await open(27);
    expect(q("#write a")?.title, "cat", "title excluded from Replace All");
    expect(q("#write a")?.textContent, "cater", "visible label replaced");
    expect(q("#write img")?.alt, "cat", "image metadata unchanged");

    // The first write of an empty file adds an LF without moving the
    // editor. Undo must recognize the exact acknowledged revision.
    await open(28, "");
    await mode(true);
    await input(source(), "first");
    await shortcut("s");
    await saved(28, "first\n");
    await mode(false);
    await append();
    expect(dirty(), true, "edited after first save");
    q("#write").editor.commands.undo();
    await wait(() => !dirty(), "undo to first save");
    expect(q("#write").editor.state.doc.textContent, "first", "restored first save");
    await shortcut("w");
    await open(28);
    await mode(true);
    expect(source().value, "first\n", "first save reopened");

    await open(18, samples[1]);
    await mode(false);
    const start = performance.now();
    await append();
    for (let i = 1; i <= 5; i++) {
      await pause(Math.max(0, start + i * 5200 - performance.now()));
      await call(18, "outside", samples[1]);
      await call(18, "refocus");
      expect(dirty(), true, "autosave did not run early");
    }
    await wait(() => !dirty(), "autosave despite unchanged events", 10000);
    const autosaveMs = Math.round(performance.now() - start);
    expect(autosaveMs >= 29950 && autosaveMs < 36000, true, "autosave deadline " + autosaveMs);
    await saved(18, samples[1] + "!");

    await open(19, "original");
    await append();
    await open(20, "foreground");
    await call(19, "outside", "outside");
    await shortcut("w", true);
    await button("Save All");
    await wait(() => prompt().includes("disk changed"), "background conflict");
    expect(await read(19), "outside", "Save All kept external version");
    expect(!!q('.markd-tab.dirty[title$="case19.md"]'), true, "Save All kept local draft");
    await button("OK");

    // A watcher decision cannot bless a newer version for queued writes.
    await open(21, "v0");
    await mode(true);
    await input(source(), "held edit");
    await shortcut("s");
    await wait(async () => await call(21, "waiting") === "1", "racing write");
    await input(source(), "my second edit");
    await shortcut("s");
    await externalChange(21, "external writer");
    await button("Keep Current");
    await call(21, "release");
    await wait(() => prompt().includes("disk changed"), "rapid conflict");
    await pause(300);
    expect(await read(21), "external writer", "rapid saves kept external version");
    expect(dirty(), true, "rapid saves still dirty");
    expect(source().value, "my second edit", "rapid saves retained latest edit");
    await button("OK");
    expect(prompt(), "", "single conflict notice");
    if (wsl) {
      await open(32, "before");
      await mode(true);
      await input(source(), "my draft");
      await call(32, "outside", "newer");
      await pause(300);
      if (prompt().includes("Keep Current")) await button("Keep Current");
      await shortcut("s");
      await wait(() => prompt().includes("disk changed"), "UNC version check without refocus");
      expect(await read(32), "newer", "UNC external change intact");
      expect(dirty(), true, "UNC draft protected");
      await button("OK");
      await open(45);
      await input(source(), "unsaved");
      await shortcut("s");
      await wait(() => prompt().includes("preserve WSL file permissions"), "unsupported mode");
      expect(await read(45), "keep", "special mode bytes");
      expect(dirty(), true, "unsupported mode retained draft");
      expect(source().value, "unsaved", "special mode draft");
      await button("OK");
    }
    // Run both directions without manually refocusing a row after a move.
    // The middle child and reference syntax must survive the real disk path.
    const a = '# A\n\n[cat](https://example.com "hover")\n\n## child\n\n* [X] keep';
    const b = '# B\n\n[cat][id]';
    const c = '# C\n\nbody C';
    const sections = (order) => order.join("\n\n") + '\n\n[id]: /doc "ref title"';
    await mode(false);
    await open(60, sections([a, b, c]));
    await press(q("#write"), "2", { altKey: true });
    const rows = () => Array.from(document.querySelectorAll(".markd-outline-item"));
    await wait(() => rows().length === 4, "all Outline rows");
    rows()[0].focus();
    for (const [key, index] of [["ArrowDown", 1], ["ArrowDown", 2], ["ArrowUp", 1]]) {
      document.activeElement.dispatchEvent(new KeyboardEvent("keydown", {
        key, altKey: true, bubbles: true, cancelable: true,
      }));
      await pause(80);
      expect(rows().indexOf(document.activeElement), index, "focus followed A");
      expect(document.activeElement.querySelector(".markd-outline-text")?.textContent, "A", "moved heading");
    }
    const moved = sections([b, a, c]);
    await shortcut("s");
    await saved(60, moved);
    await shortcut("w");
    await open(60);
    await mode(true);
    expect(source().value, moved, "reopened subtree, link and definition");

    // An unchecked splice makes "bar" part of the following Setext heading.
    await open(63, "# Root\r\nA\r\n---\r\nfoo\r\n## B\r\nbar");
    await mode(false);
    await wait(() => rows().length === 3, "Setext Outline");
    await press(rows()[2], "ArrowUp", { altKey: true });
    expect(document.activeElement === rows()[1], true, "focus moved with B");
    const reordered = JSON.stringify(q("#write").editor.getJSON());
    await shortcut("s");
    await saved(63, "# Root\r\n## B\r\nbar\r\n\r\nA\r\n---\r\nfoo");
    await shortcut("w");
    await open(63);
    expect(JSON.stringify(q("#write").editor.getJSON()), reordered, "Setext and paragraph after reopen");

    await mode(true);
    await open(64, "alpha");
    source().setSelectionRange(0, 5);
    await shortcut(" ");
    await press(q(".markd-command-input"), "Escape");
    await open(65, "BRAVO tail");
    source().setSelectionRange(10, 10);
    await shortcut("p", true);
    await input(q(".markd-command-input"), "insert snippet");
    await press(q(".markd-command-input"), "Enter");
    await input(q(".markd-command-input"), "h1");
    await press(q(".markd-command-input"), "Enter");
    await shortcut("s");
    await saved(65, "BRAVO tail# ");
    expect(await read(64), "alpha", "canceled snippet did not edit original file");
    await shortcut("w");
    await open(65);
    expect(source().value, "BRAVO tail# ", "snippet used the new tab's caret");

    for (const inSource of [false, true]) {
      const id = inSource ? 62 : 61;
      await open(id, "cat");
      await mode(inSource);
      const surface = source() ?? q("#write");
      for (const [key, shiftKey, selector] of [
        ["f", false, '[placeholder="Find..."]'], ["h", false, '[placeholder="Replace..."]'],
        ["p", true, ".markd-command-input"], ["e", true, ".markd-command-input"],
        [" ", false, ".markd-command-input"],
      ]) {
        await press(surface, key, { ctrlKey: true, shiftKey });
        await wait(() => q(selector), "open " + key);
        await press(q(selector), "Escape");
        expect(document.activeElement === surface, true, "restore editor focus after " + key);
      }
      if (inSource) await input(surface, "cat!");
      else await append();
      expect(dirty(), true, "edited before undo");
      for (const [key, keyCode] of [["z", 90], ["w", 87]]) {
        surface.dispatchEvent(new KeyboardEvent("keydown", {
          key, keyCode, ctrlKey: true, bubbles: true, cancelable: true,
        }));
      }
      await wait(() => !active(id) || prompt(), "undo and immediate close");
      expect(prompt(), "", "no unsaved prompt after undo to disk");
      expect(await read(id), "cat", "undo and close retained disk");
    }
    expect(errors.join(" / "), "", "WebView exceptions");
    return checks + " checks, autosave " + autosaveMs + " ms, " + navigator.userAgent;
  }

  addEventListener("DOMContentLoaded", () => {
    run().then(summary => call(0, "pass", summary)).catch(error =>
      call(0, "fail", JSON.stringify({
        message: String(error), stack: error.stack, modal: prompt(), errors,
        active: q(".markd-tab.active")?.title, source: source()?.value, dirty: dirty(),
      })));
  }, { once: true });
})();
