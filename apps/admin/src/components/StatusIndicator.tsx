/**
 * StatusIndicator Component
 *
 * Displays component operational status with consistent styling
 */

import type { ComponentStatus } from "@federis/contracts";
import { getStatusMetadata } from "@federis/contracts";

interface StatusIndicatorProps {
  status: ComponentStatus;
  size?: "sm" | "md" | "lg";
  showIcon?: boolean;
  showLabel?: boolean;
  showDescription?: boolean;
  className?: string;
}

export function StatusIndicator({
  status,
  size = "md",
  showIcon = true,
  showLabel = true,
  showDescription = false,
  className = "",
}: StatusIndicatorProps) {
  const metadata = getStatusMetadata(status);

  const sizeClasses = {
    sm: "text-xs px-2 py-0.5",
    md: "text-sm px-3 py-1",
    lg: "text-base px-4 py-1.5",
  };

  const colorClasses = {
    gray: "bg-slate-800 text-slate-300 border-slate-700",
    blue: "bg-blue-900/30 text-blue-300 border-blue-700",
    cyan: "bg-cyan-900/30 text-cyan-300 border-cyan-700",
    green: "bg-emerald-900/30 text-emerald-300 border-emerald-700",
    orange: "bg-orange-900/30 text-orange-300 border-orange-700",
    red: "bg-red-900/30 text-red-300 border-red-700",
  };
  const colorClass =
    colorClasses[metadata.color as keyof typeof colorClasses] ?? colorClasses.gray;

  return (
    <div
      className={`inline-flex items-center gap-1.5 rounded border font-medium ${
        sizeClasses[size]
      } ${colorClass} ${className}`}
      title={showDescription ? undefined : metadata.description}
    >
      {showIcon && <span className="leading-none">{metadata.icon}</span>}
      {showLabel && <span>{metadata.label}</span>}
      {showDescription && (
        <span className="text-xs opacity-75">– {metadata.description}</span>
      )}
    </div>
  );
}

/**
 * Status badge for compact display (icon only with tooltip)
 */
export function StatusBadge({
  status,
  className = "",
}: {
  status: ComponentStatus;
  className?: string;
}) {
  return (
    <StatusIndicator
      status={status}
      size="sm"
      showIcon={true}
      showLabel={false}
      className={className}
    />
  );
}

/**
 * Status pill for inline text (label only)
 */
export function StatusPill({
  status,
  className = "",
}: {
  status: ComponentStatus;
  className?: string;
}) {
  return (
    <StatusIndicator
      status={status}
      size="sm"
      showIcon={false}
      showLabel={true}
      className={className}
    />
  );
}

/**
 * Status card for detailed display
 */
export function StatusCard({
  status,
  componentName,
  lastChecked,
  className = "",
}: {
  status: ComponentStatus;
  componentName: string;
  lastChecked?: string | null;
  className?: string;
}) {
  const metadata = getStatusMetadata(status);

  return (
    <div
      className={`rounded-lg border p-4 ${
        metadata.color === "green"
          ? "border-emerald-700 bg-emerald-950/30"
          : metadata.color === "red"
          ? "border-red-700 bg-red-950/30"
          : metadata.color === "orange"
          ? "border-orange-700 bg-orange-950/30"
          : "border-slate-700 bg-slate-800/30"
      } ${className}`}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex-1">
          <div className="mb-1 flex items-center gap-2">
            <span className="text-2xl">{metadata.icon}</span>
            <h4 className="font-semibold text-slate-100">{componentName}</h4>
          </div>
          <p className="text-sm text-slate-400">{metadata.description}</p>
          {lastChecked && (
            <p className="mt-2 text-xs text-slate-500">
              Last checked: {new Date(lastChecked).toLocaleString()}
            </p>
          )}
        </div>
        <StatusIndicator status={status} size="md" showIcon={false} />
      </div>
    </div>
  );
}

/**
 * Status summary for dashboard
 */
export function StatusSummary({
  statuses,
  className = "",
}: {
  statuses: {
    total: number;
    demo: number;
    configured: number;
    connected: number;
    verified: number;
    degraded: number;
    unavailable: number;
  };
  className?: string;
}) {
  return (
    <div
      className={`grid grid-cols-2 gap-3 rounded-lg border border-slate-700 bg-slate-800/30 p-4 md:grid-cols-4 lg:grid-cols-7 ${className}`}
    >
      <div className="text-center">
        <div className="text-2xl font-bold text-slate-100">{statuses.total}</div>
        <div className="text-xs text-slate-400">Total</div>
      </div>
      <div className="text-center">
        <div className="text-2xl font-bold text-emerald-400">
          {statuses.verified}
        </div>
        <div className="text-xs text-slate-400">Verified</div>
      </div>
      <div className="text-center">
        <div className="text-2xl font-bold text-cyan-400">
          {statuses.connected}
        </div>
        <div className="text-xs text-slate-400">Connected</div>
      </div>
      <div className="text-center">
        <div className="text-2xl font-bold text-blue-400">
          {statuses.configured}
        </div>
        <div className="text-xs text-slate-400">Configured</div>
      </div>
      <div className="text-center">
        <div className="text-2xl font-bold text-slate-400">{statuses.demo}</div>
        <div className="text-xs text-slate-400">Demo</div>
      </div>
      <div className="text-center">
        <div className="text-2xl font-bold text-orange-400">
          {statuses.degraded}
        </div>
        <div className="text-xs text-slate-400">Degraded</div>
      </div>
      <div className="text-center">
        <div className="text-2xl font-bold text-red-400">
          {statuses.unavailable}
        </div>
        <div className="text-xs text-slate-400">Unavailable</div>
      </div>
    </div>
  );
}
