-- GPU scheduling mode per GPU node (apps/api/src/infrastructure/gpu-scheduling.ts):
--   SHARED    — several models run on the node's GPU at once; the admin
--               chooses which, and their GPU memory budgets must fit the card.
--   EXCLUSIVE — one model at a time gets the whole GPU; a request for another
--               model (or an admin action) switches which one is loaded.
-- A node with no row runs in the platform default (FEDERIS_GPU_DEFAULT_MODE,
-- from Git config). Every change is also written to the audit ledger.
--
-- Platform-wide (GPU nodes are cluster infrastructure, not tenant data): no
-- tenant scope, no RLS. Grants come from 0071_restricted_app_role.sql's
-- ALTER DEFAULT PRIVILEGES.

CREATE TABLE IF NOT EXISTS federis_gpu_node_modes (
  node_name text PRIMARY KEY,
  mode text NOT NULL CHECK (mode IN ('SHARED', 'EXCLUSIVE')),
  updated_by text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
