import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type { QueryRequest, User } from "@federis/contracts";

export type RoutingDecision = {
  mode: "PINNED" | "AUTO";
  requestedModel: string;
  selectedModel: string;
  complexity: "SIMPLE" | "MEDIUM" | "COMPLEX" | "EXPERT";
  reason: string;
  candidateModels: string[];
};

export type TokenBudgetDecision = {
  outcome: "RESERVED" | "DENIED" | "NOT_ENFORCED";
  tenantId: string;
  department: string;
  estimatedTokens: number;
  budgetTokens: number | null;
  consumedTokens: number | null;
  reservationId?: string;
  /** The workspace the request was charged to, when it was made in one. */
  workspaceId?: string;
  /** The scope whose ceiling decided a denial (null when reserved). */
  decidingScope?: BudgetScope | null;
  reason: string;
};

export type BudgetScope = "DEPARTMENT" | "WORKSPACE" | "USER";
type BudgetScopeState = { scope: BudgetScope; id: string; budgetTokens: number | null; consumedTokens: number };

export type ApprovalDecision = {
  outcome: "NOT_REQUIRED" | "APPROVED" | "DENIED";
  releaseMode: NonNullable<QueryRequest["releaseMode"]>;
  approvalId?: string;
  approverUserId?: string;
  reason: string;
};

export interface ModelRouter {
  route(request: QueryRequest, user: User): Promise<RoutingDecision>;
}

export interface TokenBudgetGovernor {
  reserve(input: {
    tenantId: string;
    department: string;
    estimatedTokens: number;
    requestId: string;
    userId: string;
    /** The workspace the request is made in (a membership the caller checked). */
    workspaceId?: string | null;
  }): Promise<TokenBudgetDecision>;
  finalize(
    decision: TokenBudgetDecision,
    actualTokens: number,
    breakdown?: { promptTokens: number; completionTokens: number },
    modelId?: string
  ): Promise<void>;
}

export interface HumanApprovalGate {
  evaluate(input: {
    tenantId: string;
    userId: string;
    request: QueryRequest;
    selectedModel: string;
  }): Promise<ApprovalDecision>;
}

// Mirrors retrieval-engine.ts's IDENTIFIER_PATTERN/extractStructuredIdentifiers
// exactly (a short alphabetic prefix followed by digit groups — LN-2026-1000,
// CUST00098, TXN-000123, etc.) — deliberately duplicated here rather than
// imported, since retrieval-engine.ts already imports estimateTokens FROM
// this file, and importing back would make the two modules circular. Both
// copies are small, stable, and self-contained; if one changes, check the
// other.
const IDENTIFIER_PATTERN = /\b[A-Za-z]{1,8}[-_]?\d{2,}(?:[-_]\d+)*\b/gu;
const MIN_IDENTIFIER_LENGTH = 5;
const MIN_IDENTIFIER_DIGITS = 4;

const namesStructuredIdentifier = (prompt: string): boolean => {
  const matches = prompt.match(IDENTIFIER_PATTERN) ?? [];
  const digitCount = (value: string): number => (value.match(/\d/gu) ?? []).length;
  return matches.some(
    (candidate) => candidate.length >= MIN_IDENTIFIER_LENGTH && digitCount(candidate) >= MIN_IDENTIFIER_DIGITS
  );
};

const complexityFor = (prompt: string): RoutingDecision["complexity"] => {
  const normalized = prompt.toLowerCase();
  if (/\b(prove|security audit|vulnerability|regulatory decision|root cause)\b/.test(normalized)) {
    return "EXPERT";
  }
  if (/\b(audit|analyze|architect|investigate|strategy|multi-step)\b/.test(normalized)) {
    return "COMPLEX";
  }
  if (/\b(compare|explain|summarize|classify|generate)\b/.test(normalized)) {
    return "MEDIUM";
  }
  // A question that names a specific record (an ID, case number, etc.) and
  // trips none of the reasoning-keyword checks above is a targeted lookup,
  // not a task that benefits from a bigger model — this only matters for
  // the length-based fallback below, since a short question already lands
  // on SIMPLE regardless. A verbose lookup ("Please pull up the current
  // status, disbursed amount, and last payment date for loan LN-2026-1000
  // so I can update the file") would otherwise be pushed to MEDIUM purely
  // by length, for a task that's no harder than the short version.
  if (namesStructuredIdentifier(prompt)) {
    return "SIMPLE";
  }
  return prompt.length > 500 ? "MEDIUM" : "SIMPLE";
};

