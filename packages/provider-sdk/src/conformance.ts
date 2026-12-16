import {
  ProviderDescriptorSchema,
  ProviderEvidenceSchema,
  ProviderExecutionContextSchema,
  ProviderHealthSchema,
  type FederisProvider,
  type ProviderConformanceResult,
  type ProviderEvidence,
  type ProviderExecutionContext
} from "./contracts.js";

type ConformanceCheck = ProviderConformanceResult["checks"][number];

const recordCheck = async (
  checks: ConformanceCheck[],
  name: string,
  check: () => void | Promise<void>
): Promise<void> => {
  try {
    await check();
    checks.push({ name, passed: true });
  } catch (error) {
    checks.push({
      name,
      passed: false,
      detail: error instanceof Error ? error.message : String(error)
    });
  }
};

export const runProviderConformance = async <Request, Result>(input: {
  provider: FederisProvider<Request, Result>;
  request: Request;
  desiredStateId: string;
  context: ProviderExecutionContext;
}): Promise<ProviderConformanceResult> => {
  const { provider, request, desiredStateId } = input;
  const context = ProviderExecutionContextSchema.parse(input.context);
  const checks: ConformanceCheck[] = [];
  let executionResult: Result | undefined;

  await recordCheck(checks, "descriptor", () => {
    ProviderDescriptorSchema.parse(provider.descriptor);
    if (!provider.descriptor.external) {
      throw new Error("Infrastructure providers must be declared external.");
    }
  });

  await recordCheck(checks, "configuration", () =>
    provider.validateConfiguration()
  );

  await recordCheck(checks, "health", async () => {
    ProviderHealthSchema.parse(await provider.health());
  });

  await recordCheck(checks, "execute", async () => {
    executionResult = await provider.execute(request, context);
  });

  await recordCheck(checks, "evidence", async () => {
    if (executionResult === undefined) {
      throw new Error("Execution did not return a result.");
    }
    const evidence = await provider.collectEvidence(executionResult, context);
    if (evidence.length === 0) {
      throw new Error("Provider returned no execution evidence.");
    }
    evidence.forEach((item: ProviderEvidence) => {
      const parsed = ProviderEvidenceSchema.parse(item);
      if (parsed.providerId !== provider.descriptor.id) {
        throw new Error("Evidence provider ID does not match the descriptor.");
      }
      if (parsed.operationId !== context.operationId) {
        throw new Error(
          "Evidence operation ID does not match the request context."
        );
      }
      if (parsed.tenantId !== context.tenantId) {
        throw new Error(
          "Evidence tenant ID does not match the request context."
        );
      }
    });
  });

  await recordCheck(checks, "reconcile", async () => {
    await provider.reconcile(desiredStateId, context);
  });

  return {
    providerId: provider.descriptor.id,
    checkedAt: new Date().toISOString(),
    passed: checks.every((check) => check.passed),
    checks
  };
};
