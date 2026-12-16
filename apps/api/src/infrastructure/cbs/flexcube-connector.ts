// Oracle FLEXCUBE Universal Banking (FCUBS) Connector
//
// Corporate Banking runs on Oracle FLEXCUBE Universal Banking (UB).
// FLEXCUBE exposes a RESTful Gateway via FCUBS REST Services:
//   Base path: /FCUBSREST/service/{ServiceName}
//
// Authentication: Basic auth (username/password) or OAuth2 token
// Content-Type: application/json
// Response envelope: { "data": { ... }, "status": "SUCCESS" | "FAILURE", "errorDescription": "..." }
//
// Supported FCUBS service modules:
//   ACCOUNTS  → FCUBSAccService   (current/savings/OD accounts)
//   LOANS     → FCUBSLoanService  (CC, TL, WC, WCDL)
//   CUSTOMER  → FCUBSCustService  (customer master + KYC)
//   TRADES    → FCUBSTDService    (LCs, guarantees, trade finance)
//   TREASURY  → FCUBSTreasuryService (FX, MM, derivatives)

import type { CBSConnector, CBSQueryInput, CBSQueryResult, CBSRecord, CBSEntityType } from "./cbs-connector.js";
import { CBSUnavailableError } from "./cbs-connector.js";

// FLEXCUBE field name → canonical field name
const FLEXCUBE_FIELD_MAP: Record<string, string> = {
  // Account fields (FCUBSAccService)
  ACCOUNT_NUMBER:       "accountNumber",
  ACCOUNT_CLASS:        "accountClass",
  CUSTOMER_NO:          "customerId",
  ACCOUNT_CCY:          "currency",
  CURRENT_BALANCE:      "currentBalance",
  AVAILABLE_BALANCE:    "availableBalance",
  ACCOUNT_STATUS:       "accountStatus",
  OPENING_DATE:         "openDate",
  MATURITY_DATE:        "maturityDate",
  INTEREST_RATE:        "interestRate",
  OD_LIMIT:             "overdraftLimit",
  BRANCH_CODE:          "branchCode",
  PRODUCT_CODE:         "productCode",
  // Loan fields (FCUBSLoanService)
  LOAN_ACCOUNT_NO:      "loanAccountNumber",
  LOAN_AMOUNT:          "sanctionedAmount",
  OUTSTANDING_BALANCE:  "outstandingBalance",
  DISBURSED_AMOUNT:     "disbursedAmount",
  EMI_AMOUNT:           "emiAmount",
  NEXT_INSTALMENT_DATE: "nextEmiDate",
  LOAN_STATUS:          "loanStatus",
  NPA_STATUS:           "npaStatus",
  NPA_DATE:             "npaDate",
  NPA_CLASSIFICATION:   "npaClass",
  PROVISION_AMOUNT:     "provisionAmount",
  COLLATERAL_VALUE:     "collateralValue",
  FACILITY_TYPE:        "facilityType",         // CC / TL / WC / WCDL
  WORKING_CAPITAL_LIMIT:"workingCapitalLimit",
  DRAWING_POWER:        "drawingPower",
  // Customer fields (FCUBSCustService)
  CUSTOMER_NAME:        "customerName",
  SHORT_NAME:           "shortName",
  CUSTOMER_TYPE:        "customerType",         // I=Individual, C=Corporate
  INDUSTRY_CODE:        "industryCode",
  SEGMENT:              "segment",              // SME / MID-CORP / LARGE-CORP
  RELATIONSHIP_MANAGER: "relationshipManager",
  KYC_STATUS:           "kycStatus",
  RISK_CATEGORY:        "riskCategory",
  PAN_NO:               "panNumber",
  CIN_NO:               "cinNumber",           // Corporate Identification Number
  GSTIN:                "gstin",
  // Trade finance fields (FCUBSTDService)
  CONTRACT_REF_NO:      "contractRefNumber",
  INSTRUMENT_TYPE:      "instrumentType",       // LC / BG / SBLC
  ISSUE_DATE:           "issueDate",
  EXPIRY_DATE:          "expiryDate",
  BENEFICIARY_NAME:     "beneficiaryName",
  CONTRACT_AMOUNT:      "contractAmount",
  CONTRACT_CCY:         "contractCurrency",
  // Transaction fields
  TRANSACTION_REF_NO:   "transactionRefNumber",
  VALUE_DATE:           "valueDate",
  TRANSACTION_AMOUNT:   "transactionAmount",
  TRANSACTION_CCY:      "transactionCurrency",
  DEBIT_CREDIT:         "debitCredit",
  TRANSACTION_DESC:     "transactionDescription",
};

// Map entity type to the FCUBS service and query operation
const ENTITY_TO_SERVICE: Record<CBSEntityType, { service: string; operation: string }> = {
  account:     { service: "FCUBSAccService",      operation: "QueryAllAccount" },
  loan:        { service: "FCUBSLoanService",      operation: "QueryAllLoan" },
  customer:    { service: "FCUBSCustService",      operation: "QueryCustomer" },
  transaction: { service: "FCUBSAccService",       operation: "QueryTransactions" },
  npa:         { service: "FCUBSLoanService",      operation: "QueryNPAAccounts" },
  provision:   { service: "FCUBSLoanService",      operation: "QueryProvisionDetails" },
};

