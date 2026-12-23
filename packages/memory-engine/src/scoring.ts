import type { TrustLevel } from '@devsync/shared-types';
import { isInjectable } from './trust.js';

/**
 * Deterministic relevance scoring (ARCHITECTURE §11.3):
 *   score = 0.35·text + 0.25·path_overlap + 0.15·graph_proximity + 0.15·recency + 0.10·trust
 * When the request names no files, the path and graph terms can't apply and the rest is rescaled.
 * A relevance gate drops weak items even when budget remains (Test 4).
 */

export const WEIGHTS = { text: 0.35, path: 0.25, graph: 0.15, recency: 0.15, trust: 0.1 } as const;
export const RELEVANCE_GATE = 0.45;
/** Text must cover at least this share of the query's terms unless the item shares files with the request. */
export const MIN_TEXT = 0.25;
export const HALF_LIFE_DAYS = 3;

const TRUST_WEIGHT: Readonly<Record<TrustLevel, number>> = { TRUSTED: 1, APPROVED: 0.9, UNVERIFIED: 0.4, UNTRUSTED: 0 };

const STOP = new Set([
  'the', 'a', 'an', 'and', 'or', 'of', 'to', 'in', 'on', 'for', 'with', 'by', 'at', 'from', 'into', 'is', 'are', 'was', 'were', 'be', 'it', 'this', 'that',
  'these', 'those', 'as', 'we', 'i', 'you', 'our', 'my', 'me', 'please', 'can', 'could', 'should', 'would', 'will', 'do', 'does', 'did', 'make', 'add',
  'added', 'adding', 'new', 'use', 'using', 'now', 'then', 'also', 'some', 'any', 'all', 'need', 'want', 'let', 'lets', 'get', 'set', 'so', 'but', 'not',
  'have', 'has', 'had', 'what', 'which', 'who', 'how', 'when', 'why', 'where', 'there', 'here', 'about', 'just', 'one', 'two', 'file', 'files', 'code',
]);

/** Light stemming so "limiting", "limits" and "limiter" meet "limit". */
export function stem(w: string): string {
  let s = w;
  if (s.length > 4 && s.endsWith('ies')) s = `${s.slice(0, -3)}y`;
  else if (/(sses|xes|zes|ches|shes)$/.test(s)) s = s.slice(0, -2);
  else {
    for (const suf of ['ations', 'ation', 'ings', 'ing', 'ers', 'er', 'ed', 's']) {
      if (s.endsWith(suf) && s.length - suf.length >= 3) {
        s = s.slice(0, -suf.length);
        break;
      }
    }
  }
  // A final e is dropped so rate / rated / rating meet.
  return s.length > 3 && s.endsWith('e') ? s.slice(0, -1) : s;
}

/** Query terms: words of 3+ letters, camelCase and path parts split, stop words removed, stemmed. */
export function terms(text: string): string[] {
  const split = text.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/);
  return [...new Set(split.filter((w) => w.length >= 3 && !STOP.has(w)).map(stem))];
}

/** Share of the query's terms found in the candidate text (0..1). */
export function textCoverage(query: string[], candidateText: string): number {
  if (query.length === 0) return 0;
  const have = new Set(terms(candidateText));
  return query.filter((q) => have.has(q)).length / query.length;
}

const dirOf = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
/** The module area a file belongs to: its first two path segments (`src/api`), or the first for top-level files. */
export const areaOf = (p: string) => p.split('/').slice(0, Math.min(2, Math.max(1, p.split('/').length - 1))).join('/');

/** 1 for the same file, 0.5 for the same directory, else 0. */
export function pathOverlap(candidate: readonly string[], files: readonly string[]): number {
  let best = 0;
  for (const c of candidate) {
    for (const f of files) {
      if (c === f) return 1;
      if (dirOf(c) === dirOf(f)) best = Math.max(best, 0.5);
    }
  }
  return best;
}

/**
 * Proximity in the code: 1 when the item and the request touch the same module area.
 * Phase 4 uses path areas; the TypeScript import graph replaces this in Phase 5 (R6).
 */
export function graphProximity(candidate: readonly string[], files: readonly string[]): number {
  const areas = new Set(files.map(areaOf));
  return candidate.some((c) => areas.has(areaOf(c))) ? 1 : 0;
}

export function recency(at: string, now: Date): number {
  const days = Math.max(0, (now.getTime() - Date.parse(at)) / 86_400_000);
  return 0.5 ** (days / HALF_LIFE_DAYS);
}

export interface Candidate {
  id: string;
  text: string;
  paths: readonly string[];
  at: string;
  trust: TrustLevel;
}

export interface Signals {
  query: string;
  files: readonly string[];
  now: Date;
}

export interface Scored<C extends Candidate> {
  item: C;
  score: number;
  parts: { text: number; path: number; graph: number; recency: number; trust: number };
}

export function score<C extends Candidate>(c: C, s: Signals, queryTerms = terms(s.query)): Scored<C> {
  const parts = {
    text: textCoverage(queryTerms, `${c.text} ${c.paths.join(' ')}`),
    path: s.files.length ? pathOverlap(c.paths, s.files) : 0,
    graph: s.files.length ? graphProximity(c.paths, s.files) : 0,
    recency: recency(c.at, s.now),
    trust: TRUST_WEIGHT[c.trust],
  };
  let total = WEIGHTS.text * parts.text + WEIGHTS.recency * parts.recency + WEIGHTS.trust * parts.trust;
  if (s.files.length) total += WEIGHTS.path * parts.path + WEIGHTS.graph * parts.graph;
  else total /= WEIGHTS.text + WEIGHTS.recency + WEIGHTS.trust;
  return { item: c, score: total, parts };
}

/** Passes the relevance gate: strong enough overall, and actually about the request (text or shared files). */
export function relevant(s: Scored<Candidate>): boolean {
  return s.score >= RELEVANCE_GATE && (s.parts.text >= MIN_TEXT || s.parts.path > 0);
}

export const estimateTokens = (text: string) => Math.ceil(text.length / 4);

/**
 * Rank, gate and pick greedily under a token budget. UNTRUSTED items never come out of here,
 * whatever their score (§11.1 invariant 4).
 */
export function select<C extends Candidate>(candidates: readonly C[], s: Signals, budgetTokens: number, cost: (c: C) => number = (c) => estimateTokens(c.text)): Array<Scored<C>> {
  const q = terms(s.query);
  const ranked = candidates
    .filter((c) => isInjectable(c.trust))
    .map((c) => score(c, s, q))
    .filter(relevant)
    .sort((a, b) => b.score - a.score || b.item.at.localeCompare(a.item.at));
  const out: Array<Scored<C>> = [];
  let used = 0;
  for (const r of ranked) {
    const t = cost(r.item);
    if (used + t > budgetTokens) continue;
    out.push(r);
    used += t;
  }
  return out;
}
