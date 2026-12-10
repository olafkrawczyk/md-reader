// Reader post-paint mermaid pass (design D2). The reader's html is rewritten
// wholesale on every document change, wiping earlier swaps, so the pass has
// two halves: a layout-effect half that re-applies everything the render
// cache already knows before the browser paints (no flicker while typing in
// Split View), and an effect half that renders the rest lazily — near the
// viewport, one diagram at a time, debounced while editing.
import { useEffect, useLayoutEffect, useRef, useSyncExternalStore } from "react";
import type { RefObject } from "react";
import { effectiveAppearance, subscribeAppearance } from "../core/theme/appearance";
import type { Appearance, MermaidResult, RenderMermaid } from "./markdownContract";
import { isMermaidInfo } from "./mermaidSyntax";

const EDIT_DEBOUNCE_MS = 300;
const CAPTION_CLASS = "mdr-mermaid-error";

/** A mermaid block still waiting on its render: the plain `<pre>`, or a figure (stale / other appearance). */
interface Block {
  readonly element: Element;
  readonly source: string;
  readonly index: number;
}

// A swapped-in figure no longer carries its source text; remember it so an
// appearance switch (same html, no fresh <pre>) can re-render in place.
const figureSources = new WeakMap<Element, string>();
let instance = 0;

// Export needs every diagram of a long document rendered at once, plus a way
// to wait for the last one. Both live at module level; the readers subscribe.
//
// Settling is a handshake, not a timeout: `epoch` counts the eager/appearance
// changes a reader has to react to, every mounted reader reports the epoch its
// last effect pass queued blocks for, and settle needs all readers caught up
// *and* an empty render counter. No frame counting, so a caller can flip eager
// and await in the same task however long React takes to flush.
let eager = false;
let epoch = 0;
const epochListeners = new Set<() => void>();
/** One entry per mounted reader; `seen` is the epoch its effect last processed. */
const readers = new Set<{ seen: number }>();
let inFlight = 0;
const waiters: Array<() => void> = [];

function bumpEpoch(): void {
  epoch += 1;
  for (const listener of [...epochListeners]) listener();
}

/** While on, mounted readers queue every block at once instead of observing the viewport. */
export function setEagerDiagrams(on: boolean): void {
  if (eager === on) return;
  eager = on;
  bumpEpoch();
}

// An appearance switch re-renders every diagram, so it is an epoch too.
subscribeAppearance(bumpEpoch);

function subscribeEpoch(listener: () => void): () => void {
  epochListeners.add(listener);
  return () => {
    epochListeners.delete(listener);
  };
}

export function eagerDiagrams(): boolean {
  return eager;
}

function currentEpoch(): number {
  return epoch;
}

function isSettled(): boolean {
  if (inFlight !== 0) return false;
  for (const reader of readers) {
    if (reader.seen !== epoch) return false;
  }
  return true;
}

function notifySettled(): void {
  if (isSettled()) {
    for (const waiter of waiters.splice(0)) waiter();
  }
}

function renderDone(count: number): void {
  inFlight = Math.max(0, inFlight - count);
  notifySettled();
}

/** Resolves once every reader has reacted to the current state and no render is queued or in flight. */
export function diagramsSettled(): Promise<void> {
  if (isSettled()) return Promise.resolve();
  return new Promise<void>((resolve) => waiters.push(resolve));
}

export function isMermaidCode(code: Element): boolean {
  return isMermaidInfo(/language-(\S+)/.exec(code.className)?.[1] ?? "");
}

function collectBlocks(container: HTMLElement): Block[] {
  const blocks: Block[] = [];
  const candidates = container.querySelectorAll("pre > code[class*='language-'], figure.mdr-mermaid");
  for (const el of candidates) {
    if (el.tagName === "FIGURE") {
      blocks.push({ element: el, source: figureSources.get(el) ?? "", index: blocks.length });
    } else if (isMermaidCode(el) && el.parentElement !== null) {
      blocks.push({ element: el.parentElement, source: el.textContent ?? "", index: blocks.length });
    }
  }
  return blocks;
}

/**
 * The service caches one svg per source, so duplicate diagrams would share
 * element ids (and the svg's id-scoped <style>). Every placed copy gets its
 * own id; all references inside the markup are renamed with it.
 */
function uniqueSvg(svg: string): string {
  const id = /^<svg[^>]*?\sid="([^"]+)"/.exec(svg)?.[1];
  return id === undefined ? svg : svg.split(id).join(`${id}-${instance++}`);
}

function setCaption(host: Element, inside: boolean, message: string): void {
  const caption = window.document.createElement("figcaption");
  caption.className = CAPTION_CLASS;
  caption.textContent = `Mermaid: ${message}`;
  if (inside) {
    host.querySelector(`.${CAPTION_CLASS}`)?.remove();
    host.append(caption);
  } else {
    clearCaption(host);
    host.after(caption);
  }
}

function clearCaption(pre: Element): void {
  if (pre.nextElementSibling?.classList.contains(CAPTION_CLASS) === true) {
    pre.nextElementSibling.remove();
  }
}

/** Replaces `target` with a figure holding `svg`; copies the anchors focus mode and line jumps rely on. */
function placeFigure(target: Element, source: string, svg: string, stale: boolean): Element {
  const template = window.document.createElement("template");
  template.innerHTML = `<figure class="mdr-mermaid">${uniqueSvg(svg)}</figure>`;
  const figure = template.content.firstElementChild;
  if (figure === null) {
    return target;
  }
  for (const name of ["data-line", "data-focus-unit"]) {
    const value = target.getAttribute(name);
    if (value !== null) figure.setAttribute(name, value);
  }
  if (target.classList.contains("is-focused")) figure.classList.add("is-focused");
  if (stale) figure.setAttribute("data-stale", "");
  if (target.tagName === "PRE") clearCaption(target);
  figureSources.set(figure, source);
  target.replaceWith(figure);
  return figure;
}

