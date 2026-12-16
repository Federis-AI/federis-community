import type { Pool } from "pg";
import { BaseRepository } from "../base-repository.js";
import type { EvaluationRun, MonitoringBreach } from "../../domain/mrmf/monitoring.js";

export class MonitoringRepository extends BaseRepository {
  constructor(pool: Pool, deploymentProfile: string) {
    super(pool, deploymentProfile);
  }

  async createEvaluationRun(tenantId: string, input: Omit<EvaluationRun, "id" | "createdAt" | "rowVersion">): Promise<EvaluationRun> {
    return this.withTransaction(tenantId, async (client) => {
      const id = this.generateId();
      const now = this.now();
      const result = await client.query<EvaluationRun>(
        `INSERT INTO federis_evaluation_runs (
          id, tenant_id, model_id, model_version_id, deployment_id, monitoring_profile_id,
          run_type, scheduled_at, started_at, completed_at, evaluation_window_start,
          evaluation_window_end, sample_size, run_status, performance_results, fairness_results,
          drift_results, data_quality_results, operational_results, alerts_triggered,
          breaches_detected, evidence_refs, created_at, row_version
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, 1)
        RETURNING *`,
        [id, input.tenantId, input.modelId, input.modelVersionId, input.deploymentId,
         input.monitoringProfileId, input.runType, input.scheduledAt, input.startedAt,
         input.completedAt, input.evaluationWindowStart, input.evaluationWindowEnd,
         input.sampleSize, input.runStatus, JSON.stringify(input.performanceResults),
         JSON.stringify(input.fairnessResults), JSON.stringify(input.driftResults),
         JSON.stringify(input.dataQualityResults), JSON.stringify(input.operationalResults),
         JSON.stringify(input.alertsTriggered), JSON.stringify(input.breachesDetected),
         JSON.stringify(input.evidenceRefs), now]
      );
      return result.rows[0]!;
    });
  }

  async getEvaluationRun(tenantId: string, id: string): Promise<EvaluationRun | null> {
    const result = await this.readQuery<EvaluationRun>(tenantId, 
      `SELECT * FROM federis_evaluation_runs WHERE id = $1 AND tenant_id::text = $2`,
      [id, tenantId]
    );
    return result.rows[0] || null;
  }

  async updateEvaluationRunStatus(tenantId: string, id: string, status: string, results: Partial<EvaluationRun>): Promise<EvaluationRun | null> {
    return this.withTransaction(tenantId, async (client) => {
      const now = this.now();
      const updates: string[] = ["run_status = $3"];
      const values: unknown[] = [id, tenantId, status, now];
      let paramCount = 4;

      if (results.completedAt) {
        paramCount++;
        updates.push(`completed_at = $${paramCount}`);
        values.push(results.completedAt);
      }
      if (results.performanceResults) {
        paramCount++;
        updates.push(`performance_results = $${paramCount}`);
        values.push(JSON.stringify(results.performanceResults));
      }
      if (results.fairnessResults) {
        paramCount++;
        updates.push(`fairness_results = $${paramCount}`);
        values.push(JSON.stringify(results.fairnessResults));
      }
      if (results.driftResults) {
        paramCount++;
        updates.push(`drift_results = $${paramCount}`);
        values.push(JSON.stringify(results.driftResults));
      }

      const query = `UPDATE federis_evaluation_runs SET ${updates.join(", ")} WHERE id = $1 AND tenant_id::text = $2 RETURNING *`;
      const result = await client.query<EvaluationRun>(query, values);
      return result.rows[0] || null;
    });
  }

  async createBreach(tenantId: string, input: Omit<MonitoringBreach, "id" | "createdAt" | "updatedAt" | "rowVersion">): Promise<MonitoringBreach> {
    return this.withTransaction(tenantId, async (client) => {
      const id = this.generateId();
      const now = this.now();
      const result = await client.query<MonitoringBreach>(
        `INSERT INTO federis_monitoring_breaches (
          id, tenant_id, breach_ref, model_id, deployment_id, evaluation_run_id,
          breach_type, breach_category, severity, detected_at, breach_details,
          threshold_violated, observed_value, threshold_value, detection_method,
          immediate_impact, affected_inference_count, affected_consumers, containment_status,
          containment_actions, root_cause_analysis, root_cause_category, treatment_decision_id,
          treatment_status, treatment_actions, resolved_at, closure_evidence, created_at,
          created_by, updated_at, row_version
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28, $29, $30, 1)
        RETURNING *`,
        [id, input.tenantId, input.breachRef, input.modelId, input.deploymentId, input.evaluationRunId,
         input.breachType, input.breachCategory, input.severity, input.detectedAt,
         JSON.stringify(input.breachDetails), input.thresholdViolated, input.observedValue,
         input.thresholdValue, input.detectionMethod, input.immediateImpact,
         input.affectedInferenceCount, input.affectedConsumers, input.containmentStatus,
         JSON.stringify(input.containmentActions), input.rootCauseAnalysis, input.rootCauseCategory,
         input.treatmentDecisionId, input.treatmentStatus, JSON.stringify(input.treatmentActions),
         input.resolvedAt, JSON.stringify(input.closureEvidence), now, input.createdBy, now]
      );
      return result.rows[0]!;
    });
  }

  async getBreach(tenantId: string, id: string): Promise<MonitoringBreach | null> {
    const result = await this.readQuery<MonitoringBreach>(tenantId, 
      `SELECT * FROM federis_monitoring_breaches WHERE id = $1 AND tenant_id::text = $2`,
      [id, tenantId]
    );
    return result.rows[0] || null;
  }

  async listActiveBreachesForModel(tenantId: string, modelId: string): Promise<MonitoringBreach[]> {
    const result = await this.readQuery<MonitoringBreach>(tenantId, 
      `SELECT * FROM federis_monitoring_breaches 
       WHERE model_id = $1 AND tenant_id::text = $2 
         AND containment_status NOT IN ('RESOLVED', 'CLOSED')
       ORDER BY detected_at DESC`,
      [modelId, tenantId]
    );
    return result.rows;
  }

  async updateBreachContainmentStatus(
    tenantId: string,
    id: string,
    status: string,
    actions?: Record<string, unknown>[]
  ): Promise<MonitoringBreach | null> {
    return this.withTransaction(tenantId, async (client) => {
      const now = this.now();
      const result = await client.query<MonitoringBreach>(
        `UPDATE federis_monitoring_breaches 
         SET containment_status = $3, containment_actions = $4, updated_at = $5, row_version = row_version + 1
         WHERE id = $1 AND tenant_id::text = $2
         RETURNING *`,
        [id, tenantId, status, actions ? JSON.stringify(actions) : null, now]
      );
      return result.rows[0] || null;
    });
  }
}
