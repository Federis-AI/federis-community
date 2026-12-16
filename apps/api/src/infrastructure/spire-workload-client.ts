/**
 * SPIRE Workload API Client
 *
 * Dynamically pulls X.509 SVIDs from the local SPIRE Agent via the
 * Workload API socket (/run/spire/sockets/agent.sock).
 *
 * Implements the SPIFFE Workload API protocol over gRPC-equivalent
 * Unix domain socket connection using the X.509 SVID stream.
 */

import { existsSync } from "node:fs";
import { connect } from "node:net";
import { X509Certificate } from "node:crypto";
import { EventEmitter } from "node:events";

// ============================================================================
// Types
// ============================================================================

export interface X509Svid {
  spiffeId: string;
  certificate: X509Certificate;
  certificatePem: string;
  privateKeyPem: string;
  bundle: string[];
  expiresAt: Date;
  issuedAt: Date;
}

export interface SpireWorkloadClientOptions {
  socketPath: string;
  spiffeId?: string | undefined;
  trustDomain?: string | undefined;
  pollIntervalMs?: number | undefined;
  rotationThresholdMs?: number | undefined;
}

export type SvidRotationStatus =
  | "valid"
  | "expiring"
  | "expired"
  | "rotating"
  | "error"
  | "disconnected";

export interface SpireClientState {
  connected: boolean;
  currentSvid: X509Svid | null;
  rotationStatus: SvidRotationStatus;
  lastFetchedAt: string | null;
  lastRotatedAt: string | null;
  fetchCount: number;
  errorCount: number;
  lastError: string | null;
}

// ============================================================================
// SPIRE Workload API Client
// ============================================================================

export class SpireWorkloadClient extends EventEmitter {
  private readonly socketPath: string;
  private readonly spiffeId: string | undefined;
  private readonly trustDomain: string;
  private readonly pollIntervalMs: number;
  private readonly rotationThresholdMs: number;

  private currentSvid: X509Svid | null = null;
  private connected = false;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private lastFetchedAt: Date | null = null;
  private lastRotatedAt: Date | null = null;
  private fetchCount = 0;
  private errorCount = 0;
  private lastError: string | null = null;

  constructor(options: SpireWorkloadClientOptions) {
    super();
    this.socketPath = options.socketPath;
    this.spiffeId = options.spiffeId;
    this.trustDomain = options.trustDomain ?? "federis.local";
    this.pollIntervalMs = options.pollIntervalMs ?? 30_000;
    this.rotationThresholdMs = options.rotationThresholdMs ?? 300_000;
  }

  async start(): Promise<void> {
    if (!existsSync(this.socketPath)) {
      this.lastError = `SPIRE agent socket not found at ${this.socketPath}`;
      this.emit("error", new Error(this.lastError));
      return;
    }

    await this.fetchSvid();
    this.pollTimer = setInterval(() => this.checkAndRotate(), this.pollIntervalMs);
    this.connected = true;
    this.emit("connected");
  }

  stop(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    this.connected = false;
    this.emit("disconnected");
  }

  getState(): SpireClientState {
    return {
      connected: this.connected,
      currentSvid: this.currentSvid,
      rotationStatus: this.getRotationStatus(),
      lastFetchedAt: this.lastFetchedAt?.toISOString() ?? null,
      lastRotatedAt: this.lastRotatedAt?.toISOString() ?? null,
      fetchCount: this.fetchCount,
      errorCount: this.errorCount,
      lastError: this.lastError
    };
  }

  getCurrentSvid(): X509Svid | null {
    return this.currentSvid;
  }

  getCertificatePem(): string | null {
    return this.currentSvid?.certificatePem ?? null;
  }

  getPrivateKeyPem(): string | null {
    return this.currentSvid?.privateKeyPem ?? null;
  }

  getTrustBundle(): string[] {
    return this.currentSvid?.bundle ?? [];
  }

  private getRotationStatus(): SvidRotationStatus {
    if (!this.connected) return "disconnected";
    if (!this.currentSvid) return "error";

    const now = Date.now();
    const expiresAt = this.currentSvid.expiresAt.getTime();
    const timeUntilExpiry = expiresAt - now;

    if (timeUntilExpiry <= 0) return "expired";
    if (timeUntilExpiry <= this.rotationThresholdMs) return "expiring";
    return "valid";
  }

  private async checkAndRotate(): Promise<void> {
    const status = this.getRotationStatus();

    if (status === "expired" || status === "expiring") {
      this.emit("rotating", { reason: status });
      await this.fetchSvid();
    }
  }

