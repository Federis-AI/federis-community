import { createHash } from "node:crypto";

import { z } from "zod/v3";

import {
  FederisProviderError,
  ProviderDescriptorSchema,
  ProviderEvidenceSchema,
  ProviderExecutionContextSchema,
  ProviderHealthSchema,
  type FederisProvider,
  type ProviderDescriptor,
  type ProviderEvidence,
  type ProviderExecutionContext,
  type ProviderHealth
} from "./contracts.js";

export const TaurusSimulationProviderKindSchema = z.enum([
  "COMPUTE",
  "KUBERNETES",
  "BMC",
  "GPU",
  "STORAGE",
  "NETWORK",
  "INFERENCE",
  "IDENTITY",
  "KEYS",
  "OBSERVABILITY",
  "METERING",
  "BILLING_EXPORT",
  "SUPPORT",
  "WORKSPACE",
  "KNOWLEDGE"
]);
export type TaurusSimulationProviderKind = z.infer<
  typeof TaurusSimulationProviderKindSchema
>;

export const TaurusSimulationFailureModeSchema = z.enum(["RETRYABLE", "FATAL"]);
export type TaurusSimulationFailureMode = z.infer<
  typeof TaurusSimulationFailureModeSchema
>;

export const TaurusSimulationActionRequestSchema = z.object({
  action: z.string().min(1).max(160),
  resourceId: z.string().min(1).max(200),
  parameters: z.record(z.string(), z.unknown()).default({}),
  failureMode: TaurusSimulationFailureModeSchema.optional()
});
export type TaurusSimulationActionRequest = z.infer<
  typeof TaurusSimulationActionRequestSchema
>;

export const TaurusSimulationResourceSchema = z.object({
  providerId: z.string().min(1).max(160),
  tenantId: z.string().min(1).max(200),
  resourceId: z.string().min(1).max(200),
  status: z.enum(["ACTIVE", "INACTIVE", "OBSERVED"]),
  lastAction: z.string().min(1).max(160),
  revision: z.number().int().positive(),
  attributes: z.record(z.string(), z.unknown()).default({}),
  updatedAt: z.string().datetime()
});
export type TaurusSimulationResource = z.infer<
  typeof TaurusSimulationResourceSchema
>;

export const TaurusSimulationActionResultSchema = z.object({
  mode: z.literal("SIMULATION"),
  providerId: z.string().min(1).max(160),
  providerKind: TaurusSimulationProviderKindSchema,
  action: z.string().min(1).max(160),
  resource: TaurusSimulationResourceSchema,
  stateRevision: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  idempotentReplay: z.boolean(),
  output: z.record(z.string(), z.unknown()).default({}),
  completedAt: z.string().datetime()
});
export type TaurusSimulationActionResult = z.infer<
  typeof TaurusSimulationActionResultSchema
>;

export const TaurusSimulationEventSchema = z.object({
  eventId: z.string().min(1).max(200),
  providerId: z.string().min(1).max(160),
  providerKind: TaurusSimulationProviderKindSchema,
  tenantId: z.string().min(1).max(200),
  operationId: z.string().min(1).max(200),
  action: z.string().min(1).max(160),
  resourceId: z.string().min(1).max(200),
  outcome: z.enum(["SUCCEEDED", "FAILED"]),
  stateRevision: z
    .string()
    .regex(/^sha256:[a-f0-9]{64}$/)
    .optional(),
  occurredAt: z.string().datetime()
});
export type TaurusSimulationEvent = z.infer<typeof TaurusSimulationEventSchema>;

export type TaurusSimulationProviderDefinition = {
  id: string;
  kind: TaurusSimulationProviderKind;
  displayName: string;
  actions: string[];
};

const secretKeyPattern = /(?:secret|password|token|credential|private.?key)/iu;

const redact = (value: unknown, key = ""): unknown => {
  if (secretKeyPattern.test(key)) return "[REDACTED]";
  if (Array.isArray(value)) return value.map((item) => redact(item));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(
        ([childKey, child]) => [childKey, redact(child, childKey)]
      )
    );
  }
  return value;
};

const canonicalize = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, child]) => [key, canonicalize(child)])
    );
  }
  return value;
};

const hash = (value: unknown): string =>
  `sha256:${createHash("sha256")
    .update(JSON.stringify(canonicalize(value)))
    .digest("hex")}`;

const inactiveAction =
  /(?:delete|release|detach|revoke|close|stop|undeploy|unmount)$/u;
const observedAction =
  /(?:read|list|inventory|export|preview|validate|discover)$/u;

const statusFor = (action: string): TaurusSimulationResource["status"] =>
  inactiveAction.test(action)
    ? "INACTIVE"
    : observedAction.test(action)
      ? "OBSERVED"
      : "ACTIVE";

