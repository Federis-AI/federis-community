// Copyright (c) 2026 AI Arsenal Private Limited.
// SPDX-License-Identifier: Apache-2.0

import React, { useState, useEffect } from "react";
import type {
  Tenant,
  DataDomain,
  TenantIsolationProof,
} from "@federis/contracts";
import {
  fetchTenants,
  fetchDataDomains,
  fetchIsolationProof,
  runIsolationTests,
} from "../lib/api";
import {
  CheckCircle2,
  XCircle,
  AlertTriangle,
  Activity,
  Shield,
  Clock,
  Database,
  Lock,
  RefreshCw,
  Users,
  Globe,
  Tag,
  Key,
} from "lucide-react";
import { Skeleton, skeletonKeys } from "../components/LoadingSkeleton.js";

// ============================================================================
// STYLES
// ============================================================================

const glassCard: React.CSSProperties = {
  background: "rgba(22, 28, 45, 0.6)",
  backdropFilter: "blur(12px)",
  border: "1px solid var(--glass-border)",
  borderRadius: "12px",
  padding: "24px"
};

const summaryCardStyle: React.CSSProperties = {
  ...glassCard,
  padding: "20px",
  display: "flex",
  flexDirection: "column",
  gap: "8px"
};

const buttonPrimary: React.CSSProperties = {
  padding: "8px 16px",
  borderRadius: "8px",
  border: "none",
  background: "var(--accent-cyan)",
  color: "#fff",
  fontSize: "13px",
  fontWeight: 600,
  cursor: "pointer",
  display: "flex",
  alignItems: "center",
  gap: "6px",
  transition: "all 0.2s ease"
};

const buttonSecondary: React.CSSProperties = {
  padding: "8px 16px",
  borderRadius: "8px",
  border: "1px solid var(--glass-border)",
  background: "transparent",
  color: "var(--text-secondary)",
  fontSize: "13px",
  fontWeight: 500,
  cursor: "pointer",
  display: "flex",
  alignItems: "center",
  gap: "6px",
  transition: "all 0.2s ease"
};

const styles = {
  container: {
    display: "flex",
    flexDirection: "column" as const,
    gap: "24px"
  },
  header: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap" as const,
    gap: "16px"
  },
  titleSection: {
    display: "flex",
    flexDirection: "column" as const,
    gap: "4px"
  },
  selectWrapper: {
    ...glassCard,
    padding: "20px",
    display: "flex",
    flexDirection: "column" as const,
    gap: "8px"
  },
  selectInput: {
    width: "100%",
    padding: "10px 14px",
    borderRadius: "8px",
    border: "1px solid var(--glass-border)",
    background: "var(--bg-primary)",
    color: "var(--text-primary)",
    fontSize: "14px",
    outline: "none"
  },
  detailsGrid: {
    display: "grid",
    gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))",
    gap: "16px"
  },
  detailItem: {
    padding: "12px 16px",
    borderRadius: "8px",
    border: "1px solid var(--glass-border)",
    background: "rgba(255, 255, 255, 0.02)"
  },
  detailLabel: {
    fontSize: "12px",
    color: "var(--text-secondary)",
    marginBottom: "4px"
  },
  detailValue: {
    fontSize: "15px",
    fontWeight: 600,
    color: "var(--text-primary)"
  },
  monoCode: {
    fontFamily: "monospace",
    padding: "2px 6px",
    borderRadius: "4px",
    backgroundColor: "rgba(255, 255, 255, 0.05)",
    border: "1px solid var(--glass-border)",
    color: "var(--accent-cyan)"
  }
};


/**
 * Tenant Isolation Page
 *
 * Displays tenant isolation proof with test results and violation tracking.
 */
