import React from "react";

import { CapabilitiesProvider } from "../../src/lib/capabilities.js";

// What GET /api/v2/mrmf/capabilities returns per console role, for the
// operations the governance screens ask about (apps/api routes/mrmf/
// permissions.ts and the requireRoles gates of model-risk-governance.ts).
// The screens render an action only when it is listed here.

export type Role = "platform-admin" | "compliance" | "developer" | "devops" | "model-validator" | "rmcb-admin" | "operator" | "end-user";

const V2 = "/api/v2/mrmf";
const MODEL = "/api/models/:modelId/governance";

const GRANTS: ReadonlyArray<readonly [string, readonly Role[]]> = [
  [`PATCH ${V2}/models/:id/parties`, ["platform-admin", "compliance"]],
  [`POST ${V2}/models/:modelId/attestations`, ["platform-admin", "compliance", "developer", "devops", "model-validator", "rmcb-admin"]],
  [`POST ${V2}/validation-tests`, ["model-validator", "platform-admin"]],
  [`PATCH ${V2}/validation-cases/:id/status`, ["model-validator", "platform-admin"]],
  [`PATCH ${V2}/validation-cases/:id/status?status=WITHDRAWN`, ["compliance"]],
  [`POST ${V2}/validation-cases`, ["platform-admin", "compliance", "developer", "devops", "model-validator"]],
  [`POST ${V2}/validation-tests/:id/retire`, ["model-validator", "platform-admin"]],
  [`POST ${V2}/validation-cases/:id/findings`, ["model-validator", "platform-admin"]],
  [`POST ${V2}/validation-findings/:id/remediation`, ["model-validator", "platform-admin"]],
  [`POST ${V2}/validation-reports/:id/review`, ["model-validator", "platform-admin"]],
  [`POST ${V2}/evidence-documents`, ["platform-admin", "compliance", "developer", "devops", "model-validator", "rmcb-admin"]],
  [`POST ${V2}/release-manifests`, ["platform-admin", "compliance", "developer", "devops"]],
  [`POST ${V2}/change-requests`, ["platform-admin", "compliance", "developer", "devops"]],
  [`POST ${V2}/business-cases/:id/withdraw`, ["platform-admin", "compliance", "developer", "devops"]],
  [`POST ${V2}/approval-steps/:stepId/complete`, ["platform-admin", "compliance", "rmcb-admin"]],
  [`POST ${V2}/models/:modelId/business-cases`, ["platform-admin", "compliance", "developer", "devops"]],
  [`POST ${V2}/business-cases/:id/decide`, ["rmcb-admin"]],
  [`POST ${V2}/models/:modelId/dataset-lineage`, ["platform-admin", "compliance", "developer", "devops"]],
  [`POST ${V2}/change-requests/:id/impact-assessments`, ["platform-admin", "compliance", "developer", "devops"]],
  [`POST ${V2}/assessment-datasets`, ["platform-admin", "compliance", "model-validator"]],
  [`POST ${V2}/assessment-datasets/:id/retire`, ["platform-admin", "compliance", "model-validator"]],
  [`POST ${V2}/institution-evidence/requirements/:requirementId/evidence`, ["platform-admin", "compliance", "developer", "devops", "rmcb-admin"]],
  [`POST ${V2}/institution-evidence/evidence/:id/review`, ["platform-admin", "compliance", "rmcb-admin"]],
  [`POST /api/models/governance/breach-sweep`, ["platform-admin", "compliance"]],
  // Risk appetite: Platform Admin or Compliance draft and discard; the RMCB admin alone approves.
  [`POST ${V2}/risk/appetite`, ["platform-admin", "compliance"]],
  [`POST ${V2}/risk/appetite/:id/discard`, ["platform-admin", "compliance"]],
  [`POST ${V2}/risk/appetite/:id/approve`, ["rmcb-admin"]],
  // Model Factory requests (routes/model-builds.ts): decide is Platform Admin's, remove is the checker's or DevOps's, deploy is DevOps's by exact name.
  [`POST /api/admin/model-build-requests`, ["platform-admin", "end-user"]],
  [`POST /api/admin/model-build-requests/:id/approve`, ["platform-admin"]],
  [`POST /api/admin/model-build-requests/:id/reject`, ["platform-admin"]],
  [`DELETE /api/admin/model-build-requests/:id`, ["platform-admin", "devops"]],
  [`POST /api/admin/model-build-requests/:id/deploy`, ["devops"]],
  [`POST /api/admin/model-build-requests/pull-and-deploy`, ["devops"]],
  [`POST ${V2}/near-misses`, ["platform-admin", "compliance", "developer", "devops", "model-validator", "rmcb-admin"]],
  [`POST ${V2}/evidence-packs`, ["platform-admin", "compliance", "developer", "devops"]],
  [`POST ${V2}/models/:modelId/use-cases`, ["platform-admin", "compliance", "developer", "devops"]],
  [`PATCH ${V2}/use-cases/:id`, ["platform-admin", "compliance", "developer", "devops"]],
  [`POST ${V2}/use-cases/:id/retire`, ["platform-admin", "compliance", "developer", "devops"]],
  [`POST ${V2}/review-cases/:id/assign`, ["platform-admin", "compliance"]],
  [`POST ${V2}/review-cases/:id/decide`, ["platform-admin", "compliance"]],
  // Handoff handlers: the control profile's roles (baseline COMPLIANCE).
  [`POST ${V2}/handoffs/:id/claim`, ["compliance"]],
  [`POST ${V2}/handoffs/:id/resolve`, ["compliance"]],
  [`POST ${MODEL}/oversight-approval`, ["rmcb-admin"]],
  [`POST /api/governance/artifacts/:artifactId/approve`, ["platform-admin", "compliance", "model-validator"]],
  [`POST /api/governance/artifacts/:artifactId/reject`, ["platform-admin", "compliance", "model-validator"]],
  [`POST ${MODEL}/oversight-submission`, ["platform-admin", "compliance"]],
  [`POST ${MODEL}/oversight-submission/acknowledgement`, ["rmcb-admin"]],
  [`POST ${MODEL}/material-change/clear`, ["platform-admin", "compliance"]],
  [`POST ${MODEL}/pre-production-validation`, ["platform-admin", "compliance", "model-validator"]],
  [`POST ${MODEL}/explainability-evaluation`, ["platform-admin", "compliance", "model-validator"]]
];

export const operationsOf = (role: Role): string[] => GRANTS.filter(([, roles]) => roles.includes(role)).map(([operation]) => operation);

/** Renders `node` as `role` would see it. */
export const asRole = (role: Role, node: React.ReactElement) => <CapabilitiesProvider operations={operationsOf(role)}>{node}</CapabilitiesProvider>;

/** `can` as `role` would have it (for views that take permissions). */
export const canOf = (role: Role) => {
  const operations = new Set(operationsOf(role));
  return (method: string, path: string) => operations.has(`${method} ${path}`);
};
