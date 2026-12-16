import { Fragment, useEffect, useState } from "react";
import type { DocumentSourceConnection, DocumentSourceRegistration, Classification, SourceType } from "@federis/contracts";
import { registerDocumentSource, deleteDocumentSource, uploadDocumentSourceContent, testDocumentSourceConnection, BUILT_IN_DOCUMENT_FORMATS, getDocumentSourceFormats, ingestDocumentSourceRemote, updateDocumentSource, updateDocumentSourceDocument, deleteDocumentSourceDocument, createCustomDocumentType } from "../../lib/api.js";
import { LabelWithHelp, Tooltip } from "../Tooltip.js";
import { DepartmentAutocomplete } from "../DepartmentAutocomplete.js";
import { GovernanceModal } from "../GovernanceModal.js";
import { GovButton, GovCard, GovEmpty, GovPill, GovSectionHead, GovTable } from "../governance-ui.js";
import type { IngestionContext } from "./context.js";

const REGION_LABEL: Record<string, string> = { IN: "IN (India)", US: "US (Partner)", EU: "EU (Europe)", GLOBAL: "Global" };

/** The directory's region: always the tenant's data residency, shown, never chosen. */
export function RegionField({ region }: { region: string | null }) {
  return <div className="gov-readonly">{region ? (REGION_LABEL[region] ?? region) : "Your organisation's region"}</div>;
}

