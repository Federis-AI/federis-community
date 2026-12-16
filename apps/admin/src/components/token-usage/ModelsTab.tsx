import { Server, Zap } from "lucide-react";
import { useState } from "react";

import { RUNTIME_TONE, fmt, pct, usageTone, type ModelGpuRow } from "../../lib/token-usage.js";
import { GovButton, GovCard, GovEmpty, GovNotice, GovSectionHead, GovTable } from "../governance-ui.js";
import { TableSkeleton } from "../LoadingSkeleton.js";
import { ModelStatusPill, RuntimePill } from "./widgets.js";

// What each model produced over the period, where it runs, and what it costs.

type Sort = "tokensProduced" | "requests" | "costPerKTokens";
const SORTS: ReadonlyArray<{ id: Sort; label: string }> = [
  { id: "tokensProduced", label: "Tokens" },
  { id: "requests", label: "Requests" },
  { id: "costPerKTokens", label: "Cost/1K" }
];

export function ModelsTab({ models, loading, error, periodLabel, onRetry }: { models: ModelGpuRow[]; loading: boolean; error: string | undefined; periodLabel: string; onRetry: () => void }) {
  const [sort, setSort] = useState<Sort>("tokensProduced");
  const byTokens = [...models].sort((a, b) => b.tokensProduced - a.tokensProduced);
  const maxTokens = byTokens[0]?.tokensProduced ?? 0;
  const ordered = [...models].sort((a, b) => (b[sort] ?? -1) - (a[sort] ?? -1));

  return (
    <>
      {error && (
        <GovNotice tone="danger" action={<GovButton onClick={onRetry}>Retry</GovButton>}>
          Could not load per-model usage data: {error}
        </GovNotice>
      )}
      {!error && !loading && models.length === 0 && <GovEmpty>No models have recorded any usage in this period.</GovEmpty>}

      {models.length > 0 && (
        <GovCard>
          <GovSectionHead title={<span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}><Zap size={18} aria-hidden="true" /> Tokens Produced per Model <span className="gov-meta" style={{ margin: 0 }}>({periodLabel})</span></span>} />
          <div style={{ display: "flex", flexDirection: "column", gap: 14, fontSize: 13.5 }}>
            {byTokens.map((model) => (
              <div key={model.modelId}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, marginBottom: 5, flexWrap: "wrap" }}>
                  <span style={{ display: "inline-flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                    <strong>{model.displayName}</strong>
                    <RuntimePill runtime={model.runtime} />
                    <ModelStatusPill status={model.status} />
                  </span>
                  <span className="gov-mono"><strong>{fmt(model.tokensProduced)}</strong></span>
                </div>
                <div className="gov-meter">
                  <span data-tone={RUNTIME_TONE[model.runtime]} style={{ width: `${maxTokens > 0 ? Math.round((model.tokensProduced / maxTokens) * 100) : 0}%` }} />
                </div>
              </div>
            ))}
          </div>
        </GovCard>
      )}

      <GovCard style={{ marginTop: 14 }}>
        <GovSectionHead
          title={<span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}><Server size={18} aria-hidden="true" /> All Provisioned Models</span>}
          actions={
            <span style={{ display: "inline-flex", gap: 6 }}>
              {SORTS.map((entry) => (
                <GovButton key={entry.id} tone={sort === entry.id ? "info" : "neutral"} aria-pressed={sort === entry.id} onClick={() => setSort(entry.id)}>
                  {entry.label}
                </GovButton>
              ))}
            </span>
          }
        />
        <GovTable minWidth={900}>
          <thead>
            <tr>
              <th>Model</th>
              <th>Runtime</th>
              <th>GPU</th>
              <th>VRAM</th>
              <th>Output tokens</th>
              <th>Requests</th>
              <th>Avg latency</th>
              <th>Cost / 1K tokens</th>
              <th>Status</th>
            </tr>
          </thead>
          <tbody>
            {loading && models.length === 0 ? (
              <TableSkeleton rows={3} columns={9} label="Loading models" />
            ) : (
              ordered.map((model) => {
                // On a GPU when GPU Scheduling places it there.
                const onGpu = model.runtime !== "external_api" && model.gpuCount !== undefined;
                const vram = onGpu && model.vramTotalGB ? pct(model.vramUsedGB ?? 0, model.vramTotalGB) : 0;
                return (
                  <tr key={model.modelId} className="gov-request-row">
                    <td>
                      <strong>{model.displayName}</strong>
                      <div className="gov-meta gov-mono" style={{ margin: 0, fontSize: 11 }}>{model.modelId}</div>
                    </td>
                    <td><RuntimePill runtime={model.runtime} /></td>
                    <td style={{ fontSize: 12 }}>{onGpu ? <>{model.gpuType ?? "GPU"} <span className="gov-mono gov-meta" style={{ margin: 0 }}>×{model.gpuCount}</span></> : "—"}</td>
                    <td>
                      {onGpu && model.vramTotalGB ? (
                        <>
                          <strong style={{ color: `var(--gov-${usageTone(vram)})` }}>{vram}%</strong> <span className="gov-meta" style={{ margin: 0 }}>{(model.vramUsedGB ?? 0).toFixed(1)}/{model.vramTotalGB.toFixed(1)} GB</span>
                        </>
                      ) : (
                        "—"
                      )}
                    </td>
                    <td className="gov-mono"><strong>{fmt(model.tokensProduced)}</strong></td>
                    <td className="gov-mono">{model.requests.toLocaleString()}</td>
                    <td className="gov-mono">{model.avgLatencyMs !== undefined ? `${Math.round(model.avgLatencyMs)}ms` : "—"}</td>
                    <td className="gov-mono">{model.costPerKTokens !== undefined ? `₹${model.costPerKTokens.toFixed(2)}` : "—"}</td>
                    <td><ModelStatusPill status={model.status} /></td>
                  </tr>
                );
              })
            )}
          </tbody>
        </GovTable>
      </GovCard>
    </>
  );
}
