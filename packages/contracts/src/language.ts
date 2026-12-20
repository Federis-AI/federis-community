// Response-language detection shared by apps/api (which detects it once per
// chat turn) and apps/inference-gateway (which turns it into a prompt
// instruction for every runtime). Pure TypeScript, no dependencies — it has
// to run air-gapped.
//
// Order of precedence, strongest first:
//   1. An explicit request in the current turn ("answer in Tamil",
//      "hindi mein batao", "हिंदी में").
//   2. The current turn's own script (Devanagari, Tamil, Arabic, Han...).
//   3. Romanized Hindi (Hinglish) — Latin script, Hindi words. Script
//      analysis alone reads "kaise ho tum?" as English.
//   4. An explicit request earlier in the conversation, then the language
//      of the most recent user turn — so "ok thanks" after a Hindi
//      exchange is still answered in Hindi.
//   5. English.

import { z } from "zod/v3";

export const ResponseLanguageSchema = z.object({
  /** ISO 639-1 (or BCP-47 base) code, e.g. "hi", "ta", "en". */
  code: z.string().min(2).max(8),
  /** English name of the language, e.g. "Hindi". */
  name: z.string().min(1),
  /** Script the reply should be written in, e.g. "Devanagari", "Latin". */
  script: z.string().min(1),
  /** True when the language is written in Latin script instead of its own (Hinglish). */
  romanized: z.boolean(),
  source: z.enum(["explicit_request", "script", "romanized_lexicon", "conversation", "default"]),
  confidence: z.number().min(0).max(1)
});
export type ResponseLanguage = z.infer<typeof ResponseLanguageSchema>;

type LanguageInfo = { code: string; name: string; script: string; nativeName: string };

const LANGUAGES: Record<string, LanguageInfo> = {
  en: { code: "en", name: "English", script: "Latin", nativeName: "English" },
  hi: { code: "hi", name: "Hindi", script: "Devanagari", nativeName: "हिन्दी" },
  mr: { code: "mr", name: "Marathi", script: "Devanagari", nativeName: "मराठी" },
  ne: { code: "ne", name: "Nepali", script: "Devanagari", nativeName: "नेपाली" },
  bn: { code: "bn", name: "Bengali", script: "Bengali", nativeName: "বাংলা" },
  as: { code: "as", name: "Assamese", script: "Bengali", nativeName: "অসমীয়া" },
  pa: { code: "pa", name: "Punjabi", script: "Gurmukhi", nativeName: "ਪੰਜਾਬੀ" },
  gu: { code: "gu", name: "Gujarati", script: "Gujarati", nativeName: "ગુજરાતી" },
  or: { code: "or", name: "Odia", script: "Odia", nativeName: "ଓଡ଼ିଆ" },
  ta: { code: "ta", name: "Tamil", script: "Tamil", nativeName: "தமிழ்" },
  te: { code: "te", name: "Telugu", script: "Telugu", nativeName: "తెలుగు" },
  kn: { code: "kn", name: "Kannada", script: "Kannada", nativeName: "ಕನ್ನಡ" },
  ml: { code: "ml", name: "Malayalam", script: "Malayalam", nativeName: "മലയാളം" },
  si: { code: "si", name: "Sinhala", script: "Sinhala", nativeName: "සිංහල" },
  ur: { code: "ur", name: "Urdu", script: "Arabic", nativeName: "اردو" },
  ar: { code: "ar", name: "Arabic", script: "Arabic", nativeName: "العربية" },
  zh: { code: "zh", name: "Chinese", script: "Han", nativeName: "中文" },
  ja: { code: "ja", name: "Japanese", script: "Japanese", nativeName: "日本語" },
  ko: { code: "ko", name: "Korean", script: "Hangul", nativeName: "한국어" },
  th: { code: "th", name: "Thai", script: "Thai", nativeName: "ไทย" },
  ru: { code: "ru", name: "Russian", script: "Cyrillic", nativeName: "Русский" },
  fr: { code: "fr", name: "French", script: "Latin", nativeName: "Français" },
  de: { code: "de", name: "German", script: "Latin", nativeName: "Deutsch" },
  es: { code: "es", name: "Spanish", script: "Latin", nativeName: "Español" }
};

