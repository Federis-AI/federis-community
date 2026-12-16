/**
 * SovereigntyMap
 *
 * SVG-based India geo-routing visualization divided into 4 zones:
 * IN-NORTH, IN-SOUTH, IN-EAST, IN-WEST.
 * Each zone is color-coded by routing status and shows a pulsing
 * animation when active. Hover reveals a tooltip with live metrics.
 */

import { useState, useEffect } from "react";

// ============================================================================
// TYPES
// ============================================================================

export type ZoneRoutingStatus = "active" | "degraded" | "blocked" | "idle";

export type ZoneRoutingState = {
  code: "IN-NORTH" | "IN-SOUTH" | "IN-EAST" | "IN-WEST";
  name: string;
  city: string;
  status: ZoneRoutingStatus;
  activeModels: number;
  requestRatePerMin: number;
  latencyMs: number;
  nodes: number;
  provider: string;
};

type TooltipState = {
  visible: boolean;
  x: number;
  y: number;
  zone: ZoneRoutingState | null;
};

// ============================================================================
// ZONE STATUS COLORS
// ============================================================================

const STATUS_COLORS: Record<ZoneRoutingStatus, { fill: string; stroke: string; glow: string; label: string }> = {
  active:   { fill: "rgba(16, 185, 129, 0.25)",  stroke: "#10b981", glow: "#10b981", label: "Active"   },
  degraded: { fill: "rgba(245, 158, 11, 0.25)",  stroke: "#f59e0b", glow: "#f59e0b", label: "Degraded" },
  blocked:  { fill: "rgba(239, 68, 68, 0.25)",   stroke: "#ef4444", glow: "#ef4444", label: "Blocked"  },
  idle:     { fill: "rgba(107, 114, 128, 0.18)", stroke: "#6b7280", glow: "#6b7280", label: "Idle"     },
};

// ============================================================================
// SVG ZONE PATHS
// The SVG viewBox is 0 0 400 480.
// India is roughly approximated as a quadrilateral divided into four zones.
// Shapes are simplified polygons that visually suggest the correct geography
// without depending on an external map library.
//
// Overall bounding outline of India (simplified):
//   NW corner  (60, 60)   — Rajasthan/Gujarat
//   NE corner  (340, 60)  — Arunachal/Assam
//   SE corner  (300, 400) — Tamil Nadu coast
//   SW corner  (100, 420) — Kerala/Karnataka coast
//   South tip  (200, 460) — Kanyakumari
//
// Dividing lines:
//   Horizontal split at y=240 (roughly Vindhya range)
//   Vertical   split at x=200
//
// The J&K "notch" at the very top is exaggerated slightly for readability.
// ============================================================================

type ZonePathDef = {
  id: "IN-NORTH" | "IN-SOUTH" | "IN-EAST" | "IN-WEST";
  label: string;
  d: string;
  labelX: number;
  labelY: number;
  dotX: number;
  dotY: number;
};

const ZONE_PATHS: ZonePathDef[] = [
  {
    // IN-NORTH — upper-left quadrant
    // Includes: J&K notch, Punjab, Haryana, UP, Uttarakhand, Rajasthan (north)
    id: "IN-NORTH",
    label: "IN-NORTH",
    d: "M 80,50 L 200,50 L 200,240 L 80,240 Z",
    labelX: 140,
    labelY: 148,
    dotX: 140,
    dotY: 130,
  },
  {
    // IN-EAST — upper-right quadrant
    // Includes: Bihar, Jharkhand, West Bengal, NE states, Odisha (north)
    id: "IN-EAST",
    label: "IN-EAST",
    d: "M 200,50 L 335,70 L 330,240 L 200,240 Z",
    labelX: 265,
    labelY: 148,
    dotX: 265,
    dotY: 130,
  },
  {
    // IN-WEST — lower-left quadrant
    // Includes: Maharashtra, Goa, Karnataka (west), Gujarat (south)
    id: "IN-WEST",
    label: "IN-WEST",
    d: "M 80,240 L 200,240 L 190,400 L 100,420 L 60,300 Z",
    labelX: 130,
    labelY: 330,
    dotX: 130,
    dotY: 312,
  },
  {
    // IN-SOUTH — lower-right quadrant
    // Includes: Andhra Pradesh, Telangana, Tamil Nadu, Kerala (south tip)
    id: "IN-SOUTH",
    label: "IN-SOUTH",
    d: "M 200,240 L 330,240 L 300,390 L 200,460 L 100,420 L 190,400 Z",
    labelX: 235,
    labelY: 340,
    dotX: 235,
    dotY: 320,
  },
];

