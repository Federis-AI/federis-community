// Comprehensive integration tests for Phase 1–4 features
import { describe, expect, it, vi } from "vitest";
import type { Pool } from "pg";
import { ConsentRegistry } from "../src/infrastructure/consent-registry.js";
import { ModelOutputMonitor } from "../src/infrastructure/model-output-monitor.js";
import { detectLanguage } from "../src/infrastructure/language-detector.js";
import {
  maskDevanagariPii,
  devanagariToAsciiDigits,
  hasDevanagariDigits
} from "../src/infrastructure/transliteration-pii-masker.js";

// ── Phase 1.3 — DPDP Consent Registry ────────────────────────────────────────

describe("ConsentRegistry — fail-closed (no pool)", () => {
  const registry = new ConsentRegistry(null, "test-secret");

  it("returns SERVICE_UNAVAILABLE when pool is null (fail-closed, not fail-open)", async () => {
    const result = await registry.check("t1", "cust_001", "LOAN_ORIGINATION");
    expect(result.allowed).toBe(false);
    if (!result.allowed) expect(result.reason).toBe("SERVICE_UNAVAILABLE");
  });

  it("denies all consent purposes when pool unavailable", async () => {
    const purposes = ["LOAN_ORIGINATION", "CREDIT_ASSESSMENT", "KYC_VERIFICATION",
      "FRAUD_DETECTION", "CUSTOMER_SUPPORT"] as const;
    for (const purpose of purposes) {
      const r = await registry.check("t1", "cust1", purpose);
      expect(r.allowed).toBe(false);
    }
  });

  it("setAvailable(false) denies without querying pool", async () => {
    const mockPool = { connect: vi.fn() } as unknown as Pool;
    const r = new ConsentRegistry(mockPool, "secret");
    r.setAvailable(false);
    const result = await r.check("t1", "c1", "ANALYTICS");
    expect(result.allowed).toBe(false);
    if (!result.allowed) expect(result.reason).toBe("SERVICE_UNAVAILABLE");
    expect(mockPool.connect).not.toHaveBeenCalled();
  });
});

describe("ConsentRegistry — Postgres-backed (mocked pool)", () => {
  const makePool = (currentRow: Record<string, string> | null) => {
    const client = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("set_config")) return { rows: [] };
        if (sql.includes("federis_consent_current")) {
          return { rows: currentRow ? [currentRow] : [] };
        }
        return { rows: [] };
      }),
      release: vi.fn()
    };
    return { connect: vi.fn().mockResolvedValue(client) } as unknown as Pool;
  };

  it("returns allowed=true for active non-expired consent", async () => {
    const futureExpiry = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
    const pool = makePool({ consent_id: "consent_abc", expires_at: futureExpiry });
    const registry = new ConsentRegistry(pool, "secret");
    const result = await registry.check("t1", "cust_001", "LOAN_ORIGINATION");
    expect(result.allowed).toBe(true);
    if (result.allowed) expect(result.consentId).toBe("consent_abc");
  });

  it("returns EXPIRED for past-expiry consent (fail-closed)", async () => {
    const pastExpiry = new Date(Date.now() - 1000).toISOString();
    const pool = makePool({ consent_id: "old", expires_at: pastExpiry });
    const registry = new ConsentRegistry(pool, "secret");
    const result = await registry.check("t1", "cust_001", "CREDIT_ASSESSMENT");
    expect(result.allowed).toBe(false);
    if (!result.allowed) expect(result.reason).toBe("EXPIRED");
  });

  it("returns NO_CONSENT when no row exists", async () => {
    const pool = makePool(null);
    const registry = new ConsentRegistry(pool, "secret");
    const result = await registry.check("t1", "cust_new", "LOAN_ORIGINATION");
    expect(result.allowed).toBe(false);
    if (!result.allowed) expect(result.reason).toBe("NO_CONSENT");
  });

  it("returns SERVICE_UNAVAILABLE on DB error (fail-closed)", async () => {
    const pool = { connect: vi.fn().mockRejectedValue(new Error("ECONNREFUSED")) } as unknown as Pool;
    const registry = new ConsentRegistry(pool, "secret");
    const result = await registry.check("t1", "c1", "ANALYTICS");
    expect(result.allowed).toBe(false);
    if (!result.allowed) expect(result.reason).toBe("SERVICE_UNAVAILABLE");
  });

  it("TTL cache avoids repeated DB calls", async () => {
    const pool = makePool({ consent_id: "c1", expires_at: new Date(Date.now() + 60_000).toISOString() });
    const registry = new ConsentRegistry(pool, "secret");
    await registry.check("t1", "cust1", "LOAN_ORIGINATION");
    await registry.check("t1", "cust1", "LOAN_ORIGINATION");
    expect(pool.connect).toHaveBeenCalledTimes(1);
  });
});