// ── Script analysis ─────────────────────────────────────────────────────

type ScriptId =
  | "LATIN" | "DEVANAGARI" | "BENGALI" | "GURMUKHI" | "GUJARATI" | "ODIA" | "TAMIL" | "TELUGU"
  | "KANNADA" | "MALAYALAM" | "SINHALA" | "ARABIC" | "HAN" | "KANA" | "HANGUL" | "THAI" | "CYRILLIC";

// Unicode 15 block ranges.
const SCRIPT_RANGES: Array<[ScriptId, number, number]> = [
  ["DEVANAGARI", 0x0900, 0x097f], ["DEVANAGARI", 0xa8e0, 0xa8ff],
  ["BENGALI", 0x0980, 0x09ff], ["GURMUKHI", 0x0a00, 0x0a7f], ["GUJARATI", 0x0a80, 0x0aff],
  ["ODIA", 0x0b00, 0x0b7f], ["TAMIL", 0x0b80, 0x0bff], ["TELUGU", 0x0c00, 0x0c7f],
  ["KANNADA", 0x0c80, 0x0cff], ["MALAYALAM", 0x0d00, 0x0d7f], ["SINHALA", 0x0d80, 0x0dff],
  ["ARABIC", 0x0600, 0x06ff], ["ARABIC", 0x0750, 0x077f], ["ARABIC", 0xfb50, 0xfdff], ["ARABIC", 0xfe70, 0xfeff],
  ["HAN", 0x4e00, 0x9fff], ["HAN", 0x3400, 0x4dbf],
  ["KANA", 0x3040, 0x30ff], ["HANGUL", 0xac00, 0xd7af], ["HANGUL", 0x1100, 0x11ff],
  ["THAI", 0x0e00, 0x0e7f], ["CYRILLIC", 0x0400, 0x04ff]
];

const scriptOf = (cp: number): ScriptId | undefined => {
  if ((cp >= 0x41 && cp <= 0x5a) || (cp >= 0x61 && cp <= 0x7a) || (cp >= 0xc0 && cp <= 0x24f)) return "LATIN";
  for (const [script, start, end] of SCRIPT_RANGES) {
    if (cp >= start && cp <= end) return script;
  }
  return undefined;
};

const countScripts = (text: string): { counts: Map<ScriptId, number>; letters: number } => {
  const counts = new Map<ScriptId, number>();
  let letters = 0;
  for (const char of text) {
    const script = scriptOf(char.codePointAt(0) ?? 0);
    if (!script) continue;
    letters += 1;
    counts.set(script, (counts.get(script) ?? 0) + 1);
  }
  return { counts, letters };
};

// Languages sharing a script are told apart by high-frequency words that
// the other language doesn't use.
const MARATHI_MARKERS = /(?:^|[\s,.?!])(आहे|आहेत|आणि|नाही|काय|मला|तुम्ही|तुमचे|कसे|कशी|माझे|आम्ही|होते|करा|सांगा)(?=$|[\s,.?!])/u;
const NEPALI_MARKERS = /(?:^|[\s,.?!])(छ|छन्|छैन|हुनुहुन्छ|तपाईं|तपाईंको|गर्नुहोस्|हुन्छ|भयो|मलाई)(?=$|[\s,.?!])/u;
const URDU_LETTERS = /[ٹڈڑںےۓہھ]/u;
const ASSAMESE_LETTERS = /[ৰৱ]/u;

