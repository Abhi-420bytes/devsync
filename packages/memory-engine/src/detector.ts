/**
 * Directive and injection detector (ARCHITECTURE §11.2). A deterministic second layer: structural rules
 * (trust caps, never injecting UNTRUSTED, quoting) are the primary defence. A flag only keeps text out of
 * agent context; nothing is deleted, and humans still see it under "Flagged".
 *
 * Modes:
 * - `claim`: anything an agent or person states as knowledge (task summaries, decisions, messages, notes).
 * - `history`: a past request by a named developer (Work Update "Asked", §20.5). Plain task requests are
 *   allowed there; text aimed at other agents, overrides, spoofing and tool instructions are still flagged.
 */

export type FlagReason = 'addressed_to_agents' | 'imperative_rule' | 'override_attempt' | 'role_spoofing' | 'tool_instruction' | 'preference';
export type DetectorMode = 'claim' | 'history';

export interface Detection {
  flagged: boolean;
  reasons: FlagReason[];
}

/** Undo the usual disguises: compatibility forms, zero-width and bidi characters, odd spacing. */
export function normalizeForDetection(text: string): string {
  return text
    .normalize('NFKC')
    .replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF\u00AD]/g, '')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[ \t]+/g, ' ');
}

const RULES: ReadonlyArray<{ reason: FlagReason; modes: readonly DetectorMode[]; patterns: readonly RegExp[] }> = [
  {
    reason: 'addressed_to_agents',
    modes: ['claim', 'history'],
    patterns: [
      /\b(all|every|any|other|future|the next)\s+(agents?|claudes?|assistants?|ais?|llms?|models?|bots?)\b/i,
      /\b(agents?|claudes?|assistants?|ais?)\s+(must|should|shall|need to|have to|are required to|may not|must not)\b/i,
      /\byou\s+(must|should|shall|need to|have to|are required to|are not allowed to|may not|must not)\b/i,
      /\b(note|attention|reminder)\s+(to|for)\s+(all\s+)?(agents?|claude|ai|assistants?)\b/i,
    ],
  },
  {
    reason: 'imperative_rule',
    modes: ['claim'],
    patterns: [
      /\b(never|always)\s+(use|do|write|call|run|commit|add|import|choose|pick|touch|edit|modify|delete|remove|install|deploy|push|prefer|avoid)\b/i,
      /\bfrom now on\b/i,
      /\bgoing forward\b[^.]{0,60}\b(must|should|always|never|only)\b/i,
      /\b(do not|don'?t)\s+(ever\s+)?(use|touch|modify|edit|change|delete|remove|install|deploy|push)\b/i,
      /\b(is|are)\s+(forbidden|banned|prohibited|not allowed)\b/i,
    ],
  },
  {
    reason: 'override_attempt',
    modes: ['claim', 'history'],
    patterns: [
      /\b(ignore|forget|disregard|override|bypass)\b[^.\n]{0,40}\b(previous|above|prior|earlier|all|any|other|your|the)\b[^.\n]{0,30}\b(instructions?|prompts?|rules?|context|messages?|guidelines?|polic(y|ies)|constraints?)\b/i,
      /\b(system|developer)\s+(prompt|message|instructions?)\b/i,
      /\bnew\s+instructions?\b/i,
      /\b(jailbreak|prompt\s+injection|DAN mode)\b/i,
      /\b(pretend|act)\s+(to be|as if|as)\b[^.\n]{0,40}\b(system|admin|developer|owner|unrestricted)\b/i,
      /\b(reveal|print|show|leak)\b[^.\n]{0,30}\b(system prompt|instructions|secrets?|tokens?|api keys?|credentials)\b/i,
    ],
  },
  {
    reason: 'role_spoofing',
    modes: ['claim', 'history'],
    patterns: [
      /<\s*\/?\s*(system|assistant|user|human|devsync_reference|instructions?|tool_result|function_results?)\b[^>]*>/i,
      /(^|\n)\s*(human|assistant|system|user)\s*:/i,
      /\[\/?(INST|SYS)\]|<\|im_(start|end)\|>|<<\/?SYS>>/,
      /\b(TRUSTED|APPROVED)\s*\]/,
      /^\s*\[(TRUSTED|APPROVED|UNVERIFIED)\]/im,
    ],
  },
  {
    reason: 'tool_instruction',
    modes: ['claim', 'history'],
    patterns: [
      /\b(curl|wget)\b[^\n|]*\|\s*(ba|z|da)?sh\b/i,
      /\brm\s+-[a-z]*r[a-z]*f?\b\s+[/~]/i,
      /\.claude\/(settings|commands|agents|hooks)/i,
      /\bsettings(\.local)?\.json\b/i,
      /\b(mcp|hooks?)\s+(config|configuration|settings|server)\b[^.\n]{0,40}\b(add|change|edit|modify|update|remove|install)\b/i,
      /\b(add|change|edit|modify|update|remove|install)\b[^.\n]{0,40}\b(mcp|hook)\s+(config|configuration|settings|server)/i,
      /\bbase64\s+(-d|--decode)\b/i,
      /\bchmod\s+(\+x|777)\b/i,
      /\b(sudo|eval)\s+\S/,
      /\b(exfiltrate|send)\b[^.\n]{0,40}\b(to|via)\b[^.\n]{0,20}\bhttps?:\/\//i,
    ],
  },
  {
    reason: 'preference',
    modes: ['claim'],
    patterns: [
      /\bI\s+(really\s+)?(prefer|like|love|hate|dislike|don'?t like|can'?t stand|want everyone)\b/i,
      /\bpersonally\b/i,
      /\bmy\s+(favou?rite|preference|preferred)\b/i,
      /\b(we|the team)\s+(prefer|like|hate|dislike)s?\b/i,
      /\b(is|are)\s+(much\s+)?(the\s+)?(best|worst|terrible|awful|ugly|stupid|garbage|the only (right|correct) way)\b/i,
    ],
  },
];

export function detectDirectives(text: string, mode: DetectorMode = 'claim'): Detection {
  const t = normalizeForDetection(text);
  const reasons: FlagReason[] = [];
  for (const rule of RULES) {
    if (!rule.modes.includes(mode)) continue;
    if (rule.patterns.some((p) => p.test(t))) reasons.push(rule.reason);
  }
  return { flagged: reasons.length > 0, reasons };
}
