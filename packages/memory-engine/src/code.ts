/**
 * Code removal for Work Updates (§20.2, rule 2: an Update never holds code). Applied to every free-text field
 * (Asked, Result, Note) when the draft is built and again on the edited text at publish.
 *
 * Removed: fenced blocks (``` and ~~~, an unclosed fence runs to the end), indented blocks after a blank line,
 * diff lines, lines that look like code by their keywords and symbol density, fences inside a line, and inline
 * code spans that are long or read as code.
 * Kept: short inline `identifiers`, which name things without being code. Each removed run becomes one marker.
 */

export const CODE_MARKER = '[code removed]';
const MAX_INLINE_CODE = 60;

const CODE_START = /^\s*(import\s.+from\s|import\s*[{*]|export\s+(default\s+)?(const|let|var|function|class|interface|type|enum|async)\b|(const|let|var)\s+[\w$[{]+\s*[:=]|(async\s+)?function\s*[\w$]*\s*\(|class\s+\w+(\s+extends\s+[\w.]+)?\s*\{|def\s+\w+\s*\(|fn\s+\w+\s*[<(]|func\s+[\w(]|#include\s|package\s+\w+;?$|using\s+[\w.]+;|public\s+|private\s+|protected\s+|return\s+[^.!?]*;\s*$|if\s*\(.*\)\s*\{|for\s*\(|while\s*\(.*\)\s*\{|}\s*else\b|SELECT\s.+\sFROM\s|INSERT\s+INTO\s|CREATE\s+TABLE\s|<\/?[a-zA-Z][\w-]*(\s[^>]*)?>\s*$)/;
const SYMBOLS = /[{}[\]();=<>&|!*/\\$+%^~]/g;

/** True when a single line reads as code rather than prose. */
export function looksLikeCode(line: string): boolean {
  const t = line.trim();
  if (t.length === 0) return false;
  if (CODE_START.test(t)) return true;
  if (/^[})\]];?,?$/.test(t) || /[;{]\s*$/.test(t) || /^\s*\/\/|^\s*\/\*|^\s*\*\/?\s/.test(line)) return true;
  if (/=>|::|->|\+\+|&&|\|\||===|!==|\)\s*\{/.test(t)) {
    const sym = (t.match(SYMBOLS) ?? []).length;
    if (sym >= 3) return true;
  }
  const visible = t.replace(/\s/g, '').length;
  const sym = (t.replace(/`[^`]*`/g, '').match(SYMBOLS) ?? []).length;
  const words = t.split(/\s+/).filter((w) => /^[A-Za-z][a-z]+[,.]?$/.test(w)).length;
  return visible >= 8 && sym / visible >= 0.18 && sym >= 4 && words < 4;
}

const isDiffHeader = (l: string) => /^(@@\s.*@@|\+\+\+ |--- (a\/|b\/|\/dev\/null)|diff --git |index [0-9a-f]+\.\.[0-9a-f]+)/.test(l);

export function stripCode(text: string): { text: string; removed: boolean } {
  const src = text.replace(/\r\n?/g, '\n').split('\n');
  const out: string[] = [];
  let removed = false;
  let lastMarker = false;
  const drop = () => {
    removed = true;
    if (!lastMarker) out.push(CODE_MARKER);
    lastMarker = true;
  };
  const keep = (l: string) => {
    out.push(l);
    if (l.trim() !== '') lastMarker = false;
  };
  let inDiff = false;
  for (let i = 0; i < src.length; i++) {
    const line = src[i] ?? '';
    // Fenced block: drop through the closing fence (or to the end).
    const fence = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fence?.[1]) {
      const mark = fence[1];
      let j = i + 1;
      while (j < src.length && !(src[j] ?? '').trim().startsWith(mark)) j++;
      i = j;
      drop();
      continue;
    }
    // Indented block: starts after a blank line (or at the top), every line indented by 4+ spaces or a tab.
    if (/^( {4,}|\t)\S/.test(line) && (i === 0 || (src[i - 1] ?? '').trim() === '' || lastMarker) && !/^\s*([-*+]|\d+[.)])\s/.test(line)) {
      let j = i;
      while (j + 1 < src.length && (/^( {4,}|\t)/.test(src[j + 1] ?? '') || ((src[j + 1] ?? '').trim() === '' && /^( {4,}|\t)\S/.test(src[j + 2] ?? '')))) j++;
      i = j;
      drop();
      continue;
    }
    if (isDiffHeader(line)) {
      inDiff = true;
      drop();
      continue;
    }
    if (inDiff && /^[+\- ]/.test(line) && line.trim() !== '') {
      drop();
      continue;
    }
    inDiff = false;
    // A +/- line is a diff line when its content is code; "- item" bullets with prose stay.
    if (/^[+-]/.test(line) && looksLikeCode(line.slice(1))) {
      drop();
      continue;
    }
    if (looksLikeCode(line)) {
      drop();
      continue;
    }
    // A fence inside a line: ```code``` on one line is a block too; an opening fence mid-line runs to its closing line.
    let rest = line.replace(/(`{3,}|~{3,})[^\n]*?\1/g, () => {
      removed = true;
      return CODE_MARKER;
    });
    const open = /(`{3,}|~{3,})/.exec(rest);
    if (open?.[1]) {
      const before = rest.slice(0, open.index).trimEnd();
      let j = i + 1;
      while (j < src.length && !(src[j] ?? '').includes(open[1])) j++;
      i = j;
      if (before) keep(before);
      drop();
      continue;
    }
    // Inline code spans that are long or read as code become the marker; short `identifiers` stay.
    rest = rest.replace(/`([^`\n]+)`/g, (m, inner: string) => {
      if (inner.length <= MAX_INLINE_CODE && !/[;{}]/.test(inner) && !(/\s/.test(inner.trim()) && /[()=<>]/.test(inner)) && !looksLikeCode(inner)) return m;
      removed = true;
      return CODE_MARKER;
    });
    keep(rest);
  }
  // Collapse blank runs and trim.
  const joined = out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  return { text: joined, removed };
}

/** One-word follow-ups ("yes", "continue") are merged into the previous Update item (§20.2). */
export function isFollowUp(prompt: string): boolean {
  return /^\s*(y|yes|yep|yeah|ok|okay|k|sure|continue|go|go on|go ahead|proceed|do it|please do|please continue|keep going|carry on|next|thanks|thank you|lgtm|looks good|sounds good|perfect|great|nice|cool)\s*[.!]*\s*$/i.test(prompt);
}
