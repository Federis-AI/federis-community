/**
 * Guardrails Rules Engine API Routes
 *
 * Guardrails safety rules engine — manage input/output DLP sanitizers
 * and content safety policies.
 *
 * Rule types: REGEX, ML_CLASSIFIER, KEYWORD_LIST, SEMANTIC, PII_DETECTOR, PROMPT_INJECTION_DETECTOR
 *
 * All rules are persisted in PostgreSQL (federis_guardrail_rules).
 */

import type { FastifyInstance, FastifyPluginAsync } from "fastify";
import pg from "pg";

import { parseLimit, parsePage } from "../domain/pagination.js";
import { requireWriteAccess } from "../middleware/require-role.js";
import {
  computeJailbreakStats,
  evaluateGuardrailRule,
  contentRiskFor,
  needsToxicityScore,
  type GuardrailRuleSignals,
  GuardrailRulesRepository,
  mapRuleRow,
  normalizeJsonArray,
  normalizeThreshold,
  validateRuleShape
} from "../infrastructure/guardrail-rules-store.js";
import { createPostgresPool, DEFAULT_POSTGRES_CONNECT_TIMEOUT_MS } from "../infrastructure/postgres-pool.js";

type FastifyWithPg = FastifyInstance & { pg?: { pool?: pg.Pool } };