export function TenantIsolationPage() {
  const [tenants, setTenants] = useState<Tenant[]>([]);
  const [selectedTenantId, setSelectedTenantId] = useState<string | null>(null);
  const [dataDomains, setDataDomains] = useState<DataDomain[]>([]);
  const [isolationProof, setIsolationProof] = useState<TenantIsolationProof | null>(null);
  const [loading, setLoading] = useState(true);
  const [testRunning, setTestRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Load tenants on mount
  useEffect(() => {
    const loadTenants = async () => {
      try {
        setLoading(true);
        const response = await fetchTenants("ACTIVE");
        setTenants(response.tenants);
        const firstTenant = response.tenants[0];
        if (firstTenant && !selectedTenantId) {
          setSelectedTenantId(firstTenant.tenantId);
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : "Failed to load tenants");
      } finally {
        setLoading(false);
      }
    };

    void loadTenants();
  }, []);

  // Load data domains and isolation proof when tenant changes
  useEffect(() => {
    if (!selectedTenantId) return;

    const loadTenantData = async () => {
      try {
        setLoading(true);
        const [domainsResponse, proof] = await Promise.all([
          fetchDataDomains(selectedTenantId),
          fetchIsolationProof(selectedTenantId),
        ]);
        setDataDomains(domainsResponse.domains);
        setIsolationProof(proof);
      } catch (err) {
        setError(err instanceof Error ? err.message : "Failed to load tenant data");
      } finally {
        setLoading(false);
      }
    };

    void loadTenantData();
  }, [selectedTenantId]);

  // Run isolation tests
  const handleRunTests = async () => {
    if (!selectedTenantId) return;

    try {
      setTestRunning(true);
      setError(null);
      await runIsolationTests(selectedTenantId, { tenantId: selectedTenantId });
      // Reload isolation proof
      const proof = await fetchIsolationProof(selectedTenantId);
      setIsolationProof(proof);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to run isolation tests");
    } finally {
      setTestRunning(false);
    }
  };

  const selectedTenant = tenants.find((t) => t.tenantId === selectedTenantId);

  const handleExportProof = () => {
    if (!isolationProof) return;
    const report = {
      productName: "Federis AI Sovereign Control Plane",
      exportedAt: new Date().toISOString(),
      tenantId: isolationProof.tenantId,
      isolationScore: isolationProof.isolationScore,
      lastTestedAt: isolationProof.lastTestedAt,
      summary: isolationProof.summary,
      testResults: isolationProof.testResults,
      violations: isolationProof.violations,
    };
    const blob = new Blob([JSON.stringify(report, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `tenant_isolation_proof_${isolationProof.tenantId}_${Date.now()}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  const header = (
    <div style={styles.header}>
      <div style={styles.titleSection}>
        <h2 style={{ fontSize: "24px", fontWeight: "bold", color: "var(--text-primary)", margin: 0 }}>
          Tenant Isolation Proof
        </h2>
        <p style={{ fontSize: "14px", color: "var(--text-secondary)", margin: 0 }}>
          Cross-tenant denial verification and isolation testing
        </p>
      </div>
      <div style={{ display: "flex", gap: "8px" }}>
        {isolationProof && isolationProof.summary.totalTests > 0 && (
          <button
            onClick={handleExportProof}
            style={{ ...buttonPrimary, background: "rgba(6,182,212,0.15)", color: "var(--accent-cyan)", border: "1px solid rgba(6,182,212,0.3)" }}
          >
            Export Compliance Report
          </button>
        )}
        <button
          onClick={handleRunTests}
          disabled={testRunning || !selectedTenantId}
          style={{ ...buttonPrimary, opacity: testRunning ? 0.6 : 1, cursor: testRunning ? "not-allowed" : "pointer" }}
        >
          {testRunning ? "Running Tests..." : "Run Isolation Tests"}
        </button>
      </div>
    </div>
  );

  // Loading: the page's own layout, values still to come
  if (loading && tenants.length === 0) {
    return (
      <div style={styles.container} aria-busy="true" aria-label="Loading tenants">
        {header}
        <div style={styles.selectWrapper}>
          <label style={{ fontSize: "14px", fontWeight: "medium", color: "var(--text-secondary)", display: "block", marginBottom: "8px" }}>
            Select Tenant
          </label>
          <div className="form-select skeleton-card" style={{ ...styles.selectInput, display: "flex", alignItems: "center" }}>
            <Skeleton width="14em" />
          </div>
        </div>
        <div style={glassCard}>
          <h3 style={{ fontSize: "18px", fontWeight: 600, color: "var(--text-primary)", marginBottom: "16px", marginTop: 0 }}>
            Tenant Details
          </h3>
          <div className="skeleton-cards" style={styles.detailsGrid}>
            {["Name", "Type", "Data Residency", "Max Classification"].map((label) => (
              <div key={label} style={styles.detailItem}>
                <div style={styles.detailLabel}>{label}</div>
                <div style={styles.detailValue}><Skeleton width="7em" /></div>
              </div>
            ))}
          </div>
        </div>
        <div style={glassCard}>
          <h3 style={{ fontSize: "18px", fontWeight: 600, color: "var(--text-primary)", marginBottom: "16px", marginTop: 0 }}>
            Data Domains
          </h3>
          <div style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
            {skeletonKeys(2).map((index) => (
              <div key={index} className="skeleton-card" style={{ padding: "16px", borderRadius: "8px", border: "1px solid var(--glass-border)", background: "rgba(255, 255, 255, 0.02)" }}>
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: "12px" }}>
                  <div>
                    <div style={{ fontSize: "15px" }}><Skeleton width={`${11 - index * 3}em`} /></div>
                    <div style={{ fontSize: "12px", marginTop: "4px" }}><Skeleton width="10em" /></div>
                  </div>
                  <div style={{ fontSize: "12px" }}><Skeleton width="9em" /></div>
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div style={{ ...glassCard, border: "1px solid rgba(244, 63, 94, 0.3)", background: "rgba(244, 63, 94, 0.05)", padding: "24px" }}>
        <div style={{ display: "flex", alignItems: "center", gap: "12px", marginBottom: "12px" }}>
          <XCircle style={{ width: "24px", height: "24px", color: "var(--accent-rose)" }} />
          <h3 style={{ fontSize: "16px", fontWeight: 600, color: "var(--accent-rose)" }}>Error Loading Isolation Proofs</h3>
        </div>
        <p style={{ fontSize: "14px", color: "var(--text-secondary)" }}>{error}</p>
      </div>
    );
  }

  if (tenants.length === 0) {
    return (
      <div style={{ ...glassCard, padding: "40px", textAlign: "center" }}>
        <Users style={{ margin: "0 auto 16px", width: "48px", height: "48px", color: "var(--text-muted)" }} />
        <h3 style={{ fontSize: "18px", fontWeight: 600, color: "var(--text-primary)", marginBottom: "8px" }}>No Active Tenants</h3>
        <p style={{ fontSize: "14px", color: "var(--text-secondary)" }}>No active tenants were found on this system.</p>
      </div>
    );
  }

  return (
    <div style={styles.container}>
      {header}

      {/* Tenant Selector */}
      <div style={styles.selectWrapper}>
        <label style={{ fontSize: "14px", fontWeight: "medium", color: "var(--text-secondary)", display: "block", marginBottom: "8px" }}>
          Select Tenant
        </label>
        <select
          value={selectedTenantId || ""}
          onChange={(e) => setSelectedTenantId(e.target.value)}
          className="form-select"
          style={styles.selectInput}
        >
          {tenants.map((tenant) => (
            <option key={tenant.tenantId} value={tenant.tenantId} style={{ background: "var(--bg-primary)", color: "var(--text-primary)" }}>
              {tenant.tenantName} ({tenant.tenantType})
            </option>
          ))}
        </select>
      </div>

      {selectedTenant && (
        <>
          {/* Tenant Details */}
          <div style={glassCard}>
            <h3 style={{ fontSize: "18px", fontWeight: 600, color: "var(--text-primary)", marginBottom: "16px", marginTop: 0 }}>
              Tenant Details
            </h3>
            <div style={styles.detailsGrid}>
              <div style={styles.detailItem}>
                <div style={styles.detailLabel}>Name</div>
                <div style={styles.detailValue}>{selectedTenant.tenantName}</div>
              </div>
              <div style={styles.detailItem}>
                <div style={styles.detailLabel}>Type</div>
                <div style={styles.detailValue}>{selectedTenant.tenantType}</div>
              </div>
              <div style={styles.detailItem}>
                <div style={styles.detailLabel}>Data Residency</div>
                <div style={styles.detailValue}>{selectedTenant.dataResidency}</div>
              </div>
              <div style={styles.detailItem}>
                <div style={styles.detailLabel}>Max Classification</div>
                <div style={styles.detailValue}>
                  {selectedTenant.maxClassification}
                </div>
              </div>
            </div>
          </div>

          {/* Data Domains */}
          <div style={glassCard}>
            <h3 style={{ fontSize: "18px", fontWeight: 600, color: "var(--text-primary)", marginBottom: "16px", marginTop: 0 }}>
              Data Domains ({dataDomains.length})
            </h3>
            {dataDomains.length > 0 ? (
              <div style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
                {dataDomains.map((domain) => (
                  <div
                    key={domain.domainId}
                    style={{
                      padding: "16px",
                      borderRadius: "8px",
                      border: "1px solid var(--glass-border)",
                      background: "rgba(255, 255, 255, 0.02)"
                    }}
                  >
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: "12px" }}>
                      <div>
                        <div style={{ fontSize: "15px", fontWeight: 600, color: "var(--text-primary)" }}>
                          {domain.domainName}
                        </div>
                        <div style={{ fontSize: "12px", color: "var(--text-secondary)", marginTop: "4px" }}>
                          {domain.domainType} • {domain.classification}
                        </div>
                      </div>
                      <div style={{ fontSize: "12px", color: "var(--text-muted)" }}>
                        Owner: {domain.ownerUserId}
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <div style={{ fontSize: "14px", color: "var(--text-secondary)", textAlign: "center", padding: "16px" }}>
                No data domains configured
              </div>
            )}
          </div>

          {/* Isolation Proof */}
          {isolationProof && (
            <>
              {/* Isolation Score */}
              <div style={glassCard}>
                <h3 style={{ fontSize: "18px", fontWeight: 600, color: "var(--text-primary)", marginBottom: "16px", marginTop: 0 }}>
                  Isolation Score
                </h3>
                <div style={{ display: "flex", alignItems: "center", gap: "24px" }}>
                  <div
                    style={{
                      fontSize: "48px",
                      fontWeight: "bold",
                      color: isolationProof.isolationScore >= 90
                        ? "var(--accent-emerald)"
                        : isolationProof.isolationScore >= 70
                        ? "var(--accent-orange)"
                        : "var(--accent-rose)"
                    }}
                  >
                    {isolationProof.isolationScore}
                  </div>
                  <div>
                    <div style={{ fontSize: "15px", color: "var(--text-primary)", fontWeight: 500 }}>
                      {isolationProof.summary.totalTests === 0
                        ? "No tests run yet"
                        : `${isolationProof.summary.passedTests} / ${isolationProof.summary.totalTests} tests passed`}
                    </div>
                    <div style={{ fontSize: "12px", color: "var(--text-muted)", marginTop: "4px" }}>
                      {isolationProof.lastTestedAt
                        ? `Last tested: ${new Date(isolationProof.lastTestedAt).toLocaleString()}`
                        : "Run isolation tests to verify cross-tenant boundaries"}
                    </div>
                  </div>
                </div>
              </div>

              {/* Test Results */}
              <div style={glassCard}>
                <h3 style={{ fontSize: "18px", fontWeight: 600, color: "var(--text-primary)", marginBottom: "16px", marginTop: 0 }}>
                  Test Results ({isolationProof.testResults.length})
                </h3>
                <div style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
                  {isolationProof.testResults.map((result) => (
                    <div
                      key={result.testId}
                      style={{
                        padding: "16px",
                        borderRadius: "8px",
                        border: result.passed
                          ? "1px solid rgba(16, 185, 129, 0.3)"
                          : "1px solid rgba(244, 63, 94, 0.3)",
                        backgroundColor: result.passed
                          ? "rgba(16, 185, 129, 0.05)"
                          : "rgba(244, 63, 94, 0.05)"
                      }}
                    >
                      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: "8px", flexWrap: "wrap", gap: "8px" }}>
                        <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                          <span
                            style={{
                              fontSize: "18px",
                              fontWeight: "bold",
                              color: result.passed ? "var(--accent-emerald)" : "var(--accent-rose)"
                            }}
                          >
                            {result.passed ? "✓" : "✗"}
                          </span>
                          <span style={{ fontSize: "14px", fontWeight: 600, color: "var(--text-primary)" }}>
                            {result.testType.replace(/_/g, " ")}
                          </span>
                        </div>
                        <span
                          style={{
                            fontSize: "11px",
                            fontWeight: "bold",
                            padding: "2px 8px",
                            borderRadius: "4px",
                            backgroundColor: result.passed
                              ? "rgba(16, 185, 129, 0.15)"
                              : "rgba(244, 63, 94, 0.15)",
                            color: result.passed
                              ? "var(--accent-emerald)"
                              : "var(--accent-rose)",
                            border: result.passed
                              ? "1px solid rgba(16, 185, 129, 0.3)"
                              : "1px solid rgba(244, 63, 94, 0.3)"
                          }}
                        >
                          {result.passed ? "PASSED" : "FAILED"}
                        </span>
                      </div>
                      <div style={{ fontSize: "13px", color: "var(--text-secondary)", marginBottom: "8px" }}>
                        {result.evidence}
                      </div>
                      <div style={{ fontSize: "11px", color: "var(--text-muted)" }}>
                        {result.sourceTenant} → {result.targetTenant} • Expected: {result.expectedOutcome}, Actual: {result.actualOutcome}
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              {/* Violations */}
              {isolationProof.violations.length > 0 && (
                <div style={{
                  ...glassCard,
                  border: "1px solid rgba(244, 63, 94, 0.3)",
                  backgroundColor: "rgba(244, 63, 94, 0.02)"
                }}>
                  <h3 style={{ fontSize: "18px", fontWeight: 600, color: "var(--accent-rose)", marginBottom: "16px", marginTop: 0 }}>
                    Active Violations ({isolationProof.violations.length})
                  </h3>
                  <div style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
                    {isolationProof.violations.map((violation) => (
                      <div
                        key={violation.violationId}
                        style={{
                          padding: "16px",
                          borderRadius: "8px",
                          border: "1px solid rgba(244, 63, 94, 0.4)",
                          background: "rgba(10, 15, 30, 0.6)"
                        }}
                      >
                        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: "8px", flexWrap: "wrap", gap: "8px" }}>
                          <div style={{ fontSize: "14px", fontWeight: 600, color: "var(--accent-rose)" }}>
                            {violation.violationType.replace(/_/g, " ")}
                          </div>
                          <span
                            style={{
                              fontSize: "10px",
                              fontWeight: "bold",
                              padding: "2px 6px",
                              borderRadius: "4px",
                              backgroundColor: violation.severity === "CRITICAL"
                                ? "var(--accent-rose)"
                                : violation.severity === "HIGH"
                                ? "var(--accent-orange)"
                                : "rgba(234, 179, 8, 1)",
                              color: violation.severity === "MEDIUM" ? "#000" : "#fff"
                            }}
                          >
                            {violation.severity}
                          </span>
                        </div>
                        <div style={{ fontSize: "13px", color: "var(--text-secondary)" }}>
                          {violation.description}
                        </div>
                        <div style={{ fontSize: "11px", color: "var(--text-muted)", marginTop: "8px" }}>
                          Detected: {new Date(violation.detectedAt).toLocaleString()}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </>
          )}
        </>
      )}
    </div>
  );
}
