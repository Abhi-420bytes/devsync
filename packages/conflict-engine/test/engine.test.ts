import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { analyze, changedSymbols, diffLines, findConflicts, resolveImport, type Edit } from '../src/index.js';

const lines = (...ls: string[]) => `${ls.join('\n')}\n`;

describe('diffLines', () => {
  it('finds hunks in old and new coordinates', () => {
    const d = diffLines(lines('a', 'b', 'c', 'd'), lines('a', 'B', 'c', 'd', 'e'));
    expect(d).toEqual({ added: 2, removed: 1, hunks: [{ a: 2, al: 1, b: 2, bl: 1 }, { a: 5, al: 0, b: 5, bl: 1 }] });
    expect(diffLines(null, lines('x', 'y'))).toEqual({ added: 2, removed: 0, hunks: [{ a: 1, al: 0, b: 1, bl: 2 }] });
    expect(diffLines(lines('x'), null)).toEqual({ added: 0, removed: 1, hunks: [{ a: 1, al: 1, b: 1, bl: 0 }] });
    expect(diffLines('same\n', 'same')).toEqual({ added: 0, removed: 0, hunks: [] });
  });

  it('counts agree with the hunks, and applying the hunks to the old lines gives the new ones', () => {
    const line = fc.constantFrom('a', 'b', 'c', 'd', '');
    fc.assert(
      fc.property(fc.array(line, { maxLength: 30 }), fc.array(line, { maxLength: 30 }), (x, y) => {
        const before = x.length ? `${x.join('\n')}\n` : '';
        const after = y.length ? `${y.join('\n')}\n` : '';
        const d = diffLines(before, after);
        expect(d.hunks.reduce((n, h) => n + h.bl, 0)).toBe(d.added);
        expect(d.hunks.reduce((n, h) => n + h.al, 0)).toBe(d.removed);
        // Rebuild "after" from "before" using only hunk positions and the new text's lines.
        const out: string[] = [];
        let i = 1;
        for (const h of d.hunks) {
          while (i < h.a) out.push(x[i++ - 1] ?? '');
          out.push(...y.slice(h.b - 1, h.b - 1 + h.bl));
          i += h.al;
        }
        while (i <= x.length) out.push(x[i++ - 1] ?? '');
        expect(out).toEqual(y);
      }),
    );
  });
});

const SRC = lines(
  "import { db } from './db.js';", //            1
  "import * as util from '../util';", //         2
  "export function login(user: string) {", //   3
  '  return db.find(user);', //                   4
  '}', //                                         5
  'function helper() {', //                       6
  '  return 1;', //                               7
  '}', //                                         8
  'export class Session {', //                    9
  '  open() { return 1; }', //                    10
  '  close() { return 2; }', //                   11
  '}', //                                         12
  'const rate = 5;', //                           13
  'export { rate };', //                          14
);

describe('analyze and changedSymbols', () => {
  it('lists top-level declarations, class members and exports, and imports', () => {
    const s = analyze('src/auth.ts', SRC);
    expect(s?.symbols.map((x) => `${x.name}:${x.start}-${x.end}:${x.exported ? 'e' : '-'}`)).toEqual([
      'login:3-5:e', 'helper:6-8:-', 'Session:9-12:e', 'Session.open:10-10:e', 'Session.close:11-11:e', 'rate:13-13:e',
    ]);
    expect(s?.imports).toEqual([{ specifier: './db.js', names: ['db'] }, { specifier: '../util', names: ['*'] }]);
    expect(analyze('README.md', '# x')).toBeNull();
    expect(analyze('src/a.js', "const x = require('./b');")?.imports).toEqual([{ specifier: './b', names: ['*'] }]);
  });

  it('names the symbols a change touched, preferring the class member', () => {
    const after = SRC.replace('return db.find(user);', 'return db.find(user.trim());').replace('close() { return 2; }', 'close() { return 3; }');
    const d = diffLines(SRC, after);
    expect(changedSymbols(analyze('a.ts', SRC), analyze('a.ts', after), d.hunks)).toEqual([
      { name: 'login', exported: true },
      { name: 'Session.close', exported: true },
    ]);
    const removed = SRC.replace('function helper() {\n  return 1;\n}\n', '');
    expect(changedSymbols(analyze('a.ts', SRC), analyze('a.ts', removed), diffLines(SRC, removed).hunks)).toEqual([{ name: 'helper', exported: false }]);
  });

  it('resolves relative imports to repository files', () => {
    const files = new Set(['src/db.ts', 'util/index.ts', 'src/x.jsx']);
    const exists = (p: string) => files.has(p);
    expect(resolveImport('src/auth.ts', './db.js', exists)).toBe('src/db.ts');
    expect(resolveImport('src/auth.ts', '../util', exists)).toBe('util/index.ts');
    expect(resolveImport('src/auth.ts', './x', exists)).toBe('src/x.jsx');
    expect(resolveImport('src/auth.ts', 'express', exists)).toBeNull();
    expect(resolveImport('a.ts', '../../etc/passwd', exists)).toBeNull();
  });
});

