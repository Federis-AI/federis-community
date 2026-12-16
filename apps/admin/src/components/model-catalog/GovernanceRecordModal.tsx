import type { ApprovedModelRecord, ModelLifecycleProofResponse } from "@federis/contracts";
import { useEffect, useState } from "react";

import { fetchModelLifecycleProof } from "../../lib/api.js";
import { coverageTone } from "../../lib/model-catalog.js";
import { DefinitionList } from "../DefinitionList.js";
import { GovButton, GovDetailSection, GovEmpty, GovNotice, GovPill, GovTable } from "../governance-ui.js";
import { GovernanceModal } from "../GovernanceModal.js";

// One model's governance record: who requested, approved and deployed it, where it is live, and the
// MRMF and RBI evidence behind it: risk tier, owner, independent validator, the deployment gate and
// each regulatory control's status.

const when = (iso: string | undefined) => (iso ? new Date(iso).toLocaleString() : undefined);

export function GovernanceRecordModal({ model, onClose }: { model: ApprovedModelRecord; onClose: () => void }) {
  const [proof, setProof] = useState<ModelLifecycleProofResponse | null>(null);
  const [error, setError] = useState<string>();

  useEffect(() => {
    let live = true;
    setProof(null);
    setError(undefined);
    fetchModelLifecycleProof(model.id)
      .then((loaded) => live && setProof(loaded))
      .catch((err: unknown) => live && setError(err instanceof Error ? err.message : "Failed to load governance record."));
    return () => {
      live = false;
    };
  }, [model.id]);

  return (
    <GovernanceModal flat wide title={model.displayName} subtitle={model.id} onClose={onClose}>
      <DefinitionList
        label="Model provenance"
        rows={[
          { label: "Requested by", value: model.requestedBy ? <span>{model.requestedBy}{model.requestedAt && <><br /><span className="gov-meta" style={{ margin: 0 }}>{when(model.requestedAt)}</span></>}</span> : "No request on file (added directly)", muted: !model.requestedBy },
          { label: "Approved by", value: <span>{model.approvedBy}<br /><span className="gov-meta" style={{ margin: 0 }}>{when(model.approvedAt)}</span></span> },
          { label: "Deployed by", value: model.deployedBy ? <span>{model.deployedBy}{model.deployedAt && <><br /><span className="gov-meta" style={{ margin: 0 }}>{when(model.deployedAt)}</span></>}</span> : "Not deployed via Model Factory", muted: !model.deployedBy },
          ...(model.endpointUrl ? [{ label: "Live endpoint", value: model.endpointUrl, mono: true }] : [])
        ]}
      />
      <div style={{ display: "grid", gap: 18, marginTop: 18 }}>
        {error && <GovNotice tone="danger" action={<GovButton onClick={onClose}>Close</GovButton>}>{error}</GovNotice>}
        {!error && !proof && <p className="gov-meta" style={{ margin: 0 }}>Loading the MRMF and RBI compliance record…</p>}
        {proof && (
          <>
            <DefinitionList
              label="Model risk"
              rows={[
                { label: "Risk tier", value: <GovPill tone={proof.calculatedRiskTier === "CRITICAL" || proof.calculatedRiskTier === "HIGH" ? "danger" : "neutral"}>{proof.calculatedRiskTier}</GovPill> },
                { label: "Business owner", value: model.mrmf?.businessOwner || "Not set", muted: !model.mrmf?.businessOwner },
                { label: "Independent validator", value: model.mrmf?.independentValidator || "Not set", muted: !model.mrmf?.independentValidator },
                { label: "Deployment gate", value: <GovPill tone={proof.deploymentGate.eligible ? "success" : "danger"} dot>{proof.deploymentGate.eligible ? "ELIGIBLE" : "BLOCKED"}</GovPill> }
              ]}
            />
            <GovDetailSection title="RBI / MRMF regulatory coverage" tone={proof.regulatoryCoverage.length > 0 ? "success" : "neutral"}>
              {proof.regulatoryCoverage.length === 0 ? (
                <GovEmpty>No regulatory coverage entries computed for this model.</GovEmpty>
              ) : (
                <GovTable minWidth={560}>
                  <thead><tr><th>Control</th><th>Area</th><th>Requirement</th><th>Status</th></tr></thead>
                  <tbody>
                    {proof.regulatoryCoverage.map((control) => (
                      <tr key={control.controlId}>
                        <td className="gov-mono">{control.controlId}</td>
                        <td>{control.area}</td>
                        <td>{control.requirement}</td>
                        <td><GovPill tone={coverageTone(control.evidenceStatus)}>{control.evidenceStatus}</GovPill></td>
                      </tr>
                    ))}
                  </tbody>
                </GovTable>
              )}
            </GovDetailSection>
          </>
        )}
      </div>
      <div className="gov-modal-actions"><GovButton onClick={onClose}>Close</GovButton></div>
    </GovernanceModal>
  );
}
