-- Keep federated sign-in lookup fast when an identity subject changes or was
-- not present on an account created before directory linking was enabled.
CREATE INDEX IF NOT EXISTS idx_employee_ai_users_identity_email
  ON federis_employee_ai_users (lower(identity_email))
  WHERE identity_email IS NOT NULL;
