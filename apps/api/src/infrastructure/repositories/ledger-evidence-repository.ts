import type { Pool, PoolClient } from "pg";

import type { PlannedStep, RecordedTest, ValidationFacts } from "../../domain/mrmf/ledger-evidence.js";
import {
  asInvariantViolation,
  deriveApprovalRequestState,
  evaluateApprovalStepActor,
  evaluateTierConfirmation,
  evaluateValidationAcceptance,
  evaluateValidationAssignment,
  requiresDatasetLineage,
  ROLE_ASSIGNEE_PREFIX,
  roleAssignee,
  type LedgerTier,
  type ValidationParties
} from "../../domain/mrmf/policy/index.js";
import type { ComposedAssessment } from "../../domain/mrmf/risk-assessment.js";
import { BaseRepository } from "../base-repository.js";

// Writes the ledger evidence read from a model's record (domain
// ledger-evidence.ts) under the rules the ledger enforces for the same
// records made by hand: the policy kernel decides, the database triggers
// stand behind it, and every write gets its audit event and outbox entry
// (BaseRepository). The people and times are the ones on the record.

/** Why evidence could not be recorded; the transaction is rolled back. */
export class EvidenceNotRecordable extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = "EvidenceNotRecordable";
  }
}

export type LedgerModelRow = {
  id: string;
  logicalId: string;
  ownerUserId: string | null;
  developerUserId: string | null;
  modelType: string;
  modelCatalogId: string | null;
};

type Written<T> = T & { status?: string };

/** A database rule refusing the write (MRMF_INVARIANT) becomes the reason it is not recorded. */
const recordable = async <T>(write: () => Promise<T>): Promise<T> => {
  try {
    return await write();
  } catch (error) {
    const violation = asInvariantViolation(error);
    if (violation) throw new EvidenceNotRecordable(violation.message);
    throw error;
  }
};

export class LedgerEvidenceRepository extends BaseRepository {
  constructor(pool: Pool, deploymentProfile: string) {
    super(pool, deploymentProfile);
  }

  /** The inventory record of a catalog model (logical id = catalog id). */
  async ledgerModel(tenantId: string, logicalId: string): Promise<LedgerModelRow | null> {
    const { rows } = await this.readQuery<LedgerModelRow>(
      tenantId,
      `SELECT id, logical_id, owner_user_id, developer_user_id, model_type, model_catalog_id::text AS model_catalog_id
         FROM federis_mrmf_models WHERE tenant_id = $1 AND logical_id = $2`,
      [tenantId, logicalId]
    );
    return rows[0] ?? null;
  }

  /** The framework version in force at `at` (status + date), if any. */
  async frameworkInForceAt(tenantId: string, at: Date): Promise<string | null> {
    const { rows } = await this.readQuery<{ id: string }>(
      tenantId,
      `SELECT id FROM federis_mrmf_framework_versions
        WHERE tenant_id = $1 AND publication_status = 'PUBLISHED' AND effective_from <= $2
        ORDER BY effective_from DESC, version_number DESC LIMIT 1`,
      [tenantId, at]
    );
    return rows[0]?.id ?? null;
  }

