import { Play } from "lucide-react";
import { useEffect, useState } from "react";
import { createIngestionJob, deleteIngestionJob, runNextIngestionJob } from "../../lib/api.js";
import { GovernanceModal } from "../GovernanceModal.js";
import { GovButton, GovCard, GovEmpty, GovKeyValueStrip, GovPill, GovSectionHead, type GovTone } from "../governance-ui.js";
import { PersonName } from "../PersonName.js";
import type { IngestionContext } from "./context.js";

/** SUCCEEDED green, RUNNING in progress, FAILED red, QUEUED plain. */
const jobTone = (status: string): GovTone => (status === "SUCCEEDED" ? "success" : status === "RUNNING" ? "info" : status === "FAILED" ? "danger" : "neutral");

export function IngestionQueueSection({ ctx }: { ctx: IngestionContext }) {
  const { showToast, currentActorId, loadData, setError, docSources, ingJobs, setIngJobs, catalogModels } = ctx;

  const [showIngestDocsModal, setShowIngestDocsModal] = useState(false);
  const [selectedSourceId, setSelectedSourceId] = useState("");
  // Which documents inside the chosen directory to actually ingest —
  // defaults to "all of them" (the old behavior) whenever the directory
  // selection changes, but lets the admin uncheck specific files before
  // queueing the job instead of always ingesting the whole directory.

  const [selectedIngestDocIds, setSelectedIngestDocIds] = useState<Set<string>>(new Set());
  useEffect(() => {
    const source = docSources?.sources.find((s) => s.id === selectedSourceId);
    setSelectedIngestDocIds(new Set(source?.documents.map((doc) => doc.id) ?? []));
  }, [selectedSourceId]);

  const [showIngestModelModal, setShowIngestModelModal] = useState(false);
  const [selectedModelId, setSelectedModelId] = useState("");
  const [isQueueingDocIngestion, setIsQueueingDocIngestion] = useState(false);
  const [isQueueingModelCacheIngestion, setIsQueueingModelCacheIngestion] = useState(false);
  const [isRunningWorker, setIsRunningWorker] = useState(false);

  // Runs the next queued job now instead of waiting for the scheduler.
  const handleRunWorker = async () => {
    setIsRunningWorker(true);
    try {
      setError(null);
      const res = await runNextIngestionJob();
      showToast(res.message, "info");
      await loadData(true);
    } catch (failure) {
      const message = failure instanceof Error ? failure.message : "Failed to run the ingestion worker.";
      setError(message);
      showToast(message, "error");
    } finally {
      setIsRunningWorker(false);
    }
  };

  const [dismissingJobId, setDismissingJobId] = useState<string | null>(null);

  const handleDismissIngestionJob = async (jobId: string, summary: string) => {
    if (!window.confirm(`Dismiss "${summary}" from the ingestion queue? This only clears the job record — it does not affect any already-indexed content.`)) {
      return;
    }
    setDismissingJobId(jobId);
    try {
      const updated = await deleteIngestionJob(jobId);
      setIngJobs(updated);
      showToast(`Ingestion job "${summary}" dismissed.`, "success");
    } catch (error) {
      showToast(error instanceof Error ? error.message : "Failed to dismiss ingestion job.", "error");
    } finally {
      setDismissingJobId(null);
    }
  };

  // The files an ingestion job covers, named from its source directory: the whole directory unless the job names documents.
  const jobFileNames = (job: NonNullable<typeof ingJobs>["jobs"][number]): string => {
    if (job.artifactType !== "DOCUMENT_CORPUS") return "";
    const source = docSources?.sources.find((candidate) => candidate.id === job.sourceId);
    if (!source) return "";
    // A legacy single-file source has no per-document records, only the uploaded file's own name.
    if (source.documents.length === 0) return source.contentFileName ?? "";
    const documents = job.documentIds && job.documentIds.length > 0 ? source.documents.filter((doc) => job.documentIds!.includes(doc.id)) : source.documents;
    return documents.map((doc) => doc.fileName).join(", ");
  };

  const jobs = ingJobs?.jobs ?? [];

  return (
    <>
      <GovCard>
        <GovSectionHead
          title="Pipeline ingestion queue"
          description="Jobs currently tracked by the platform's ingestion scheduler."
          actions={
            <>
              <GovButton onClick={() => setShowIngestDocsModal(true)}>+ Ingest docs</GovButton>
              <GovButton onClick={() => setShowIngestModelModal(true)} disabled={isQueueingModelCacheIngestion}>
                + Ingest model
              </GovButton>
              <GovButton tone="info" icon={<Play size={13} aria-hidden="true" />} onClick={() => void handleRunWorker()} disabled={isRunningWorker}>
                {isRunningWorker ? "Running…" : "Run next job"}
              </GovButton>
            </>
          }
        />
        {jobs.length === 0 ? (
          <GovEmpty>No ingestion jobs queued. Ingest a document directory or pull a remote model to seed retrieval.</GovEmpty>
        ) : (
          <div className="gov-job-grid">
            {jobs.map((job) => {
              const files = jobFileNames(job);
              return (
                <div key={job.id} className="gov-job">
                  <div className="gov-job__head">
                    <strong className="gov-job__title">{job.summary}</strong>
                    <GovPill tone={jobTone(job.status)}>{job.status.charAt(0) + job.status.slice(1).toLowerCase()}</GovPill>
                  </div>
                  <GovKeyValueStrip
                    items={[
                      { label: "Type", value: job.artifactType.replace(/_/g, " ").toLowerCase().replace(/^./, (c) => c.toUpperCase()) },
                      { label: "Requested by", value: <PersonName id={job.requestedBy} /> }
                    ]}
                  />
                  {files && (
                    <div className="gov-job__files" title={files}>
                      {files}
                    </div>
                  )}
                  <div className="gov-job__actions">
                    <GovButton tone="danger" disabled={dismissingJobId === job.id} onClick={() => void handleDismissIngestionJob(job.id, job.summary)}>
                      {dismissingJobId === job.id ? "Dismissing…" : "Dismiss"}
                    </GovButton>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </GovCard>

      {showIngestDocsModal && (
        <GovernanceModal title="Queue Document Ingestion" onClose={() => setShowIngestDocsModal(false)}>
            <p className="panel__subtitle">Select a directory, then choose which of its documents to index into the retrieval provider — you don't have to ingest every file in the directory at once.</p>

            <form onSubmit={async (e) => {
              e.preventDefault();
              if (!selectedSourceId) {
                showToast("Please select a document source.", "error");
                return;
              }
              const source = docSources?.sources.find(s => s.id === selectedSourceId);
              if (!source) return;
              if (source.documents.length > 0 && selectedIngestDocIds.size === 0) {
                showToast("Select at least one document to ingest.", "error");
                return;
              }
              const isPartialSelection =
                source.documents.length > 0 && selectedIngestDocIds.size < source.documents.length;
              const selectedFileNames = source.documents
                .filter((doc) => selectedIngestDocIds.has(doc.id))
                .map((doc) => doc.fileName);
              const fileNameSummary =
                selectedFileNames.length <= 3
                  ? selectedFileNames.join(", ")
                  : `${selectedFileNames.slice(0, 3).join(", ")} and ${selectedFileNames.length - 3} more`;
              setIsQueueingDocIngestion(true);
              try {
                await createIngestionJob({
                  artifactType: "DOCUMENT_CORPUS",
                  requestedBy: currentActorId,
                  summary: isPartialSelection
                    ? `Ingest document corpus: ${source.title} — ${fileNameSummary}`
                    : `Ingest document corpus: ${source.title}`,
                  targetRegion: "IN",
                  sourceId: selectedSourceId,
                  ...(isPartialSelection ? { documentIds: Array.from(selectedIngestDocIds) } : {}),
                  notes: ["Queued via admin console."]
                });
                showToast(
                  isPartialSelection
                    ? `Document Ingestion job successfully queued for ${selectedIngestDocIds.size} of ${source.documents.length} document(s)!`
                    : "Document Ingestion job successfully queued!",
                  "success"
                );
                setShowIngestDocsModal(false);
                setSelectedSourceId("");
                await loadData(true);
              } catch (err: unknown) {
                showToast(err instanceof Error ? err.message : "Failed to queue ingestion job.", "error");
              } finally {
                setIsQueueingDocIngestion(false);
              }
            }}>
              <div className="form-group">
                <label className="form-label">Document Source</label>
                <select
                  className="form-select"
                  value={selectedSourceId}
                  onChange={(e) => setSelectedSourceId(e.target.value)}
                >
                  <option value="">Select a registered source...</option>
                  {docSources?.sources.map(s => (
                    <option key={s.id} value={s.id}>
                      {s.title} ({s.department || "Global"}) — {s.documents.length} document{s.documents.length === 1 ? "" : "s"}
                    </option>
                  ))}
                </select>
              </div>

              {selectedSourceId && (() => {
                const selected = docSources?.sources.find((s) => s.id === selectedSourceId);
                if (!selected) return null;
                if (selected.documents.length === 0) {
                  return (
                    <p style={{ fontSize: "0.78rem", color: "var(--text-muted)", marginTop: "-4px" }}>
                      This directory has no documents yet — nothing would be indexed. Add documents to it first.
                    </p>
                  );
                }
                return (
                  <div style={{ marginTop: "-4px", marginBottom: "12px", border: "1px solid var(--border)", borderRadius: "6px", background: "var(--bg-secondary)", padding: "10px" }}>
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: "8px" }}>
                      <p style={{ fontSize: "0.7rem", fontWeight: "bold", margin: 0, textTransform: "uppercase", color: "var(--text-muted)" }}>
                        Documents to ingest ({selectedIngestDocIds.size}/{selected.documents.length} selected)
                      </p>
                      <div style={{ display: "flex", gap: "10px" }}>
                        <button
                          type="button"
                          style={{ background: "none", border: "none", padding: 0, fontSize: "0.72rem", fontWeight: 700, color: "var(--accent-cyan)", cursor: "pointer" }}
                          onClick={() => setSelectedIngestDocIds(new Set(selected.documents.map((doc) => doc.id)))}
                        >
                          Select all
                        </button>
                        <button
                          type="button"
                          style={{ background: "none", border: "none", padding: 0, fontSize: "0.72rem", fontWeight: 700, color: "var(--text-secondary)", cursor: "pointer" }}
                          onClick={() => setSelectedIngestDocIds(new Set())}
                        >
                          Select none
                        </button>
                      </div>
                    </div>
                    <div style={{ display: "flex", flexDirection: "column", gap: "6px", maxHeight: "150px", overflowY: "auto" }}>
                      {selected.documents.map((doc) => {
                        const checked = selectedIngestDocIds.has(doc.id);
                        return (
                          <label key={doc.id} style={{ display: "flex", alignItems: "center", gap: "8px", justifyContent: "space-between", fontSize: "0.78rem", background: "var(--bg-tertiary)", padding: "6px 10px", borderRadius: "4px", cursor: "pointer" }}>
                            <span style={{ display: "flex", alignItems: "center", gap: "8px", flex: 1, minWidth: 0 }}>
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={(e) => {
                                  setSelectedIngestDocIds((current) => {
                                    const next = new Set(current);
                                    if (e.target.checked) next.add(doc.id);
                                    else next.delete(doc.id);
                                    return next;
                                  });
                                }}
                              />
                              <span style={{ whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", color: "var(--text-primary)", textAlign: "left" }}>
                                {doc.fileName}
                              </span>
                            </span>
                            <span className="badge badge--neutral" style={{ fontSize: "0.65rem" }}>
                              {doc.origin === "upload" ? "Upload" : doc.origin.replace("remote:", "")}
                            </span>
                          </label>
                        );
                      })}
                    </div>
                  </div>
                );
              })()}

              <button
                type="submit"
                className="btn btn--primary gov-submit"
                disabled={
                  isQueueingDocIngestion ||
                  !selectedSourceId ||
                  ((docSources?.sources.find((s) => s.id === selectedSourceId)?.documents.length ?? 0) > 0 &&
                    selectedIngestDocIds.size === 0)
                }
              >
                {isQueueingDocIngestion ? (
                  <span style={{ display: "inline-flex", alignItems: "center", gap: "6px", justifyContent: "center" }}>
                    <span style={{ width: "12px", height: "12px", border: "2px solid rgba(255,255,255,0.4)", borderTopColor: "#fff", borderRadius: "50%", animation: "spin 0.8s linear infinite", display: "inline-block" }} />
                    Queueing Ingestion Job...
                  </span>
                ) : (
                  "Queue Ingestion Job"
                )}
              </button>
            </form>
        </GovernanceModal>
      )}

      {showIngestModelModal && (
        <GovernanceModal title="Queue Model Cache Ingestion" onClose={() => setShowIngestModelModal(false)}>
            <p className="panel__subtitle">Select a catalog model to pull and preload into the vLLM runtime cache.</p>

            <form onSubmit={async (e) => {
              e.preventDefault();
              if (!selectedModelId) {
                showToast("Please select a model.", "error");
                return;
              }
              const model = catalogModels.find(m => m.id === selectedModelId);
              if (!model) return;
              setIsQueueingModelCacheIngestion(true);
              try {
                await createIngestionJob({
                  artifactType: "MODEL_CACHE",
                  requestedBy: currentActorId,
                  summary: `Preload vLLM model cache for ${model.displayName}`,
                  targetRegion: "IN",
                  notes: [`Provider model ID: ${model.providerModelId}`]
                });
                showToast("Model cache prefetch job successfully queued!", "success");
                setShowIngestModelModal(false);
                setSelectedModelId("");
                await loadData(true);
              } catch (err: unknown) {
                showToast(err instanceof Error ? err.message : "Failed to queue cache job.", "error");
              } finally {
                setIsQueueingModelCacheIngestion(false);
              }
            }}>
              <div className="form-group">
                <label className="form-label">Model Target</label>
                <select
                  className="form-select"
                  value={selectedModelId}
                  onChange={(e) => setSelectedModelId(e.target.value)}
                >
                  <option value="">Select a catalog model...</option>
                  {catalogModels.map(m => (
                    <option key={m.id} value={m.id}>{m.displayName} ({m.id})</option>
                  ))}
                </select>
              </div>

              <button
                type="submit"
                className="btn btn--primary gov-submit"
                disabled={isQueueingModelCacheIngestion || !selectedModelId}
              >
                {isQueueingModelCacheIngestion ? (
                  <span style={{ display: "inline-flex", alignItems: "center", gap: "6px", justifyContent: "center" }}>
                    <span style={{ width: "12px", height: "12px", border: "2px solid rgba(255,255,255,0.4)", borderTopColor: "#fff", borderRadius: "50%", animation: "spin 0.8s linear infinite", display: "inline-block" }} />
                    Queueing Cache Job...
                  </span>
                ) : (
                  "Queue Cache Job"
                )}
              </button>
            </form>
        </GovernanceModal>
      )}
    </>
  );
}
