-- Extend existing Cloud Fabric JSON records with the component and security
-- posture envelope introduced after the initial durable inventory migration.
-- These values preserve the assurance boundary: historical BMC observations
-- remain not assessed until a separate verifier records a decision.

UPDATE federis_cloud_fabric_assets
SET asset = asset || jsonb_build_object(
  'components', COALESCE(asset->'components', '[]'::jsonb),
  'componentDiscovery', COALESCE(
    asset->'componentDiscovery',
    jsonb_build_object(
      'completeness', 'NOT_REPORTED',
      'attemptedCollections', '[]'::jsonb,
      'unavailableCollections', '[]'::jsonb
    )
  ),
  'securityPosture', COALESCE(
    asset->'securityPosture',
    jsonb_build_object(
      'secureBoot', 'UNKNOWN',
      'trustedPlatformModule', 'UNKNOWN',
      'firmwareCompliance', 'NOT_ASSESSED',
      'attestation', 'NOT_ASSESSED',
      'findings', '[]'::jsonb,
      'observedAt', asset->>'observedAt'
    )
  )
)
WHERE NOT (
  asset ? 'components'
  AND asset ? 'componentDiscovery'
  AND asset ? 'securityPosture'
);

UPDATE federis_cloud_fabric_observations
SET observation = observation || jsonb_build_object(
  'components', COALESCE(observation->'components', '[]'::jsonb),
  'componentDiscovery', COALESCE(
    observation->'componentDiscovery',
    jsonb_build_object(
      'completeness', 'NOT_REPORTED',
      'attemptedCollections', '[]'::jsonb,
      'unavailableCollections', '[]'::jsonb
    )
  ),
  'securityPosture', COALESCE(
    observation->'securityPosture',
    jsonb_build_object(
      'secureBoot', 'UNKNOWN',
      'trustedPlatformModule', 'UNKNOWN',
      'firmwareCompliance', 'NOT_ASSESSED',
      'attestation', 'NOT_ASSESSED',
      'findings', '[]'::jsonb,
      'observedAt', observation->>'observedAt'
    )
  )
)
WHERE NOT (
  observation ? 'components'
  AND observation ? 'componentDiscovery'
  AND observation ? 'securityPosture'
);

COMMENT ON COLUMN federis_cloud_fabric_assets.asset IS
  'Normalized asset, component inventory, and unverified security posture envelope.';
