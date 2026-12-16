/* eslint-disable */
import { useState, useEffect } from "react";
import { Skeleton, skeletonKeys, TableSkeleton } from "./LoadingSkeleton.js";

// Trust status type definitions
type TrustStatus = "PENDING" | "QUARANTINED" | "REVIEWED" | "APPROVED" | "REJECTED" | "REVOKED";
type RiskLevel = "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";

// Data interfaces
interface QuarantinedSource {
  sourceId: string;
  sourceName: string;
  sourceType: string;
  quarantineReason: string;
  riskLevel: RiskLevel;
  detectedAt: string;
  reviewedBy?: string;
}

interface TrustHistoryEntry {
  transitionId: string;
  fromStatus: TrustStatus;
  toStatus: TrustStatus;
  timestamp: string;
  reviewerName: string;
  reviewerEmail: string;
  reason: string;
  metadata?: Record<string, any>;
}

// API function imports (assumed to exist in lib/api.ts)
// Placeholder implementations for demonstration
const quarantineSource = async (sourceId: string, reason: string): Promise<void> => {
  // Implementation would call actual API
  console.log(`Quarantine source ${sourceId}: ${reason}`);
};

const reviewSource = async (sourceId: string): Promise<void> => {
  console.log(`Review source ${sourceId}`);
};

const approveSource = async (sourceId: string, reason: string): Promise<void> => {
  console.log(`Approve source ${sourceId}: ${reason}`);
};

const rejectSource = async (sourceId: string, reason: string): Promise<void> => {
  console.log(`Reject source ${sourceId}: ${reason}`);
};

const revokeSource = async (sourceId: string, reason: string): Promise<void> => {
  console.log(`Revoke source ${sourceId}: ${reason}`);
};

const fetchQuarantineQueue = async (): Promise<QuarantinedSource[]> => {
  // Mock data for demonstration
  return [
    {
      sourceId: "src-001",
      sourceName: "external-api-feed",
      sourceType: "API",
      quarantineReason: "Suspicious payload patterns detected",
      riskLevel: "HIGH",
      detectedAt: "2026-06-10T08:30:00Z",
    },
    {
      sourceId: "src-002",
      sourceName: "legacy-database-connector",
      sourceType: "DATABASE",
      quarantineReason: "Unverified schema changes",
      riskLevel: "MEDIUM",
      detectedAt: "2026-06-10T06:15:00Z",
    },
  ];
};

const fetchSourceTrustHistory = async (sourceId: string): Promise<TrustHistoryEntry[]> => {
  // Mock data for demonstration
  return [
    {
      transitionId: "trans-001",
      fromStatus: "PENDING",
      toStatus: "QUARANTINED",
      timestamp: "2026-06-10T08:30:00Z",
      reviewerName: "Security System",
      reviewerEmail: "security@federis.ai",
      reason: "Suspicious payload patterns detected",
    },
    {
      transitionId: "trans-002",
      fromStatus: "APPROVED",
      toStatus: "QUARANTINED",
      timestamp: "2026-06-09T14:20:00Z",
      reviewerName: "Arjun Sharma",
      reviewerEmail: "arjun.sharma@federis.ai",
      reason: "Routine security audit flagged anomalies",
    },
    {
      transitionId: "trans-003",
      fromStatus: "REVIEWED",
      toStatus: "APPROVED",
      timestamp: "2026-06-08T10:45:00Z",
      reviewerName: "Priya Kapoor",
      reviewerEmail: "priya.kapoor@federis.ai",
      reason: "Initial security validation passed",
    },
  ];
};

// Component 1: TrustStatusBadge
interface TrustStatusBadgeProps {
  status: TrustStatus;
}

