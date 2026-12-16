/**
 * Presidio-compatible PII detection adapter — runs entirely in-process
 * using regex + context-keyword scoring. No external service required.
 *
 * Supports entity types aligned with Microsoft Presidio:
 *   PERSON, EMAIL_ADDRESS, PHONE_NUMBER, CREDIT_CARD,
 *   IP_ADDRESS, PAN_INDIA, AADHAAR, PASSPORT_INDIA
 */

export interface PresidioEntity {
  entity_type: string;
  start: number;
  end: number;
  score: number;
  text: string;
}

interface EntityRecognizer {
  entityType: string;
  pattern: RegExp;
  contextKeywords: string[];
  /** Base confidence before context boost */
  baseScore: number;
  /** Extra validation beyond regex match */
  validate?: (match: string) => boolean;
}

// --- Validators -----------------------------------------------------------

const luhnCheck = (digits: string): boolean => {
  const nums = digits.replace(/\D/gu, "").split("").map(Number);
  let sum = 0;
  let alternate = false;
  for (let i = nums.length - 1; i >= 0; i--) {
    let n = nums[i]!;
    if (alternate) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alternate = !alternate;
  }
  return sum % 10 === 0;
};

const verhoeffTable: number[][] = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [1, 2, 3, 4, 0, 6, 7, 8, 9, 5],
  [2, 3, 4, 0, 1, 7, 8, 9, 5, 6],
  [3, 4, 0, 1, 2, 8, 9, 5, 6, 7],
  [4, 0, 1, 2, 3, 9, 5, 6, 7, 8],
  [5, 9, 8, 7, 6, 0, 4, 3, 2, 1],
  [6, 5, 9, 8, 7, 1, 0, 4, 3, 2],
  [7, 6, 5, 9, 8, 2, 1, 0, 4, 3],
  [8, 7, 6, 5, 9, 3, 2, 1, 0, 4],
  [9, 8, 7, 6, 5, 4, 3, 2, 1, 0]
];

const verhoeffPermutation: number[][] = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [1, 5, 7, 6, 2, 8, 3, 0, 9, 4],
  [5, 8, 0, 3, 7, 9, 6, 1, 4, 2],
  [8, 9, 1, 6, 0, 4, 3, 5, 2, 7],
  [9, 4, 5, 3, 1, 2, 6, 8, 7, 0],
  [4, 2, 8, 6, 5, 7, 3, 9, 0, 1],
  [2, 7, 9, 3, 8, 0, 6, 4, 1, 5],
  [7, 0, 4, 6, 9, 1, 3, 2, 5, 8]
];

const verhoeffCheck = (value: string): boolean => {
  const digits = value.replace(/\D/gu, "");
  let c = 0;
  const len = digits.length;
  for (let i = len - 1; i >= 0; i--) {
    const permRow = verhoeffPermutation[(len - 1 - i) % 8]!;
    const permVal = permRow[Number(digits[i])]!;
    c = verhoeffTable[c]![permVal]!;
  }
  return c === 0;
};

// --- Leetspeak normalization (Story 079) ------------------------------------

const LEETSPEAK_MAP: Record<string, string> = {
  "0": "o", "1": "i", "3": "e", "4": "a", "5": "s",
  "6": "g", "7": "t", "8": "b", "9": "g", "@": "a",
  "$": "s", "!": "i", "|": "l", "+": "t"
};

export const normalizeLeetspeak = (text: string): string =>
  text.replace(/[013456789@$!|+]/gu, (ch) => LEETSPEAK_MAP[ch] ?? ch);

// --- Split-token reconstruction (Story 093) ---------------------------------

export const reconstructSplitTokens = (text: string): string => {
  let result = text;
  // Reconstruct Aadhaar split across columns/fields/separators (e.g., "2345 | 6789 | 0123")
  result = result.replace(
    /\b([2-9]\d{3})[\s|,;\t]+(\d{4})[\s|,;\t]+(\d{4})\b/gu,
    "$1 $2 $3"
  );
  // Reconstruct PAN split (e.g., "ABCDE | 1234 | F")
  result = result.replace(
    /\b([A-Z]{5})[\s|,;\t]+(\d{4})[\s|,;\t]+([A-Z])\b/giu,
    "$1$2$3"
  );
  // Reconstruct credit card split across fields
  result = result.replace(
    /\b(\d{4})[\s|,;\t]+(\d{4})[\s|,;\t]+(\d{4})[\s|,;\t]+(\d{3,4})\b/gu,
    "$1 $2 $3 $4"
  );
  return result;
};

