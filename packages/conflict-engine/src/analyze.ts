import ts from 'typescript';
import type { Hunk } from './diff.js';

/**
 * TS/JS structure for conflict detection (R6): top-level declarations with their line ranges, which of them are
 * exported, and what the file imports. Parsing only (no type checking), so it is fast and needs no project setup.
 * Only names and paths come out of here, never code.
 */

export interface SymbolRange {
  /** `name`, or `Class.member` for class members. */
  name: string;
  start: number;
  end: number;
  exported: boolean;
  /** Members of a class are reported instead of the class when the change is inside them. */
  parent: string | null;
}

export interface ImportRef {
  specifier: string;
  /** Imported names; `default` for default imports, `*` for namespace imports, require() and import(). */
  names: string[];
}

export interface Structure {
  symbols: SymbolRange[];
  imports: ImportRef[];
}

const SCRIPT_KIND: Readonly<Record<string, ts.ScriptKind>> = {
  '.ts': ts.ScriptKind.TS, '.mts': ts.ScriptKind.TS, '.cts': ts.ScriptKind.TS, '.tsx': ts.ScriptKind.TSX,
  '.js': ts.ScriptKind.JS, '.mjs': ts.ScriptKind.JS, '.cjs': ts.ScriptKind.JS, '.jsx': ts.ScriptKind.JSX,
};

const MAX_ANALYZE_BYTES = 512 * 1024;

export function isAnalyzable(path: string): boolean {
  const dot = path.lastIndexOf('.');
  return dot >= 0 && Object.hasOwn(SCRIPT_KIND, path.slice(dot).toLowerCase()) && !path.endsWith('.d.ts');
}

const hasExport = (n: ts.Node) => ts.canHaveModifiers(n) && (ts.getModifiers(n) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword);

function memberName(m: ts.ClassElement, sf: ts.SourceFile): string | null {
  if (ts.isConstructorDeclaration(m)) return 'constructor';
  const n = m.name;
  if (!n) return null;
  if (ts.isIdentifier(n) || ts.isPrivateIdentifier(n) || ts.isStringLiteral(n) || ts.isNumericLiteral(n)) return n.text;
  return n.getText(sf).slice(0, 100);
}

function bindingNames(n: ts.BindingName): string[] {
  if (ts.isIdentifier(n)) return [n.text];
  return n.elements.flatMap((e) => (ts.isOmittedExpression(e) ? [] : bindingNames(e.name)));
}

/** Parse a TS/JS file. Returns null for other languages, large files, or text that isn't a module. */
export function analyze(path: string, text: string | null): Structure | null {
  if (text === null || !isAnalyzable(path) || text.length > MAX_ANALYZE_BYTES) return null;
  const kind = SCRIPT_KIND[path.slice(path.lastIndexOf('.')).toLowerCase()] ?? ts.ScriptKind.TS;
  const sf = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, kind);
  const line = (pos: number) => sf.getLineAndCharacterOfPosition(pos).line + 1;
  const symbols: SymbolRange[] = [];
  const imports: ImportRef[] = [];
  const exportedLocals = new Set<string>();
  const add = (name: string, node: ts.Node, exported: boolean, parent: string | null = null) =>
    symbols.push({ name, start: line(node.getStart(sf)), end: line(node.end), exported, parent });

  for (const st of sf.statements) {
    const exported = hasExport(st);
    if (ts.isFunctionDeclaration(st)) {
      add(st.name?.text ?? 'default', st, exported);
    } else if (ts.isClassDeclaration(st)) {
      const cls = st.name?.text ?? 'default';
      add(cls, st, exported);
      for (const m of st.members) {
        const mn = memberName(m, sf);
        if (mn) add(`${cls}.${mn}`, m, exported, cls);
      }
    } else if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) for (const n of bindingNames(d.name)) add(n, d, exported);
    } else if (ts.isInterfaceDeclaration(st) || ts.isTypeAliasDeclaration(st) || ts.isEnumDeclaration(st)) {
      add(st.name.text, st, exported);
    } else if (ts.isModuleDeclaration(st) && ts.isIdentifier(st.name)) {
      add(st.name.text, st, exported);
    } else if (ts.isExportAssignment(st)) {
      add('default', st, true);
    } else if (ts.isImportDeclaration(st) && ts.isStringLiteral(st.moduleSpecifier)) {
      const c = st.importClause;
      const names: string[] = [];
      if (c?.name) names.push('default');
      if (c?.namedBindings) {
        if (ts.isNamespaceImport(c.namedBindings)) names.push('*');
        else for (const e of c.namedBindings.elements) names.push((e.propertyName ?? e.name).text);
      }
      imports.push({ specifier: st.moduleSpecifier.text, names });
    } else if (ts.isExportDeclaration(st)) {
      if (st.moduleSpecifier && ts.isStringLiteral(st.moduleSpecifier)) {
        const names = st.exportClause && ts.isNamedExports(st.exportClause) ? st.exportClause.elements.map((e) => (e.propertyName ?? e.name).text) : ['*'];
        imports.push({ specifier: st.moduleSpecifier.text, names });
      } else if (st.exportClause && ts.isNamedExports(st.exportClause)) {
        for (const e of st.exportClause.elements) exportedLocals.add((e.propertyName ?? e.name).text);
      }
    }
  }
  // require('x') and import('x') anywhere in the file.
  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n) && n.arguments.length === 1) {
      const arg = n.arguments[0];
      const isRequire = ts.isIdentifier(n.expression) && n.expression.text === 'require';
      if (arg && ts.isStringLiteral(arg) && (isRequire || n.expression.kind === ts.SyntaxKind.ImportKeyword)) imports.push({ specifier: arg.text, names: ['*'] });
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  for (const s of symbols) if (exportedLocals.has(s.parent ?? s.name)) s.exported = true;
  return { symbols, imports: imports.slice(0, 100) };
}