export function useMermaidDiagrams(
  containerRef: RefObject<HTMLDivElement | null>,
  html: string | null,
  path: string | null,
  renderMermaid: RenderMermaid | null,
): void {
  const appearance = useSyncExternalStore(subscribeAppearance, effectiveAppearance);
  const eagerMode = useSyncExternalStore(subscribeEpoch, eagerDiagrams);
  // Depending on the epoch (not just the flag) re-runs the pass even when a
  // change leaves `appearance` and `eagerMode` equal, so `seen` always catches
  // up and settle cannot wait forever.
  const epochNow = useSyncExternalStore(subscribeEpoch, currentEpoch);
  const self = useRef<{ seen: number }>({ seen: -1 });

  useEffect(() => {
    const entry = self.current;
    readers.add(entry);
    return () => {
      readers.delete(entry);
      notifySettled();
    };
  }, []);
  // Last good svg per block index, for the stale render while an edit is broken.
  // ponytail: keyed by position, so inserting a diagram above another can
  // briefly show a neighbour's stale render until the new one lands.
  const lastGood = useRef(new Map<number, string>());
  const previous = useRef<{ html: string | null; path: string | null; appearance: Appearance }>({
    html: null,
    path: null,
    appearance,
  });
  const pending = useRef<{ blocks: Block[]; edit: boolean }>({ blocks: [], edit: false });

  const apply = (block: Block, result: MermaidResult): void => {
    if ("svg" in result) {
      lastGood.current.set(block.index, result.svg);
      placeFigure(block.element, block.source, result.svg, false);
      return;
    }
    const good = lastGood.current.get(block.index);
    if (block.element.tagName === "PRE" && good !== undefined) {
      setCaption(placeFigure(block.element, block.source, good, true), true, result.error);
    } else if (block.element.tagName === "FIGURE") {
      block.element.setAttribute("data-stale", "");
      setCaption(block.element, true, result.error);
    } else {
      setCaption(block.element, false, result.error);
    }
  };

  useLayoutEffect(() => {
    const container = containerRef.current;
    const prev = previous.current;
    const edit = prev.path === path && prev.html !== null && prev.html !== html;
    if (prev.path !== path || prev.appearance !== appearance) {
      lastGood.current.clear();
    }
    previous.current = { html, path, appearance };
    pending.current = { blocks: [], edit };
    if (container === null || html === null || renderMermaid === null) {
      return;
    }
    for (const block of collectBlocks(container)) {
      const hit = renderMermaid.peek(block.source, appearance);
      if (hit !== null) {
        apply(block, hit);
        continue;
      }
      // An edited diagram keeps its previous render, dimmed, until the new one lands.
      const good = lastGood.current.get(block.index);
      const element =
        edit && good !== undefined && block.element.tagName === "PRE"
          ? placeFigure(block.element, block.source, good, true)
          : block.element;
      pending.current.blocks.push({ ...block, element });
    }
    // apply closes over refs only; re-running per html/appearance is the point.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [html, renderMermaid, appearance, epochNow]);

  useEffect(() => {
    const container = containerRef.current;
    const { blocks, edit } = pending.current;
    // Recorded once this pass has queued everything the current epoch asks for
    // (including the nothing-to-do case), which is what settle hands shake on.
    const seen = (): void => {
      self.current.seen = epochNow;
      notifySettled();
    };
    if (container === null || renderMermaid === null || blocks.length === 0) {
      seen();
      return;
    }
    let cancelled = false;
    let observer: IntersectionObserver | null = null;
    const queue: Block[] = [];
    let draining = false;
    // Renders this effect owes the settle counter; cleanup pays off the rest.
    let owed = 0;

    const enqueue = (block: Block): void => {
      queue.push(block);
      owed += 1;
      inFlight += 1;
    };

    const drain = async (): Promise<void> => {
      if (draining) return;
      draining = true;
      try {
        for (let block = queue.shift(); block !== undefined; block = queue.shift()) {
          const result = await renderMermaid
            .render(block.source, appearance)
            .catch((error: unknown) => ({ error: String(error) }));
          if (cancelled) {
            // Cleanup already paid `owed` for the whole remaining queue.
            draining = false;
            return;
          }
          try {
            if (block.element.isConnected) apply(block, result);
          } finally {
            owed -= 1;
            renderDone(1);
          }
        }
        draining = false;
      } finally {
        // A throw out of apply must not strand the rest of the queue's counts.
        if (draining) {
          const stranded = queue.length;
          queue.length = 0;
          owed -= stranded;
          renderDone(stranded);
          draining = false;
        }
      }
    };

    const start = (): void => {
      if (eagerMode) {
        for (const block of blocks) enqueue(block);
        void drain();
        return;
      }
      const byElement = new Map(blocks.map((b) => [b.element, b]));
      observer = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            const block = byElement.get(entry.target);
            if (!entry.isIntersecting || block === undefined) continue;
            observer?.unobserve(entry.target);
            enqueue(block);
          }
          void drain();
        },
        { root: container.closest(".mdr-pane"), rootMargin: "100% 0px" },
      );
      for (const block of blocks) observer.observe(block.element);
    };

    // Eager starts synchronously: the export awaits the counter, so its renders
    // must be counted before it looks.
    let timer = 0;
    if (eagerMode) {
      start();
    } else {
      timer = window.setTimeout(start, edit ? EDIT_DEBOUNCE_MS : 0);
    }
    seen();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      observer?.disconnect();
      renderDone(owed);
      owed = 0;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [html, renderMermaid, appearance, epochNow]);
}