// --- HR entity recognizers (Story 086) --------------------------------------

const HR_MEDICAL_TERMS = [
  "diabetes", "hypertension", "hiv", "cancer", "tuberculosis",
  "depression", "anxiety", "bipolar", "schizophrenia", "epilepsy",
  "disability", "handicap", "pregnant", "maternity", "miscarriage"
];

const HR_CONTEXT_KEYWORDS = [
  "employee", "staff", "hr", "human resource", "personnel",
  "medical", "health", "diagnosis", "treatment", "leave",
  "attendance", "performance", "appraisal", "salary", "payroll"
];

export interface HrEntityDetectionResult {
  hasHrContext: boolean;
  detectedMedicalTerms: string[];
  detectedEmployeeCodes: Array<{ text: string; start: number; end: number }>;
}

export const detectHrEntities = (text: string): HrEntityDetectionResult => {
  const lower = text.toLowerCase();
  const hasHrContext = HR_CONTEXT_KEYWORDS.some((kw) => lower.includes(kw));

  const detectedMedicalTerms = HR_MEDICAL_TERMS.filter((term) =>
    lower.includes(term)
  );

  // Employee codes: EMP-12345, E12345, HR/2024/001, Staff-ID-4567
  const employeeCodePattern = /\b(?:EMP|E|HR|STAFF|ID)[-/]?\d{3,8}\b/giu;
  const detectedEmployeeCodes: Array<{ text: string; start: number; end: number }> = [];
  let match: RegExpExecArray | null;
  employeeCodePattern.lastIndex = 0;
  while ((match = employeeCodePattern.exec(text)) !== null) {
    detectedEmployeeCodes.push({
      text: match[0],
      start: match.index,
      end: match.index + match[0].length
    });
  }

  return { hasHrContext, detectedMedicalTerms, detectedEmployeeCodes };
};

export const anonymizeHrData = (
  text: string,
  result: HrEntityDetectionResult
): { anonymized: string; replacements: number } => {
  let output = text;
  let replacements = 0;

  if (result.hasHrContext) {
    for (const term of result.detectedMedicalTerms) {
      const regex = new RegExp(`\\b${term}\\b`, "giu");
      const before = output;
      output = output.replace(regex, "[REDACTED_MEDICAL]");
      if (output !== before) replacements++;
    }
  }

  // Always mask employee codes
  const sorted = [...result.detectedEmployeeCodes].sort((a, b) => b.start - a.start);
  for (const code of sorted) {
    output = output.slice(0, code.start) + "[REDACTED_EMPLOYEE_ID]" + output.slice(code.end);
    replacements++;
  }

  return { anonymized: output, replacements };
};

// --- Entity recognizers ---------------------------------------------------

