# Print and Export as PDF Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** File menu gets **Export as PDF…**, which writes a paper-style PDF of the active document with an orientation, paper-size and page-number panel, and **Print…**, which opens the system print dialog.

**Architecture:** Before output, the frontend gets the reader ready: it forces light appearance, renders every Mermaid diagram eagerly, and waits until they are done. Then it calls a Rust command. Export drives the WKWebView print operation to a temp file, adds page numbers with PDFKit, and moves the file into place. Print calls Tauri's `Webview::print()`. One `@media print` stylesheet hides the app chrome for both.

**Tech Stack:** Tauri 2.12 (wry 0.57), Rust `objc2` / `objc2-web-kit` / `objc2-app-kit` / `objc2-foundation` (already in the lock file) + `objc2-pdf-kit` (new binding, same version line), React 19, TypeScript, Playwright 1.54 tests (`tests/*.mjs`).

**Spec:** `docs/superpowers/specs/2026-12-09-print-and-pdf-export-design.md`

## Global Constraints

- macOS only. Non-macOS builds must still compile: gate the native code with `#[cfg(target_os = "macos")]`, and on other platforms the commands return `Err("unsupported platform")`.
- No keyboard shortcuts for either item. ⌘P stays Quick Open.
- Paper look always: white page, dark text, light code and diagram colours. The reading font family carries over.
- Panel defaults every time, with nothing persisted: Portrait; paper `letter` if the `navigator.language` region is `US` or `CA`, otherwise `a4`; page numbers on.
- Page number = number only, bottom centre.
- Default save name `<document basename without .md>.pdf`, with the save dialog starting in the document's folder.
- Cancelled save dialog: close silently. Any failure: `statusShown` with `tone: "error"` (existing `showError` pattern).
- Write to a temp file in the destination's directory, stamp it, then `std::fs::rename` it onto the chosen path. If anything fails, delete the temp file and leave the destination untouched.
- Stamping failure = export failure.
- No new npm dependencies.

## Review Focus

1. **Blank or one-page PDF from WKWebView.** Running `NSPrintOperation` from a WKWebView with `runOperation` often produces blank pages. Use `runOperationModalForWindow:delegate:didRunSelector:contextInfo:` on the main thread and wait for the callback. Test: Task 3, `export_writes_multi_page_pdf`, which checks page count > 1 for a long document.
2. **Edit-only layout (no reader mounted).** Export from the `edit` preset must still produce the rendered document, not the editor. Test: Task 4 `export from edit preset switches to read and restores`.
3. **App left in the wrong state after export.** If export fails or is cancelled, the user's dark appearance, preset and lazy-diagram mode must all be restored. Test: Task 4 `failure restores appearance and preset`.
4. **Overwriting an existing file.** If export fails, the existing destination file must be unchanged. Test: Task 3 `failed_stamp_leaves_destination_untouched`.
5. **Document with no diagrams or a broken diagram.** Settling must not hang on zero diagrams or on a Mermaid syntax error. Test: Task 2 `settles with zero diagrams` and `settles on error diagram`.

---

## File Map

- Modify `src/theme.css`: add the `@media print` block (Task 1).
- Modify `src/extensions/readerMermaid.ts`: eager mode and a settle promise (Task 2).
- Create `src-tauri/src/pdf.rs`: `export_pdf` and `print_document` commands, page stamping (Task 3).
- Modify `src-tauri/src/lib.rs`, `src-tauri/src/menu.rs`, `src-tauri/Cargo.toml`: wiring (Task 3).
- Create `src/core/export/ExportPdfPanel.tsx` and `src/core/export/exportFlow.ts`: panel and orchestration (Task 4).
- Modify `src/core/menu/menuActions.ts`, `src/core/state/appShellReducer.ts`, `src/App.tsx`: wiring (Task 4).
- Tests: `tests/print-css.mjs`, `tests/mermaid-eager.mjs`, Rust `#[cfg(test)]` in `pdf.rs`, `tests/pdf-export.mjs`.

---

### Task 1: Paper print stylesheet

**Files:**
- Modify: `src/theme.css` (append)
- Create: `tests/print-css.mjs`; add `"test:print": "node tests/print-css.mjs"` to `package.json`

