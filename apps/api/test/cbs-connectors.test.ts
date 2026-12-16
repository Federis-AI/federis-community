import { describe, expect, it, vi } from "vitest";

import { FlexCubeConnector } from "../src/infrastructure/cbs/flexcube-connector.js";
import { FinwareConnector } from "../src/infrastructure/cbs/finware-connector.js";
import { CBSUnavailableError } from "../src/infrastructure/cbs/cbs-connector.js";

// ── Helpers ────────────────────────────────────────────────────────────────

const baseInput = {
  entity: "account" as const,
  filters: { customerId: "CUST001" },
  fields: [],
  maxRows: 10,
  classification: "CONFIDENTIAL" as const
};

const makeOkResponse = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" }
  });

const makeErrorResponse = (status: number) =>
  new Response("error", { status });

// ── FlexCube Connector tests ────────────────────────────────────────────────

describe("FlexCubeConnector", () => {
  it("has correct system identifier", () => {
    const c = new FlexCubeConnector({ baseUrl: "http://fcubs.test", timeoutMs: 5000, fetcher: fetch });
    expect(c.system).toBe("flexcube");
    expect(c.id).toBe("flexcube-corporate");
  });

  it("maps FLEXCUBE field names to canonical names", async () => {
    const fetcher = vi.fn().mockResolvedValue(makeOkResponse({
      status: "SUCCESS",
      data: {
        QueryAllAccount: [
          {
            ACCOUNT_NUMBER: "0001234567",
            CUSTOMER_NO: "CUST001",
            CURRENT_BALANCE: 150000.50,
            ACCOUNT_STATUS: "ACTIVE",
            BRANCH_CODE: "MUM001"
          }
        ]
      },
      totalRecords: 1,
      moreAvailable: "N"
    }));

    const connector = new FlexCubeConnector({ baseUrl: "http://fcubs.test", timeoutMs: 5000, fetcher });
    const result = await connector.query(baseInput);

    expect(result.records).toHaveLength(1);
    const rec = result.records[0]!;
    expect(rec["accountNumber"]).toBe("0001234567");
    expect(rec["customerId"]).toBe("CUST001");
    expect(rec["currentBalance"]).toBe(150000.50);
    expect(rec["accountStatus"]).toBe("ACTIVE");
    expect(rec["branchCode"]).toBe("MUM001");
    expect(result.partial).toBe(false);
    expect(result.system).toBe("flexcube");
  });

  it("detects pagination (moreAvailable=Y)", async () => {
    const fetcher = vi.fn().mockResolvedValue(makeOkResponse({
      status: "SUCCESS",
      data: { QueryAllLoan: [{ LOAN_ACCOUNT_NO: "LA001", OUTSTANDING_BALANCE: 500000 }] },
      moreAvailable: "Y",
      totalRecords: 100
    }));

    const connector = new FlexCubeConnector({ baseUrl: "http://fcubs.test", timeoutMs: 5000, fetcher });
    const result = await connector.query({ ...baseInput, entity: "loan" });

    expect(result.partial).toBe(true);
    expect(result.partialReason).toBe("CBS_PAGINATION_LIMIT");
    expect(result.total).toBe(100);
    expect(result.records[0]!["loanAccountNumber"]).toBe("LA001");
    expect(result.records[0]!["outstandingBalance"]).toBe(500000);
  });

  it("throws CBSUnavailableError on FAILURE status", async () => {
    const fetcher = vi.fn().mockResolvedValue(makeOkResponse({
      status: "FAILURE",
      errorCode: "FC-4001",
      errorDescription: "Customer not found"
    }));

    const connector = new FlexCubeConnector({ baseUrl: "http://fcubs.test", timeoutMs: 5000, fetcher });
    await expect(connector.query(baseInput)).rejects.toThrow(CBSUnavailableError);
    await expect(connector.query(baseInput)).rejects.toMatchObject({ federisCode: "CBS_CONNECTION_UNAVAILABLE" });
  });

  it("throws CBSUnavailableError on HTTP error", async () => {
    const fetcher = vi.fn().mockResolvedValue(makeErrorResponse(503));
    const connector = new FlexCubeConnector({ baseUrl: "http://fcubs.test", timeoutMs: 5000, fetcher });
    await expect(connector.query(baseInput)).rejects.toThrow(CBSUnavailableError);
  });

  it("throws CBSUnavailableError on network failure", async () => {
    const fetcher = vi.fn().mockRejectedValue(new Error("ECONNREFUSED"));
    const connector = new FlexCubeConnector({ baseUrl: "http://fcubs.test", timeoutMs: 5000, fetcher });
    await expect(connector.query(baseInput)).rejects.toThrow(CBSUnavailableError);
  });

  it("sends correct FCUBS request envelope", async () => {
    const fetcher = vi.fn().mockResolvedValue(makeOkResponse({
      status: "SUCCESS",
      data: { QueryNPAAccounts: [] }
    }));

    const connector = new FlexCubeConnector({
      baseUrl: "http://fcubs.test",
      branchCode: "MUM001",
      authToken: "test-bearer",
      authMode: "bearer",
      timeoutMs: 5000,
      fetcher
    });
    await connector.query({ ...baseInput, entity: "npa", filters: { CUSTOMER_NO: "CORP001" } });

    const [url, init] = fetcher.mock.calls[0] as [string, RequestInit];
    expect(url).toContain("FCUBSLoanService/QueryNPAAccounts");
    expect(init.headers as Record<string, string>).toMatchObject({
      "BRANCH_CODE": "MUM001",
      "authorization": "Bearer test-bearer"
    });
    const body = JSON.parse(init.body as string) as { FCUBS_BODY?: Record<string, unknown> };
    expect(body.FCUBS_BODY?.CUSTOMER_NO).toBe("CORP001");
  });

  it("healthCheck returns connected=true on 200", async () => {
    const fetcher = vi.fn().mockResolvedValue(new Response("{}", { status: 200 }));
    const connector = new FlexCubeConnector({ baseUrl: "http://fcubs.test", timeoutMs: 5000, fetcher });
    const health = await connector.healthCheck();
    expect(health.connected).toBe(true);
    expect(health.latencyMs).toBeGreaterThanOrEqual(0);
  });

  it("healthCheck returns connected=false on network error", async () => {
    const fetcher = vi.fn().mockRejectedValue(new Error("ECONNREFUSED"));
    const connector = new FlexCubeConnector({ baseUrl: "http://fcubs.test", timeoutMs: 5000, fetcher });
    const health = await connector.healthCheck();
    expect(health.connected).toBe(false);
  });
});

