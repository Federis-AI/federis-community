import { useCallback, useEffect, useMemo, useState } from "react";

import {
  fetchGpuScheduling,
  scaleGpuModel,
  setGpuNodeMode,
  type GpuSchedulingMode,
  type GpuSchedulingNode,
  type GpuSchedulingResident
} from "../lib/api.js";
import { Skeleton } from "./LoadingSkeleton.js";
import { SectionHelp } from "./Tooltip.js";

// Inference Providers → GPU Scheduling. Each GPU node runs either SHARED
// (the admin chooses which models run together; their GPU memory must fit
// the card) or EXCLUSIVE (one model at a time with the whole GPU; loading
// another unloads the current one, and a chat request for an unloaded
// model loads it on demand).

const MODE_LABEL: Record<GpuSchedulingMode, string> = { SHARED: "Shared", EXCLUSIVE: "Exclusive" };
const MODE_HELP: Record<GpuSchedulingMode, string> = {
  SHARED: "Several models run on this GPU at once. Choose which; together they must fit its memory.",
  EXCLUSIVE: "One model at a time gets the whole GPU. Loading another unloads the current one; a request for an unloaded model loads it (it takes as long as the model's load)."
};

const gib = (value: number) => `${value.toFixed(1)} GiB`;
const modelName = (resident: GpuSchedulingResident) => resident.modelId ?? resident.deployment;

const StateBadge = ({ resident }: { resident: GpuSchedulingResident }) => {
  if (resident.state === "LOADED") return <span className="badge badge--success">Loaded</span>;
  if (resident.state === "LOADING") {
    return <span className="badge badge--warning">Loading{resident.etaSeconds !== undefined ? ` · ~${resident.etaSeconds}s` : ""}</span>;
  }
  return <span className="badge badge--info">Stopped</span>;
};

const MemoryBar = ({ used, total }: { used: number; total: number }) => {
  const pct = Math.min(100, (used / total) * 100);
  const color = used > total ? "var(--accent-rose, #f43f5e)" : pct > 85 ? "var(--accent-orange)" : "var(--accent-emerald)";
  return (
    <div style={{ display: "flex", alignItems: "center", gap: "10px", minWidth: "240px" }}>
      {/* The track is the GPU's total memory (a very light gray); the fill is what's in use. */}
      <div
        role="meter"
        aria-label="GPU memory in use"
        aria-valuemin={0}
        aria-valuemax={total}
        aria-valuenow={Math.min(used, total)}
        style={{ flex: 1, height: "8px", background: "var(--bg-tertiary)", border: "1px solid var(--glass-border)", borderRadius: "4px", overflow: "hidden" }}
      >
        <div style={{ width: `${pct}%`, height: "100%", background: color, borderRadius: "4px", transition: "width 0.3s" }} />
      </div>
      <span style={{ fontSize: "12px", color: "var(--text-secondary)", whiteSpace: "nowrap" }}>
        {gib(used)} / {gib(total)}
      </span>
    </div>
  );
};

// Read-only: what the scheduler counts each model at — reserved by its
// runtime, measured while it runs, or estimated from its weights at deploy.
// No manual override (it couldn't change what the model really uses, only
// weaken the fit check).
const BudgetCell = ({ resident }: { resident: GpuSchedulingResident }) => {
  if (resident.budgetSource === "unknown" || resident.gpuMemoryGiB === undefined) {
    return <span style={{ color: "var(--accent-orange)" }} title="Counted as the whole GPU until measured">Unknown</span>;
  }
  return (
    <span title={resident.budgetSource === "runtime" ? "Reserved or measured by the model's runtime" : "Estimated from the model at deploy"}>
      {gib(resident.gpuMemoryGiB)}
    </span>
  );
};

type PendingMode = { mode: GpuSchedulingMode; keepLoaded: string | undefined; runModels: string[] };