// ============================================================================
// PULSE ANIMATION (injected once via <style>)
// ============================================================================

const PULSE_STYLE = `
@keyframes sovereignPulse {
  0%   { opacity: 1;   r: 6;  }
  50%  { opacity: 0.35; r: 12; }
  100% { opacity: 1;   r: 6;  }
}
@keyframes sovereignRingPulse {
  0%   { r: 12; opacity: 0.7; }
  100% { r: 28; opacity: 0;   }
}
`;

// ============================================================================
// TOOLTIP COMPONENT
// ============================================================================

function ZoneTooltip({ state }: { state: TooltipState }) {
  if (!state.visible || !state.zone) return null;

  const z = state.zone;
  const colors = STATUS_COLORS[z.status];

  // Clamp so the tooltip does not overflow the SVG container
  const tipX = Math.min(state.x + 12, window.innerWidth - 220);
  const tipY = Math.max(state.y - 10, 8);

  return (
    <div
      style={{
        position: "fixed",
        left: tipX,
        top: tipY,
        zIndex: 9999,
        pointerEvents: "none",
        background: "rgba(10, 15, 35, 0.97)",
        border: `1px solid ${colors.stroke}60`,
        borderRadius: "10px",
        padding: "14px 16px",
        minWidth: "200px",
        boxShadow: `0 4px 24px ${colors.glow}30`,
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: "8px", marginBottom: "10px" }}>
        <span
          style={{
            display: "inline-block",
            width: "10px",
            height: "10px",
            borderRadius: "50%",
            background: colors.stroke,
            flexShrink: 0,
          }}
        />
        <span style={{ fontSize: "13px", fontWeight: 700, color: "#f1f5f9" }}>{z.name}</span>
        <span
          style={{
            marginLeft: "auto",
            fontSize: "10px",
            fontWeight: 600,
            padding: "2px 8px",
            borderRadius: "4px",
            background: `${colors.stroke}25`,
            color: colors.stroke,
          }}
        >
          {colors.label.toUpperCase()}
        </span>
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "8px" }}>
        <MetricRow label="City"         value={z.city}                        />
        <MetricRow label="Provider"     value={z.provider}                    />
        <MetricRow label="Active Models" value={String(z.activeModels)}        />
        <MetricRow label="Nodes"        value={String(z.nodes)}               />
        <MetricRow label="Req/min"      value={`${z.requestRatePerMin.toLocaleString()}`} />
        <MetricRow label="Latency"      value={`${z.latencyMs} ms`}           />
      </div>
    </div>
  );
}

function MetricRow({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <div style={{ fontSize: "10px", color: "#64748b", marginBottom: "1px" }}>{label}</div>
      <div style={{ fontSize: "12px", fontWeight: 600, color: "#cbd5e1" }}>{value}</div>
    </div>
  );
}

// ============================================================================
// MAIN COMPONENT
// ============================================================================

type SovereigntyMapProps = {
  zones: ZoneRoutingState[];
  lastUpdated: Date;
};

