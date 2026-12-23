import type { EditorState, StateEffect } from "@codemirror/state";
import type { Document } from "../workspace/document";

export interface SavedEditor {
  readonly state: EditorState;
  /** `EditorView.scrollSnapshot()`, valid for `state`'s document. */
  readonly scroll: StateEffect<unknown>;
  /** `document.text` when saved; a mismatch means it changed in background. */
  readonly text: string;
}

export interface ViewPosition {
  readerTop?: number;
  editor?: SavedEditor;
}

/**
 * Where each open document was left, per pane kind. Keyed by the document
 * instance, which survives renames; the tab store drops the entry on close.
 */
const positions = new WeakMap<Document, ViewPosition>();

/** Returns the document's entry, creating an empty one. */
export function viewPosition(document: Document): ViewPosition {
  let position = positions.get(document);
  if (position === undefined) {
    position = {};
    positions.set(document, position);
  }
  return position;
}

export function dropViewPosition(document: Document): void {
  positions.delete(document);
}
