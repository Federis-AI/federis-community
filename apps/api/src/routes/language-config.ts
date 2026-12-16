// Indic Language Support Configuration Route
// GET /api/admin/language/config

import type { FastifyPluginAsync } from "fastify";

import { requireRoles } from "./access-control.js";

const SUPPORTED_INDIC_SCRIPTS = [
  {
    script: "DEVANAGARI",
    languages: ["Hindi (hi)", "Marathi (mr)", "Sanskrit (sa)", "Nepali (ne)"],
    unicodeRange: "U+0900–U+097F",
    piiMaskingEnabled: true,
    systemPromptHintEnabled: true
  },
  {
    script: "BENGALI",
    languages: ["Bengali (bn)", "Assamese (as)"],
    unicodeRange: "U+0980–U+09FF",
    piiMaskingEnabled: false,
    systemPromptHintEnabled: true
  },
  {
    script: "GUJARATI",
    languages: ["Gujarati (gu)"],
    unicodeRange: "U+0A80–U+0AFF",
    piiMaskingEnabled: false,
    systemPromptHintEnabled: true
  },
  {
    script: "GURMUKHI",
    languages: ["Punjabi (pa)"],
    unicodeRange: "U+0A00–U+0A7F",
    piiMaskingEnabled: false,
    systemPromptHintEnabled: true
  },
  {
    script: "KANNADA",
    languages: ["Kannada (kn)"],
    unicodeRange: "U+0C80–U+0CFF",
    piiMaskingEnabled: false,
    systemPromptHintEnabled: true
  },
  {
    script: "MALAYALAM",
    languages: ["Malayalam (ml)"],
    unicodeRange: "U+0D00–U+0D7F",
    piiMaskingEnabled: false,
    systemPromptHintEnabled: true
  },
  {
    script: "ODIA",
    languages: ["Odia (or)"],
    unicodeRange: "U+0B00–U+0B7F",
    piiMaskingEnabled: false,
    systemPromptHintEnabled: true
  },
  {
    script: "TAMIL",
    languages: ["Tamil (ta)"],
    unicodeRange: "U+0B80–U+0BFF",
    piiMaskingEnabled: false,
    systemPromptHintEnabled: true
  },
  {
    script: "TELUGU",
    languages: ["Telugu (te)"],
    unicodeRange: "U+0C00–U+0C7F",
    piiMaskingEnabled: false,
    systemPromptHintEnabled: true
  }
];

export const languageConfigRoutes: FastifyPluginAsync = async (app) => {
  const auth = {
    preHandler: requireRoles(
      ["PLATFORM_ADMIN", "COMPLIANCE", "AUDITOR"],
      "language-config"
    )
  };

  app.get("/api/admin/language/config", auth, async (_request, reply) => {
    return reply.status(200).send({
      indicLanguageSupportEnabled: true,
      detectionMethod: "unicode-block-analysis",
      detectionLibrary: "built-in (zero external dependencies)",
      piiMaskingScripts: SUPPORTED_INDIC_SCRIPTS.filter(
        (s) => s.piiMaskingEnabled
      ).map((s) => s.script),
      systemPromptHintScripts: SUPPORTED_INDIC_SCRIPTS.filter(
        (s) => s.systemPromptHintEnabled
      ).map((s) => s.script),
      supportedScripts: SUPPORTED_INDIC_SCRIPTS,
      devanagariDigitNormalization: true,
      devanagariAadhaarMaskingEnabled: true,
      devanagariPhoneMaskingEnabled: true,
      minimumIndicCharRatioForDetection: 0.05,
      systemPromptLanguageHintTemplate:
        "The user's query appears to be in {language} ({script} script). Please respond in the same language if possible."
    });
  });
};