const edit = (e: Partial<Edit> & Pick<Edit, 'sessionId' | 'path'>): Edit => ({
  eventId: `${e.sessionId}-${e.path}`, symbols: [], exported: [], hunks: [], imports: [], analyzed: true, ...e,
});

describe('findConflicts', () => {
  it('same function → high function conflict, with a stable key', () => {
    const a = edit({ sessionId: 'A', path: 'src/auth.ts', symbols: ['login'], hunks: [{ a: 3, al: 1, b: 3, bl: 1 }] });
    const b = edit({ sessionId: 'B', path: 'src/auth.ts', symbols: ['login', 'helper'], hunks: [{ a: 40, al: 1, b: 40, bl: 1 }] });
    const [f, ...rest] = findConflicts(b, [a]);
    expect(rest).toEqual([]);
    expect(f).toMatchObject({ type: 'function', severity: 'high', symbols: ['login'], sessionIds: ['A', 'B'] });
    expect(findConflicts(a, [b])[0]?.key).toBe(f?.key);
  });

  it('different functions far apart → low; nearby lines → high; no structure → medium', () => {
    const a = edit({ sessionId: 'A', path: 'src/auth.ts', symbols: ['login'], hunks: [{ a: 3, al: 1, b: 3, bl: 1 }] });
    const far = edit({ sessionId: 'B', path: 'src/auth.ts', symbols: ['logout'], hunks: [{ a: 50, al: 1, b: 50, bl: 1 }] });
    expect(findConflicts(far, [a])[0]).toMatchObject({ type: 'file', severity: 'low' });
    const near = edit({ sessionId: 'B', path: 'src/auth.ts', symbols: ['logout'], hunks: [{ a: 5, al: 1, b: 5, bl: 1 }] });
    expect(findConflicts(near, [a])[0]).toMatchObject({ type: 'file', severity: 'high' });
    const md1 = edit({ sessionId: 'A', path: 'README.md', analyzed: false, hunks: [{ a: 1, al: 1, b: 1, bl: 1 }] });
    const md2 = edit({ sessionId: 'B', path: 'README.md', analyzed: false, hunks: [{ a: 90, al: 1, b: 90, bl: 1 }] });
    expect(findConflicts(md2, [md1])[0]).toMatchObject({ type: 'file', severity: 'medium' });
  });

  it('changing an exported symbol another session\'s file imports → dependency conflict, both directions', () => {
    const lib = edit({ sessionId: 'A', path: 'src/db.ts', symbols: ['find'], exported: ['find'] });
    const user = edit({ sessionId: 'B', path: 'src/auth.ts', symbols: ['login'], imports: [{ path: 'src/db.ts', names: ['find'] }] });
    const unrelated = edit({ sessionId: 'B', path: 'src/x.ts', imports: [{ path: 'src/db.ts', names: ['other'] }] });
    expect(findConflicts(user, [lib])[0]).toMatchObject({ type: 'dependency', paths: ['src/db.ts', 'src/auth.ts'], symbols: ['find'] });
    expect(findConflicts(lib, [user])[0]).toMatchObject({ type: 'dependency', paths: ['src/db.ts', 'src/auth.ts'] });
    expect(findConflicts(unrelated, [lib])).toEqual([]);
  });

  it('ignores the session\'s own edits', () => {
    const a = edit({ sessionId: 'A', path: 'x.ts', symbols: ['f'] });
    expect(findConflicts(a, [{ ...a, eventId: 'other' }])).toEqual([]);
  });
});
