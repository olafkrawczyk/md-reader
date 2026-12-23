export interface TextChange {
  readonly from: number;
  readonly to: number;
  readonly insert: string;
}

/** The single region that differs once common prefix and suffix are trimmed. */
function trimmedChange(a: string, b: string, offset: number): TextChange | null {
  if (a === b) {
    return null;
  }
  const shorter = Math.min(a.length, b.length);
  let start = 0;
  while (start < shorter && a[start] === b[start]) {
    start += 1;
  }
  let tail = 0;
  while (tail < shorter - start && a[a.length - 1 - tail] === b[b.length - 1 - tail]) {
    tail += 1;
  }
  return {
    from: offset + start,
    to: offset + a.length - tail,
    insert: b.slice(start, b.length - tail),
  };
}

interface Line {
  readonly text: string;
  readonly start: number;
}

/** Lines occurring exactly once, by text; repeated lines map to null. */
function uniqueLines(lines: readonly Line[]): Map<string, Line | null> {
  const seen = new Map<string, Line | null>();
  for (const line of lines) {
    seen.set(line.text, seen.has(line.text) ? null : line);
  }
  return seen;
}

function splitLines(text: string): readonly Line[] {
  let start = 0;
  return text.split("\n").map((line) => {
    const entry = { text: line, start };
    start += line.length + 1;
    return entry;
  });
}

interface Anchor {
  readonly a: Line;
  readonly b: Line;
  readonly previous: Anchor | null;
}

/** Longest run of shared unique lines in the same order in both texts. */
function anchors(a: string, b: string): readonly Anchor[] {
  const linesA = splitLines(a);
  const uniqueA = uniqueLines(linesA);
  const uniqueB = uniqueLines(splitLines(b));
  // Longest increasing subsequence over positions in b (patience sorting).
  const piles: Anchor[] = [];
  for (const line of linesA) {
    const match = uniqueB.get(line.text);
    if (!match || uniqueA.get(line.text) !== line) {
      continue;
    }
    let low = 0;
    let high = piles.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if ((piles[mid]?.b.start ?? 0) < match.start) {
        low = mid + 1;
      } else {
        high = mid;
      }
    }
    piles[low] = { a: line, b: match, previous: piles[low - 1] ?? null };
  }
  const chain: Anchor[] = [];
  for (let node = piles[piles.length - 1] ?? null; node !== null; node = node.previous) {
    chain.push(node);
  }
  return chain.reverse();
}

/**
 * Changes turning `a` into `b` that leave shared lines untouched, so a cursor
 * or undo step in an unchanged line keeps its place when edits land both
 * above and below it.
 *
 * ponytail: anchors only on lines unique in both texts. Between anchors each
 * gap is one replacement; use a real diff if repetitive files need finer.
 */
export function textChanges(a: string, b: string): readonly TextChange[] {
  const changes: TextChange[] = [];
  let atA = 0;
  let atB = 0;
  const pushGap = (endA: number, endB: number): void => {
    const change = trimmedChange(a.slice(atA, endA), b.slice(atB, endB), atA);
    if (change !== null) {
      changes.push(change);
    }
  };
  for (const anchor of anchors(a, b)) {
    pushGap(anchor.a.start, anchor.b.start);
    atA = anchor.a.start + anchor.a.text.length;
    atB = anchor.b.start + anchor.b.text.length;
  }
  pushGap(a.length, b.length);
  return changes;
}