export class ConfiguredModelRouter implements ModelRouter {
  constructor(private readonly configuredModelIds: string[]) {}

  async route(request: QueryRequest, user: User): Promise<RoutingDecision> {
    const complexity = complexityFor(request.question);
    const configured = new Set(this.configuredModelIds);
    const candidateModels = user.allowedModels.filter((model) => configured.has(model));

    if ((request.routingMode ?? "PINNED") === "PINNED") {
      return {
        mode: "PINNED",
        requestedModel: request.requestedModel,
        selectedModel: request.requestedModel,
        complexity,
        reason: "The caller explicitly pinned an approved model.",
        candidateModels
      };
    }

    if (candidateModels.length === 0) {
      return {
        mode: "AUTO",
        requestedModel: request.requestedModel,
        selectedModel: request.requestedModel,
        complexity,
        reason: "No configured model intersects the user's model entitlements; policy will fail closed.",
        candidateModels: []
      };
    }

    const preference =
      complexity === "SIMPLE"
        ? ["federis-secure-mini", "federis-secure-ops", "federis-strategic-review"]
        : complexity === "MEDIUM"
          ? ["federis-secure-ops", "federis-secure-mini", "federis-strategic-review"]
          : ["federis-strategic-review", "federis-secure-ops", "federis-secure-mini"];
    const selectedModel =
      preference.find((model) => candidateModels.includes(model)) ?? candidateModels[0]!;

    return {
      mode: "AUTO",
      requestedModel: request.requestedModel,
      selectedModel,
      complexity,
      reason: `Selected an entitled, configured model for ${complexity.toLowerCase()} workload complexity.`,
      candidateModels
    };
  }
}

export class NoopTokenBudgetGovernor implements TokenBudgetGovernor {
  async reserve(input: {
    tenantId: string;
    department: string;
    estimatedTokens: number;
  }): Promise<TokenBudgetDecision> {
    return {
      outcome: "NOT_ENFORCED",
      tenantId: input.tenantId,
      department: input.department,
      estimatedTokens: input.estimatedTokens,
      budgetTokens: null,
      consumedTokens: null,
      reason: "Token-budget enforcement is disabled for this deployment profile."
    };
  }

  async finalize(): Promise<void> {}
}

const withTenantTransaction = async <T>(
  pool: Pool,
  tenantId: string,
  operation: (client: PoolClient) => Promise<T>
): Promise<T> => {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config($1, $2, true)", ["app.current_tenant_id", tenantId]);
    const value = await operation(client);
    await client.query("COMMIT");
    return value;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
};

export class PostgresTokenBudgetGovernor implements TokenBudgetGovernor {
  constructor(private readonly pool: Pool) {}