**Interfaces:**
- Produces: under `@media print`, only `.mdr-pane[data-pane-id="reader"] .mdr-reader` is visible. The background is white, the text is dark, and the pane is not height-clipped or scrolling.

- [ ] **Step 1: Write the failing test.** Playwright harness copied from `tests/quick-open-ui.mjs` (vite on port 5240, Tauri stub, open one file in the `read` preset). Run `page.emulateMedia({ media: "print" })` with `data-appearance="dark"` on `<html>`, then check:
  - `.mdr-toolbar`, `.mdr-sidebar` (the sidebar pane), and the tab strip have computed `display === "none"`.
  - The `.mdr-reader` computed `background-color` is `rgb(255, 255, 255)` and its `color` has luminance < 0.3.
  - `.mdr-pane` computed `overflow` is `visible` and `height` is not clipped (`scrollHeight === clientHeight`).
  - `pre`, `table`, `figure` have `break-inside: avoid`.
  - The reader `font-family` equals the one computed in screen media.
- [ ] **Step 2: Run** `node tests/print-css.mjs`. Expected: FAIL on toolbar display.
- [ ] **Step 3: Implement** the `@media print` block. Hide everything except the reader pane, reset the colour variables to the light values (override the `[data-appearance="dark"]` values inside print), remove the fixed heights and overflow on `.mdr-app` and `.mdr-pane`, and drop the focus-mode dimming.
- [ ] **Step 4: Run** `node tests/print-css.mjs`. Expected: `print-css: all checks passed`.
- [ ] **Step 5: Commit** `feat: paper print stylesheet`

### Task 2: Eager Mermaid rendering with settle

**Files:**
- Modify: `src/extensions/readerMermaid.ts`
- Create: `tests/mermaid-eager.mjs`; add `"test:mermaid:eager"` script

**Interfaces:**
- Produces (exported from `readerMermaid.ts`):
  - `setEagerDiagrams(on: boolean): void`. While on, mounted readers queue every block at once (no `IntersectionObserver`). Turning it on re-runs the effect for any reader already mounted.
  - `diagramsSettled(): Promise<void>`. Resolves once no render is queued or in flight across all readers, and resolves immediately when none exist. It resolves on errors as well as successes.

- [ ] **Step 1: Write the failing test.** Playwright, port 5241, with a doc containing 6 Mermaid blocks separated by 300 lines of filler. In a fresh page:
  1. Call `setEagerDiagrams(true)` through `window.__mdrTest` (expose this only when `import.meta.env.DEV`), then `await diagramsSettled()`.
  2. Assert 6 `figure` elements with `svg` and no remaining `pre code.language-mermaid`.
  3. `settles with zero diagrams`: on a doc with no diagrams, it resolves within 200 ms.
  4. `settles on error diagram`: one block is `graph TD; A--`, and the promise resolves with the error caption present.
  5. `setEagerDiagrams(false)`: reopening the long doc renders only the visible blocks, so the existing lazy behaviour is unchanged.
- [ ] **Step 2: Run** `node tests/mermaid-eager.mjs`. Expected: FAIL, because `setEagerDiagrams` is undefined.
- [ ] **Step 3: Implement.** Add a module-level store for the eager flag, read through `useSyncExternalStore` in `useMermaidDiagrams` and added to both effect dependency lists. In `start()`, when eager, push all blocks to `queue` and drain. Keep a module-level in-flight counter (increment per queued block, decrement after `apply`/cancel) plus a list of waiters, which `diagramsSettled` resolves when the count reaches 0.
- [ ] **Step 4: Run** `node tests/mermaid-eager.mjs && node tests/mermaid-lazy.mjs`. Expected: both pass.
- [ ] **Step 5: Commit** `feat: eager mermaid render mode for export`

### Task 3: Native export and print commands

**Files:**
- Create: `src-tauri/src/pdf.rs`
- Modify: `src-tauri/src/lib.rs` (add `mod pdf;` and register the commands), `src-tauri/Cargo.toml`, `src-tauri/src/menu.rs`

