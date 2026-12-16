import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import type { PromptTemplate } from "@federis/contracts";

export type StoredPromptTemplate = PromptTemplate & { createdBy: string; tenantId: string };

const rowToTemplate = (row: Record<string, unknown>): StoredPromptTemplate => ({
  id: String(row.id),
  name: String(row.name),
  category: row.category as PromptTemplate["category"],
  systemPrompt: String(row.system_prompt),
  userPromptTemplate: String(row.user_prompt_template),
  variables: Array.isArray(row.variables) ? row.variables : [],
  allowedModels: Array.isArray(row.allowed_models) ? row.allowed_models.map(String) : [],
  minClearance: row.min_clearance as PromptTemplate["minClearance"],
  approvedBy: row.approved_by == null ? null : String(row.approved_by),
  approvedAt: row.approved_at == null ? null : new Date(String(row.approved_at)).toISOString(),
  status: row.status as PromptTemplate["status"],
  version: Number(row.version),
  usageCount: Number(row.usage_count),
  createdBy: String(row.created_by),
  tenantId: String(row.tenant_id),
  createdAt: new Date(String(row.created_at)).toISOString(),
  updatedAt: new Date(String(row.updated_at)).toISOString()
});

export class PostgresPromptTemplateRepository {
  constructor(private readonly pool: Pool) {}

  async list(): Promise<StoredPromptTemplate[]> {
    const result = await this.pool.query("SELECT * FROM federis_prompt_templates ORDER BY updated_at DESC");
    return result.rows.map(rowToTemplate);
  }

  async get(id: string): Promise<StoredPromptTemplate | null> {
    const result = await this.pool.query("SELECT * FROM federis_prompt_templates WHERE id = $1", [id]);
    return result.rows[0] ? rowToTemplate(result.rows[0]) : null;
  }

  async upsert(template: StoredPromptTemplate): Promise<void> {
    await this.pool.query(
      `INSERT INTO federis_prompt_templates
        (id, tenant_id, name, category, system_prompt, user_prompt_template,
         variables, allowed_models, min_clearance, approved_by, approved_at,
         status, version, usage_count, created_by, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9,$10,$11,$12,$13,$14,$15,$16,$17)
       ON CONFLICT (id) DO UPDATE SET
         tenant_id = EXCLUDED.tenant_id, name = EXCLUDED.name,
         category = EXCLUDED.category, system_prompt = EXCLUDED.system_prompt,
         user_prompt_template = EXCLUDED.user_prompt_template,
         variables = EXCLUDED.variables, allowed_models = EXCLUDED.allowed_models,
         min_clearance = EXCLUDED.min_clearance, approved_by = EXCLUDED.approved_by,
         approved_at = EXCLUDED.approved_at, status = EXCLUDED.status,
         version = EXCLUDED.version, usage_count = EXCLUDED.usage_count,
         updated_at = EXCLUDED.updated_at`,
      [
        template.id, template.tenantId, template.name, template.category,
        template.systemPrompt, template.userPromptTemplate,
        JSON.stringify(template.variables), JSON.stringify(template.allowedModels),
        template.minClearance, template.approvedBy, template.approvedAt,
        template.status, template.version, template.usageCount, template.createdBy,
        template.createdAt, template.updatedAt
      ]
    );
  }

  async recordUsage(input: {
    templateId: string;
    tenantId: string;
    userId: string;
    requestId: string;
    variables: Record<string, string | number>;
  }): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        "UPDATE federis_prompt_templates SET usage_count = usage_count + 1, updated_at = NOW() WHERE id = $1",
        [input.templateId]
      );
      await client.query(
        `INSERT INTO federis_template_usage_log
          (log_id, tenant_id, template_id, user_id, request_id, variables_used)
         VALUES ($1,$2,$3,$4,$5,$6::jsonb)`,
        [`log_${randomUUID()}`, input.tenantId, input.templateId, input.userId, input.requestId, JSON.stringify(input.variables)]
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
}