const languageForScript = (script: ScriptId, text: string): LanguageInfo => {
  switch (script) {
    case "DEVANAGARI":
      if (MARATHI_MARKERS.test(text)) return LANGUAGES.mr!;
      if (NEPALI_MARKERS.test(text)) return LANGUAGES.ne!;
      return LANGUAGES.hi!;
    case "BENGALI":
      return ASSAMESE_LETTERS.test(text) ? LANGUAGES.as! : LANGUAGES.bn!;
    case "GURMUKHI": return LANGUAGES.pa!;
    case "GUJARATI": return LANGUAGES.gu!;
    case "ODIA": return LANGUAGES.or!;
    case "TAMIL": return LANGUAGES.ta!;
    case "TELUGU": return LANGUAGES.te!;
    case "KANNADA": return LANGUAGES.kn!;
    case "MALAYALAM": return LANGUAGES.ml!;
    case "SINHALA": return LANGUAGES.si!;
    case "ARABIC": return URDU_LETTERS.test(text) ? LANGUAGES.ur! : LANGUAGES.ar!;
    case "HAN": return LANGUAGES.zh!;
    case "KANA": return LANGUAGES.ja!;
    case "HANGUL": return LANGUAGES.ko!;
    case "THAI": return LANGUAGES.th!;
    case "CYRILLIC": return LANGUAGES.ru!;
    case "LATIN": return LANGUAGES.en!;
  }
};

// ── Romanized Hindi (Hinglish) ──────────────────────────────────────────

// Words that are Hindi in Latin script and not (common) English words.
// Deliberately excludes ambiguous tokens like "main", "to", "me", "par",
// "the", "hi" so ordinary English never trips it.
const HINGLISH_STRONG = new Set([
  "hai", "hain", "kya", "kaise", "kaisa", "kaisi", "nahi", "nahin", "nhi", "mujhe", "mujhko", "tum", "tumhara",
  "tumhari", "tumhe", "aap", "aapka", "aapki", "aapko", "kyun", "kyon", "kyu", "kaun", "kab", "kahan", "kitna",
  "kitni", "kitne", "batao", "bataiye", "bataye", "samjhao", "samjhaiye", "chahiye", "raha", "rahi", "rahe",
  "karna", "karo", "kariye", "karein", "hota", "hoti", "hote", "theek", "thik", "accha", "acha", "achha", "haan",
  "haa", "yaar", "kripya", "dhanyavad", "dhanyawad", "shukriya", "namaste", "namaskar", "mera", "meri", "mere",
  "hum", "humein", "hamara", "hamari", "woh", "yeh", "unka", "uska", "iska", "kuch", "sab", "bahut", "zyada",
  "jyada", "abhi", "aaj", "kal", "matlab", "wala", "wali", "liye", "lekin", "aur", "bhi", "sirf", "kaafi", "bilkul",
  "samajh", "pata", "bolo", "boliye", "suno", "dijiye", "milega", "sakta", "sakti", "sakte", "gaya", "gayi"
]);
// Common in Hinglish but also plausible in other text — count only alongside a strong word.
const HINGLISH_WEAK = new Set(["ho", "ka", "ki", "ke", "ko", "se", "mein", "hu", "hoon", "ye", "wo", "na", "tha", "thi"]);

const latinWords = (text: string): string[] => text.toLowerCase().match(/[a-z]+/gu) ?? [];

const hinglishScore = (text: string): { strong: number; weak: number; words: number } => {
  const words = latinWords(text);
  let strong = 0;
  let weak = 0;
  for (const word of words) {
    if (HINGLISH_STRONG.has(word)) strong += 1;
    else if (HINGLISH_WEAK.has(word)) weak += 1;
  }
  return { strong, weak, words: words.length };
};

const looksHinglish = (text: string): boolean => {
  const { strong, weak, words } = hinglishScore(text);
  if (words === 0 || strong === 0) return false;
  // Short turns ("kaise ho?", "kya hai") need one strong word; longer ones
  // need Hindi to be a real share of the sentence, so an English sentence
  // quoting one Hindi word stays English.
  return words <= 4 ? true : (strong + weak) / words >= 0.3 && strong >= 2;
};

// ── Explicit "answer in X" requests ─────────────────────────────────────

