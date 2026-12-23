import { describe, expect, it } from 'vitest';
import { CODE_MARKER, isFollowUp, stripCode } from '../src/index.js';

/** Fixture answers that are mostly code (§20.6 test: an Update never contains code). */
const CODE_HEAVY = [
  'Done. Here is the limiter:\n```ts\nexport function limit(ip: string) {\n  return buckets.get(ip) ?? 0;\n}\n```\nIt returns 429 after 5 tries.',
  'Changed it like this:\n\n    const x = await db.query(sql);\n    return x.rows;\n\nAll good.',
  'Patch:\ndiff --git a/src/a.ts b/src/a.ts\n@@ -1,3 +1,4 @@\n-const a = 1;\n+const a = 2;\n+const b = 3;\n context line\nDone.',
  'I added `rateLimit` to the handler.\nconst limiter = new RateLimiter({ max: 5, window: 60_000 });\napp.post("/login", limiter.middleware(), loginHandler);',
  'Use this query: SELECT id, email FROM users WHERE active = true;',
  'Unclosed fence:\n```\nfunction f() {\n  return 1;',
  'Inline span: `const veryLongExpression = items.filter((x) => x.enabled).map((x) => x.id);` was added.',
  'import { z } from "zod";\nexport const Schema = z.object({ a: z.string() });',
  'def handler(request):\n    return JsonResponse({"ok": True})',
  '<div className="login">\n<button onClick={submit}>Log in</button>\n</div>',
];

const CODE_TOKENS = /return buckets|await db\.query|const a = 2|new RateLimiter|SELECT id|function f\(\)|veryLongExpression|z\.object|JsonResponse|<button/;

describe('stripCode', () => {
  it.each(CODE_HEAVY.map((t, i) => [i, t] as const))('removes code from fixture %i and marks it', (_i, t) => {
    const r = stripCode(t);
    expect(r.removed).toBe(true);
    expect(r.text).toContain(CODE_MARKER);
    expect(r.text).not.toMatch(CODE_TOKENS);
  });

  it('keeps prose, bullets and short inline identifiers', () => {
    const prose = 'Added a per-IP limiter to POST /login; it returns 429 after 5 attempts.\n- moved `loginHandler` into src/auth/login.ts\n- tests: 3 added, all passing\nNext: a Redis store (not done yet).';
    const r = stripCode(prose);
    expect(r.removed).toBe(false);
    expect(r.text).toBe(prose);
  });

  it('removes fences inside a line and inline spans that read as code', () => {
    const one = stripCode('speed up login ```const x = await db.query(sql)``` please');
    expect(one.text).toBe(`speed up login ${CODE_MARKER} please`);
    const open = stripCode('see this ```ts\nconst a = 2;\n```\nthen ship it');
    expect(open.text).toBe(`see this\n${CODE_MARKER}\nthen ship it`);
    const span = stripCode('I changed `await db.query(sql)` to use the pool');
    expect(span.text).toBe(`I changed ${CODE_MARKER} to use the pool`);
  });

  it('collapses neighbouring removals into one marker', () => {
    const r = stripCode('a\n```\nx\n```\n```\ny\n```\nb');
    expect(r.text.split(CODE_MARKER).length - 1).toBe(1);
  });
});

describe('isFollowUp', () => {
  it('matches one-word follow-ups only', () => {
    for (const p of ['yes', 'Continue.', 'ok!', 'go ahead', 'LGTM', ' thanks ']) expect(isFollowUp(p), p).toBe(true);
    for (const p of ['yes, but use Redis', 'add tests', 'continue with the billing module']) expect(isFollowUp(p), p).toBe(false);
  });
});