// ── Phase 2.3 — Model Output Anomaly Monitor ─────────────────────────────────

describe("ModelOutputMonitor", () => {
  it("returns healthy with zero samples", () => {
    const monitor = new ModelOutputMonitor();
    const snap = monitor.getHealth("model-a");
    expect(snap.sampleCount).toBe(0);
    expect(snap.healthy).toBe(true);
    expect(snap.anomalies).toHaveLength(0);
  });

  it("stays healthy with normal metrics", () => {
    const monitor = new ModelOutputMonitor();
    for (let i = 0; i < 100; i++) {
      monitor.record({
        modelId: "model-a", requestId: `req_${i}`,
        recordedAt: Date.now(), latencyMs: 300 + Math.random() * 200,
        outputLengthChars: 200, refused: i < 3, confidence: 0.85
      });
    }
    const snap = monitor.getHealth("model-a");
    expect(snap.sampleCount).toBe(100);
    expect(snap.healthy).toBe(true);
    expect(snap.refusalRate).toBeLessThan(0.1);
  });

  it("detects high refusal rate anomaly (> 30%)", () => {
    const monitor = new ModelOutputMonitor();
    for (let i = 0; i < 100; i++) {
      monitor.record({
        modelId: "model-b", requestId: `req_${i}`,
        recordedAt: Date.now(), latencyMs: 400, outputLengthChars: 150,
        refused: i < 40, confidence: 0.7  // 40% refusal
      });
    }
    const snap = monitor.getHealth("model-b");
    expect(snap.healthy).toBe(false);
    expect(snap.anomalies.some(a => /refusal/i.test(a))).toBe(true);
  });

  it("detects high latency anomaly (P95 > 10s)", () => {
    const monitor = new ModelOutputMonitor();
    for (let i = 0; i < 50; i++) {
      monitor.record({
        modelId: "model-c", requestId: `req_${i}`,
        recordedAt: Date.now(), latencyMs: 60_000, outputLengthChars: 200,
        refused: false, confidence: 0.85
      });
    }
    const snap = monitor.getHealth("model-c");
    expect(snap.healthy).toBe(false);
    expect(snap.anomalies.some(a => /latency/i.test(a))).toBe(true);
  });

  it("detects low average confidence anomaly (< 30%)", () => {
    const monitor = new ModelOutputMonitor();
    for (let i = 0; i < 50; i++) {
      monitor.record({
        modelId: "model-d", requestId: `req_${i}`,
        recordedAt: Date.now(), latencyMs: 300, outputLengthChars: 200,
        refused: false, confidence: 0.15  // very low
      });
    }
    const snap = monitor.getHealth("model-d");
    expect(snap.healthy).toBe(false);
    expect(snap.anomalies.some(a => /confidence/i.test(a))).toBe(true);
  });

  it("evicts samples outside the 1-hour window", () => {
    const monitor = new ModelOutputMonitor();
    const twoHoursAgo = Date.now() - 2 * 60 * 60 * 1000;
    monitor.record({
      modelId: "model-e", requestId: "old", recordedAt: twoHoursAgo,
      latencyMs: 200, outputLengthChars: 100, refused: true, confidence: 0.9
    });
    monitor.record({
      modelId: "model-e", requestId: "fresh", recordedAt: Date.now(),
      latencyMs: 200, outputLengthChars: 100, refused: false, confidence: 0.9
    });
    const snap = monitor.getHealth("model-e");
    expect(snap.sampleCount).toBe(1);
    expect(snap.refusalRate).toBe(0);
  });

  it("uses an approved baseline and triggers containment once", async () => {
    const repository = {
      saveSample: vi.fn(async () => undefined),
      getBaseline: vi.fn(async () => undefined),
      saveBaseline: vi.fn(async () => undefined),
      contain: vi.fn(async () => undefined)
    };
    const monitor = new ModelOutputMonitor(repository);
    await monitor.setBaseline({
      modelId: "model-f",
      tenantId: "tenant-a",
      minimumSampleSize: 5,
      maximumRefusalRate: 0.1,
      maximumP95LatencyMs: 1_000,
      minimumAverageConfidence: 0.8,
      autoContain: true,
      rollbackVersionId: "11111111-1111-4111-8111-111111111111",
      approvedBy: "mrmc-chair",
      approvedAt: new Date().toISOString()
    });

    for (let i = 0; i < 8; i++) {
      await monitor.record({
        modelId: "model-f",
        tenantId: "tenant-a",
        requestId: `req_${i}`,
        recordedAt: Date.now(),
        latencyMs: 2_000,
        outputLengthChars: 20,
        refused: true,
        confidence: 0.2
      });
    }

    expect(repository.contain).toHaveBeenCalledOnce();
    expect(monitor.getHealth("model-f", "tenant-a")).toMatchObject({
      healthy: false,
      containmentTriggered: true
    });
  });
});

