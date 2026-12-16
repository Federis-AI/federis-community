// Nucleus FINware (formerly BankWare / Nucleus Software) Connector
//
// Retail Banking runs on FINware by Nucleus Software Exports Ltd.
// FINware is used for:
//   - Retail lending (home loans, personal loans, auto loans, credit cards)
//   - Microfinance and SHG lending
//   - Priority sector / agriculture loans
//   - Consumer durable finance
//
// FINware REST API characteristics:
//   Base path: /finware/api/v1
//   Authentication: API key via X-Auth-Token header or Bearer JWT
//   Response format: { success: boolean, data: {...}, message?: string, errorCode?: string }
//   Pagination: ?page=1&pageSize=100&totalCount=true
//
// Entity → FINware module mapping:
//   account    → /retail-accounts
//   loan       → /retail-loans
//   customer   → /customers
//   transaction→ /transactions
//   npa        → /npa-accounts
//   provision  → /provisions

import type { CBSConnector, CBSQueryInput, CBSQueryResult, CBSRecord, CBSEntityType } from "./cbs-connector.js";
import { CBSUnavailableError } from "./cbs-connector.js";

// FINware field name → canonical field name
const FINWARE_FIELD_MAP: Record<string, string> = {
  // Retail account fields
  accountId:             "accountId",
  accountNo:             "accountNumber",
  customerId:            "customerId",
  customerName:          "customerName",
  accountType:           "accountType",         // SB / CA / FD / RD
  accountStatus:         "accountStatus",        // ACTIVE / CLOSED / FROZEN / DORMANT
  openingDate:           "openDate",
  maturityDate:          "maturityDate",
  currentBalance:        "currentBalance",
  availableBalance:      "availableBalance",
  holdAmount:            "holdAmount",
  currency:              "currency",
  interestRate:          "interestRate",
  branchCode:            "branchCode",
  branchName:            "branchName",
  schemeCode:            "schemeCode",
  // Retail loan fields
  loanId:                "loanId",
  loanAccountNo:         "loanAccountNumber",
  loanType:              "loanType",             // HL / PL / AL / CC / EdL / GoldL
  sanctionedAmount:      "sanctionedAmount",
  disbursedAmount:       "disbursedAmount",
  principalOutstanding:  "principalOutstanding",
  totalOutstanding:      "totalOutstanding",     // principal + interest
  emiAmount:             "emiAmount",
  emiDueDate:            "nextEmiDate",
  loanStatus:            "loanStatus",           // ACTIVE / CLOSED / NPA / WRITTEN_OFF
  npaDate:               "npaDate",
  npaCategory:           "npaClass",             // SUB / DOUBTFUL / LOSS
  provisionAmount:       "provisionAmount",
  collateralType:        "collateralType",
  collateralValue:       "collateralValue",
  propertyValue:         "propertyValue",        // for home loans
  ltv:                   "loanToValue",
  // Customer master fields
  fullName:              "customerName",
  dateOfBirth:           "dateOfBirth",
  gender:                "gender",
  panNumber:             "panNumber",
  aadhaarLinked:         "aadhaarLinked",
  mobileNumber:          "mobileNumber",         // masked
  emailId:               "emailId",              // masked
  kycStatus:             "kycStatus",
  kycExpiryDate:         "kycExpiryDate",
  incomeSegment:         "incomeSegment",        // MASS / PREMIUM / HNI / ULTRA_HNI
  employmentType:        "employmentType",        // SALARIED / SELF_EMPLOYED / PROFESSIONAL
  creditScore:           "creditScore",           // CIBIL/Experian
  riskGrade:             "riskGrade",
  // Transaction fields
  transactionId:         "transactionId",
  transactionDate:       "transactionDate",
  valueDate:             "valueDate",
  amount:                "transactionAmount",
  debitCredit:           "debitCredit",
  transactionType:       "transactionType",
  description:           "transactionDescription",
  channelCode:           "channelCode",          // BRANCH / ATM / NETBANK / MOBILE / POS
  referenceNo:           "referenceNumber",
};

// Entity → FINware endpoint path
const ENTITY_TO_ENDPOINT: Record<CBSEntityType, string> = {
  account:     "/retail-accounts/query",
  loan:        "/retail-loans/query",
  customer:    "/customers/query",
  transaction: "/transactions/query",
  npa:         "/npa-accounts/query",
  provision:   "/provisions/query",
};

const mapFinwareRecord = (raw: Record<string, unknown>): CBSRecord => {
  const mapped: CBSRecord = {};
  for (const [key, value] of Object.entries(raw)) {
    const canonical = FINWARE_FIELD_MAP[key] ??
      key.replace(/([A-Z])/g, (c) => `_${c.toLowerCase()}`).replace(/^_/, "");
    mapped[canonical] = (value === null || value === undefined) ? null
      : (typeof value === "string" || typeof value === "number" || typeof value === "boolean") ? value
      : String(value);
  }
  return mapped;
};