  // Locks (creating if necessary) the caller's usage row for today and
  // returns both today's counters and the sum of every earlier day this
  // calendar month, so a caller can compute an accurate month-to-date total
  // under FOR UPDATE without a separate rolling-total column to keep in sync.
  private async lockUserMonthUsage(
    client: PoolClient,
    tenantId: string,
    userId: string
  ): Promise<{
    todayTokens: number;
    todayIn: number;
    todayOut: number;
    todayRequests: number;
    priorMonthTokens: number;
    priorMonthIn: number;
    priorMonthOut: number;
    priorMonthRequests: number;
  }> {
    await client.query(
      `INSERT INTO federis_user_usage (tenant_id, user_id, usage_date)
       VALUES ($1, $2, CURRENT_DATE)
       ON CONFLICT (tenant_id, user_id, usage_date) DO NOTHING`,
      [tenantId, userId]
    );
    const today = await client.query<{
      tokens_consumed_day: string;
      tokens_in_day: string;
      tokens_out_day: string;
      requests_day: number;
    }>(
      `SELECT tokens_consumed_day, tokens_in_day, tokens_out_day, requests_day
       FROM federis_user_usage
       WHERE tenant_id = $1 AND user_id = $2 AND usage_date = CURRENT_DATE
       FOR UPDATE`,
      [tenantId, userId]
    );
    const priorDays = await client.query<{ tokens: string; in: string; out: string; requests: string }>(
      `SELECT COALESCE(SUM(tokens_consumed_day), 0) AS tokens,
              COALESCE(SUM(tokens_in_day), 0) AS in,
              COALESCE(SUM(tokens_out_day), 0) AS out,
              COALESCE(SUM(requests_day), 0) AS requests
       FROM federis_user_usage
       WHERE tenant_id = $1 AND user_id = $2
         AND usage_date >= date_trunc('month', CURRENT_DATE)::date
         AND usage_date < CURRENT_DATE`,
      [tenantId, userId]
    );
    return {
      todayTokens: Number(today.rows[0]?.tokens_consumed_day ?? 0),
      todayIn: Number(today.rows[0]?.tokens_in_day ?? 0),
      todayOut: Number(today.rows[0]?.tokens_out_day ?? 0),
      todayRequests: Number(today.rows[0]?.requests_day ?? 0),
      priorMonthTokens: Number(priorDays.rows[0]?.tokens ?? 0),
      priorMonthIn: Number(priorDays.rows[0]?.in ?? 0),
      priorMonthOut: Number(priorDays.rows[0]?.out ?? 0),
      priorMonthRequests: Number(priorDays.rows[0]?.requests ?? 0)
    };
  }

  // Writes today's row given the already-locked counters plus a token/request
  // delta (positive on reserve, negative on release, net-adjusted on
  // finalize). The month totals are recomputed as priorMonth* plus the new
  // today total rather than incremented in place, so they always reflect the
  // true month-to-date sum even across the day boundary. inOutDelta is only
  // non-zero when a real provider usage split was available for this
  // request; estimate-only requests leave the split unchanged.
  private async writeUserMonthUsage(
    client: PoolClient,
    tenantId: string,
    userId: string,
    locked: {
      todayTokens: number;
      todayIn: number;
      todayOut: number;
      todayRequests: number;
      priorMonthTokens: number;
      priorMonthIn: number;
      priorMonthOut: number;
      priorMonthRequests: number;
    },
    tokenDelta: number,
    requestDelta: number,
    inOutDelta?: { inDelta: number; outDelta: number }
  ): Promise<void> {
    const newTodayTokens = Math.max(0, locked.todayTokens + tokenDelta);
    const newTodayRequests = Math.max(0, locked.todayRequests + requestDelta);
    const newTodayIn = Math.max(0, locked.todayIn + (inOutDelta?.inDelta ?? 0));
    const newTodayOut = Math.max(0, locked.todayOut + (inOutDelta?.outDelta ?? 0));
    await client.query(
      `UPDATE federis_user_usage
       SET tokens_consumed_day = $1,
           requests_day = $2,
           tokens_consumed_month = $3,
           requests_month = $4,
           tokens_in_day = $5,
           tokens_out_day = $6,
           tokens_in_month = $7,
           tokens_out_month = $8,
           last_request_at = CASE WHEN $9 > 0 THEN NOW() ELSE last_request_at END,
           updated_at = NOW()
       WHERE tenant_id = $10 AND user_id = $11 AND usage_date = CURRENT_DATE`,
      [
        newTodayTokens,
        newTodayRequests,
        locked.priorMonthTokens + newTodayTokens,
        locked.priorMonthRequests + newTodayRequests,
        newTodayIn,
        newTodayOut,
        locked.priorMonthIn + newTodayIn,
        locked.priorMonthOut + newTodayOut,
        requestDelta,
        tenantId,
        userId
      ]
    );
  }

