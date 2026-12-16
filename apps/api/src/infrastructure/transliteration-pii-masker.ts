// Devanagari PII Masker — masks Aadhaar and phone patterns written in
// Devanagari digit (Devnagari numerals U+0966–U+096F) form.
//
// The built-in piiMaskers in guardrails-engine.ts only cover ASCII digits.
// This module adds a second pass for text written entirely (or partly) in
// Devanagari digits, which is common in Hindi/Marathi banking correspondence.

// ── Devanagari digit normalization ───────────────────────────────────────────
// Devanagari digits: ० (0x0966) through ९ (0x096F)

export const devanagariToAsciiDigits = (text: string): string =>
  text.replace(/[०-९]/gu, (ch) =>
    String(ch.codePointAt(0)! - 0x0966)
  );

/**
 * Detect whether a string contains Devanagari digit characters.
 */
export const hasDevanagariDigits = (text: string): boolean =>
  /[०-९]/u.test(text);

// ── Patterns (operate on ASCII-normalised copy) ───────────────────────────────

/**
 * Mask Aadhaar numbers and Indian phone numbers that are written using
 * Devanagari digits.  The function normalises a working copy to ASCII
 * digits for detection, applies masks at the same character offsets, then
 * returns the masked original-script text.
 *
 * Masking is applied only to spans that contain Devanagari digits so that
 * the non-Devanagari portions of mixed text are left untouched (they are
 * handled by the main ASCII maskers already).
 */
export type MaskingResult = {
  masked: string;
  aadhaarCount: number;
  phoneCount: number;
};

// Aadhaar: 12 digits optionally separated by spaces or hyphens
const AADHAAR_ASCII =
  /\b\d{4}[\s-]?\d{4}[\s-]?\d{4}\b/gu;

// Indian phone: +91 / 0 prefix + 10-digit mobile starting with 6–9
const PHONE_ASCII =
  /\b(?:\+?91[\s-]?)?[6-9]\d{9}\b/gu;

export const maskDevanagariPii = (text: string): MaskingResult => {
  if (!hasDevanagariDigits(text)) {
    return { masked: text, aadhaarCount: 0, phoneCount: 0 };
  }

  // Build a normalised (ASCII-digit) version for pattern matching
  const normalised = devanagariToAsciiDigits(text);
  const chars = Array.from(text); // split by Unicode code point

  let aadhaarCount = 0;
  let phoneCount = 0;

  /**
   * Apply a mask pattern on the normalised string and mark the corresponding
   * spans in the original-script character array.
   */
  const applyMask = (
    pattern: RegExp,
    replacement: string,
    counter: () => void
  ): void => {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(normalised)) !== null) {
      // Only act if the span in the original string actually contains
      // Devanagari digits (avoids double-masking already-ASCII spans)
      const originalSpan = chars
        .slice(match.index, match.index + match[0].length)
        .join("");
      if (!hasDevanagariDigits(originalSpan)) {
        continue;
      }
      // Replace each character in the span with the replacement placeholder
      // (we replace the whole span atomically by zeroing out char-by-char
      // and inserting the placeholder at the start index)
      for (let i = match.index; i < match.index + match[0].length; i++) {
        chars[i] = "";
      }
      chars[match.index] = replacement;
      counter();
    }
  };

  applyMask(AADHAAR_ASCII, "[REDACTED_AADHAAR]", () => { aadhaarCount++; });
  applyMask(PHONE_ASCII, "[REDACTED_PHONE]", () => { phoneCount++; });

  return {
    masked: chars.join(""),
    aadhaarCount,
    phoneCount
  };
};
