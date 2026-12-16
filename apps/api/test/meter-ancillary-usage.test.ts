import { describe, expect, it, vi } from "vitest";
import { QueryService } from "../src/application/query-service.js";
import type { TokenBudgetDecision, TokenBudgetGovernor } from "../src/infrastructure/execution-governance.js";

// meterAncillaryUsage only touches the token budget governor, so every other
// QueryService dependency can be a minimal stub — this keeps the test
// focused on the one behavior under test without standing up the full
// governed query pipeline (policy, sovereignty, retrieval, inference, etc).
type QueryServiceArgs = ConstructorParameters<typeof QueryService>;

const buildQueryService = (governor: TokenBudgetGovernor): QueryService => {
  const stub = {} as unknown;
  const args = [
    stub, // users
    stub, // policyEngine
    stub, // sovereigntyEngine
    stub, // retrievalEngine
    stub, // inferenceProvider
    stub, // guardrailsEngine
    stub, // hallucinationShield
    stub, // auditVault
    stub, // metricsRegistry
    stub, // llmObservabilitySink
    stub, // modelRouter
    governor,
    stub // humanApprovalGate
  ] as unknown as QueryServiceArgs;
  return new QueryService(...args);
};

describe("QueryService.meterAncillaryUsage", () => {
  it("allows and finalizes the reservation when the governor reserves tokens", async () => {
    const finalize = vi.fn().mockResolvedValue(undefined);
    const decision: TokenBudgetDecision = {
      outcome: "RESERVED",
      tenantId: "tenant_bankhq",
      department: "Core Engineering",
      estimatedTokens: 42,
      budgetTokens: 1000,
      consumedTokens: 10,
      reservationId: "tbr_test",
      reason: "reserved"
    };
    const governor: TokenBudgetGovernor = {
      reserve: vi.fn().mockResolvedValue(decision),
      finalize
    };
    const service = buildQueryService(governor);

    const result = await service.meterAncillaryUsage({
      userId: "user-1",
      department: "Core Engineering",
      tenantId: "tenant_bankhq",
      estimatedTokens: 42,
      requestId: "req-1"
    });

    expect(result).toEqual({ allowed: true, reason: "reserved" });
    expect(finalize).toHaveBeenCalledWith(decision, 42);
  });

  it("denies and does not finalize when the governor denies the reservation", async () => {
    const finalize = vi.fn().mockResolvedValue(undefined);
    const decision: TokenBudgetDecision = {
      outcome: "DENIED",
      tenantId: "tenant_bankhq",
      department: "Core Engineering",
      estimatedTokens: 42,
      budgetTokens: 100,
      consumedTokens: 100,
      reason: "The estimated request tokens would exceed the monthly department budget."
    };
    const governor: TokenBudgetGovernor = {
      reserve: vi.fn().mockResolvedValue(decision),
      finalize
    };
    const service = buildQueryService(governor);

    const result = await service.meterAncillaryUsage({
      userId: "user-1",
      department: "Core Engineering",
      tenantId: "tenant_bankhq",
      estimatedTokens: 42,
      requestId: "req-2"
    });

    expect(result).toEqual({
      allowed: false,
      reason: "The estimated request tokens would exceed the monthly department budget."
    });
    expect(finalize).not.toHaveBeenCalled();
  });
});