  /**
   * The approval's risk assessment: assessed by the requester when they
   * asked, confirmed by the approver when they approved — unless the
   * kernel's tier floor refuses the approved tier, which leaves it
   * unconfirmed with the reason.
   */
  async recordRiskAssessment(
    tenantId: string,
    input: {
      model: LedgerModelRow;
      sourceKey: string;
      composed: ComposedAssessment;
      confirmedTier: LedgerTier;
      requesterId: string;
      requestedAt: Date;
      approverId: string;
      approvedAt: Date;
      policyVersionId: string | null;
      nextReviewDue: Date;
    }
  ): Promise<{ id: string; created: boolean; confirmed: boolean; unconfirmedReason?: string }> {
    let outcome: { id: string; created: boolean; confirmed: boolean; unconfirmedReason?: string } | undefined;
    // The tier floor (§§17-20) decides from the record alone.
    const decision = evaluateTierConfirmation({
      calculatedTier: input.composed.calculatedTier,
      confirmedTier: input.confirmedTier,
      confirmerId: input.approverId,
      modelIds: [input.model.id, input.model.modelCatalogId].filter((id): id is string => Boolean(id)),
      now: input.approvedAt
    });
    const confirmed = decision.allowed;
    await recordable(() =>
      this.withTransaction(
        tenantId,
        async (client) => {
          await client.query("SELECT pg_advisory_xact_lock(hashtext('federis_risk_assessments:' || $1 || ':' || $2))", [tenantId, input.model.id]);
          const existing = await client.query<{ id: string; confirmed_at: Date | null }>(
            "SELECT id, confirmed_at FROM federis_risk_assessments WHERE tenant_id = $1 AND model_id = $2 AND review_trigger = $3",
            [tenantId, input.model.id, input.sourceKey]
          );
          if (existing.rows[0]) {
            outcome = { id: existing.rows[0].id, created: false, confirmed: existing.rows[0].confirmed_at !== null };
            return null;
          }
          const inserted = await client.query(
            `INSERT INTO federis_risk_assessments (
               id, tenant_id, model_id, assessment_number, policy_version_id, calculated_tier,
               confirmed_tier, confirmed_by_id, confirmed_at, anti_dilution_applied, anti_dilution_reason,
               next_review_due, review_trigger, assessed_at, assessed_by_id, created_at, row_version
             ) VALUES (
               $1, $2, $3,
               (SELECT COALESCE(MAX(assessment_number), 0) + 1 FROM federis_risk_assessments WHERE tenant_id = $2 AND model_id = $3),
               $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, NOW(), 1)
             RETURNING *`,
            [
              this.generateId(), tenantId, input.model.id, input.policyVersionId, input.composed.calculatedTier,
              confirmed ? input.confirmedTier : null, confirmed ? input.approverId : null, confirmed ? input.approvedAt : null,
              input.composed.antiDilutionApplied, input.composed.antiDilutionReason, input.nextReviewDue, input.sourceKey,
              input.requestedAt, input.requesterId
            ]
          );
          const row = inserted.rows[0] as { id: string };
          for (const factor of input.composed.factorRows(input.requestedAt, input.requesterId)) {
            await client.query(
              `INSERT INTO federis_risk_factor_results (
                 id, tenant_id, assessment_id, factor, score, maximum_score, weight, rationale, evidence_refs, assessed_at, assessed_by_id, created_at
               ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, NOW())`,
              [
                this.generateId(), tenantId, row.id, factor.factor, factor.score, factor.maximumScore, factor.weight,
                factor.rationale, JSON.stringify(factor.evidenceRefs), factor.assessedAt, factor.assessedById
              ]
            );
          }
          outcome = { id: row.id, created: true, confirmed, ...(decision.allowed ? {} : { unconfirmedReason: decision.reason }) };
          return row;
        },
        input.approverId,
        {
          action: "risk.assessment_recorded_from_approval",
          source: input.sourceKey,
          confirmed,
          ...(decision.allowed ? {} : { unconfirmedReason: decision.reason })
        }
      )
    );
    return outcome!;
  }

