import { useState, useMemo } from "react";

type SeverityLevel = "CRITICAL" | "HIGH" | "MEDIUM" | "LOW";
type ActionStatus = "OPEN" | "ACKNOWLEDGED" | "ESCALATED" | "RESOLVED";

type ActionItem = {
  id: string;
  severity: SeverityLevel;
  title: string;
  owner: string;
  slaHoursRemaining: number;
  evidenceLink: string;
  status: ActionStatus;
  timestamp: string;
  details?: string;
};

type ActionQueueTableProps = {
  items?: ActionItem[];
  onFix?: (itemId: string) => void;
  onAcknowledge?: (itemId: string) => void;
  onEscalate?: (itemId: string) => void;
  onRowClick?: (item: ActionItem) => void;
};

const MOCK_ACTIONS: ActionItem[] = [
  {
    id: "act-001",
    severity: "CRITICAL",
    title: "mTLS Certificate Handshake Failure on gateway-ingress",
    owner: "DevOps SRE",
    slaHoursRemaining: 2,
    evidenceLink: "/audit/gateway-mtls-fail-20260610",
    status: "OPEN",
    timestamp: "2026-06-10T10:52:15Z",
    details: "SPIFFE identity validation failed. Certificate expired or invalid."
  },
  {
    id: "act-002",
    severity: "HIGH",
    title: "DLP Presidio Engine Timeout on PAN Redaction Rule",
    owner: "Security Team",
    slaHoursRemaining: 12,
    evidenceLink: "/audit/dlp-presidio-timeout-20260610",
    status: "OPEN",
    timestamp: "2026-06-10T10:48:30Z",
    details: "Presidio service call timed out after 1000ms, falling back to strict deny."
  },
  {
    id: "act-003",
    severity: "HIGH",
    title: "Fraud Model MRM Gate Requires Admin Approval",
    owner: "Platform Admin",
    slaHoursRemaining: 18,
    evidenceLink: "/model-catalog/fraud-risk-8b-approval",
    status: "ACKNOWLEDGED",
    timestamp: "2026-06-10T09:30:00Z",
    details: "Model deployment waiting for MRM validation, admin approval, rollback and drift baseline."
  },
  {
    id: "act-004",
    severity: "MEDIUM",
    title: "Kubernetes Pod Scheduling Delay on gpu-worker-0",
    owner: "DevOps SRE",
    slaHoursRemaining: 36,
    evidenceLink: "/audit/k8s-scheduling-delay-20260610",
    status: "OPEN",
    timestamp: "2026-06-10T10:45:12Z",
    details: "0/4 nodes available: 2 Insufficient gpu, 2 node(s) had untolerated taint."
  },
  {
    id: "act-005",
    severity: "MEDIUM",
    title: "External LLM Egress Block for Customer Context",
    owner: "Compliance Officer",
    slaHoursRemaining: 48,
    evidenceLink: "/audit/bank-egress-7d21",
    status: "OPEN",
    timestamp: "2026-06-10T08:15:22Z",
    details: "AML narrative contained customer context; public-only external provider lane was denied."
  },
  {
    id: "act-006",
    severity: "LOW",
    title: "Prometheus Metric Scrape Intermittent Failure",
    owner: "Observability Team",
    slaHoursRemaining: 72,
    evidenceLink: "/metrics/prometheus-scrape-failure",
    status: "ACKNOWLEDGED",
    timestamp: "2026-06-10T07:30:19Z",
    details: "Scrape target connection refused, auto-retry successful."
  },
  {
    id: "act-007",
    severity: "LOW",
    title: "Model Recertification Due 2026-09-30",
    owner: "Model Risk Team",
    slaHoursRemaining: 2160,
    evidenceLink: "/model-catalog/recertification-schedule",
    status: "OPEN",
    timestamp: "2026-06-10T06:00:00Z",
    details: "Quarterly model recertification review window approaching."
  }
];

const getSeverityColor = (severity: SeverityLevel): string => {
  switch (severity) {
    case "CRITICAL":
      return "var(--accent-rose)";
    case "HIGH":
      return "var(--accent-orange)";
    case "MEDIUM":
      return "#fbbf24"; // yellow
    case "LOW":
      return "var(--accent-cyan)";
    default:
      return "var(--text-secondary)";
  }
};