const mapFlexCubeRecord = (raw: Record<string, unknown>): CBSRecord => {
  const mapped: CBSRecord = {};
  for (const [key, value] of Object.entries(raw)) {
    const canonical = FLEXCUBE_FIELD_MAP[key] ??
      key.toLowerCase().replace(/_([a-z])/g, (_, c: string) => (c as string).toUpperCase());
    mapped[canonical] = (value === null || value === undefined) ? null
      : (typeof value === "string" || typeof value === "number" || typeof value === "boolean") ? value
      : String(value);
  }
  return mapped;
};

type FcubsEnvelope = {
  data?: {
    [key: string]: unknown;
  };
  status?: "SUCCESS" | "FAILURE" | string;
  errorCode?: string;
  errorDescription?: string;
  moreAvailable?: "Y" | "N" | boolean;
  totalRecords?: number;
};

export type FlexCubeConnectorOptions = {
  /** FCUBS REST gateway base URL, e.g. https://fcubs.bank.internal/FCUBSREST */
  baseUrl: string;
  /** FCUBS branch code (used as a gateway header) */
  branchCode?: string;
  /** Basic auth or Bearer token */
  authToken?: string;
  authMode?: "basic" | "bearer";
  timeoutMs: number;
  fetcher: typeof fetch;
};

export class FlexCubeConnector implements CBSConnector {
  readonly id: string;
  readonly system = "flexcube" as const;

  constructor(
    private readonly options: FlexCubeConnectorOptions,
    id?: string
  ) {
    this.id = id ?? "flexcube-corporate";
  }

  async query(input: CBSQueryInput): Promise<CBSQueryResult> {
    const serviceMap = ENTITY_TO_SERVICE[input.entity];
    const url = `${this.options.baseUrl.replace(/\/$/, "")}/service/${serviceMap.service}/${serviceMap.operation}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.options.timeoutMs);

    const headers: Record<string, string> = {
      "content-type": "application/json",
      "accept": "application/json",
      ...(this.options.branchCode ? { "BRANCH_CODE": this.options.branchCode } : {}),
      ...(this.options.authToken
        ? { "authorization": this.options.authMode === "basic"
              ? `Basic ${this.options.authToken}`
              : `Bearer ${this.options.authToken}` }
        : {})
    };

    // FCUBS request envelope format
    const requestBody = {
      FCUBS_HEADER: {
        SOURCE: "FEDERIS_AI",
        UBSCOMP: "FCUBS",
        USERID: "FEDERIS",
        BRANCH: this.options.branchCode ?? "000",
        SERVICE: serviceMap.service,
        OPERATION: serviceMap.operation
      },
      FCUBS_BODY: {
        ...input.filters,
        MAX_RECORDS: String(input.maxRows),
        ...(input.asOfDate ? { AS_OF_DATE: input.asOfDate } : {})
      }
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
        `FlexCube network error on ${serviceMap.operation}: ${detail}`);
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      throw new CBSUnavailableError("CBS_CONNECTION_UNAVAILABLE", this.id,
        `FlexCube HTTP ${response.status} on ${serviceMap.operation}`);
    }

    let envelope: FcubsEnvelope;
    try {
      envelope = await response.json() as FcubsEnvelope;
    } catch (err) {
      throw new CBSUnavailableError("CBS_CONNECTION_UNAVAILABLE", this.id,
        `FlexCube invalid JSON: ${err instanceof Error ? err.message : "parse error"}`);
    }

    if (envelope.status === "FAILURE") {
      throw new CBSUnavailableError("CBS_CONNECTION_UNAVAILABLE", this.id,
        `FlexCube FAILURE [${envelope.errorCode ?? "UNKNOWN"}]: ${envelope.errorDescription ?? "no detail"}`);
    }

    // FCUBS returns data under the operation name key, e.g. "QueryAllAccount" → array
    const bodyData = envelope.data ?? {};
    const dataKey = Object.keys(bodyData).find(k => Array.isArray(bodyData[k])) ?? "";
    const rawRecords = dataKey ? (bodyData[dataKey] as unknown[]) : [];

    const records: CBSRecord[] = (rawRecords as Record<string, unknown>[]).map(mapFlexCubeRecord);
    const hasMore = envelope.moreAvailable === "Y" || envelope.moreAvailable === true;

    return {
      records,
      total: typeof envelope.totalRecords === "number" ? envelope.totalRecords : records.length,
      partial: hasMore,
      ...(hasMore ? { partialReason: "CBS_PAGINATION_LIMIT" } : {}),
      dataAsOf: new Date().toISOString(),
      connectorId: this.id,
      system: this.system
    };
  }

  async healthCheck(): Promise<{ connected: boolean; latencyMs: number }> {
    const url = `${this.options.baseUrl.replace(/\/$/, "")}/service/FCUBSAccService/Ping`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5_000);
    const start = Date.now();
    try {
      const response = await this.options.fetcher(url, {
        method: "POST",
        headers: { "content-type": "application/json",
          ...(this.options.authToken ? { "authorization": `Bearer ${this.options.authToken}` } : {}) },
        body: JSON.stringify({ FCUBS_HEADER: { SOURCE: "FEDERIS_AI", UBSCOMP: "FCUBS" } }),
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
