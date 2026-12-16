import type { Pool } from "pg";
import type { DatabaseType, DataConnector } from "@federis/contracts";
import type { ApiConfig } from "../config.js";
import type { EmbeddingAdapter, MetricsRegistry, UserDirectory } from "../../domain/ports.js";
import { buildInferenceProvider } from "../inference-provider.js";
import { OpenSearchRetrievalProvider, MilvusVectorRetrievalProvider } from "../retrieval-providers.js";
import { DatabaseCatalogRepository } from "./database-catalog-repository.js";
import { SchemaCatalogRepository } from "./schema-catalog-repository.js";
import { QueryTraceRepository } from "./query-trace-repository.js";
import { DatabaseCatalogService } from "./database-catalog-service.js";
import { DiscoveryService } from "./discovery-service.js";
import { QueryRouter } from "./query-router.js";
import { QueryGenerationService } from "./query-generation.js";
import { ConnectorAwareCredentialResolver, connectorIdFromCredentialRef } from "./credential-resolver.js";
import { connectorPassword, connectorScope } from "./connector-catalog-link.js";
import { PostgresSchemaIntrospector } from "./schema-introspection-postgres.js";
import { MongoSchemaIntrospector } from "./schema-introspection-mongodb.js";
import { PostgresQueryExecutor, MongoQueryExecutor } from "./query-execution.js";
import { DatabaseQueryRetrievalProvider } from "./database-query-retrieval-provider.js";
import { wireDatabaseCatalogSearchSync } from "./catalog-search-sync.js";
import type { QueryExecutor } from "./types.js";

export type DatabaseQueryModule = {
  retrievalProvider: DatabaseQueryRetrievalProvider;
  catalogService: DatabaseCatalogService;
  schemaRepository: SchemaCatalogRepository;
  traceRepository: QueryTraceRepository;
};

