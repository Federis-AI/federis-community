// Shared message classifiers used by both apps/inference-gateway (prompt
// construction) and apps/api's QueryService (hallucination-shield gating) —
// both need to agree on the exact same definitions, so they live here once
// rather than as two copies that can drift apart.
//
// isConversationalMessage: plain small talk ("hello", "thanks", "how are
// you") that carries no factual assertion — the model should respond
// naturally instead of being told to "answer only from grounded evidence"
// for a bare greeting, and the reply shouldn't be split into "claims" and
// refused for having zero supporting citations. Deliberately narrow
// (whole-message match only) so it never exempts/alters a real question
// that happens to open with "hi, can you also tell me...".
const CONVERSATIONAL_PATTERNS = [
  /^(hi|hello|hey|hiya|yo|namaste)[\s!.]*$/iu,
  /^good\s*(morning|afternoon|evening|night)[\s!.]*$/iu,
  /^(how\s*are\s*you|what'?s\s*up|how'?s\s*it\s*going)[\s?!.]*$/iu,
  /^(thanks?|thank\s*you|thx|ty)[\s!.]*$/iu,
  /^(bye|goodbye|see\s*you|talk\s*later)[\s!.]*$/iu,
  /^(ok|okay|cool|nice|great|got\s*it|sure|sounds\s*good)[\s!.]*$/iu,
  /^test(ing)?[\s!.]*$/iu
];

// The chat route (apps/api/src/routes/chat.ts, buildQuestion()) never hands
// either caller the raw user message — it wraps it as part of a larger
// string: `[history]\n\n[attachments]\n\n[web]\n\n[user] <content>`. A plain
// "hello" arrives here as "[user] hello" (or with prior turns prepended), so
// a whole-string match against the bare greeting patterns never fired even
// though the classification logic itself was correct — this was the actual
// reason "hello" kept getting refused after the first fix. Pull out just the
// latest `[user] ...` turn before matching. Callers that pass a bare,
// unwrapped message (e.g. a direct API caller) are unaffected: no `[user]`
// tag means the whole message is used as-is.
// With conversation history present there can be several "[user] ..."
// occurrences (one per prior turn) — a plain (non-`/g`) match finds the
// FIRST one, which would misclassify based on an old turn instead of the
// current message. The leading greedy `[\s\S]*` forces the engine to
// consume the whole string first and backtrack to the LAST "[user]" tag.
// Exported so every classifier in this file applies it identically —
// callers that pass a bare, unwrapped message (e.g. a direct API caller)
// are unaffected: no "[user]" tag means the whole message is used as-is.
export const extractLatestUserTurn = (message: string): string => {
  const idx = message.lastIndexOf("[user]");
  return (idx === -1 ? message : message.slice(idx + 6)).trim();
};

export const isConversationalMessage = (message: string): boolean => {
  const normalized = extractLatestUserTurn(message);
  return normalized.length > 0 && CONVERSATIONAL_PATTERNS.some((re) => re.test(normalized));
};