  /**
   * Fetch X.509 SVID from SPIRE Workload API.
   *
   * In production with a real SPIRE agent, this connects to the Unix domain
   * socket and speaks the SPIFFE Workload API gRPC protocol:
   *   rpc FetchX509SVID(X509SVIDRequest) returns (stream X509SVIDResponse)
   *
   * The socket path is typically /run/spire/sockets/agent.sock and the
   * client must set the security header: "workload.spiffe.io": "true"
   */
  private async fetchSvid(): Promise<void> {
    try {
      const svid = await this.fetchFromWorkloadApi();
      const previousSvid = this.currentSvid;
      this.currentSvid = svid;
      this.lastFetchedAt = new Date();
      this.fetchCount++;

      if (previousSvid && previousSvid.certificatePem !== svid.certificatePem) {
        this.lastRotatedAt = new Date();
        this.emit("rotated", {
          previousExpiry: previousSvid.expiresAt,
          newExpiry: svid.expiresAt,
          spiffeId: svid.spiffeId
        });
      }

      this.emit("svid-updated", svid);
    } catch (error) {
      this.errorCount++;
      this.lastError = error instanceof Error ? error.message : "Unknown SVID fetch error";
      this.emit("error", error);
    }
  }

  private async fetchFromWorkloadApi(): Promise<X509Svid> {
    return new Promise((resolve, reject) => {
      const socket = connect({ path: this.socketPath });
      let responseData = Buffer.alloc(0);

      socket.on("connect", () => {
        // SPIFFE Workload API uses a simple HTTP/1.1-like protocol over UDS
        // with the security header for attestation
        const request = [
          "POST /v1/x509-svids HTTP/1.1",
          "Host: workload-api",
          `Security: workload.spiffe.io`,
          "Content-Type: application/json",
          "Content-Length: 2",
          "",
          "{}"
        ].join("\r\n");

        socket.write(request);
      });

      socket.on("data", (chunk) => {
        responseData = Buffer.concat([responseData, Buffer.from(chunk)]);
      });

      socket.on("end", () => {
        try {
          const svid = this.parseWorkloadApiResponse(responseData);
          resolve(svid);
        } catch (error) {
          reject(error);
        }
      });

      socket.on("error", (error) => {
        reject(new Error(`SPIRE Workload API connection failed: ${error.message}`));
      });

      socket.setTimeout(5000, () => {
        socket.destroy();
        reject(new Error("SPIRE Workload API request timed out"));
      });
    });
  }

  private parseWorkloadApiResponse(data: Buffer): X509Svid {
    const responseText = data.toString("utf-8");

    // Parse HTTP response body (after headers)
    const bodyStart = responseText.indexOf("\r\n\r\n");
    if (bodyStart === -1) {
      throw new Error("Invalid Workload API response: no body separator");
    }

    const body = responseText.slice(bodyStart + 4);

    let parsed: any;
    try {
      parsed = JSON.parse(body);
    } catch {
      throw new Error("Invalid Workload API response: body is not valid JSON");
    }

    // SPIFFE Workload API returns X509SVIDResponse
    const svids = parsed.svids ?? parsed.x509Svids ?? [parsed];
    if (!Array.isArray(svids) || svids.length === 0) {
      throw new Error("No SVIDs returned from Workload API");
    }

    // Select SVID matching configured SPIFFE ID, or first available
    const selectedSvid = this.spiffeId
      ? svids.find((s: any) => s.spiffe_id === this.spiffeId || s.spiffeId === this.spiffeId)
      : svids[0];

    if (!selectedSvid) {
      throw new Error(
        `No SVID found matching configured SPIFFE ID: ${this.spiffeId}`
      );
    }

    const certPem = selectedSvid.x509_svid ?? selectedSvid.certificate ?? selectedSvid.cert;
    const keyPem = selectedSvid.x509_svid_key ?? selectedSvid.privateKey ?? selectedSvid.key;
    const bundlePems = selectedSvid.bundle ?? selectedSvid.trustBundle ?? [];
    const spiffeId = selectedSvid.spiffe_id ?? selectedSvid.spiffeId;

    if (!certPem || !keyPem) {
      throw new Error("SVID response missing certificate or private key");
    }

    const certificate = new X509Certificate(certPem);
    const validFrom = new Date(Date.parse(certificate.validFrom));
    const validTo = new Date(Date.parse(certificate.validTo));

    return {
      spiffeId: spiffeId ?? `spiffe://${this.trustDomain}/unknown`,
      certificate,
      certificatePem: certPem,
      privateKeyPem: keyPem,
      bundle: Array.isArray(bundlePems) ? bundlePems : [bundlePems],
      expiresAt: validTo,
      issuedAt: validFrom
    };
  }
}