  // Same shape as lockUserMonthUsage/writeUserMonthUsage above, keyed by
  // model_id instead of user_id — see federis_model_token_usage's own
  // migration comment for why this exists.
  private async lockModelMonthUsage(
    client: PoolClient,
    tenantId: string,
    modelId: string
  ): Promise<{
    todayTokens: number;
    todayIn: number;
    todayOut: number;
    todayRequests: number;
    priorMonthTokens: number;
    priorMonthIn: number;
    priorMonthOut: number;
    priorMonthRequests: number;
  }> {
    await client.query(
      `INSERT INTO federis_model_token_usage (tenant_id, model_id, usage_date)
       VALUES ($1, $2, CURRENT_DATE)
       ON CONFLICT (tenant_id, model_id, usage_date) DO NOTHING`,
      [tenantId, modelId]
    );
    const today = await client.query<{
      tokens_consumed_day: string;
      tokens_in_day: string;
      tokens_out_day: string;
      requests_day: number;
    }>(
      `SELECT tokens_consumed_day, tokens_in_day, tokens_out_day, requests_day
       FROM federis_model_token_usage
       WHERE tenant_id = $1 AND model_id = $2 AND usage_date = CURRENT_DATE
       FOR UPDATE`,
      [tenantId, modelId]
    );
    const priorDays = await client.query<{ tokens: string; in: string; out: string; requests: string }>(
      `SELECT COALESCE(SUM(tokens_consumed_day), 0) AS tokens,
              COALESCE(SUM(tokens_in_day), 0) AS in,
              COALESCE(SUM(tokens_out_day), 0) AS out,
              COALESCE(SUM(requests_day), 0) AS requests
       FROM federis_model_token_usage
       WHERE tenant_id = $1 AND model_id = $2
         AND usage_date >= date_trunc('month', CURRENT_DATE)::date
         AND usage_date < CURRENT_DATE`,
      [tenantId, modelId]
    );
    return {
      todayTokens: Number(today.rows[0]?.tokens_consumed_day ?? 0),
      todayIn: Number(today.rows[0]?.tokens_in_day ?? 0),
      todayOut: Number(today.rows[0]?.tokens_out_day ?? 0),
      todayRequests: Number(today.rows[0]?.requests_day ?? 0),
      priorMonthTokens: Number(priorDays.rows[0]?.tokens ?? 0),
      priorMonthIn: Number(priorDays.rows[0]?.in ?? 0),
      priorMonthOut: Number(priorDays.rows[0]?.out ?? 0),
      priorMonthRequests: Number(priorDays.rows[0]?.requests ?? 0)
    };
  }

  private async writeModelMonthUsage(
    client: PoolClient,
    tenantId: string,
    modelId: string,
    locked: {
      todayTokens: number;
      todayIn: number;
      todayOut: number;
      todayRequests: number;
      priorMonthTokens: number;
      priorMonthIn: number;
      priorMonthOut: number;
      priorMonthRequests: number;
    },
    tokenDelta: number,
    requestDelta: number,
    inOutDelta?: { inDelta: number; outDelta: number }
  ): Promise<void> {
    const newTodayTokens = Math.max(0, locked.todayTokens + tokenDelta);
    const newTodayRequests = Math.max(0, locked.todayRequests + requestDelta);
    const newTodayIn = Math.max(0, locked.todayIn + (inOutDelta?.inDelta ?? 0));
    const newTodayOut = Math.max(0, locked.todayOut + (inOutDelta?.outDelta ?? 0));
    await client.query(
      `UPDATE federis_model_token_usage
       SET tokens_consumed_day = $1,
           requests_day = $2,
           tokens_consumed_month = $3,
           requests_month = $4,
           tokens_in_day = $5,
           tokens_out_day = $6,
           tokens_in_month = $7,
           tokens_out_month = $8,
           updated_at = NOW()
       WHERE tenant_id = $9 AND model_id = $10 AND usage_date = CURRENT_DATE`,
      [
        newTodayTokens,
        newTodayRequests,
        locked.priorMonthTokens + newTodayTokens,
        locked.priorMonthRequests + newTodayRequests,
        newTodayIn,
        newTodayOut,
        locked.priorMonthIn + newTodayIn,
        locked.priorMonthOut + newTodayOut,
        tenantId,
        modelId
      ]
    );
  }