// ── Phase 2.4 — Indic Language Detector ─────────────────────────────────────

describe("detectLanguage", () => {
  it("detects ASCII text as LATIN / not Indic", () => {
    const r = detectLanguage("What is the current RBI repo rate for Q3?");
    expect(r.script).toBe("LATIN");
    expect(r.isIndic).toBe(false);
  });

  it("detects Hindi Devanagari script", () => {
    const r = detectLanguage("आरबीआई का वर्तमान रेपो रेट क्या है?");
    expect(r.script).toBe("DEVANAGARI");
    expect(r.isIndic).toBe(true);
    expect(r.confidence).toBeGreaterThan(0.5);
    expect(r.languageHint).toBe("hi");
  });

  it("detects Tamil script", () => {
    const r = detectLanguage("தற்போதைய வட்டி விகிதம் என்ன?");
    expect(r.script).toBe("TAMIL");
    expect(r.isIndic).toBe(true);
    expect(r.languageHint).toBe("ta");
  });

  it("detects Telugu script", () => {
    const r = detectLanguage("ప్రస్తుత వడ్డీ రేటు ఏమిటి?");
    expect(r.script).toBe("TELUGU");
    expect(r.isIndic).toBe(true);
    expect(r.languageHint).toBe("te");
  });

  it("detects Bengali script", () => {
    const r = detectLanguage("বর্তমান সুদের হার কত?");
    expect(r.script).toBe("BENGALI");
    expect(r.isIndic).toBe(true);
    expect(r.languageHint).toBe("bn");
  });

  it("returns LATIN when Indic chars are below threshold", () => {
    // A single Devanagari word in an otherwise English sentence
    const r = detectLanguage("Show me loan details for customer आनंद");
    // Only ~3 of 40 chars are Indic → below threshold
    expect(r.isIndic).toBe(false);
  });

  it("provides confidence score based on Indic character density", () => {
    const pure = detectLanguage("नमस्ते भारत");
    const mixed = detectLanguage("Hello नमस्ते World this is a long English sentence");
    expect(pure.confidence).toBeGreaterThan(mixed.confidence);
  });
});

// ── Phase 2.4 — Devanagari PII Masker ────────────────────────────────────────

describe("Devanagari PII masker", () => {
  it("converts Devanagari digits to ASCII correctly", () => {
    expect(devanagariToAsciiDigits("१२३४")).toBe("1234");
    expect(devanagariToAsciiDigits("०")).toBe("0");
    expect(devanagariToAsciiDigits("नंबर: ९८७६")).toBe("नंबर: 9876");
  });

  it("detects presence of Devanagari digits", () => {
    expect(hasDevanagariDigits("१२३४ ५६७८ ९०१२")).toBe(true);
    expect(hasDevanagariDigits("1234 5678 9012")).toBe(false);
    expect(hasDevanagariDigits("plain text")).toBe(false);
  });

  it("returns unchanged text with zero counts when no Devanagari digits present", () => {
    const text = "कृपया अपना खाता नंबर बताएं";  // No Devanagari digits
    const result = maskDevanagariPii(text);
    expect(result.masked).toBe(text);
    expect(result.aadhaarCount).toBe(0);
    expect(result.phoneCount).toBe(0);
  });

  it("masks 12-digit Aadhaar written in Devanagari digits", () => {
    const text = "आधार नंबर १११२३३३४५५५६ है";  // 12 consecutive Devanagari digits
    const result = maskDevanagariPii(text);
    expect(result.aadhaarCount).toBeGreaterThanOrEqual(1);
    expect(result.masked).toContain("[REDACTED_AADHAAR]");
    expect(result.masked).not.toContain("१११२");
  });

  it("masks Aadhaar with space separators (XXXX XXXX XXXX)", () => {
    const text = "आधार: १२३४ ५६७८ ९०१२";
    const result = maskDevanagariPii(text);
    expect(result.aadhaarCount).toBeGreaterThanOrEqual(1);
    expect(result.masked).not.toContain("१२३४");
  });

  it("masks 10-digit Indian mobile number in Devanagari digits", () => {
    const text = "मोबाइल नंबर ७८१२३४५६७८";  // starts with 7 (valid Indian mobile)
    const result = maskDevanagariPii(text);
    expect(result.phoneCount).toBeGreaterThanOrEqual(1);
    expect(result.masked).toContain("[REDACTED_PHONE]");
  });

  it("ASCII text with Devanagari digits — masks correctly", () => {
    const text = "Name: Rajesh Mehta, Aadhaar: १२३४ ५६७८ ९०१२";
    const result = maskDevanagariPii(text);
    expect(result.masked).toContain("Name: Rajesh Mehta");
    expect(result.masked).not.toContain("१२३४");
    expect(result.aadhaarCount).toBeGreaterThanOrEqual(1);
  });
});
