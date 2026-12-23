# Per-tab Scroll and Cursor Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every open tab returns to its exact reader offset, editor scroll, cursor and undo history after switching tabs.

**Architecture:** A small module holds per-`Document` view state in a `WeakMap`; the tab store drops an entry when its tab goes away. The reader records `scrollTop` on scroll and restores it in a layout effect. The editor saves its CodeMirror state on teardown and rebuilds from it.

**Tech Stack:** React, CodeMirror 6, TypeScript, Playwright harnesses run with plain `node`.

**Spec:** `docs/superpowers/specs/2026-12-23-per-tab-scroll-design.md`

## Global Constraints

- No new dependencies.
- Reader and editor positions are independent.
- State lives for the session only and is dropped when the tab closes or a preview tab is replaced.
- A newly opened file starts at the top.
- An explicit jump beats the saved position.
- Work on a feature branch, not `main`.

## Review Focus

- CRLF file: `document.text` keeps `\r\n` but CodeMirror's text uses `\n`. A plain switch must not register as an external change or dirty the file. (Task 2)
- Leaving edit mode and coming back: the pane unmounts, so the restored state must use the new pane's refs. Typing must still update the document exactly once. (Task 2)
- Tab closed while active, then reopened: starts at top; teardown must not re-save it. (Tasks 1, 2)
- Switching to a shorter document: its clamped `scrollTop` must not overwrite the longer document's offset. (Task 1)
- User scrolls while images are still loading: the page must not snap back. (Task 1)

## Files

- Create `src/core/tabs/viewPositions.ts`: per-document view state.
- Create `tests/tab-scroll.mjs`: Playwright harness for both tasks.
- Modify `src/core/tabs/tabStore.ts`: drop state on tab removal.
- Modify `src/extensions/reader.tsx`, `src/extensions/editor.tsx`: save and restore.
- Modify `package.json`: `"test:tabscroll": "node tests/tab-scroll.mjs"`.

---

### Task 1: Reader offset per tab

**Files:** Create `src/core/tabs/viewPositions.ts`, `tests/tab-scroll.mjs`. Modify `src/core/tabs/tabStore.ts`, `src/extensions/reader.tsx`, `package.json`.

**Interfaces:**
- Produces, in `viewPositions.ts`:

```ts
export interface SavedEditor {
  readonly state: EditorState;            // type-only import
  readonly scroll: StateEffect<unknown>;  // EditorView.scrollSnapshot()
  readonly text: string;                  // document.text when saved
}
export interface ViewPosition {
  readerTop?: number;
  editor?: SavedEditor;
}
/** Returns the document's entry, creating an empty one. */
export function viewPosition(document: Document): ViewPosition;
export function dropViewPosition(document: Document): void;
```

- [ ] **Step 1: Write the harness and failing reader checks**

Copy the server, Tauri stub and `check`/`assert` structure from `tests/content-reload.mjs` (it can emit `workspace-fs-changed`). Use port `5243`. Seed `a.md`, `b.md`, `c.md` with 200 paragraphs each, `short.md` with one line, and `heading.md` containing `[[a#Target]]`, where `a.md` has `## Target` near its end. Open files as permanent tabs by double-clicking explorer rows. Helpers: `paneTop()` and `setPaneTop(n)` act on `.mdr-pane[data-pane-id="reader"]`; `setPaneTop` waits two animation frames so the scroll event is delivered.

Checks and assertions:

- `reader keeps exact offset across tabs`: set a=1200, b=300, c=2500; visit a, b, c, a twice; each `paneTop()` equals its value exactly.
- `new file starts at top`: with a at 1200, open an unopened file; `paneTop() === 0`.
- `short document does not clobber`: a=1200, visit short, return; `paneTop() === 1200`.
- `closed tab forgets`: a=1200, close a, reopen; `paneTop() === 0`.
- `late growth keeps offset`: on b at 300, hide all but the first 3 paragraphs of a through an injected stylesheet rule on `.mdr-reader > p:nth-of-type(n+4)`, switch to a (saved 1200), remove the rule; `paneTop()` becomes 1200.
- `user scroll wins over late growth`: same setup, but `page.mouse.wheel(0, -50)` over the reader before removing the rule; `paneTop() !== 1200`.
- `jump beats saved offset`: a=1200, click the wikilink in `heading.md`; the `Target` heading's top ends within the visible pane.

- [ ] **Step 2: Run `npm run test:tabscroll`**

Expected: FAIL at `reader keeps exact offset across tabs`.

- [ ] **Step 3: Implement `viewPositions.ts` and drop on close**

Module-level `WeakMap<Document, ViewPosition>`. In `tabStore.ts`, call `dropViewPosition(document)` beside the existing `autosave.forget(document)` in both `#removeTab` and `#dropTabSilent`.

- [ ] **Step 4: Implement restore and record in `ReaderPane`**

