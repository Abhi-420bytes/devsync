import type { Hunk } from './diff.js';

/**
 * Conflict rules (§1.1, R6). Pure: the daemon supplies one new edit and the recent edits of other active sessions,
 * and records what comes back. Keys are stable, so repeated edits to the same place don't open new conflicts.
 *
 * - function (high): both sessions changed the same TS/JS symbol in a file.
 * - file (high): both changed lines within 3 lines of each other (any language).
 * - file (medium): both changed the same file, with no line or symbol information that tells them apart.
 * - file (low): both changed the same TS/JS file, in different symbols and away from each other's lines.
 * - dependency (medium): one changed exported symbols of a file that the other's edited file imports.
 */

export interface Edit {
  sessionId: string;
  eventId: string;
  path: string;
  symbols: readonly string[];
  exported: readonly string[];
  hunks: readonly Hunk[];
  imports: ReadonlyArray<{ path: string; names: readonly string[] }>;
  /** True when the file is TS/JS and symbols were computed. */
  analyzed: boolean;
}

export type ConflictType = 'file' | 'function' | 'dependency';
export type Severity = 'low' | 'medium' | 'high';

export interface Finding {
  type: ConflictType;
  severity: Severity;
  key: string;
  /** For dependency conflicts: the changed file first, then the importing file. */
  paths: string[];
  symbols: string[];
  sessionIds: [string, string];
  eventIds: string[];
}

const NEAR_LINES = 3;
const sorted = (xs: Iterable<string>) => [...new Set(xs)].sort();

function linesNear(mine: readonly Hunk[], theirs: readonly Hunk[]): boolean {
  // My hunks are in the coordinates of the file before my edit, which is the file after theirs (when nothing came between).
  for (const h of mine) {
    const a0 = h.a;
    const a1 = h.a + Math.max(h.al, 1) - 1;
    for (const o of theirs) {
      const b0 = o.b;
      const b1 = o.b + Math.max(o.bl, 1) - 1;
      if (a0 <= b1 + NEAR_LINES && b0 <= a1 + NEAR_LINES) return true;
    }
  }
  return false;
}

function usesChanged(importer: Edit, changed: Edit): string[] | null {
  if (changed.exported.length === 0) return null;
  const imp = importer.imports.find((i) => i.path === changed.path);
  if (!imp) return null;
  if (imp.names.includes('*')) return [...changed.exported];
  const used = changed.exported.filter((e) => imp.names.includes(e) || (e === 'default' && imp.names.includes('default')));
  return used.length ? used : null;
}

export function findConflicts(edit: Edit, others: readonly Edit[]): Finding[] {
  const out = new Map<string, Finding>();
  const put = (f: Finding) => {
    const prev = out.get(f.key);
    if (prev) prev.eventIds = sorted([...prev.eventIds, ...f.eventIds]);
    // Keep the most severe finding per (session pair, path): a function conflict replaces a file one.
    else out.set(f.key, f);
  };
  for (const o of others) {
    if (o.sessionId === edit.sessionId) continue;
    const pair = sorted([edit.sessionId, o.sessionId]) as [string, string];
    const events = sorted([edit.eventId, o.eventId]);
    if (o.path === edit.path) {
      const shared = edit.symbols.filter((s) => o.symbols.includes(s));
      if (shared.length) {
        put({ type: 'function', severity: 'high', key: `function|${edit.path}|${pair.join(',')}|${sorted(shared).join(',')}`, paths: [edit.path], symbols: sorted(shared), sessionIds: pair, eventIds: events });
      } else if (linesNear(edit.hunks, o.hunks)) {
        put({ type: 'file', severity: 'high', key: `lines|${edit.path}|${pair.join(',')}`, paths: [edit.path], symbols: [], sessionIds: pair, eventIds: events });
      } else {
        const apart = edit.analyzed && o.analyzed && edit.symbols.length > 0 && o.symbols.length > 0;
        put({ type: 'file', severity: apart ? 'low' : 'medium', key: `file|${edit.path}|${pair.join(',')}`, paths: [edit.path], symbols: [], sessionIds: pair, eventIds: events });
      }
      continue;
    }
    for (const [changed, importer] of [[edit, o], [o, edit]] as const) {
      const used = usesChanged(importer, changed);
      if (used) {
        put({
          type: 'dependency', severity: 'medium', key: `dependency|${changed.path}|${importer.path}|${pair.join(',')}`,
          paths: [changed.path, importer.path], symbols: sorted(used).slice(0, 50), sessionIds: pair, eventIds: events,
        });
      }
    }
  }
  // When the same pair has a function or line conflict on a path, drop the weaker file finding for it.
  const strong = new Set([...out.values()].filter((f) => f.type === 'function' || f.severity === 'high').map((f) => `${f.paths[0]}|${f.sessionIds.join(',')}`));
  return [...out.values()].filter((f) => !(f.type === 'file' && f.severity !== 'high' && strong.has(`${f.paths[0]}|${f.sessionIds.join(',')}`)));
}
