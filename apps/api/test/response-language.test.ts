import { describe, expect, it } from "vitest";
import {
  buildLanguageInstruction,
  detectResponseLanguage,
  detectTextLanguage
} from "@federis/contracts";

describe("detectResponseLanguage", () => {
  it.each([
    ["नमस्ते, मेरा KYC कब अपडेट होगा?", "hi", false],
    ["माझे खाते कसे उघडायचे आहे?", "mr", false],
    ["তোমার নাম কি?", "bn", false],
    ["உங்கள் பெயர் என்ன?", "ta", false],
    ["మీ పేరు ఏమిటి?", "te", false],
    ["ನಿಮ್ಮ ಹೆಸರು ಏನು?", "kn", false],
    ["നിങ്ങളുടെ പേര് എന്താണ്?", "ml", false],
    ["ਤੁਹਾਡਾ ਨਾਮ ਕੀ ਹੈ?", "pa", false],
    ["તમારું નામ શું છે?", "gu", false],
    ["آپ کا نام کیا ہے؟", "ur", false],
    ["你叫什么名字？", "zh", false]
  ])("detects %s by script", (text, code, romanized) => {
    const language = detectResponseLanguage(text);
    expect(language.code).toBe(code);
    expect(language.romanized).toBe(romanized);
  });

  it("detects romanized Hindi that script analysis alone reads as English (live chat: 'kaise ho tum?')", () => {
    const language = detectResponseLanguage("kaise ho tum?");
    expect(language).toMatchObject({ code: "hi", romanized: true, script: "Latin", source: "romanized_lexicon" });
    expect(detectResponseLanguage("mujhe KYC policy ke baare mein batao").code).toBe("hi");
  });

  it("keeps ordinary English as English", () => {
    for (const text of [
      "What is the minimum KYC refresh period for high-risk customers?",
      "Can you explain how the main branch handles accounts to me?",
      "Please draft an email to the compliance team"
    ]) {
      expect(detectResponseLanguage(text)).toMatchObject({ code: "en", romanized: false });
    }
  });

  it("honors an explicit request over the script the user typed in", () => {
    expect(detectResponseLanguage("Explain repo rate in Tamil please").code).toBe("ta");
    expect(detectResponseLanguage("hindi mein batao KYC kya hai")).toMatchObject({ code: "hi", romanized: false });
    expect(detectResponseLanguage("KYC क्या है? english में बताओ").code).toBe("en");
    expect(detectResponseLanguage("reply in hinglish")).toMatchObject({ code: "hi", romanized: true });
  });

  it("carries a standing request and the conversation's language into turns with no signal of their own", () => {
    expect(detectResponseLanguage("ok thanks", ["kaise ho tum?"])).toMatchObject({ code: "hi", source: "conversation" });
    expect(detectResponseLanguage("What about medium-risk customers?", ["Please answer in Marathi from now on"]).code).toBe("mr");
    expect(detectResponseLanguage("ok")).toMatchObject({ code: "en", source: "default" });
  });

  it("a new native-script turn overrides an earlier explicit request", () => {
    expect(detectResponseLanguage("உங்கள் பெயர் என்ன?", ["answer in hindi"]).code).toBe("ta");
  });

  it("detectTextLanguage returns undefined for text with no language signal", () => {
    expect(detectTextLanguage("12345 ?")).toBeUndefined();
    expect(detectTextLanguage("ok")).toBeUndefined();
  });
});

describe("buildLanguageInstruction", () => {
  it("is empty for English so English prompts are unchanged", () => {
    expect(buildLanguageInstruction(undefined)).toBe("");
    expect(buildLanguageInstruction(detectResponseLanguage("What is KYC?"))).toBe("");
  });

  it("names the language and script, and keeps Hinglish in Latin script", () => {
    expect(buildLanguageInstruction(detectResponseLanguage("KYC क्या है?"))).toContain("Reply in Hindi (हिन्दी), written in Devanagari script");
    const hinglish = buildLanguageInstruction(detectResponseLanguage("kaise ho tum?"));
    expect(hinglish).toBe(
      "Reply in Hinglish: Hindi words written in English (Roman) letters, like the user writes. Never use Devanagari script."
    );
    // No example sentence: a 1B model replied to "kaise ho tum?" with the
    // example itself ("Aapka KYC 2 saal mein update hona chahiye.").
    expect(hinglish).not.toMatch(/e\.g\.|"|\[1\]/u);
    expect(buildLanguageInstruction(detectResponseLanguage("KYC क्या है?"))).not.toContain("[1]");
  });
});
