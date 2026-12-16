-- Keep seeded control-plane model routes aligned with the deployed vLLM runtime.
UPDATE federis_control_plane_records
SET payload = jsonb_set(
      payload,
      '{models}',
      COALESCE(
        (
          SELECT jsonb_agg(
            CASE
              WHEN model ->> 'id' = 'federis-secure-mini' THEN
                model
                || jsonb_build_object(
                  'runtimeTarget', 'vllm',
                  'providerModelId', 'qwen2.5-0.5b-instruct',
                  'notes', jsonb_build_array(
                    'Governed low-latency route backed by the deployed sovereign vLLM runtime.'
                  )
                )
              ELSE model
            END
            ORDER BY ordinal
          )
          FROM jsonb_array_elements(payload -> 'models') WITH ORDINALITY AS entries(model, ordinal)
        ),
        '[]'::jsonb
      ),
      false
    ),
    updated_at = now()
WHERE record_key = 'model_catalog'
  AND jsonb_typeof(payload -> 'models') = 'array';