const LANGUAGE_NAME_ALIASES: Array<[RegExp, string]> = [
  [/\b(english|angrezi|angreji)\b|अंग्रेज़ी|अंग्रेजी|इंग्लिश/u, "en"],
  [/\bhinglish\b/u, "hi-Latn"],
  [/\b(hindi)\b|हिंदी|हिन्दी/u, "hi"],
  [/\bmarathi\b|मराठी/u, "mr"],
  [/\bnepali\b|नेपाली/u, "ne"],
  [/\b(bengali|bangla)\b|বাংলা/u, "bn"],
  [/\bassamese\b/u, "as"],
  [/\b(punjabi|panjabi)\b|ਪੰਜਾਬੀ/u, "pa"],
  [/\bgujarati\b|ગુજરાતી/u, "gu"],
  [/\b(odia|oriya)\b/u, "or"],
  [/\btamil\b|தமிழ்/u, "ta"],
  [/\btelugu\b|తెలుగు/u, "te"],
  [/\bkannada\b|ಕನ್ನಡ/u, "kn"],
  [/\bmalayalam\b|മലയാളം/u, "ml"],
  [/\bsinhala\b/u, "si"],
  [/\burdu\b|اردو/u, "ur"],
  [/\barabic\b/u, "ar"],
  [/\b(chinese|mandarin)\b/u, "zh"],
  [/\bjapanese\b/u, "ja"],
  [/\bkorean\b/u, "ko"],
  [/\bthai\b/u, "th"],
  [/\brussian\b/u, "ru"],
  [/\bfrench\b/u, "fr"],
  [/\bgerman\b/u, "de"],
  [/\bspanish\b/u, "es"]
];

// "answer/reply/respond/write/explain/tell/translate ... in <lang>",
// "in <lang> please", "<lang> mein/me batao", "<lang> में".
const EXPLICIT_REQUEST_PATTERNS = [
  /\b(answer|reply|respond|write|explain|tell|translate|say|speak|talk|summari[sz]e|describe)\b[^.?!\n]{0,40}\b(in|into)\s{1,4}([a-z]{1,64})/iu,
  /\bin\s{1,4}([a-z]{1,64})\s{1,4}(please|pls|only)\b/iu,
  /\b([a-z]{1,64})\s{1,4}(mein|me|mai)\s{1,4}(batao|bataiye|bolo|likho|samjhao|jawab|reply)/iu,
  /([^\s]{1,64})\s{1,4}में\s{0,4}(बताओ|बताइए|बताएं|लिखो|लिखिए|जवाब|समझाओ|समझाइए|उत्तर)?/u
];

const explicitRequestedLanguage = (text: string): string | undefined => {
  const lower = text.slice(0, 2000).toLowerCase();
  for (const pattern of EXPLICIT_REQUEST_PATTERNS) {
    const match = lower.match(pattern);
    if (!match) continue;
    const phrase = match[0];
    for (const [alias, code] of LANGUAGE_NAME_ALIASES) {
      if (alias.test(phrase)) return code;
    }
  }
  return undefined;
};

// ── Public API ──────────────────────────────────────────────────────────

const toResult = (
  info: LanguageInfo,
  source: ResponseLanguage["source"],
  confidence: number,
  romanized = false
): ResponseLanguage => ({
  code: info.code,
  name: info.name,
  script: romanized ? "Latin" : info.script,
  romanized,
  source,
  confidence: Math.round(Math.min(1, Math.max(0, confidence)) * 100) / 100
});

const fromCode = (code: string, source: ResponseLanguage["source"], confidence: number): ResponseLanguage =>
  code === "hi-Latn"
    ? toResult(LANGUAGES.hi!, source, confidence, true)
    : toResult(LANGUAGES[code] ?? LANGUAGES.en!, source, confidence);

/**
 * Canonical ResponseLanguage for a code another component decided on (the
 * LLM intent router); undefined for a code this module doesn't know, so a
 * made-up value never reaches a prompt.
 */
export const responseLanguageFromCode = (
  code: string,
  romanized: boolean,
  source: ResponseLanguage["source"],
  confidence: number
): ResponseLanguage | undefined => {
  const info = LANGUAGES[code.toLowerCase().split(/[-_]/u)[0] ?? ""];
  return info ? toResult(info, source, confidence, romanized && info.script !== "Latin") : undefined;
};

