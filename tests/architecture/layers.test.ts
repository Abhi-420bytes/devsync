import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/** Dependency direction (ARCHITECTURE §17): core ← domain packages ← services ← apps. */
const ROOT = join(import.meta.dirname, '..', '..');
const LAYER: Record<string, number> = { packages: 0, services: 1, apps: 2 };
const FOUNDATION = new Set(['@devsync/core', '@devsync/shared-types', '@devsync/crypto']);

function workspacePackages() {
  const out: Array<{ name: string; dir: string; layer: number; deps: string[] }> = [];
  for (const group of Object.keys(LAYER)) {
    for (const entry of readdirSync(join(ROOT, group), { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const pkg = JSON.parse(readFileSync(join(ROOT, group, entry.name, 'package.json'), 'utf8')) as { name: string; dependencies?: Record<string, string> };
      out.push({ name: pkg.name, dir: `${group}/${entry.name}`, layer: LAYER[group]!, deps: Object.keys(pkg.dependencies ?? {}).filter((d) => d.startsWith('@devsync/')) });
    }
  }
  return out;
}

describe('package layering', () => {
  const pkgs = workspacePackages();
  const byName = new Map(pkgs.map((p) => [p.name, p]));

  it.each(pkgs.map((p) => [p.name, p] as const))('%s depends only on lower layers', (_name, pkg) => {
    for (const dep of pkg.deps) {
      const target = byName.get(dep);
      expect(target, `${pkg.name} → ${dep} (unknown package)`).toBeDefined();
      expect(target!.layer, `${pkg.name} → ${dep}`).toBeLessThanOrEqual(pkg.layer);
      if (target!.layer === pkg.layer && pkg.layer === 0) {
        // Within packages/, only foundation packages may be depended on.
        expect(FOUNDATION.has(dep), `${pkg.name} → ${dep}: domain packages must not depend on each other`).toBe(true);
      }
    }
  });

  it('foundation packages depend on nothing else in the workspace', () => {
    for (const name of ['@devsync/core', '@devsync/crypto', '@devsync/shared-types']) {
      expect(byName.get(name)!.deps, name).toEqual([]);
    }
  });
});