  // Writes one BUDGET decision row in the caller's tenant transaction.
  private async auditBudgetDecision(
    client: PoolClient,
    input: { tenantId: string; requestId: string; userId: string; estimatedTokens: number },
    decision: TokenBudgetDecision,
    context: { deptId: string | null; workspaceId: string | null; scopes: BudgetScopeState[] }
  ): Promise<void> {
    await client.query(
      `INSERT INTO federis_quota_decisions
         (tenant_id, request_id, user_id, dept_id, workspace_id, stage, outcome,
          deciding_scope, limit_type, reason, details)
       VALUES ($1, $2, $3, $4, $5, 'BUDGET', $6, $7, $8, $9, $10)`,
      [
        input.tenantId,
        input.requestId,
        input.userId,
        context.deptId,
        context.workspaceId,
        decision.outcome === "DENIED" ? "DENIED" : "ALLOWED",
        decision.decidingScope ?? null,
        decision.outcome === "DENIED" ? "BUDGET" : null,
        decision.reason,
        JSON.stringify({
          estimatedTokens: input.estimatedTokens,
          scopes: context.scopes.map((scope) => ({
            scope: scope.scope,
            id: scope.id,
            budgetTokens: scope.budgetTokens,
            consumedTokens: scope.consumedTokens
          }))
        })
      ]
    );
  }

