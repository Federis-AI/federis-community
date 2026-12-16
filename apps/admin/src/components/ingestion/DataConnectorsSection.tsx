import { useEffect, useRef, useState } from "react";
import type { DataConnector } from "@federis/contracts";
import { registerDataConnector, deleteDataConnector, updateDataConnectorConfig, testDataConnectorConnection, fetchConnectorHealth, syncConnectorNow, fetchConnectorSchema, type ConnectorSchemaSummary, type ConnectorHealth, approveDataConnector } from "../../lib/api.js";
import { LabelWithHelp } from "../Tooltip.js";
import { DepartmentAutocomplete } from "../DepartmentAutocomplete.js";
import { SkeletonBox } from "../LoadingSkeleton.js";
import { GovernanceModal } from "../GovernanceModal.js";
import { GovButton, GovCard, GovEmpty, GovNotice, GovPill, GovSectionHead, GovTable } from "../governance-ui.js";
import type { IngestionContext } from "./context.js";

/** A string setting of a connector's stored configuration. */
const configText = (config: unknown, key: string): string | undefined => {
  const value = (config as Record<string, unknown> | null | undefined)?.[key];
  return typeof value === "string" ? value : undefined;
};

export function DataConnectorsSection({ ctx }: { ctx: IngestionContext }) {
  const { showToast, currentActorId, activeTenant, activeWorkspace, loadData, setError, setDataConnectorsList, departmentsList, displayedDataConnectors } = ctx;

  const [isRegisteringConnector, setIsRegisteringConnector] = useState(false);
  const [isSavingConnectorConfig, setIsSavingConnectorConfig] = useState(false);
  const [approvingConnectorId, setApprovingConnectorId] = useState<string | null>(null);

  const handleDeleteDataConnector = async (connectorId: string, name: string) => {
    if (
      !window.confirm(
        `Permanently delete "${name}"? This removes the connector registration and everything it synced from retrieval — this cannot be undone.`
      )
    ) {
      return;
    }
    try {
      const updated = await deleteDataConnector(connectorId);
      setDataConnectorsList(updated);
      showToast(`Data connector "${name}" deleted.`, "success");
    } catch (error) {
      showToast(error instanceof Error ? error.message : "Failed to delete data connector.", "error");
    }
  };

  const [showConnectorModal, setShowConnectorModal] = useState(false);
  const [newConnectorName, setNewConnectorName] = useState("");
  const [newConnectorType, setNewConnectorType] = useState<DataConnector["type"]>("core_banking");
  const [newConnectorDbEngine, setNewConnectorDbEngine] = useState<"postgres" | "mongodb">("postgres");
  const [newConnectorHost, setNewConnectorHost] = useState("db.internal.bank");
  const [newConnectorDatabase, setNewConnectorDatabase] = useState("accounts_prod");
  const [newConnectorTenant, setNewConnectorTenant] = useState("");
  const [newConnectorWorkspace, setNewConnectorWorkspace] = useState("");
  const [newConnectorDomain, setNewConnectorDomain] = useState("");
  const [newConnectorDepartment, setNewConnectorDepartment] = useState("");
  const [newConnectorPurpose, setNewConnectorPurpose] = useState("");
  const [newConnectorRetention, setNewConnectorRetention] = useState("7 Years");
  const [newConnectorOwner, setNewConnectorOwner] = useState("");

  // Dynamic connector fields

  const [newConnectorPort, setNewConnectorPort] = useState("5432");
  const [newConnectorUsername, setNewConnectorUsername] = useState("");
  const [newConnectorSecretRef, setNewConnectorSecretRef] = useState("");
  // Off by default — keeps existing on-prem/no-TLS connector registrations
  // working unchanged; see getSsl() in connector-connectivity.ts. Managed
  // Postgres (Azure/RDS/Supabase/etc.) enforces SSL server-side and fails
  // "Test Connection" with a "no encryption" pg_hba.conf error until this
  // is checked.

  const [newConnectorSsl, setNewConnectorSsl] = useState(false);
  const [newConnectorApiUrl, setNewConnectorApiUrl] = useState("");
  const [newConnectorHttpMethod, setNewConnectorHttpMethod] = useState("GET");
  const [newConnectorAuthType, setNewConnectorAuthType] = useState("None");
  // API feeds: header an API key is sent in, JSON body for a POST feed, and
  // where records / the next-page cursor sit in the response.

  const [newConnectorApiKeyHeader, setNewConnectorApiKeyHeader] = useState("X-API-Key");
  const [newConnectorRequestBody, setNewConnectorRequestBody] = useState("");
  const [newConnectorRecordsPath, setNewConnectorRecordsPath] = useState("");
  const [newConnectorCursorParam, setNewConnectorCursorParam] = useState("");
  const [newConnectorStorageProvider, setNewConnectorStorageProvider] = useState("AWS S3");
  const [newConnectorBucketName, setNewConnectorBucketName] = useState("");
  const [newConnectorRegion, setNewConnectorRegion] = useState("");
  const [newConnectorIamRole, setNewConnectorIamRole] = useState("");
  const [newConnectorConnectionString, setNewConnectorConnectionString] = useState("");

  // Real credentials, asked fresh each time and never persisted client-side
  // beyond this form — mirrors the document-source connection wizard's
  // inline S3/SFTP credential fields. Used to actually reach the configured
  // database/API/bucket (see connector-connectivity.ts on the server).

  const [newConnectorPassword, setNewConnectorPassword] = useState("");
  const [newConnectorAuthToken, setNewConnectorAuthToken] = useState("");
  const [newConnectorApiUsername, setNewConnectorApiUsername] = useState("");
  const [newConnectorApiPassword, setNewConnectorApiPassword] = useState("");
  const [newConnectorAccessKeyId, setNewConnectorAccessKeyId] = useState("");
  const [newConnectorSecretAccessKey, setNewConnectorSecretAccessKey] = useState("");
  const [newConnectorEndpointUrl, setNewConnectorEndpointUrl] = useState("");

  const [connectorTestResult, setConnectorTestResult] = useState<{ success: boolean; message: string } | null>(null);
  const [connectorTesting, setConnectorTesting] = useState(false);

  // Lets an admin add/correct config on an already-registered connector
  // (e.g. adding the "query" a relational-DB connector needs to sync) —
  // registration has no other way to change config after the fact.

  const [connectorBeingConfigured, setConnectorBeingConfigured] = useState<DataConnector | null>(null);
  const [configEditorText, setConfigEditorText] = useState("");
  const [configEditorError, setConfigEditorError] = useState<string | null>(null);
  const [configEditorSaving, setConfigEditorSaving] = useState(false);

  // Maker-checker approval state

  const [showApprovalModal, setShowApprovalModal] = useState(false);
  const [selectedConnectorForApproval, setSelectedConnectorForApproval] = useState<DataConnector | null>(null);
  const [approvalActorId, setApprovalActorId] = useState("");
  const [approvalReason, setApprovalReason] = useState("");

  // OTLP / Cost / DR hooks

  const [connectorHealthById, setConnectorHealthById] = useState<Record<string, ConnectorHealth>>({});
  const [connectorSyncingId, setConnectorSyncingId] = useState<string | null>(null);
  // Schema a database connector exposes to live queries (Schema button).

  const [schemaConnector, setSchemaConnector] = useState<DataConnector | null>(null);
  const [connectorSchema, setConnectorSchema] = useState<ConnectorSchemaSummary | null>(null);
  const [connectorSchemaError, setConnectorSchemaError] = useState<string | null>(null);

  const openConnectorSchema = async (connector: DataConnector) => {
    setSchemaConnector(connector);
    setConnectorSchema(null);
    setConnectorSchemaError(null);
    try {
      setConnectorSchema(await fetchConnectorSchema(connector.id));
    } catch (error) {
      setConnectorSchemaError(error instanceof Error ? error.message : "Could not load the schema.");
    }
  };

  const [isSyncingAll, setIsSyncingAll] = useState(false);
  const [syncAllStep, setSyncAllStep] = useState("");
  // Defaults hidden for now (demo day) — the design stays as-is, it's just
  // collapsed on load. Still toggleable via "Show Map [▼]".

  const [topologyCollapsed, setTopologyCollapsed] = useState(true);
  // Real DOM-measured fan-in edges for the topology map: one bent connector
  // line per registered connector, each routed straight into the single
  // Retrieval Index node (never into another connector). Recomputed from
  // actual node positions so the bends always line up, instead of being a
  // fixed/illustrative path.

  const topologyContainerRef = useRef<HTMLDivElement | null>(null);

  const topologyRowRefs = useRef<Map<string, HTMLDivElement>>(new Map());

  const topologyIndexRef = useRef<HTMLDivElement | null>(null);

  const [topologyEdges, setTopologyEdges] = useState<Array<{ id: string; path: string; synced: boolean }>>([]);

  // Measures the real position of every connector row and the Retrieval Index node inside the topology map, then builds a rounded elbow SVG path from each row into the index node. Re-runs when the map is resized or the connector list changes.
  const topologyConnectorsKey = displayedDataConnectors
    .map((conn) => `${conn.id}:${conn.lastSyncedAt ?? ""}`)
    .join("|");
  useEffect(() => {
    if (topologyCollapsed || displayedDataConnectors.length === 0) {
      setTopologyEdges([]);
      return;
    }
    const container = topologyContainerRef.current;
    if (!container) return;

    // Connectors sit in a row on top; the single Retrieval Index node sits
    // centered below. Each edge drops straight down from a connector's
    // bottom edge, bends onto a shared horizontal, then bends again down
    // into the index node's top edge — a vertical fan-in instead of a
    // left-to-right one.
    const buildElbowPath = (x0: number, y0: number, x2: number, y2: number): string => {
      const dx = x2 - x0;
      if (Math.abs(dx) < 1) return `M ${x0} ${y0} L ${x2} ${y2}`;
      const bendY = y0 + Math.max(24, (y2 - y0) * 0.55);
      const r = Math.max(0, Math.min(10, Math.abs(dx) / 2, Math.abs(bendY - y0) / 2, Math.abs(y2 - bendY) / 2));
      const hSign = dx > 0 ? 1 : -1;
      return [
        `M ${x0} ${y0}`,
        `L ${x0} ${bendY - r}`,
        `Q ${x0} ${bendY} ${x0 + r * hSign} ${bendY}`,
        `L ${x2 - r * hSign} ${bendY}`,
        `Q ${x2} ${bendY} ${x2} ${bendY + r}`,
        `L ${x2} ${y2}`
      ].join(" ");
    };

    const measure = () => {
      const indexNode = topologyIndexRef.current;
      if (!indexNode) return;
      const containerRect = container.getBoundingClientRect();
      const indexRect = indexNode.getBoundingClientRect();
      const indexX = indexRect.left - containerRect.left + indexRect.width / 2;
      const indexY = indexRect.top - containerRect.top;
      const edges = displayedDataConnectors
        .map((conn) => {
          const rowEl = topologyRowRefs.current.get(conn.id);
          if (!rowEl) return null;
          const rowRect = rowEl.getBoundingClientRect();
          const startX = rowRect.left - containerRect.left + rowRect.width / 2;
          const startY = rowRect.bottom - containerRect.top;
          return { id: conn.id, path: buildElbowPath(startX, startY, indexX, indexY), synced: Boolean(conn.lastSyncedAt) };
        })
        .filter((edge): edge is { id: string; path: string; synced: boolean } => edge !== null);
      setTopologyEdges(edges);
    };

    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(container);
    window.addEventListener("resize", measure);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [topologyCollapsed, topologyConnectorsKey]);

  // Actually pulls content from the connector's source system and indexes
  // it (see connector-sync.ts on the server) — not just a reachability
  // check. Server-side gated on APPROVED + ACTIVE + a real health pass, so
  // an unapproved/unhealthy connector reports a clear error instead of
  // silently doing nothing.

  const openConnectorConfigEditor = (conn: DataConnector) => {
    setConnectorBeingConfigured(conn);
    setConfigEditorText(JSON.stringify(conn.config ?? {}, null, 2));
    setConfigEditorError(null);
  };

  const handleSaveConnectorConfig = async () => {
    if (!connectorBeingConfigured) return;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(configEditorText);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        throw new Error("Config must be a JSON object.");
      }
    } catch (err: unknown) {
      setConfigEditorError(err instanceof Error ? err.message : "Invalid JSON.");
      return;
    }
    setConfigEditorSaving(true);
    setIsSavingConnectorConfig(true);
    setConfigEditorError(null);
    try {
      await updateDataConnectorConfig(connectorBeingConfigured.id, parsed);
      showToast(`${connectorBeingConfigured.name}: config updated.`, "success");
      setConnectorBeingConfigured(null);
      await loadData(true);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "Failed to update config.";
      setConfigEditorError(message);
      showToast(message, "error");
    } finally {
      setConfigEditorSaving(false);
      setIsSavingConnectorConfig(false);
    }
  };

  const handleSyncConnector = async (conn: DataConnector) => {
    setConnectorSyncingId(conn.id);
    try {
      const res = await syncConnectorNow(conn.id);
      setConnectorHealthById((prev) => ({ ...prev, [conn.id]: res.health }));
      showToast(
        `${conn.name}: ${res.syncResult.message}`,
        res.syncResult.success ? "success" : "error"
      );
      await loadData(true);
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : `Failed to sync ${conn.name}.`, "error");
    } finally {
      setConnectorSyncingId(null);
    }
  };

  const handleForceSecureSyncAll = async () => {
    if (displayedDataConnectors.length === 0) return;
    setIsSyncingAll(true);
    let succeeded = 0;
    let totalRecords = 0;
    for (const conn of displayedDataConnectors) {
      setSyncAllStep(`Syncing ${conn.name}...`);
      try {
        const res = await syncConnectorNow(conn.id);
        setConnectorHealthById((prev) => ({ ...prev, [conn.id]: res.health }));
        if (res.syncResult.success) {
          succeeded++;
          totalRecords += res.syncResult.recordsIndexed;
        }
      } catch (err: unknown) {
        setConnectorHealthById((prev) => ({
          ...prev,
          [conn.id]: {
            status: "UNAVAILABLE",
            adapterId: `${conn.type}-adapter`,
            checkedAt: new Date().toISOString(),
            evidence: [err instanceof Error ? err.message : "Sync request failed."]
          }
        }));
      }
    }
    setIsSyncingAll(false);
    setSyncAllStep("");
    showToast(
      `Sync complete: ${succeeded} of ${displayedDataConnectors.length} connector(s) synced, ${totalRecords} record(s) indexed.`,
      succeeded === displayedDataConnectors.length ? "success" : "error"
    );
    await loadData(true);
  };

  // Reframed honestly: this can't trace real cross-system data leakage (no
  // lineage-tracking feature exists), but it CAN run the real connectivity
  // check across every registered connector and surface which ones are
  // silently unreachable — i.e. approved sources that may not actually be
  // delivering data, which is a genuine (if narrower) version of the same
  // concern.

  const handleTraceDataLeakage = async () => {
    if (displayedDataConnectors.length === 0) {
      showToast("No connectors registered to check.", "info");
      return;
    }
    showToast("Running real connectivity checks across all registered connectors...", "info");
    const results = await Promise.all(
      displayedDataConnectors.map(async (conn) => {
        try {
          const res = await fetchConnectorHealth(conn.id, conn.tenant, conn.workspace ?? activeWorkspace);
          setConnectorHealthById((prev) => ({ ...prev, [conn.id]: res.health }));
          return { conn, health: res.health };
        } catch {
          return null;
        }
      })
    );
    const unreachable = results.filter((r): r is { conn: DataConnector; health: ConnectorHealth } => r !== null && r.health.status !== "CONNECTED");
    if (unreachable.length === 0) {
      showToast("All registered connectors are reachable — no silent failures detected.", "success");
    } else {
      showToast(
        `${unreachable.length} connector(s) approved but unreachable: ${unreachable.map((r) => r.conn.name).join(", ")}`,
        "error"
      );
    }
  };

  // Handler for Deterministic Guardrail Configurator simulation

  const buildConnectorConfig = (): Record<string, unknown> => {
    // Relational DB / Data Warehouse (Postgres, or MongoDB when dbEngine is set)
    if (newConnectorType === "core_banking" || newConnectorType === "data_warehouse") {
      if (newConnectorDbEngine === "mongodb") {
        // A full mongodb:// or mongodb+srv:// URI pasted into the Host
        // field (e.g. an Atlas connection string) is used as-is rather
        // than being mistaken for a bare hostname — Atlas URIs already
        // carry auth, host list, and TLS params that host/port/username
        // fields can't represent individually.
        const isFullUri = /^mongodb(\+srv)?:\/\//i.test(newConnectorHost.trim());
        return {
          dbEngine: "mongodb",
          ...(isFullUri ? { connectionString: newConnectorHost.trim() } : { host: newConnectorHost, port: newConnectorPort, username: newConnectorUsername }),
          database: newConnectorDatabase,
          ...(newConnectorPassword && !isFullUri ? { password: newConnectorPassword } : {}),
          ...(newConnectorSsl ? { ssl: true } : {}),
          secretRef: newConnectorSecretRef
        };
      }
      return {
        host: newConnectorHost,
        port: newConnectorPort,
        database: newConnectorDatabase,
        username: newConnectorUsername,
        ...(newConnectorPassword ? { password: newConnectorPassword } : {}),
        ...(newConnectorSsl ? { ssl: true } : {}),
        secretRef: newConnectorSecretRef
      };
    }
    // API / Feed types
    if (["aml", "helpline_case", "ticketing_case", "incident_management"].includes(newConnectorType)) {
      return {
        endpoint: newConnectorApiUrl,
        method: newConnectorHttpMethod,
        authType: newConnectorAuthType,
        ...(newConnectorAuthType === "API Key" && newConnectorApiKeyHeader.trim() ? { apiKeyHeader: newConnectorApiKeyHeader.trim() } : {}),
        ...(newConnectorHttpMethod === "POST" && newConnectorRequestBody.trim() ? { requestBody: newConnectorRequestBody.trim() } : {}),
        ...(newConnectorRecordsPath.trim() ? { recordsPath: newConnectorRecordsPath.trim() } : {}),
        ...(newConnectorCursorParam.trim() ? { cursorParam: newConnectorCursorParam.trim() } : {}),
        ...(newConnectorAuthToken ? { authToken: newConnectorAuthToken } : {}),
        ...(newConnectorApiUsername ? { username: newConnectorApiUsername } : {}),
        ...(newConnectorApiPassword ? { password: newConnectorApiPassword } : {}),
        authCredentialsRef: newConnectorSecretRef
      };
    }
    // Object Storage / Document Store
    if (newConnectorType === "policy_repo" || newConnectorType === "document_store") {
      return {
        provider: newConnectorStorageProvider,
        bucket: newConnectorBucketName,
        region: newConnectorRegion,
        ...(newConnectorEndpointUrl ? { endpoint: newConnectorEndpointUrl } : {}),
        iamRoleArn: newConnectorIamRole,
        ...(newConnectorAccessKeyId ? { accessKeyId: newConnectorAccessKeyId } : {}),
        ...(newConnectorSecretAccessKey ? { secretAccessKey: newConnectorSecretAccessKey } : {})
      };
    }
    // Default / Fallback
    return {
      connectionString: newConnectorConnectionString,
      secretRef: newConnectorSecretRef
    };
  };

  const handleTestConnector = async () => {
    setConnectorTesting(true);
    setConnectorTestResult(null);
    try {
      const result = await testDataConnectorConnection(newConnectorType, buildConnectorConfig());
      setConnectorTestResult(result);
      showToast(result.message, result.success ? "success" : "error");
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "Connection test failed.";
      setConnectorTestResult({ success: false, message });
      showToast(message, "error");
    } finally {
      setConnectorTesting(false);
    }
  };

  const handleRegisterConnector = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newConnectorName.trim()) {
      showToast("Connector name is required", "error");
      return;
    }
    setIsRegisteringConnector(true);
    try {
      setError(null);

      const connectorConfig = buildConnectorConfig();

      const res = await registerDataConnector({
        name: newConnectorName,
        type: newConnectorType,
        config: connectorConfig,
        tenant: newConnectorTenant || activeTenant,
        ...(newConnectorWorkspace ? { workspace: newConnectorWorkspace } : {}),
        ...(newConnectorDomain ? { dataDomain: newConnectorDomain } : {}),
        ...(newConnectorDepartment ? { department: newConnectorDepartment } : {}),
        purpose: newConnectorPurpose || "Data processing",
        retention: newConnectorRetention || "7 Years",
        ...(connectorRetentionDaysFor(newConnectorRetention) !== undefined
          ? { retentionDays: connectorRetentionDaysFor(newConnectorRetention) }
          : {}),
        sourceOwner: newConnectorOwner || "data_officer",
        registeredBy: currentActorId
      });
      setDataConnectorsList(res);
      showToast("Data connector registered successfully!", "success");
      setShowConnectorModal(false);

      // Reset all form fields
      setNewConnectorName("");
      setNewConnectorType("core_banking");
      setNewConnectorDbEngine("postgres");
      setNewConnectorHost("db.internal.bank");
      setNewConnectorDatabase("accounts_prod");
      setNewConnectorPurpose("");
      setNewConnectorTenant("");
      setNewConnectorWorkspace("");
      setNewConnectorDomain("");
      setNewConnectorDepartment("");
      setNewConnectorOwner("");
      setNewConnectorPort("5432");
      setNewConnectorUsername("");
      setNewConnectorSecretRef("");
      setNewConnectorSsl(false);
      setNewConnectorApiUrl("");
      setNewConnectorHttpMethod("GET");
      setNewConnectorAuthType("None");
      setNewConnectorApiKeyHeader("X-API-Key");
      setNewConnectorRequestBody("");
      setNewConnectorRecordsPath("");
      setNewConnectorCursorParam("");
      setNewConnectorStorageProvider("AWS S3");
      setNewConnectorBucketName("");
      setNewConnectorRegion("");
      setNewConnectorIamRole("");
      setNewConnectorConnectionString("");
      setNewConnectorPassword("");
      setNewConnectorAuthToken("");
      setNewConnectorApiUsername("");
      setNewConnectorApiPassword("");
      setNewConnectorAccessKeyId("");
      setNewConnectorSecretAccessKey("");
      setNewConnectorEndpointUrl("");
      setConnectorTestResult(null);

      await loadData(true);
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : "Failed to register connector.", "error");
    } finally {
      setIsRegisteringConnector(false);
    }
  };

  const handleApproveConnector = async (approved: boolean) => {
    if (!selectedConnectorForApproval) return;
    if (!approvalActorId.trim()) {
      showToast("Actor ID is required for maker-checker audit trace", "error");
      return;
    }
    setApprovingConnectorId(`${selectedConnectorForApproval.id}:${approved ? "approve" : "reject"}`);
    try {
      setError(null);
      const res = await approveDataConnector(selectedConnectorForApproval.id, {
        actorId: approvalActorId,
        reason: approvalReason || "Compliance verified",
        approved
      });
      setDataConnectorsList(res);
      showToast(approved ? "Data connector index approved!" : "Data connector index rejected.", "info");
      setShowApprovalModal(false);
      setSelectedConnectorForApproval(null);
      setApprovalActorId("");
      setApprovalReason("");
      await loadData(true);
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : "Failed to update connector approval status.", "error");
    } finally {
      setApprovingConnectorId(null);
    }
  };

  const connectorRetentionDaysFor = (label: string): number | undefined => {
    switch (label) {
      case "1 Year": return 365;
      case "5 Years": return 365 * 5;
      case "7 Years": return 365 * 7;
      case "10 Years": return 365 * 10;
      default: return undefined;
    }
  };

  const totalIndexed = displayedDataConnectors.reduce((sum, conn) => sum + (conn.lastSyncResult?.success ? conn.lastSyncResult.recordsIndexed : 0), 0);
  const nodeState = (health: ConnectorHealth | undefined) => (!health ? "unchecked" : health.status === "CONNECTED" ? "ok" : "bad");

  return (
    <>
      <GovCard style={{ marginTop: 14 }}>
        <GovSectionHead
          title="Data connectors"
          description="Catalogs for live core systems, transaction databases and document repositories."
          actions={
            <>
              <GovButton tone="warning" onClick={handleTraceDataLeakage}>
                Trace data leakage
              </GovButton>
              <GovButton tone="info" variant="primary" onClick={() => setShowConnectorModal(true)}>
                Register data connector
              </GovButton>
            </>
          }
        />

        <GovNotice tone="info">
          Sync and Force secure sync all pull content from each connector's source system and index it into retrieval (real Postgres queries, HTTP feeds, or S3/MinIO objects),
          in addition to a background sync every hour for approved connectors. Rejecting or expiring a connector immediately excludes its already-synced content from retrieval.
          Freshness and boundary below reflect a real reachability check, not a simulation.
        </GovNotice>

        {displayedDataConnectors.length > 0 && (
          <>
        <div className="gov-topo__head">
          <h3 className="gov-subsection__title" style={{ margin: 0 }}>Live sync topology</h3>
          <div className="gov-row-actions">
            <GovButton onClick={handleForceSecureSyncAll} disabled={isSyncingAll}>
              {isSyncingAll ? "Syncing…" : "Force secure sync all"}
            </GovButton>
            <GovButton onClick={() => setTopologyCollapsed(!topologyCollapsed)}>{topologyCollapsed ? "Show map" : "Hide map"}</GovButton>
          </div>
        </div>

        {isSyncingAll && <GovNotice tone="info">{syncAllStep}</GovNotice>}

        {/* Every node and label comes from this tenant's registered connectors and their last real health check and sync result. */}
        {!topologyCollapsed && (
            <div className="gov-topo">
              {/* Connectors sit in one row across the top (scrolling sideways, never wrapping, so lines never cross unrelated rows); each has its own line dropping into the single Retrieval Index below. The lines are SVG paths measured from each node's real position. */}
              <div style={{ overflowX: "auto" }}>
                <div ref={topologyContainerRef} style={{ position: "relative", minWidth: "100%", width: "max-content" }}>
                  <svg style={{ position: "absolute", inset: 0, width: "100%", height: "100%", pointerEvents: "none" }} aria-hidden="true">
                    <defs>
                      <marker id="topology-arrow-active" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                        <path d="M0,0 L10,5 L0,10 z" style={{ fill: "var(--gov-success)" }} />
                      </marker>
                      <marker id="topology-arrow-idle" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                        <path d="M0,0 L10,5 L0,10 z" style={{ fill: "var(--text-muted)" }} />
                      </marker>
                    </defs>
                    {topologyEdges.map((edge) => (
                      <path
                        key={edge.id}
                        d={edge.path}
                        fill="none"
                        style={{ stroke: edge.synced ? "var(--gov-success)" : "var(--text-muted)" }}
                        strokeWidth={2}
                        strokeLinecap="round"
                        markerEnd={edge.synced ? "url(#topology-arrow-active)" : "url(#topology-arrow-idle)"}
                      />
                    ))}
                  </svg>
                  <div className="gov-topo__layout">
                    <div className="gov-topo__row">
                      {displayedDataConnectors.map((conn) => {
                        const health = connectorHealthById[conn.id];
                        return (
                          <div
                            key={conn.id}
                            className="gov-topo__node"
                            data-state={nodeState(health)}
                            ref={(el) => {
                              if (el) topologyRowRefs.current.set(conn.id, el);
                              else topologyRowRefs.current.delete(conn.id);
                            }}
                          >
                            <strong className="gov-topo__name" title={conn.name}>
                              {conn.name}
                            </strong>
                            <span className="gov-topo__meta gov-mono">{conn.type}</span>
                            <span className="gov-topo__meta">{health ? `${health.status}${health.latencyMs !== undefined ? ` · ${health.latencyMs}ms` : ""}` : "Not checked"}</span>
                            <span className="gov-topo__meta">{conn.lastSyncedAt ? `${conn.lastSyncResult?.recordsIndexed ?? 0} synced` : "Not synced"}</span>
                          </div>
                        );
                      })}
                    </div>
                    {/* The single destination every connector's sync writes into (connector-sync.ts, retrievalProvider.upsertDocuments). */}
                    <div ref={topologyIndexRef} className="gov-topo__node" data-state="index">
                      <strong className="gov-topo__name">Retrieval index</strong>
                      <span className="gov-topo__meta">{totalIndexed} record(s) synced in</span>
                    </div>
                  </div>
                </div>
              </div>
              <p className="gov-meta" style={{ margin: "10px 0 0" }}>
                Node status and latency come from each connector's last health check (Sync); the synced counts come from each connector's last sync into retrieval.
              </p>
            </div>
        )}
          </>
        )}

        {displayedDataConnectors.length === 0 ? (
          <GovEmpty>No data connectors registered. Mount database connectors for transaction feeds or policy directories, with maker-checker controls.</GovEmpty>
        ) : (
          <GovTable minWidth={980}>
            <thead>
              <tr>
                <th>Connector</th>
                <th>Type and config</th>
                <th>Purpose</th>
                <th>Freshness</th>
                <th>Boundary</th>
                <th>Approval</th>
                <th aria-label="Actions" />
              </tr>
            </thead>
            <tbody>
              {displayedDataConnectors.map((conn) => {
                const health = connectorHealthById[conn.id];
                return (
                  <tr key={conn.id}>
                    <td>
                      <strong>{conn.name}</strong>
                      <div className="gov-meta gov-mono" style={{ margin: "2px 0 0" }}>{conn.id}</div>
                    </td>
                    <td>
                      <GovPill tone="neutral">{conn.type.toUpperCase()}</GovPill>
                      <div className="gov-meta gov-mono" style={{ margin: "4px 0 0" }}>
                        {configText(conn.config, "host") || "localhost"} · {configText(conn.config, "database") || "db"}
                      </div>
                    </td>
                    <td>
                      <div>{conn.purpose}</div>
                      <div className="gov-meta" style={{ margin: "2px 0 0" }}>Owner: {conn.sourceOwner} · TTL: {conn.retention}</div>
                    </td>
                    <td>
                      {!health ? (
                        <GovPill tone="neutral">Not checked</GovPill>
                      ) : (
                        <GovPill tone={health.status === "CONNECTED" ? "success" : "warning"} title={health.evidence.join(" ")} dot>
                          {health.status === "CONNECTED" ? "Reliable" : health.status}
                        </GovPill>
                      )}
                      <div className="gov-meta" style={{ margin: "4px 0 0" }}>
                        {health?.latencyMs !== undefined ? `Sync delay ${health.latencyMs}ms` : "Not yet measured"} · {health ? `checked ${new Date(health.checkedAt).toLocaleTimeString()}` : "never checked"}
                      </div>
                      <div className="gov-meta" style={{ margin: "2px 0 0" }} title={conn.lastSyncResult?.message}>
                        {conn.lastSyncedAt ? `Synced ${new Date(conn.lastSyncedAt).toLocaleString()}: ${conn.lastSyncResult?.recordsIndexed ?? 0} record(s)` : "Never synced into retrieval"}
                      </div>
                    </td>
                    <td>
                      <GovPill tone={!health ? "neutral" : health.status === "CONNECTED" ? "success" : "danger"}>
                        {!health ? "Unchecked" : health.status === "CONNECTED" ? "Secured" : "Unreachable"}
                      </GovPill>
                      <div className="gov-meta" style={{ margin: "4px 0 0" }}>
                        {!health ? "Run Sync to verify" : health.status === "CONNECTED" ? "Connectivity verified" : "Connectivity failed"}
                      </div>
                    </td>
                    <td>
                      <GovPill tone={conn.approvalStatus === "APPROVED" ? "success" : "warning"}>{conn.approvalStatus}</GovPill>
                      {conn.status === "EXPIRED" && (
                        <div style={{ marginTop: 4 }}>
                          <GovPill tone="warning" title="Retention window elapsed: auto-expired by the daily purge job.">
                            EXPIRED
                          </GovPill>
                        </div>
                      )}
                    </td>
                    <td>
                      <div className="gov-row-actions">
                        {conn.approvalStatus === "PENDING" ? (
                          <GovButton
                            onClick={() => {
                              setSelectedConnectorForApproval(conn);
                              // Pre-filled with the signed-in admin's id; still an editable field so another reviewer can be entered.
                              setApprovalActorId(currentActorId);
                              setShowApprovalModal(true);
                            }}
                          >
                            Review
                          </GovButton>
                        ) : (
                          <GovButton
                            onClick={() => handleSyncConnector(conn)}
                            disabled={connectorSyncingId === conn.id || conn.approvalStatus !== "APPROVED" || conn.status !== "ACTIVE"}
                            title={
                              conn.approvalStatus !== "APPROVED"
                                ? "Only approved connectors can sync."
                                : conn.status !== "ACTIVE"
                                  ? `Connector is ${conn.status}: cannot sync.`
                                  : conn.type === "core_banking" || conn.type === "data_warehouse"
                                    ? "Re-read this database's schema: the tables and columns live queries are written against."
                                    : "Pull real content from this connector into retrieval."
                            }
                          >
                            {connectorSyncingId === conn.id ? "Syncing…" : "Sync"}
                          </GovButton>
                        )}
                        {(conn.type === "core_banking" || conn.type === "data_warehouse") && (
                          <GovButton title="Tables and collections the model can query live." onClick={() => void openConnectorSchema(conn)}>
                            Schema
                          </GovButton>
                        )}
                        <GovButton title="Add or correct config fields (the host, an API's records path) without losing approval status." onClick={() => openConnectorConfigEditor(conn)}>
                          Config
                        </GovButton>
                        <GovButton tone="danger" title="Permanently delete this connector and its synced content" onClick={() => handleDeleteDataConnector(conn.id, conn.name)}>
                          Delete
                        </GovButton>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </GovTable>
        )}
      </GovCard>

      {schemaConnector && (
        <GovernanceModal title={`Live query schema — ${schemaConnector.name}`} onClose={() => setSchemaConnector(null)}>
            <p className="panel__subtitle">
              Questions about this data are answered by the conversation's model writing a read-only query against these tables. Sync refreshes the schema.
            </p>
            {connectorSchemaError ? (
              <div className="alert alert--danger">{connectorSchemaError}</div>
            ) : !connectorSchema ? (
              <div style={{ display: "grid", gap: "8px" }} aria-busy="true" aria-label="Loading schema">
                {[0, 1, 2].map((index) => <SkeletonBox key={index} height="34px" />)}
              </div>
            ) : !connectorSchema.enabled ? (
              <p className="panel__subtitle">Live database querying is not enabled on this deployment (FEDERIS_DATABASE_QUERY_ENABLED).</p>
            ) : !connectorSchema.queryable ? (
              <p className="panel__subtitle">This connector has no host, database and username to query with (a mongodb+srv:// address can't be queried live — register the cluster's host instead).</p>
            ) : !connectorSchema.linked ? (
              <p className="panel__subtitle">
                {schemaConnector.approvalStatus === "APPROVED"
                  ? "Not linked yet — run Sync to read this database's schema."
                  : "Linked once a checker approves this connector."}
              </p>
            ) : (
              <>
                <div style={{ display: "flex", gap: "8px", flexWrap: "wrap", marginBottom: "12px", fontSize: "0.8rem" }}>
                  <span className={`badge ${connectorSchema.status === "active" ? "badge--success" : "badge--warning"}`}>{connectorSchema.status}</span>
                  <span style={{ color: "var(--text-muted)" }}>
                    {connectorSchema.tables.length} table(s)/collection(s)
                    {connectorSchema.lastSchemaSyncAt ? ` · schema read ${new Date(connectorSchema.lastSchemaSyncAt).toLocaleString()}` : ""}
                  </span>
                </div>
                {connectorSchema.tables.length === 0 ? (
                  <p className="panel__subtitle">No tables were found — check the database user can read them, then Sync again.</p>
                ) : (
                  <div className="table-container" style={{ maxHeight: "320px", overflowY: "auto" }}>
                    <table className="data-table">
                      <thead>
                        <tr>
                          <th>Schema</th>
                          <th>Table / collection</th>
                          <th>Rows (est.)</th>
                        </tr>
                      </thead>
                      <tbody>
                        {connectorSchema.tables.map((table) => (
                          <tr key={`${table.schemaName}.${table.tableName}`}>
                            <td style={{ fontFamily: "var(--font-family-mono)", fontSize: "0.75rem" }}>{table.schemaName}</td>
                            <td style={{ fontFamily: "var(--font-family-mono)", fontSize: "0.75rem" }}>{table.tableName}</td>
                            <td style={{ fontSize: "0.75rem" }}>{table.rowCountEstimate ?? "—"}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </>
            )}
        </GovernanceModal>
      )}

      {showConnectorModal && (
        <GovernanceModal title="Register Secure Data Connector" onClose={() => setShowConnectorModal(false)}>
            <p className="panel__subtitle">Establish ingestion hooks into core databases or policy vaults with zero-copyleft controls.</p>

            <form onSubmit={handleRegisterConnector}>
              <div className="form-section">
                <h3 className="form-section-title">Connector Profile</h3>
                <div className="form-section-fields">
                  <div className="form-group">
                    <label className="form-label">Connector Name</label>
                    <input
                      type="text"
                      className="form-input"
                      placeholder="e.g. Core Credit Database Link"
                      value={newConnectorName}
                      onChange={(e) => setNewConnectorName(e.target.value)}
                    />
                  </div>

                  <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "16px" }}>
                    <div className="form-group">
                      <label className="form-label">Connector Type</label>
                      <select
                        className="form-select"
                        value={newConnectorType}
                        onChange={(e) => { setNewConnectorType(e.target.value as typeof newConnectorType); setConnectorTestResult(null); }}
                      >
                        <option value="core_banking">Core Banking (Relational)</option>
                        <option value="aml">AML Alert Feed (API)</option>
                        <option value="data_warehouse">Data Warehouse</option>
                        <option value="document_store">Document Store</option>
                        <option value="policy_repo">Policy Repository (Object Storage)</option>
                        <option value="geospatial">Geospatial Adapter</option>
                        <option value="isr_radar">ISR / Radar Feed</option>
                        <option value="partner_intel">Partner Intelligence Feed</option>
                        <option value="incident_management">Incident Management</option>
                        <option value="helpline_case">Helpline / Case System</option>
                        <option value="emergency_resource">Emergency Resource Inventory</option>
                        <option value="public_source_monitor">Public Source Monitor</option>
                        <option value="ticketing_case">Ticketing / Case System</option>
                      </select>
                    </div>

                    <div className="form-group">
                      <label className="form-label">Target Data Owner</label>
                      <input
                        type="text"
                        className="form-input"
                        placeholder="e.g. Chief Risk Officer"
                        value={newConnectorOwner}
                        onChange={(e) => setNewConnectorOwner(e.target.value)}
                      />
                    </div>
                  </div>
                </div>
              </div>

              <div className="form-section">
                <h3 className="form-section-title">Network & Credentials</h3>
                <div className="form-section-fields">
                  {/* Relational DB / Data Warehouse types */}
                  {(newConnectorType === "core_banking" || newConnectorType === "data_warehouse") && (
                    <>
                      <div className="form-group">
                        <label className="form-label">Database Engine</label>
                        <select
                          className="form-input"
                          value={newConnectorDbEngine}
                          onChange={(e) => {
                            const engine = e.target.value as "postgres" | "mongodb";
                            setNewConnectorDbEngine(engine);
                            setNewConnectorPort(engine === "mongodb" ? "27017" : "5432");
                            setConnectorTestResult(null);
                          }}
                        >
                          <option value="postgres">PostgreSQL (or Postgres-wire compatible)</option>
                          <option value="mongodb">MongoDB</option>
                        </select>
                      </div>

                      <div style={{ display: "grid", gridTemplateColumns: "2fr 1fr", gap: "16px" }}>
                        <div className="form-group">
                          <label className="form-label">Endpoint Host Address</label>
                          <input
                            type="text"
                            className="form-input"
                            placeholder={newConnectorDbEngine === "mongodb" ? "e.g. cluster0.mongodb.net" : "e.g. db.internal.bank"}
                            value={newConnectorHost}
                            onChange={(e) => { setNewConnectorHost(e.target.value); setConnectorTestResult(null); }}
                          />
                        </div>

                        <div className="form-group">
                          <label className="form-label">Port</label>
                          <input
                            type="text"
                            className="form-input"
                            placeholder={newConnectorDbEngine === "mongodb" ? "27017" : "5432"}
                            value={newConnectorPort}
                            onChange={(e) => { setNewConnectorPort(e.target.value); setConnectorTestResult(null); }}
                          />
                        </div>
                      </div>

                      {newConnectorDbEngine === "mongodb" && (
                        <p style={{ margin: "-8px 0 8px", fontSize: "0.7rem", color: "var(--text-muted)" }}>
                          For MongoDB Atlas (mongodb+srv://) or any full connection string, paste it into Host and leave Port blank — a value that already looks like a full mongodb:// / mongodb+srv:// URI is used as-is.
                        </p>
                      )}

                      <div className="form-group">
                        <label className="form-label">Database Name</label>
                        <input
                          type="text"
                          className="form-input"
                          placeholder="e.g. accounts_prod"
                          value={newConnectorDatabase}
                          onChange={(e) => { setNewConnectorDatabase(e.target.value); setConnectorTestResult(null); }}
                        />
                      </div>

                      <div className="form-group">
                        <label className="form-label" style={{ display: "flex", alignItems: "center", gap: "8px", cursor: "pointer" }}>
                          <input
                            type="checkbox"
                            checked={newConnectorSsl}
                            onChange={(e) => { setNewConnectorSsl(e.target.checked); setConnectorTestResult(null); }}
                          />
                          Requires SSL/TLS
                        </label>
                        <p style={{ margin: "4px 0 0", fontSize: "0.7rem", color: "var(--text-muted)" }}>
                          {newConnectorDbEngine === "mongodb"
                            ? "Check this for MongoDB Atlas and other managed clusters that enforce TLS server-side. Leave unchecked for on-prem/self-hosted MongoDB without TLS."
                            : "Check this for managed Postgres (Azure Database for PostgreSQL, RDS, Supabase, etc.) — these enforce SSL server-side and the connection fails with a \"no encryption\" error otherwise. Leave unchecked for on-prem/self-hosted databases without TLS."}
                        </p>
                      </div>

                      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "16px" }}>
                        <div className="form-group">
                          <label className="form-label">Username</label>
                          <input
                            type="text"
                            className="form-input"
                            placeholder="db_user"
                            value={newConnectorUsername}
                            onChange={(e) => { setNewConnectorUsername(e.target.value); setConnectorTestResult(null); }}
                          />
                        </div>

                        <div className="form-group">
                          <LabelWithHelp label="Password" tooltip={newConnectorDbEngine === "mongodb" ? "Asked fresh every time — never stored on this form after submission. Used to actually connect and run a real ping when you test the connection." : "Asked fresh every time — never stored on this form after submission. Used to actually connect and run SELECT 1 when you test the connection."} />
                          <input
                            type="password"
                            className="form-input"
                            placeholder="••••••••"
                            autoComplete="new-password"
                            value={newConnectorPassword}
                            onChange={(e) => { setNewConnectorPassword(e.target.value); setConnectorTestResult(null); }}
                          />
                        </div>
                      </div>

                      <div className="form-group">
                        <label className="form-label">Secret Manager Key Reference (optional, for audit record)</label>
                        <input
                          type="text"
                          className="form-input"
                          placeholder="e.g. aws/secretsmanager/db-password"
                          value={newConnectorSecretRef}
                          onChange={(e) => setNewConnectorSecretRef(e.target.value)}
                        />
                      </div>

                      <p className="panel__subtitle" style={{ fontSize: "0.75rem", margin: 0 }}>
                        This database isn't copied into the knowledge base. Once a checker approves the connector, its schema is read and each question is answered by the conversation's model writing a read-only query against it, using the read-only user above.
                      </p>
                    </>
                  )}

                  {/* API / Feed types */}
                  {(newConnectorType === "aml" || newConnectorType === "helpline_case" || newConnectorType === "ticketing_case" || newConnectorType === "incident_management") && (
                    <>
                      <div className="form-group">
                        <label className="form-label">Base API URL / Endpoint</label>
                        <input
                          type="text"
                          className="form-input"
                          placeholder="https://api.internal.bank/v1"
                          value={newConnectorApiUrl}
                          onChange={(e) => { setNewConnectorApiUrl(e.target.value); setConnectorTestResult(null); }}
                        />
                      </div>

                      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "16px" }}>
                        <div className="form-group">
                          <label className="form-label">HTTP Method</label>
                          <select
                            className="form-select"
                            value={newConnectorHttpMethod}
                            onChange={(e) => setNewConnectorHttpMethod(e.target.value)}
                          >
                            <option value="GET">GET</option>
                            <option value="POST">POST (search-style API)</option>
                          </select>
                        </div>

                        <div className="form-group">
                          <label className="form-label">Auth Type</label>
                          <select
                            className="form-select"
                            value={newConnectorAuthType}
                            onChange={(e) => { setNewConnectorAuthType(e.target.value); setConnectorTestResult(null); }}
                          >
                            <option value="None">None</option>
                            <option value="OAuth2">OAuth2 access token</option>
                            <option value="API Key">API Key</option>
                            <option value="Bearer Token">Bearer Token</option>
                            <option value="Basic Auth">Basic Auth</option>
                          </select>
                        </div>
                      </div>

                      {(newConnectorAuthType === "Bearer Token" || newConnectorAuthType === "API Key" || newConnectorAuthType === "OAuth2") && (
                        <div className="form-group">
                          <LabelWithHelp
                            label={newConnectorAuthType === "API Key" ? "API Key" : "Access Token"}
                            tooltip={
                              newConnectorAuthType === "API Key"
                                ? "Sent in the header named below on every test and sync. Stored with the connector so Sync can authenticate."
                                : "Sent as an Authorization: Bearer header on every test and sync. Stored with the connector so Sync can authenticate."
                            }
                          />
                          <input
                            type="password"
                            className="form-input"
                            placeholder="••••••••"
                            autoComplete="new-password"
                            value={newConnectorAuthToken}
                            onChange={(e) => { setNewConnectorAuthToken(e.target.value); setConnectorTestResult(null); }}
                          />
                        </div>
                      )}

                      {newConnectorAuthType === "API Key" && (
                        <div className="form-group">
                          <LabelWithHelp label="API Key Header" tooltip="The request header the API reads the key from — X-API-Key for most services; some use api-key, Ocp-Apim-Subscription-Key or another name." />
                          <input
                            type="text"
                            className="form-input"
                            placeholder="X-API-Key"
                            autoComplete="off"
                            value={newConnectorApiKeyHeader}
                            onChange={(e) => { setNewConnectorApiKeyHeader(e.target.value); setConnectorTestResult(null); }}
                          />
                        </div>
                      )}

                      {newConnectorHttpMethod === "POST" && (
                        <div className="form-group">
                          <LabelWithHelp label="Request Body (optional JSON)" tooltip='Sent with every POST — e.g. {"status":"open","limit":500} for a search-style API.' />
                          <textarea
                            className="form-input"
                            placeholder='{"status":"open"}'
                            style={{ fontFamily: "var(--font-family-mono)", fontSize: "0.75rem", height: "60px" }}
                            value={newConnectorRequestBody}
                            onChange={(e) => { setNewConnectorRequestBody(e.target.value); setConnectorTestResult(null); }}
                          />
                        </div>
                      )}

                      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "16px" }}>
                        <div className="form-group">
                          <LabelWithHelp label="Records Path (optional)" tooltip="Where the list of records sits in the response, when it isn't a top-level array or data / items / records / results — e.g. payload.cases." />
                          <input
                            type="text"
                            className="form-input"
                            placeholder="e.g. payload.cases"
                            autoComplete="off"
                            value={newConnectorRecordsPath}
                            onChange={(e) => setNewConnectorRecordsPath(e.target.value)}
                          />
                        </div>
                        <div className="form-group">
                          <LabelWithHelp label="Cursor Parameter (optional)" tooltip="For APIs that page with a cursor (nextCursor / nextPageToken in the response): the query parameter the cursor is sent back in, e.g. cursor or pageToken. Next-page links are followed without this." />
                          <input
                            type="text"
                            className="form-input"
                            placeholder="e.g. cursor"
                            autoComplete="off"
                            value={newConnectorCursorParam}
                            onChange={(e) => setNewConnectorCursorParam(e.target.value)}
                          />
                        </div>
                      </div>

                      {newConnectorAuthType === "Basic Auth" && (
                        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "16px" }}>
                          <div className="form-group">
                            <label className="form-label">Username</label>
                            <input
                              type="text"
                              className="form-input"
                              value={newConnectorApiUsername}
                              onChange={(e) => { setNewConnectorApiUsername(e.target.value); setConnectorTestResult(null); }}
                            />
                          </div>
                          <div className="form-group">
                            <label className="form-label">Password</label>
                            <input
                              type="password"
                              className="form-input"
                              placeholder="••••••••"
                              autoComplete="new-password"
                              value={newConnectorApiPassword}
                              onChange={(e) => { setNewConnectorApiPassword(e.target.value); setConnectorTestResult(null); }}
                            />
                          </div>
                        </div>
                      )}

                      <div className="form-group">
                        <label className="form-label">Auth Credentials Reference (optional, for audit record)</label>
                        <input
                          type="text"
                          className="form-input"
                          placeholder="e.g. aws/secretsmanager/api-key or vault/oauth-token"
                          value={newConnectorSecretRef}
                          onChange={(e) => setNewConnectorSecretRef(e.target.value)}
                        />
                      </div>
                    </>
                  )}

                  {/* Object Storage / Document Store types */}
                  {(newConnectorType === "policy_repo" || newConnectorType === "document_store") && (
                    <>
                      <div className="form-group">
                        <label className="form-label">Storage Provider</label>
                        <select
                          className="form-select"
                          value={newConnectorStorageProvider}
                          onChange={(e) => setNewConnectorStorageProvider(e.target.value)}
                        >
                          <option value="AWS S3">AWS S3</option>
                          <option value="Azure Blob">Azure Blob Storage</option>
                          <option value="Local MinIO">Local MinIO</option>
                          <option value="Google Cloud Storage">Google Cloud Storage</option>
                        </select>
                      </div>

                      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "16px" }}>
                        <div className="form-group">
                          <label className="form-label">Bucket / Container Name</label>
                          <input
                            type="text"
                            className="form-input"
                            placeholder="policy-documents-prod"
                            value={newConnectorBucketName}
                            onChange={(e) => { setNewConnectorBucketName(e.target.value); setConnectorTestResult(null); }}
                          />
                        </div>

                        <div className="form-group">
                          <label className="form-label">Region</label>
                          <input
                            type="text"
                            className="form-input"
                            placeholder="us-east-1"
                            value={newConnectorRegion}
                            onChange={(e) => setNewConnectorRegion(e.target.value)}
                          />
                        </div>
                      </div>

                      {(newConnectorStorageProvider === "AWS S3" || newConnectorStorageProvider === "Local MinIO") && (
                        <>
                          {newConnectorStorageProvider === "Local MinIO" && (
                            <div className="form-group">
                              <LabelWithHelp label="Endpoint URL" tooltip="Required for MinIO / any S3-compatible endpoint, e.g. http://localhost:9000. Leave blank for real AWS S3." />
                              <input
                                type="text"
                                className="form-input"
                                placeholder="http://localhost:9000"
                                value={newConnectorEndpointUrl}
                                onChange={(e) => { setNewConnectorEndpointUrl(e.target.value); setConnectorTestResult(null); }}
                              />
                            </div>
                          )}
                          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "16px" }}>
                            <div className="form-group">
                              <LabelWithHelp label="Access Key ID" tooltip="Asked fresh every time — never stored beyond this form. Uses ambient IAM credentials if left blank (AWS S3 only)." />
                              <input
                                type="text"
                                className="form-input"
                                placeholder="Uses ambient IAM credentials if left blank"
                                value={newConnectorAccessKeyId}
                                onChange={(e) => { setNewConnectorAccessKeyId(e.target.value); setConnectorTestResult(null); }}
                              />
                            </div>
                            <div className="form-group">
                              <label className="form-label">Secret Access Key</label>
                              <input
                                type="password"
                                className="form-input"
                                placeholder="••••••••"
                                autoComplete="new-password"
                                value={newConnectorSecretAccessKey}
                                onChange={(e) => { setNewConnectorSecretAccessKey(e.target.value); setConnectorTestResult(null); }}
                              />
                            </div>
                          </div>
                        </>
                      )}

                      {(newConnectorStorageProvider === "Azure Blob" || newConnectorStorageProvider === "Google Cloud Storage") && (
                        <p style={{ fontSize: "0.75rem", color: "var(--text-muted)", margin: "4px 0 0" }}>
                          ⚠ Real connectivity testing isn't implemented yet for {newConnectorStorageProvider} — only AWS S3 and S3-compatible (MinIO) endpoints can be actually verified. The connector can still be registered.
                        </p>
                      )}

                      <div className="form-group">
                        <label className="form-label">IAM Role ARN / Access Key Reference (optional, for audit record)</label>
                        <input
                          type="text"
                          className="form-input"
                          placeholder="arn:aws:iam::123456789:role/S3ReadRole or vault/s3-access-key"
                          value={newConnectorIamRole}
                          onChange={(e) => setNewConnectorIamRole(e.target.value)}
                        />
                      </div>
                    </>
                  )}

                  {/* Default / Fallback for niche types */}
                  {!["core_banking", "data_warehouse", "aml", "helpline_case", "ticketing_case", "incident_management", "policy_repo", "document_store"].includes(newConnectorType) && (
                    <>
                      <div className="form-group">
                        <label className="form-label">Connection String / URI</label>
                        <input
                          type="text"
                          className="form-input"
                          placeholder="e.g. protocol://host:port/resource or custom connection string"
                          value={newConnectorConnectionString}
                          onChange={(e) => { setNewConnectorConnectionString(e.target.value); setConnectorTestResult(null); }}
                        />
                      </div>

                      <div className="form-group">
                        <label className="form-label">Secret Reference (optional, for audit record)</label>
                        <input
                          type="text"
                          className="form-input"
                          placeholder="e.g. vault/connector-credentials"
                          value={newConnectorSecretRef}
                          onChange={(e) => setNewConnectorSecretRef(e.target.value)}
                        />
                      </div>
                      <p style={{ fontSize: "0.75rem", color: "var(--text-muted)", margin: "4px 0 0" }}>
                        This connector type has no specific protocol defined — testing dispatches on the URI scheme (http(s) → real HTTP request, postgres(ql) → real DB connection, anything else → a raw TCP reachability probe of host:port).
                      </p>
                    </>
                  )}

                  <div style={{ marginTop: "12px", display: "flex", alignItems: "center", gap: "12px" }}>
                    <button
                      type="button"
                      className="btn btn--secondary btn--sm"
                      disabled={connectorTesting}
                      onClick={handleTestConnector}
                      style={{minWidth:"max-content"}}
                    >
                      {connectorTesting ? (
                        <><span className="spinner-sm" style={{ width: "12px", height: "12px", border: "2px solid var(--text-muted)", borderTop: "2px solid var(--accent)", borderRadius: "50%", animation: "spin 0.8s linear infinite", display: "inline-block" }}></span> Testing...</>
                      ) : (
                        <>🔌 Test Connection</>
                      )}
                    </button>
                    {connectorTestResult && (
                      <span style={{ fontSize: "0.75rem", color: connectorTestResult.success ? "#22c55e" : "#ef4444" }}>
                        {connectorTestResult.success ? "✓" : "✗"} {connectorTestResult.message}
                      </span>
                    )}
                  </div>
                </div>
              </div>

              <div className="form-section">
                <h3 className="form-section-title">Governance / Compliance Metadata</h3>
                <div className="form-section-fields">
                  <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "16px" }}>
                    <div className="form-group">
                      <label className="form-label">Tenant Identification</label>
                      <input
                        type="text"
                        className="form-input"
                        placeholder="e.g. BankHQ"
                        value={newConnectorTenant}
                        onChange={(e) => setNewConnectorTenant(e.target.value)}
                      />
                    </div>

                    <div className="form-group">
                      <label className="form-label">Department (optional)</label>
                      <DepartmentAutocomplete
                        value={newConnectorDepartment}
                        onChange={setNewConnectorDepartment}
                        options={departmentsList}
                        placeholder="Search department... (optional)"
                      />
                    </div>

                    <div className="form-group">
                      <label className="form-label">Workspace (optional)</label>
                      <input
                        type="text"
                        className="form-input"
                        placeholder="optional — leave blank for global"
                        value={newConnectorWorkspace}
                        onChange={(e) => setNewConnectorWorkspace(e.target.value)}
                      />
                    </div>

                    <div className="form-group">
                      <label className="form-label">Data Domain (optional)</label>
                      <input
                        type="text"
                        className="form-input"
                        placeholder="e.g. transactions (optional)"
                        value={newConnectorDomain}
                        onChange={(e) => setNewConnectorDomain(e.target.value)}
                      />
                    </div>
                  </div>

                  <p style={{ fontSize: "0.75rem", color: "var(--text-muted)", margin: "8px 0 0", lineHeight: 1.4 }}>
                    Department, Data Domain, and Workspace are all optional. If none of the three are set, this connector&apos;s synced documents are <strong>global</strong> — groundable by any authenticated user in the tenant.
                  </p>

                  <div className="form-group">
                    <label className="form-label">Purpose of Processing</label>
                    <input
                      type="text"
                      className="form-input"
                      placeholder="e.g. credit underwriting scoring RAG ingestion"
                      value={newConnectorPurpose}
                      onChange={(e) => setNewConnectorPurpose(e.target.value)}
                    />
                  </div>

                  <div className="form-group" style={{ marginBottom: 0, maxWidth: "260px" }}>
                    <LabelWithHelp label="Data Retention (TTL)" tooltip="Enforced by a daily purge job, same as document sources' retention: once this window elapses, the connector is automatically marked EXPIRED and stops being usable. Choose Indefinite to skip automatic expiry." />
                    <select
                      className="form-select"
                      value={newConnectorRetention}
                      onChange={(e) => setNewConnectorRetention(e.target.value)}
                    >
                      <option value="1 Year">1 Year</option>
                      <option value="5 Years">5 Years</option>
                      <option value="7 Years">7 Years</option>
                      <option value="10 Years">10 Years</option>
                      <option value="Indefinite">Indefinite / Until Revoked</option>
                    </select>
                  </div>
                </div>
              </div>

              <button
                type="submit"
                className="btn btn--primary gov-submit"
                disabled={isRegisteringConnector}
              >
                {isRegisteringConnector ? (
                  <span style={{ display: "inline-flex", alignItems: "center", gap: "6px", justifyContent: "center" }}>
                    <span style={{ width: "12px", height: "12px", border: "2px solid rgba(255,255,255,0.4)", borderTopColor: "#fff", borderRadius: "50%", animation: "spin 0.8s linear infinite", display: "inline-block" }} />
                    Registering Data Connector...
                  </span>
                ) : (
                  "Register Data Connector (Pending Checker Approval)"
                )}
              </button>
            </form>
        </GovernanceModal>
      )}

      {showApprovalModal && selectedConnectorForApproval && (
        <GovernanceModal title="Maker-Checker Indexing Approval" onClose={() => { setShowApprovalModal(false); setSelectedConnectorForApproval(null); }}>
            <p className="panel__subtitle">Reviewing proposed indexing hooks for data localization & classification boundaries compliance.</p>

            <div style={{ padding: "16px", background: "var(--surface-nested)", border: "1px solid var(--glass-border)", borderRadius: "8px", marginBottom: "16px" }}>
              <div style={{ fontSize: "0.75rem", color: "var(--accent-orange)", fontFamily: "var(--font-family-mono)", marginBottom: "4px" }}>CONNECTOR DETAILS</div>
              <strong style={{ fontSize: "1rem", color: "var(--text-primary)" }}>{selectedConnectorForApproval.name}</strong>
              <div style={{ fontSize: "0.8rem", color: "var(--text-secondary)", marginTop: "4px" }}>
                Type: {selectedConnectorForApproval.type.toUpperCase()} | Host: {configText(selectedConnectorForApproval.config, "host")}
              </div>
              <div style={{ fontSize: "0.8rem", color: "var(--text-secondary)", marginTop: "2px" }}>
                Purpose: {selectedConnectorForApproval.purpose}
              </div>
            </div>

            <div className="form-group">
              <label className="form-label">Reviewer / Approver Actor ID</label>
              <input
                type="text"
                className="form-input"
                placeholder="e.g. risk_compliance_officer_1"
                value={approvalActorId}
                onChange={(e) => setApprovalActorId(e.target.value)}
              />
            </div>

            <div className="form-group">
              <label className="form-label">Review Assessment / Audit Reason</label>
              <textarea
                className="form-textarea"
                rows={3}
                placeholder="Declare evidence validation checks performed..."
                value={approvalReason}
                onChange={(e) => setApprovalReason(e.target.value)}
              />
            </div>

            <div style={{ display: "flex", gap: "12px", marginTop: "20px" }}>
              <button
                type="button"
                className="btn btn--danger"
                style={{ flex: 1 }}
                disabled={Boolean(approvingConnectorId)}
                onClick={() => handleApproveConnector(false)}
              >
                {approvingConnectorId === `${selectedConnectorForApproval.id}:reject` ? (
                  <span style={{ display: "inline-flex", alignItems: "center", gap: "6px", justifyContent: "center" }}>
                    <span style={{ width: "12px", height: "12px", border: "2px solid rgba(255,255,255,0.4)", borderTopColor: "#fff", borderRadius: "50%", animation: "spin 0.8s linear infinite", display: "inline-block" }} />
                    Processing...
                  </span>
                ) : (
                  "Reject & Block Indexing"
                )}
              </button>
              <button
                type="button"
                className="btn btn--primary"
                style={{ flex: 1 }}
                disabled={Boolean(approvingConnectorId)}
                onClick={() => handleApproveConnector(true)}
              >
                {approvingConnectorId === `${selectedConnectorForApproval.id}:approve` ? (
                  <span style={{ display: "inline-flex", alignItems: "center", gap: "6px", justifyContent: "center" }}>
                    <span style={{ width: "12px", height: "12px", border: "2px solid rgba(255,255,255,0.4)", borderTopColor: "#fff", borderRadius: "50%", animation: "spin 0.8s linear infinite", display: "inline-block" }} />
                    Approving...
                  </span>
                ) : (
                  "Approve & Start Indexing"
                )}
              </button>
            </div>
        </GovernanceModal>
      )}

      {connectorBeingConfigured && (
        <GovernanceModal title="Edit Connector Config" onClose={() => !configEditorSaving && setConnectorBeingConfigured(null)}>
            <p className="panel__subtitle">
              {connectorBeingConfigured.name} ({connectorBeingConfigured.type}). Edits merge into the existing config —
              adding or changing a key here updates it, but removing a key from this JSON won't delete it from what's
              stored. Approval status and history are untouched.
            </p>
            {(connectorBeingConfigured.type === "core_banking" || connectorBeingConfigured.type === "data_warehouse") && (
              <div style={{ padding: "8px 12px", background: "var(--bg-tertiary)", border: "1px solid var(--glass-border)", borderRadius: "6px", fontSize: "0.75rem", color: "var(--text-muted)", marginBottom: "12px" }}>
                To enable real data sync, add a <code>"query"</code> key with a read-only SELECT statement, e.g.
                <code style={{ display: "block", marginTop: "4px", fontFamily: "var(--font-family-mono)" }}>"query": "SELECT * FROM your_table ORDER BY id LIMIT 500"</code>
              </div>
            )}
            <div className="form-group">
              <label className="form-label">Config (JSON)</label>
              <textarea
                className="form-input"
                style={{ fontFamily: "var(--font-family-mono)", fontSize: "0.75rem", height: "220px" }}
                value={configEditorText}
                onChange={(e) => { setConfigEditorText(e.target.value); setConfigEditorError(null); }}
              />
              {configEditorError && (
                <p style={{ fontSize: "0.75rem", color: "#ef4444", marginTop: "4px" }}>{configEditorError}</p>
              )}
            </div>
            <button
              type="button"
              className="btn btn--primary gov-submit"
              disabled={configEditorSaving || isSavingConnectorConfig}
              onClick={handleSaveConnectorConfig}
            >
              {configEditorSaving || isSavingConnectorConfig ? (
                <span style={{ display: "inline-flex", alignItems: "center", gap: "6px", justifyContent: "center" }}>
                  <span style={{ width: "12px", height: "12px", border: "2px solid rgba(255,255,255,0.4)", borderTopColor: "#fff", borderRadius: "50%", animation: "spin 0.8s linear infinite", display: "inline-block" }} />
                  Saving Config...
                </span>
              ) : (
                "Save Config"
              )}
            </button>
        </GovernanceModal>
      )}
    </>
  );
}