const getSeverityBgColor = (severity: SeverityLevel): string => {
  switch (severity) {
    case "CRITICAL":
      return "var(--accent-rose-glow)";
    case "HIGH":
      return "var(--accent-orange-glow)";
    case "MEDIUM":
      return "rgba(251, 191, 36, 0.15)";
    case "LOW":
      return "var(--accent-cyan-glow)";
    default:
      return "rgba(255, 255, 255, 0.05)";
  }
};

const getSLAColor = (hoursRemaining: number): string => {
  if (hoursRemaining < 6) return "var(--accent-rose)";
  if (hoursRemaining < 24) return "#fbbf24";
  return "var(--accent-emerald)";
};

const formatSLACountdown = (hoursRemaining: number): string => {
  if (hoursRemaining < 1) {
    const minutes = Math.floor(hoursRemaining * 60);
    return `${minutes}m remaining`;
  }
  if (hoursRemaining < 24) {
    return `${Math.floor(hoursRemaining)}h remaining`;
  }
  const days = Math.floor(hoursRemaining / 24);
  return `${days}d remaining`;
};

const getStatusBadgeClass = (status: ActionStatus): string => {
  switch (status) {
    case "OPEN":
      return "badge--danger";
    case "ACKNOWLEDGED":
      return "badge--warning";
    case "ESCALATED":
      return "badge--orange";
    case "RESOLVED":
      return "badge--success";
    default:
      return "badge--neutral";
  }
};

type SortColumn = "severity" | "sla" | "owner" | "timestamp";
type SortDirection = "asc" | "desc";

