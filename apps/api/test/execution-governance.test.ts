import { describe, expect, it, vi } from "vitest";
import { buildBootstrapData } from "@federis/test-data";
import { QueryRequestSchema } from "@federis/contracts";
import {
  ConfiguredModelRouter,
  InternalOnlyApprovalGate,
  NoopTokenBudgetGovernor,
  PostgresTokenBudgetGovernor
} from "../src/infrastructure/execution-governance.js";
import { parseApiConfig } from "../src/infrastructure/config.js";
import { buildPlatform } from "../src/infrastructure/platform.js";
import type { Pool } from "pg";

describe("query execution governance", () => {
  const user = buildBootstrapData("army").users[0]!;

  it("routes automatically only within configured user entitlements", async () => {
    const router = new ConfiguredModelRouter([
      "federis-secure-mini",
      "federis-strategic-review"
    ]);
    const request = QueryRequestSchema.parse({
      userId: user.id,
      question: "List the current approved evidence sources.",
      targetRegion: "IN",
      requestedClassification: "CONFIDENTIAL",
      requestedModel: "federis-strategic-review",
      routingMode: "AUTO"
    });

    const decision = await router.route(request, user);
    expect(decision.mode).toBe("AUTO");
    expect(decision.selectedModel).toBe("federis-secure-mini");
    expect(user.allowedModels).toContain(decision.selectedModel);
  });

  it("fails closed for external release when no approval store exists", async () => {
    const gate = new InternalOnlyApprovalGate();
    const request = QueryRequestSchema.parse({
      userId: user.id,
      question: "Prepare a customer-facing summary.",
      targetRegion: "IN",
      requestedClassification: "CONFIDENTIAL",
      requestedModel: "federis-secure-mini",
      releaseMode: "CUSTOMER_FACING"
    });

    await expect(gate.evaluate({ request })).resolves.toMatchObject({
      outcome: "DENIED",
      releaseMode: "CUSTOMER_FACING"
    });
  });

  it("makes disabled budget enforcement explicit in evidence", async () => {
    const governor = new NoopTokenBudgetGovernor();
    await expect(
      governor.reserve({
        tenantId: "tenant-test",
        department: "Risk",
        estimatedTokens: 128
      })
    ).resolves.toMatchObject({ outcome: "NOT_ENFORCED", estimatedTokens: 128 });
  });

  it("reserves requests when a department uses the documented unlimited budget", async () => {
    const client = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("FROM federis_departments d")) {
          return { rows: [{ dept_id: "dept-retail", token_budget_monthly: "0" }] };
        }
        if (sql.includes("SELECT tokens_consumed")) {
          return { rows: [{ tokens_consumed: "0" }] };
        }
        return { rows: [] };
      }),
      release: vi.fn()
    };
    const pool = { connect: vi.fn().mockResolvedValue(client) } as unknown as Pool;
    const governor = new PostgresTokenBudgetGovernor(pool);

    await expect(governor.reserve({
      tenantId: "tenant-test",
      department: "Retail Banking",
      estimatedTokens: 128,
      requestId: "request-unlimited-budget",
      userId: "user-test"
    })).resolves.toMatchObject({
      outcome: "RESERVED",
      budgetTokens: 0
    });
  });

  it("releases a token reservation when downstream execution fails", async () => {
    const platform = buildPlatform({
      enableDemoFailures: false,
      config: parseApiConfig({
        FEDERIS_CONTROL_PLANE_STORE_MODE: "file",
        FEDERIS_ALLOW_FILE_CONTROL_PLANE_STORE: "true"
      })
    });
    const finalize = vi.fn(async () => undefined);
    Object.assign(platform.queryService as unknown as Record<string, unknown>, {
      tokenBudgetGovernor: {
        reserve: async () => ({
          outcome: "RESERVED" as const,
          tenantId: "tenant_federis_internal",
          department: "Intelligence",
          estimatedTokens: 256,
          budgetTokens: 10_000,
          consumedTokens: 0,
          reservationId: "tbr_failure_test",
          reason: "Test reservation."
        }),
        finalize
      },
      inferenceProvider: {
        generate: async () => {
          throw new Error("inference unavailable");
        }
      }
    });

    await expect(
      platform.queryService.execute({
        userId: "analyst_l2_india",
        question: "Summarize drone activity in the western corridor.",
        targetRegion: "IN",
        requestedClassification: "SECRET",
        requestedModel: "federis-secure-mini"
      })
    ).rejects.toThrow("inference unavailable");

    expect(finalize).toHaveBeenCalledOnce();
    expect(finalize).toHaveBeenCalledWith(
      expect.objectContaining({ reservationId: "tbr_failure_test" }),
      0
    );
  });
});
