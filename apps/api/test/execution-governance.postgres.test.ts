import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { describe, expect, it } from "vitest";
import { QueryRequestSchema } from "@federis/contracts";
import {
  PostgresHumanApprovalGate,
  PostgresTokenBudgetGovernor
} from "../src/infrastructure/execution-governance.js";

const databaseUrl = process.env.FEDERIS_POSTGRES_TEST_URL;

describe.runIf(Boolean(databaseUrl))("PostgreSQL query governance", () => {
  it("reserves/finalizes tokens and verifies maker-checker approval", async () => {
    const pool = new Pool({ connectionString: databaseUrl });
    const governor = new PostgresTokenBudgetGovernor(pool);
    const gate = new PostgresHumanApprovalGate(pool);
    const suffix = randomUUID();
    const requestId = `req-${suffix}`;
    const requester = `requester-${suffix}`;
    const approver = `approver-${suffix}`;
    const tenantId = "tenant_bankhq_demo";

    try {
      const reservation = await governor.reserve({
        tenantId,
        department: "Fraud Risk Operations",
        estimatedTokens: 100,
        requestId,
        userId: requester
      });
      expect(reservation.outcome).toBe("RESERVED");
      await governor.finalize(reservation, 70);

      const approvalId = `qap-${suffix}`;
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT set_config($1, $2, true)", ["app.current_tenant_id", tenantId]);
        await client.query(
          `INSERT INTO federis_query_approvals
             (approval_id, tenant_id, requester_user_id, approver_user_id,
              release_mode, status, reason, decision_reason, scope,
              expires_at, decided_at)
           VALUES ($1, $2, $3, $4, 'CUSTOMER_FACING', 'APPROVED',
                   'Customer summary requested', 'Independent reviewer approved',
                   '{"requestedModel":"federis-secure-mini"}'::jsonb,
                   NOW() + INTERVAL '30 minutes', NOW())`,
          [approvalId, tenantId, requester, approver]
        );
        await client.query("COMMIT");
      } finally {
        client.release();
      }

      const request = QueryRequestSchema.parse({
        userId: requester,
        question: "Provide an approved customer-facing fraud summary.",
        targetRegion: "IN",
        requestedClassification: "CONFIDENTIAL",
        requestedModel: "federis-secure-mini",
        releaseMode: "CUSTOMER_FACING",
        approvalId
      });
      await expect(gate.evaluate({
        tenantId,
        userId: requester,
        request,
        selectedModel: "federis-secure-mini"
      })).resolves.toMatchObject({
        outcome: "APPROVED",
        approverUserId: approver
      });
    } finally {
      await pool.end();
    }
  });

  // Token Usage Analytics' per-model tab — federis_model_token_usage is
  // the new table that closes the gap where token tracking had a user and
  // department dimension but no model dimension at all.
  it("finalize() records per-model token usage when a modelId is supplied", async () => {
    const pool = new Pool({ connectionString: databaseUrl });
    const governor = new PostgresTokenBudgetGovernor(pool);
    const suffix = randomUUID();
    const requestId = `req-model-${suffix}`;
    const requester = `requester-model-${suffix}`;
    const tenantId = "tenant_bankhq_demo";
    const modelId = `federis-test-model-${suffix}`;

    try {
      const reservation = await governor.reserve({
        tenantId,
        department: "Fraud Risk Operations",
        estimatedTokens: 100,
        requestId,
        userId: requester
      });
      expect(reservation.outcome).toBe("RESERVED");
      await governor.finalize(
        reservation,
        250,
        { promptTokens: 180, completionTokens: 70 },
        modelId
      );

      const client = await pool.connect();
      try {
        await client.query("SELECT set_config($1, $2, true)", ["app.current_tenant_id", tenantId]);
        const result = await client.query(
          `SELECT tokens_consumed_month, tokens_in_month, tokens_out_month, requests_month
           FROM federis_model_token_usage
           WHERE tenant_id = $1 AND model_id = $2 AND usage_date = CURRENT_DATE`,
          [tenantId, modelId]
        );
        expect(result.rows[0]).toMatchObject({
          tokens_consumed_month: "250",
          tokens_in_month: "180",
          tokens_out_month: "70",
          requests_month: 1
        });
      } finally {
        client.release();
      }
    } finally {
      await pool.end();
    }
  });

  it("finalize() without a modelId does not throw (no model dimension available for that call)", async () => {
    const pool = new Pool({ connectionString: databaseUrl });
    const governor = new PostgresTokenBudgetGovernor(pool);
    const suffix = randomUUID();
    const requestId = `req-nomodel-${suffix}`;
    const requester = `requester-nomodel-${suffix}`;
    const tenantId = "tenant_bankhq_demo";

    try {
      const reservation = await governor.reserve({
        tenantId,
        department: "Fraud Risk Operations",
        estimatedTokens: 50,
        requestId,
        userId: requester
      });
      await expect(governor.finalize(reservation, 40)).resolves.toBeUndefined();
    } finally {
      await pool.end();
    }
  });
});