const recognizers: EntityRecognizer[] = [
  {
    entityType: "PERSON",
    // Matches 2-4 capitalized words (simplified name heuristic)
    pattern: /\b[A-Z][a-z]{1,20}(?:\s+[A-Z][a-z]{1,20}){1,3}\b/gu,
    contextKeywords: [
      "name", "mr", "mrs", "ms", "dr", "shri", "smt",
      "employee", "applicant", "customer", "account holder"
    ],
    baseScore: 0.4
  },
  {
    entityType: "EMAIL_ADDRESS",
    pattern: /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/giu,
    contextKeywords: [
      "email", "e-mail", "mail", "contact", "address"
    ],
    baseScore: 0.9
  },
  {
    entityType: "PHONE_NUMBER",
    pattern: /\b(?:\+?91[\s-]?)?[6-9]\d{9}\b/gu,
    contextKeywords: [
      "phone", "mobile", "cell", "contact", "call", "number", "tel"
    ],
    baseScore: 0.7
  },
  {
    entityType: "CREDIT_CARD",
    pattern: /\b(?:4\d{3}|5[1-5]\d{2}|6(?:011|5\d{2})|3[47]\d{2})[\s-]?\d{4}[\s-]?\d{4}[\s-]?\d{3,4}\b/gu,
    contextKeywords: [
      "card", "credit", "debit", "visa", "mastercard",
      "amex", "payment", "cvv", "expiry"
    ],
    baseScore: 0.7,
    validate: (match) => luhnCheck(match.replace(/[\s-]/gu, ""))
  },
  {
    entityType: "IP_ADDRESS",
    pattern: /\b(?:(?:25[0-5]|2[0-4]\d|[01]?\d\d?)\.){3}(?:25[0-5]|2[0-4]\d|[01]?\d\d?)\b/gu,
    contextKeywords: [
      "ip", "address", "host", "server", "network", "subnet", "client"
    ],
    baseScore: 0.6
  },
  {
    entityType: "PAN_INDIA",
    // Indian PAN: 5 letters, 4 digits, 1 letter (e.g., ABCDE1234F)
    pattern: /\b[A-Z]{5}\d{4}[A-Z]\b/giu,
    contextKeywords: [
      "pan", "permanent account number", "income tax",
      "tax", "it returns", "form 16"
    ],
    baseScore: 0.85
  },
  {
    entityType: "AADHAAR",
    // 12 digits, optionally separated by spaces or dashes (4-4-4)
    pattern: /\b[2-9]\d{3}[\s-]?\d{4}[\s-]?\d{4}\b/gu,
    contextKeywords: [
      "aadhaar", "aadhar", "uid", "uidai",
      "unique identification", "identity", "biometric"
    ],
    baseScore: 0.7,
    validate: (match) => {
      const digits = match.replace(/[\s-]/gu, "");
      if (digits.length !== 12) return false;
      return verhoeffCheck(digits);
    }
  },
  {
    entityType: "PASSPORT_INDIA",
    // Indian passport: 1 uppercase letter followed by 7 digits
    pattern: /\b[A-Z][0-9]{7}\b/giu,
    contextKeywords: [
      "passport", "travel document", "immigration",
      "visa", "ministry of external affairs"
    ],
    baseScore: 0.6
  }
];

// --- Context scoring ------------------------------------------------------

const CONTEXT_WINDOW = 100; // characters around the match to scan for context

const computeContextBoost = (
  text: string,
  start: number,
  end: number,
  keywords: string[]
): number => {
  const windowStart = Math.max(0, start - CONTEXT_WINDOW);
  const windowEnd = Math.min(text.length, end + CONTEXT_WINDOW);
  const surrounding = text.slice(windowStart, windowEnd).toLowerCase();

  let boost = 0;
  for (const keyword of keywords) {
    if (surrounding.includes(keyword.toLowerCase())) {
      boost += 0.15;
      break; // one keyword match is enough to boost
    }
  }

  return boost;
};

// --- Public API -----------------------------------------------------------

/**
 * Detect PII entities in the given text using Presidio-compatible recognizers.
 * Returns entities sorted by position (start offset).
 */
export const detectEntities = (text: string): PresidioEntity[] => {
  const entities: PresidioEntity[] = [];

  for (const recognizer of recognizers) {
    // Reset regex state for global patterns
    recognizer.pattern.lastIndex = 0;

    let match: RegExpExecArray | null;
    while ((match = recognizer.pattern.exec(text)) !== null) {
      const matchedText = match[0];
      const start = match.index;
      const end = start + matchedText.length;

      // Run optional validator
      if (recognizer.validate && !recognizer.validate(matchedText)) {
        continue;
      }

      const contextBoost = computeContextBoost(
        text,
        start,
        end,
        recognizer.contextKeywords
      );

      const score = Math.min(1.0, recognizer.baseScore + contextBoost);

      entities.push({
        entity_type: recognizer.entityType,
        start,
        end,
        score,
        text: matchedText
      });
    }
  }

  // Sort by position
  entities.sort((a, b) => a.start - b.start);

  return entities;
};

/**
 * Replace detected entities with placeholder tokens (e.g., <AADHAAR>).
 * Processes entities in reverse order to preserve offsets.
 */
export const anonymize = (
  text: string,
  entities: PresidioEntity[]
): string => {
  // Sort by start descending so replacements don't shift earlier offsets
  const sorted = [...entities].sort((a, b) => b.start - a.start);

  let result = text;
  for (const entity of sorted) {
    const placeholder = `<${entity.entity_type}>`;
    result = result.slice(0, entity.start) + placeholder + result.slice(entity.end);
  }

  return result;
};