const resourceKey = (tenantId: string, resourceId: string): string =>
  `${tenantId}\u0000${resourceId}`;
const replayKey = (context: ProviderExecutionContext): string =>
  `${context.tenantId}\u0000${context.idempotencyKey}`;

export class DeterministicTaurusSimulationProvider implements FederisProvider<
  TaurusSimulationActionRequest,
  TaurusSimulationActionResult
> {
  public readonly descriptor: ProviderDescriptor;
  public readonly simulationKind: TaurusSimulationProviderKind;

  readonly #allowedActions: ReadonlySet<string>;
  readonly #resources = new Map<string, TaurusSimulationResource>();
  readonly #replays = new Map<
    string,
    { requestHash: string; result: TaurusSimulationActionResult }
  >();
  readonly #events: TaurusSimulationEvent[] = [];
  readonly #now: () => Date;
  #sequence = 0;
  #health: ProviderHealth;

  public constructor(
    definition: TaurusSimulationProviderDefinition,
    options: { now?: () => Date } = {}
  ) {
    this.simulationKind = TaurusSimulationProviderKindSchema.parse(
      definition.kind
    );
    this.#allowedActions = new Set(["state.reconcile", ...definition.actions]);
    this.#now = options.now ?? (() => new Date());
    this.descriptor = ProviderDescriptorSchema.parse({
      id: definition.id,
      kind: `simulator.${definition.kind.toLocaleLowerCase("en-US")}`,
      displayName: definition.displayName,
      version: "1.0.0",
      implementation: "federis-deterministic-simulator",
      capabilities: [...this.#allowedActions],
      deploymentProfiles: ["local-demo", "test"],
      licenseId: "MIT",
      external: true,
      evidenceTypes: ["taurus.simulation.action"]
    });
    this.#health = ProviderHealthSchema.parse({
      status: "HEALTHY",
      runtimeStatus: "CONNECTED",
      checkedAt: this.#now().toISOString(),
      reasons: ["Deterministic simulator; no external system is connected."],
      details: { simulation: true, providerKind: this.simulationKind }
    });
  }

  public async validateConfiguration(): Promise<void> {
    ProviderDescriptorSchema.parse(this.descriptor);
  }

  public async health(): Promise<ProviderHealth> {
    return ProviderHealthSchema.parse({
      ...this.#health,
      checkedAt: this.#now().toISOString()
    });
  }

  public setHealth(health: ProviderHealth): void {
    this.#health = ProviderHealthSchema.parse(health);
  }

  public async execute(
    request: TaurusSimulationActionRequest,
    context: ProviderExecutionContext
  ): Promise<TaurusSimulationActionResult> {
    const parsedRequest = TaurusSimulationActionRequestSchema.parse(request);
    const parsedContext = ProviderExecutionContextSchema.parse(context);
    if (!this.#allowedActions.has(parsedRequest.action)) {
      throw new FederisProviderError({
        code: "UNSUPPORTED_OPERATION",
        providerId: this.descriptor.id,
        retryable: false,
        safeMessage: "The simulator does not support the requested action.",
        metadata: { action: parsedRequest.action }
      });
    }

    const requestHash = hash(parsedRequest);
    const existingReplay = this.#replays.get(replayKey(parsedContext));
    if (existingReplay) {
      if (existingReplay.requestHash !== requestHash) {
        throw new FederisProviderError({
          code: "RESOURCE_CONFLICT",
          providerId: this.descriptor.id,
          retryable: false,
          safeMessage:
            "The idempotency key was already used for a different simulator request.",
          metadata: { simulation: true }
        });
      }
      return TaurusSimulationActionResultSchema.parse({
        ...existingReplay.result,
        idempotentReplay: true
      });
    }
    if (parsedRequest.failureMode) {
      this.recordEvent(parsedContext, parsedRequest, "FAILED");
      throw new FederisProviderError({
        code:
          parsedRequest.failureMode === "RETRYABLE"
            ? "DEPENDENCY_UNAVAILABLE"
            : "VERIFICATION_FAILED",
        providerId: this.descriptor.id,
        retryable: parsedRequest.failureMode === "RETRYABLE",
        safeMessage: "The requested deterministic simulator failure occurred.",
        metadata: { simulation: true, failureMode: parsedRequest.failureMode }
      });
    }

    const key = resourceKey(parsedContext.tenantId, parsedRequest.resourceId);
    const current = this.#resources.get(key);
    const completedAt = this.#now().toISOString();
    const resource = TaurusSimulationResourceSchema.parse({
      providerId: this.descriptor.id,
      tenantId: parsedContext.tenantId,
      resourceId: parsedRequest.resourceId,
      status: statusFor(parsedRequest.action),
      lastAction: parsedRequest.action,
      revision: (current?.revision ?? 0) + 1,
      attributes: redact(parsedRequest.parameters),
      updatedAt: completedAt
    });
    this.#resources.set(key, resource);
    const stateRevision = hash(resource);
    const result = TaurusSimulationActionResultSchema.parse({
      mode: "SIMULATION",
      providerId: this.descriptor.id,
      providerKind: this.simulationKind,
      action: parsedRequest.action,
      resource,
      stateRevision,
      idempotentReplay: false,
      output: {
        acceptedParameterKeys: Object.keys(parsedRequest.parameters).sort(),
        simulationSequence: this.#sequence + 1
      },
      completedAt
    });
    this.#replays.set(replayKey(parsedContext), { requestHash, result });
    this.recordEvent(parsedContext, parsedRequest, "SUCCEEDED", stateRevision);
    return result;
  }

  public async reconcile(
    desiredStateId: string,
    context: ProviderExecutionContext
  ): Promise<TaurusSimulationActionResult> {
    const reconciliationContext = ProviderExecutionContextSchema.parse({
      ...context,
      idempotencyKey: `${context.idempotencyKey}:reconcile`.slice(0, 300)
    });
    return this.execute(
      {
        action: "state.reconcile",
        resourceId: desiredStateId,
        parameters: { desiredStateId }
      },
      reconciliationContext
    );
  }

  public async collectEvidence(
    result: TaurusSimulationActionResult,
    context: ProviderExecutionContext
  ): Promise<ProviderEvidence[]> {
    const parsed = TaurusSimulationActionResultSchema.parse(result);
    const parsedContext = ProviderExecutionContextSchema.parse(context);
    return [
      ProviderEvidenceSchema.parse({
        evidenceId: `sim-evidence-${hash({
          providerId: this.descriptor.id,
          operationId: parsedContext.operationId,
          resourceId: parsed.resource.resourceId,
          revision: parsed.resource.revision
        }).slice(7, 31)}`,
        providerId: this.descriptor.id,
        operationId: parsedContext.operationId,
        tenantId: parsedContext.tenantId,
        evidenceType: "taurus.simulation.action",
        collectedAt: parsed.completedAt,
        contentHash: parsed.stateRevision,
        verified: false,
        metadata: {
          simulation: true,
          action: parsed.action,
          resourceId: parsed.resource.resourceId
        }
      })
    ];
  }

  public listResources(tenantId: string): TaurusSimulationResource[] {
    return [...this.#resources.values()]
      .filter((resource) => resource.tenantId === tenantId)
      .sort((left, right) => left.resourceId.localeCompare(right.resourceId))
      .map((resource) => structuredClone(resource));
  }

  public listEvents(tenantId: string): TaurusSimulationEvent[] {
    return this.#events
      .filter((event) => event.tenantId === tenantId)
      .map((event) => structuredClone(event));
  }

  public reset(tenantId: string): void {
    for (const [key, resource] of this.#resources) {
      if (resource.tenantId === tenantId) this.#resources.delete(key);
    }
    for (const [key] of this.#replays) {
      if (key.startsWith(`${tenantId}\u0000`)) this.#replays.delete(key);
    }
    for (let index = this.#events.length - 1; index >= 0; index -= 1) {
      if (this.#events[index]?.tenantId === tenantId) {
        this.#events.splice(index, 1);
      }
    }
  }

  private recordEvent(
    context: ProviderExecutionContext,
    request: TaurusSimulationActionRequest,
    outcome: TaurusSimulationEvent["outcome"],
    stateRevision?: string
  ): void {
    this.#sequence += 1;
    this.#events.push(
      TaurusSimulationEventSchema.parse({
        eventId: `sim-event-${this.descriptor.id}-${this.#sequence}`,
        providerId: this.descriptor.id,
        providerKind: this.simulationKind,
        tenantId: context.tenantId,
        operationId: context.operationId,
        action: request.action,
        resourceId: request.resourceId,
        outcome,
        ...(stateRevision ? { stateRevision } : {}),
        occurredAt: this.#now().toISOString()
      })
    );
  }
}

