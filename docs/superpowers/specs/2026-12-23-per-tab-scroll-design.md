# Per-tab scroll and cursor

## Intent

Switching between many open tabs must not lose your place. Each tab returns to
the exact pixel offset it was left at, and in the editor to the same cursor.

Today the reader shares one scroll container (`.mdr-pane`) across all tabs, so
offsets leak between them. The editor destroys and recreates its CodeMirror
view on every switch, so scroll, cursor, selection and undo history are lost.

## Goals

- Reader: exact `scrollTop` restored per tab.
- Editor: exact `scrollTop`, cursor and selection restored per tab. Undo
  history comes with the same saved state.
- Reader and editor positions are independent; split view restores both, and
  switching between reading and editing layouts keeps them.
- A newly opened file starts at the top.

## Non-goals

- Clickable file links (dropped from this work).
- Remembering positions after a tab is closed or the app quits.
- Syncing reader scroll to editor scroll.

## Behavior

- An explicit jump (heading, search result, backlink) beats the saved position.
- Renaming or moving a file keeps its position.
- Closing a tab, or replacing a preview tab, forgets its position.
- Late images, diagrams and highlighting can leave the page temporarily too
  short for the saved offset. The reader reapplies the same pixel offset as
  the content grows, and stops at the first user scroll, key press or jump.
- If the file changed while its tab was in the background, the editor applies
  only the changed region, so the cursor stays with its surrounding text.

## Approaches

1. **Pixel offset plus saved editor state (chosen).** Exact and small. If the
   window or font size changed in between, the same pixel offset can show
   different text.
2. **Anchor to the top visible paragraph.** Survives resizing, but is not
   pixel-exact. Rejected: exact position is wanted.
3. **Keep every tab's panes mounted.** Memory grows per tab, and find, outline
   and focus mode assume one live document. Rejected: far larger change.

## Constraints for the builder

- Key saved state by `Document` instance (it survives renames). Drop it on
  close. Closing the active tab removes it from the tab list before the panes
  switch, so pane cleanup must not save state for a tab no longer open.
- Reader: record the offset on scroll. By effect cleanup the DOM already holds
  the next document. Do not record while a restore is still settling. Restore
  before paint to avoid a flash.
- Editor: save the CodeMirror `EditorState` and `scrollSnapshot()` (a raw
  `scrollTop` misses in a fresh view, which estimates unseen heights). On restore,
  reconfigure it with fresh extensions: the old ones close over refs of a
  possibly unmounted pane.
- No new dependencies.

## Check

One Playwright harness in `tests/`, matching the existing ones: several tabs
at different offsets, switched repeatedly; cursor and undo after a switch;
late-loading image; close and reopen starts at top; heading jump wins.
