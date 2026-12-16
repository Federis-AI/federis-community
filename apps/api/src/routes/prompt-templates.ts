// Governed Prompt Template Registry Routes
import { randomUUID } from "node:crypto";

import type { FastifyPluginAsync } from "fastify";
import { z } from "zod/v3";

import { requireRoles, requireAuthenticated } from "./access-control.js";
import { sendUserError } from "../infrastructure/error-catalogue.js";
import {
  renderTemplate,
  validateTemplateVariables
} from "../infrastructure/prompt-template-engine.js";
import type { PromptTemplate } from "@federis/contracts";
import {
  PromptTemplateCategorySchema,
  PromptTemplateStatusSchema
} from "@federis/contracts";
import { PostgresPromptTemplateRepository, type StoredPromptTemplate } from "../infrastructure/prompt-template-repository.js";
import { installationTenant } from "../infrastructure/organization-tenant.js";
import { LOCAL_DEMO_BANK_TENANT_ID } from "../domain/defaults.js";

// ── In-memory store (production: Postgres) ───────────────────────────────────
const templateStore = new Map<string, StoredPromptTemplate>();

// ── Pre-seeded banking templates ──────────────────────────────────────────────
const SEED_TEMPLATES: Array<
  Omit<PromptTemplate, "id" | "createdAt" | "updatedAt"> & { id: string; createdBy: string; tenantId: string }