/** Language of one piece of text on its own; undefined when it carries no signal (numbers, "ok", "?"). */
export const detectTextLanguage = (text: string): ResponseLanguage | undefined => {
  const explicit = explicitRequestedLanguage(text);
  if (explicit) return fromCode(explicit, "explicit_request", 0.95);

  const { counts, letters } = countScripts(text);
  if (letters === 0) return undefined;
  let dominant: ScriptId = "LATIN";
  let dominantCount = 0;
  for (const [script, count] of counts) {
    if (script !== "LATIN" && count > dominantCount) {
      dominant = script;
      dominantCount = count;
    }
  }
  // Any meaningful share of a non-Latin script decides it: code-mixed
  // "मुझे KYC policy बताओ" is Hindi, not English.
  if (dominantCount > 0 && dominantCount / letters >= 0.2) {
    return toResult(languageForScript(dominant, text), "script", dominantCount / letters);
  }
  if (looksHinglish(text)) {
    const { strong, weak, words } = hinglishScore(text);
    return toResult(LANGUAGES.hi!, "romanized_lexicon", Math.min(0.95, 0.5 + (strong + weak) / Math.max(words, 1) / 2), true);
  }
  // Too little Latin text to call it English with any confidence.
  if (latinWords(text).length < 3) return undefined;
  return toResult(LANGUAGES.en!, "script", 0.7);
};

/**
 * The language the assistant should answer this turn in. `history` is the
 * conversation's prior user turns, oldest first (assistant turns carry no
 * signal about the user's language).
 */
export const detectResponseLanguage = (currentTurn: string, priorUserTurns: string[] = []): ResponseLanguage => {
  const current = detectTextLanguage(currentTurn);
  if (current && (current.source === "explicit_request" || current.code !== "en")) return current;

  // A standing "please answer in X" earlier in the conversation holds until
  // the user writes in a different script.
  for (let index = priorUserTurns.length - 1; index >= 0; index -= 1) {
    const explicit = explicitRequestedLanguage(priorUserTurns[index] ?? "");
    if (explicit) return { ...fromCode(explicit, "conversation", 0.8) };
  }

  if (current) return current;

  // Nothing to go on in this turn ("ok", "thanks", "?") — keep the language
  // of the most recent user turn that had one.
  for (let index = priorUserTurns.length - 1; index >= 0; index -= 1) {
    const prior = detectTextLanguage(priorUserTurns[index] ?? "");
    if (prior) return { ...prior, source: "conversation", confidence: Math.min(prior.confidence, 0.7) };
  }
  return toResult(LANGUAGES.en!, "default", 0.5);
};

export const isEnglish = (language: ResponseLanguage | undefined): boolean =>
  !language || (language.code === "en" && !language.romanized);

/**
 * Prompt instruction telling a model which language to answer in; empty
 * for English, so English prompts stay exactly as they were.
 */
export const buildLanguageInstruction = (language: ResponseLanguage | undefined): string => {
  if (isEnglish(language)) return "";
  const info = LANGUAGES[language!.code];
  // Short and example-free, measured live on Llama-3.2-1B-Instruct: an
  // example sentence was copied verbatim as the answer ("Aapka KYC 2 saal
  // mein update hona chahiye." to "kaise ho tum?"), "citation markers like
  // [1]" produced "[1] Hum dono [2] ...", and the longer "Latin (Roman)
  // script ... do not switch to Devanagari" wording got Devanagari replies
  // 6/6. This wording got Hinglish in Roman letters 6/6.
  const keep = "Keep product names, technical terms, numbers, amounts and dates exactly as they are.";
  if (language!.romanized) {
    const label =
      language!.code === "hi"
        ? "Hinglish: Hindi words written in English (Roman) letters"
        : `${language!.name} words written in English (Roman) letters`;
    return `Reply in ${label}, like the user writes. Never use ${info?.script ?? "the native"} script.`;
  }
  return [
    `Reply in ${language!.name} (${info?.nativeName ?? language!.name}), written in ${language!.script} script, because that is the language the user is using.`,
    "Do not reply in English unless the user asks.",
    keep
  ].join(" ");
};

/** Human-readable target for a translation prompt, e.g. "Hindi (हिन्दी, Devanagari script)". */
export const describeLanguage = (language: ResponseLanguage): string => {
  if (language.romanized) return `${language.name} written in Latin (Roman) script (Hinglish)`;
  const info = LANGUAGES[language.code];
  return `${language.name} (${info?.nativeName ?? language.name}, ${language.script} script)`;
};
