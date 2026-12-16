import { useEffect, useState } from "react";
import { createPortal } from "react-dom";

import type { DiscoverCapabilitiesResult } from "../lib/api.js";

// One readable line for what discovery found (task, inputs, outputs), with
// the evidence behind it in a modal for anyone auditing how it was decided. The evidence strings come from
// POST /api/admin/models/discover-capabilities as
// "<capability>=<STATUS> (<source>, <confidence>): <reason>".

type Modality = "text" | "image" | "video" | "audio";

const TASK_LABEL: Record<"generate" | "embed", string> = {
  generate: "Text generation (chat)",
  embed: "Text embedding"
};

const SOURCE_LABEL: Record<string, string> = {
  hf_config: "model config",
  hf_processor: "processor config",
  hf_metadata: "Hub metadata",
  architecture_registry: "known architecture",
  heuristic: "name pattern",
  provider_metadata: "runtime metadata",
  runtime_probe: "live probe",
  declared: "declared"
};

const CAPABILITY_LABEL = (capability: string): string => {
  const [subject, direction] = capability.split("_");
  if (subject === "task") return `Task: ${direction}`;
  return `${subject ? subject[0]!.toUpperCase() + subject.slice(1) : capability} ${direction ?? ""}`.trim();
};

type Evidence = { capability: string; status: string; source: string; confidence: string; reason: string };

const parseEvidence = (line: string): Evidence | undefined => {
  const match = /^(\w+)=(\w+) \(([^,]+), (\w+)\): (.*)$/su.exec(line);
  if (!match) return undefined;
  return { capability: match[1]!, status: match[2]!, source: match[3]!, confidence: match[4]!, reason: match[5]! };
};

const list = (modalities: Modality[]): string => (modalities.length > 0 ? modalities.join(", ") : "none confirmed");

export const CapabilityDiscoverySummary = ({
  result,
  hint,
  sourceLabel = "Hugging Face"
}: {
  result: Pick<DiscoverCapabilitiesResult, "resolvedTask" | "inputModalities" | "outputModalities" | "evidenceSummary" | "license" | "contextLength">;
  hint?: string | undefined;
  /** Where it was read from, e.g. "Hugging Face", "Ollama". */
  sourceLabel?: string;
}) => {
  const evidence = result.evidenceSummary.map((line) => ({ line, parsed: parseEvidence(line) }));
  const [showEvidence, setShowEvidence] = useState(false);
  const parts = [
    result.resolvedTask ? TASK_LABEL[result.resolvedTask] : undefined,
    `Input: ${list(result.inputModalities)}`,
    `Output: ${list(result.outputModalities)}`,
    result.license ? `License: ${result.license}` : undefined,
    result.contextLength ? `Context: ${result.contextLength.toLocaleString("en-US")} tokens` : undefined
  ].filter(Boolean);
  return (
    <div style={{ marginTop: "6px", fontSize: "12px", lineHeight: 1.5 }}>
      <div style={{ color: "var(--text-success, #4ade80)" }}>
        Detected from {sourceLabel}: {parts.join(" · ")}
      </div>
      {hint && <div style={{ color: "var(--text-secondary, #94a3b8)" }}>{hint}</div>}
      {evidence.length > 0 && (
        <button
          type="button"
          className="btn btn--secondary btn--sm"
          style={{ marginTop: "4px", padding: "2px 10px", fontSize: "12px" }}
          onClick={() => setShowEvidence(true)}
        >
          See evidence ({evidence.length})
        </button>
      )}
      {showEvidence && (
        <EvidenceModal
          title={`Discovery evidence — ${sourceLabel}`}
          summary={`Detected: ${parts.join(" · ")}`}
          evidence={evidence}
          onClose={() => setShowEvidence(false)}
        />
      )}
    </div>
  );
};

// The evidence one capability call found: a table of parsed items
// (capability, verdict, source, confidence, reason); lines that aren't in
// that shape (Ollama's) are listed as they are. Rendered on <body> — the
// summary sits inside the deploy form.
const EvidenceModal = ({
  title,
  summary,
  evidence,
  onClose
}: {
  title: string;
  summary: string;
  evidence: Array<{ line: string; parsed: Evidence | undefined }>;
  onClose: () => void;
}) => {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  const parsed = evidence.flatMap(({ parsed: item }) => (item ? [item] : []));
  const plain = evidence.filter(({ parsed: item }) => !item).map(({ line }) => line);
  const cell = { padding: "8px 10px", borderBottom: "1px solid var(--glass-border)", verticalAlign: "top" as const, textAlign: "left" as const };
  return createPortal(
    // Above any dialog it was opened from (the deploy dialog is a modal-overlay too).
    <div className="modal-overlay" style={{ zIndex: 20000 }} onClick={onClose}>
      <div
        className="modal-content"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        style={{ maxWidth: "860px" }}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="modal-header">
          <h2 className="panel__title" style={{ margin: 0 }}>{title}</h2>
          <button type="button" className="btn btn--secondary btn--sm" onClick={onClose} aria-label="Close evidence">
            X
          </button>
        </div>
        <p className="panel__subtitle" style={{ marginTop: 0 }}>{summary}</p>
        {parsed.length > 0 && (
          <div style={{ overflowX: "auto" }}>
            <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "13px" }}>
              <thead>
                <tr>
                  {["Capability", "Verdict", "Source", "Confidence", "Why"].map((heading) => (
                    <th key={heading} style={{ ...cell, color: "var(--text-muted)", fontSize: "11px", textTransform: "uppercase", letterSpacing: "0.5px" }}>
                      {heading}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {parsed.map((item, index) => (
                  <tr key={index}>
                    <td style={{ ...cell, whiteSpace: "nowrap", fontWeight: 600 }}>{CAPABILITY_LABEL(item.capability)}</td>
                    <td style={cell}>
                      <span className={`badge ${item.status === "SUPPORTED" ? "badge--success" : "badge--danger"}`}>
                        {item.status === "SUPPORTED" ? "Supported" : "Not supported"}
                      </span>
                    </td>
                    <td style={{ ...cell, whiteSpace: "nowrap" }}>{SOURCE_LABEL[item.source] ?? item.source}</td>
                    <td style={{ ...cell, whiteSpace: "nowrap" }}>{item.confidence.toLowerCase()}</td>
                    <td style={{ ...cell, color: "var(--text-secondary)" }}>{item.reason}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {plain.length > 0 && (
          <ul style={{ margin: parsed.length > 0 ? "14px 0 0" : 0, paddingLeft: "18px", fontSize: "13px", lineHeight: 1.6 }}>
            {plain.map((line, index) => (
              <li key={index}>{line}</li>
            ))}
          </ul>
        )}
      </div>
    </div>,
    document.body
  );
};