// ── FINware Connector tests ─────────────────────────────────────────────────

describe("FinwareConnector", () => {
  it("has correct system identifier", () => {
    const c = new FinwareConnector({ baseUrl: "http://finware.test", timeoutMs: 5000, fetcher: fetch });
    expect(c.system).toBe("generic-rest");
    expect(c.id).toBe("finware-retail");
  });

  it("maps FINware field names to canonical names for retail loans", async () => {
    const fetcher = vi.fn().mockResolvedValue(makeOkResponse({
      success: true,
      data: {
        records: [
          {
            loanId: "HL-2026-001234",
            loanType: "HL",
            sanctionedAmount: 7500000,
            principalOutstanding: 6800000,
            emiAmount: 62500,
            emiDueDate: "2026-08-01",
            loanStatus: "ACTIVE",
            ltv: 75.5,
            customerId: "CUST4567"
          }
        ],
        totalCount: 1
      },
      pagination: { hasNextPage: false, totalRecords: 1 }
    }));

    const connector = new FinwareConnector({ baseUrl: "http://finware.test", timeoutMs: 5000, fetcher });
    const result = await connector.query({ ...baseInput, entity: "loan" });

    expect(result.records).toHaveLength(1);
    const rec = result.records[0]!;
    expect(rec["loanId"]).toBe("HL-2026-001234");
    expect(rec["loanType"]).toBe("HL");
    expect(rec["sanctionedAmount"]).toBe(7500000);
    expect(rec["principalOutstanding"]).toBe(6800000);
    expect(rec["emiAmount"]).toBe(62500);
    expect(rec["loanToValue"]).toBe(75.5);
    expect(result.partial).toBe(false);
  });

  it("handles retail NPA accounts", async () => {
    const fetcher = vi.fn().mockResolvedValue(makeOkResponse({
      success: true,
      data: [
        {
          loanAccountNo: "PL-2024-009876",
          loanStatus: "NPA",
          npaDate: "2025-03-15",
          npaCategory: "SUB",
          provisionAmount: 45000,
          customerId: "CUST9876"
        }
      ],
      pagination: { hasNextPage: false, totalRecords: 1 }
    }));

    const connector = new FinwareConnector({ baseUrl: "http://finware.test", timeoutMs: 5000, fetcher });
    const result = await connector.query({ ...baseInput, entity: "npa" });

    expect(result.records[0]!["loanAccountNumber"]).toBe("PL-2024-009876");
    expect(result.records[0]!["npaClass"]).toBe("SUB");
    expect(result.records[0]!["provisionAmount"]).toBe(45000);
  });

  it("handles pagination with hasNextPage=true", async () => {
    const fetcher = vi.fn().mockResolvedValue(makeOkResponse({
      success: true,
      data: { records: [{ loanId: "HL-001" }], totalCount: 500 },
      pagination: { hasNextPage: true, totalRecords: 500 }
    }));

    const connector = new FinwareConnector({ baseUrl: "http://finware.test", timeoutMs: 5000, fetcher });
    const result = await connector.query(baseInput);

    expect(result.partial).toBe(true);
    expect(result.partialReason).toBe("CBS_PAGINATION_LIMIT");
    expect(result.total).toBe(500);
  });

  it("throws CBSUnavailableError when success=false", async () => {
    const fetcher = vi.fn().mockResolvedValue(makeOkResponse({
      success: false,
      errorCode: "FW-401",
      message: "Unauthorised access"
    }));

    const connector = new FinwareConnector({ baseUrl: "http://finware.test", timeoutMs: 5000, fetcher });
    await expect(connector.query(baseInput)).rejects.toThrow(CBSUnavailableError);
    await expect(connector.query(baseInput)).rejects.toMatchObject({ federisCode: "CBS_CONNECTION_UNAVAILABLE" });
  });

  it("throws CBSUnavailableError on HTTP 503", async () => {
    const fetcher = vi.fn().mockResolvedValue(makeErrorResponse(503));
    const connector = new FinwareConnector({ baseUrl: "http://finware.test", timeoutMs: 5000, fetcher });
    await expect(connector.query(baseInput)).rejects.toThrow(CBSUnavailableError);
  });

  it("throws CBSUnavailableError on network failure", async () => {
    const fetcher = vi.fn().mockRejectedValue(new Error("ETIMEDOUT"));
    const connector = new FinwareConnector({ baseUrl: "http://finware.test", timeoutMs: 5000, fetcher });
    await expect(connector.query(baseInput)).rejects.toThrow(CBSUnavailableError);
  });

  it("sends X-Auth-Token header in api-key mode", async () => {
    const fetcher = vi.fn().mockResolvedValue(makeOkResponse({
      success: true,
      data: { records: [] },
      pagination: { hasNextPage: false }
    }));

    const connector = new FinwareConnector({
      baseUrl: "http://finware.test",
      authToken: "fw-api-key-secret",
      authMode: "api-key",
      instanceId: "BANK-PROD-01",
      timeoutMs: 5000,
      fetcher
    });
    await connector.query(baseInput);

    const [, init] = fetcher.mock.calls[0] as [string, RequestInit];
    expect((init.headers as Record<string, string>)["X-Auth-Token"]).toBe("fw-api-key-secret");
    expect((init.headers as Record<string, string>)["X-Instance-Id"]).toBe("BANK-PROD-01");
  });

  it("handles data returned as array directly (not wrapped)", async () => {
    const fetcher = vi.fn().mockResolvedValue(makeOkResponse({
      success: true,
      data: [{ accountId: "SB-123456", currentBalance: 25000, accountStatus: "ACTIVE" }],
      pagination: { hasNextPage: false, totalRecords: 1 }
    }));

    const connector = new FinwareConnector({ baseUrl: "http://finware.test", timeoutMs: 5000, fetcher });
    const result = await connector.query(baseInput);
    expect(result.records).toHaveLength(1);
    expect(result.records[0]!["accountId"]).toBe("SB-123456");
  });

  it("healthCheck returns connected=true on 200", async () => {
    const fetcher = vi.fn().mockResolvedValue(new Response("{}", { status: 200 }));
    const connector = new FinwareConnector({ baseUrl: "http://finware.test", timeoutMs: 5000, fetcher });
    const health = await connector.healthCheck();
    expect(health.connected).toBe(true);
  });
});
