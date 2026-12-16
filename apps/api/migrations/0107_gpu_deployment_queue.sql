-- Roadmap #16 (GPU resource scheduling), scoped narrowly: this is a
-- visibility/audit record of deploys that failed the pre-deploy GPU
-- capacity check (gpu-capability.ts's assessGpuCapability, called from
-- model-builds.ts's resolveDeploymentEndpoint), NOT an active scheduler.
-- A real priority queue that retries a deploy once capacity frees up would
-- need a background worker loop watching cluster GPU inventory — real,
-- valuable, and deliberately NOT built here: bolting an unverified worker
-- loop onto the live deploy-admission path is a bigger, riskier change than
-- the remaining scope of this pass justifies. What this table gives today:
-- an honest, queryable record of "what's been waiting for GPU capacity and
-- since when," which today's capacity check only ever exposed as a thrown
-- error with no persistent trace. federis_gpu_quotas/federis_gpu_consumption
-- (migration 0028) already exist and are wired — this is deliberately a
-- separate, additive table, not a duplicate of that quota-tracking system.

CREATE TABLE IF NOT EXISTS federis_gpu_deployment_queue (
  id                 BIGSERIAL PRIMARY KEY,
  model_id           TEXT NOT NULL,
  requested_gpu_count INTEGER NOT NULL,
  reason             TEXT NOT NULL,
  status             TEXT NOT NULL DEFAULT 'BLOCKED' CHECK (status IN ('BLOCKED', 'RESOLVED')),
  requested_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  resolved_at        TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_gpu_deployment_queue_status ON federis_gpu_deployment_queue(status, requested_at DESC);

COMMENT ON TABLE federis_gpu_deployment_queue IS
  'Visibility record of deploys blocked by the pre-deploy GPU capacity check. Written best-effort by resolveDeploymentEndpoint (model-builds.ts) — never blocks or changes the actual admission decision, which stays the thrown error it already was.';
