export { diffLines, splitLines, type Hunk, type LineDiff } from './diff.js';
export { analyze, changedSymbols, isAnalyzable, resolveImport, type ImportRef, type Structure, type SymbolRange } from './analyze.js';
export { findConflicts, type ConflictType, type Edit, type Finding, type Severity } from './detect.js';