export const buildDatabaseQueryRetrievalProvider = (deps: {
  pool: Pool;
  config: ApiConfig;
  metricsRegistry: MetricsRegistry;
  userDirectory: UserDirectory;
  integrationFetcher: typeof fetch;
  embeddingAdapter: EmbeddingAdapter;
  /** Data Connectors by id — databases registered from a connector use its credentials and scope. */
  findConnector?: (connectorId: string) => Promise<DataConnector | undefined>;
}): DatabaseQueryModule => {
  const { pool, config, userDirectory, integrationFetcher, embeddingAdapter } = deps;

  const catalogRepository = new DatabaseCatalogRepository(pool, config.FEDERIS_DEPLOYMENT_PROFILE);
  const schemaRepository = new SchemaCatalogRepository(pool, config.FEDERIS_DEPLOYMENT_PROFILE);
  const traceRepository = new QueryTraceRepository(pool);
  const findConnector = deps.findConnector ?? (async () => undefined);
  const credentialResolver = new ConnectorAwareCredentialResolver(async (connectorId) => {
    const connector = await findConnector(connectorId);
    return connector ? connectorPassword(connector) : undefined;
  });

  const executors: QueryExecutor[] = [new PostgresQueryExecutor(), new MongoQueryExecutor()];
  const catalogService = new DatabaseCatalogService(
    catalogRepository,
    schemaRepository,
    credentialResolver,
    [new PostgresSchemaIntrospector(), new MongoSchemaIntrospector()],
    executors
  );

  const keywordCatalogProvider = config.FEDERIS_OPENSEARCH_URL
    ? new OpenSearchRetrievalProvider({
        baseUrl: config.FEDERIS_OPENSEARCH_URL,
        index: config.FEDERIS_OPENSEARCH_DATABASE_CATALOG_INDEX,
        timeoutMs: config.FEDERIS_OPENSEARCH_TIMEOUT_MS,
        fetcher: integrationFetcher,
        ...(config.FEDERIS_OPENSEARCH_API_KEY ? { apiKey: config.FEDERIS_OPENSEARCH_API_KEY } : {})
      })
    : undefined;

  const semanticCatalogProvider = config.FEDERIS_MILVUS_URL
    ? new MilvusVectorRetrievalProvider({
        baseUrl: config.FEDERIS_MILVUS_URL,
        collection: config.FEDERIS_MILVUS_DATABASE_CATALOG_COLLECTION,
        timeoutMs: config.FEDERIS_MILVUS_TIMEOUT_MS,
        embeddingAdapter,
        fetcher: integrationFetcher,
        ...(config.FEDERIS_MILVUS_API_KEY ? { apiKey: config.FEDERIS_MILVUS_API_KEY } : {})
      })
    : undefined;

  wireDatabaseCatalogSearchSync(
    (handler) => catalogService.setOnChange(handler),
    [keywordCatalogProvider, semanticCatalogProvider]
  );

  const discoveryService = new DiscoveryService(catalogService, keywordCatalogProvider, semanticCatalogProvider);

  // Shared by both the router (intent classification) and the query
  // generator (SQL/Mongo-query generation) — both are internal, non-user-
  // facing LLM calls with the same requirements, so one instance covers
  // both rather than building it twice.
  const generationInferenceProvider = buildInferenceProvider(deps.metricsRegistry, {
    enableDemoFailures: true,
    fabricMode: config.FEDERIS_INFERENCE_FABRIC_MODE,
    ...(config.FEDERIS_INFERENCE_GATEWAY_URL ? { gatewayUrl: config.FEDERIS_INFERENCE_GATEWAY_URL } : {}),
    gatewayTimeoutMs: config.FEDERIS_INFERENCE_GATEWAY_TIMEOUT_MS,
    ...(config.FEDERIS_INFERENCE_GATEWAY_AUTH_TOKEN
      ? { gatewayAuthToken: config.FEDERIS_INFERENCE_GATEWAY_AUTH_TOKEN }
      : {}),
    externalLlmMode: config.FEDERIS_EXTERNAL_LLM_MODE,
    ...(config.FEDERIS_EXTERNAL_LLM_BASE_URL ? { externalLlmBaseUrl: config.FEDERIS_EXTERNAL_LLM_BASE_URL } : {}),
    ...(config.FEDERIS_EXTERNAL_LLM_API_KEY ? { externalLlmApiKey: config.FEDERIS_EXTERNAL_LLM_API_KEY } : {}),
    externalLlmModelIds: config.FEDERIS_EXTERNAL_LLM_MODELS.split(",").map((id) => id.trim()).filter(Boolean),
    externalLlmTimeoutMs: config.FEDERIS_EXTERNAL_LLM_TIMEOUT_MS,
    bedrockMode: config.FEDERIS_BEDROCK_MODE,
    bedrockRegion: config.FEDERIS_BEDROCK_REGION,
    ...(config.FEDERIS_BEDROCK_ACCESS_KEY_ID ? { bedrockAccessKeyId: config.FEDERIS_BEDROCK_ACCESS_KEY_ID } : {}),
    ...(config.FEDERIS_BEDROCK_SECRET_ACCESS_KEY
      ? { bedrockSecretAccessKey: config.FEDERIS_BEDROCK_SECRET_ACCESS_KEY }
      : {}),
    bedrockModelIds: config.FEDERIS_BEDROCK_MODELS.split(",").map((id) => id.trim()).filter(Boolean),
    bedrockTimeoutMs: config.FEDERIS_BEDROCK_TIMEOUT_MS,
    tritonUrl: config.FEDERIS_TRITON_RUNTIME_URL,
    tritonTimeoutMs: config.FEDERIS_TRITON_RUNTIME_TIMEOUT_MS,
    rayServeUrl: config.FEDERIS_RAY_SERVE_RUNTIME_URL,
    rayServeTimeoutMs: config.FEDERIS_RAY_SERVE_RUNTIME_TIMEOUT_MS,
    fetcher: integrationFetcher,
    deploymentProfile: config.FEDERIS_DEPLOYMENT_PROFILE,
    retryBaseDelayMs: config.FEDERIS_INFERENCE_RETRY_BASE_DELAY_MS,
    retryMaxDelayMs: config.FEDERIS_INFERENCE_RETRY_MAX_DELAY_MS,
    retryOnRateLimit: config.FEDERIS_INFERENCE_RETRY_ON_RATE_LIMIT,
    maxConcurrentRequests: config.FEDERIS_INFERENCE_MAX_CONCURRENT_REQUESTS,
    circuitResetMs: config.FEDERIS_INFERENCE_CIRCUIT_RESET_MS
  });

  const generationService = new QueryGenerationService(generationInferenceProvider, userDirectory);
  const router = new QueryRouter(generationInferenceProvider, userDirectory);

  const executorsByType = new Map<DatabaseType, QueryExecutor>(
    executors.map((executor) => [executor.databaseType, executor])
  );

  const retrievalProvider = new DatabaseQueryRetrievalProvider(
    router,
    catalogService,
    schemaRepository,
    discoveryService,
    generationService,
    executorsByType,
    credentialResolver,
    traceRepository,
    config.FEDERIS_DATABASE_QUERY_MODEL,
    config.FEDERIS_DATABASE_QUERY_TIMEOUT_MS,
    async (entry) => {
      const connectorId = connectorIdFromCredentialRef(entry.credentialRef);
      const connector = connectorId ? await findConnector(connectorId) : undefined;
      return connector ? connectorScope(connector) : undefined;
    }
  );

  return { retrievalProvider, catalogService, schemaRepository, traceRepository };
};