  /**
   * The Final Validation Report as a validation case with its report:
   * independence and (for an acceptance) the acceptance substance and §28
   * dataset lineage are checked as for a case recorded by hand.
   */
  async recordValidationCase(
    tenantId: string,
    input: {
      model: LedgerModelRow;
      caseRef: string;
      facts: ValidationFacts;
      requesterId: string | null;
      trainedModelTypes: readonly string[];
    }
  ): Promise<{ id: string; created: boolean }> {
    const { facts } = input;
    let outcome: { id: string; created: boolean } | undefined;
    await recordable(() =>
      this.withTransaction(
        tenantId,
        async (client) => {
          const existing = await client.query<{ id: string }>("SELECT id FROM federis_validation_cases WHERE tenant_id = $1 AND case_ref = $2", [
            tenantId,
            input.caseRef
          ]);
          if (existing.rows[0]) {
            outcome = { id: existing.rows[0].id, created: false };
            return null;
          }
          const model = await this.lockModel(client, tenantId, input.model.id);
          const parties: ValidationParties = {
            validatorId: facts.validatorId,
            ownerId: model.owner_user_id,
            developerIds: [model.developer_user_id],
            creatorId: input.requesterId
          };
          const assignment = evaluateValidationAssignment(parties);
          if (!assignment.allowed) throw new EvidenceNotRecordable(assignment.reason);
          if (facts.passed) {
            if (requiresDatasetLineage(model.model_type, input.trainedModelTypes) && !model.has_lineage) {
              throw new EvidenceNotRecordable(`a ${model.model_type} model's validation is accepted only with recorded dataset lineage (§28)`);
            }
            const acceptance = evaluateValidationAcceptance({
              parties,
              evidence: {
                reports: [{ status: "APPROVED", draftAuthorId: facts.validatorId }],
                testExecutionCount: facts.tests.length,
                openCriticalFindings: Array.from({ length: facts.openCriticalFindings }, (_, index) => ({
                  findingCode: `RED_TEAM_CRITICAL_${index + 1}`,
                  waiver: null
                }))
              },
              modelIds: [input.model.id, input.model.modelCatalogId].filter((id): id is string => Boolean(id)),
              now: facts.finalizedAt
            });
            if (!acceptance.allowed) throw new EvidenceNotRecordable(acceptance.reason);
          }
          const status = facts.passed ? "ACCEPTED" : "REJECTED";
          const source = `Recorded from the Final Validation Report finalized ${facts.finalizedAt.toISOString()} (outcome ${facts.outcomeSource}).`;
          const considered = facts.tests.map((test) => `${test.name}: ${test.outcome}`).join(", ") || "none recorded";
          // Built as a person would: the case, its report and test
          // executions, then the decision — the database checks acceptance
          // against the rows (migration 0122).
          const inserted = await client.query<{ id: string }>(
            `INSERT INTO federis_validation_cases (
               id, tenant_id, case_ref, model_id, validation_purpose, scope_description, validation_method,
               assigned_validator_id, start_date, target_completion_date, status, status_reason,
               created_at, created_by, updated_at, row_version
             ) VALUES ($1, $2, $3, $4, 'INITIAL_VALIDATION', $5, 'INDEPENDENT', $6, $7, $7, 'SUBMITTED', $8, NOW(), $9, NOW(), 1)
             RETURNING id`,
            [
              this.generateId(), tenantId, input.caseRef, input.model.id,
              `Post-deployment validation of ${input.model.logicalId}; results considered: ${considered}.`,
              facts.validatorId, facts.finalizedAt, source, input.requesterId
            ]
          );
          const caseId = inserted.rows[0]!.id;
          await client.query(
            `INSERT INTO federis_validation_reports (
               id, tenant_id, case_id, report_version, report_type, report_status, executive_summary, methodology,
               scope_and_limitations, key_findings, overall_conclusion, recommendation, draft_author_id, draft_date,
               evidence_refs, created_at, row_version
             ) VALUES ($1, $2, $3, 1, 'VALIDATION_REPORT', 'APPROVED', $4, $5, $6, $7, $8, $9, $10, $11, $12, NOW(), 1)`,
            [
              this.generateId(), tenantId, caseId, facts.summary,
              "Independent validation recorded with the Final Validation Report (Governance Actions).",
              `Assessed results on the model's record: ${considered}.`,
              JSON.stringify(facts.tests.map((test) => ({ test: test.code, outcome: test.outcome }))),
              facts.passed ? "PASS" : "FAIL",
              facts.passed ? "Proceed to the committee and oversight approval." : "Return the model to development.",
              facts.validatorId, facts.finalizedAt,
              JSON.stringify([{ source: "final-validation-report", finalizedAt: facts.finalizedAt.toISOString(), outcome: facts.outcomeSource }])
            ]
          );
          for (const test of facts.tests) {
            const testId = await this.catalogueTest(client, tenantId, test);
            await client.query(
              `INSERT INTO federis_validation_test_executions (
                 id, tenant_id, case_id, test_id, executed_by_id, execution_date, test_environment, test_configuration,
                 raw_results, processed_results, result_outcome, findings, evidence_refs, created_at, row_version
               ) VALUES ($1, $2, $3, $4, $5, $6, 'PRODUCTION', '{}'::jsonb, $7, $7, $8, '[]'::jsonb, $9, NOW(), 1)`,
              [
                this.generateId(), tenantId, caseId, testId, facts.validatorId, facts.finalizedAt,
                JSON.stringify({ field: test.field, outcome: test.outcome }), test.outcome,
                JSON.stringify([{ source: "model-record", field: test.field }])
              ]
            );
          }
          const decided = await client.query(
            `UPDATE federis_validation_cases SET status = $3, actual_completion_date = $4, updated_at = NOW(), row_version = row_version + 1
              WHERE tenant_id = $1 AND id = $2 RETURNING *`,
            [tenantId, caseId, status, facts.finalizedAt]
          );
          const row = decided.rows[0] as { id: string };
          outcome = { id: row.id, created: true };
          return row;
        },
        facts.validatorId,
        { action: "validation.case_recorded_from_report", source: input.caseRef }
      )
    );
    return outcome!;
  }