export function SovereigntyMap({ zones, lastUpdated }: SovereigntyMapProps) {
  const [tooltip, setTooltip] = useState<TooltipState>({
    visible: false,
    x: 0,
    y: 0,
    zone: null,
  });

  // Inject CSS keyframes once
  useEffect(() => {
    const id = "sovereignty-map-style";
    if (!document.getElementById(id)) {
      const el = document.createElement("style");
      el.id = id;
      el.textContent = PULSE_STYLE;
      document.head.appendChild(el);
    }
    return () => {
      // Leave style tag in place — other map instances may exist
    };
  }, []);

  const zoneMap = new Map(zones.map((z) => [z.code, z]));

  const handleMouseEnter = (e: React.MouseEvent, zoneId: ZonePathDef["id"]) => {
    const zone = zoneMap.get(zoneId) ?? null;
    setTooltip({ visible: true, x: e.clientX, y: e.clientY, zone });
  };

  const handleMouseMove = (e: React.MouseEvent) => {
    if (tooltip.visible) {
      setTooltip((prev) => ({ ...prev, x: e.clientX, y: e.clientY }));
    }
  };

  const handleMouseLeave = () => {
    setTooltip((prev) => ({ ...prev, visible: false }));
  };

  const formattedTime = lastUpdated.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "20px" }}>
      {/* SVG Map */}
      <div
        style={{
          display: "flex",
          justifyContent: "center",
          alignItems: "flex-start",
          gap: "32px",
          flexWrap: "wrap",
        }}
      >
        <svg
          viewBox="0 0 420 500"
          width="340"
          height="408"
          style={{ overflow: "visible", flexShrink: 0 }}
          aria-label="India geo-routing map"
        >
          {/* Drop shadow filter */}
          <defs>
            <filter id="zoneShadow" x="-20%" y="-20%" width="140%" height="140%">
              <feDropShadow dx="0" dy="0" stdDeviation="4" floodOpacity="0.4" />
            </filter>
          </defs>

          {/* Map background */}
          <rect x="0" y="0" width="420" height="500" fill="transparent" />

          {/* Zones */}
          {ZONE_PATHS.map((zone) => {
            const zoneData = zoneMap.get(zone.id);
            const status: ZoneRoutingStatus = zoneData?.status ?? "idle";
            const colors = STATUS_COLORS[status];
            const isActive = status === "active";

            return (
              <g
                key={zone.id}
                onMouseEnter={(e) => handleMouseEnter(e, zone.id)}
                onMouseMove={handleMouseMove}
                onMouseLeave={handleMouseLeave}
                style={{ cursor: "pointer" }}
              >
                {/* Zone fill polygon */}
                <path
                  d={zone.d}
                  fill={colors.fill}
                  stroke={colors.stroke}
                  strokeWidth={1.8}
                  filter="url(#zoneShadow)"
                  style={{ transition: "fill 0.4s ease, stroke 0.4s ease" }}
                />

                {/* Zone label */}
                <text
                  x={zone.labelX}
                  y={zone.labelY}
                  textAnchor="middle"
                  fill={colors.stroke}
                  fontSize="11"
                  fontWeight="700"
                  fontFamily="monospace"
                  letterSpacing="0.5"
                  style={{ pointerEvents: "none", userSelect: "none" }}
                >
                  {zone.label}
                </text>

                {/* City sub-label */}
                {zoneData && (
                  <text
                    x={zone.labelX}
                    y={zone.labelY + 15}
                    textAnchor="middle"
                    fill={colors.stroke}
                    fontSize="9"
                    fontWeight="400"
                    fontFamily="sans-serif"
                    opacity={0.75}
                    style={{ pointerEvents: "none", userSelect: "none" }}
                  >
                    {zoneData.city}
                  </text>
                )}

                {/* Pulse ring for active zones */}
                {isActive && (
                  <circle
                    cx={zone.dotX}
                    cy={zone.dotY - 18}
                    r={12}
                    fill="none"
                    stroke={colors.stroke}
                    strokeWidth={1}
                    style={{
                      animation: "sovereignRingPulse 1.8s ease-out infinite",
                      pointerEvents: "none",
                    }}
                  />
                )}

                {/* Center dot */}
                <circle
                  cx={zone.dotX}
                  cy={zone.dotY - 18}
                  r={6}
                  fill={colors.stroke}
                  style={{
                    animation: isActive ? "sovereignPulse 1.8s ease-in-out infinite" : "none",
                    pointerEvents: "none",
                  }}
                />

                {/* Request rate micro-label for active/degraded */}
                {zoneData && (status === "active" || status === "degraded") && (
                  <text
                    x={zone.dotX}
                    y={zone.dotY - 18 + 24}
                    textAnchor="middle"
                    fill={colors.stroke}
                    fontSize="8.5"
                    fontWeight="600"
                    fontFamily="monospace"
                    opacity={0.9}
                    style={{ pointerEvents: "none", userSelect: "none" }}
                  >
                    {zoneData.requestRatePerMin} req/m
                  </text>
                )}
              </g>
            );
          })}

          {/* India outline (subtle outer border for context) */}
          <path
            d="M 80,50 L 335,70 L 330,240 L 300,390 L 200,460 L 100,420 L 60,300 L 80,240 L 80,50 Z"
            fill="none"
            stroke="rgba(148, 163, 184, 0.2)"
            strokeWidth="1"
            strokeDasharray="4 3"
          />
        </svg>

        {/* Sidebar metrics */}
        <div style={{ display: "flex", flexDirection: "column", gap: "12px", minWidth: "220px", flex: 1 }}>
          <div style={{ fontSize: "12px", fontWeight: 600, color: "var(--text-secondary)", textTransform: "uppercase", letterSpacing: "0.5px", marginBottom: "4px" }}>
            Zone Status
          </div>
          {zones.map((z) => {
            const colors = STATUS_COLORS[z.status];
            return (
              <div
                key={z.code}
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: "12px",
                  padding: "12px 14px",
                  borderRadius: "8px",
                  background: "rgba(15, 23, 42, 0.4)",
                  border: `1px solid ${colors.stroke}35`,
                  transition: "border-color 0.3s ease",
                }}
              >
                <span
                  style={{
                    width: "8px",
                    height: "8px",
                    borderRadius: "50%",
                    background: colors.stroke,
                    flexShrink: 0,
                    boxShadow: `0 0 6px ${colors.glow}`,
                  }}
                />
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                    <span style={{ fontSize: "12px", fontWeight: 700, color: "var(--text-primary)", fontFamily: "var(--font-family-mono, monospace)" }}>
                      {z.code}
                    </span>
                    <span style={{ fontSize: "10px", fontWeight: 600, color: colors.stroke }}>
                      {colors.label}
                    </span>
                  </div>
                  <div style={{ fontSize: "11px", color: "var(--text-muted)", marginTop: "2px" }}>
                    {z.activeModels} models · {z.requestRatePerMin} req/m · {z.latencyMs} ms
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* Legend + Last Updated */}
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          flexWrap: "wrap",
          gap: "12px",
          paddingTop: "16px",
          borderTop: "1px solid var(--glass-border)",
        }}
      >
        <div style={{ display: "flex", gap: "20px", flexWrap: "wrap" }}>
          {(Object.entries(STATUS_COLORS) as [ZoneRoutingStatus, (typeof STATUS_COLORS)[ZoneRoutingStatus]][]).map(
            ([status, colors]) => (
              <div key={status} style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                <span
                  style={{
                    display: "inline-block",
                    width: "12px",
                    height: "12px",
                    borderRadius: "3px",
                    background: colors.fill,
                    border: `1.5px solid ${colors.stroke}`,
                  }}
                />
                <span style={{ fontSize: "11px", color: "var(--text-secondary)" }}>{colors.label}</span>
              </div>
            )
          )}
        </div>
        <span style={{ fontSize: "11px", color: "var(--text-muted)" }}>
          Last updated: {formattedTime}
        </span>
      </div>
      <ZoneTooltip state={tooltip} />
    </div>
  );
}