  // Department → workspace → user. A request made in a workspace is charged
  // to the user, the workspace and the workspace's owning department (or the
  // user's own department when the workspace has no owner, or there is no
  // workspace). Every row is locked FOR UPDATE in one transaction, every
  // ceiling is checked, and either all of them are charged or none is. When
  // several ceilings would be exceeded, the one with the least room left
  // decides. Each decision is written to federis_quota_decisions.
  async reserve(input: {
    tenantId: string;
    department: string;
    estimatedTokens: number;
    requestId: string;
    userId: string;
    workspaceId?: string | null;
  }): Promise<TokenBudgetDecision> {
    return withTenantTransaction(this.pool, input.tenantId, async (client) => {
      const scopes: BudgetScopeState[] = [];
      const decide = async (
        decision: TokenBudgetDecision,
        deptId: string | null,
        workspaceId: string | null
      ): Promise<TokenBudgetDecision> => {
        await this.auditBudgetDecision(client, input, decision, { deptId, workspaceId, scopes });
        return decision;
      };
      const denied = (
        reason: string,
        decidingScope: BudgetScope,
        budgetTokens: number | null,
        consumedTokens: number | null
      ): TokenBudgetDecision => ({
        outcome: "DENIED",
        tenantId: input.tenantId,
        department: input.department,
        estimatedTokens: input.estimatedTokens,
        budgetTokens,
        consumedTokens,
        decidingScope,
        ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
        reason
      });

      const workspace = input.workspaceId
        ? (
            await client.query<{
              workspace_id: string;
              owner_dept_id: string | null;
              status: string;
              token_budget_monthly: string;
            }>(
              `SELECT workspace_id, owner_dept_id, status, token_budget_monthly
                 FROM federis_workspaces
                WHERE tenant_id = $1 AND workspace_id = $2
                FOR UPDATE`,
              [input.tenantId, input.workspaceId]
            )
          ).rows[0]
        : undefined;
      const workspaceId = workspace?.workspace_id ?? null;
      if (workspace && workspace.status !== "ACTIVE") {
        return decide(
          denied("This workspace is not active, so requests made in it are not allowed.", "WORKSPACE", null, null),
          null,
          workspaceId
        );
      }

      const quota = workspace?.owner_dept_id
        ? await client.query<{ dept_id: string; token_budget_monthly: string }>(
            `SELECT d.dept_id, d.token_budget_monthly
             FROM federis_departments d
             WHERE d.tenant_id = $1 AND d.dept_id = $2
               AND d.status = 'ACTIVE'
             FOR UPDATE`,
            [input.tenantId, workspace.owner_dept_id]
          )
        : await client.query<{ dept_id: string; token_budget_monthly: string }>(
            `SELECT d.dept_id, d.token_budget_monthly
             FROM federis_departments d
             WHERE d.tenant_id = $1 AND (d.code = $2 OR d.name = $2)
               AND d.status = 'ACTIVE'
             FOR UPDATE`,
            [input.tenantId, input.department]
          );
      const row = quota.rows[0];
      if (!row) {
        return decide(
          denied(
            workspace?.owner_dept_id
              ? "The department that owns this workspace has no active token quota."
              : "No active department token quota exists for this tenant and user.",
            "DEPARTMENT",
            null,
            null
          ),
          null,
          workspaceId
        );
      }

      const periodStart = new Date();
      periodStart.setUTCDate(1);
      periodStart.setUTCHours(0, 0, 0, 0);
      const nextMonth = new Date(periodStart);
      nextMonth.setUTCMonth(nextMonth.getUTCMonth() + 1);
      await client.query(
        `INSERT INTO federis_department_usage
           (usage_id, tenant_id, dept_id, period_start, period_end,
            tokens_consumed, tokens_budget, updated_at)
         VALUES ($1, $2, $3, $4::date, ($5::date - 1), 0, $6, NOW())
         ON CONFLICT (dept_id, period_start) DO NOTHING`,
        [randomUUID(), input.tenantId, row.dept_id, periodStart.toISOString(), nextMonth.toISOString(), row.token_budget_monthly]
      );
      const usage = await client.query<{ tokens_consumed: string }>(
        `SELECT tokens_consumed FROM federis_department_usage
         WHERE tenant_id = $1 AND dept_id = $2 AND period_start = $3::date
         FOR UPDATE`,
        [input.tenantId, row.dept_id, periodStart.toISOString()]
      );
      const consumedTokens = Number(usage.rows[0]?.tokens_consumed ?? 0);
      const budgetTokens = Number(row.token_budget_monthly);
      // A zero monthly budget is the documented unlimited setting. It must not
      // become an implicit deny-all policy merely because enforcement is enabled.
      scopes.push({ scope: "DEPARTMENT", id: row.dept_id, budgetTokens: budgetTokens > 0 ? budgetTokens : null, consumedTokens });

      if (workspace) {
        await client.query(
          `INSERT INTO federis_workspace_usage (tenant_id, workspace_id, period_start)
           VALUES ($1, $2, $3::date)
           ON CONFLICT (tenant_id, workspace_id, period_start) DO NOTHING`,
          [input.tenantId, workspace.workspace_id, periodStart.toISOString()]
        );
        const workspaceUsage = await client.query<{ tokens_consumed: string }>(
          `SELECT tokens_consumed FROM federis_workspace_usage
           WHERE tenant_id = $1 AND workspace_id = $2 AND period_start = $3::date
           FOR UPDATE`,
          [input.tenantId, workspace.workspace_id, periodStart.toISOString()]
        );
        const workspaceBudget = Number(workspace.token_budget_monthly);
        scopes.push({
          scope: "WORKSPACE",
          id: workspace.workspace_id,
          budgetTokens: workspaceBudget > 0 ? workspaceBudget : null,
          consumedTokens: Number(workspaceUsage.rows[0]?.tokens_consumed ?? 0)
        });
      }

      // A per-user monthly budget override, when set, is an additional
      // ceiling underneath the department and workspace — not a replacement.
      const userOverride = await client.query<{ token_budget_monthly: string | null; requests_enabled: boolean }>(
        `SELECT token_budget_monthly, requests_enabled
         FROM federis_user_quotas
         WHERE tenant_id = $1 AND user_id = $2
           AND (effective_from IS NULL OR effective_from <= NOW())
           AND (effective_until IS NULL OR effective_until > NOW())`,
        [input.tenantId, input.userId]
      );
      const userQuota = userOverride.rows[0];
      if (userQuota && userQuota.requests_enabled === false) {
        return decide(
          denied("This user's access is disabled by an administrator override.", "USER", budgetTokens, consumedTokens),
          row.dept_id,
          workspaceId
        );
      }
      const userBudgetTokens =
        userQuota?.token_budget_monthly !== null && userQuota?.token_budget_monthly !== undefined
          ? Number(userQuota.token_budget_monthly)
          : null;
      const lockedUserUsage = await this.lockUserMonthUsage(client, input.tenantId, input.userId);
      scopes.push({
        scope: "USER",
        id: input.userId,
        budgetTokens: userBudgetTokens !== null && userBudgetTokens > 0 ? userBudgetTokens : null,
        consumedTokens: lockedUserUsage.priorMonthTokens + lockedUserUsage.todayTokens
      });

      // The tightest ceiling: the exceeded scope with the least room left.
      const exceeded = scopes
        .filter((scope) => scope.budgetTokens !== null && scope.consumedTokens + input.estimatedTokens > scope.budgetTokens)
        .sort((a, b) => a.budgetTokens! - a.consumedTokens - (b.budgetTokens! - b.consumedTokens));
      const tightest = exceeded[0];
      if (tightest) {
        const reason =
          tightest.scope === "DEPARTMENT"
            ? "The estimated request tokens would exceed the monthly department budget."
            : tightest.scope === "WORKSPACE"
              ? "The estimated request tokens would exceed the monthly workspace budget."
              : "The estimated request tokens would exceed this user's monthly token budget.";
        return decide(
          denied(reason, tightest.scope, tightest.budgetTokens, tightest.consumedTokens),
          row.dept_id,
          workspaceId
        );
      }

      const reservationId = `tbr_${randomUUID()}`;
      await client.query(
        `UPDATE federis_department_usage
         SET tokens_consumed = tokens_consumed + $1, updated_at = NOW()
         WHERE tenant_id = $2 AND dept_id = $3 AND period_start = $4::date`,
        [input.estimatedTokens, input.tenantId, row.dept_id, periodStart.toISOString()]
      );
      if (workspace) {
        await client.query(
          `UPDATE federis_workspace_usage
           SET tokens_consumed = tokens_consumed + $1, api_calls = api_calls + 1, updated_at = NOW()
           WHERE tenant_id = $2 AND workspace_id = $3 AND period_start = $4::date`,
          [input.estimatedTokens, input.tenantId, workspace.workspace_id, periodStart.toISOString()]
        );
      }
      await this.writeUserMonthUsage(client, input.tenantId, input.userId, lockedUserUsage, input.estimatedTokens, 1);
      await client.query(
        `INSERT INTO federis_token_budget_reservations
           (reservation_id, tenant_id, dept_id, request_id, user_id,
            period_start, estimated_tokens, status, workspace_id)
         VALUES ($1, $2, $3, $4, $5, $6::date, $7, 'RESERVED', $8)`,
        [reservationId, input.tenantId, row.dept_id, input.requestId, input.userId, periodStart.toISOString(), input.estimatedTokens, workspaceId]
      );

      return decide(
        {
          outcome: "RESERVED",
          tenantId: input.tenantId,
          department: input.department,
          estimatedTokens: input.estimatedTokens,
          budgetTokens,
          consumedTokens,
          reservationId,
          decidingScope: null,
          ...(workspaceId ? { workspaceId } : {}),
          reason: workspace
            ? "Tokens were atomically reserved against the monthly department, workspace and user budgets."
            : "Tokens were atomically reserved against the monthly department and user budgets."
        },
        row.dept_id,
        workspaceId
      );
    });
  }