  /**
   * The approval as an INITIAL_APPROVAL request with its steps; an existing
   * request's open steps are decided once the model's record shows the
   * decision (e.g. the RMCB oversight approval recorded later).
   */
  async recordApprovalRequest(
    tenantId: string,
    input: {
      model: LedgerModelRow;
      requestRef: string;
      requesterId: string;
      requestedAt: Date;
      justification: string;
      authoritySnapshot: Record<string, unknown>;
      steps: readonly PlannedStep[];
      openStepDue: Date;
      riskAssessmentId: string | null;
      validationCaseId: string | null;
    }
  ): Promise<{ id: string; created: boolean; updated: boolean; state: string }> {
    let outcome: { id: string; created: boolean; updated: boolean; state: string } | undefined;
    await recordable(() =>
      this.withTransaction(
        tenantId,
        async (client) => {
          const existing = await client.query<{ id: string; current_state: string }>(
            "SELECT id, current_state FROM federis_approval_requests WHERE tenant_id = $1 AND request_ref = $2 FOR UPDATE",
            [tenantId, input.requestRef]
          );
          let requestId = existing.rows[0]?.id;
          const created = !requestId;
          if (!requestId) {
            const slaDate = new Date(Math.max(input.openStepDue.getTime(), ...input.steps.map((step) => step.decision?.at.getTime() ?? 0)));
            const inserted = await client.query<{ id: string }>(
              `INSERT INTO federis_approval_requests (
                 id, tenant_id, request_ref, request_type, model_id, risk_assessment_id, validation_case_id, requested_by_id,
                 request_date, request_justification, current_state, authority_snapshot, approval_sla_date, created_at, updated_at, row_version
               ) VALUES ($1, $2, $3, 'INITIAL_APPROVAL', $4, $5, $6, $7, $8, $9, 'PENDING_APPROVAL', $10, $11, NOW(), NOW(), 1)
               RETURNING id`,
              [
                this.generateId(), tenantId, input.requestRef, input.model.id, input.riskAssessmentId, input.validationCaseId,
                input.requesterId, input.requestedAt, input.justification, JSON.stringify(input.authoritySnapshot), slaDate
              ]
            );
            requestId = inserted.rows[0]!.id;
            for (const [index, step] of input.steps.entries()) {
              await client.query(
                `INSERT INTO federis_approval_steps (
                   id, tenant_id, request_id, step_number, step_type, required_role, assigned_to_id, due_date, conditions, evidence_refs,
                   created_at, updated_at, row_version
                 ) VALUES ($1, $2, $3, $4, 'APPROVAL', $5, $6, $7, '[]'::jsonb, '[]'::jsonb, NOW(), NOW(), 1)`,
                [this.generateId(), tenantId, requestId, index + 1, step.requiredRole, roleAssignee(step.requiredRole), step.decision?.at ?? input.openStepDue]
              );
            }
          }
          // An open step waits with its role (My approvals lists it for
          // every holder), also on requests recorded before steps were.
          const assigned = await client.query(
            `UPDATE federis_approval_steps SET assigned_to_id = $3 || required_role, updated_at = NOW(), row_version = row_version + 1
              WHERE tenant_id = $1 AND request_id = $2 AND review_outcome IS NULL AND assigned_to_id IS NULL`,
            [tenantId, requestId, ROLE_ASSIGNEE_PREFIX]
          );
          // Decide every open step the record now shows decided, as the
          // approval kernel would for the same person and role.
          const stored = await client.query<{ id: string; step_number: number; required_role: string; review_outcome: string | null }>(
            "SELECT id, step_number, required_role, review_outcome FROM federis_approval_steps WHERE tenant_id = $1 AND request_id = $2 ORDER BY step_number FOR UPDATE",
            [tenantId, requestId]
          );
          let decided = 0;
          for (const step of stored.rows) {
            const planned = input.steps[step.step_number - 1];
            if (step.review_outcome || !planned?.decision || planned.requiredRole !== step.required_role) continue;
            const check = evaluateApprovalStepActor({
              step: { stepType: "APPROVAL", requiredRole: step.required_role, assignedToId: null, reviewOutcome: null },
              actorId: planned.decision.by,
              // The role the deciding route required of them.
              actorRoles: [planned.requiredRole],
              requesterId: input.requesterId,
              holdsRole: (roles, required) => roles.includes(required)
            });
            if (!check.allowed) throw new EvidenceNotRecordable(check.reason);
            await client.query(
              `UPDATE federis_approval_steps
                  SET review_outcome = $3, review_comments = $4, review_date = $5, assigned_to_id = $6, assignment_date = $5,
                      reviewer_roles = $7, updated_at = NOW(), row_version = row_version + 1
                WHERE tenant_id = $1 AND id = $2`,
              [
                tenantId, step.id, planned.decision.outcome, `Recorded from the model's record (${planned.requiredRole} decision).`,
                planned.decision.at, planned.decision.by, [planned.requiredRole]
              ]
            );
            decided += 1;
          }
          const steps = await client.query<{ required_role: string; review_outcome: "APPROVED" | "REJECTED" | null }>(
            "SELECT required_role, review_outcome FROM federis_approval_steps WHERE tenant_id = $1 AND request_id = $2",
            [tenantId, requestId]
          );
          const state = deriveApprovalRequestState(
            steps.rows.map((step) => ({ stepType: "APPROVAL" as const, requiredRole: step.required_role, reviewOutcome: step.review_outcome }))
          );
          const updated = await client.query(
            `UPDATE federis_approval_requests SET current_state = $3, updated_at = NOW(), row_version = row_version + 1
              WHERE tenant_id = $1 AND id = $2 AND current_state IS DISTINCT FROM $3 RETURNING *`,
            [tenantId, requestId, state]
          );
          const changed = decided > 0 || Boolean(updated.rowCount) || Boolean(assigned.rowCount);
          outcome = { id: requestId, created, updated: !created && changed, state };
          // Nothing changed: no audit event.
          if (!created && !changed) return null;
          const row = updated.rows[0] ?? (await client.query("SELECT * FROM federis_approval_requests WHERE tenant_id = $1 AND id = $2", [tenantId, requestId])).rows[0];
          return row as Written<Record<string, unknown>>;
        },
        input.requesterId,
        { action: "approval.request_recorded_from_approval", source: input.requestRef }
      )
    );
    return outcome!;
  }

