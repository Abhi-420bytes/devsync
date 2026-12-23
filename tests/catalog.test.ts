/**
 * Phase 9 exit criterion: every one of the 17 tests the specification mandates is automated. A test counts when a
 * `describe` or `it` title names it ("Test 7", "Tests 3, 14", "(Test 11, MCP)"). Removing the last test that covers
 * a number fails this.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(import.meta.dirname, '..');
const SKIP = new Set(['node_modules', 'dist', 'out', '.next', '.git']);

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    if (SKIP.has(name)) return [];
    const p = join(dir, name);
    return statSync(p).isDirectory() ? files(p) : /\.test\.ts$/.test(name) ? [p] : [];
  });
}

/** Test numbers named in describe/it titles, with where. */
export function catalog(): Map<number, string[]> {
  const found = new Map<number, string[]>();
  for (const file of ['packages', 'services', 'apps', 'tests'].flatMap((d) => files(join(ROOT, d)))) {
    const text = readFileSync(file, 'utf8');
    for (const m of text.matchAll(/\b(?:describe|it)\(\s*(['"`])((?:\\.|(?!\1).)*)\1/g)) {
      const title = m[2] ?? '';
      for (const t of title.matchAll(/\bTests? ((?:\d{1,2}(?:\s*(?:,|and|\/)\s*)?)+)/g)) {
        for (const n of (t[1] ?? '').match(/\d{1,2}/g) ?? []) {
          const list = found.get(Number(n)) ?? [];
          list.push(`${relative(ROOT, file)}: ${title}`);
          found.set(Number(n), list);
        }
      }
    }
  }
  return found;
}

describe('test catalog (Phase 9)', () => {
  it('every mandated test 1–17 is automated somewhere', () => {
    const c = catalog();
    const missing = Array.from({ length: 17 }, (_, i) => i + 1).filter((n) => !c.has(n));
    expect(missing, `no automated test names: ${missing.map((n) => `Test ${n}`).join(', ')}`).toEqual([]);
  });
});