  async finalize(
    decision: TokenBudgetDecision,
    actualTokens: number,
    breakdown?: { promptTokens: number; completionTokens: number },
    modelId?: string
  ): Promise<void> {
    if (decision.outcome !== "RESERVED" || !decision.reservationId) return;
    await withTenantTransaction(this.pool, decision.tenantId, async (client) => {
      const reservation = await client.query<{
        dept_id: string;
        period_start: string;
        estimated_tokens: number;
        status: string;
        user_id: string;
        workspace_id: string | null;
      }>(
        `SELECT dept_id, period_start, estimated_tokens, status, user_id, workspace_id
         FROM federis_token_budget_reservations
         WHERE tenant_id = $1 AND reservation_id = $2 FOR UPDATE`,
        [decision.tenantId, decision.reservationId]
      );
      const row = reservation.rows[0];
      if (!row || row.status !== "RESERVED") return;
      const normalizedActual = Math.max(0, Math.round(actualTokens));
      await client.query(
        `UPDATE federis_department_usage
         SET tokens_consumed = GREATEST(0, tokens_consumed + $1 - $2),
             tokens_in = tokens_in + $3,
             tokens_out = tokens_out + $4,
             updated_at = NOW()
         WHERE tenant_id = $5 AND dept_id = $6 AND period_start = $7`,
        [
          normalizedActual,
          row.estimated_tokens,
          breakdown?.promptTokens ?? 0,
          breakdown?.completionTokens ?? 0,
          decision.tenantId,
          row.dept_id,
          row.period_start
        ]
      );
      if (row.workspace_id) {
        await client.query(
          `UPDATE federis_workspace_usage
           SET tokens_consumed = GREATEST(0, tokens_consumed + $1 - $2), updated_at = NOW()
           WHERE tenant_id = $3 AND workspace_id = $4 AND period_start = $5`,
          [normalizedActual, row.estimated_tokens, decision.tenantId, row.workspace_id, row.period_start]
        );
      }
      // Reconcile the user's day/month counters from the estimate to the
      // actual token count. This assumes the reservation and its finalize
      // call fall on the same calendar day, which holds for the governed
      // query lifecycle (reserve and finalize both happen within one request).
      const lockedUserUsage = await this.lockUserMonthUsage(client, decision.tenantId, row.user_id);
      await this.writeUserMonthUsage(
        client,
        decision.tenantId,
        row.user_id,
        lockedUserUsage,
        normalizedActual - row.estimated_tokens,
        0,
        breakdown ? { inDelta: breakdown.promptTokens, outDelta: breakdown.completionTokens } : undefined
      );
      // Unlike the user/department rows above, the model table was never
      // touched at reserve() time (reserve() has no model dimension), so
      // this is a fresh add of the actual outcome rather than a
      // reconciliation delta from an estimate.
      if (modelId) {
        const lockedModelUsage = await this.lockModelMonthUsage(client, decision.tenantId, modelId);
        await this.writeModelMonthUsage(
          client,
          decision.tenantId,
          modelId,
          lockedModelUsage,
          normalizedActual,
          1,
          breakdown ? { inDelta: breakdown.promptTokens, outDelta: breakdown.completionTokens } : undefined
        );
      }
      await client.query(
        `UPDATE federis_token_budget_reservations
         SET actual_tokens = $1, status = 'FINALIZED', finalized_at = NOW()
         WHERE tenant_id = $2 AND reservation_id = $3`,
        [normalizedActual, decision.tenantId, decision.reservationId]
      );
    });
  }
}

