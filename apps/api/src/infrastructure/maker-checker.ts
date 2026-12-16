import type { Role } from "@federis/contracts";

export type MakerCheckerAction =
  | "MODEL_PROMOTION"
  | "POLICY_RELOAD"
  | "API_KEY_ISSUANCE"
  | "CORPUS_TRUST_REVOCATION";

export type MakerCheckerStatus =
  | "PENDING_APPROVAL"
  | "APPROVED"
  | "REJECTED"
  | "EXPIRED";

export interface MakerCheckerRequest {
  id: string;
  action: MakerCheckerAction;
  targetId: string;
  payload: Record<string, unknown>;
  requesterId: string;
  requesterRole: Role;
  reason: string;
  status: MakerCheckerStatus;
  createdAt: string;
  expiresAt: string;
  approverId?: string;
  approverRole?: Role;
  approvedAt?: string;
  rejectionReason?: string;
}

export class MakerCheckerRegistry {
  private requests = new Map<string, MakerCheckerRequest>();

  public createRequest(params: {
    action: MakerCheckerAction;
    targetId: string;
    payload: Record<string, unknown>;
    requesterId: string;
    requesterRole: Role;
    reason: string;
    ttlMinutes?: number;
  }): MakerCheckerRequest {
    const id = `req_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const now = new Date();
    const expiresAt = new Date(
      now.getTime() + (params.ttlMinutes ?? 120) * 60 * 1000
    ).toISOString();

    const request: MakerCheckerRequest = {
      id,
      action: params.action,
      targetId: params.targetId,
      payload: params.payload,
      requesterId: params.requesterId,
      requesterRole: params.requesterRole,
      reason: params.reason,
      status: "PENDING_APPROVAL",
      createdAt: now.toISOString(),
      expiresAt
    };

    this.requests.set(id, request);
    return request;
  }

  public approveRequest(params: {
    requestId: string;
    approverId: string;
    approverRole: Role;
  }): MakerCheckerRequest {
    const request = this.requests.get(params.requestId);
    if (!request) {
      throw new Error(`Maker-Checker request ${params.requestId} not found.`);
    }

    if (request.status !== "PENDING_APPROVAL") {
      throw new Error(
        `Maker-Checker request ${params.requestId} is in status ${request.status}, not PENDING_APPROVAL.`
      );
    }

    if (new Date(request.expiresAt) < new Date()) {
      request.status = "EXPIRED";
      throw new Error(`Maker-Checker request ${params.requestId} has expired.`);
    }

    if (request.requesterId === params.approverId) {
      throw new Error(
        `Maker-Checker violation: Requester (${request.requesterId}) cannot approve their own request.`
      );
    }

    request.status = "APPROVED";
    request.approverId = params.approverId;
    request.approverRole = params.approverRole;
    request.approvedAt = new Date().toISOString();

    return request;
  }

  public rejectRequest(params: {
    requestId: string;
    approverId: string;
    approverRole: Role;
    reason: string;
  }): MakerCheckerRequest {
    const request = this.requests.get(params.requestId);
    if (!request) {
      throw new Error(`Maker-Checker request ${params.requestId} not found.`);
    }

    if (request.status !== "PENDING_APPROVAL") {
      throw new Error(
        `Maker-Checker request ${params.requestId} is in status ${request.status}, not PENDING_APPROVAL.`
      );
    }

    if (request.requesterId === params.approverId) {
      throw new Error(
        `Maker-Checker violation: Requester (${request.requesterId}) cannot reject their own request.`
      );
    }

    request.status = "REJECTED";
    request.approverId = params.approverId;
    request.approverRole = params.approverRole;
    request.rejectionReason = params.reason;

    return request;
  }

  public getRequest(requestId: string): MakerCheckerRequest | undefined {
    return this.requests.get(requestId);
  }

  public listPendingRequests(): MakerCheckerRequest[] {
    return Array.from(this.requests.values()).filter(
      (r) => r.status === "PENDING_APPROVAL"
    );
  }
}