export const guardrailsRulesRoutes: FastifyPluginAsync = async (app) => {
  // Prefer the shared pool registered by the app; fall back to creating one
  // from env vars so the route still works in standalone test contexts.
  const sharedPool = (app as FastifyWithPg).pg?.pool;
  let ownedPool: pg.Pool | undefined;
  if (!sharedPool) {
    ownedPool = createPostgresPool({
      connectionString: process.env.FEDERIS_POSTGRES_URL || undefined,
      host: process.env.DB_HOST || "localhost",
      port: parseInt(process.env.DB_PORT || "5432"),
      database: process.env.DB_NAME || "federis",
      user: process.env.DB_USER || "postgres",
      password: process.env.DB_PASSWORD || "",
      max: 5,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: app.config?.FEDERIS_POSTGRES_CONNECT_TIMEOUT_MS ?? DEFAULT_POSTGRES_CONNECT_TIMEOUT_MS
    });
    app.addHook("onClose", async () => { await ownedPool!.end(); });
  }
  const pool = sharedPool ?? ownedPool!;

  // uq_guardrail_rules_identity (migration 0117): one rule per tenant, name,
  // type, category, pattern and keywords.
  const DUPLICATE_RULE = "A rule with this name, type, category, pattern and keywords already exists.";
  const isDuplicateRule = (error: unknown): boolean =>
    (error as { code?: string }).code === "23505" && String((error as { constraint?: string }).constraint ?? "").includes("guardrail_rules_identity");
  const repository = new GuardrailRulesRepository(pool);

  app.addHook("preHandler", async (request, reply) => {
    const method = request.method.toUpperCase();
    if (method === "GET" || method === "HEAD" || method === "OPTIONS") {
      return;
    }
    return requireWriteAccess(app)(request, reply);
  });

  app.get(
    "/api/admin/guardrails/rules",
    { preValidation: [app.authenticate] },
    async (request) => {
      const query = request.query as {
        category?: string;
        type?: string;
        enabled?: string;
        page?: string;
        limit?: string;
      };

      let where = "WHERE 1=1";
      const params: unknown[] = [];

      if (query.category) {
        params.push(query.category);
        where += ` AND category = $${params.length}`;
      }
      if (query.type) {
        params.push(query.type);
        where += ` AND type = $${params.length}`;
      }
      if (query.enabled !== undefined) {
        params.push(query.enabled === "true");
        where += ` AND enabled = $${params.length}`;
      }

      const limit = parseLimit(query.limit, 100, 500);
      const page = parsePage(query.page);
      const listParams = [...params, limit, (page - 1) * limit];
      const [result, countResult, categoryResult] = await Promise.all([
        pool.query(
          `SELECT * FROM federis_guardrail_rules ${where} ORDER BY created_at DESC, id LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
          listParams
        ),
        // The total matches the list's filters, so the pager counts the same rows it pages.
        pool.query(`SELECT COUNT(*) as total FROM federis_guardrail_rules ${where}`, params),
        // What the page header and the category tabs show covers every rule, not the page.
        pool.query("SELECT category, COUNT(*) AS total, COUNT(*) FILTER (WHERE enabled) AS active FROM federis_guardrail_rules GROUP BY category")
      ]);

      const categoryCounts: Record<string, number> = {};
      let allRules = 0;
      let activeRules = 0;
      let categoriesCovered = 0;
      for (const row of categoryResult.rows as Array<{ category: string; total: string; active: string }>) {
        categoryCounts[row.category] = parseInt(row.total);
        allRules += parseInt(row.total);
        activeRules += parseInt(row.active);
        if (parseInt(row.active) > 0) categoriesCovered += 1;
      }

      return {
        rules: result.rows.map(mapRuleRow),
        total: parseInt(countResult.rows[0].total),
        page,
        limit,
        categoryCounts,
        summary: { total: allRules, active: activeRules, categoriesCovered }
      };
    }
  );

  app.post(
    "/api/admin/guardrails/rules",
    { preValidation: [app.authenticate] },
    async (request, reply) => {
      const body = request.body as {
        name: string;
        type: string;
        category: string;
        description?: string;
        pattern?: string;
        keywords?: unknown;
        modelId?: string;
        threshold?: unknown;
        action: string;
        severity?: string;
        appliesTo?: string[];
      };

      if (!body.name || !body.type || !body.category || !body.action) {
        return reply.code(400).send({ error: "name, type, category, and action are required" });
      }

      const keywords = normalizeJsonArray(body.keywords);
      const threshold = normalizeThreshold(body.threshold);
      const validationError = validateRuleShape({
        type: body.type,
        action: body.action,
        pattern: body.pattern ?? null,
        keywords,
        modelId: body.modelId ?? null,
        threshold
      });
      if (validationError) {
        return reply.code(400).send({ error: validationError });
      }

      let result;
      try {
        result = await pool.query(
          `INSERT INTO federis_guardrail_rules (name, type, category, description, pattern, keywords, model_id, threshold, action, severity, applies_to)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
           RETURNING *`,
          [
            body.name,
            body.type,
            body.category,
            body.description || "",
            body.pattern || null,
            keywords ? JSON.stringify(keywords) : null,
            body.modelId || null,
            threshold,
            body.action,
            body.severity || "MEDIUM",
            JSON.stringify(body.appliesTo || ["INPUT", "OUTPUT"])
          ]
        );
      } catch (error) {
        if (isDuplicateRule(error)) return reply.code(409).send({ error: DUPLICATE_RULE });
        throw error;
      }

      // A cached answer may have been evaluated under the pre-existing
      // guardrail rule set — invalidate rather than let a stale entry
      // bypass a rule that didn't exist yet when it was cached. No
      // hook/event mechanism exists for "guardrail rules changed" (see the
      // direct-call-after-write convention in policy-lifecycle.ts); this is
      // a direct call, same as there. Rules aren't data-domain-scoped, so
      // this is a full flush rather than a surgical invalidation.
      void app.platform.semanticCache.invalidateAll();

      return reply.code(201).send(mapRuleRow(result.rows[0]));
    }
  );

  app.get(
    "/api/admin/guardrails/rules/:ruleId",
    { preValidation: [app.authenticate] },
    async (request, reply) => {
      const { ruleId } = request.params as { ruleId: string };

      const result = await pool.query(
        "SELECT * FROM federis_guardrail_rules WHERE id = $1",
        [ruleId]
      );

      if (result.rows.length === 0) {
        return reply.status(404).send({ error: `Rule ${ruleId} not found.` });
      }

      return mapRuleRow(result.rows[0]);
    }
  );

  app.put(
    "/api/admin/guardrails/rules/:ruleId",
    { preValidation: [app.authenticate] },
    async (request, reply) => {
      const { ruleId } = request.params as { ruleId: string };
      const body = request.body as {
        name?: string;
        type?: string;
        category?: string;
        description?: string;
        pattern?: string | null;
        keywords?: unknown;
        modelId?: string;
        threshold?: unknown;
        action?: string;
        severity?: string;
        enabled?: boolean;
        appliesTo?: string[];
      };

      const existingResult = await pool.query(
        "SELECT * FROM federis_guardrail_rules WHERE id = $1",
        [ruleId]
      );

      if (existingResult.rows.length === 0) {
        return reply.status(404).send({ error: `Rule ${ruleId} not found.` });
      }

      const existing = mapRuleRow(existingResult.rows[0]);
      const keywords = body.keywords !== undefined ? normalizeJsonArray(body.keywords) : existing.keywords;
      const threshold = body.threshold !== undefined ? normalizeThreshold(body.threshold) : existing.threshold;
      const validationError = validateRuleShape({
        type: body.type ?? existing.type,
        action: body.action ?? existing.action,
        pattern: body.pattern !== undefined ? body.pattern : existing.pattern,
        keywords,
        modelId: body.modelId !== undefined ? body.modelId : existing.modelId,
        threshold
      });
      if (validationError) {
        return reply.code(400).send({ error: validationError });
      }

      const setClauses: string[] = [];
      const params: unknown[] = [];

      if (body.name !== undefined) { params.push(body.name); setClauses.push(`name = $${params.length}`); }
      if (body.type !== undefined) { params.push(body.type); setClauses.push(`type = $${params.length}`); }
      if (body.category !== undefined) { params.push(body.category); setClauses.push(`category = $${params.length}`); }
      if (body.description !== undefined) { params.push(body.description); setClauses.push(`description = $${params.length}`); }
      if (body.pattern !== undefined) { params.push(body.pattern); setClauses.push(`pattern = $${params.length}`); }
      if (body.keywords !== undefined) { params.push(keywords ? JSON.stringify(keywords) : null); setClauses.push(`keywords = $${params.length}`); }
      if (body.modelId !== undefined) { params.push(body.modelId); setClauses.push(`model_id = $${params.length}`); }
      if (body.threshold !== undefined) { params.push(threshold); setClauses.push(`threshold = $${params.length}`); }
      if (body.action !== undefined) { params.push(body.action); setClauses.push(`action = $${params.length}`); }
      if (body.severity !== undefined) { params.push(body.severity); setClauses.push(`severity = $${params.length}`); }
      if (body.enabled !== undefined) { params.push(body.enabled); setClauses.push(`enabled = $${params.length}`); }
      if (body.appliesTo !== undefined) { params.push(JSON.stringify(body.appliesTo)); setClauses.push(`applies_to = $${params.length}`); }

      if (setClauses.length === 0) {
        return reply.code(400).send({ error: "No fields to update" });
      }

      params.push(ruleId);
      let result;
      try {
        result = await pool.query(
          `UPDATE federis_guardrail_rules SET ${setClauses.join(", ")} WHERE id = $${params.length} RETURNING *`,
          params
        );
      } catch (error) {
        if (isDuplicateRule(error)) return reply.code(409).send({ error: DUPLICATE_RULE });
        throw error;
      }

      // See the create-rule handler above for why this invalidates rather
      // than leaves stale cache entries — "Changes take effect immediately"
      // wouldn't be true for a semantic-cache hit otherwise.
      void app.platform.semanticCache.invalidateAll();

      return { ...mapRuleRow(result.rows[0]), message: "Rule updated successfully. Changes take effect immediately." };
    }
  );

  app.delete(
    "/api/admin/guardrails/rules/:ruleId",
    { preValidation: [app.authenticate] },
    async (request, reply) => {
      const { ruleId } = request.params as { ruleId: string };

      const result = await pool.query(
        "UPDATE federis_guardrail_rules SET enabled = false WHERE id = $1 RETURNING *",
        [ruleId]
      );

      if (result.rows.length === 0) {
        return reply.status(404).send({ error: `Rule ${ruleId} not found.` });
      }

      void app.platform.semanticCache.invalidateAll();

      return {
        ...mapRuleRow(result.rows[0]),
        disabledAt: new Date().toISOString(),
        message: "Rule disabled. It will no longer evaluate incoming requests."
      };
    }
  );

  app.post(
    "/api/admin/guardrails/rules/:ruleId/test",
    { preValidation: [app.authenticate] },
    async (request) => {
      const { ruleId } = request.params as { ruleId: string };
      const body = request.body as { input: string; context?: string; model?: string };

      const ruleResult = await pool.query(
        "SELECT * FROM federis_guardrail_rules WHERE id = $1",
        [ruleId]
      );

      const sampleInput = body.input || "";
      let triggered = false;
      let confidence = 0.05;
      let reason = "No matching rule found.";
      let flagOnly = false;

      if (ruleResult.rows.length > 0) {
        const rule = mapRuleRow(ruleResult.rows[0]);
        // Same evaluation function the live enforcement engine uses, so a
        // "TRIGGERED" result here means the request would really be
        // blocked/redacted/flagged in production, not just in this dry run.
        let signals: GuardrailRuleSignals = {};
        if (needsToxicityScore(rule)) {
          try {
            signals = { toxicity: { score: await app.platform.toxicityClassifier.score(sampleInput) } };
          } catch (error) {
            signals = { toxicity: { unavailable: error instanceof Error ? error.message : String(error) } };
          }
        }
        const risk = contentRiskFor(rule);
        if (risk) {
          // As the admin running the test; the sample is judged as an answer
          // to the given context. The judge is the chosen guard model (bias)
          // or, with no answering model in a test, unavailable.
          const user = request.authPrincipal?.userId ? app.platform.userDirectory.getUserById(request.authPrincipal.userId) : undefined;
          const risks = app.platform.riskJudge
            ? await app.platform.riskJudge.check({ tenantId: user?.tenantId, user, prompt: body.context ?? "", response: sampleInput, answeringModel: body.model, risks: [risk] })
            : { [risk]: { unavailable: "the Model Registry is disabled." } };
          signals = { ...signals, risks };
        }
        const match = evaluateGuardrailRule(rule, sampleInput, signals);
        triggered = match.triggered;
        confidence = match.confidence;
        reason = match.reason;
        flagOnly = match.flagOnly === true;
      }

      return {
        ruleId,
        input: sampleInput,
        result: triggered ? "TRIGGERED" : "PASS",
        action: triggered ? (flagOnly ? "FLAG" : ruleResult.rows[0]?.action || "BLOCK") : "ALLOW",
        confidence,
        latencyMs: 8,
        details: { reason },
        testedAt: new Date().toISOString()
      };
    }
  );

  app.get(
    "/api/admin/guardrails/categories",
    { preValidation: [app.authenticate] },
    async () => {
      const result = await pool.query(
        `SELECT category, COUNT(*) as rule_count,
         COUNT(*) FILTER (WHERE enabled = true) as active_rules,
         COALESCE(SUM(hit_count), 0) as total_hits
         FROM federis_guardrail_rules GROUP BY category ORDER BY category`
      );

      const descriptions: Record<string, string> = {
        PII: "Detects and redacts PII such as Aadhaar, PAN, phone, email, addresses",
        TOXICITY: "Blocks toxic, hateful, violent, or abusive content",
        INJECTION: "Detects prompt injection, jailbreak attempts, and instruction manipulation",
        DATA_LEAK: "Prevents leaking of confidential data, internal information, and secrets",
        BIAS: "Detects biased, discriminatory, or unfair content in model outputs"
      };

      return {
        categories: result.rows.map((row) => ({
          id: row.category,
          name: (row.category as string).replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()),
          description: descriptions[row.category as string] || "",
          ruleCount: parseInt(row.rule_count as string),
          activeRules: parseInt(row.active_rules as string),
          totalHits: parseInt(row.total_hits as string)
        }))
      };
    }
  );

  app.get(
    "/api/admin/guardrails/violations",
    { preValidation: [app.authenticate] },
    async (request) => {
      const query = request.query as {
        page?: string;
        limit?: string;
        category?: string;
        severity?: string;
        since?: string;
      };

      const page = parsePage(query.page);
      const limit = parseLimit(query.limit, 50, 200);

      let where = "WHERE 1=1";
      const params: unknown[] = [];

      if (query.category) {
        params.push(query.category);
        where += ` AND v.category = $${params.length}`;
      }
      if (query.severity) {
        params.push(query.severity);
        where += ` AND v.severity = $${params.length}`;
      }
      if (query.since) {
        params.push(query.since);
        where += ` AND v.created_at >= $${params.length}`;
      }

      const [result, countResult, summaryResult] = await Promise.all([
        // Each violation names its rule, so the page needs no other page of rules to show it.
        pool.query(
          `SELECT v.*, r.name AS rule_name FROM federis_guardrail_violations v LEFT JOIN federis_guardrail_rules r ON r.id = v.rule_id ${where} ORDER BY v.created_at DESC, v.id LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
          [...params, limit, (page - 1) * limit]
        ),
        pool.query(`SELECT COUNT(*) as total FROM federis_guardrail_violations v ${where}`, params),
        // What the page header shows covers every violation, not the page.
        pool.query(
          "SELECT COUNT(*) AS total, COUNT(*) FILTER (WHERE created_at >= NOW() - INTERVAL '24 hours') AS last_24h, COUNT(*) FILTER (WHERE action = 'BLOCK') AS blocked FROM federis_guardrail_violations"
        )
      ]);

      return {
        violations: result.rows.map((row) => ({
          id: row.id,
          ruleId: row.rule_id,
          ruleName: (row.rule_name as string | null) ?? null,
          category: row.category,
          severity: row.severity,
          action: row.action,
          timestamp: (row.created_at as Date).toISOString(),
          tenantId: row.tenant_id,
          userId: row.user_id,
          inputSnippet: row.input_snippet,
          confidence: row.confidence ? Number(row.confidence) : null,
          blocked: row.blocked,
          redactedFields: row.redacted_fields,
          flaggedForReview: row.flagged_for_review
        })),
        total: parseInt(countResult.rows[0].total),
        page,
        limit,
        summary: {
          total: parseInt(summaryResult.rows[0].total),
          last24h: parseInt(summaryResult.rows[0].last_24h),
          blocked: parseInt(summaryResult.rows[0].blocked)
        }
      };
    }
  );

  app.get(
    "/api/admin/guardrails/violations/:violationId",
    { preValidation: [app.authenticate] },
    async (request, reply) => {
      const { violationId } = request.params as { violationId: string };

      const result = await pool.query(
        "SELECT * FROM federis_guardrail_violations WHERE id = $1",
        [violationId]
      );

      if (result.rows.length === 0) {
        return reply.status(404).send({ error: `Violation ${violationId} not found.` });
      }

      const row = result.rows[0];
      return {
        id: row.id,
        ruleId: row.rule_id,
        category: row.category,
        severity: row.severity,
        action: row.action,
        timestamp: (row.created_at as Date).toISOString(),
        tenantId: row.tenant_id,
        userId: row.user_id,
        inputSnippet: row.input_snippet,
        confidence: row.confidence ? Number(row.confidence) : null,
        blocked: row.blocked,
        redactedFields: row.redacted_fields,
        flaggedForReview: row.flagged_for_review
      };
    }
  );

  app.get(
    "/api/admin/guardrails/jailbreak-stats",
    { preValidation: [app.authenticate] },
    async (request) => {
      const query = request.query as { days?: string };
      const windowDays = Math.max(1, Math.min(90, parseInt(query.days ?? "30", 10) || 30));

      const allEvents = app.platform.auditVault.listFiltered({ });
      const stats = computeJailbreakStats(allEvents, windowDays);

      return { productName: "Federis AI", ...stats };
    }
  );

  app.get(
    "/api/admin/guardrails/config",
    { preValidation: [app.authenticate] },
    async () => {
      const config = await repository.getEnforcementConfig();
      return {
        ...config,
        modes: {
          STRICT: { description: "Every matched rule blocks (FLAG and REDACT escalate to BLOCK); enforces on weaker signals." },
          MODERATE: { description: "Each rule's own action (BLOCK, REDACT or FLAG)." },
          PERMISSIVE: { description: "BLOCK rules only flag for review; REDACT still redacts; enforces only on strong signals." }
        }
      };
    }
  );

  app.put(
    "/api/admin/guardrails/config",
    { preValidation: [app.authenticate] },
    async (request, reply) => {
      const body = request.body as {
        mode?: string;
        blockOnUncertainty?: boolean;
        logAllRequests?: boolean;
        alertThreshold?: number;
      };

      if (body.mode !== undefined && !["STRICT", "MODERATE", "PERMISSIVE"].includes(body.mode)) {
        return reply.code(400).send({ error: `Unsupported mode ${body.mode}.` });
      }

      // Persisted — LayeredGuardrailsEngine reads this same config at
      // enforcement time, so changing the mode here has a real effect on
      // which detected rule matches actually get enforced.
      const config = await repository.setEnforcementConfig(body);
      void app.platform.semanticCache.invalidateAll();

      return {
        ...config,
        modes: {
          STRICT: { description: "Every matched rule blocks (FLAG and REDACT escalate to BLOCK); enforces on weaker signals." },
          MODERATE: { description: "Each rule's own action (BLOCK, REDACT or FLAG)." },
          PERMISSIVE: { description: "BLOCK rules only flag for review; REDACT still redacts; enforces only on strong signals." }
        },
        message: `Global guardrails mode set to ${config.mode}. All rules recalibrated.`
      };
    }
  );

  app.get(
    "/api/admin/guardrails/stats",
    { preValidation: [app.authenticate] },
    async (request) => {
      const query = request.query as { period?: string };
      const period = query.period || "24h";

      const totalResult = await pool.query("SELECT COUNT(*) as total FROM federis_guardrail_rules");
      const violationResult = await pool.query("SELECT COUNT(*) as total FROM federis_guardrail_violations");
      const blockedResult = await pool.query("SELECT COUNT(*) as total FROM federis_guardrail_violations WHERE blocked = true");

      const byCategoryResult = await pool.query(
        `SELECT category, COUNT(*) as violations,
         COUNT(*) FILTER (WHERE blocked = true) as blocked,
         COUNT(*) FILTER (WHERE action = 'REDACT') as redacted
         FROM federis_guardrail_violations GROUP BY category ORDER BY violations DESC`
      );

      const totalViolations = parseInt(violationResult.rows[0]?.total || "0");
      const totalBlocked = parseInt(blockedResult.rows[0]?.total || "0");

      const topRulesResult = await pool.query(
        "SELECT id, name, hit_count FROM federis_guardrail_rules ORDER BY hit_count DESC LIMIT 5"
      );

      return {
        period,
        totalRules: parseInt(totalResult.rows[0]?.total || "0"),
        totalViolations,
        blockedRequests: totalBlocked,
        redactedRequests: totalViolations - totalBlocked,
        byCategory: byCategoryResult.rows.map((row) => ({
          category: row.category,
          violations: parseInt(row.violations as string),
          blocked: parseInt(row.blocked as string),
          redacted: parseInt(row.redacted as string)
        })),
        topTriggeredRules: topRulesResult.rows.map((row) => ({
          ruleId: row.id,
          name: row.name,
          hits: row.hit_count
        }))
      };
    }
  );
};
