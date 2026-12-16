// Indic Language Detector — pure TypeScript, zero external dependencies
//
// Uses Unicode block analysis to identify the primary script of a text
// string.  Supports the major Indic scripts used in Indian banking contexts.

export type IndicScript =
  | "DEVANAGARI"
  | "BENGALI"
  | "GUJARATI"
  | "GURMUKHI"
  | "KANNADA"
  | "MALAYALAM"
  | "ODIA"
  | "TAMIL"
  | "TELUGU"
  | "LATIN"
  | "UNKNOWN";

export type LanguageDetectionResult = {
  script: IndicScript;
  isIndic: boolean;
  confidence: number;
  indicCharCount: number;
  totalCharCount: number;
  /** BCP-47 language tag hint (best-effort, based on script) */
  languageHint: string;
};

// ── Unicode block ranges for Indic scripts ────────────────────────────────────
// Source: Unicode 15.0 character database

const UNICODE_BLOCKS: Array<{ script: IndicScript; start: number; end: number; lang: string }> = [
  { script: "DEVANAGARI",  start: 0x0900, end: 0x097F, lang: "hi" },
  { script: "DEVANAGARI",  start: 0xA8E0, end: 0xA8FF, lang: "hi" }, // Devanagari Extended
  { script: "BENGALI",     start: 0x0980, end: 0x09FF, lang: "bn" },
  { script: "GURMUKHI",    start: 0x0A00, end: 0x0A7F, lang: "pa" },
  { script: "GUJARATI",    start: 0x0A80, end: 0x0AFF, lang: "gu" },
  { script: "ODIA",        start: 0x0B00, end: 0x0B7F, lang: "or" },
  { script: "TAMIL",       start: 0x0B80, end: 0x0BFF, lang: "ta" },
  { script: "TELUGU",      start: 0x0C00, end: 0x0C7F, lang: "te" },
  { script: "KANNADA",     start: 0x0C80, end: 0x0CFF, lang: "kn" },
  { script: "MALAYALAM",   start: 0x0D00, end: 0x0D7F, lang: "ml" }
];

// Minimum ratio of Indic characters to declare script detection confident
const INDIC_RATIO_THRESHOLD = 0.05;

// ── Detector ──────────────────────────────────────────────────────────────────

export const detectLanguage = (text: string): LanguageDetectionResult => {
  if (!text || text.trim().length === 0) {
    return {
      script: "UNKNOWN",
      isIndic: false,
      confidence: 0,
      indicCharCount: 0,
      totalCharCount: 0,
      languageHint: "und"
    };
  }

  const scriptCounts = new Map<IndicScript, { count: number; lang: string }>();
  let totalNonSpace = 0;
  let latinCount = 0;

  for (const char of text) {
    const cp = char.codePointAt(0);
    if (cp === undefined) continue;

    // Skip whitespace, punctuation, and ASCII control chars for ratio calculation
    if (cp === 0x20 || cp === 0x09 || cp === 0x0a || cp === 0x0d) continue;
    totalNonSpace++;

    let matched = false;
    for (const block of UNICODE_BLOCKS) {
      if (cp >= block.start && cp <= block.end) {
        const existing = scriptCounts.get(block.script);
        if (existing) {
          existing.count++;
        } else {
          scriptCounts.set(block.script, { count: 1, lang: block.lang });
        }
        matched = true;
        break;
      }
    }

    if (!matched && cp >= 0x0041 && cp <= 0x007A) {
      latinCount++;
    }
  }

  // Find dominant Indic script
  let dominantScript: IndicScript = "LATIN";
  let dominantCount = latinCount;
  let dominantLang = "en";

  for (const [script, { count, lang }] of scriptCounts.entries()) {
    if (count > dominantCount) {
      dominantScript = script;
      dominantCount = count;
      dominantLang = lang;
    }
  }

  const indicTotal = Array.from(scriptCounts.values()).reduce(
    (sum, { count }) => sum + count,
    0
  );

  const confidence =
    totalNonSpace > 0 ? Math.min(1, dominantCount / totalNonSpace) : 0;

  const isIndic =
    indicTotal > 0 &&
    dominantScript !== "LATIN" &&
    confidence >= INDIC_RATIO_THRESHOLD;

  if (!isIndic && latinCount >= dominantCount) {
    return {
      script: "LATIN",
      isIndic: false,
      confidence: totalNonSpace > 0 ? latinCount / totalNonSpace : 0,
      indicCharCount: indicTotal,
      totalCharCount: totalNonSpace,
      languageHint: "en"
    };
  }

  return {
    script: isIndic ? dominantScript : "UNKNOWN",
    isIndic,
    confidence: Math.round(confidence * 1000) / 1000,
    indicCharCount: indicTotal,
    totalCharCount: totalNonSpace,
    languageHint: isIndic ? dominantLang : "und"
  };
};

/**
 * Fast check — returns true if text contains any Devanagari code points.
 * Used by guardrails engine for quick pre-filter.
 */
export const containsDevanagari = (text: string): boolean => {
  for (const char of text) {
    const cp = char.codePointAt(0);
    if (cp !== undefined && cp >= 0x0900 && cp <= 0x097F) {
      return true;
    }
  }
  return false;
};