const NodeCard = ({ node, onChanged }: { node: GpuSchedulingNode; onChanged: (message?: string) => void }) => {
  const [pending, setPending] = useState<PendingMode | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const card = node.gpuMemoryGiB;

  const run = async (key: string, action: () => Promise<string | undefined | void>) => {
    setBusy(key);
    setError(null);
    try {
      const message = await action();
      onChanged(message ?? undefined);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "The change could not be made.");
    } finally {
      setBusy(null);
    }
  };

  const startModeChange = (mode: GpuSchedulingMode) => {
    if (mode === node.mode) return setPending(null);
    const running = node.residents.filter((resident) => resident.state !== "UNLOADED");
    setPending({
      mode,
      keepLoaded: (running.find((resident) => resident.state === "LOADED") ?? running[0] ?? node.residents[0])?.deployment,
      runModels: running.map((resident) => resident.deployment)
    });
  };

  const pendingSharedGiB = useMemo(
    () =>
      pending?.mode === "SHARED"
        ? node.residents.filter((resident) => pending.runModels.includes(resident.deployment)).reduce((sum, resident) => sum + resident.countedGiB, 0)
        : 0,
    [pending, node.residents]
  );
  const pendingOverCard = pending?.mode === "SHARED" && card !== null && pendingSharedGiB > card;

  return (
    <div className="panel" style={{ marginBottom: "20px" }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "16px", flexWrap: "wrap" }}>
        <div>
          <h3 className="panel__title" style={{ marginBottom: "4px", fontFamily: "monospace" }}>{node.nodeName}</h3>
          <p className="panel__subtitle" style={{ marginBottom: 0 }}>
            {node.product.replaceAll("-", " ")}
            {card !== null ? ` · ${gib(card)} GPU memory` : " · GPU memory not reported"}
          </p>
        </div>
        <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: "8px" }}>
          <div className="sub-tabs-container" role="radiogroup" aria-label={`Scheduling mode for ${node.nodeName}`} style={{ margin: 0 }}>
            {(["SHARED", "EXCLUSIVE"] as const).map((mode) => (
              <button
                key={mode}
                type="button"
                role="radio"
                aria-checked={(pending?.mode ?? node.mode) === mode}
                className={`sub-tab-btn ${(pending?.mode ?? node.mode) === mode ? "active" : ""}`}
                onClick={() => startModeChange(mode)}
                title={MODE_HELP[mode]}
              >
                {MODE_LABEL[mode]}
              </button>
            ))}
          </div>
          <span style={{ fontSize: "11px", color: "var(--text-muted)" }}>
            {node.modeSource === "default" ? "Platform default (Git config)" : "Set by an administrator"}
          </span>
        </div>
      </div>

      <p style={{ fontSize: "13px", color: "var(--text-secondary)", margin: "12px 0" }}>{MODE_HELP[pending?.mode ?? node.mode]}</p>

      {pending && (
        <div style={{ border: "1px solid var(--glass-border)", borderRadius: "8px", padding: "14px", marginBottom: "14px", background: "var(--surface-nested)" }}>
          {pending.mode === "EXCLUSIVE" ? (
            <label style={{ display: "flex", gap: "10px", alignItems: "center", fontSize: "13px" }}>
              Keep loaded
              <select
                className="form-input"
                style={{ width: "auto" }}
                value={pending.keepLoaded ?? ""}
                onChange={(event) => setPending({ ...pending, keepLoaded: event.target.value })}
              >
                {node.residents.map((resident) => (
                  <option key={resident.deployment} value={resident.deployment}>{modelName(resident)}</option>
                ))}
              </select>
              <span style={{ color: "var(--text-muted)" }}>the others are unloaded</span>
            </label>
          ) : (
            <div>
              <div style={{ fontSize: "13px", marginBottom: "8px" }}>Models to run together</div>
              {node.residents.map((resident) => (
                <label key={resident.deployment} style={{ display: "flex", gap: "8px", alignItems: "center", fontSize: "13px", padding: "3px 0" }}>
                  <input
                    type="checkbox"
                    checked={pending.runModels.includes(resident.deployment)}
                    onChange={(event) =>
                      setPending({
                        ...pending,
                        runModels: event.target.checked
                          ? [...pending.runModels, resident.deployment]
                          : pending.runModels.filter((deployment) => deployment !== resident.deployment)
                      })
                    }
                  />
                  {modelName(resident)}
                  <span style={{ color: "var(--text-muted)" }}>{gib(resident.countedGiB)}</span>
                </label>
              ))}
              {card !== null && (
                <div style={{ marginTop: "10px" }}>
                  <MemoryBar used={pendingSharedGiB} total={card} />
                  {pendingOverCard && (
                    <div style={{ color: "var(--accent-rose, #f43f5e)", fontSize: "12px", marginTop: "6px" }}>
                      These don't fit together — deselect a model.
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
          <div style={{ display: "flex", gap: "8px", marginTop: "12px" }}>
            <button
              type="button"
              className="btn btn--primary"
              disabled={busy !== null || pendingOverCard}
              onClick={() =>
                void run("mode", async () => {
                  const result = await setGpuNodeMode(node.nodeName, {
                    mode: pending.mode,
                    ...(pending.mode === "EXCLUSIVE" && pending.keepLoaded ? { keepLoaded: pending.keepLoaded } : {}),
                    ...(pending.mode === "SHARED" ? { runModels: pending.runModels } : {})
                  });
                  setPending(null);
                  return result.warning;
                })
              }
            >
              {busy === "mode" ? "Applying…" : `Switch to ${MODE_LABEL[pending.mode].toLowerCase()}`}
            </button>
            <button type="button" className="btn btn--secondary" onClick={() => setPending(null)}>Cancel</button>
          </div>
        </div>
      )}

      {node.mode === "SHARED" && card !== null && !pending && (
        <div style={{ marginBottom: "12px" }}>
          <div style={{ fontSize: "11px", color: "var(--text-muted)", textTransform: "uppercase", letterSpacing: "0.5px", marginBottom: "6px" }}>
            GPU memory in use by running models
          </div>
          <MemoryBar used={node.runningGiB} total={card} />
        </div>
      )}

      {error && <div className="badge badge--danger" style={{ display: "block", padding: "10px", marginBottom: "12px", whiteSpace: "normal" }}>{error}</div>}

      {node.residents.length === 0 ? (
        <p style={{ fontSize: "13px", color: "var(--text-muted)" }}>No models are deployed on this GPU.</p>
      ) : (
        <div style={{ overflowX: "auto" }}>
          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "13px" }}>
            <thead>
              <tr style={{ borderBottom: "1px solid var(--glass-border)" }}>
                {["Model", "State", "GPU memory", "Last load", ""].map((heading) => (
                  <th key={heading} style={{ padding: "10px 8px", textAlign: "left", color: "var(--text-muted)", fontWeight: 600, fontSize: "11px", textTransform: "uppercase", letterSpacing: "0.5px" }}>
                    {heading}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {node.residents.map((resident) => {
                const running = resident.state !== "UNLOADED";
                const [startLabel, stopLabel] = node.mode === "EXCLUSIVE" ? ["Load", "Unload"] : ["Run", "Stop"];
                return (
                  <tr key={resident.deployment} style={{ borderBottom: "1px solid var(--glass-border)" }}>
                    <td style={{ padding: "10px 8px" }}>
                      <div style={{ color: "var(--text-primary)" }}>{modelName(resident)}</div>
                      <div style={{ color: "var(--text-muted)", fontSize: "11px", fontFamily: "monospace" }}>{resident.deployment}</div>
                    </td>
                    <td style={{ padding: "10px 8px" }}><StateBadge resident={resident} /></td>
                    <td style={{ padding: "10px 8px" }}>
                      <BudgetCell resident={resident} />
                    </td>
                    <td style={{ padding: "10px 8px", color: "var(--text-secondary)" }}>
                      {resident.lastLoadSeconds !== undefined ? `${resident.lastLoadSeconds}s` : "—"}
                    </td>
                    <td style={{ padding: "10px 8px", textAlign: "right" }}>
                      <button
                        type="button"
                        className={`btn ${running ? "btn--secondary" : "btn--primary"}`}
                        disabled={busy !== null}
                        title={
                          node.mode === "EXCLUSIVE" && !running
                            ? "Unloads the model that's loaded now, then loads this one"
                            : undefined
                        }
                        onClick={() =>
                          void run(`scale:${resident.deployment}`, () => scaleGpuModel(resident.deployment, running ? 0 : 1).then(() => undefined))
                        }
                      >
                        {busy === `scale:${resident.deployment}` ? "…" : running ? stopLabel : startLabel}
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
};

// Kept for the page's lifetime: reopening the tab shows the last data at
// once; it's fetched on the first visit after a page load, on Refresh,
// after an admin action, and while a model is loading.
let cachedNodes: GpuSchedulingNode[] | null = null;

export const GpuSchedulingPanel = () => {
  const [nodes, setNodes] = useState<GpuSchedulingNode[] | null>(cachedNodes);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const load = useCallback(async () => {
    setRefreshing(true);
    try {
      cachedNodes = (await fetchGpuScheduling()).nodes;
      setNodes(cachedNodes);
      setError(null);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "GPU scheduling could not be loaded.");
    } finally {
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    if (cachedNodes === null) void load();
  }, [load]);

  // While a model loads or unloads, follow it until it settles.
  const settling = nodes?.some((node) => node.residents.some((resident) => resident.state === "LOADING")) ?? false;
  useEffect(() => {
    if (!settling) return;
    const timer = setInterval(() => void load(), 5_000);
    return () => clearInterval(timer);
  }, [settling, load]);

  return (
    <div>
      <div className="panel" style={{ marginBottom: "20px", display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "16px" }}>
        <div>
          <h2 className="panel__title" style={{ marginBottom: "2px" }}>
            <SectionHelp
              title="GPU Scheduling"
              tooltip="How each GPU runs its models. Shared: several at once, as chosen here, within the GPU's memory. Exclusive: one model at a time with the whole GPU, switched here or on demand. Every change is recorded in the audit ledger."
            />
          </h2>
          <p className="panel__subtitle" style={{ marginBottom: 0 }}>Run several models per GPU, or one at a time with the whole GPU.</p>
        </div>
        <button type="button" className="btn btn--secondary" onClick={() => void load()} disabled={refreshing}>
          {refreshing ? "Refreshing…" : "Refresh"}
        </button>
      </div>

      {notice && (
        <div className="badge badge--warning" style={{ display: "block", padding: "12px", marginBottom: "16px", whiteSpace: "normal" }}>
          {notice}
          <button type="button" className="btn btn--secondary" style={{ marginLeft: "12px", padding: "2px 8px" }} onClick={() => setNotice(null)}>Dismiss</button>
        </div>
      )}
      {error && <div className="badge badge--danger" style={{ display: "block", padding: "12px", marginBottom: "16px", whiteSpace: "normal" }}>{error}</div>}

      {nodes === null && !error ? (
        <div className="panel skeleton-card" style={{ marginBottom: "20px" }} aria-busy="true" aria-label="Loading GPUs">
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "16px", flexWrap: "wrap" }}>
            <div>
              <h3 className="panel__title" style={{ marginBottom: "4px" }}><Skeleton width="12em" /></h3>
              <p className="panel__subtitle" style={{ marginBottom: 0 }}><Skeleton width="16em" /></p>
            </div>
            <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: "8px" }}>
              <Skeleton width="13em" height="2.2em" radius="8px" />
              <span style={{ fontSize: "11px" }}><Skeleton width="12em" /></span>
            </div>
          </div>
          <p style={{ fontSize: "13px", margin: "12px 0" }}><Skeleton width="70%" /></p>
          <Skeleton width="100%" height="8px" style={{ display: "block" }} />
        </div>
      ) : nodes?.length === 0 ? (
        <div className="panel"><p style={{ color: "var(--text-muted)", margin: 0 }}>No GPU nodes found in this cluster.</p></div>
      ) : (
        nodes?.map((node) => (
          <NodeCard
            key={node.nodeName}
            node={node}
            onChanged={(message) => {
              if (message) setNotice(message);
              void load();
            }}
          />
        ))
      )}
    </div>
  );
};