  /**
   * Brings the inventory record's origin and lifecycle state in line with
   * the catalog (the same mapping as the catalog sync). A transition the
   * ledger refuses keeps the state and is returned as the reason.
   */
  async refreshInventory(
    tenantId: string,
    logicalId: string,
    facts: { origin: string; lifecycleState: string; actorId: string }
  ): Promise<{ changed: boolean; refused?: string }> {
    let changed = false;
    let refused: string | undefined;
    await this.withTransaction(
      tenantId,
      async (client) => {
        const origin = await client.query(
          "UPDATE federis_mrmf_models SET origin = $3, updated_at = NOW() WHERE tenant_id = $1 AND logical_id = $2 AND origin IS DISTINCT FROM $3 RETURNING *",
          [tenantId, logicalId, facts.origin]
        );
        await client.query("SAVEPOINT inventory_lifecycle");
        let lifecycle: { rowCount: number | null; rows: unknown[] } = { rowCount: 0, rows: [] };
        try {
          lifecycle = await client.query(
            "UPDATE federis_mrmf_models SET lifecycle_state = $3, updated_at = NOW() WHERE tenant_id = $1 AND logical_id = $2 AND lifecycle_state IS DISTINCT FROM $3 RETURNING *",
            [tenantId, logicalId, facts.lifecycleState]
          );
          await client.query("RELEASE SAVEPOINT inventory_lifecycle");
        } catch (error) {
          await client.query("ROLLBACK TO SAVEPOINT inventory_lifecycle");
          const violation = asInvariantViolation(error);
          if (!violation) throw error;
          refused = violation.message;
        }
        changed = Boolean(origin.rowCount) || Boolean(lifecycle.rowCount);
        // Nothing changed: no audit event.
        return (lifecycle.rows[0] ?? origin.rows[0] ?? null) as Written<Record<string, unknown>> | null;
      },
      facts.actorId,
      { action: "inventory.refreshed_from_catalog", source: logicalId }
    );
    return refused ? { changed, refused } : { changed };
  }

