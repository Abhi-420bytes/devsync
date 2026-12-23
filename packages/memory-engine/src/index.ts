export { assignTrust, isInjectable, atLeast, trustLabel, TRUST_RANK, type Origin, type TrustInput } from './trust.js';
export { detectDirectives, normalizeForDetection, type Detection, type DetectorMode, type FlagReason } from './detector.js';
export {
  score, select, relevant, terms, stem, textCoverage, pathOverlap, graphProximity, recency, areaOf, estimateTokens,
  WEIGHTS, RELEVANCE_GATE, MIN_TEXT, HALF_LIFE_DAYS, type Candidate, type Signals, type Scored,
} from './scoring.js';
export { factsFromManifest, isManifestPath, MANIFEST_NAMES, type ManifestFact } from './facts.js';
export { stripCode, looksLikeCode, isFollowUp, CODE_MARKER } from './code.js';
