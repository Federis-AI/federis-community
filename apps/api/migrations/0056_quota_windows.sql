CREATE TABLE IF NOT EXISTS federis_quota_windows (
  scope_key        TEXT PRIMARY KEY,
  window_start     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  request_count    BIGINT NOT NULL DEFAULT 0,
  token_count      BIGINT NOT NULL DEFAULT 0,
  concurrent_count BIGINT NOT NULL DEFAULT 0,
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMENT ON TABLE federis_quota_windows IS
  'Durable atomic rate-limit windows and concurrent reservations. Production quota enforcement must not depend on API process memory.';
