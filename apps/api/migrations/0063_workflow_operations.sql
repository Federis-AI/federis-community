-- Durable, tenant-isolated control-plane workflow operations.
-- Provider execution remains behind separately deployable adapters; this table
-- stores only governed operation state, evidence references, and audit metadata.

CREATE TABLE IF NOT EXISTS federis_workflow_operations (
  operation_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  workflow_type TEXT NOT NULL,
  workflow_version TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN (
    'REQUESTED', 'POLICY_PENDING', 'APPROVAL_PENDING', 'SCHEDULED',
    'RUNNING', 'WAITING_EXTERNAL', 'VERIFYING', 'SUCCEEDED',
    'COMPENSATING', 'FAILED', 'CANCELLED'
  )),
  resource_type TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  operation JSONB NOT NULL,
  revision INTEGER NOT NULL CHECK (revision > 0),
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (tenant_id, operation_id),
  UNIQUE (tenant_id, workflow_type, idempotency_key),
  CONSTRAINT federis_workflow_operation_object
    CHECK (jsonb_typeof(operation) = 'object'),
  CONSTRAINT federis_workflow_tenant_consistent
    CHECK (operation ? 'tenantId' AND operation->>'tenantId' = tenant_id),
  CONSTRAINT federis_workflow_identity_consistent
    CHECK (operation ? 'operationId' AND operation->>'operationId' = operation_id),
  CONSTRAINT federis_workflow_type_consistent
    CHECK (operation ? 'workflowType' AND operation->>'workflowType' = workflow_type),
  CONSTRAINT federis_workflow_version_consistent
    CHECK (operation ? 'workflowVersion' AND operation->>'workflowVersion' = workflow_version),
  CONSTRAINT federis_workflow_idempotency_consistent
    CHECK (operation ? 'idempotencyKey' AND operation->>'idempotencyKey' = idempotency_key),
  CONSTRAINT federis_workflow_resource_type_consistent
    CHECK (operation ? 'resourceType' AND operation->>'resourceType' = resource_type),
  CONSTRAINT federis_workflow_resource_identity_consistent
    CHECK (operation ? 'resourceId' AND operation->>'resourceId' = resource_id),
  CONSTRAINT federis_workflow_status_consistent
    CHECK (operation ? 'status' AND operation->>'status' = status),
  CONSTRAINT federis_workflow_revision_consistent
    CHECK (operation ? 'revision' AND (operation->>'revision')::INTEGER = revision)
);

CREATE INDEX IF NOT EXISTS idx_workflow_operations_tenant_status_created
  ON federis_workflow_operations (tenant_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_workflow_operations_resource
  ON federis_workflow_operations (tenant_id, resource_type, resource_id);

ALTER TABLE federis_workflow_operations ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_workflow_operations FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS workflow_operations_tenant_policy
  ON federis_workflow_operations;
CREATE POLICY workflow_operations_tenant_policy
  ON federis_workflow_operations
  USING (tenant_id = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_workflow_operations IS
  'Tenant-isolated durable state for governed Federis control-plane workflows.';