**Interfaces:**
- Produces (Tauri commands, camelCase args from JS):
  - `export_pdf(webview: tauri::Webview, path: String, landscape: bool, paper: String /* "a4" | "letter" */, page_numbers: bool) -> Result<(), String>`
  - `print_document(webview: tauri::Webview) -> Result<(), String>`, which wraps `webview.print()`.
  - Internal: `fn stamp_page_numbers(src: &Path) -> Result<(), String>`. Draws `"{n}"` bottom centre on every page, 10 pt system font, mid-grey, 24 pt above the bottom edge.
- Produces (menu): ids `export-pdf` ("Export as PDF…") and `print` ("Print…"), with no accelerator. They go in the File menu after New Folder, behind a separator. Both are disabled at start. `set_document_menu_enabled(app, enabled: bool)` toggles them, with the same pattern as `set_workspace_menu_enabled`. Add both ids to the `on_menu_event` match.

- [ ] **Step 1: Write failing Rust tests** in `pdf.rs` `#[cfg(all(test, target_os = "macos"))]`:
  - `stamp_numbers_every_page`: build a 3-page `PDFDocument` from blank `PDFPage`s, write it to a temp dir, then call `stamp_page_numbers`. Reopening it gives page `i` whose `string()` contains `i+1` for i in 0..3.
  - `failed_stamp_leaves_destination_untouched`: the destination already holds the bytes `b"old"`, and `finish_export(tmp_with_garbage_bytes, dest, true)` returns `Err`, after which dest still reads `b"old"` and the tmp file is gone.
  - `paper_size_points`: `paper_size("a4", false) == (595.0, 842.0)`, `paper_size("letter", true) == (792.0, 612.0)`, and `paper_size("x", false)` is `Err`.
- [ ] **Step 2: Run** `cd src-tauri && cargo test pdf`. Expected: compile FAIL.
- [ ] **Step 3: Implement.**
  - `fn paper_size(paper: &str, landscape: bool) -> Result<(f64, f64), String>`
  - `fn finish_export(tmp: &Path, dest: &Path, page_numbers: bool) -> Result<(), String>`, which stamps if needed, then renames, and removes `tmp` on any error.
  - `export_pdf` validates `paper` and checks that `path` is absolute and ends in `.pdf`. The temp file is `<dest dir>/.<name>.mdr-tmp.pdf`. Inside `webview.with_webview(...)` on the main thread:
    1. Cast `inner()` to `WKWebView` and build an `NSPrintInfo` copy with the paper size, orientation, 36 pt margins, `NSPrintJobDisposition = NSPrintSaveJob` and `NSPrintJobSavingURL = tmp`.
    2. Call `printOperationWithPrintInfo`, then `setShowsPrintPanel(false)` and `setShowsProgressPanel(false)`.
    3. Run it with `runOperationModalForWindow` on the webview's window, completing a `std::sync::mpsc` channel from the delegate callback.
    4. Await the channel on the command's async thread, then call `finish_export`.
  - Add `objc2-pdf-kit` (features `PDFDocument`, `PDFPage`, `PDFAnnotation` or the drawing path chosen), plus the needed `objc2-web-kit` / `objc2-app-kit` features, all under `[target.'cfg(target_os = "macos")'.dependencies]`.
- [ ] **Step 4: Run** `cargo test pdf && cargo clippy -- -D warnings`. Expected: pass.
- [ ] **Step 5: Manual check `export_writes_multi_page_pdf`:** `npm run tauri dev`, open `docs/demo/Welcome.md` plus a 400-line doc, and call `invoke("export_pdf", {...})` from devtools. Expected:
  - multi-page PDF, text selectable;
  - page numbers present;
  - landscape works.

  Write the result in the commit body.
- [ ] **Step 6: Commit** `feat: native PDF export and print commands`

### Task 4: Export panel, flow, and menu wiring

**Files:**
- Create: `src/core/export/exportFlow.ts`, `src/core/export/ExportPdfPanel.tsx`
- Modify: `src/core/menu/menuActions.ts` (add `"export-pdf"`, `"print"` to `menuActionIds`), `src/core/state/appShellReducer.ts` (`exportOpen` + `exportOpened` / `exportClosed`), `src/App.tsx` (register both actions; render the panel; call `invoke("set_document_menu_enabled", { enabled: activeDocument !== null })`), `tests/menu-actions.mjs` (dispatch checks for the two ids)
- Create: `tests/pdf-export.mjs`; add `"test:pdf"` script

