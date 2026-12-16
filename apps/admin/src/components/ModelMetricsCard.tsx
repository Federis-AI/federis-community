/* eslint-disable */
import { useState, useEffect, useRef } from "react";

// Mini sparkline component for metric trends
const MiniSparkline = ({
  points,
  color = "var(--accent-cyan)",
  height = 40,
  showGradient = true
}: {
  points: number[];
  color?: string;
  height?: number;
  showGradient?: boolean;
}) => {
  const width = 120;
  const max = Math.max(...points, 100);
  const min = Math.min(...points, 0);
  const range = max - min === 0 ? 1 : max - min;

  const svgPoints = points.map((p, idx) => {
    const x = (idx / (points.length - 1)) * width;
    const y = height - ((p - min) / range) * height;
    return `${x},${y}`;
  }).join(" ");

  return (
    <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} style={{ overflow: "visible" }}>
      {showGradient && (
        <defs>
          <linearGradient id={`gradient-${color}`} x1="0%" y1="0%" x2="0%" y2="100%">
            <stop offset="0%" stopColor={color} stopOpacity="0.3" />
            <stop offset="100%" stopColor={color} stopOpacity="0.05" />
          </linearGradient>
        </defs>
      )}
      {showGradient && (
        <polygon
          fill={`url(#gradient-${color})`}
          points={`0,${height} ${svgPoints} ${width},${height}`}
        />
      )}
      <polyline
        fill="none"
        stroke={color}
        strokeWidth="2"
        points={svgPoints}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
};

// Mini horizontal bar chart for GPU memory
const MiniBarChart = ({
  value,
  max = 100,
  color = "var(--accent-emerald)",
  height = 8
}: {
  value: number;
  max?: number;
  color?: string;
  height?: number;
}) => {
  const percentage = Math.min((value / max) * 100, 100);
  const barColor = percentage > 90 ? "var(--accent-rose)" : percentage > 75 ? "var(--accent-orange)" : color;

  return (
    <div style={{
      width: "100%",
      height: `${height}px`,
      backgroundColor: "rgba(255, 255, 255, 0.05)",
      borderRadius: "4px",
      overflow: "hidden",
      position: "relative"
    }}>
      <div style={{
        width: `${percentage}%`,
        height: "100%",
        backgroundColor: barColor,
        transition: "width 0.3s ease-in-out, background-color 0.3s ease-in-out",
        boxShadow: percentage > 90 ? `0 0 8px ${barColor}` : "none"
      }} />
      <div style={{
        position: "absolute",
        top: 0,
        right: "4px",
        fontSize: "10px",
        lineHeight: `${height}px`,
        color: "var(--text-primary)",
        fontWeight: 600,
        textShadow: "0 1px 2px rgba(0,0,0,0.3)"
      }}>
        {percentage.toFixed(1)}%
      </div>
    </div>
  );
};

// Format uptime duration
const formatUptime = (seconds: number): string => {
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);

  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
};

// Trend indicator
const TrendIndicator = ({ trend }: { trend: "up" | "down" | "stable" }) => {
  const icons = {
    up: "↑",
    down: "↓",
    stable: "→"
  };
  const colors = {
    up: "var(--accent-emerald)",
    down: "var(--accent-rose)",
    stable: "var(--text-secondary)"
  };

  return (
    <span style={{
      color: colors[trend],
      fontSize: "14px",
      fontWeight: 700,
      marginLeft: "6px"
    }}>
      {icons[trend]}
    </span>
  );
};

// Calculate trend from history
const calculateTrend = (points: number[]): "up" | "down" | "stable" => {
  if (points.length < 2) return "stable";
  const recent = points.slice(-5);
  const avg = recent.reduce((a, b) => a + b, 0) / recent.length;
  const previous = points.slice(-10, -5);
  if (previous.length === 0) return "stable";
  const prevAvg = previous.reduce((a, b) => a + b, 0) / previous.length;
  const diff = avg - prevAvg;
  if (Math.abs(diff) < prevAvg * 0.05) return "stable";
  return diff > 0 ? "up" : "down";
};

