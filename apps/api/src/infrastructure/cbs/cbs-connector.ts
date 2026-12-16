export type CBSSystem =
  | "finacle"       // Infosys Finacle
  | "flexcube"      // Oracle FLEXCUBE UB — corporate banking
  | "finware"       // Nucleus FINware — retail banking
  | "tcs-bancs"     // TCS BaNCS
  | "temenos"       // Temenos T24 / Transact
  | "generic-jdbc"  // Any SQL CBS via JDBC bridge microservice
  | "generic-rest"; // Any CBS with a REST API

export type CBSEntityType =
  | "account"
  | "loan"
  | "customer"
  | "transaction"
  | "npa"
  | "provision";

export type CBSQueryInput = {
  entity: CBSEntityType;
  filters: Record<string, string | number>;
  fields: string[];
  maxRows: number;
  asOfDate?: string;
  classification: "PUBLIC" | "CONFIDENTIAL" | "SECRET" | "TOP_SECRET";
};

export type CBSRecord = Record<string, string | number | boolean | null>;

export type CBSQueryResult = {
  records: CBSRecord[];
  total: number;
  partial: boolean;
  partialReason?: string;
  dataAsOf: string;
  connectorId: string;
  system: CBSSystem;
};

export interface CBSConnector {
  id: string;
  system: CBSSystem;
  query(input: CBSQueryInput): Promise<CBSQueryResult>;
  healthCheck(): Promise<{ connected: boolean; latencyMs: number }>;
}

export class CBSUnavailableError extends Error {
  constructor(
    public readonly federisCode: string,
    public readonly connectorId: string,
    public readonly internalDetail: string
  ) {
    super(`CBS unavailable: ${connectorId}`);
    this.name = "CBSUnavailableError";
  }
}