export function TrustStatusBadge({ status }: TrustStatusBadgeProps) {
  const getStatusStyle = (status: TrustStatus) => {
    switch (status) {
      case "PENDING":
        return {
          bg: "rgba(156, 163, 175, 0.15)",
          border: "rgba(156, 163, 175, 0.4)",
          color: "#9ca3af",
        };
      case "QUARANTINED":
        return {
          bg: "rgba(249, 115, 22, 0.15)",
          border: "rgba(249, 115, 22, 0.4)",
          color: "#f97316",
        };
      case "REVIEWED":
        return {
          bg: "rgba(6, 182, 212, 0.15)",
          border: "rgba(6, 182, 212, 0.4)",
          color: "#06b6d4",
        };
      case "APPROVED":
        return {
          bg: "rgba(16, 185, 129, 0.15)",
          border: "rgba(16, 185, 129, 0.4)",
          color: "#10b981",
        };
      case "REJECTED":
        return {
          bg: "rgba(244, 63, 94, 0.15)",
          border: "rgba(244, 63, 94, 0.4)",
          color: "#f43f5e",
        };
      case "REVOKED":
        return {
          bg: "rgba(127, 29, 29, 0.15)",
          border: "rgba(127, 29, 29, 0.4)",
          color: "#991b1b",
        };
      default:
        return {
          bg: "rgba(156, 163, 175, 0.15)",
          border: "rgba(156, 163, 175, 0.4)",
          color: "#9ca3af",
        };
    }
  };

  const style = getStatusStyle(status);

  return (
    <span
      className="badge"
      style={{
        background: style.bg,
        borderColor: style.border,
        color: style.color,
        border: `1px solid ${style.border}`,
      }}
    >
      {status}
    </span>
  );
}

// Component 2: RiskLevelBadge
interface RiskLevelBadgeProps {
  level: RiskLevel;
}

export function RiskLevelBadge({ level }: RiskLevelBadgeProps) {
  const getRiskStyle = (level: RiskLevel) => {
    switch (level) {
      case "LOW":
        return {
          bg: "rgba(16, 185, 129, 0.15)",
          border: "rgba(16, 185, 129, 0.4)",
          color: "#10b981",
        };
      case "MEDIUM":
        return {
          bg: "rgba(234, 179, 8, 0.15)",
          border: "rgba(234, 179, 8, 0.4)",
          color: "#eab308",
        };
      case "HIGH":
        return {
          bg: "rgba(249, 115, 22, 0.15)",
          border: "rgba(249, 115, 22, 0.4)",
          color: "#f97316",
        };
      case "CRITICAL":
        return {
          bg: "rgba(244, 63, 94, 0.15)",
          border: "rgba(244, 63, 94, 0.4)",
          color: "#f43f5e",
        };
      default:
        return {
          bg: "rgba(156, 163, 175, 0.15)",
          border: "rgba(156, 163, 175, 0.4)",
          color: "#9ca3af",
        };
    }
  };

  const style = getRiskStyle(level);

  return (
    <span
      className="badge"
      style={{
        background: style.bg,
        borderColor: style.border,
        color: style.color,
        border: `1px solid ${style.border}`,
      }}
    >
      {level}
    </span>
  );
}

// Component 3: QuarantineQueuePanel
interface QuarantineQueuePanelProps {
  onRefresh?: () => void;
}

