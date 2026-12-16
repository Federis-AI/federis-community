import type { Pool } from "pg";
import { BaseRepository } from "../base-repository.js";
import type { AIPassport, FairnessEvaluation, RedTeamEvaluation } from "../../domain/mrmf/ai-assurance.js";

export class AIAssuranceRepository extends BaseRepository {
  constructor(pool: Pool, deploymentProfile: string) {
    super(pool, deploymentProfile);
  }

  async createPassport(tenantId: string, input: Omit<AIPassport, "id" | "createdAt" | "updatedAt" | "rowVersion">): Promise<AIPassport> {
    return this.withTransaction(tenantId, async (client) => {
      const id = this.generateId();
      const now = this.now();
      const result = await client.query<AIPassport>(
        `INSERT INTO federis_ai_passports (
          id, tenant_id, model_id, passport_version, passport_status, intended_use_description,
          limitations, prohibited_uses, training_data_description, methodology_summary,
          performance_characteristics, bias_mitigation_measures, explainability_methods,
          human_oversight_requirements, consumer_disclosure_required, consumer_disclosure_text,
          last_review_date, next_review_date, approved_by_id, approved_at, created_at, created_by, updated_at, row_version
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, 1)
        RETURNING *`,
        [id, input.tenantId, input.modelId, input.passportVersion, input.passportStatus,
         input.intendedUseDescription, input.limitations, JSON.stringify(input.prohibitedUses),
         JSON.stringify(input.trainingDataDescription), input.methodologySummary,
         JSON.stringify(input.performanceCharacteristics), JSON.stringify(input.biasMitigationMeasures),
         JSON.stringify(input.explainabilityMethods), JSON.stringify(input.humanOversightRequirements),
         input.consumerDisclosureRequired, input.consumerDisclosureText, input.lastReviewDate,
         input.nextReviewDate, input.approvedById, input.approvedAt, now, input.createdBy, now]
      );
      return result.rows[0]!;
    });
  }

  async getPassport(tenantId: string, id: string): Promise<AIPassport | null> {
    const result = await this.readQuery<AIPassport>(tenantId, 
      `SELECT * FROM federis_ai_passports WHERE id = $1 AND tenant_id::text = $2`,
      [id, tenantId]
    );
    return result.rows[0] || null;
  }

  async getLatestPassportForModel(tenantId: string, modelId: string): Promise<AIPassport | null> {
    const result = await this.readQuery<AIPassport>(tenantId, 
      `SELECT * FROM federis_ai_passports 
       WHERE model_id = $1 AND tenant_id::text = $2 
       ORDER BY passport_version DESC 
       LIMIT 1`,
      [modelId, tenantId]
    );
    return result.rows[0] || null;
  }

  async createFairnessEvaluation(tenantId: string, input: Omit<FairnessEvaluation, "id" | "createdAt" | "rowVersion">): Promise<FairnessEvaluation> {
    return this.withTransaction(tenantId, async (client) => {
      const id = this.generateId();
      const now = this.now();
      const result = await client.query<FairnessEvaluation>(
        `INSERT INTO federis_fairness_evaluations (
          id, tenant_id, model_id, model_version_id, evaluation_type, evaluation_date,
          evaluator_id, protected_attributes, fairness_metrics, thresholds_applied,
          results_by_group, overall_assessment, disparities_identified, bias_detected,
          mitigation_required, mitigation_measures, test_data_ref, evaluation_environment,
          evidence_refs, created_at, row_version
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, 1)
        RETURNING *`,
        [id, input.tenantId, input.modelId, input.modelVersionId, input.evaluationType,
         input.evaluationDate, input.evaluatorId, JSON.stringify(input.protectedAttributes),
         JSON.stringify(input.fairnessMetrics), JSON.stringify(input.thresholdsApplied),
         JSON.stringify(input.resultsByGroup), input.overallAssessment,
         JSON.stringify(input.disparitiesIdentified), input.biasDetected, input.mitigationRequired,
         JSON.stringify(input.mitigationMeasures), input.testDataRef, input.evaluationEnvironment,
         JSON.stringify(input.evidenceRefs), now]
      );
      return result.rows[0]!;
    });
  }

  async createRedTeamEvaluation(tenantId: string, input: Omit<RedTeamEvaluation, "id" | "createdAt" | "rowVersion">): Promise<RedTeamEvaluation> {
    return this.withTransaction(tenantId, async (client) => {
      const id = this.generateId();
      const now = this.now();
      const result = await client.query<RedTeamEvaluation>(
        `INSERT INTO federis_red_team_evaluations (
          id, tenant_id, model_id, model_version_id, evaluation_date, team_lead_id,
          team_composition, evaluation_scope, attack_scenarios, vulnerabilities_found,
          successful_attacks, failed_defenses, severity_distribution, overall_risk_level,
          remediation_required, remediation_priorities, retest_required, retest_date,
          evidence_refs, created_at, row_version
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, 1)
        RETURNING *`,
        [id, input.tenantId, input.modelId, input.modelVersionId, input.evaluationDate,
         input.teamLeadId, JSON.stringify(input.teamComposition), JSON.stringify(input.evaluationScope),
         JSON.stringify(input.attackScenarios), JSON.stringify(input.vulnerabilitiesFound),
         JSON.stringify(input.successfulAttacks), JSON.stringify(input.failedDefenses),
         JSON.stringify(input.severityDistribution), input.overallRiskLevel, input.remediationRequired,
         JSON.stringify(input.remediationPriorities), input.retestRequired, input.retestDate,
         JSON.stringify(input.evidenceRefs), now]
      );
      return result.rows[0]!;
    });
  }

  async listFairnessEvaluationsForModel(tenantId: string, modelId: string): Promise<FairnessEvaluation[]> {
    const result = await this.readQuery<FairnessEvaluation>(tenantId, 
      `SELECT * FROM federis_fairness_evaluations 
       WHERE model_id = $1 AND tenant_id::text = $2 
       ORDER BY evaluation_date DESC`,
      [modelId, tenantId]
    );
    return result.rows;
  }

  async listRedTeamEvaluationsForModel(tenantId: string, modelId: string): Promise<RedTeamEvaluation[]> {
    const result = await this.readQuery<RedTeamEvaluation>(tenantId, 
      `SELECT * FROM federis_red_team_evaluations 
       WHERE model_id = $1 AND tenant_id::text = $2 
       ORDER BY evaluation_date DESC`,
      [modelId, tenantId]
    );
    return result.rows;
  }
}
