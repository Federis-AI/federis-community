import { describe, expect, it } from "vitest";
import { MakerCheckerRegistry } from "../src/infrastructure/maker-checker.js";

describe("MakerCheckerRegistry", () => {
  it("creates a pending request successfully", () => {
    const registry = new MakerCheckerRegistry();
    const request = registry.createRequest({
      action: "MODEL_PROMOTION",
      targetId: "federis-secure-mini",
      payload: { version: "v2.0" },
      requesterId: "user_maker_1",
      requesterRole: "POLICY_ADMIN",
      reason: "Promote v2.0 after benchmark validation"
    });

    expect(request.id).toMatch(/^req_/);
    expect(request.status).toBe("PENDING_APPROVAL");
    expect(request.requesterId).toBe("user_maker_1");

    const pending = registry.listPendingRequests();
    expect(pending).toHaveLength(1);
    expect(pending[0]?.id).toBe(request.id);
  });

  it("approves request when approver is different from maker", () => {
    const registry = new MakerCheckerRegistry();
    const request = registry.createRequest({
      action: "POLICY_RELOAD",
      targetId: "policy_bundle_v1",
      payload: {},
      requesterId: "user_maker_1",
      requesterRole: "POLICY_ADMIN",
      reason: "Activate updated ABAC rules"
    });

    const approved = registry.approveRequest({
      requestId: request.id,
      approverId: "user_checker_2",
      approverRole: "AUDIT_OFFICER"
    });

    expect(approved.status).toBe("APPROVED");
    expect(approved.approverId).toBe("user_checker_2");
    expect(approved.approvedAt).toBeDefined();

    expect(registry.listPendingRequests()).toHaveLength(0);
  });

  it("throws Four-Eyes violation when requester tries to approve own request", () => {
    const registry = new MakerCheckerRegistry();
    const request = registry.createRequest({
      action: "API_KEY_ISSUANCE",
      targetId: "key_prod_1",
      payload: {},
      requesterId: "user_maker_1",
      requesterRole: "POLICY_ADMIN",
      reason: "Issue key for external service"
    });

    expect(() =>
      registry.approveRequest({
        requestId: request.id,
        approverId: "user_maker_1",
        approverRole: "POLICY_ADMIN"
      })
    ).toThrowError(/Requester \(user_maker_1\) cannot approve their own request/);
  });

  it("rejects request when rejected by an independent checker", () => {
    const registry = new MakerCheckerRegistry();
    const request = registry.createRequest({
      action: "CORPUS_TRUST_REVOCATION",
      targetId: "source_legacy",
      payload: {},
      requesterId: "user_maker_1",
      requesterRole: "COMMANDER_OPS",
      reason: "Revoke legacy trust"
    });

    const rejected = registry.rejectRequest({
      requestId: request.id,
      approverId: "user_checker_2",
      approverRole: "AUDIT_OFFICER",
      reason: "Insufficient impact analysis attached"
    });

    expect(rejected.status).toBe("REJECTED");
    expect(rejected.rejectionReason).toBe("Insufficient impact analysis attached");
  });
});
