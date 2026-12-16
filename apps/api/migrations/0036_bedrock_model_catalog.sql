-- Historical migration retained for ordering compatibility.
-- Deployment-specific model catalogs are reconciled from the active runtime
-- configuration. Replaying migrations at service start must not replace the
-- approved catalog selected by the environment administrator.
DO $$
BEGIN
  RAISE NOTICE 'Skipping retired AWS-specific model catalog mutation.';
END $$;