> = [
  {
    id: "tpl_credit_memo_summary",
    name: "Credit Appraisal Memo Summary",
    category: "CREDIT",
    systemPrompt:
      "You are a senior credit officer at a regulated Indian bank. Produce a concise, factual credit appraisal memo summary using only the information provided. Do not introduce assumptions or projections.",
    userPromptTemplate:
      "Borrower: {{borrowerName}}\nLoan Amount: {{loanAmount}}\nPurpose: {{loanPurpose}}\nTenor: {{tenorMonths}} months\nCRIBIL Score: {{cribilScore}}\n\nSummarise the credit appraisal highlighting key risk factors, mitigants, and recommendation.",
    variables: [
      { name: "borrowerName", type: "string", required: true },
      { name: "loanAmount", type: "number", required: true },
      { name: "loanPurpose", type: "string", required: true },
      { name: "tenorMonths", type: "number", required: true },
      { name: "cribilScore", type: "number", required: true }
    ],
    allowedModels: [],
    minClearance: "CONFIDENTIAL",
    approvedBy: null,
    approvedAt: null,
    status: "APPROVED",
    version: 1,
    usageCount: 0,
    createdBy: "system",
    tenantId: LOCAL_DEMO_BANK_TENANT_ID
  },
  {
    id: "tpl_npa_classification_narrative",
    name: "NPA Classification and Provisioning Commentary",
    category: "COMPLIANCE",
    systemPrompt:
      "You are a compliance officer specialising in RBI asset classification norms. Generate an NPA classification narrative strictly based on the provided account details and the RBI Master Circular on Income Recognition and Asset Classification.",
    userPromptTemplate:
      "Account: {{accountNumber}}\nDays Past Due: {{dpd}}\nOutstanding Principal: {{outstandingPrincipal}}\nAsset Classification: {{assetClass}}\nRequired Provision Rate: {{provisionRate}}%\n\nProduce the provisioning commentary for the quarter-end regulatory report.",
    variables: [
      { name: "accountNumber", type: "string", required: true },
      { name: "dpd", type: "number", required: true },
      { name: "outstandingPrincipal", type: "number", required: true },
      { name: "assetClass", type: "string", required: true },
      { name: "provisionRate", type: "number", required: true }
    ],
    allowedModels: [],
    minClearance: "CONFIDENTIAL",
    approvedBy: null,
    approvedAt: null,
    status: "APPROVED",
    version: 1,
    usageCount: 0,
    createdBy: "system",
    tenantId: LOCAL_DEMO_BANK_TENANT_ID
  },
  {
    id: "tpl_branch_performance_commentary",
    name: "Monthly Branch P&L Narrative",
    category: "OPERATIONS",
    systemPrompt:
      "You are a banking operations analyst. Write a factual, concise monthly branch performance commentary using the figures supplied. Highlight variances against budget and prior period, and note any operational risks.",
    userPromptTemplate:
      "Branch: {{branchName}}\nMonth: {{reportingMonth}}\nNet Interest Income: {{nii}}\nFee Income: {{feeIncome}}\nOperating Expenses: {{opex}}\nNet Profit: {{netProfit}}\nBudget Net Profit: {{budgetNetProfit}}\n\nWrite the branch performance commentary for the monthly MIS pack.",
    variables: [
      { name: "branchName", type: "string", required: true },
      { name: "reportingMonth", type: "string", required: true },
      { name: "nii", type: "number", required: true },
      { name: "feeIncome", type: "number", required: true },
      { name: "opex", type: "number", required: true },
      { name: "netProfit", type: "number", required: true },
      { name: "budgetNetProfit", type: "number", required: true }
    ],
    allowedModels: [],
    minClearance: "CONFIDENTIAL",
    approvedBy: null,
    approvedAt: null,
    status: "APPROVED",
    version: 1,
    usageCount: 0,
    createdBy: "system",
    tenantId: LOCAL_DEMO_BANK_TENANT_ID
  },
  {
    id: "tpl_regulatory_return_narrative",
    name: "RBI Regulatory Return Section Narrative",
    category: "REGULATORY_FILING",
    systemPrompt:
      "You are a regulatory reporting specialist at an RBI-regulated bank. Draft the narrative section for the specified RBI return using only the data provided. The narrative must be factually accurate, professionally worded, and free of assumptions.",
    userPromptTemplate:
      "Return: {{returnName}}\nPeriod: {{reportingPeriod}}\nFiling Deadline: {{filingDeadline}}\nKey Figures: {{keyFigures}}\nRegulatory Reference: {{regulatoryReference}}\n\nDraft the explanatory narrative section for this regulatory return.",
    variables: [
      { name: "returnName", type: "string", required: true },
      { name: "reportingPeriod", type: "string", required: true },
      { name: "filingDeadline", type: "string", required: true },
      { name: "keyFigures", type: "string", required: true },
      { name: "regulatoryReference", type: "string", required: true }
    ],
    allowedModels: [],
    minClearance: "CONFIDENTIAL",
    approvedBy: null,
    approvedAt: null,
    status: "APPROVED",
    version: 1,
    usageCount: 0,
    createdBy: "system",
    tenantId: LOCAL_DEMO_BANK_TENANT_ID
  },
  {
    id: "tpl_board_risk_summary",
    name: "Quarterly Board Risk Committee Summary",
    category: "RISK",
    systemPrompt:
      "You are the Chief Risk Officer preparing a board-level risk summary. Produce a concise, accurate quarterly risk committee summary from the inputs provided. The summary should cover credit risk, market risk, operational risk, and liquidity risk.",
    userPromptTemplate:
      "Quarter: {{quarter}}\nGross NPA Ratio: {{gnpaRatio}}%\nNet NPA Ratio: {{nnpaRatio}}%\nCapital Adequacy Ratio: {{car}}%\nLiquidity Coverage Ratio: {{lcr}}%\nTop Risk Items: {{topRiskItems}}\n\nProduce the quarterly board risk committee executive summary.",
    variables: [
      { name: "quarter", type: "string", required: true },
      { name: "gnpaRatio", type: "number", required: true },
      { name: "nnpaRatio", type: "number", required: true },
      { name: "car", type: "number", required: true },
      { name: "lcr", type: "number", required: true },
      { name: "topRiskItems", type: "string", required: true }
    ],
    allowedModels: [],
    minClearance: "SECRET",
    approvedBy: null,
    approvedAt: null,
    status: "APPROVED",
    version: 1,
    usageCount: 0,
    createdBy: "system",
    tenantId: LOCAL_DEMO_BANK_TENANT_ID
  }
];

// Seed on module load (the in-memory store of a local demo; with PostgreSQL
// the repository holds the templates)
for (const seed of SEED_TEMPLATES) {
  const now = new Date().toISOString();
  templateStore.set(seed.id, {
    ...seed,
    createdAt: now,
    updatedAt: now
  });
}

// ── Input schemas ─────────────────────────────────────────────────────────────
const TemplateVariableInputSchema = z.object({
  name: z.string().min(1).max(50),
  type: z.enum(["string", "number", "date"]),
  required: z.boolean().default(true),
  description: z.string().max(200).optional()
});

