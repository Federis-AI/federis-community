import type pg from "pg";

import type {
  ModelContainmentEvent,
  ModelOutputBaseline,
  ModelOutputMonitoringRepository,
  OutputSample
} from "./model-output-monitor.js";

const withTenant = async <T>(
  pool: pg.Pool,
  tenantId: string,
  operation: (client: pg.PoolClient) => Promise<T>
): Promise<T> => {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config($1, $2, true)", [
      "app.current_tenant_id",
      tenantId
    ]);
    const result = await operation(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
};

export class PostgresModelOutputMonitoringRepository
  implements ModelOutputMonitoringRepository
{
  constructor(private readonly pool: pg.Pool) {}

  async saveSample(sample: OutputSample): Promise<void> {
    if (!sample.tenantId) return;
    await withTenant(this.pool, sample.tenantId, async (client) => {
      await client.query(
        `INSERT INTO federis_model_output_samples
          (tenant_id, model_id, request_id, recorded_at, latency_ms,
           output_length_chars, refused, confidence)
         VALUES ($1,$2,$3,to_timestamp($4 / 1000.0),$5,$6,$7,$8)`,
        [
          sample.tenantId,
          sample.modelId,
          sample.requestId,
          sample.recordedAt,
          sample.latencyMs,
          sample.outputLengthChars,
          sample.refused,
          sample.confidence ?? null
        ]
      );
    });
  }

  async getBaseline(
    tenantId: string,
    modelId: string
  ): Promise<ModelOutputBaseline | undefined> {
    return withTenant(this.pool, tenantId, async (client) => {
      const row = (
        await client.query(
          `SELECT * FROM federis_model_output_baselines
           WHERE tenant_id=$1 AND model_id=$2`,
          [tenantId, modelId]
        )
      ).rows[0];
      if (!row) return undefined;
      return {
        tenantId: row.tenant_id,
        modelId: row.model_id,
        minimumSampleSize: row.minimum_sample_size,
        maximumRefusalRate: Number(row.maximum_refusal_rate),
        maximumP95LatencyMs: row.maximum_p95_latency_ms,
        ...(row.minimum_average_confidence !== null
          ? {
              minimumAverageConfidence: Number(
                row.minimum_average_confidence
              )
            }
          : {}),
        autoContain: row.auto_contain,
        ...(row.rollback_version_id
          ? { rollbackVersionId: row.rollback_version_id }
          : {}),
        approvedBy: row.approved_by,
        approvedAt: new Date(row.approved_at).toISOString()
      };
    });
  }

  async saveBaseline(baseline: ModelOutputBaseline): Promise<void> {
    await withTenant(this.pool, baseline.tenantId, async (client) => {
      await client.query(
        `INSERT INTO federis_model_output_baselines
          (tenant_id, model_id, minimum_sample_size, maximum_refusal_rate,
           maximum_p95_latency_ms, minimum_average_confidence, auto_contain,
           rollback_version_id, approved_by, approved_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
         ON CONFLICT (tenant_id, model_id) DO UPDATE SET
           minimum_sample_size=EXCLUDED.minimum_sample_size,
           maximum_refusal_rate=EXCLUDED.maximum_refusal_rate,
           maximum_p95_latency_ms=EXCLUDED.maximum_p95_latency_ms,
           minimum_average_confidence=EXCLUDED.minimum_average_confidence,
           auto_contain=EXCLUDED.auto_contain,
           rollback_version_id=EXCLUDED.rollback_version_id,
           approved_by=EXCLUDED.approved_by,
           approved_at=EXCLUDED.approved_at`,
        [
          baseline.tenantId,
          baseline.modelId,
          baseline.minimumSampleSize,
          baseline.maximumRefusalRate,
          baseline.maximumP95LatencyMs,
          baseline.minimumAverageConfidence ?? null,
          baseline.autoContain,
          baseline.rollbackVersionId ?? null,
          baseline.approvedBy,
          baseline.approvedAt
        ]
      );
    });
  }

  async contain(event: ModelContainmentEvent): Promise<void> {
    await withTenant(this.pool, event.tenantId, async (client) => {
      const deployment = (
        await client.query(
          `SELECT d.deployment_id, d.version_id
           FROM federis_model_deployments d
           JOIN federis_model_versions v ON v.version_id=d.version_id
           JOIN federis_model_catalog c ON c.model_id=v.model_id
           WHERE d.tenant_id=$1 AND c.model_name=$2
             AND d.status IN ('HEALTHY','ACTIVE','DEPLOYING')
           ORDER BY d.created_at DESC
           LIMIT 1
           FOR UPDATE`,
          [event.tenantId, event.modelId]
        )
      ).rows[0];

      let action = "NO_ACTIVE_DEPLOYMENT";
      if (deployment && event.rollbackVersionId) {
        await client.query(
          `UPDATE federis_model_deployments
           SET version_id=$1, status='HEALTHY', traffic_percentage=100,
               traffic_percent=100,
               updated_at=NOW()
           WHERE deployment_id=$2`,
          [event.rollbackVersionId, deployment.deployment_id]
        );
        await client.query(
          `INSERT INTO federis_model_rollbacks
            (deployment_id, from_version_id, to_version_id, rollback_reason,
             rollback_trigger, rollback_metrics, status, tenant_id,
             initiated_by, completed_at)
           VALUES ($1,$2,$3,$4,'AUTOMATED',$5::jsonb,'COMPLETED',$6,NULL,NOW())`,
          [
            deployment.deployment_id,
            deployment.version_id,
            event.rollbackVersionId,
            event.reason,
            JSON.stringify({ source: "model-output-monitor" }),
            event.tenantId
          ]
        );
        action = "ROLLED_BACK";
      } else if (deployment) {
        await client.query(
          `UPDATE federis_model_deployments
           SET status='DEGRADED', traffic_percentage=0, traffic_percent=0,
               updated_at=NOW()
           WHERE deployment_id=$1`,
          [deployment.deployment_id]
        );
        action = "TRAFFIC_SUSPENDED";
      }

      await client.query(
        `INSERT INTO federis_model_containment_events
          (tenant_id, model_id, deployment_id, reason, action,
           rollback_version_id, triggered_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [
          event.tenantId,
          event.modelId,
          deployment?.deployment_id ?? null,
          event.reason,
          action,
          event.rollbackVersionId ?? null,
          event.triggeredAt
        ]
      );
    });
  }
}
