-- Guardrail rules: one row per rule.
--
-- The seed inserts (0034, 0035, 0074) say ON CONFLICT DO NOTHING, but the
-- table had no unique key, so nothing ever conflicted: every time the
-- migrations ran again (a database restored without federis_schema_migrations
-- re-runs them all) each seed rule was added once more — 5,971 rows for 29
-- rules on Azure the primary AKS cluster, every copy evaluated on every request.
--
-- 1. Collapse each set of copies into one: the most recently updated copy is
--    kept (an admin's later edit wins), the others' hit counts are added to
--    it and their violation records point at it.
-- 2. A unique key on what makes a rule the same rule, so the seeds'
--    ON CONFLICT DO NOTHING now holds and a re-run adds nothing.

DROP TABLE IF EXISTS pg_temp.guardrail_rule_copies;
CREATE TEMP TABLE guardrail_rule_copies AS
SELECT id, keep_id, hit_count
FROM (
  SELECT
    id,
    hit_count,
    first_value(id) OVER same_rule AS keep_id,
    row_number() OVER same_rule AS copy_number
  FROM federis_guardrail_rules
  WINDOW same_rule AS (
    PARTITION BY tenant_id, name, type, category, md5(coalesce(pattern, '')), md5(coalesce(keywords::text, ''))
    ORDER BY updated_at DESC, created_at, id
  )
) ranked
WHERE copy_number > 1;

UPDATE federis_guardrail_violations violation
SET rule_id = copy.keep_id
FROM guardrail_rule_copies copy
WHERE violation.rule_id = copy.id;

UPDATE federis_guardrail_rules rule
SET hit_count = rule.hit_count + copies.hits
FROM (SELECT keep_id, sum(hit_count) AS hits FROM guardrail_rule_copies GROUP BY keep_id) copies
WHERE rule.id = copies.keep_id;

DELETE FROM federis_guardrail_rules rule
USING guardrail_rule_copies copy
WHERE rule.id = copy.id;

DROP TABLE IF EXISTS pg_temp.guardrail_rule_copies;

CREATE UNIQUE INDEX IF NOT EXISTS uq_guardrail_rules_identity ON federis_guardrail_rules (
  tenant_id, name, type, category, md5(coalesce(pattern, '')), md5(coalesce(keywords::text, ''))
);
