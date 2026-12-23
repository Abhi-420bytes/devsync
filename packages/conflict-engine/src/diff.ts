/**
 * Line diff for conflict detection and line counts. Only ranges and counts leave this module, never text.
 * Common prefix and suffix are trimmed first; the differing middle gets an exact LCS when it is small enough,
 * otherwise it is reported as one replaced block (counts stay correct as upper bounds).
 */

/** A changed block: `a`/`al` are the first line and length in the old text, `b`/`bl` in the new one (1-based; length 0 = pure insert/delete). */
export interface Hunk {
  a: number;
  al: number;
  b: number;
  bl: number;
}

export interface LineDiff {
  added: number;
  removed: number;
  hunks: Hunk[];
}

const MAX_CELLS = 2_000_000;
const MAX_HUNKS = 200;

export function splitLines(t: string | null): string[] {
  return t === null || t === '' ? [] : (t.endsWith('\n') ? t.slice(0, -1) : t).split('\n');
}

export function diffLines(before: string | null, after: string | null): LineDiff {
  const a = splitLines(before);
  const b = splitLines(after);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const x = a.slice(start, endA);
  const y = b.slice(start, endB);
  if (x.length === 0 && y.length === 0) return { added: 0, removed: 0, hunks: [] };
  const block = (): LineDiff => ({ added: y.length, removed: x.length, hunks: [{ a: start + 1, al: x.length, b: start + 1, bl: y.length }] });
  if (x.length === 0 || y.length === 0 || x.length * y.length > MAX_CELLS) return block();

  // LCS table over the middle (Uint16 suffices: values ≤ min(|x|,|y|) ≤ √MAX_CELLS).
  const w = y.length + 1;
  const t = new Uint16Array((x.length + 1) * w);
  for (let i = x.length - 1; i >= 0; i--) {
    for (let j = y.length - 1; j >= 0; j--) {
      t[i * w + j] = x[i] === y[j] ? (t[(i + 1) * w + j + 1] ?? 0) + 1 : Math.max(t[(i + 1) * w + j] ?? 0, t[i * w + j + 1] ?? 0);
    }
  }
  const hunks: Hunk[] = [];
  let added = 0;
  let removed = 0;
  let i = 0;
  let j = 0;
  let open: Hunk | null = null;
  const close = () => {
    if (open) hunks.push(open);
    open = null;
  };
  while (i < x.length || j < y.length) {
    if (i < x.length && j < y.length && x[i] === y[j]) {
      close();
      i++;
      j++;
      continue;
    }
    open ??= { a: start + i + 1, al: 0, b: start + j + 1, bl: 0 };
    if (j < y.length && (i >= x.length || (t[i * w + j + 1] ?? 0) >= (t[(i + 1) * w + j] ?? 0))) {
      open.bl++;
      added++;
      j++;
    } else {
      open.al++;
      removed++;
      i++;
    }
  }
  close();
  if (hunks.length > MAX_HUNKS) return { added, removed, hunks: [{ a: start + 1, al: x.length, b: start + 1, bl: y.length }] };
  return { added, removed, hunks };
}
