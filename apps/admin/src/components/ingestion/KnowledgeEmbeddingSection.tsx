import { useEffect, useState } from "react";
import type { KnowledgeEmbeddingState } from "@federis/contracts";
import {
  fetchKnowledgeEmbedding,
  updateKnowledgeEmbedding
} from "../../lib/api.js";
import {
  GovButton,
  GovCard,
  GovNotice,
  GovSectionHead,
  GovTable
} from "../governance-ui.js";

export function KnowledgeEmbeddingSection({
  revision,
  onChanged
}: {
  revision: number;
  onChanged: () => void;
}) {
  const [state, setState] = useState<KnowledgeEmbeddingState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    const load = () =>
      fetchKnowledgeEmbedding()
        .then((next) => {
          if (live) {
            setState(next);
            setError(null);
          }
        })
        .catch((failure: unknown) => {
          if (live)
            setError(
              failure instanceof Error
                ? failure.message
                : "Unable to load knowledge embeddings."
            );
        });
    void load();
    const timer = setInterval(() => void load(), 5000);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [revision]);
  const act = async (action: "confirm" | "retry" | "cancel") => {
    setBusy(true);
    try {
      setState(await updateKnowledgeEmbedding(action));
      setError(null);
      onChanged();
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : "Unable to update knowledge embeddings."
      );
    } finally {
      setBusy(false);
    }
  };
  const countsMatch =
    state?.sourceDocuments === state?.indexedDocuments &&
    state?.sourceChunks === state?.indexedChunks;
  return (
    <GovCard style={{ marginTop: 14 }}>
      <GovSectionHead
        title="Knowledge embeddings"
        description="Choose a model in Model registry. Review the document and chunk counts before confirming a switch."
      />
      {error && <GovNotice tone="danger">{error}</GovNotice>}
      {state && (
        <>
          <p className="gov-meta">Status: {state.switchStatus}</p>
          <GovTable minWidth={440}>
            <thead>
              <tr>
                <th>Active model</th>
                <th>Selected model</th>
                <th>Target model</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td>
                  {state.activeModelId ?? "None"}
                  {state.activeDimensions
                    ? ` (${state.activeDimensions} dimensions)`
                    : ""}
                </td>
                <td>{state.selectedModelId ?? "None"}</td>
                <td>
                  {state.targetModelId ?? "None"}
                  {state.targetDimensions
                    ? ` (${state.targetDimensions} dimensions)`
                    : ""}
                </td>
              </tr>
            </tbody>
          </GovTable>
          <p>
            Source: {state.sourceDocuments ?? "—"} documents /{" "}
            {state.sourceChunks ?? "—"} chunks. Re-embedded:{" "}
            {state.indexedDocuments ?? "—"} documents /{" "}
            {state.indexedChunks ?? "—"} chunks.
          </p>
          {!state.selectedModelId && (
            <GovNotice>
              No model is selected. Ingestion is paused; search uses keywords
              only.
            </GovNotice>
          )}
          {state.switchError && (
            <GovNotice tone="danger">{state.switchError}</GovNotice>
          )}
          {state.switchStatus !== "IDLE" && (
            <div className="gov-subsection__actions">
              <GovButton
                disabled={
                  busy || state.switchStatus !== "READY" || !countsMatch
                }
                onClick={() => void act("confirm")}
              >
                Confirm counts and switch
              </GovButton>
              <GovButton
                disabled={
                  busy || !["FAILED", "READY"].includes(state.switchStatus)
                }
                onClick={() => void act("retry")}
              >
                Retry
              </GovButton>
              <GovButton disabled={busy} onClick={() => void act("cancel")}>
                Cancel switch
              </GovButton>
            </div>
          )}
        </>
      )}
    </GovCard>
  );
}