One `useLayoutEffect` keyed on `[document, html]`, placed before the other DOM effects. The pane is `container.closest(".mdr-pane")`.

- Restore only when the document or container differs from the last restored one (keep both in a ref), never on a plain text change. Set `pane.scrollTop = viewPosition(document).readerTop ?? 0`.
- If the resulting `scrollTop` is not the target, or content is still loading, stay in a settling state: a `ResizeObserver` on the container reapplies the target on each size change. Always enter settling when the target is above 0, since later images can shift the page even when the first restore fits.
- Settling ends on `wheel`, `pointerdown`, `touchstart` or `keydown` (window, capture), when `scrollToHeading` runs, or when focus mode toggles. Expose the cancel function through a ref for the last two.
- A passive scroll listener writes `readerTop = pane.scrollTop`, except while settling.
- Settling must survive an `html` change for the same document. Cleanup on document change or unmount removes the observer and listeners. Do not save in cleanup: the DOM already holds the next document.

- [ ] **Step 5: Verify**

Run: `npm run test:tabscroll && npm run test:focus && npm run test:outline && npm run test:wikilinks && npm run typecheck && npm run lint`
Expected: all pass.

- [ ] **Step 6: Commit**

`git commit -m "fix: remember reader scroll per tab"` with the five files from this task.

---

### Task 2: Editor scroll, cursor and undo per tab

**Files:** Modify `src/extensions/editor.tsx`, `tests/tab-scroll.mjs`.

**Interfaces:**
- Consumes: `viewPosition(document)` and `SavedEditor` from Task 1; `tabs.paths` from `tabStore`.

- [ ] **Step 1: Write failing editor checks**

Enter edit mode with `Meta+e`. Read the cursor by typing a marker and checking the stored text after save, or from the `.cm-cursor` position; do not add test hooks to the app.

- `editor keeps scroll and cursor`: in a, click into a line around paragraph 100, record `.cm-scroller` `scrollTop`, the first visible line's text and its pixel top. Visit b and c, return. The same line has the same pixel top (within 1px). Type `MARK`: it lands at the original cursor, and the view does not jump.
- `undo survives a switch`: type `XYZ` in a, visit b, return, press `Meta+z`; `XYZ` is gone.
- `editor position survives reading mode`: `Meta+e` twice; same line and cursor. Type `Q`: the text gains exactly one `Q`.
- `background change keeps cursor`: cursor in paragraph 100 of clean a, switch to b, change a on disk by prepending a line and emit `workspace-fs-changed`, return, type `MARK`; it lands in paragraph 100 at the same column, and `Meta+z` twice does not remove the prepended line.
- `CRLF file stays clean`: open a `\r\n` file, switch away and back; no `.mdr-tab-dirty` on its tab.
- `closed tab forgets editor position`: scroll a, close it, reopen; `.cm-scroller` `scrollTop === 0`.
- `split view restores both`: `Alt+Meta+e`; set different reader and editor offsets in a, visit b, return; both match.

- [ ] **Step 2: Run `npm run test:tabscroll`**

Expected: reader checks pass; FAIL at `editor keeps scroll and cursor`.

- [ ] **Step 3: Implement save and restore in `useCodeMirror`**

Change the lifecycle `useEffect` to `useLayoutEffect`, so teardown runs while the view is still attached (a detached scroller reads 0) and restore happens before paint.

Save, in cleanup before `view.destroy()`, only when `tabs.paths.includes(document.path)`:
`viewPosition(document).editor = { state: view.state, scroll: view.scrollSnapshot(), text: document.text }`.

Restore, when an entry exists: move the extension list into a local `extensions` constant, then build the state with

```ts
const changes = saved.text === document.text
  ? undefined
  : minimalChange(saved.state.doc.toString(), document.text.replace(/\r\n?/g, "\n"));
const tr = saved.state.update({
  changes,
  effects: [StateEffect.reconfigure.of(extensions), setFindQuery.of(null)],
  annotations: [Transaction.remote.of(true), Transaction.addToHistory.of(false)],
});
// state: tr.state, scrollTo: saved.scroll.map(tr.changes)
```

`reconfigure` keeps history and selection but replaces listeners bound to an unmounted pane. Clearing the find query keeps today's behavior. `setFindQuery` must be widened to `SearchQuery | null`. Use `scrollSnapshot`, not a raw `scrollTop`: a fresh view only estimates the height of unseen wrapped lines, so a raw number lands on different text.

Add `function minimalChange(from: string, to: string): { from: number; to: number; insert: string }`: trim the common prefix, then the common suffix without overlapping the prefix.

- [ ] **Step 4: Verify**

Run: `npm run test:tabscroll && npm run test:editor && npm run test:safety && npm run test:ticks && npm run test:mermaid:editor && node tests/content-reload.mjs && npm run typecheck && npm run lint`
Expected: all pass.

- [ ] **Step 5: Commit**

`git commit -m "fix: remember editor scroll, cursor and undo per tab"` with both files.