**Interfaces:**
- Consumes: `setEagerDiagrams`, `diagramsSettled` (Task 2); `setAppearanceMode`, `appearanceMode` (`src/core/theme/appearance.ts`); `api.layout.activePresetId` / `setPreset`; `save` from `@tauri-apps/plugin-dialog`; Task 3 commands.
- Produces:
  - `defaultPaper(language: string): "a4" | "letter"`
  - `pdfFileName(docPath: string): string`
  - `withPaperView<T>(api, run: () => Promise<T>): Promise<T>`. It switches to the `read` preset if no `.mdr-reader` is mounted, sets appearance `"light"`, turns eager on, awaits `diagramsSettled()` plus two animation frames, runs `run`, and in a `finally` restores the preset, appearance mode and eager flag.
  - `exportPdf(api, opts: { landscape: boolean; paper: "a4" | "letter"; pageNumbers: boolean }): Promise<"saved" | "cancelled">`. This opens the save dialog **before** `withPaperView`, so a cancel touches nothing.
  - `printDocument(api): Promise<void>`
  - `ExportPdfPanel({ api, open, onClose })`. A `ModalSheet` titled "Export as PDF" with:
    - Orientation segmented control (Portrait/Landscape)
    - Paper choice (A4/Letter)
    - "Page numbers" switch
    - Export button, which closes the panel, runs `exportPdf`, and on `"saved"` flashes the `Exported <name>` ok status.

    State is reset to the defaults on every open.

- [ ] **Step 1: Write failing tests** in `tests/pdf-export.mjs` (port 5242; the Tauri stub records `invoke` calls; `plugin:dialog|save` is stubbed to return a path or `null`):
  - `defaults`: `defaultPaper("en-US") === "letter"`, `defaultPaper("pl-PL") === "a4"`, `defaultPaper("en") === "a4"`; `pdfFileName("/a/b/Notes.md") === "Notes.pdf"`.
  - `panel opens from menu with defaults`: emit `menu-action` `export-pdf`, then Portrait is selected, the paper matches the locale, and the switch is on. Change everything, close, reopen, and the defaults are back.
  - `export invokes command`: choose Landscape and switch numbers off, then Export. `export_pdf` is called with `{ path, landscape: true, paper, pageNumbers: false }`, and the save dialog `defaultPath` ends in `/Notes.pdf`.
  - `cancel is silent`: the dialog returns `null`, `export_pdf` is never invoked, no status is shown, and appearance and preset are unchanged.
  - `failure restores appearance and preset`: dark mode in the `split` preset, and `export_pdf` rejects with `"boom"`. Expect an error status containing `boom`, `data-appearance="dark"`, and the preset is still `split`.
  - `export from edit preset switches to read and restores`: with the `edit` preset, a `.mdr-reader` exists while `export_pdf` is being called (check inside the stub), and afterwards the preset is `edit`.
  - `print`: emit `print`, then `print_document` is invoked after the diagrams settle, and the appearance is restored afterwards.
- [ ] **Step 2: Run** `node tests/pdf-export.mjs && node tests/menu-actions.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement** the files above. Panel styling reuses the existing `.mdr-setting-row` and controls from `src/core/ui/controls.tsx`.
- [ ] **Step 4: Run** `npm run typecheck && npm run lint && node tests/pdf-export.mjs && node tests/menu-actions.mjs && node tests/webkit-apis.mjs`. Expected: all pass.
- [ ] **Step 5: Manual check:** `npm run tauri dev`, dark mode, split view, a doc with Mermaid and code. Run File ▸ Export as PDF… (Landscape, A4) and check:
  - light pages with diagrams and highlighted code;
  - page numbers present;
  - app back in dark split view.

  Then File ▸ Print… and check that the system dialog's preview is paper-style.
- [ ] **Step 6: Commit** `feat: Export as PDF panel and Print menu items`
