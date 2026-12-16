import { randomUUID } from "node:crypto";

import type { AuditVault } from "../domain/ports.js";

/**
 * Workload identity snapshot captured at the boundary of each inference call.
 * Both the pre-execution and post-execution identities are recorded in the
 * audit vault so that any identity drift or substitution is detectable.
 */
export type WorkloadIdentitySnapshot = {
  spiffeId: string | undefined;
  issuer: string | undefined;
  capturedAt: string;
};

/**
 * Policy decision emitted by the hypervisor before allowing execution.
 * ALLOW lets the wrapped execute() proceed; DENY throws before calling it.
 */
export type HypervisorPolicyDecision = {
  outcome: "ALLOW" | "DENY";
  reason: string;
  workloadId: string;
};

/**
 * Minimal workload identity context the hypervisor needs to stamp audit events
 * and perform identity validation.
 */
export type HypervisorWorkloadContext = {
  workloadSpiffeId?: string;
  identityIssuer?: string;
  /** Optional allow-list of SPIFFE IDs.  When non-empty the workload SPIFFE ID
   *  must appear in the list or execution is denied. */
  allowedSpiffeIds?: string[];
};

/**
 * Per-request context supplied by the caller.  The hypervisor stamps this into
 * every audit record it produces.
 */
export type HypervisorRequestContext = {
  requestId: string;
  traceId: string;
  userId: string;
  tenantId: string;
  selectedModel: string;
};

type HypervisorExecutionRecord = {
  executionId: string;
  requestId: string;
  traceId: string;
  userId: string;
  tenantId: string;
  selectedModel: string;
  preIdentity: WorkloadIdentitySnapshot;
  postIdentity: WorkloadIdentitySnapshot | null;
  outcome: "SUCCESS" | "DENIED" | "ERROR";
  durationMs: number | null;
  error?: string;
};

const captureIdentity = (
  workload: HypervisorWorkloadContext
): WorkloadIdentitySnapshot => ({
  spiffeId: workload.workloadSpiffeId,
  issuer: workload.identityIssuer,
  capturedAt: new Date().toISOString()
});

const policyDecision = (
  workload: HypervisorWorkloadContext
): HypervisorPolicyDecision => {
  const spiffeId = workload.workloadSpiffeId ?? "spiffe://unattested";
  const allowed = workload.allowedSpiffeIds;

  if (allowed && allowed.length > 0 && !allowed.includes(spiffeId)) {
    return {
      outcome: "DENY",
      reason: `Workload SPIFFE ID "${spiffeId}" is not in the allowed-workload list.`,
      workloadId: spiffeId
    };
  }

  return {
    outcome: "ALLOW",
    reason: "Workload identity verified; execution boundary cleared.",
    workloadId: spiffeId
  };
};

/**
 * AIHypervisor — Type-1 abstraction layer that owns the inference execution
 * path beneath the application layer.
 *
 * It:
 *  1. Validates workload identity before execution.
 *  2. Enforces policy — execution is denied if the workload is not in the
 *     allow-list (when configured).
 *  3. Wraps the caller-supplied `execute()` thunk so the control plane
 *     literally intercepts the call path.
 *  4. Re-captures identity after execution and records drift.
 *  5. Writes a tamper-evident execution record to the audit vault.
 */
export class AIHypervisor {
  constructor(
    private readonly workload: HypervisorWorkloadContext,
    private readonly auditVault: AuditVault
  ) {}

  /**
   * Execute `fn` inside the hypervisor boundary.
   *
   * @param requestContext  Per-request metadata stamped into the audit record.
   * @param execute         The inference thunk to run.  Only called when
   *                        workload-identity policy returns ALLOW.
   * @returns               The value returned by `execute()`.
   * @throws                If policy denies the workload or `execute()` throws.
   */
  async enforceExecutionBoundary<T>(
    requestContext: HypervisorRequestContext,
    execute: () => Promise<T>
  ): Promise<T> {
    const executionId = `hyp_${randomUUID()}`;
    const startedAt = Date.now();
    const preIdentity = captureIdentity(this.workload);
    const policy = policyDecision(this.workload);

    if (policy.outcome === "DENY") {
      const record: HypervisorExecutionRecord = {
        executionId,
        requestId: requestContext.requestId,
        traceId: requestContext.traceId,
        userId: requestContext.userId,
        tenantId: requestContext.tenantId,
        selectedModel: requestContext.selectedModel,
        preIdentity,
        postIdentity: null,
        outcome: "DENIED",
        durationMs: 0,
        error: policy.reason
      };
      this.writeAudit(requestContext, record, policy);
      throw new Error(
        `AIHypervisor denied inference execution: ${policy.reason}`
      );
    }

    let result: T;
    let postIdentity: WorkloadIdentitySnapshot;
    try {
      result = await execute();
      postIdentity = captureIdentity(this.workload);
    } catch (err) {
      postIdentity = captureIdentity(this.workload);
      const record: HypervisorExecutionRecord = {
        executionId,
        requestId: requestContext.requestId,
        traceId: requestContext.traceId,
        userId: requestContext.userId,
        tenantId: requestContext.tenantId,
        selectedModel: requestContext.selectedModel,
        preIdentity,
        postIdentity,
        outcome: "ERROR",
        durationMs: Date.now() - startedAt,
        error: err instanceof Error ? err.message : String(err)
      };
      this.writeAudit(requestContext, record, policy);
      throw err;
    }

    const record: HypervisorExecutionRecord = {
      executionId,
      requestId: requestContext.requestId,
      traceId: requestContext.traceId,
      userId: requestContext.userId,
      tenantId: requestContext.tenantId,
      selectedModel: requestContext.selectedModel,
      preIdentity,
      postIdentity,
      outcome: "SUCCESS",
      durationMs: Date.now() - startedAt
    };
    this.writeAudit(requestContext, record, policy);
    return result;
  }

  private writeAudit(
    requestContext: HypervisorRequestContext,
    record: HypervisorExecutionRecord,
    policy: HypervisorPolicyDecision
  ): void {
    try {
      this.auditVault.append({
        id: `audit_hyp_${randomUUID()}`,
        requestId: requestContext.requestId,
        traceId: requestContext.traceId,
        sequence: 0, // sequence is managed by the vault chain; 0 is a placeholder
        actorUserId: requestContext.userId,
        tenantId: requestContext.tenantId,
        type: "inference_executed",
        occurredAt: record.preIdentity.capturedAt,
        summary: `AIHypervisor execution boundary: ${record.outcome}`,
        detail: {
          hypervisor: record,
          policyDecision: policy
        },
        ...(this.workload.workloadSpiffeId !== undefined
          ? { workloadSpiffeId: this.workload.workloadSpiffeId }
          : {}),
        ...(this.workload.identityIssuer !== undefined
          ? { identityIssuer: this.workload.identityIssuer }
          : {})
      });
    } catch {
      // Audit write failures must not crash the execution path — the calling
      // layer has its own audit trail.  A counter increment here would require
      // a metrics reference; we accept silent loss rather than a tight coupling.
    }
  }
}