  /** The tenant's test catalogue entry for an assessment the platform runs (added on first use). */
  private async catalogueTest(client: PoolClient, tenantId: string, test: RecordedTest): Promise<string> {
    await client.query(
      `INSERT INTO federis_validation_tests (
         id, tenant_id, test_code, name, description, test_category, test_type, acceptance_criteria, evidence_requirements,
         created_at, created_by, updated_at, row_version
       ) VALUES ($1, $2, $3, $4, $5, $6, 'AUTOMATED', $7, '[]'::jsonb, NOW(), 'system', NOW(), 1)
       ON CONFLICT (tenant_id, test_code) DO NOTHING`,
      [
        this.generateId(), tenantId, test.code, test.name,
        "Run by the platform; its result is kept on the model's record.",
        test.category,
        "The threshold the model's risk tier sets in the framework in force."
      ]
    );
    const { rows } = await client.query<{ id: string }>("SELECT id FROM federis_validation_tests WHERE tenant_id = $1 AND test_code = $2", [tenantId, test.code]);
    return rows[0]!.id;
  }

  private async lockModel(client: PoolClient, tenantId: string, modelId: string) {
    const { rows } = await client.query<{ owner_user_id: string | null; developer_user_id: string | null; model_type: string; has_lineage: boolean }>(
      `SELECT owner_user_id, developer_user_id, model_type,
              EXISTS (SELECT 1 FROM federis_dataset_lineage d WHERE d.tenant_id = m.tenant_id AND d.model_id = m.id) AS has_lineage
         FROM federis_mrmf_models m WHERE m.tenant_id = $1 AND m.id = $2 FOR SHARE`,
      [tenantId, modelId]
    );
    if (!rows[0]) throw new EvidenceNotRecordable("the model has no inventory record");
    return rows[0];
  }
}