export const ActionQueueTable = ({
  items = MOCK_ACTIONS,
  onFix,
  onAcknowledge,
  onEscalate,
  onRowClick
}: ActionQueueTableProps) => {
  const [sortColumn, setSortColumn] = useState<SortColumn>("severity");
  const [sortDirection, setSortDirection] = useState<SortDirection>("desc");
  const [filterSeverity, setFilterSeverity] = useState<SeverityLevel | "ALL">("ALL");

  const handleSort = (column: SortColumn) => {
    if (sortColumn === column) {
      setSortDirection(sortDirection === "asc" ? "desc" : "asc");
    } else {
      setSortColumn(column);
      setSortDirection("desc");
    }
  };

  const getSeverityWeight = (severity: SeverityLevel): number => {
    switch (severity) {
      case "CRITICAL": return 4;
      case "HIGH": return 3;
      case "MEDIUM": return 2;
      case "LOW": return 1;
      default: return 0;
    }
  };

  const filteredAndSortedItems = useMemo(() => {
    let filtered = items;

    // Filter by severity
    if (filterSeverity !== "ALL") {
      filtered = filtered.filter(item => item.severity === filterSeverity);
    }

    // Sort
    const sorted = [...filtered].sort((a, b) => {
      let comparison = 0;

      switch (sortColumn) {
        case "severity":
          comparison = getSeverityWeight(b.severity) - getSeverityWeight(a.severity);
          break;
        case "sla":
          comparison = a.slaHoursRemaining - b.slaHoursRemaining;
          break;
        case "owner":
          comparison = a.owner.localeCompare(b.owner);
          break;
        case "timestamp":
          comparison = new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime();
          break;
        default:
          comparison = 0;
      }

      return sortDirection === "asc" ? comparison : -comparison;
    });

    return sorted;
  }, [items, filterSeverity, sortColumn, sortDirection]);

  const handleFixClick = (e: React.MouseEvent, itemId: string) => {
    e.stopPropagation();
    onFix?.(itemId);
  };

  const handleAcknowledgeClick = (e: React.MouseEvent, itemId: string) => {
    e.stopPropagation();
    onAcknowledge?.(itemId);
  };

  const handleEscalateClick = (e: React.MouseEvent, itemId: string) => {
    e.stopPropagation();
    onEscalate?.(itemId);
  };

  if (filteredAndSortedItems.length === 0) {
    return (
      <div className="empty-state">
        <div className="empty-state__icon">✓</div>
        <div className="empty-state__title">No critical actions required</div>
        <div className="empty-state__description">
          {filterSeverity !== "ALL"
            ? `No ${filterSeverity} severity items in the action queue.`
            : "All systems operating within acceptable parameters. Action queue is clear."}
        </div>
      </div>
    );
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "16px" }}>
      {/* Filter Controls */}
      <div style={{ display: "flex", gap: "12px", alignItems: "center", flexWrap: "wrap" }}>
        <span style={{ fontSize: "0.85rem", fontWeight: 600, color: "var(--text-secondary)" }}>
          Filter by severity:
        </span>
        {(["ALL", "CRITICAL", "HIGH", "MEDIUM", "LOW"] as const).map(severity => (
          <button
            key={severity}
            type="button"
            onClick={() => setFilterSeverity(severity)}
            className="btn btn--sm"
            style={{
              background: filterSeverity === severity
                ? (severity === "ALL" ? "var(--accent-cyan-glow)" : getSeverityBgColor(severity as SeverityLevel))
                : "var(--bg-tertiary)",
              border: filterSeverity === severity
                ? `1px solid ${severity === "ALL" ? "var(--accent-cyan)" : getSeverityColor(severity as SeverityLevel)}`
                : "1px solid var(--glass-border)",
              color: filterSeverity === severity
                ? (severity === "ALL" ? "var(--accent-cyan)" : getSeverityColor(severity as SeverityLevel))
                : "var(--text-secondary)",
              padding: "6px 12px",
              fontSize: "0.75rem"
            }}
          >
            {severity}
          </button>
        ))}
      </div>

      {/* Table Container */}
      <div className="table-container">
        <table className="data-table" style={{ minWidth: "1000px" }}>
          <thead>
            <tr>
              <th
                style={{
                  width: "120px",
                  cursor: "pointer",
                  userSelect: "none"
                }}
                onClick={() => handleSort("severity")}
              >
                <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                  Severity
                  {sortColumn === "severity" && (
                    <span style={{ fontSize: "0.7rem" }}>
                      {sortDirection === "asc" ? "↑" : "↓"}
                    </span>
                  )}
                </div>
              </th>
              <th style={{ minWidth: "300px" }}>Issue</th>
              <th
                style={{
                  width: "160px",
                  cursor: "pointer",
                  userSelect: "none"
                }}
                onClick={() => handleSort("owner")}
              >
                <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                  Owner
                  {sortColumn === "owner" && (
                    <span style={{ fontSize: "0.7rem" }}>
                      {sortDirection === "asc" ? "↑" : "↓"}
                    </span>
                  )}
                </div>
              </th>
              <th
                style={{
                  width: "140px",
                  cursor: "pointer",
                  userSelect: "none"
                }}
                onClick={() => handleSort("sla")}
              >
                <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                  SLA
                  {sortColumn === "sla" && (
                    <span style={{ fontSize: "0.7rem" }}>
                      {sortDirection === "asc" ? "↑" : "↓"}
                    </span>
                  )}
                </div>
              </th>
              <th style={{ width: "140px" }}>Evidence</th>
              <th style={{ width: "280px", textAlign: "center" }}>Actions</th>
            </tr>
          </thead>
          <tbody>
            {filteredAndSortedItems.map(item => (
              <tr
                key={item.id}
                onClick={() => onRowClick?.(item)}
                style={{
                  cursor: onRowClick ? "pointer" : "default"
                }}
              >
                <td>
                  <span
                    className="badge"
                    style={{
                      background: getSeverityBgColor(item.severity),
                      color: getSeverityColor(item.severity),
                      border: `1px solid ${getSeverityColor(item.severity)}`,
                      fontSize: "0.7rem",
                      fontWeight: 700,
                      padding: "4px 8px"
                    }}
                  >
                    {item.severity}
                  </span>
                </td>
                <td>
                  <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
                    <strong style={{ fontSize: "0.9rem", color: "var(--text-primary)" }}>
                      {item.title}
                    </strong>
                    {item.details && (
                      <span style={{ fontSize: "0.75rem", color: "var(--text-muted)" }}>
                        {item.details}
                      </span>
                    )}
                  </div>
                </td>
                <td style={{ fontSize: "0.85rem", color: "var(--text-secondary)" }}>
                  {item.owner}
                </td>
                <td>
                  <span
                    style={{
                      color: getSLAColor(item.slaHoursRemaining),
                      fontSize: "0.85rem",
                      fontWeight: 600
                    }}
                  >
                    {formatSLACountdown(item.slaHoursRemaining)}
                  </span>
                </td>
                <td>
                  <a
                    href={item.evidenceLink}
                    onClick={(e) => e.stopPropagation()}
                    style={{
                      color: "var(--accent-cyan)",
                      fontSize: "0.8rem",
                      textDecoration: "none",
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "4px"
                    }}
                  >
                    View link
                    <span style={{ fontSize: "0.7rem" }}>↗</span>
                  </a>
                </td>
                <td>
                  <div style={{ display: "flex", gap: "6px", justifyContent: "center" }}>
                    {item.status === "OPEN" && (
                      <>
                        <button
                          type="button"
                          className="btn btn--primary btn--sm"
                          onClick={(e) => handleFixClick(e, item.id)}
                          style={{ fontSize: "0.75rem", padding: "6px 12px" }}
                        >
                          Fix
                        </button>
                        <button
                          type="button"
                          className="btn btn--secondary btn--sm"
                          onClick={(e) => handleAcknowledgeClick(e, item.id)}
                          style={{ fontSize: "0.75rem", padding: "6px 12px" }}
                        >
                          Acknowledge
                        </button>
                        <button
                          type="button"
                          className="btn btn--secondary btn--sm"
                          onClick={(e) => handleEscalateClick(e, item.id)}
                          style={{ fontSize: "0.75rem", padding: "6px 12px" }}
                        >
                          Escalate
                        </button>
                      </>
                    )}
                    {item.status === "ACKNOWLEDGED" && (
                      <>
                        <button
                          type="button"
                          className="btn btn--primary btn--sm"
                          onClick={(e) => handleFixClick(e, item.id)}
                          style={{ fontSize: "0.75rem", padding: "6px 12px" }}
                        >
                          Fix
                        </button>
                        <button
                          type="button"
                          className="btn btn--secondary btn--sm"
                          onClick={(e) => handleEscalateClick(e, item.id)}
                          style={{ fontSize: "0.75rem", padding: "6px 12px" }}
                        >
                          Escalate
                        </button>
                        <span className={`badge ${getStatusBadgeClass(item.status)}`}>
                          Acknowledged
                        </span>
                      </>
                    )}
                    {item.status === "ESCALATED" && (
                      <>
                        <button
                          type="button"
                          className="btn btn--primary btn--sm"
                          onClick={(e) => handleFixClick(e, item.id)}
                          style={{ fontSize: "0.75rem", padding: "6px 12px" }}
                        >
                          Fix
                        </button>
                        <span className={`badge ${getStatusBadgeClass(item.status)}`}>
                          Escalated
                        </span>
                      </>
                    )}
                    {item.status === "RESOLVED" && (
                      <span className={`badge ${getStatusBadgeClass(item.status)}`}>
                        Resolved
                      </span>
                    )}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {/* Summary Footer */}
      <div
        style={{
          display: "flex",
          gap: "24px",
          fontSize: "0.85rem",
          color: "var(--text-secondary)",
          padding: "12px 0",
          borderTop: "1px solid var(--glass-border)"
        }}
      >
        <span>
          <strong style={{ color: "var(--text-primary)" }}>{filteredAndSortedItems.length}</strong> items
        </span>
        <span>
          <strong style={{ color: getSeverityColor("CRITICAL") }}>
            {filteredAndSortedItems.filter(i => i.severity === "CRITICAL").length}
          </strong> Critical
        </span>
        <span>
          <strong style={{ color: getSeverityColor("HIGH") }}>
            {filteredAndSortedItems.filter(i => i.severity === "HIGH").length}
          </strong> High
        </span>
        <span>
          <strong style={{ color: getSeverityColor("MEDIUM") }}>
            {filteredAndSortedItems.filter(i => i.severity === "MEDIUM").length}
          </strong> Medium
        </span>
        <span>
          <strong style={{ color: getSeverityColor("LOW") }}>
            {filteredAndSortedItems.filter(i => i.severity === "LOW").length}
          </strong> Low
        </span>
      </div>
    </div>
  );
};