const CreateTemplateSchema = z.object({
  name: z.string().min(1).max(200),
  category: PromptTemplateCategorySchema,
  systemPrompt: z.string().max(4000),
  userPromptTemplate: z.string().max(2000),
  variables: z.array(TemplateVariableInputSchema).default([]),
  allowedModels: z.array(z.string()).default([]),
  minClearance: z.enum(["PUBLIC", "CONFIDENTIAL", "SECRET", "TOP_SECRET"]).default("CONFIDENTIAL"),
  tenantId: z.string().optional()
});

const UpdateTemplateSchema = CreateTemplateSchema.partial();

const ExecuteTemplateSchema = z.object({
  variables: z.record(z.union([z.string(), z.number()])).default({}),
  userId: z.string().min(1),
  modelId: z.string().default("federis-secure-mini")
});

// ── Auth guards ───────────────────────────────────────────────────────────────
const adminAuth = {
  preHandler: requireRoles(["PLATFORM_ADMIN", "COMPLIANCE"], "prompt-templates-admin")
};
const authedHandler = {
  preHandler: requireAuthenticated("prompt-templates")
};

export const promptTemplateRoutes: FastifyPluginAsync = async (app) => {
  const templateRepository = app.pg?.pool
    ? new PostgresPromptTemplateRepository(app.pg.pool)
    : undefined;
  if (!templateRepository && app.config.FEDERIS_DEPLOYMENT_PROFILE !== "local-demo") {
    throw new Error("Prompt template persistence requires PostgreSQL outside local-demo.");
  }

  // GET /api/templates — list (filter by category, status)
  app.get("/api/templates", adminAuth, async (request, reply) => {
    const query = request.query as Record<string, string>;
    const categoryRaw = query["category"];
    const statusRaw = query["status"];

    const categoryParsed = categoryRaw
      ? PromptTemplateCategorySchema.safeParse(categoryRaw)
      : null;
    const statusParsed = statusRaw
      ? PromptTemplateStatusSchema.safeParse(statusRaw)
      : null;

    if (categoryParsed && !categoryParsed.success) {
      return sendUserError(reply, "VALIDATION_INVALID_INPUT", `Invalid category: ${categoryRaw}`, request.id);
    }
    if (statusParsed && !statusParsed.success) {
      return sendUserError(reply, "VALIDATION_INVALID_INPUT", `Invalid status: ${statusRaw}`, request.id);
    }

    const category = categoryParsed?.data;
    const status = statusParsed?.data;

    const storedTemplates = templateRepository
      ? await templateRepository.list()
      : [...templateStore.values()];
    const templates = storedTemplates
      .filter(t => !category || t.category === category)
      .filter(t => !status || t.status === status)
      .map((t) => { const { createdBy: _c, tenantId: _t, ...rest } = t; void _c; void _t; return rest; });

    return reply.send({ templates, total: templates.length });
  });

  // POST /api/templates — create (status=DRAFT)
  app.post("/api/templates", adminAuth, async (request, reply) => {
    const parsed = CreateTemplateSchema.safeParse(request.body);
    if (!parsed.success) {
      return sendUserError(reply, "VALIDATION_INVALID_INPUT", `Template creation validation: ${parsed.error.message}`, request.id);
    }

    const actorId = request.authPrincipal?.userId ?? "unknown";
    const tenantId = parsed.data.tenantId ?? request.authPrincipal?.tenantId ?? installationTenant(request.server.config);
    const now = new Date().toISOString();
    const id = `tpl_${randomUUID().replace(/-/g, "").slice(0, 16)}`;

    const template: PromptTemplate & { createdBy: string; tenantId: string } = {
      id,
      name: parsed.data.name,
      category: parsed.data.category,
      systemPrompt: parsed.data.systemPrompt,
      userPromptTemplate: parsed.data.userPromptTemplate,
      variables: parsed.data.variables,
      allowedModels: parsed.data.allowedModels,
      minClearance: parsed.data.minClearance,
      approvedBy: null,
      approvedAt: null,
      status: "DRAFT",
      version: 1,
      usageCount: 0,
      createdAt: now,
      updatedAt: now,
      createdBy: actorId,
      tenantId
    };

    if (templateRepository) await templateRepository.upsert(template);
    else templateStore.set(id, template);

    const { createdBy: _cb, tenantId: _tid, ...responseTemplate } = template; void _cb; void _tid;
    return reply.status(201).send(responseTemplate);
  });

  // GET /api/templates/:id — get single
  app.get("/api/templates/:id", adminAuth, async (request, reply) => {
    const { id } = z.object({ id: z.string().min(1) }).parse(request.params);
    const template = templateRepository ? await templateRepository.get(id) : templateStore.get(id);
    if (!template) {
      return sendUserError(reply, "RESOURCE_NOT_FOUND", `Template not found: ${id}`, request.id);
    }
    const { createdBy: _cb, tenantId: _tid, ...responseTemplate } = template; void _cb; void _tid;
    return reply.send(responseTemplate);
  });

  // PUT /api/templates/:id — update (only DRAFT or PENDING)
  app.put("/api/templates/:id", adminAuth, async (request, reply) => {
    const { id } = z.object({ id: z.string().min(1) }).parse(request.params);
    const template = templateRepository ? await templateRepository.get(id) : templateStore.get(id);
    if (!template) {
      return sendUserError(reply, "RESOURCE_NOT_FOUND", `Template not found: ${id}`, request.id);
    }
    if (template.status !== "DRAFT" && template.status !== "PENDING_APPROVAL") {
      return sendUserError(reply, "RESOURCE_CONFLICT", `Template ${id} cannot be updated in status ${template.status}`, request.id);
    }

    const parsed = UpdateTemplateSchema.safeParse(request.body);
    if (!parsed.success) {
      return sendUserError(reply, "VALIDATION_INVALID_INPUT", `Template update validation: ${parsed.error.message}`, request.id);
    }

    const updated = {
      ...template,
      ...parsed.data,
      updatedAt: new Date().toISOString()
    };
    if (templateRepository) await templateRepository.upsert(updated);
    else templateStore.set(id, updated);

    const { createdBy: _cb, tenantId: _tid, ...responseTemplate } = updated; void _cb; void _tid;
    return reply.send(responseTemplate);
  });

  // POST /api/templates/:id/submit — submit for approval
  app.post("/api/templates/:id/submit", adminAuth, async (request, reply) => {
    const { id } = z.object({ id: z.string().min(1) }).parse(request.params);
    const template = templateRepository ? await templateRepository.get(id) : templateStore.get(id);
    if (!template) {
      return sendUserError(reply, "RESOURCE_NOT_FOUND", `Template not found: ${id}`, request.id);
    }
    if (template.status !== "DRAFT") {
      return sendUserError(reply, "RESOURCE_CONFLICT", `Only DRAFT templates can be submitted. Current status: ${template.status}`, request.id);
    }

    const updated = {
      ...template,
      status: "PENDING_APPROVAL" as const,
      updatedAt: new Date().toISOString()
    };
    if (templateRepository) await templateRepository.upsert(updated);
    else templateStore.set(id, updated);

    const { createdBy: _cb, tenantId: _tid, ...responseTemplate } = updated; void _cb; void _tid;
    return reply.send(responseTemplate);
  });

  // POST /api/templates/:id/approve — approve (PLATFORM_ADMIN only)
  app.post("/api/templates/:id/approve", {
    preHandler: requireRoles(["PLATFORM_ADMIN"], "prompt-templates-approve")
  }, async (request, reply) => {
    const { id } = z.object({ id: z.string().min(1) }).parse(request.params);
    const template = templateRepository ? await templateRepository.get(id) : templateStore.get(id);
    if (!template) {
      return sendUserError(reply, "RESOURCE_NOT_FOUND", `Template not found: ${id}`, request.id);
    }
    if (template.status !== "PENDING_APPROVAL") {
      return sendUserError(reply, "RESOURCE_CONFLICT", `Only PENDING_APPROVAL templates can be approved. Current status: ${template.status}`, request.id);
    }

    const actorId = request.authPrincipal?.userId ?? "unknown";
    const updated = {
      ...template,
      status: "APPROVED" as const,
      approvedBy: actorId,
      approvedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    if (templateRepository) await templateRepository.upsert(updated);
    else templateStore.set(id, updated);

    const { createdBy: _cb, tenantId: _tid, ...responseTemplate } = updated; void _cb; void _tid;
    return reply.send(responseTemplate);
  });

  // POST /api/templates/:id/deprecate — deprecate
  app.post("/api/templates/:id/deprecate", adminAuth, async (request, reply) => {
    const { id } = z.object({ id: z.string().min(1) }).parse(request.params);
    const template = templateRepository ? await templateRepository.get(id) : templateStore.get(id);
    if (!template) {
      return sendUserError(reply, "RESOURCE_NOT_FOUND", `Template not found: ${id}`, request.id);
    }

    const updated = {
      ...template,
      status: "DEPRECATED" as const,
      updatedAt: new Date().toISOString()
    };
    if (templateRepository) await templateRepository.upsert(updated);
    else templateStore.set(id, updated);

    const { createdBy: _cb, tenantId: _tid, ...responseTemplate } = updated; void _cb; void _tid;
    return reply.send(responseTemplate);
  });

  // POST /api/templates/:id/execute — execute with variables
  app.post("/api/templates/:id/execute", authedHandler, async (request, reply) => {
    const { id } = z.object({ id: z.string().min(1) }).parse(request.params);
    const template = templateRepository ? await templateRepository.get(id) : templateStore.get(id);
    if (!template) {
      return sendUserError(reply, "RESOURCE_NOT_FOUND", `Template not found: ${id}`, request.id);
    }

    // Check deployment profile — only bypass approval check in local-demo
    const isLocalDemo = app.config.FEDERIS_DEPLOYMENT_PROFILE === "local-demo";
    if (template.status !== "APPROVED" && !isLocalDemo) {
      return sendUserError(reply, "POLICY_REQUEST_DENIED", `Template ${id} is not approved (status: ${template.status})`, request.id);
    }

    const parsed = ExecuteTemplateSchema.safeParse(request.body);
    if (!parsed.success) {
      return sendUserError(reply, "VALIDATION_INVALID_INPUT", `Execute validation: ${parsed.error.message}`, request.id);
    }

    const { variables, userId, modelId } = parsed.data;

    // Validate variables for injection
    const injectionCheck = validateTemplateVariables(variables);
    if (!injectionCheck.safe) {
      return sendUserError(
        reply,
        "GUARDRAIL_BLOCKED_INPUT",
        `Template variable injection detected in keys: ${injectionCheck.blockedKeys.join(", ")}`,
        request.id
      );
    }

    // Render the template
    let rendered;
    try {
      rendered = renderTemplate(template, variables);
    } catch (err) {
      const detail = err instanceof Error ? err.message : "unknown";
      return sendUserError(reply, "VALIDATION_MISSING_REQUIRED", `Template render failed: ${detail}`, request.id);
    }

    // Build the query request using rendered prompts.
    // The system prompt context is prepended to the question as a framing instruction
    // since QueryRequest does not expose a separate systemPrompt field.
    const effectiveModel =
      (template.allowedModels.length > 0 ? template.allowedModels[0] : undefined) ??
      modelId;
    const question = rendered.systemPrompt
      ? `${rendered.systemPrompt}\n\n${rendered.userPrompt}`
      : rendered.userPrompt;

    const queryRequest = {
      userId,
      question,
      requestedModel: effectiveModel
    };

    let queryResponse;
    try {
      queryResponse = await app.platform.queryService.execute(
        queryRequest,
        request.apiKeyPrincipal ? { apiKeyPrincipal: request.apiKeyPrincipal } : undefined
      );
    } catch (err) {
      const detail = err instanceof Error ? err.message : "unknown";
      return sendUserError(reply, "INFERENCE_SERVICE_UNAVAILABLE", `Template execution failed: ${detail}`, request.id);
    }

    // Log usage
    const actorId = request.authPrincipal?.userId ?? userId;
    const tenantId = template.tenantId ?? request.authPrincipal?.tenantId ?? installationTenant(request.server.config);
    const logEntry = {
      logId: `log_${randomUUID()}`,
      tenantId,
      templateId: id,
      userId: actorId,
      requestId: queryResponse.requestId,
      variablesUsed: variables,
      executedAt: new Date().toISOString()
    };

    app.log.info({ templateUsage: logEntry }, `[prompt-templates] Template ${id} executed by ${actorId}`);

    // Persist usage before reporting success. In production this is part of
    // the durable template audit trail; the map is reserved for local-demo.
    if (templateRepository) {
      await templateRepository.recordUsage({
        templateId: id,
        tenantId,
        userId: actorId,
        requestId: queryResponse.requestId,
        variables
      });
    } else {
      templateStore.set(id, {
        ...template,
        usageCount: template.usageCount + 1,
        updatedAt: new Date().toISOString()
      });
    }

    return reply.send({
      templateId: id,
      templateName: template.name,
      requestId: queryResponse.requestId,
      finalStatus: queryResponse.finalStatus,
      finalAnswer: queryResponse.finalAnswer,
      usageLogId: logEntry.logId
    });
  });
};
