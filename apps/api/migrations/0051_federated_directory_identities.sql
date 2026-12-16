-- Persist the link between a Federis employee profile and the immutable subject
-- issued by the configured corporate identity provider. Directory roles remain
-- Federis governance assignments; they are never inferred from an email address.

ALTER TABLE federis_employee_ai_users
  ADD COLUMN IF NOT EXISTS identity_subject TEXT,
  ADD COLUMN IF NOT EXISTS identity_issuer TEXT,
  ADD COLUMN IF NOT EXISTS identity_email TEXT,
  ADD COLUMN IF NOT EXISTS provisioning_source TEXT NOT NULL DEFAULT 'ADMIN',
  ADD COLUMN IF NOT EXISTS last_authenticated_at TIMESTAMPTZ;

CREATE UNIQUE INDEX IF NOT EXISTS idx_employee_ai_users_identity_subject
  ON federis_employee_ai_users(identity_subject)
  WHERE identity_subject IS NOT NULL;
