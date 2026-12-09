# Print and Export as PDF — Design

## Intent

Users want to get a markdown note out of md-reader as a shareable PDF, or onto paper.
Export as PDF is the main feature; Print comes along because it is cheap.

## Goals

- File menu: **Export as PDF…** and **Print…**. No keyboard shortcuts (⌘P stays Quick Open, like Obsidian).
- Output = the active document's rendered reader view (the focused pane, when split), including
  Mermaid diagrams and highlighted code.
- Paper look always: white page, dark text, light code/diagram colours, regardless of the app theme
  or dark mode. The user's reading font family (serif/sans) carries over.
- Export opens a small in-app panel first:
  - Orientation: Portrait / Landscape. Default Portrait.
  - Paper size: A4 / Letter. Default from system region (Letter for US locale, A4 otherwise).
  - Page numbers switch, on by default. Number only, bottom centre.
  - Export button, which opens the native save dialog (default name `<document name>.pdf`), then writes the file.
  - Nothing is remembered: defaults every time.
- Real page breaks; selectable text in the PDF.

## Non-goals

- Screen-style / themed PDF export (wanted for slide decks; next release, together with a slides authoring mode, which does not exist yet).
- Page numbers in Print (system dialog). Upgrade path: print the generated PDF instead.
- Headers, file name, date, margins control, custom paper sizes.
- Non-macOS platforms (app is macOS-scoped).
- Exporting multiple files / a folder.

## Anti-goals

- Rasterised (image) PDFs: blurry, non-selectable text.
- Dark pages in the PDF.
- App chrome (sidebar, tabs, toolbar, status bar) in the output.
- Missing diagrams because they had not been lazily rendered yet.

## Constraints

- WebKit ignores CSS `@page` margin boxes, so page numbers cannot come from CSS.
- macOS print engine's built-in header/footer prints title, path and date too, so it can't be used for numbers alone.
- Mermaid renders lazily via `IntersectionObserver` (`src/extensions/readerMermaid.ts`); all diagrams must be rendered before output.
- Menu actions flow through `menu-action` events (`src-tauri/src/menu.rs` to `src/core/menu/menuActions.ts`); new ids must be added on both sides.

## Approaches

1. **Native macOS print to file, then PDFKit stamping (chosen).** The WKWebView print operation
   (`NSPrintInfo` with `NSPrintJobSavingURL`, orientation, paper size, no panel) writes the PDF to the
   chosen path. If page numbers are on, PDFKit opens the file, draws the number on each page, and saves it.
   Uses `objc2` / `objc2-web-kit` / `objc2-app-kit` already in the dependency tree via Tauri; adds the
   `objc2-pdf-kit` binding. Selectable text, real pagination, scales to long docs. Trade-off: macOS-only native code.
2. **Paged.js in the webview.** CSS paged media polyfill provides page counters. Rejected: new ~100 KB
   dependency, slow on long notes, conflicts with lazy Mermaid rendering.
3. **jsPDF / html2canvas.** Rejected: rasterised output.

Print uses Tauri's `Webview::print()` with the same print CSS and no page numbers.

## Decided by the user

- Export as PDF required; Print included because it is cheap.
- No shortcuts; ⌘P untouched.
- Paper style, not screen style. Screen style is deferred to the next release.
- Orientation choice in Export; defaults every time.
- Page numbers only, with a switch to disable them.
- Approach 1.

## Calls made by the designer (check these)

- Both items live in the File menu, enabled only when a document is open.
- Paper size picker sits in the same panel and defaults from region.
- Split view prints/exports the focused pane only.
- Reading font family carries over to the paper style; colours and background don't.
- Default file name is `<document name>.pdf`, next to the source file's folder in the save dialog.
- Before output, all Mermaid diagrams in the document are rendered eagerly (bypassing lazy loading) and
  awaited, and they use the light Mermaid theme. Screen state is restored afterwards. Output never starts
  with diagrams still rendering.
- Export panel lives in core, alongside the settings panel, not as an extension.
- Cancelling the save dialog closes silently. Any failure (print, stamping, write) shows the existing error
  flash. The PDF is written to a temp file, stamped, then moved to the chosen path, so a failed export never
  leaves a half-done or unnumbered file and never overwrites an existing file with junk.
- If stamping fails, the export fails. It doesn't silently drop page numbers.

## Left to the builder

- Exact print stylesheet (`@media print` in `src/theme.css` or a print class), page margins, and
  `break-inside: avoid` rules for code blocks, tables, and diagrams.
- How Mermaid diagrams are forced to render, and how they're switched to a light theme for output.
- How the focused pane's reader is reached (ref via pane context or similar), keeping it out of extensions.
- Panel UI styling, following `src/core/settings/SettingsPanel.tsx`.
- Page number font/size/position details.
- Error surfacing (use the existing status/error flash).
- One runnable check under `tests/` (e.g. menu id wiring + print CSS hides chrome), following the existing `tests/*.mjs` pattern.