// Topics where the model's own (frozen, un-updatable, occasionally wrong)
// parametric knowledge must never substitute for real retrieved evidence:
// anything regulated/financial-rate-specific, Federis/BankHQ-internal, tied
// to a specific customer/account, or inherently time-sensitive. Everything
// else — "what is Kubernetes", "explain accrual accounting", general
// technical/world knowledge — is exactly what a trained LLM already knows
// and should just answer directly, instead of refusing for lack of a
// document it never needed. This is deliberately a denylist, not an
// allowlist: the default is "the model may answer from its own knowledge",
// and only these categories opt back into strict evidence-only mode.
const GROUNDING_REQUIRED_PATTERNS = [
  // RBI / monetary policy / regulated financial rates — these change and a
  // stale trained-in number is exactly the kind of hallucination this
  // system exists to prevent.
  /\b(rbi|repo\s*rate|reverse\s*repo|mclr|base\s*rate|interest\s*rate|inflation\s*rate|slr|crr|npa|basel)\b/iu,
  // Live markets/prices — never safe from parametric knowledge alone.
  /\b(stock\s*market|share\s*price|nifty|sensex|crude\s*oil|gold\s*price|bitcoin|crypto\w*|exchange\s*rate|forex)\b/iu,
  // Time-sensitive / current-events — a trained model's knowledge has a
  // cutoff and can't know "today"/"latest" by definition.
  /\b(weather|temperature|forecast|\bnews\b|latest|current(ly)?|\btoday\b|this\s*(week|month|year))\b/iu,
  // Federis/BankHQ-internal or specific-customer/account data — must come
  // from governed internal documents, never invented.
  // NOTE: plural forms matter here — a trailing \b right after a bare
  // singular noun (e.g. "account") fails to match its plural ("accounts")
  // because the "s" is a word character, so \b never lands. "What is the
  // procedure for accounts opened for minors?" silently missed this whole
  // pattern until these were made plural-aware.
  /\b(federis|bankhq|kyc|aml|accounts?\s*(number|no|balance)?|transactions?|beneficiar(y|ies)|upi|ifsc|customers?|loans?\s*(eligibility|status)|credit\s*scores?)\b/iu,
  // Policy/circular/compliance documents — these are governed artifacts
  // with a specific authoritative text, not general knowledge to paraphrase.
  /\b(circular|internal\s*polic(y|ies)|compliance\s*(polic(y|ies)|requirement)|guideline|directive)\b/iu,
  // This platform also serves defense/intelligence deployments (see the
  // drone-activity/ISR/coalition-intelligence test fixtures elsewhere in
  // this codebase) — real operational/military status is never something a
  // trained model's general knowledge can answer; it's either a governed
  // document or nothing. "Explain what NATO is" is general knowledge;
  // "what is the current readiness status" is not, regardless of sector.
  /\b(readiness|deployment status|troop|fleet|submarine|warship|aircraft\s*carrier|squadron|garrison|installation|classified|clearance\s*level|mission\s*(brief|status)|operational\s*(status|tempo)|reconnaissance|surveillance|isr\b|sigint|humint|order\s*of\s*battle|threat\s*assessment|adversary|combat|casualt(y|ies))\b/iu,

  // ── Fail-safe broadening ──────────────────────────────────────────────
  // The categories above are topic keywords, which by construction can
  // never be exhaustive — a denylist misses whatever nobody thought to add
  // yet. These catch the *shape* of a claim that's risky regardless of
  // topic, so a not-yet-anticipated sensitive subject is still caught as
  // long as it looks like one of these patterns.

  // A specific currency amount, percentage, or basis-point figure — the
  // primary hallucination vector generally, not just for the named
  // financial categories above. Deliberately NOT "any digit" (that would
  // also catch "explain HTTP status 404" or "what year did WWII end" and
  // wrongly force those back into strict-evidence mode) — scoped to actual
  // monetary/rate-shaped numbers.
  /[₹$€£]\s?\d|\b\d+(\.\d+)?\s?(%|percent|bps|basis\s*points?|crore|lakh|rupees?|rs\.?|dollars?|usd|inr)\b|\bbasis\s*points?\b/iu,
  // "Current status/state of X" as a general pattern, not tied to any one
  // topic — asking for live state is inherently something a frozen
  // training snapshot cannot know, whatever the subject actually is.
  /\b(status\s*of|as\s*of\s*(today|now)|up[\s-]?to[\s-]?date|current\s*state|latest\s*(update|version|status))\b/iu,
  // Legal — a wrong answer on law/regulation/licensing is a real-world
  // liability risk, and jurisdiction-specific rules change; general
  // knowledge of "what a contract is" is fine, "is this action legal"
  // is not.
  /\b(is\s*it\s*legal|legal\s*advice|lawsuit|litigation|court\s*case|attorney|statute|regulat(ion|ory)\s*requirement|license\s*(requirement|renewal)|permit\s*(requirement|application)|visa\s*(requirement|status)|immigration\s*status)\b/iu,
  // Medical advice for a specific situation (dosage/prescription/diagnosis)
  // — general health education ("what is diabetes") stays general
  // knowledge; advice that could actually be acted on by someone must not
  // come from unverified parametric memory.
  /\b(dosage|dose\s*(of|for)|prescription|diagnos(is|e|ed)|drug\s*interaction|is\s*it\s*safe\s*to\s*take)\b/iu
];

export const requiresGroundedEvidence = (message: string): boolean => {
  const normalized = extractLatestUserTurn(message);
  return GROUNDING_REQUIRED_PATTERNS.some((re) => re.test(normalized));
};