const touches = (s: SymbolRange, start: number, len: number) => start <= s.end && start + len - 1 >= s.start;

/**
 * Symbols a change touched: from the new file for added/edited lines, and from the old file for removed lines.
 * A class member is reported instead of its class when the change is inside the member.
 */
export function changedSymbols(before: Structure | null, after: Structure | null, hunks: readonly Hunk[]): Array<{ name: string; exported: boolean }> {
  const out = new Map<string, boolean>();
  const pick = (syms: SymbolRange[], ranges: Array<[number, number]>) => {
    for (const [start, len] of ranges) {
      const hit = syms.filter((s) => touches(s, start, len));
      const members = new Set(hit.filter((s) => s.parent).map((s) => s.parent));
      for (const s of hit) if (!members.has(s.name)) out.set(s.name, (out.get(s.name) ?? false) || s.exported);
    }
  };
  // Inserted or edited lines are found in the new file, removed lines in the old one.
  if (after) pick(after.symbols, hunks.filter((h) => h.bl > 0).map((h) => [h.b, h.bl]));
  if (before) pick(before.symbols, hunks.filter((h) => h.al > 0).map((h) => [h.a, h.al]));
  return [...out].map(([name, exported]) => ({ name, exported })).slice(0, 200);
}

const EXT_SWAP: Readonly<Record<string, string[]>> = { '.js': ['.ts', '.tsx'], '.jsx': ['.tsx'], '.mjs': ['.mts'], '.cjs': ['.cts'] };
const TRY_EXT = ['.ts', '.tsx', '.js', '.jsx', '.mts', '.cts', '.mjs', '.cjs'];

function normalize(parts: string[]): string | null {
  const out: string[] = [];
  for (const p of parts) {
    if (p === '' || p === '.') continue;
    if (p === '..') {
      if (out.length === 0) return null;
      out.pop();
    } else out.push(p);
  }
  return out.join('/');
}

/** Resolve a relative import to a repository path that exists. Package imports return null. */
export function resolveImport(fromPath: string, specifier: string, exists: (repoPath: string) => boolean): string | null {
  if (!specifier.startsWith('./') && !specifier.startsWith('../')) return null;
  const dir = fromPath.split('/').slice(0, -1);
  const base = normalize([...dir, ...specifier.split('/')]);
  if (!base) return null;
  const candidates = [base];
  const dot = base.lastIndexOf('.');
  const ext = dot > base.lastIndexOf('/') ? base.slice(dot) : '';
  for (const swap of EXT_SWAP[ext] ?? []) candidates.push(base.slice(0, dot) + swap);
  for (const e of TRY_EXT) candidates.push(base + e);
  for (const e of TRY_EXT) candidates.push(`${base}/index${e}`);
  return candidates.find(exists) ?? null;
}