type ModelMetrics = {
  tokensPerSec: number;
  requestsPerMin: number;
  errorRate: number;
  queueDepth: number;
  gpuMemoryPercent: number;
  avgLatencyMs: number;
  p99LatencyMs: number;
  uptimeSeconds: number;
};

type ModelMetricsHistory = {
  tokensPerSec: number[];
  requestsPerMin: number[];
  errorRate: number[];
  queueDepth: number[];
};

// Mock data generator for live metrics
const generateMockMetrics = (): ModelMetrics => ({
  tokensPerSec: 1200 + Math.floor(Math.random() * 400),
  requestsPerMin: 45 + Math.floor(Math.random() * 15),
  errorRate: Math.random() * 2,
  queueDepth: Math.floor(Math.random() * 8),
  gpuMemoryPercent: 75 + Math.random() * 20,
  avgLatencyMs: 120 + Math.floor(Math.random() * 60),
  p99LatencyMs: 320 + Math.floor(Math.random() * 180),
  uptimeSeconds: 345600 + Math.floor(Math.random() * 86400)
});

export const ModelMetricsCard = ({
  modelId = "federis/secure-13b-v2",
  refreshInterval = 10000,
  className = ""
}: {
  modelId?: string;
  refreshInterval?: number;
  className?: string;
}) => {
  const [metrics, setMetrics] = useState<ModelMetrics>(generateMockMetrics());
  const [history, setHistory] = useState<ModelMetricsHistory>({
    tokensPerSec: Array.from({ length: 20 }, () => 1200 + Math.random() * 400),
    requestsPerMin: Array.from({ length: 20 }, () => 45 + Math.random() * 15),
    errorRate: Array.from({ length: 20 }, () => Math.random() * 2),
    queueDepth: Array.from({ length: 20 }, () => Math.floor(Math.random() * 8))
  });
  const [lastUpdate, setLastUpdate] = useState<Date>(new Date());
  const [isLive, setIsLive] = useState(true);
  const intervalRef = useRef<NodeJS.Timeout | null>(null);

  // Auto-refresh metrics
  useEffect(() => {
    if (!isLive) return;

    const fetchMetrics = () => {
      const newMetrics = generateMockMetrics();
      setMetrics(newMetrics);
      setLastUpdate(new Date());

      // Update history
      setHistory(prev => ({
        tokensPerSec: [...prev.tokensPerSec.slice(-19), newMetrics.tokensPerSec],
        requestsPerMin: [...prev.requestsPerMin.slice(-19), newMetrics.requestsPerMin],
        errorRate: [...prev.errorRate.slice(-19), newMetrics.errorRate],
        queueDepth: [...prev.queueDepth.slice(-19), newMetrics.queueDepth]
      }));
    };

    // Initial fetch
    fetchMetrics();

    // Set up interval
    intervalRef.current = setInterval(fetchMetrics, refreshInterval);

    return () => {
      if (intervalRef.current) {
        clearInterval(intervalRef.current);
      }
    };
  }, [isLive, refreshInterval]);

  const trends = {
    tokens: calculateTrend(history.tokensPerSec),
    requests: calculateTrend(history.requestsPerMin),
    queue: calculateTrend(history.queueDepth)
  };

  const timeSinceUpdate = Math.floor((Date.now() - lastUpdate.getTime()) / 1000);

  return (
    <div className={`panel model-metrics-card ${className}`} style={{
      background: "var(--glass-bg)",
      backdropFilter: "blur(var(--glass-blur))",
      border: "1px solid var(--glass-border)",
      borderRadius: "var(--border-radius-lg)",
      padding: "24px",
      position: "relative"
    }}>
      {/* Header */}
      <div style={{
        display: "flex",
        justifyContent: "space-between",
        alignItems: "flex-start",
        marginBottom: "24px"
      }}>
        <div>
          <h2 className="panel__title" style={{
            fontSize: "1.25rem",
            fontWeight: 700,
            marginBottom: "6px"
          }}>
            Model Performance Metrics
          </h2>
          <p className="panel__subtitle" style={{
            fontSize: "0.875rem",
            color: "var(--text-secondary)"
          }}>
            {modelId}
          </p>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: "12px" }}>
          <button
            type="button"
            onClick={() => setIsLive(!isLive)}
            style={{
              padding: "6px 12px",
              fontSize: "0.75rem",
              fontWeight: 600,
              borderRadius: "6px",
              border: "1px solid var(--glass-border)",
              background: isLive ? "var(--accent-emerald)" : "var(--bg-tertiary)",
              color: isLive ? "#fff" : "var(--text-secondary)",
              cursor: "pointer",
              transition: "all 0.2s ease",
              display: "flex",
              alignItems: "center",
              gap: "6px"
            }}
          >
            <span style={{
              width: "6px",
              height: "6px",
              borderRadius: "50%",
              backgroundColor: isLive ? "#fff" : "var(--text-muted)",
              animation: isLive ? "pulse 2s infinite" : "none"
            }} />
            {isLive ? "LIVE" : "PAUSED"}
          </button>
          <span style={{
            fontSize: "0.75rem",
            color: "var(--text-muted)",
            fontFamily: "var(--font-family-mono)"
          }}>
            {timeSinceUpdate}s ago
          </span>
        </div>
      </div>

      {/* Metrics Grid */}
      <div style={{
        display: "grid",
        gridTemplateColumns: "repeat(auto-fit, minmax(240px, 1fr))",
        gap: "16px"
      }}>
        {/* Tokens/sec with sparkline */}
        <div className="metric-card" style={{
          padding: "16px",
          background: "rgba(6, 182, 212, 0.05)",
          border: "1px solid rgba(6, 182, 212, 0.2)",
          borderRadius: "var(--border-radius)",
          position: "relative"
        }}>
          <div style={{ marginBottom: "12px" }}>
            <div style={{
              fontSize: "0.75rem",
              fontWeight: 600,
              color: "var(--accent-cyan)",
              textTransform: "uppercase",
              letterSpacing: "0.5px",
              marginBottom: "6px"
            }}>
              Tokens/sec
            </div>
            <div style={{
              display: "flex",
              alignItems: "baseline",
              gap: "6px"
            }}>
              <span style={{
                fontSize: "2rem",
                fontWeight: 700,
                fontFamily: "var(--font-family-mono)",
                color: "var(--text-primary)"
              }}>
                {metrics.tokensPerSec.toLocaleString()}
              </span>
              <TrendIndicator trend={trends.tokens} />
            </div>
          </div>
          <MiniSparkline
            points={history.tokensPerSec}
            color="var(--accent-cyan)"
            height={40}
          />
        </div>

        {/* Requests/min with sparkline */}
        <div className="metric-card" style={{
          padding: "16px",
          background: "rgba(99, 102, 241, 0.05)",
          border: "1px solid rgba(99, 102, 241, 0.2)",
          borderRadius: "var(--border-radius)",
          position: "relative"
        }}>
          <div style={{ marginBottom: "12px" }}>
            <div style={{
              fontSize: "0.75rem",
              fontWeight: 600,
              color: "var(--accent-indigo)",
              textTransform: "uppercase",
              letterSpacing: "0.5px",
              marginBottom: "6px"
            }}>
              Requests/min
            </div>
            <div style={{
              display: "flex",
              alignItems: "baseline",
              gap: "6px"
            }}>
              <span style={{
                fontSize: "2rem",
                fontWeight: 700,
                fontFamily: "var(--font-family-mono)",
                color: "var(--text-primary)"
              }}>
                {metrics.requestsPerMin}
              </span>
              <TrendIndicator trend={trends.requests} />
            </div>
          </div>
          <MiniSparkline
            points={history.requestsPerMin}
            color="var(--accent-indigo)"
            height={40}
          />
        </div>

        {/* Error rate */}
        <div className="metric-card" style={{
          padding: "16px",
          background: metrics.errorRate > 1
            ? "rgba(244, 63, 94, 0.08)"
            : "rgba(16, 185, 129, 0.05)",
          border: `1px solid ${metrics.errorRate > 1
            ? "rgba(244, 63, 94, 0.3)"
            : "rgba(16, 185, 129, 0.2)"}`,
          borderRadius: "var(--border-radius)",
          position: "relative"
        }}>
          <div style={{ marginBottom: "12px" }}>
            <div style={{
              fontSize: "0.75rem",
              fontWeight: 600,
              color: metrics.errorRate > 1 ? "var(--accent-rose)" : "var(--accent-emerald)",
              textTransform: "uppercase",
              letterSpacing: "0.5px",
              marginBottom: "6px",
              display: "flex",
              alignItems: "center",
              gap: "6px"
            }}>
              Error Rate
              {metrics.errorRate > 1 && (
                <span style={{
                  fontSize: "0.7rem",
                  padding: "2px 6px",
                  background: "var(--accent-rose)",
                  color: "#fff",
                  borderRadius: "4px",
                  fontWeight: 700
                }}>
                  ALERT
                </span>
              )}
            </div>
            <div style={{
              display: "flex",
              alignItems: "baseline",
              gap: "4px"
            }}>
              <span style={{
                fontSize: "2rem",
                fontWeight: 700,
                fontFamily: "var(--font-family-mono)",
                color: metrics.errorRate > 1 ? "var(--accent-rose)" : "var(--accent-emerald)"
              }}>
                {metrics.errorRate.toFixed(2)}%
              </span>
            </div>
          </div>
          <MiniSparkline
            points={history.errorRate}
            color={metrics.errorRate > 1 ? "var(--accent-rose)" : "var(--accent-emerald)"}
            height={40}
          />
        </div>

        {/* Queue depth with trend */}
        <div className="metric-card" style={{
          padding: "16px",
          background: "rgba(249, 115, 22, 0.05)",
          border: "1px solid rgba(249, 115, 22, 0.2)",
          borderRadius: "var(--border-radius)",
          position: "relative"
        }}>
          <div style={{ marginBottom: "12px" }}>
            <div style={{
              fontSize: "0.75rem",
              fontWeight: 600,
              color: "var(--accent-orange)",
              textTransform: "uppercase",
              letterSpacing: "0.5px",
              marginBottom: "6px"
            }}>
              Queue Depth
            </div>
            <div style={{
              display: "flex",
              alignItems: "baseline",
              gap: "6px"
            }}>
              <span style={{
                fontSize: "2rem",
                fontWeight: 700,
                fontFamily: "var(--font-family-mono)",
                color: "var(--text-primary)"
              }}>
                {metrics.queueDepth}
              </span>
              <TrendIndicator trend={trends.queue} />
            </div>
          </div>
          <MiniSparkline
            points={history.queueDepth}
            color="var(--accent-orange)"
            height={40}
          />
        </div>

        {/* GPU Memory with bar chart */}
        <div className="metric-card" style={{
          padding: "16px",
          background: "rgba(16, 185, 129, 0.05)",
          border: "1px solid rgba(16, 185, 129, 0.2)",
          borderRadius: "var(--border-radius)",
          position: "relative"
        }}>
          <div style={{ marginBottom: "12px" }}>
            <div style={{
              fontSize: "0.75rem",
              fontWeight: 600,
              color: "var(--accent-emerald)",
              textTransform: "uppercase",
              letterSpacing: "0.5px",
              marginBottom: "6px"
            }}>
              GPU Memory
            </div>
            <div style={{
              display: "flex",
              alignItems: "baseline",
              gap: "4px",
              marginBottom: "16px"
            }}>
              <span style={{
                fontSize: "2rem",
                fontWeight: 700,
                fontFamily: "var(--font-family-mono)",
                color: "var(--text-primary)"
              }}>
                {metrics.gpuMemoryPercent.toFixed(1)}%
              </span>
            </div>
          </div>
          <MiniBarChart
            value={metrics.gpuMemoryPercent}
            max={100}
            color="var(--accent-emerald)"
            height={12}
          />
          <div style={{
            marginTop: "8px",
            fontSize: "0.7rem",
            color: "var(--text-muted)",
            fontFamily: "var(--font-family-mono)"
          }}>
            {(metrics.gpuMemoryPercent * 0.8).toFixed(1)}GB / 80GB VRAM
          </div>
        </div>

        {/* Latency metrics */}
        <div className="metric-card" style={{
          padding: "16px",
          background: "rgba(6, 182, 212, 0.05)",
          border: "1px solid rgba(6, 182, 212, 0.2)",
          borderRadius: "var(--border-radius)",
          position: "relative",
          gridColumn: "span 1"
        }}>
          <div style={{
            fontSize: "0.75rem",
            fontWeight: 600,
            color: "var(--accent-cyan)",
            textTransform: "uppercase",
            letterSpacing: "0.5px",
            marginBottom: "12px"
          }}>
            Latency
          </div>
          <div style={{
            display: "flex",
            flexDirection: "column",
            gap: "12px"
          }}>
            <div>
              <div style={{
                fontSize: "0.7rem",
                color: "var(--text-secondary)",
                marginBottom: "4px",
                fontWeight: 600
              }}>
                Avg
              </div>
              <div style={{
                fontSize: "1.5rem",
                fontWeight: 700,
                fontFamily: "var(--font-family-mono)",
                color: "var(--text-primary)"
              }}>
                {metrics.avgLatencyMs}ms
              </div>
            </div>
            <div>
              <div style={{
                fontSize: "0.7rem",
                color: "var(--text-secondary)",
                marginBottom: "4px",
                fontWeight: 600
              }}>
                P99
              </div>
              <div style={{
                fontSize: "1.5rem",
                fontWeight: 700,
                fontFamily: "var(--font-family-mono)",
                color: "var(--text-primary)"
              }}>
                {metrics.p99LatencyMs}ms
              </div>
            </div>
          </div>
        </div>

        {/* Uptime */}
        <div className="metric-card" style={{
          padding: "16px",
          background: "rgba(99, 102, 241, 0.05)",
          border: "1px solid rgba(99, 102, 241, 0.2)",
          borderRadius: "var(--border-radius)",
          position: "relative"
        }}>
          <div style={{
            fontSize: "0.75rem",
            fontWeight: 600,
            color: "var(--accent-indigo)",
            textTransform: "uppercase",
            letterSpacing: "0.5px",
            marginBottom: "12px"
          }}>
            Uptime
          </div>
          <div style={{
            display: "flex",
            flexDirection: "column",
            gap: "6px"
          }}>
            <div style={{
              fontSize: "2rem",
              fontWeight: 700,
              fontFamily: "var(--font-family-mono)",
              color: "var(--text-primary)"
            }}>
              {formatUptime(metrics.uptimeSeconds)}
            </div>
            <div style={{
              fontSize: "0.7rem",
              color: "var(--text-muted)",
              fontFamily: "var(--font-family-mono)"
            }}>
              {Math.floor(metrics.uptimeSeconds / 86400)} days running
            </div>
            <div style={{
              marginTop: "8px",
              padding: "4px 8px",
              background: "var(--accent-emerald)",
              color: "#fff",
              borderRadius: "4px",
              fontSize: "0.7rem",
              fontWeight: 700,
              textAlign: "center"
            }}>
              HEALTHY
            </div>
          </div>
        </div>
      </div>

      {/* Pulse animation */}
      <style>{`
        @keyframes pulse {
          0%, 100% {
            opacity: 1;
          }
          50% {
            opacity: 0.5;
          }
        }
      `}</style>
    </div>
  );
};