export class PostgresHumanApprovalGate implements HumanApprovalGate {
  constructor(private readonly pool: Pool) {}

  async evaluate(input: {
    tenantId: string;
    userId: string;
    request: QueryRequest;
    selectedModel: string;
  }): Promise<ApprovalDecision> {
    const releaseMode = input.request.releaseMode ?? "INTERNAL";
    if (releaseMode === "INTERNAL") {
      return {
        outcome: "NOT_REQUIRED",
        releaseMode: "INTERNAL",
        reason: "Internal responses do not require a customer-release approval."
      };
    }
    if (!input.request.approvalId) {
      return {
        outcome: "DENIED",
        releaseMode,
        reason: "Customer-facing and regulated releases require an explicit approval ID."
      };
    }

    return withTenantTransaction(this.pool, input.tenantId, async (client) => {
      const result = await client.query<{
        approval_id: string;
        approver_user_id: string;
      }>(
        `SELECT approval_id, approver_user_id
         FROM federis_query_approvals
         WHERE tenant_id = $1 AND approval_id = $2 AND requester_user_id = $3
           AND release_mode = $4 AND status = 'APPROVED'
           AND expires_at > NOW()
           AND (scope->>'requestedModel' IS NULL OR scope->>'requestedModel' = $5)`,
        [input.tenantId, input.request.approvalId, input.userId, releaseMode, input.selectedModel]
      );
      const approval = result.rows[0];
      return approval
        ? {
            outcome: "APPROVED",
            releaseMode,
            approvalId: approval.approval_id,
            approverUserId: approval.approver_user_id,
            reason: "A valid, unexpired, independently approved release authorization was verified."
          }
        : {
            outcome: "DENIED",
            releaseMode,
            approvalId: input.request.approvalId,
            reason: "The approval is missing, expired, rejected, out of scope, or belongs to another tenant/requester."
          };
    });
  }
}

export class InternalOnlyApprovalGate implements HumanApprovalGate {
  async evaluate(input: { request: QueryRequest }): Promise<ApprovalDecision> {
    const releaseMode = input.request.releaseMode ?? "INTERNAL";
    return releaseMode === "INTERNAL"
      ? { outcome: "NOT_REQUIRED", releaseMode: "INTERNAL", reason: "Internal response." }
      : {
          outcome: "DENIED",
          releaseMode,
          ...(input.request.approvalId ? { approvalId: input.request.approvalId } : {}),
          reason: "External release approvals require the PostgreSQL governance store."
        };
  }
}

export const estimateTokens = (text: string): number =>
  Math.max(1, Math.ceil(text.length / 4));
