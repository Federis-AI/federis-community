import {
  ProviderDescriptorSchema,
  ProviderExecutionContextSchema,
  ProviderHealthSchema,
  type FederisProvider,
  type ProviderDescriptor,
  type ProviderEvidence,
  type ProviderExecutionContext,
  type ProviderHealth
} from "./contracts.js";

export type FakeProviderCall<Request> = {
  method: "execute" | "reconcile";
  request?: Request;
  desiredStateId?: string;
  context: ProviderExecutionContext;
};

export type FakeProviderOptions<
  Request,
  Result,
  Evidence extends ProviderEvidence = ProviderEvidence
> = {
  descriptor: ProviderDescriptor;
  health?: ProviderHealth;
  validateConfiguration?: () => void | Promise<void>;
  execute: (
    request: Request,
    context: ProviderExecutionContext
  ) => Result | Promise<Result>;
  collectEvidence: (
    result: Result,
    context: ProviderExecutionContext
  ) => Evidence[] | Promise<Evidence[]>;
  reconcile: (
    desiredStateId: string,
    context: ProviderExecutionContext
  ) => Result | Promise<Result>;
};

export class FakeFederisProvider<
  Request,
  Result,
  Evidence extends ProviderEvidence = ProviderEvidence
> implements FederisProvider<Request, Result, Evidence> {
  public readonly descriptor: ProviderDescriptor;
  public readonly calls: Array<FakeProviderCall<Request>> = [];

  private currentHealth: ProviderHealth;

  public constructor(
    private readonly options: FakeProviderOptions<Request, Result, Evidence>
  ) {
    this.descriptor = ProviderDescriptorSchema.parse(options.descriptor);
    this.currentHealth = ProviderHealthSchema.parse(
      options.health ?? {
        status: "HEALTHY",
        runtimeStatus: "VERIFIED",
        checkedAt: new Date().toISOString(),
        reasons: [],
        details: { deterministicFake: true }
      }
    );
  }

  public setHealth(health: ProviderHealth): void {
    this.currentHealth = ProviderHealthSchema.parse(health);
  }

  public async validateConfiguration(): Promise<void> {
    await this.options.validateConfiguration?.();
  }

  public async health(): Promise<ProviderHealth> {
    return ProviderHealthSchema.parse({
      ...this.currentHealth,
      checkedAt: new Date().toISOString()
    });
  }

  public async execute(
    request: Request,
    context: ProviderExecutionContext
  ): Promise<Result> {
    const parsedContext = ProviderExecutionContextSchema.parse(context);
    this.calls.push({ method: "execute", request, context: parsedContext });
    return this.options.execute(request, parsedContext);
  }

  public async collectEvidence(
    result: Result,
    context: ProviderExecutionContext
  ): Promise<Evidence[]> {
    return this.options.collectEvidence(
      result,
      ProviderExecutionContextSchema.parse(context)
    );
  }

  public async reconcile(
    desiredStateId: string,
    context: ProviderExecutionContext
  ): Promise<Result> {
    const parsedContext = ProviderExecutionContextSchema.parse(context);
    this.calls.push({
      method: "reconcile",
      desiredStateId,
      context: parsedContext
    });
    return this.options.reconcile(desiredStateId, parsedContext);
  }
}
