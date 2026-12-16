import type { JailbreakStats } from "../../lib/guardrail-rules.js";

// The threat-intel figures as charts: attempts per attack category, and the
// daily trend.

const CATEGORY_COLORS: Record<string, string> = {
  INSTRUCTION_OVERRIDE: "var(--gov-danger)",
  ROLE_PLAY_JAILBREAK: "var(--gov-warning)",
  PROMPT_LEAKAGE: "var(--gov-purple)",
  SYSTEM_PROMPT_INJECTION: "var(--gov-indigo)",
  DATA_EXFILTRATION: "var(--gov-info)",
  OTHER: "var(--gov-neutral)"
};

export function CategoryBarChart({ data }: { data: JailbreakStats["byCategory"] }) {
  const sorted = [...data].sort((a, b) => b.count - a.count);
  const maxCount = Math.max(...sorted.map((item) => item.count), 1);
  const barHeight = 22;
  const gap = 10;
  const labelWidth = 200;
  const chartWidth = 320;
  const totalHeight = Math.max(sorted.length * (barHeight + gap), barHeight);

  return (
    <svg width="100%" viewBox={`0 0 ${labelWidth + chartWidth + 60} ${totalHeight}`} style={{ overflow: "visible" }} role="img" aria-label="Jailbreak attempts by category">
      {sorted.map((item, index) => {
        const barWidth = Math.max(2, (item.count / maxCount) * chartWidth);
        const y = index * (barHeight + gap);
        const color = CATEGORY_COLORS[item.category] ?? "var(--gov-neutral)";
        return (
          <g key={item.category}>
            <text x={labelWidth - 8} y={y + barHeight / 2 + 4} textAnchor="end" fontSize="11" fill="var(--text-secondary)">
              {item.category.replace(/_/g, " ")}
            </text>
            <rect x={labelWidth} y={y} width={barWidth} height={barHeight} rx="4" fill={color} opacity="0.85" />
            <text x={labelWidth + barWidth + 6} y={y + barHeight / 2 + 4} fontSize="11" fontWeight="600" fill="var(--text-primary)">
              {item.count}
            </text>
          </g>
        );
      })}
    </svg>
  );
}

export function TrendLineChart({ data }: { data: JailbreakStats["trend"] }) {
  if (data.length === 0) return null;
  const W = 600;
  const H = 100;
  const padX = 30;
  const padY = 16;
  const maxCount = Math.max(...data.map((point) => point.count), 1);
  const points = data.map((point, index) => ({
    x: padX + (index / Math.max(data.length - 1, 1)) * (W - padX * 2),
    y: padY + (1 - point.count / maxCount) * (H - padY * 2),
    date: point.date,
    count: point.count
  }));
  const line = points.map((point) => `${point.x},${point.y}`).join(" ");
  const area = `${points[0]!.x},${H - padY} ${line} ${points[points.length - 1]!.x},${H - padY}`;

  return (
    <svg width="100%" viewBox={`0 0 ${W} ${H + 20}`} style={{ overflow: "visible" }} role="img" aria-label="Daily jailbreak attempt trend">
      <polygon points={area} fill="var(--gov-danger)" opacity="0.12" />
      <polyline points={line} fill="none" stroke="var(--gov-danger)" strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />
      {points.map((point) => (point.count > 0 ? <circle key={point.date} cx={point.x} cy={point.y} r="3" fill="var(--gov-danger)" /> : null))}
      <line x1={padX} y1={H - padY} x2={W - padX} y2={H - padY} stroke="var(--gov-border)" strokeWidth="1" />
      <text x={padX} y={H + 14} fontSize="10" fill="var(--text-muted)" textAnchor="middle">
        {data[0]!.date.slice(5)}
      </text>
      <text x={W - padX} y={H + 14} fontSize="10" fill="var(--text-muted)" textAnchor="middle">
        {data[data.length - 1]!.date.slice(5)}
      </text>
    </svg>
  );
}
