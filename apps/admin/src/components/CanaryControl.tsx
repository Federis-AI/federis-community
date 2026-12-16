/* eslint-disable */
import { useState, useEffect } from "react";

interface CanaryMetrics {
  errorRate: number;
  latencyP99: number;
  requestCount: number;
}

interface VersionInfo {
  id: string;
  tag: string;
  deployedAt: Date;
}

interface CanaryState {
  status: "idle" | "rolling-out" | "stable" | "rolled-back";
  currentVersion: VersionInfo;
  targetVersion: VersionInfo | null;
  trafficSplit: number;
  currentMetrics: CanaryMetrics;
  canaryMetrics: CanaryMetrics | null;
  autoRollbackEnabled: boolean;
  errorRateThreshold: number;
}

const TRAFFIC_STEPS = [0, 10, 25, 50, 100];

export default function CanaryControl() {
  const [state, setState] = useState<CanaryState>({
    status: "idle",
    currentVersion: {
      id: "v2.4.1",
      tag: "prod-stable-2.4.1",
      deployedAt: new Date("2026-06-08T14:30:00Z")
    },
    targetVersion: null,
    trafficSplit: 0,
    currentMetrics: {
      errorRate: 0.12,
      latencyP99: 245,
      requestCount: 12450
    },
    canaryMetrics: null,
    autoRollbackEnabled: true,
    errorRateThreshold: 2.0
  });

  const [showRollbackConfirm, setShowRollbackConfirm] = useState(false);
  const [sliderValue, setSliderValue] = useState(0);

  // Simulate canary deployment initiation
  const startCanaryDeployment = () => {
    setState(prev => ({
      ...prev,
      status: "rolling-out",
      targetVersion: {
        id: "v2.5.0",
        tag: "prod-canary-2.5.0",
        deployedAt: new Date()
      },
      trafficSplit: 0,
      canaryMetrics: {
        errorRate: 0.11,
        latencyP99: 238,
        requestCount: 0
      }
    }));
    setSliderValue(0);
  };

  // Update traffic split
  const handleTrafficChange = (value: number) => {
    setSliderValue(value);
    setState(prev => ({
      ...prev,
      trafficSplit: value,
      status: value === 100 ? "stable" : "rolling-out"
    }));
  };

  // Auto-rollback check
  useEffect(() => {
    if (!state.autoRollbackEnabled || !state.canaryMetrics) return;

    const errorRatioIncrease = state.canaryMetrics.errorRate / state.currentMetrics.errorRate;
    if (errorRatioIncrease > state.errorRateThreshold) {
      performRollback("auto");
    }
  }, [state.canaryMetrics, state.autoRollbackEnabled]);

  // Simulate metrics update
  useEffect(() => {
    if (state.status !== "rolling-out") return;

    const interval = setInterval(() => {
      setState(prev => {
        if (!prev.canaryMetrics) return prev;

        const jitter = (base: number, variance: number) =>
          base + (Math.random() - 0.5) * variance;

        return {
          ...prev,
          currentMetrics: {
            errorRate: jitter(0.12, 0.02),
            latencyP99: Math.round(jitter(245, 15)),
            requestCount: prev.currentMetrics.requestCount + Math.round(Math.random() * 50)
          },
          canaryMetrics: {
            errorRate: jitter(0.11, 0.03),
            latencyP99: Math.round(jitter(238, 20)),
            requestCount: prev.canaryMetrics.requestCount + Math.round(Math.random() * prev.trafficSplit / 2)
          }
        };
      });
    }, 2000);

    return () => clearInterval(interval);
  }, [state.status]);

  const performRollback = (trigger: "manual" | "auto") => {
    setState(prev => ({
      ...prev,
      status: "rolled-back",
      trafficSplit: 0,
      canaryMetrics: null
    }));
    setSliderValue(0);
    setShowRollbackConfirm(false);

    console.log(`Rollback triggered: ${trigger}`);
  };

  const promoteToProduction = () => {
    if (state.targetVersion) {
      setState(prev => ({
        ...prev,
        status: "idle",
        currentVersion: prev.targetVersion!,
        targetVersion: null,
        trafficSplit: 0,
        canaryMetrics: null
      }));
      setSliderValue(0);
    }
  };

  const getStatusColor = () => {
    switch (state.status) {
      case "idle": return "var(--accent-gray)";
      case "rolling-out": return "var(--accent-cyan)";
      case "stable": return "var(--accent-green)";
      case "rolled-back": return "var(--accent-red)";
    }
  };

  const getStatusLabel = () => {
    switch (state.status) {
      case "idle": return "IDLE";
      case "rolling-out": return "ROLLING OUT";
      case "stable": return "STABLE";
      case "rolled-back": return "ROLLED BACK";
    }
  };

  const formatErrorRate = (rate: number) => `${(rate * 100).toFixed(3)}%`;
  const formatLatency = (ms: number) => `${ms}ms`;

  return (
    <div style={{
      background: "var(--panel-bg)",
      border: "1px solid var(--border-color)",
      borderRadius: "8px",
      padding: "24px",
      fontFamily: "var(--font-mono)",
      color: "var(--text-primary)",
      maxWidth: "900px"
    }}>
      {/* Header */}
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "24px" }}>
        <h2 style={{ margin: 0, fontSize: "20px", fontWeight: 600 }}>
          Canary Deployment Control
        </h2>
        <div style={{
          display: "inline-block",
          padding: "6px 12px",
          background: getStatusColor(),
          color: "#fff",
          borderRadius: "4px",
          fontSize: "12px",
          fontWeight: 700,
          letterSpacing: "0.5px"
        }}>
          {getStatusLabel()}
        </div>
      </div>

      {/* Version Display */}
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "16px", marginBottom: "24px" }}>
        <div style={{
          padding: "16px",
          background: "rgba(0, 255, 200, 0.05)",
          border: "1px solid var(--accent-cyan)",
          borderRadius: "6px"
        }}>
          <div style={{ fontSize: "11px", color: "var(--accent-cyan)", marginBottom: "8px", fontWeight: 600 }}>
            CURRENT VERSION
          </div>
          <div style={{ fontSize: "18px", fontWeight: 700, marginBottom: "4px" }}>
            {state.currentVersion.id}
          </div>
          <div style={{ fontSize: "11px", color: "var(--text-secondary)" }}>
            {state.currentVersion.tag}
          </div>
          <div style={{ fontSize: "10px", color: "var(--text-tertiary)", marginTop: "8px" }}>
            Deployed: {state.currentVersion.deployedAt.toLocaleString()}
          </div>
        </div>

        <div style={{
          padding: "16px",
          background: state.targetVersion ? "rgba(255, 200, 0, 0.05)" : "rgba(128, 128, 128, 0.05)",
          border: `1px solid ${state.targetVersion ? "var(--accent-yellow)" : "var(--border-color)"}`,
          borderRadius: "6px",
          opacity: state.targetVersion ? 1 : 0.5
        }}>
          <div style={{ fontSize: "11px", color: state.targetVersion ? "var(--accent-yellow)" : "var(--text-tertiary)", marginBottom: "8px", fontWeight: 600 }}>
            TARGET VERSION
          </div>
          {state.targetVersion ? (
            <>
              <div style={{ fontSize: "18px", fontWeight: 700, marginBottom: "4px" }}>
                {state.targetVersion.id}
              </div>
              <div style={{ fontSize: "11px", color: "var(--text-secondary)" }}>
                {state.targetVersion.tag}
              </div>
              <div style={{ fontSize: "10px", color: "var(--text-tertiary)", marginTop: "8px" }}>
                Deployed: {state.targetVersion.deployedAt.toLocaleString()}
              </div>
            </>
          ) : (
            <div style={{ fontSize: "14px", color: "var(--text-tertiary)" }}>
              No canary deployment active
            </div>
          )}
        </div>
      </div>

      {/* Traffic Split Slider */}
      <div style={{ marginBottom: "24px" }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "12px" }}>
          <label style={{ fontSize: "13px", fontWeight: 600 }}>
            Traffic Split to Canary
          </label>
          <span style={{ fontSize: "20px", fontWeight: 700, color: "var(--accent-cyan)" }}>
            {state.trafficSplit}%
          </span>
        </div>

        <input
          type="range"
          min="0"
          max="4"
          step="1"
          value={TRAFFIC_STEPS.indexOf(sliderValue)}
          onChange={(e) =>
            handleTrafficChange(TRAFFIC_STEPS[parseInt(e.target.value)] ?? 0)
          }
          disabled={!state.targetVersion || state.status === "rolled-back"}
          style={{
            width: "100%",
            height: "8px",
            borderRadius: "4px",
            outline: "none",
            background: `linear-gradient(to right, var(--accent-cyan) 0%, var(--accent-cyan) ${sliderValue}%, var(--border-color) ${sliderValue}%, var(--border-color) 100%)`,
            cursor: state.targetVersion && state.status !== "rolled-back" ? "pointer" : "not-allowed"
          }}
        />

        <div style={{ display: "flex", justifyContent: "space-between", marginTop: "8px" }}>
          {TRAFFIC_STEPS.map(step => (
            <span key={step} style={{
              fontSize: "10px",
              color: sliderValue >= step ? "var(--accent-cyan)" : "var(--text-tertiary)",
              fontWeight: sliderValue === step ? 700 : 400
            }}>
              {step}%
            </span>
          ))}
        </div>
      </div>

      {/* Metrics Comparison */}
      {state.canaryMetrics && (
        <div style={{ marginBottom: "24px" }}>
          <div style={{ fontSize: "13px", fontWeight: 600, marginBottom: "12px" }}>
            Error Rate Monitoring
          </div>

          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: "12px" }}>
            <div style={{
              padding: "12px",
              background: "var(--panel-bg-secondary)",
              border: "1px solid var(--border-color)",
              borderRadius: "4px"
            }}>
              <div style={{ fontSize: "10px", color: "var(--text-tertiary)", marginBottom: "6px" }}>
                CURRENT
              </div>
              <div style={{ fontSize: "18px", fontWeight: 700, color: "var(--text-primary)" }}>
                {formatErrorRate(state.currentMetrics.errorRate)}
              </div>
              <div style={{ fontSize: "10px", color: "var(--text-secondary)", marginTop: "4px" }}>
                {formatLatency(state.currentMetrics.latencyP99)} p99
              </div>
            </div>

            <div style={{
              padding: "12px",
              background: "var(--panel-bg-secondary)",
              border: `1px solid ${state.canaryMetrics.errorRate > state.currentMetrics.errorRate * state.errorRateThreshold ? "var(--accent-red)" : "var(--accent-green)"}`,
              borderRadius: "4px"
            }}>
              <div style={{ fontSize: "10px", color: "var(--text-tertiary)", marginBottom: "6px" }}>
                CANARY
              </div>
              <div style={{
                fontSize: "18px",
                fontWeight: 700,
                color: state.canaryMetrics.errorRate > state.currentMetrics.errorRate * state.errorRateThreshold ? "var(--accent-red)" : "var(--accent-green)"
              }}>
                {formatErrorRate(state.canaryMetrics.errorRate)}
              </div>
              <div style={{ fontSize: "10px", color: "var(--text-secondary)", marginTop: "4px" }}>
                {formatLatency(state.canaryMetrics.latencyP99)} p99
              </div>
            </div>

            <div style={{
              padding: "12px",
              background: "var(--panel-bg-secondary)",
              border: "1px solid var(--border-color)",
              borderRadius: "4px"
            }}>
              <div style={{ fontSize: "10px", color: "var(--text-tertiary)", marginBottom: "6px" }}>
                DELTA
              </div>
              <div style={{
                fontSize: "18px",
                fontWeight: 700,
                color: state.canaryMetrics.errorRate > state.currentMetrics.errorRate ? "var(--accent-red)" : "var(--accent-green)"
              }}>
                {state.canaryMetrics.errorRate > state.currentMetrics.errorRate ? "+" : ""}
                {formatErrorRate(state.canaryMetrics.errorRate - state.currentMetrics.errorRate)}
              </div>
              <div style={{ fontSize: "10px", color: "var(--text-secondary)", marginTop: "4px" }}>
                {state.canaryMetrics.latencyP99 > state.currentMetrics.latencyP99 ? "+" : ""}
                {state.canaryMetrics.latencyP99 - state.currentMetrics.latencyP99}ms
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Auto-Rollback Configuration */}
      <div style={{
        padding: "16px",
        background: "var(--panel-bg-secondary)",
        border: "1px solid var(--border-color)",
        borderRadius: "6px",
        marginBottom: "24px"
      }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: "12px" }}>
          <label style={{ fontSize: "13px", fontWeight: 600, display: "flex", alignItems: "center", gap: "8px" }}>
            <input
              type="checkbox"
              checked={state.autoRollbackEnabled}
              onChange={(e) => setState(prev => ({ ...prev, autoRollbackEnabled: e.target.checked }))}
              style={{ width: "16px", height: "16px", cursor: "pointer" }}
            />
            Auto-Rollback on Error Threshold
          </label>
          <span style={{
            fontSize: "11px",
            color: state.autoRollbackEnabled ? "var(--accent-green)" : "var(--text-tertiary)",
            fontWeight: 600
          }}>
            {state.autoRollbackEnabled ? "ENABLED" : "DISABLED"}
          </span>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: "12px" }}>
          <label style={{ fontSize: "12px", color: "var(--text-secondary)" }}>
            Threshold (error rate multiplier):
          </label>
          <input
            type="number"
            min="1.1"
            max="10"
            step="0.1"
            value={state.errorRateThreshold}
            onChange={(e) => setState(prev => ({ ...prev, errorRateThreshold: parseFloat(e.target.value) }))}
            disabled={!state.autoRollbackEnabled}
            style={{
              width: "80px",
              padding: "6px",
              background: "var(--panel-bg)",
              border: "1px solid var(--border-color)",
              borderRadius: "4px",
              color: "var(--text-primary)",
              fontSize: "12px",
              fontFamily: "var(--font-mono)"
            }}
          />
          <span style={{ fontSize: "11px", color: "var(--text-tertiary)" }}>
            (&gt; {formatErrorRate(state.currentMetrics.errorRate * state.errorRateThreshold)})
          </span>
        </div>
      </div>

      {/* Action Buttons */}
      <div style={{ display: "flex", gap: "12px", flexWrap: "wrap" }}>
        {!state.targetVersion && state.status === "idle" && (
          <button
            onClick={startCanaryDeployment}
            style={{
              padding: "10px 20px",
              background: "var(--accent-cyan)",
              color: "#fff",
              border: "none",
              borderRadius: "4px",
              fontSize: "13px",
              fontWeight: 600,
              cursor: "pointer",
              fontFamily: "var(--font-mono)"
            }}
          >
            Start Canary Deployment
          </button>
        )}

        {state.targetVersion && state.status !== "rolled-back" && (
          <>
            {state.trafficSplit === 100 && state.status === "stable" && (
              <button
                onClick={promoteToProduction}
                style={{
                  padding: "10px 20px",
                  background: "var(--accent-green)",
                  color: "#fff",
                  border: "none",
                  borderRadius: "4px",
                  fontSize: "13px",
                  fontWeight: 600,
                  cursor: "pointer",
                  fontFamily: "var(--font-mono)"
                }}
              >
                Promote to Production
              </button>
            )}

            <button
              onClick={() => setShowRollbackConfirm(true)}
              style={{
                padding: "10px 20px",
                background: "var(--accent-red)",
                color: "#fff",
                border: "none",
                borderRadius: "4px",
                fontSize: "13px",
                fontWeight: 600,
                cursor: "pointer",
                fontFamily: "var(--font-mono)"
              }}
            >
              Manual Rollback
            </button>
          </>
        )}

        {state.status === "rolled-back" && (
          <button
            onClick={() => setState(prev => ({ ...prev, status: "idle", targetVersion: null, canaryMetrics: null }))}
            style={{
              padding: "10px 20px",
              background: "var(--accent-gray)",
              color: "#fff",
              border: "none",
              borderRadius: "4px",
              fontSize: "13px",
              fontWeight: 600,
              cursor: "pointer",
              fontFamily: "var(--font-mono)"
            }}
          >
            Clear Rollback State
          </button>
        )}
      </div>

      {/* Rollback Confirmation Dialog */}
      {showRollbackConfirm && (
        <div style={{
          position: "fixed",
          top: 0,
          left: 0,
          right: 0,
          bottom: 0,
          background: "rgba(0, 0, 0, 0.8)",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          zIndex: 1000
        }}>
          <div style={{
            background: "var(--panel-bg)",
            border: "2px solid var(--accent-red)",
            borderRadius: "8px",
            padding: "24px",
            maxWidth: "400px",
            boxShadow: "0 8px 32px rgba(0, 0, 0, 0.4)"
          }}>
            <h3 style={{ margin: "0 0 16px 0", fontSize: "18px", color: "var(--accent-red)" }}>
              Confirm Rollback
            </h3>
            <p style={{ margin: "0 0 24px 0", fontSize: "13px", color: "var(--text-secondary)", lineHeight: "1.6" }}>
              This will immediately route all traffic back to <strong>{state.currentVersion.id}</strong> and terminate the canary deployment of <strong>{state.targetVersion?.id}</strong>.
            </p>
            <div style={{ display: "flex", gap: "12px", justifyContent: "flex-end" }}>
              <button
                onClick={() => setShowRollbackConfirm(false)}
                style={{
                  padding: "8px 16px",
                  background: "var(--border-color)",
                  color: "var(--text-primary)",
                  border: "none",
                  borderRadius: "4px",
                  fontSize: "12px",
                  fontWeight: 600,
                  cursor: "pointer",
                  fontFamily: "var(--font-mono)"
                }}
              >
                Cancel
              </button>
              <button
                onClick={() => performRollback("manual")}
                style={{
                  padding: "8px 16px",
                  background: "var(--accent-red)",
                  color: "#fff",
                  border: "none",
                  borderRadius: "4px",
                  fontSize: "12px",
                  fontWeight: 600,
                  cursor: "pointer",
                  fontFamily: "var(--font-mono)"
                }}
              >
                Confirm Rollback
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