type FinwareResponse = {
  success: boolean;
  data?: {
    records?: unknown[];
    totalCount?: number;
    hasMore?: boolean;
    items?: unknown[];
  } | unknown[];
  message?: string;
  errorCode?: string;
  pagination?: { hasNextPage?: boolean; totalRecords?: number };
};

export type FinwareConnectorOptions = {
  /** FINware REST API base URL, e.g. https://finware.bank.internal/finware/api/v1 */
  baseUrl: string;
  /** API key (X-Auth-Token header) or JWT Bearer token */
  authToken?: string;
  authMode?: "api-key" | "bearer";
  /** FINware instance/tenant identifier */
  instanceId?: string;
  timeoutMs: number;
  fetcher: typeof fetch;
};

export class FinwareConnector implements CBSConnector {
  readonly id: string;
  readonly system = "generic-rest" as const;  // FINware is registered as generic-rest in CBSSystem

  constructor(
    private readonly options: FinwareConnectorOptions,
    id?: string
  ) {
    this.id = id ?? "finware-retail";
  }

  async query(input: CBSQueryInput): Promise<CBSQueryResult> {
    const endpoint = ENTITY_TO_ENDPOINT[input.entity];
    const url = `${this.options.baseUrl.replace(/\/$/, "")}${endpoint}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.options.timeoutMs);

    const headers: Record<string, string> = {
      "content-type": "application/json",
      "accept": "application/json",
      ...(this.options.instanceId ? { "X-Instance-Id": this.options.instanceId } : {}),
      ...(this.options.authToken
        ? this.options.authMode === "bearer"
            ? { "authorization": `Bearer ${this.options.authToken}` }
            : { "X-Auth-Token": this.options.authToken }
        : {})
    };

    // FINware query request format
    const requestBody = {
      filters: Object.fromEntries(
        Object.entries(input.filters).filter(([k]) => k !== "query")
      ),
      fields: input.fields.length > 0 ? input.fields : undefined,
      pagination: { page: 1, pageSize: input.maxRows },
      ...(input.asOfDate ? { asOfDate: input.asOfDate } : {})
    };

    let response: Response;
    try {
      response = await this.options.fetcher(url, {
        method: "POST",
        headers,
        body: JSON.stringify(requestBody),
        signal: controller.signal
      });
    } catch (err) {
      const detail = err instanceof Error ? err.message : "network error";
      throw new CBSUnavailableError("CBS_CONNECTION_UNAVAILABLE", this.id,
        `FINware network error on ${endpoint}: ${detail}`);
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      throw new CBSUnavailableError("CBS_CONNECTION_UNAVAILABLE", this.id,
        `FINware HTTP ${response.status} on ${endpoint}`);
    }

    let body: FinwareResponse;
    try {
      body = await response.json() as FinwareResponse;
    } catch (err) {
      throw new CBSUnavailableError("CBS_CONNECTION_UNAVAILABLE", this.id,
        `FINware invalid JSON: ${err instanceof Error ? err.message : "parse error"}`);
    }

    if (!body.success) {
      throw new CBSUnavailableError("CBS_CONNECTION_UNAVAILABLE", this.id,
        `FINware error [${body.errorCode ?? "UNKNOWN"}]: ${body.message ?? "no detail"}`);
    }

    // FINware may return data as array directly or wrapped in { records: [] } or { items: [] }
    let rawRecords: unknown[] = [];
    if (Array.isArray(body.data)) {
      rawRecords = body.data;
    } else if (body.data && typeof body.data === "object") {
      const d = body.data as { records?: unknown[]; items?: unknown[] };
      rawRecords = d.records ?? d.items ?? [];
    }

    const records: CBSRecord[] = (rawRecords as Record<string, unknown>[]).map(mapFinwareRecord);
    const hasMore = body.pagination?.hasNextPage === true;
    const total = body.pagination?.totalRecords
      ?? (body.data && !Array.isArray(body.data) ? (body.data as { totalCount?: number }).totalCount : undefined)
      ?? records.length;

    return {
      records,
      total,
      partial: hasMore,
      ...(hasMore ? { partialReason: "CBS_PAGINATION_LIMIT" } : {}),
      dataAsOf: new Date().toISOString(),
      connectorId: this.id,
      system: this.system
    };
  }

  async healthCheck(): Promise<{ connected: boolean; latencyMs: number }> {
    const url = `${this.options.baseUrl.replace(/\/$/, "")}/health`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5_000);
    const start = Date.now();
    try {
      const response = await this.options.fetcher(url, {
        method: "GET",
        headers: this.options.authToken
          ? this.options.authMode === "bearer"
              ? { "authorization": `Bearer ${this.options.authToken}` }
              : { "X-Auth-Token": this.options.authToken }
          : {},
        signal: controller.signal
      });
      return { connected: response.ok, latencyMs: Date.now() - start };
    } catch {
      return { connected: false, latencyMs: Date.now() - start };
    } finally {
      clearTimeout(timer);
    }
  }
}