export function QuarantineQueuePanel({ onRefresh }: QuarantineQueuePanelProps) {
  const [queue, setQueue] = useState<QuarantinedSource[]>([]);
  const [loading, setLoading] = useState(true);
  const [actionModal, setActionModal] = useState<{
    visible: boolean;
    action: "review" | "approve" | "reject" | null;
    sourceId: string | null;
    sourceName: string | null;
  }>({
    visible: false,
    action: null,
    sourceId: null,
    sourceName: null,
  });
  const [actionReason, setActionReason] = useState("");

  useEffect(() => {
    loadQueue();
  }, []);

  const loadQueue = async () => {
    setLoading(true);
    try {
      const data = await fetchQuarantineQueue();
      setQueue(data);
    } catch (error) {
      console.error("Failed to load quarantine queue:", error);
    } finally {
      setLoading(false);
    }
  };

  const handleAction = async () => {
    if (!actionModal.sourceId || !actionModal.action) return;

    try {
      switch (actionModal.action) {
        case "review":
          await reviewSource(actionModal.sourceId);
          break;
        case "approve":
          await approveSource(actionModal.sourceId, actionReason);
          break;
        case "reject":
          await rejectSource(actionModal.sourceId, actionReason);
          break;
      }

      setActionModal({ visible: false, action: null, sourceId: null, sourceName: null });
      setActionReason("");
      await loadQueue();
      onRefresh?.();
    } catch (error) {
      console.error("Action failed:", error);
    }
  };

  const openActionModal = (action: "review" | "approve" | "reject", sourceId: string, sourceName: string) => {
    setActionModal({ visible: true, action, sourceId, sourceName });
  };

  const closeActionModal = () => {
    setActionModal({ visible: false, action: null, sourceId: null, sourceName: null });
    setActionReason("");
  };

  return (
    <div className="panel">
      <div className="panel__title">
        Quarantine Queue
        <button className="btn btn--sm btn--secondary" onClick={loadQueue}>
          Refresh
        </button>
      </div>
      <div className="panel__subtitle">Sources flagged for security review</div>

      {loading ? (
        <div className="table-container">
          <table className="data-table">
            <thead>
              <tr>
                <th>Source Name</th>
                <th>Type</th>
                <th>Risk Level</th>
                <th>Reason</th>
                <th>Detected At</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              <TableSkeleton rows={4} columns={6} label="Loading quarantine queue" />
            </tbody>
          </table>
        </div>
      ) : queue.length === 0 ? (
        <div className="empty-state">
          <div className="empty-state__icon">✓</div>
          <div className="empty-state__title">Queue Empty</div>
          <div className="empty-state__description">No sources in quarantine at this time.</div>
        </div>
      ) : (
        <div className="table-container">
          <table className="data-table">
            <thead>
              <tr>
                <th>Source Name</th>
                <th>Type</th>
                <th>Risk Level</th>
                <th>Reason</th>
                <th>Detected At</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {queue.map((item) => (
                <tr key={item.sourceId}>
                  <td>
                    <strong>{item.sourceName}</strong>
                    <br />
                    <span style={{ fontSize: "0.75rem", color: "var(--text-muted)" }}>
                      {item.sourceId}
                    </span>
                  </td>
                  <td>{item.sourceType}</td>
                  <td>
                    <RiskLevelBadge level={item.riskLevel} />
                  </td>
                  <td>{item.quarantineReason}</td>
                  <td>{new Date(item.detectedAt).toLocaleString()}</td>
                  <td>
                    <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
                      <button
                        className="btn btn--sm btn--primary"
                        onClick={() => openActionModal("review", item.sourceId, item.sourceName)}
                      >
                        Review
                      </button>
                      <button
                        className="btn btn--sm btn--secondary"
                        onClick={() => openActionModal("approve", item.sourceId, item.sourceName)}
                      >
                        Approve
                      </button>
                      <button
                        className="btn btn--sm btn--danger"
                        onClick={() => openActionModal("reject", item.sourceId, item.sourceName)}
                      >
                        Reject
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {actionModal.visible && (
        <div className="modal-overlay" onClick={closeActionModal}>
          <div className="modal-content" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h3 className="panel__title">
                {actionModal.action === "review" && "Mark as Reviewed"}
                {actionModal.action === "approve" && "Approve Source"}
                {actionModal.action === "reject" && "Reject Source"}
              </h3>
              <button className="btn btn--sm btn--secondary" onClick={closeActionModal}>
                ✕
              </button>
            </div>

            <div style={{ marginTop: "20px" }}>
              <p style={{ marginBottom: "16px", color: "var(--text-secondary)" }}>
                {actionModal.action === "review" && (
                  <>Move <strong>{actionModal.sourceName}</strong> to reviewed status?</>
                )}
                {actionModal.action === "approve" && (
                  <>Approve <strong>{actionModal.sourceName}</strong> for ingestion?</>
                )}
                {actionModal.action === "reject" && (
                  <>Permanently reject <strong>{actionModal.sourceName}</strong>?</>
                )}
              </p>

              {(actionModal.action === "approve" || actionModal.action === "reject") && (
                <div className="form-group">
                  <label className="form-label">Reason</label>
                  <textarea
                    className="form-textarea"
                    placeholder="Enter reason for this action..."
                    value={actionReason}
                    onChange={(e) => setActionReason(e.target.value)}
                    rows={4}
                  />
                </div>
              )}

              <div style={{ display: "flex", gap: "12px", marginTop: "24px" }}>
                <button className="btn btn--primary" onClick={handleAction}>
                  Confirm
                </button>
                <button className="btn btn--secondary" onClick={closeActionModal}>
                  Cancel
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

// Component 4: TrustHistoryPanel
interface TrustHistoryPanelProps {
  sourceId: string;
  sourceName: string;
}

export function TrustHistoryPanel({ sourceId, sourceName }: TrustHistoryPanelProps) {
  const [history, setHistory] = useState<TrustHistoryEntry[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    loadHistory();
  }, [sourceId]);

  const loadHistory = async () => {
    setLoading(true);
    try {
      const data = await fetchSourceTrustHistory(sourceId);
      setHistory(data);
    } catch (error) {
      console.error("Failed to load trust history:", error);
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="panel">
      <div className="panel__title">Trust History</div>
      <div className="panel__subtitle">
        All transitions for {sourceName} ({sourceId})
      </div>

      {loading ? (
        <div style={{ display: "flex", flexDirection: "column", gap: "16px", marginTop: "20px" }} aria-busy="true" aria-label="Loading trust history">
          {skeletonKeys(3).map((index) => (
            <div
              key={index}
              style={{
                position: "relative",
                paddingLeft: "40px",
                paddingBottom: index < 2 ? "16px" : "0",
                borderLeft: index < 2 ? "2px solid var(--glass-border)" : "none",
              }}
            >
              <div
                className="skeleton-card"
                style={{
                  background: "rgba(255, 255, 255, 0.03)",
                  border: "1px solid var(--glass-border)",
                  borderRadius: "var(--border-radius-sm)",
                  padding: "14px",
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", marginBottom: "8px", fontSize: "0.75rem" }}>
                  <Skeleton width="14em" height="1.6em" radius="999px" />
                  <Skeleton width="10em" />
                </div>
                <div style={{ marginTop: "8px", fontSize: "0.85rem", display: "grid", gap: "6px" }}>
                  <Skeleton width="16em" />
                  <Skeleton width="60%" />
                </div>
              </div>
            </div>
          ))}
        </div>
      ) : history.length === 0 ? (
        <div className="empty-state">
          <div className="empty-state__icon">📋</div>
          <div className="empty-state__title">No History</div>
          <div className="empty-state__description">No trust transitions recorded for this source.</div>
        </div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: "16px", marginTop: "20px" }}>
          {history.map((entry, idx) => (
            <div
              key={entry.transitionId}
              style={{
                position: "relative",
                paddingLeft: "40px",
                paddingBottom: idx < history.length - 1 ? "16px" : "0",
                borderLeft: idx < history.length - 1 ? "2px solid rgba(6, 182, 212, 0.3)" : "none",
              }}
            >
              <div
                style={{
                  position: "absolute",
                  left: "-8px",
                  top: "0",
                  width: "16px",
                  height: "16px",
                  borderRadius: "50%",
                  background: "var(--accent-cyan)",
                  border: "2px solid var(--bg-primary)",
                }}
              />

              <div
                style={{
                  background: "rgba(255, 255, 255, 0.03)",
                  border: "1px solid var(--glass-border)",
                  borderRadius: "var(--border-radius-sm)",
                  padding: "14px",
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", marginBottom: "8px" }}>
                  <div>
                    <TrustStatusBadge status={entry.fromStatus} />
                    <span style={{ margin: "0 8px", color: "var(--text-muted)" }}>→</span>
                    <TrustStatusBadge status={entry.toStatus} />
                  </div>
                  <span style={{ fontSize: "0.75rem", color: "var(--text-muted)" }}>
                    {new Date(entry.timestamp).toLocaleString()}
                  </span>
                </div>

                <div style={{ marginTop: "8px" }}>
                  <div style={{ fontSize: "0.85rem", color: "var(--text-primary)", marginBottom: "4px" }}>
                    <strong>{entry.reviewerName}</strong>
                    <span style={{ color: "var(--text-muted)", marginLeft: "8px" }}>
                      ({entry.reviewerEmail})
                    </span>
                  </div>
                  <div style={{ fontSize: "0.8rem", color: "var(--text-secondary)" }}>{entry.reason}</div>
                </div>

                {entry.metadata && Object.keys(entry.metadata).length > 0 && (
                  <details style={{ marginTop: "12px" }}>
                    <summary
                      style={{
                        cursor: "pointer",
                        fontSize: "0.75rem",
                        color: "var(--accent-cyan)",
                        fontWeight: "600",
                      }}
                    >
                      View Metadata
                    </summary>
                    <pre
                      style={{
                        marginTop: "8px",
                        padding: "10px",
                        background: "var(--surface-nested)",
                        borderRadius: "4px",
                        fontSize: "0.7rem",
                        color: "var(--text-muted)",
                        overflow: "auto",
                      }}
                    >
                      {JSON.stringify(entry.metadata, null, 2)}
                    </pre>
                  </details>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// Component 5: SourceActionsMenu
interface SourceActionsMenuProps {
  sourceId: string;
  sourceName: string;
  currentStatus: TrustStatus;
  onActionComplete?: () => void;
}

export function SourceActionsMenu({
  sourceId,
  sourceName,
  currentStatus,
  onActionComplete,
}: SourceActionsMenuProps) {
  const [actionModal, setActionModal] = useState<{
    visible: boolean;
    action: "quarantine" | "review" | "approve" | "reject" | "revoke" | null;
  }>({
    visible: false,
    action: null,
  });
  const [actionReason, setActionReason] = useState("");

  const openActionModal = (action: "quarantine" | "review" | "approve" | "reject" | "revoke") => {
    setActionModal({ visible: true, action });
  };

  const closeActionModal = () => {
    setActionModal({ visible: false, action: null });
    setActionReason("");
  };

  const handleAction = async () => {
    if (!actionModal.action) return;

    try {
      switch (actionModal.action) {
        case "quarantine":
          await quarantineSource(sourceId, actionReason);
          break;
        case "review":
          await reviewSource(sourceId);
          break;
        case "approve":
          await approveSource(sourceId, actionReason);
          break;
        case "reject":
          await rejectSource(sourceId, actionReason);
          break;
        case "revoke":
          await revokeSource(sourceId, actionReason);
          break;
      }

      closeActionModal();
      onActionComplete?.();
    } catch (error) {
      console.error("Action failed:", error);
    }
  };

  const canQuarantine = currentStatus === "PENDING" || currentStatus === "APPROVED";
  const canReview = currentStatus === "QUARANTINED";
  const canApprove = currentStatus === "REVIEWED" || currentStatus === "QUARANTINED";
  const canReject = currentStatus === "REVIEWED" || currentStatus === "QUARANTINED";
  const canRevoke = currentStatus === "APPROVED";

  return (
    <>
      <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
        {canQuarantine && (
          <button className="btn btn--sm btn--secondary" onClick={() => openActionModal("quarantine")}>
            Quarantine
          </button>
        )}

        {canReview && (
          <button className="btn btn--sm btn--primary" onClick={() => openActionModal("review")}>
            Review
          </button>
        )}

        {canApprove && (
          <button className="btn btn--sm btn--secondary" onClick={() => openActionModal("approve")}>
            Approve
          </button>
        )}

        {canReject && (
          <button className="btn btn--sm btn--danger" onClick={() => openActionModal("reject")}>
            Reject
          </button>
        )}

        {canRevoke && (
          <button className="btn btn--sm btn--danger" onClick={() => openActionModal("revoke")}>
            Revoke
          </button>
        )}

        {!canQuarantine && !canReview && !canApprove && !canReject && !canRevoke && (
          <span style={{ fontSize: "0.85rem", color: "var(--text-muted)" }}>No actions available</span>
        )}
      </div>

      {actionModal.visible && (
        <div className="modal-overlay" onClick={closeActionModal}>
          <div className="modal-content" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h3 className="panel__title">
                {actionModal.action === "quarantine" && "Quarantine Source"}
                {actionModal.action === "review" && "Mark as Reviewed"}
                {actionModal.action === "approve" && "Approve Source"}
                {actionModal.action === "reject" && "Reject Source"}
                {actionModal.action === "revoke" && "Revoke Source"}
              </h3>
              <button className="btn btn--sm btn--secondary" onClick={closeActionModal}>
                ✕
              </button>
            </div>

            <div style={{ marginTop: "20px" }}>
              <p style={{ marginBottom: "16px", color: "var(--text-secondary)" }}>
                {actionModal.action === "quarantine" && (
                  <>Quarantine <strong>{sourceName}</strong> for security review?</>
                )}
                {actionModal.action === "review" && (
                  <>Mark <strong>{sourceName}</strong> as reviewed?</>
                )}
                {actionModal.action === "approve" && (
                  <>Approve <strong>{sourceName}</strong> for ingestion?</>
                )}
                {actionModal.action === "reject" && (
                  <>Permanently reject <strong>{sourceName}</strong>?</>
                )}
                {actionModal.action === "revoke" && (
                  <>Revoke approval for <strong>{sourceName}</strong>?</>
                )}
              </p>

              {actionModal.action !== "review" && (
                <div className="form-group">
                  <label className="form-label">
                    Reason <span style={{ color: "var(--accent-rose)" }}>*</span>
                  </label>
                  <textarea
                    className="form-textarea"
                    placeholder="Enter reason for this action..."
                    value={actionReason}
                    onChange={(e) => setActionReason(e.target.value)}
                    rows={4}
                  />
                </div>
              )}

              <div style={{ display: "flex", gap: "12px", marginTop: "24px" }}>
                <button
                  className="btn btn--primary"
                  onClick={handleAction}
                  disabled={actionModal.action !== "review" && !actionReason.trim()}
                >
                  Confirm
                </button>
                <button className="btn btn--secondary" onClick={closeActionModal}>
                  Cancel
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
