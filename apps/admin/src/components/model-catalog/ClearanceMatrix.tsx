import type { ApprovedModelRecord } from "@federis/contracts";
import { useRealtime } from "@federis/realtime-client";
import { useCallback, useEffect, useState } from "react";

import { fetchModelCatalogPage } from "../../lib/api.js";
import { consoleRealtime } from "../../lib/realtime.js";
import { lifecycleTone, PAGE_SIZE, readModel, scopeHelp, scopeLabel, STATUS_FILTERS, statusTone } from "../../lib/model-catalog.js";
import { GovButton, GovCard, GovEmpty, GovNotice, GovPill, GovSectionHead, GovTable, GovTabs } from "../governance-ui.js";
import { GovPager } from "../GovPager.js";
import { TableSkeleton } from "../LoadingSkeleton.js";
import { Tooltip } from "../Tooltip.js";
import { GovernanceRecordModal } from "./GovernanceRecordModal.js";

// The Model Clearance Matrix: each governed model with the clearance it needs, who it is granted
// to, where it stands in model risk review, and whether it is eligible to serve. Live: an assessment
// that starts or finishes arrives as a realtime signal and the page re-reads, with a slow poll as a fallback.

const FALLBACK_POLL_MS = 60_000;

export function ClearanceMatrix() {
  const [status, setStatus] = useState<(typeof STATUS_FILTERS)[number]["id"]>("ALL");
  const [search, setSearch] = useState("");
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(1);
  const [models, setModels] = useState<ApprovedModelRecord[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  const [opened, setOpened] = useState<ApprovedModelRecord>();

  useEffect(() => {
    const timer = setTimeout(() => setQuery(search), 300);
    return () => clearTimeout(timer);
  }, [search]);
  useEffect(() => setPage(1), [status, query]);

  const load = useCallback(async (quiet = false) => {
    if (!quiet) setLoading(true);
    setError(undefined);
    try {
      const result = await fetchModelCatalogPage({ limit: PAGE_SIZE, offset: (page - 1) * PAGE_SIZE, ...(status === "ALL" ? {} : { status }), q: query });
      setModels(result.models);
      setTotal(result.total);
    } catch (err) {
      setModels([]);
      setTotal(0);
      setError(err instanceof Error ? err.message : "The model catalog could not be loaded.");
    } finally {
      setLoading(false);
    }
  }, [page, status, query]);
  useEffect(() => {
    void load();
  }, [load]);
  useRealtime(consoleRealtime(), ["model-builds", "catalog"], () => void load(true), { fallbackPollMs: FALLBACK_POLL_MS });

  const filtered = status !== "ALL" || query.trim() !== "";

  return (
    <GovCard as="section" aria-label="Model clearance matrix" style={{ margin: 0 }}>
      <GovSectionHead
        title={<span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>Model clearance matrix <Tooltip text="Maps AI models to security clearance levels. Only queries from users with sufficient clearance can invoke a model. Enforced by OPA policy." direction="down" /></span>}
        description={`Map large language models to geo-boundaries and security clearances. ${total} ${filtered ? "matching " : ""}model${total === 1 ? "" : "s"} governed for query distribution.`}
        actions={<input className="form-input" style={{ width: 280, maxWidth: "100%" }} type="search" aria-label="Search models" placeholder="Search by name or id" value={search} onChange={(event) => setSearch(event.target.value)} />}
      />
      <div style={{ margin: "0 0 12px" }}>
        <GovTabs tabs={STATUS_FILTERS.map((filter) => ({ id: filter.id, label: filter.label }))} active={status} onChange={setStatus} label="Model status" />
      </div>
      {error && <GovNotice tone="danger" action={<GovButton onClick={() => void load()}>Retry</GovButton>}>Could not load the model catalog: {error}</GovNotice>}
      {!loading && !error && total === 0 ? (
        <GovEmpty>{filtered ? "No model matches these filters." : "No governed models found. Deploy a model from the DevOps deployment and model pull tab; it appears here once it is live."}</GovEmpty>
      ) : (
        <>
          <GovTable minWidth={900}>
            <thead>
              <tr>
                <th>Display name</th>
                <th><span>Runtime</span> <Tooltip text="The inference backend this model runs on. Determines routing path and resource allocation." direction="down" /></th>
                <th><span>Min clearance</span> <Tooltip text="Minimum security clearance level required to invoke this model. Queries below this level are automatically denied." direction="down" /></th>
                <th><span>Access scope</span> <Tooltip text="Independent of Min clearance: whether this model is auto-granted to every tenant user's allowed list (PUBLIC) or needs a manual Model Role Assignment (RESTRICTED). A PUBLIC model can still be gated by Min clearance." direction="down" /></th>
                <th>Status</th>
                <th><span>MRMF</span> <Tooltip text="Model Risk Management Framework lifecycle state. A model that is not ACTIVE here is refused at serving time regardless of Status." direction="down" /></th>
                <th aria-label="Actions" />
              </tr>
            </thead>
            <tbody>
              {loading ? (
                <TableSkeleton rows={5} columns={7} label="Loading governed models" />
              ) : (
                models.map((model) => {
                  const read = readModel(model);
                  return (
                    <tr key={model.id}>
                      <td><strong style={{ overflowWrap: "anywhere" }}>{model.displayName}</strong><div className="gov-meta gov-mono" style={{ margin: 0, overflowWrap: "anywhere" }}>{model.id}</div></td>
                      <td><GovPill>{model.runtimeTarget}</GovPill></td>
                      <td><GovPill tone="warning">{model.minClearance}</GovPill></td>
                      <td><span title={scopeHelp(model.accessScope, model.minClearance)}><GovPill tone={model.accessScope === "PUBLIC" ? "info" : "neutral"}>{scopeLabel(model.accessScope)}</GovPill></span></td>
                      <td><GovPill tone={statusTone(model.status)}>{model.status}</GovPill></td>
                      <td style={{ minWidth: 220 }}>
                        <span style={{ display: "flex", flexWrap: "wrap", gap: 6, alignItems: "center" }}>
                          {model.mrmf ? (
                            <>
                              <GovPill tone={lifecycleTone(model.mrmf.lifecycleState)}>{model.mrmf.lifecycleState}</GovPill>
                              {read.hasMissingEvidence && <span title="Third-party vendor due diligence, audit rights, or exit strategy evidence missing"><GovPill tone="danger">EVIDENCE MISSING</GovPill></span>}
                              {read.notEligible && <span title="Not eligible for production routing"><GovPill tone="danger">NOT ELIGIBLE</GovPill></span>}
                              {read.fairness && <span title="Informative demographic parity metric (does not block deployment)"><GovPill tone="indigo">{read.fairness}</GovPill></span>}
                              {read.hallucination && <span title="Informative hallucination rate metric (does not block deployment)"><GovPill tone="warning">{read.hallucination}</GovPill></span>}
                            </>
                          ) : (
                            <GovPill tone="danger">MISSING</GovPill>
                          )}
                          {read.assessing && (
                            <span title={`Running ${read.assessing} benchmark(s) against this model's live endpoint (up to 200 claims/category, 40 pairs/axis).`} style={{ display: "inline-flex", alignItems: "center", gap: 5, fontSize: 12 }}>
                              <span className="spinner" style={{ width: 10, height: 10 }} /> Assessing…
                            </span>
                          )}
                        </span>
                      </td>
                      <td><GovButton onClick={() => setOpened(model)}>Governance</GovButton></td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </GovTable>
          <GovPager total={total} page={page} pageSize={PAGE_SIZE} onPageChange={setPage} />
        </>
      )}
      {opened && <GovernanceRecordModal model={models.find((model) => model.id === opened.id) ?? opened} onClose={() => setOpened(undefined)} />}
    </GovCard>
  );
}