export function DocumentSourcesSection({ ctx }: { ctx: IngestionContext }) {
  const { tenantRegion, showToast, currentActorId, loadData, setError, docSources, setDocSources, customDocumentTypes, setCustomDocumentTypes, departmentsList, dataDomainsList } = ctx;

  const [sourceTitle, setSourceTitle] = useState("");
  const [sourceDept, setSourceDept] = useState("");
  const [sourceDataDomain, setSourceDataDomain] = useState("");
  const [sourceWorkspace, setSourceWorkspace] = useState("");
  const [sourceClass, setSourceClass] = useState<Classification>("SECRET");
  const [sourceType, setSourceType] = useState<SourceType>("RADAR_REPORT");
  // New: Ingest Data Binding

  const [ingestSourceType, setIngestSourceType] = useState<"local_directory" | "s3_blob" | "sftp" | "direct_upload">("direct_upload");
  const [uploadedFiles, setUploadedFiles] = useState<File[]>([]);
  const [documentFormats, setDocumentFormats] = useState<string[]>(BUILT_IN_DOCUMENT_FORMATS);
  useEffect(() => {
    getDocumentSourceFormats().then(setDocumentFormats).catch(() => undefined);
  }, []);

  const [isDragActive, setIsDragActive] = useState(false);

  // Directory listing — which directories' document lists are expanded,
  // and the edit-directory / edit-document modals.

  const [expandedSourceIds, setExpandedSourceIds] = useState<Set<string>>(new Set());

  const toggleSourceExpanded = (sourceId: string) => {
    setExpandedSourceIds((prev) => {
      const next = new Set(prev);
      if (next.has(sourceId)) next.delete(sourceId);
      else next.add(sourceId);
      return next;
    });
  };

  // Region/classification live only on the directory (never per document —
  // see DocumentSourceDocumentSchema's comment) and every document in it
  // inherits them at indexing time. They ARE editable here — department/
  // dataDomain/workspace are not directory concepts at all, only document
  // ones, so this modal never shows them.

  const [editingSource, setEditingSource] = useState<DocumentSourceRegistration | null>(null);
  const [editSourceTitle, setEditSourceTitle] = useState("");
  const [editSourceClass, setEditSourceClass] = useState<Classification>("SECRET");

  const openEditSource = (source: DocumentSourceRegistration) => {
    setEditingSource(source);
    setEditSourceTitle(source.title);
    setEditSourceClass(source.classification);
  };

  const handleUpdateSource = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingSource) return;
    if (!editSourceTitle.trim()) {
      showToast("Directory title is required.", "error");
      return;
    }
    setIsUpdatingSource(true);
    try {
      await updateDocumentSource(editingSource.id, {
        title: editSourceTitle,
        classification: editSourceClass
      });
      // Region/classification gate retrieval, so an edit here has to reach
      // whatever's already indexed immediately, not just the control-plane
      // record — the backend re-indexes the directory synchronously as
      // part of this call (see PATCH .../document-sources/:sourceId).
      showToast("Directory updated — index refreshed to match.", "success");
      setEditingSource(null);
      await loadData(true);
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : "Failed to update directory.", "error");
    } finally {
      setIsUpdatingSource(false);
    }
  };

  // "" means "inherit the directory's value" for each of these — the same
  // convention the backend uses (see DocumentSourceDocumentUpdateRequestSchema).
  // No region/classification here — those are directory-fixed, never
  // edited per document.

  const [editingDocument, setEditingDocument] = useState<{
    sourceId: string;
    documentId: string;
    fileName: string;
  } | null>(null);

  const [editDocDept, setEditDocDept] = useState("");
  const [editDocDataDomain, setEditDocDataDomain] = useState("");
  const [editDocWorkspace, setEditDocWorkspace] = useState("");
  const [editDocType, setEditDocType] = useState<SourceType | "">("");

  const openEditDocument = (sourceId: string, doc: DocumentSourceRegistration["documents"][number]) => {
    setEditingDocument({ sourceId, documentId: doc.id, fileName: doc.fileName });
    setEditDocDept(doc.department ?? "");
    setEditDocDataDomain(doc.dataDomainId ?? "");
    setEditDocWorkspace(doc.workspaceId ?? "");
    setEditDocType(doc.sourceType ?? "");
    setAddingCustomType(false);
    setNewCustomTypeLabel("");
  };

  const handleUpdateDocument = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingDocument) return;
    setIsUpdatingDocument(true);
    try {
      await updateDocumentSourceDocument(editingDocument.sourceId, editingDocument.documentId, {
        ...(editDocDept ? { department: editDocDept } : {}),
        ...(editDocDataDomain ? { dataDomainId: editDocDataDomain } : {}),
        ...(editDocWorkspace ? { workspaceId: editDocWorkspace } : {}),
        ...(editDocType ? { sourceType: editDocType } : {})
      });
      // Department/dataDomain/workspace/type gate retrieval entitlement, so
      // the backend re-indexes this document's directory synchronously as
      // part of this call — the index reflects the edit immediately.
      showToast("Document updated — index refreshed to match.", "success");
      setEditingDocument(null);
      await loadData(true);
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : "Failed to update document.", "error");
    } finally {
      setIsUpdatingDocument(false);
    }
  };

  const handleDeleteDocument = async (sourceId: string, documentId: string, fileName: string) => {
    if (
      !window.confirm(`Remove "${fileName}" from this directory? Its indexed content is purged immediately.`)
    ) {
      return;
    }
    setDeletingDocId(documentId);
    try {
      const updated = await deleteDocumentSourceDocument(sourceId, documentId);
      setDocSources(updated);
      showToast(`"${fileName}" removed and purged from the index.`, "success");
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : "Failed to remove document.", "error");
    } finally {
      setDeletingDocId(null);
    }
  };

  // Saves a custom "Document Type" for this tenant (persisted server-side —
  // see POST /api/admin/document-types) and selects it immediately in
  // whichever Document Type picker the "+ New Type" button was opened from.

  const handleAddCustomType = async (applyTo: (label: string) => void) => {
    const label = newCustomTypeLabel.trim();
    if (!label) {
      showToast("Enter a name for the new document type.", "error");
      return;
    }
    try {
      const result = await createCustomDocumentType(label);
      setCustomDocumentTypes(result.types);
      applyTo(label);
      setNewCustomTypeLabel("");
      setAddingCustomType(false);
      showToast(`"${label}" saved — available for future documents too.`, "success");
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : "Failed to save the custom document type.", "error");
    }
  };

  // Local Directory connector fields

  const [localDirectoryPath, setLocalDirectoryPath] = useState("");
  // S3 / Blob Storage connector fields — a single connection URI (like the
  // original design), parsed server-side into bucket/prefix, plus the
  // access key fields asked for fresh on every ingest. Nothing here is ever
  // stored — credentials are used transiently for the single test/fetch
  // call and discarded (see resolveDocumentSourceConnection).

  const [s3Uri, setS3Uri] = useState("");
  const [s3AccessKeyId, setS3AccessKeyId] = useState("");
  const [s3SecretAccessKey, setS3SecretAccessKey] = useState("");
  // SFTP connector fields — same single-URI shape as S3, plus credentials
  // asked for fresh each time.

  const [sftpUri, setSftpUri] = useState("");
  const [sftpUsername, setSftpUsername] = useState("");
  const [sftpPassword, setSftpPassword] = useState("");
  const [sftpPrivateKey, setSftpPrivateKey] = useState("");
  // Shared connection-test state for the 3 remote connectors

  const [connectionTestResult, setConnectionTestResult] = useState<{
    success: boolean;
    message: string;
    matchedFileCount?: number | undefined;
  } | null>(null);

  const [connectionTesting, setConnectionTesting] = useState(false);

  const buildDocumentSourceConnection = (): DocumentSourceConnection | null => {
    switch (ingestSourceType) {
      case "local_directory":
        return localDirectoryPath.trim()
          ? { sourceType: "local_directory", path: localDirectoryPath.trim() }
          : null;
      case "s3_blob":
        return s3Uri.trim()
          ? {
              sourceType: "s3_blob",
              uri: s3Uri.trim(),
              ...(s3AccessKeyId.trim() ? { accessKeyId: s3AccessKeyId.trim() } : {}),
              ...(s3SecretAccessKey.trim() ? { secretAccessKey: s3SecretAccessKey.trim() } : {})
            }
          : null;
      case "sftp":
        return sftpUri.trim()
          ? {
              sourceType: "sftp",
              uri: sftpUri.trim(),
              ...(sftpUsername.trim() ? { username: sftpUsername.trim() } : {}),
              ...(sftpPassword ? { password: sftpPassword } : {}),
              ...(sftpPrivateKey.trim() ? { privateKey: sftpPrivateKey.trim() } : {})
            }
          : null;
      default:
        return null;
    }
  };

  // The backend now stores one document per real uploaded file under the
  // directory (see POST /api/admin/document-sources/:id/content, called
  // once per staged file — see handleRegisterSource below), so staging
  // several files here is what actually makes "Register Document Source"
  // register a directory of many documents, not one blob per source.

  const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

  const stageFiles = (files: File[]) => {
    const accepted: File[] = [];
    for (const file of files) {
      if (file.size > MAX_UPLOAD_BYTES) {
        showToast(`"${file.name}" is ${(file.size / (1024 * 1024)).toFixed(2)}MB, which exceeds the 10MB upload limit — skipped.`, "error");
        continue;
      }
      accepted.push(file);
    }
    setUploadedFiles((prev) => [...prev, ...accepted]);
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files) {
      stageFiles(Array.from(e.target.files));
    }
  };

  const handleDrag = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (e.type === "dragenter" || e.type === "dragover") {
      setIsDragActive(true);
    } else if (e.type === "dragleave") {
      setIsDragActive(false);
    }
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragActive(false);
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      stageFiles(Array.from(e.dataTransfer.files));
    }
  };

  const removeFile = (index: number) => {
    setUploadedFiles(prev => prev.filter((_, i) => i !== index));
  };
  // New: Retention TTL

  const [dataRetentionTTL] = useState<"1y" | "5y" | "7y" | "10y" | "indefinite">("7y");

  // Modal visibility states

  const [showSourceModal, setShowSourceModal] = useState(false);
  const [showAddDocumentModal, setShowAddDocumentModal] = useState(false);
  const [addDocumentSourceId, setAddDocumentSourceId] = useState<string | null>(null);
  // Tenant-scoped custom "Document Type" entries — offered alongside the
  // built-in options in both the Add Document and Edit Document modals'
  // Document Type selects (see "+ New Type" inline in each).

  const [addingCustomType, setAddingCustomType] = useState(false);
  const [newCustomTypeLabel, setNewCustomTypeLabel] = useState("");
  const [isCreatingDirectory, setIsCreatingDirectory] = useState(false);
  const [isAddingDocs, setIsAddingDocs] = useState(false);
  const [deletingSourceId, setDeletingSourceId] = useState<string | null>(null);
  const [deletingDocId, setDeletingDocId] = useState<string | null>(null);
  const [isUpdatingSource, setIsUpdatingSource] = useState(false);
  const [isUpdatingDocument, setIsUpdatingDocument] = useState(false);

  const handleDeleteDocumentSource = async (sourceId: string, title: string) => {
    if (
      !window.confirm(
        `Permanently delete "${title}"? This removes the source registration and everything it indexed from retrieval — this cannot be undone.`
      )
    ) {
      return;
    }
    setDeletingSourceId(sourceId);
    try {
      const updated = await deleteDocumentSource(sourceId);
      setDocSources(updated);
      showToast(`Document source "${title}" deleted.`, "success");
    } catch (error) {
      showToast(error instanceof Error ? error.message : "Failed to delete document source.", "error");
    } finally {
      setDeletingSourceId(null);
    }
  };

  // Hard-deletes a data connector and its synced retrieval content —
  // irreversible, same confirm-gating as the document-source delete above.

  const retentionDaysFor = (ttl: typeof dataRetentionTTL): number | undefined => {
    switch (ttl) {
      case "1y": return 365;
      case "5y": return 365 * 5;
      case "7y": return 365 * 7;
      case "10y": return 365 * 10;
      case "indefinite": return undefined;
    }
  };

  // Data Connector retention uses a free-text label (kept for display/
  // backward-compat with existing records), so this maps the wizard's own
  // fixed set of options back to a real day count the purge job enforces.
  // Any other/custom string (e.g. an older record) has no computable
  // duration and is treated as indefinite.

  const fileToBase64 = (file: File): Promise<string> =>
    new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const result = reader.result as string;
        // data:<mime>;base64,<payload> — strip the prefix, keep the payload.
        resolve(result.slice(result.indexOf(",") + 1));
      };
      reader.onerror = () => reject(reader.error ?? new Error("Failed to read file."));
      reader.readAsDataURL(file);
    });

  const resetAddDocumentForm = () => {
    setSourceDept("");
    setSourceDataDomain("");
    setSourceWorkspace("");
    setUploadedFiles([]);
    setLocalDirectoryPath("");
    setS3Uri("");
    setS3AccessKeyId("");
    setS3SecretAccessKey("");
    setSftpUri("");
    setSftpUsername("");
    setSftpPassword("");
    setSftpPrivateKey("");
    setConnectionTestResult(null);
    setAddingCustomType(false);
    setNewCustomTypeLabel("");
  };

  const handleTestConnection = async () => {
    const connection = buildDocumentSourceConnection();
    if (!connection) return;
    setConnectionTesting(true);
    setConnectionTestResult(null);
    try {
      const result = await testDocumentSourceConnection(connection);
      setConnectionTestResult(result);
      showToast(result.message, result.success ? "success" : "error");
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "Connection test failed.";
      setConnectionTestResult({ success: false, message });
      showToast(message, "error");
    } finally {
      setConnectionTesting(false);
    }
  };

  // Step 1 of "Register Document Source": creates the directory itself.
  // Only title/region/classification — no documents yet, no department/
  // dataDomain/workspace/type (those are per-document, set in the Add
  // Document modal this opens next). Region/classification are fixed for
  // the directory's whole lifetime once created here.

  const handleCreateDirectory = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!sourceTitle.trim()) {
      showToast("Please fill in Directory Title.", "error");
      return;
    }
    setIsCreatingDirectory(true);
    try {
      setError(null);
      const registered = await registerDocumentSource({
        title: sourceTitle,
        // The server stores the tenant's region whatever is sent here.
        region: (tenantRegion ?? "IN") as "IN" | "US" | "EU",
        classification: sourceClass,
        // Required legacy field with no UI control anymore — each document
        // now carries its own real type (see the Add Document modal); this
        // is only ever used as a directory-level fallback for documents
        // that don't set their own (see buildDocumentsFromSource in
        // ingestion-scheduler.ts).
        sourceType: "INTERNAL_REVIEW_MEMO",
        tags: ["admin-registered"],
        ingestionMode: "airgap-import",
        registeredBy: currentActorId,
        retentionDays: retentionDaysFor(dataRetentionTTL),
        notes: ["Created via admin configurations console."]
      });
      const sourceId = registered.sources[0]?.id;
      setShowSourceModal(false);
      setSourceTitle("");
      await loadData(true);
      if (sourceId) {
        showToast("Directory created — add documents to it.", "success");
        setAddDocumentSourceId(sourceId);
        setShowAddDocumentModal(true);
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Failed to create directory.";
      setError(msg);
      showToast(msg, "error");
    } finally {
      setIsCreatingDirectory(false);
    }
  };

  // Step 2: adds real files (or a remote connector's files) into an
  // existing directory — either right after handleCreateDirectory above, or
  // reopened later via a directory row's "+ Add Document" button.
  // Deliberately not auto-indexed; see the routes' own comments.

  const handleAddDocuments = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!addDocumentSourceId) return;
    if (ingestSourceType === "direct_upload" && uploadedFiles.length === 0) {
      showToast("Please attach at least one file.", "error");
      return;
    }
    const remoteConnection = ingestSourceType !== "direct_upload" ? buildDocumentSourceConnection() : null;
    if (ingestSourceType !== "direct_upload" && !remoteConnection) {
      showToast("Please fill in the connection details.", "error");
      return;
    }
    const documentMeta = {
      ...(sourceDept ? { department: sourceDept } : {}),
      ...(sourceDataDomain ? { dataDomainId: sourceDataDomain } : {}),
      ...(sourceWorkspace ? { workspaceId: sourceWorkspace } : {}),
      sourceType
    };
    setIsAddingDocs(true);
    try {
      setError(null);
      if (ingestSourceType === "direct_upload") {
        // One call per staged file — each appends its own document to the
        // directory (see addDocumentSourceDocument), so a multi-file
        // selection really does add every file, not just the first one.
        for (const file of uploadedFiles) {
          try {
            const contentBase64 = await fileToBase64(file);
            await uploadDocumentSourceContent(addDocumentSourceId, {
              fileName: file.name,
              mimeType: file.type,
              contentBase64,
              ...documentMeta
            });
          } catch (uploadErr: unknown) {
            showToast(
              uploadErr instanceof Error
                ? `"${file.name}" failed to upload: ${uploadErr.message}`
                : `"${file.name}" failed to upload.`,
              "error"
            );
            await loadData(true);
            return;
          }
        }
      } else if (remoteConnection) {
        try {
          await ingestDocumentSourceRemote(addDocumentSourceId, remoteConnection, documentMeta);
        } catch (ingestErr: unknown) {
          showToast(
            ingestErr instanceof Error
              ? `Remote ingestion failed: ${ingestErr.message}`
              : "Remote ingestion failed.",
            "error"
          );
          await loadData(true);
          return;
        }
      }

      showToast("Document(s) added to the directory — run ingestion from Pipeline Ingestion Queue when ready.", "success");
      resetAddDocumentForm();
      setShowAddDocumentModal(false);
      setAddDocumentSourceId(null);
      await loadData(true);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Failed to add documents.";
      setError(msg);
      showToast(msg, "error");
    } finally {
      setIsAddingDocs(false);
    }
  };

  const formatDate = (value: string) => new Date(value).toLocaleDateString();

  return (
    <>
      <GovCard style={{ marginTop: 14 }}>
        <GovSectionHead
          title={
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              Document directories
              <Tooltip text="Document ingestion pipeline that chunks, embeds, and indexes content into the sovereign vector store for retrieval." />
            </span>
          }
          description="Isolated folders registered into policy filters: each holds every real file uploaded or synced into it."
          actions={
            <GovButton tone="info" variant="primary" onClick={() => setShowSourceModal(true)}>
              Register document source
            </GovButton>
          }
        />

        {!docSources?.sources || docSources.sources.length === 0 ? (
          <GovEmpty>No document sources are mounted. Register an air-gapped document directory to map it into a security boundary index.</GovEmpty>
        ) : (
          <GovTable minWidth={760}>
            <thead>
              <tr>
                <th aria-label="Expand" />
                <th>Directory</th>
                <th>Region</th>
                <th>Classification</th>
                <th>Registered</th>
                <th aria-label="Actions" />
              </tr>
            </thead>
            <tbody>
              {docSources.sources.map((src) => {
                const isExpanded = expandedSourceIds.has(src.id);
                const docCount = src.documents.length;
                return (
                  <Fragment key={src.id}>
                    <tr>
                      <td style={{ width: 40 }}>
                        <GovButton
                          aria-expanded={isExpanded}
                          aria-label={`${isExpanded ? "Collapse" : "Expand"} ${src.title}`}
                          title={isExpanded ? "Collapse" : "Show documents in this directory"}
                          onClick={() => toggleSourceExpanded(src.id)}
                        >
                          {isExpanded ? "▾" : "▸"}
                        </GovButton>
                      </td>
                      <td>
                        <strong>{src.title}</strong>
                        <div className="gov-meta" style={{ margin: "2px 0 0" }}>
                          <span className="gov-mono">{src.id}</span> · {src.sourceType} · {docCount} document{docCount === 1 ? "" : "s"}
                        </div>
                      </td>
                      <td>
                        <GovPill tone="neutral">{src.region}</GovPill>
                      </td>
                      <td>
                        <GovPill tone="warning">{src.classification}</GovPill>
                      </td>
                      <td>{formatDate(src.registeredAt)}</td>
                      <td>
                        <div className="gov-row-actions">
                          <GovButton title="Edit this directory's title" onClick={() => openEditSource(src)}>
                            Edit
                          </GovButton>
                          <GovButton
                            title="Add a document to this directory"
                            onClick={() => {
                              setAddDocumentSourceId(src.id);
                              setShowAddDocumentModal(true);
                            }}
                          >
                            + Add document
                          </GovButton>
                          <GovButton
                            tone="danger"
                            title="Permanently delete this source and its indexed content"
                            disabled={deletingSourceId === src.id}
                            onClick={() => void handleDeleteDocumentSource(src.id, src.title)}
                          >
                            {deletingSourceId === src.id ? "Deleting…" : "Delete"}
                          </GovButton>
                        </div>
                      </td>
                    </tr>
                    {isExpanded && (
                      <tr>
                        <td colSpan={6} className="gov-table__nested">
                          <div className="gov-nested">
                          {docCount === 0 ? (
                            <span className="gov-meta" style={{ margin: 0 }}>
                              No documents in this directory yet. Use "+ Add document" to upload files or sync a connector into it.
                            </span>
                          ) : (
                            <table className="gov-table">
                              <thead>
                                <tr>
                                  <th>File name</th>
                                  <th>Source</th>
                                  <th>Document type</th>
                                  <th>Department</th>
                                  <th>Uploaded</th>
                                  <th aria-label="Actions" />
                                </tr>
                              </thead>
                              <tbody>
                                {src.documents.map((doc) => (
                                  <tr key={doc.id}>
                                    <td>{doc.fileName}</td>
                                    <td>
                                      <GovPill tone="neutral">{doc.origin === "upload" ? "Upload" : doc.origin.replace("remote:", "")}</GovPill>
                                    </td>
                                    <td>{doc.sourceType ?? <span className="gov-meta" style={{ margin: 0 }}>inherited ({src.sourceType})</span>}</td>
                                    <td>{doc.department ?? <span className="gov-meta" style={{ margin: 0 }}>{src.department || "Global"}</span>}</td>
                                    <td>{formatDate(doc.uploadedAt)}</td>
                                    <td>
                                      <div className="gov-row-actions">
                                        <GovButton title="Edit this document's department, data domain, workspace and type" onClick={() => openEditDocument(src.id, doc)}>
                                          Edit
                                        </GovButton>
                                        <GovButton
                                          tone="danger"
                                          title="Remove this document from the directory"
                                          disabled={deletingDocId === doc.id}
                                          onClick={() => void handleDeleteDocument(src.id, doc.id, doc.fileName)}
                                        >
                                          {deletingDocId === doc.id ? "Deleting…" : "Delete"}
                                        </GovButton>
                                      </div>
                                    </td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          )}
                          </div>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </GovTable>
        )}
      </GovCard>

      {showSourceModal && (
        <GovernanceModal title="Create Document Directory" onClose={() => setShowSourceModal(false)}>
            <p className="panel__subtitle">
              An isolated folder documents get added into. The region is your organisation's, and the classification is fixed for every document inside it — set it once here.
            </p>

            <form onSubmit={handleCreateDirectory}>
              <div className="form-group">
                <LabelWithHelp label="Directory Title" tooltip="Unique identifier for this directory. Used in audit logs and retrieval attribution." />
                <input
                  type="text"
                  className="form-input"
                  placeholder="e.g., UPI Fraud Analytics Log"
                  value={sourceTitle}
                  onChange={(e) => setSourceTitle(e.target.value)}
                />
              </div>

              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "16px" }}>
                <div className="form-group" style={{ marginBottom: 0 }}>
                  <LabelWithHelp label="Geographic Region" tooltip="The sovereign region where indexed vectors are stored. It is your organisation's data residency region when it has one, and the same for every document in this directory." />
                  <RegionField region={tenantRegion} />
                </div>

                <div className="form-group" style={{ marginBottom: 0 }}>
                  <LabelWithHelp label="Sovereignty Classification" tooltip="Data sensitivity level. Controls which users and clearance levels can retrieve from this directory. Fixed for every document in it — cannot be changed per file." />
                  <select
                    className="form-select"
                    value={sourceClass}
                    onChange={(e) => setSourceClass(e.target.value as Classification)}
                  >
                    <option value="PUBLIC">PUBLIC</option>
                    <option value="CONFIDENTIAL">CONFIDENTIAL</option>
                    <option value="SECRET">SECRET</option>
                    <option value="TOP_SECRET">TOP_SECRET</option>
                  </select>
                </div>
              </div>

              <button type="submit" className="btn btn--primary gov-submit" disabled={isCreatingDirectory || !sourceTitle.trim()}>
                {isCreatingDirectory ? (
                  <span style={{ display: "inline-flex", alignItems: "center", gap: "6px", justifyContent: "center" }}>
                    <span style={{ width: "12px", height: "12px", border: "2px solid rgba(255,255,255,0.4)", borderTopColor: "#fff", borderRadius: "50%", animation: "spin 0.8s linear infinite", display: "inline-block" }} />
                    Creating Directory...
                  </span>
                ) : (
                  "Create Directory →"
                )}
              </button>
            </form>
        </GovernanceModal>
      )}

      {showAddDocumentModal && (
        <GovernanceModal title={`Add Document${ingestSourceType === "direct_upload" && uploadedFiles.length > 1 ? "s" : ""}`} onClose={() => { setShowAddDocumentModal(false); setAddDocumentSourceId(null); resetAddDocumentForm(); }}>
            <p className="panel__subtitle">
              Adding to "{docSources?.sources.find((s) => s.id === addDocumentSourceId)?.title ?? "this directory"}" — the real file name is used as the document's title; no separate title to enter.
            </p>

            <form onSubmit={handleAddDocuments}>
              <div className="form-section">
                <h3 className="form-section-title">Source</h3>
                <div className="form-section-fields">
                  <div className="form-group">
                    <label className="form-label">Source Type</label>
                    <select
                      className="form-select"
                      value={ingestSourceType}
                      onChange={(e) => {
                        setIngestSourceType(e.target.value as typeof ingestSourceType);
                        setConnectionTestResult(null);
                      }}
                    >
                      <option value="direct_upload">Direct File Upload</option>
                      <option value="local_directory">Local Directory</option>
                      <option value="s3_blob">S3 / Blob Storage</option>
                      <option value="sftp">SFTP</option>
                    </select>
                  </div>

                  {ingestSourceType === "direct_upload" && (
                    <div className="form-group" style={{ marginBottom: 0 }}>
                      <label className="form-label">Upload Files</label>
                      <input
                        type="file"
                        id="file-uploader"
                        multiple
                        style={{ display: "none" }}
                        onChange={handleFileChange}
                      />
                      <div
                        onDragEnter={handleDrag}
                        onDragOver={handleDrag}
                        onDragLeave={handleDrag}
                        onDrop={handleDrop}
                        onClick={() => document.getElementById("file-uploader")?.click()}
                        className="gov-dropzone"
                        data-active={isDragActive ? "true" : undefined}
                      >
                        Drag and drop files or <span className="gov-dropzone__link">click to browse</span>
                        <span className="gov-dropzone__hint">Accepts {documentFormats.join(", ")} (max 10MB each) — real file names are kept as-is</span>
                      </div>

                      {uploadedFiles.length > 0 && (
                        <div className="gov-staged">
                          <div className="gov-staged__title">Staged files ({uploadedFiles.length})</div>
                          <div className="gov-staged__list">
                            {uploadedFiles.map((file, idx) => (
                              <div key={idx} className="gov-staged__row">
                                <span className="gov-staged__name">
                                  {file.name} <span className="gov-meta" style={{ margin: 0 }}>({(file.size / (1024 * 1024)).toFixed(2)} MB)</span>
                                </span>
                                <button
                                  type="button"
                                  className="gov-staged__remove"
                                  aria-label={`Remove ${file.name}`}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    removeFile(idx);
                                  }}
                                >
                                  ✕
                                </button>
                              </div>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>
                  )}

                  {ingestSourceType === "local_directory" && (
                    <div className="form-group" style={{ marginBottom: 0 }}>
                      <LabelWithHelp label="Server Directory Path" tooltip="An absolute path on the API server. Only directories under FEDERIS_LOCAL_INGESTION_ALLOWED_ROOTS can be read — this is empty (disabled) by default until an operator opts specific directories in." />
                      <input
                        type="text"
                        className="form-input"
                        placeholder="e.g., /mnt/secure/compliance-corpus/"
                        value={localDirectoryPath}
                        onChange={(e) => { setLocalDirectoryPath(e.target.value); setConnectionTestResult(null); }}
                      />
                    </div>
                  )}

                  {ingestSourceType === "s3_blob" && (
                    <>
                      <div className="form-group" style={{ marginBottom: 0 }}>
                        <LabelWithHelp label="S3 Bucket URI" tooltip="e.g., s3://bank-compliance-vault/rbi-circulars/ — parsed server-side into bucket + prefix." />
                        <input type="text" className="form-input" placeholder="s3://bank-compliance-vault/rbi-circulars/"
                          value={s3Uri} onChange={(e) => { setS3Uri(e.target.value); setConnectionTestResult(null); }} />
                      </div>
                      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "16px", marginTop: "12px" }}>
                        <div className="form-group" style={{ marginBottom: 0 }}>
                          <LabelWithHelp label="Access Key ID (optional)" tooltip="Asked fresh every time — never stored. Uses ambient IAM credentials if left blank." />
                          <input type="text" className="form-input" placeholder="Uses ambient IAM credentials if left blank"
                            value={s3AccessKeyId} onChange={(e) => { setS3AccessKeyId(e.target.value); setConnectionTestResult(null); }} />
                        </div>
                        <div className="form-group" style={{ marginBottom: 0 }}>
                          <label className="form-label">Secret Access Key (optional)</label>
                          <input type="password" className="form-input" placeholder="••••••••"
                            value={s3SecretAccessKey} onChange={(e) => { setS3SecretAccessKey(e.target.value); setConnectionTestResult(null); }} />
                        </div>
                      </div>
                    </>
                  )}

                  {ingestSourceType === "sftp" && (
                    <>
                      <div className="form-group" style={{ marginBottom: 0 }}>
                        <LabelWithHelp label="SFTP Endpoint" tooltip="e.g., sftp://svc-ingest@secure-docs.bankhq.internal:22/ingest/ — parsed server-side into host/port/username/path." />
                        <input type="text" className="form-input" placeholder="sftp://svc-ingest@secure-docs.bankhq.internal:22/ingest/"
                          value={sftpUri} onChange={(e) => { setSftpUri(e.target.value); setConnectionTestResult(null); }} />
                      </div>
                      <div className="form-group" style={{ marginBottom: 0, marginTop: "12px" }}>
                        <LabelWithHelp label="Username" tooltip="Asked fresh every time — never stored. Overrides the URI's username if both are set." />
                        <input type="text" className="form-input"
                          value={sftpUsername} onChange={(e) => { setSftpUsername(e.target.value); setConnectionTestResult(null); }} />
                      </div>
                      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "16px", marginTop: "12px" }}>
                        <div className="form-group" style={{ marginBottom: 0 }}>
                          <label className="form-label">Password (optional)</label>
                          <input type="password" className="form-input" placeholder="••••••••"
                            value={sftpPassword} onChange={(e) => { setSftpPassword(e.target.value); setConnectionTestResult(null); }} />
                        </div>
                        <div className="form-group" style={{ marginBottom: 0 }}>
                          <label className="form-label">Private Key (optional)</label>
                          <textarea className="form-input" placeholder="-----BEGIN OPENSSH PRIVATE KEY-----" style={{ fontFamily: "var(--font-family-mono)", fontSize: "0.7rem", height: "60px" }}
                            value={sftpPrivateKey} onChange={(e) => { setSftpPrivateKey(e.target.value); setConnectionTestResult(null); }} />
                        </div>
                      </div>
                    </>
                  )}

                  {ingestSourceType !== "direct_upload" && (
                    <div style={{ marginTop: "12px", display: "flex", alignItems: "center", gap: "12px" }}>
                      <button
                        type="button"
                        className="btn btn--secondary btn--sm"
                        disabled={connectionTesting || !buildDocumentSourceConnection()}
                        onClick={handleTestConnection}
                      >
                        {connectionTesting ? (
                          <><span className="spinner-sm" style={{ width: "12px", height: "12px", border: "2px solid var(--text-muted)", borderTop: "2px solid var(--accent)", borderRadius: "50%", animation: "spin 0.8s linear infinite", display: "inline-block" }}></span> Testing...</>
                        ) : (
                          <>🔌 Test Connection</>
                        )}
                      </button>
                      {connectionTestResult && (
                        <span style={{ fontSize: "0.75rem", color: connectionTestResult.success ? "#22c55e" : "#ef4444" }}>
                          {connectionTestResult.success ? "✓" : "✗"} {connectionTestResult.message}
                        </span>
                      )}
                    </div>
                  )}
                </div>
              </div>

              <div className="form-section">
                <h3 className="form-section-title">Governance</h3>
                <p className="panel__subtitle" style={{ marginTop: "-4px" }}>
                  Applies to every document added in this step. Region/classification aren't here — they're fixed on the directory itself.
                </p>
                <div className="form-section-fields">
                  <div className="form-group">
                    <label className="form-label">Owning Department (optional)</label>
                    <DepartmentAutocomplete
                      value={sourceDept}
                      onChange={setSourceDept}
                      options={departmentsList}
                      placeholder="Search department... (optional)"
                    />
                  </div>

                  <div className="form-group">
                    <label className="form-label">Data Domain (optional)</label>
                    <select
                      className="form-select"
                      value={sourceDataDomain}
                      onChange={(e) => setSourceDataDomain(e.target.value)}
                    >
                      <option value="">— Select a data domain —</option>
                      {dataDomainsList.map((d) => (
                        <option key={d.domainId} value={d.domainId}>{d.domainName} ({d.domainId})</option>
                      ))}
                    </select>
                    <span style={{ fontSize: "0.7rem", color: "var(--text-muted)", marginTop: "4px", display: "block" }}>
                      Retrieval isolation boundary — controls which users&apos; queries can ground on these documents.
                    </span>
                  </div>

                  <div className="form-group">
                    <label className="form-label">Workspace (optional)</label>
                    <input
                      type="text"
                      className="form-input"
                      placeholder="e.g. workspace_banking_operations (optional)"
                      value={sourceWorkspace}
                      onChange={(e) => setSourceWorkspace(e.target.value)}
                    />
                  </div>

                  <p style={{ fontSize: "0.75rem", color: "var(--text-muted)", margin: "-4px 0 4px", lineHeight: 1.4 }}>
                    Department, Data Domain, and Workspace are all optional. If none of the three are set, these documents are <strong>global</strong> — groundable by any authenticated user in the tenant.
                  </p>

                  <div className="form-group" style={{ marginBottom: 0 }}>
                    <label className="form-label">Document Type</label>
                    <div style={{ display: "flex", gap: "8px" }}>
                      <select
                        className="form-select"
                        style={{ flex: 1 }}
                        value={sourceType}
                        onChange={(e) => setSourceType(e.target.value as SourceType)}
                      >
                        <option value="POLICY_CIRCULAR">RBI Compliance Circular</option>
                        <option value="RADAR_REPORT">Transaction Monitoring Report</option>
                        <option value="INTELLIGENCE_NOTE">Fraud Intelligence Dispatch</option>
                        <option value="INCIDENT_SUMMARY">Incident Summary Archive</option>
                        <option value="MISSION_NOTE">Mission Note</option>
                        <option value="INTERNAL_REVIEW_MEMO">Internal Review Memo</option>
                        <option value="PARTNER_FEED">Partner Feed</option>
                        {customDocumentTypes.map((t) => (
                          <option key={t.id} value={t.label}>{t.label} (custom)</option>
                        ))}
                      </select>
                      <button
                        type="button"
                        className="btn btn--secondary btn--sm"
                        onClick={() => { setAddingCustomType(true); setNewCustomTypeLabel(""); }}
                      >
                        + New Type
                      </button>
                    </div>
                    {addingCustomType && (
                      <div style={{ display: "flex", gap: "8px", marginTop: "8px" }}>
                        <input
                          type="text"
                          className="form-input"
                          style={{ flex: 1 }}
                          placeholder="e.g. Vendor Risk Assessment"
                          value={newCustomTypeLabel}
                          onChange={(e) => setNewCustomTypeLabel(e.target.value)}
                          autoFocus
                        />
                        <button
                          type="button"
                          className="btn btn--primary btn--sm"
                          onClick={() => handleAddCustomType((label) => setSourceType(label))}
                        >
                          Save
                        </button>
                        <button
                          type="button"
                          className="btn btn--secondary btn--sm"
                          onClick={() => { setAddingCustomType(false); setNewCustomTypeLabel(""); }}
                        >
                          Cancel
                        </button>
                      </div>
                    )}
                    <p style={{ fontSize: "0.7rem", color: "var(--text-muted)", marginTop: "4px" }}>
                      A custom type is saved for this tenant and offered again for future documents.
                    </p>
                  </div>
                </div>
              </div>

              <p style={{ fontSize: "0.72rem", color: "var(--text-muted)", marginTop: "4px" }}>
                Documents are added but not indexed automatically — run ingestion from Pipeline Ingestion Queue ("+ Ingest Docs") once you're done adding to this directory.
              </p>

              <button
                type="submit"
                className="btn btn--primary gov-submit"
                disabled={
                  isAddingDocs ||
                  (ingestSourceType === "direct_upload"
                    ? uploadedFiles.length === 0
                    : !connectionTestResult?.success)
                }
              >
                {isAddingDocs ? (
                  <span style={{ display: "inline-flex", alignItems: "center", gap: "6px", justifyContent: "center" }}>
                    <span style={{ width: "12px", height: "12px", border: "2px solid rgba(255,255,255,0.4)", borderTopColor: "#fff", borderRadius: "50%", animation: "spin 0.8s linear infinite", display: "inline-block" }} />
                    Uploading & Adding...
                  </span>
                ) : (
                  "Add to Directory"
                )}
              </button>
            </form>
        </GovernanceModal>
      )}

      {editingSource && (
        <GovernanceModal title="Edit Directory" onClose={() => setEditingSource(null)}>
            <p className="panel__subtitle">Editing "{editingSource.title}". The classification applies to every document inside it — changing it here re-indexes the directory so retrieval enforcement matches immediately.</p>

            <form onSubmit={handleUpdateSource}>
              <div className="form-group">
                <label className="form-label">Directory Title</label>
                <input
                  type="text"
                  className="form-input"
                  value={editSourceTitle}
                  onChange={(e) => setEditSourceTitle(e.target.value)}
                />
              </div>

              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "16px" }}>
                <div className="form-group" style={{ marginBottom: 0 }}>
                  <label className="form-label">Geographic Region</label>
                  <RegionField region={tenantRegion} />
                </div>

                <div className="form-group" style={{ marginBottom: 0 }}>
                  <label className="form-label">Sovereignty Classification</label>
                  <select
                    className="form-select"
                    value={editSourceClass}
                    onChange={(e) => setEditSourceClass(e.target.value as Classification)}
                  >
                    <option value="PUBLIC">PUBLIC</option>
                    <option value="CONFIDENTIAL">CONFIDENTIAL</option>
                    <option value="SECRET">SECRET</option>
                    <option value="TOP_SECRET">TOP_SECRET</option>
                  </select>
                </div>
              </div>

              <p style={{ fontSize: "0.72rem", color: "var(--text-muted)", marginTop: "8px" }}>
                Department/data domain/workspace/type aren't directory settings — they're set per document instead (see each document's own Edit).
              </p>

              <button type="submit" className="btn btn--primary gov-submit" disabled={isUpdatingSource}>
                {isUpdatingSource ? (
                  <span style={{ display: "inline-flex", alignItems: "center", gap: "6px", justifyContent: "center" }}>
                    <span style={{ width: "12px", height: "12px", border: "2px solid rgba(255,255,255,0.4)", borderTopColor: "#fff", borderRadius: "50%", animation: "spin 0.8s linear infinite", display: "inline-block" }} />
                    Saving Changes...
                  </span>
                ) : (
                  "Save Changes"
                )}
              </button>
            </form>
        </GovernanceModal>
      )}

      {editingDocument && (
        <GovernanceModal title="Edit Document" onClose={() => setEditingDocument(null)}>
            <p className="panel__subtitle">{editingDocument.fileName} — region/classification aren't editable here, they're fixed on the directory (edit the directory itself to change those).</p>

            <form onSubmit={handleUpdateDocument}>
              <div className="form-group">
                <label className="form-label">Owning Department (optional)</label>
                <DepartmentAutocomplete value={editDocDept} onChange={setEditDocDept} options={departmentsList} placeholder="Search department... (optional)" />
              </div>

              <div className="form-group">
                <label className="form-label">Data Domain (optional)</label>
                <select
                  className="form-select"
                  value={editDocDataDomain}
                  onChange={(e) => setEditDocDataDomain(e.target.value)}
                >
                  <option value="">— Select a data domain —</option>
                  {dataDomainsList.map((d) => (
                    <option key={d.domainId} value={d.domainId}>{d.domainName} ({d.domainId})</option>
                  ))}
                </select>
              </div>

              <div className="form-group">
                <label className="form-label">Workspace (optional)</label>
                <input
                  type="text"
                  className="form-input"
                  placeholder="e.g. workspace_banking_operations (optional)"
                  value={editDocWorkspace}
                  onChange={(e) => setEditDocWorkspace(e.target.value)}
                />
              </div>

              <p style={{ fontSize: "0.75rem", color: "var(--text-muted)", margin: "-4px 0 4px", lineHeight: 1.4 }}>
                Department, Data Domain, and Workspace are all optional. If none of the three are set, this document is <strong>global</strong> — groundable by any authenticated user in the tenant.
              </p>

              <div className="form-group">
                <label className="form-label">Document Type</label>
                <div style={{ display: "flex", gap: "8px" }}>
                  <select
                    className="form-select"
                    style={{ flex: 1 }}
                    value={editDocType}
                    onChange={(e) => setEditDocType(e.target.value as SourceType | "")}
                  >
                    <option value="">Inherit from directory</option>
                    <option value="POLICY_CIRCULAR">RBI Compliance Circular</option>
                    <option value="RADAR_REPORT">Transaction Monitoring Report</option>
                    <option value="INTELLIGENCE_NOTE">Fraud Intelligence Dispatch</option>
                    <option value="INCIDENT_SUMMARY">Incident Summary Archive</option>
                    <option value="MISSION_NOTE">Mission Note</option>
                    <option value="INTERNAL_REVIEW_MEMO">Internal Review Memo</option>
                    <option value="PARTNER_FEED">Partner Feed</option>
                    {customDocumentTypes.map((t) => (
                      <option key={t.id} value={t.label}>{t.label} (custom)</option>
                    ))}
                  </select>
                  <button
                    type="button"
                    className="btn btn--secondary btn--sm"
                    onClick={() => { setAddingCustomType(true); setNewCustomTypeLabel(""); }}
                  >
                    + New Type
                  </button>
                </div>
                {addingCustomType && (
                  <div style={{ display: "flex", gap: "8px", marginTop: "8px" }}>
                    <input
                      type="text"
                      className="form-input"
                      style={{ flex: 1 }}
                      placeholder="e.g. Vendor Risk Assessment"
                      value={newCustomTypeLabel}
                      onChange={(e) => setNewCustomTypeLabel(e.target.value)}
                      autoFocus
                    />
                    <button
                      type="button"
                      className="btn btn--primary btn--sm"
                      onClick={() => handleAddCustomType((label) => setEditDocType(label))}
                    >
                      Save
                    </button>
                    <button
                      type="button"
                      className="btn btn--secondary btn--sm"
                      onClick={() => { setAddingCustomType(false); setNewCustomTypeLabel(""); }}
                    >
                      Cancel
                    </button>
                  </div>
                )}
                <p style={{ fontSize: "0.7rem", color: "var(--text-muted)", marginTop: "4px" }}>
                  A custom type is saved for this tenant and offered again for future documents.
                </p>
              </div>

              <button type="submit" className="btn btn--primary gov-submit" disabled={isUpdatingDocument}>
                {isUpdatingDocument ? (
                  <span style={{ display: "inline-flex", alignItems: "center", gap: "6px", justifyContent: "center" }}>
                    <span style={{ width: "12px", height: "12px", border: "2px solid rgba(255,255,255,0.4)", borderTopColor: "#fff", borderRadius: "50%", animation: "spin 0.8s linear infinite", display: "inline-block" }} />
                    Saving Changes...
                  </span>
                ) : (
                  "Save Changes"
                )}
              </button>
            </form>
        </GovernanceModal>
      )}
    </>
  );
}