const definitions: TaurusSimulationProviderDefinition[] = [
  {
    id: "sim-compute",
    kind: "COMPUTE",
    displayName: "Simulated Compute Provider",
    actions: [
      "compute.image.validate",
      "compute.capacity.reserve",
      "compute.capacity.release",
      "compute.instance.create",
      "compute.instance.delete"
    ]
  },
  {
    id: "sim-kubernetes",
    kind: "KUBERNETES",
    displayName: "Simulated Kubernetes Provider",
    actions: [
      "cluster.create",
      "cluster.scale",
      "cluster.upgrade",
      "cluster.backup",
      "cluster.restore",
      "cluster.delete",
      "cluster.inventory"
    ]
  },
  {
    id: "sim-bmc",
    kind: "BMC",
    displayName: "Simulated BMC Provider",
    actions: [
      "hardware.discover",
      "hardware.power.set",
      "hardware.boot.set",
      "hardware.virtual-media.mount",
      "hardware.virtual-media.unmount",
      "hardware.firmware.stage",
      "hardware.sanitise"
    ]
  },
  {
    id: "sim-gpu",
    kind: "GPU",
    displayName: "Simulated GPU Capacity Provider",
    actions: [
      "gpu.inventory",
      "gpu.geometry.configure",
      "gpu.capacity.allocate",
      "gpu.capacity.release",
      "gpu.health.update"
    ]
  },
  {
    id: "sim-storage",
    kind: "STORAGE",
    displayName: "Simulated Storage Provider",
    actions: [
      "storage.bucket.create",
      "storage.bucket.delete",
      "storage.volume.attach",
      "storage.volume.detach",
      "storage.retention.set"
    ]
  },
  {
    id: "sim-network",
    kind: "NETWORK",
    displayName: "Simulated Network Provider",
    actions: [
      "network.ip.allocate",
      "network.ip.release",
      "network.dns.upsert",
      "network.dns.delete",
      "network.firewall.apply",
      "network.endpoint.create"
    ]
  },
  {
    id: "sim-inference",
    kind: "INFERENCE",
    displayName: "Simulated Inference Runtime Provider",
    actions: [
      "inference.deploy",
      "inference.scale",
      "inference.route.update",
      "inference.undeploy"
    ]
  },
  {
    id: "sim-identity",
    kind: "IDENTITY",
    displayName: "Simulated Identity Provider",
    actions: [
      "identity.user.sync",
      "identity.group.sync",
      "identity.service-account.issue",
      "identity.session.revoke"
    ]
  },
  {
    id: "sim-keys",
    kind: "KEYS",
    displayName: "Simulated Key and Certificate Provider",
    actions: [
      "key.create",
      "key.rotate",
      "key.revoke",
      "certificate.issue",
      "certificate.revoke"
    ]
  },
  {
    id: "sim-observability",
    kind: "OBSERVABILITY",
    displayName: "Simulated Observability Provider",
    actions: [
      "telemetry.emit",
      "alert.raise",
      "alert.resolve",
      "dashboard.publish"
    ]
  },
  {
    id: "sim-metering",
    kind: "METERING",
    displayName: "Simulated Metering Provider",
    actions: ["usage.emit", "usage.replay", "usage.reconcile", "usage.export"]
  },
  {
    id: "sim-billing-export",
    kind: "BILLING_EXPORT",
    displayName: "Simulated Billing Export Provider",
    actions: [
      "billing.usage.export",
      "billing.invoice.preview",
      "billing.credit.issue"
    ]
  },
  {
    id: "sim-support",
    kind: "SUPPORT",
    displayName: "Simulated Support Provider",
    actions: [
      "support.ticket.create",
      "support.ticket.update",
      "support.ticket.close"
    ]
  },
  {
    id: "sim-workspace",
    kind: "WORKSPACE",
    displayName: "Simulated AI Workspace Provider",
    actions: [
      "workspace.create",
      "workspace.start",
      "workspace.stop",
      "workspace.snapshot",
      "workspace.delete"
    ]
  },
  {
    id: "sim-knowledge",
    kind: "KNOWLEDGE",
    displayName: "Simulated Knowledge Provider",
    actions: [
      "knowledge.source.create",
      "knowledge.source.sync",
      "knowledge.source.delete",
      "knowledge.index.reconcile"
    ]
  }
];

export const createTaurusSimulationProviderSuite = (
  options: { now?: () => Date } = {}
): DeterministicTaurusSimulationProvider[] =>
  definitions.map(
    (definition) =>
      new DeterministicTaurusSimulationProvider(definition, options)
  );

export class TaurusSimulationProviderRegistry {
  readonly #providers = new Map<
    string,
    DeterministicTaurusSimulationProvider
  >();

  public constructor(
    providers: DeterministicTaurusSimulationProvider[] = createTaurusSimulationProviderSuite()
  ) {
    providers.forEach((provider) => {
      if (this.#providers.has(provider.descriptor.id)) {
        throw new Error(
          `Duplicate simulator provider ${provider.descriptor.id}.`
        );
      }
      this.#providers.set(provider.descriptor.id, provider);
    });
  }

  public list(): DeterministicTaurusSimulationProvider[] {
    return [...this.#providers.values()];
  }

  public get(
    providerId: string
  ): DeterministicTaurusSimulationProvider | undefined {
    return this.#providers.get(providerId);
  }

  public reset(tenantId: string): void {
    this.#providers.forEach((provider) => provider.reset(tenantId));
  }
}
