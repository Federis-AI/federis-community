-- Promote federis-azure-foundry-grok to the default/primary model for every
-- active employee.
--
-- federis-azure-foundry-kimi's Azure GlobalStandard quota is maxed out at
-- the subscription level in eastus (100 RPM / 100k TPM, 100/100 used, zero
-- headroom) and is itself catalog-documented as a coding specialist, not a
-- general banking RAG/Q&A assistant. federis-azure-foundry-grok (deployed
-- 2026-08-31, see approved-models.azure-full.json) has 5x the
-- RPM/TPM ceiling and is a better semantic fit for this workload.
--
-- Setting FEDERIS_DEFAULT_EMPLOYEE_MODEL_ID=federis-azure-foundry-grok
-- (ops/azure/full-stack/kustomization.yaml) only *grants* access —
-- loadEmployeeDirectoryUsers appends a missing default model id to the end
-- of allowed_models, it never reorders an existing array. The chat UI
-- pre-selects allowedModels[0] (apps/chat/src/App.tsx), so without this
-- migration every existing user would gain access to Grok but still land
-- on Kimi by default. This reorders allowed_models so Grok is first,
-- while keeping every model a user already had (Kimi included) as
-- secondary options in the dropdown — nothing is revoked.
update federis_employee_ai_users
   set allowed_models = ('["federis-azure-foundry-grok"]'::jsonb) || (allowed_models - 'federis-azure-foundry-grok'),
       updated_at = now()
 where status = 'ACTIVE';
