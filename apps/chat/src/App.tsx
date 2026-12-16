import {
  Archive,
  Check,
  ChevronDown,
  Copy,
  Download,
  FileText,
  Globe2,
  Image,
  LogOut,
  Menu,
  MessageSquarePlus,
  Mic,
  Paperclip,
  PanelLeftClose,
  PanelLeftOpen,
  Pencil,
  Pin,
  RefreshCw,
  Search,
  Send,
  ShieldCheck,
  Square,
  ThumbsDown,
  ThumbsUp,
  User,
  UserRound,
  Volume2,
  X
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type ReactNode
} from "react";

import {
  beginKeycloakLogin,
  completeKeycloakLogin,
  ensureFreshAccessToken,
  getAuthConfig,
  isKeycloakAuthConfigured,
  restoreAuthSession,
  signOutFederisSession,
  type AuthSession
} from "./lib/auth.js";
import { getRuntimeConfig } from "./lib/runtime-config.js";
import { ConversationMenu } from "./components/ConversationMenu.js";
import { RenameConversationModal } from "./components/RenameConversationModal.js";
import { Dropdown, type DropdownBadge } from "./components/Dropdown.js";
import { ImageGenerating } from "./components/ImageGenerating.js";
import { acknowledgeDisclosure, AiDisclosureBanner, AiDisclosureLabel, disclosureAcknowledged } from "./components/AiDisclosureNotice.js";
import { HeldForReviewNotice, HumanEscalationStatusChip, HumanHandoffDialog } from "./components/HumanHandoff.js";
import {
  createChatConversation,
  deleteChatConversation,
  exportChatConversation,
  fetchChatArtifact,
  fetchChatCapabilities,
  fetchChatModelStatuses,
  fetchChatConversation,
  fetchChatSession,
  ChatRequestError,
  generateChatImageStream,
  MODEL_LOADING_ERROR_CODE,
  MODEL_SUSPENDED_ERROR_CODE,
  listChatConversations,
  requestHumanEscalation,
  loginWithLocalCredentials,
  sendChatMessageStream,
  synthesizeChatSpeech,
  submitChatFeedback,
  updateChatConversation,
  uploadChatArtifact,
  type ChatAttachment,
  type ChatCapabilityStatus,
  type ChatConversation,
  type ChatConversationDetail,
  type ChatConversationStatus,
  type Classification,
  type ChatMessage,
  type HumanEscalation,
  type ChatSession
} from "./lib/api.js";
import { useRealtime, type RealtimeClient } from "@federis/realtime-client";
import { chatRealtime } from "./lib/realtime.js";

/** The model picker's states re-read this often only while the realtime socket is down. */
const MODEL_STATUS_FALLBACK_POLL_MS = 60_000;

const suggestions = [
  "Summarize this RBI circular for branch operations",
  "Draft a customer-safe response using approved policy only",
  "Compare the credit-risk issues in these two proposals",
  "Prepare audit-ready questions for a governance review"
];

// "auto" pairs models per turn (vision reads images, a text model answers).
const shortModelName = (model: string): string =>
  model === "auto" ? "Auto" : model.replace(/^federis-/, "").replaceAll("-", " ");

type ModelStatuses = Awaited<ReturnType<typeof fetchChatModelStatuses>>;

const etaText = (seconds: number | undefined): string =>
  seconds === undefined ? "" : seconds < 90 ? ` · ~${seconds} s` : ` · ~${Math.round(seconds / 60)} min`;

// A model that can't answer straight away is marked in the picker
// (GET /api/chat/models/status); a ready one isn't.
const modelBadge = (status: ModelStatuses[string] | undefined): DropdownBadge | undefined => {
  if (!status) return undefined;
  const title = status.detail;
  switch (status.state) {
    case "READY":
      return undefined;
    case "LOADING":
      return { label: `Loading${etaText(status.etaSeconds)}`, tone: "warn", ...(title ? { title } : {}) };
    case "LOADS_ON_USE":
      return { label: "Loads on use", tone: "warn", title: `${title ?? "Loads when used"}${etaText(status.etaSeconds).replace(" · ", " — ")}` };
    case "SCALED_DOWN":
      return { label: "Scaled down", tone: "muted", ...(title ? { title } : {}) };
    case "DEGRADED":
      return { label: "Degraded", tone: "bad", ...(title ? { title } : {}) };
    case "DOWN":
      return { label: "Unavailable", tone: "bad", ...(title ? { title } : {}) };
  }
};

const classificationOrder: Classification[] = [
  "PUBLIC",
  "CONFIDENTIAL",
  "SECRET",
  "TOP_SECRET"
];

const defaultMessageClassification = (clearance: Classification): Classification =>
  classificationOrder.indexOf(clearance) >= classificationOrder.indexOf("SECRET") ? "SECRET" : clearance;

const fileToBase64 = async (file: Blob): Promise<string> => {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
};

// Federis AI answers are prompted/formatted as markdown (bold, italics,
// strikethrough, bullet/numbered/nested lists, headings, links,
// blockquotes, horizontal rules, tables, inline and fenced code), but
// nothing here ever parsed it — the model's raw "**text**"/"- item" syntax
// was rendered verbatim as plain text. No markdown library is in the
// dependency tree, so this is a deliberately self-contained, dependency-free
// renderer covering everything the assistant actually produces, not a
// general CommonMark parser (no raw HTML passthrough, no footnotes).
//
// Longest/most-specific delimiter first so e.g. "***text***" isn't consumed
// by the plain "**" or "*" alternatives first.
const INLINE_MARKDOWN_PATTERN =
  /(\*\*\*[^*\n]+\*\*\*|___[^_\n]+___|\*\*[^*\n]+\*\*|__[^_\n]+__|~~[^~\n]+~~|`[^`\n]+`|\[[^\]\n]+\]\([^)\n]+\)|\*[^*\n]+\*|_[^_\n]+_)/g;

const renderInlineMarkdown = (text: string, keyPrefix: string): ReactNode[] =>
  text
    .split(INLINE_MARKDOWN_PATTERN)
    .filter((part) => part.length > 0)
    .map((part, index) => {
      const key = `${keyPrefix}-${index}`;
      if (/^(\*\*\*[^*]+\*\*\*|___[^_]+___)$/.test(part)) {
        return (
          <strong key={key}>
            <em>{part.slice(3, -3)}</em>
          </strong>
        );
      }
      if (/^\*\*[^*]+\*\*$/.test(part) || /^__[^_]+__$/.test(part)) {
        return <strong key={key}>{part.slice(2, -2)}</strong>;
      }
      if (/^~~[^~]+~~$/.test(part)) {
        return <s key={key}>{part.slice(2, -2)}</s>;
      }
      if (/^`[^`]+`$/.test(part)) {
        return <code key={key}>{part.slice(1, -1)}</code>;
      }
      const link = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(part);
      if (link) {
        return (
          <a key={key} href={link[2]} target="_blank" rel="noreferrer">
            {link[1]}
          </a>
        );
      }
      if (/^\*[^*]+\*$/.test(part) || /^_[^_]+_$/.test(part)) {
        return <em key={key}>{part.slice(1, -1)}</em>;
      }
      return part;
    });

const LIST_ITEM_PATTERN = /^\s*(?:[-*+]|\d+[.)])\s+/;
const isOrderedListItem = (line: string): boolean => /^\s*\d+[.)]\s+/.test(line);
const lineIndent = (line: string): number => /^\s*/.exec(line)?.[0].length ?? 0;
const HR_PATTERN = /^(?:-{3,}|\*{3,}|_{3,})$/;
const BLOCKQUOTE_LINE_PATTERN = /^\s*>\s?/;
const TABLE_ROW_PATTERN = /^\s*\|.*\|\s*$/;
const TABLE_SEPARATOR_PATTERN = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/;

// Demoted below h1-h3 on purpose — these render inline inside a chat
// bubble, not a document, so a literal "# Heading" from the model
// shouldn't blow up to full page-title size.
const Heading = ({ level, children }: { level: number; children: ReactNode }) => {
  if (level <= 1) return <h4>{children}</h4>;
  if (level === 2) return <h5>{children}</h5>;
  return <h6>{children}</h6>;
};

type ListLine = { indent: number; ordered: boolean; text: string };

const parseListLine = (line: string): ListLine => ({
  indent: lineIndent(line),
  ordered: isOrderedListItem(line),
  text: line.replace(LIST_ITEM_PATTERN, "")
});

// Indentation-based nesting: a run of items at the same indent forms one
// <ul>/<ol>; a deeper-indented run right after an item nests inside that
// item's <li>. `cursor` is a shared mutable position so recursive calls
// consume from the same flat line list.
const buildListNodes = (
  items: ListLine[],
  indent: number,
  cursor: { i: number },
  keyPrefix: string
): ReactNode => {
  const first = items[cursor.i];
  const ordered = first?.ordered ?? false;
  const nodes: ReactNode[] = [];

  while (cursor.i < items.length) {
    const item = items[cursor.i];
    if (!item || item.indent < indent) break;
    if (item.indent > indent) break; // orphaned deeper indent with no parent — stop, let caller handle it

    cursor.i += 1;
    const key = `${keyPrefix}-${cursor.i}`;
    const next = items[cursor.i];
    const nested = next && next.indent > indent ? buildListNodes(items, next.indent, cursor, key) : null;
    nodes.push(
      <li key={key}>
        {renderInlineMarkdown(item.text, key)}
        {nested}
      </li>
    );
  }

  const ListTag = ordered ? "ol" : "ul";
  return <ListTag key={`${keyPrefix}-list`}>{nodes}</ListTag>;
};

const parseTableRow = (line: string): string[] =>
  line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((cell) => cell.trim());

const renderTable = (lines: string[], blockKey: string): ReactNode => {
  const headerLine = lines[0];
  if (!headerLine) return null;
  const headerCells = parseTableRow(headerLine);
  const bodyLines = lines.slice(2);

  return (
    <table key={blockKey}>
      <thead>
        <tr>
          {headerCells.map((cell, cellIndex) => (
            <th key={`${blockKey}-h-${cellIndex}`}>
              {renderInlineMarkdown(cell, `${blockKey}-h-${cellIndex}`)}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {bodyLines.map((line, rowIndex) => (
          <tr key={`${blockKey}-r-${rowIndex}`}>
            {parseTableRow(line).map((cell, cellIndex) => (
              <td key={`${blockKey}-r-${rowIndex}-c-${cellIndex}`}>
                {renderInlineMarkdown(cell, `${blockKey}-r-${rowIndex}-c-${cellIndex}`)}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
};

const renderMarkdownBlock = (block: string, blockKey: string): ReactNode => {
  const lines = block.split("\n").filter((line) => line.trim().length > 0);
  const firstLine = lines[0];
  if (firstLine === undefined) return null;

  if (lines.length === 1 && HR_PATTERN.test(firstLine.trim())) {
    return <hr key={blockKey} />;
  }

  const secondLine = lines[1];
  if (
    lines.length >= 2 &&
    TABLE_ROW_PATTERN.test(firstLine) &&
    secondLine !== undefined &&
    TABLE_SEPARATOR_PATTERN.test(secondLine)
  ) {
    return renderTable(lines, blockKey);
  }

  if (lines.every((line) => BLOCKQUOTE_LINE_PATTERN.test(line))) {
    const inner = lines.map((line) => line.replace(BLOCKQUOTE_LINE_PATTERN, "")).join("\n");
    return <blockquote key={blockKey}>{renderMarkdownBlock(inner, `${blockKey}-bq`)}</blockquote>;
  }

  const headingMatch = lines.length === 1 ? /^(#{1,6})\s+(.*)$/.exec(firstLine) : null;
  if (headingMatch) {
    const [, hashes, text] = headingMatch;
    return (
      <Heading key={blockKey} level={(hashes ?? "#").length}>
        {renderInlineMarkdown(text ?? "", blockKey)}
      </Heading>
    );
  }

  // A list frequently isn't its own block — the model writes an intro
  // line immediately followed by "- item" with no blank line in between
  // (exactly the shape "...like:\n- The UIDAI website..."), so the two
  // never get split into separate blocks by the blank-line split above.
  // Group the block's lines into maximal runs of "list" vs "paragraph"
  // instead of requiring the whole block to be one or the other.
  return renderLineRuns(lines, blockKey);
};

// Same shape as the list-vs-paragraph problem right below: the model
// writes "### Heading" immediately followed by "- item" with no blank
// line in between (exactly what the incident-reporting-form answer does),
// so the two never land in separate blocks by the blank-line split, and
// the block-level heading check above — which only fires when the ENTIRE
// block is that one line — never sees it either. Detected here as its own
// single-line run instead, alongside the list-run grouping.
const HEADING_LINE_PATTERN = /^(#{1,6})\s+(.*)$/;

const renderLineRuns = (lines: string[], blockKey: string): ReactNode[] => {
  const nodes: ReactNode[] = [];
  let paragraphLines: string[] = [];
  let runIndex = 0;

  const flushParagraph = (): void => {
    if (paragraphLines.length === 0) return;
    const key = `${blockKey}-p-${runIndex++}`;
    nodes.push(<p key={key}>{renderInlineMarkdown(paragraphLines.join("\n"), key)}</p>);
    paragraphLines = [];
  };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (line === undefined) break;

    const headingMatch = HEADING_LINE_PATTERN.exec(line);
    if (headingMatch) {
      flushParagraph();
      const [, hashes, text] = headingMatch;
      const key = `${blockKey}-h-${runIndex++}`;
      nodes.push(
        <Heading key={key} level={(hashes ?? "#").length}>
          {renderInlineMarkdown(text ?? "", key)}
        </Heading>
      );
      i += 1;
      continue;
    }

    if (LIST_ITEM_PATTERN.test(line)) {
      flushParagraph();
      const listLines: string[] = [];
      while (i < lines.length) {
        const candidate = lines[i];
        if (candidate === undefined || !LIST_ITEM_PATTERN.test(candidate)) break;
        listLines.push(candidate);
        i += 1;
      }
      const items = listLines.map(parseListLine);
      const cursor = { i: 0 };
      nodes.push(buildListNodes(items, items[0]?.indent ?? 0, cursor, `${blockKey}-l-${runIndex++}`));
      continue;
    }

    paragraphLines.push(line);
    i += 1;
  }
  flushParagraph();

  return nodes;
};

/** An answer as the chat renders it (also used by the console's handoff queue, so a handler sees what the customer saw). */
export const RichContent = ({ content }: { content: string }) => {
  const sections = content.split("```");
  return (
    <div className="rich-content">
      {sections.map((section, sectionIndex) =>
        sectionIndex % 2 === 1 ? (
          <pre key={`code-${sectionIndex}`}><code>{section.replace(/^\w+\n/, "")}</code></pre>
        ) : (
          section
            .split(/\n{2,}/)
            .filter((block) => block.trim().length > 0)
            .map((block, blockIndex) => renderMarkdownBlock(block, `text-${sectionIndex}-${blockIndex}`))
        )
      )}
    </div>
  );
};

const ArtifactPreview = ({
  attachment,
  load,
  rendering,
  localUrl,
  uploading
}: {
  attachment: ChatAttachment;
  load: (attachment: ChatAttachment) => Promise<Blob>;
  /** Set for an image this session just generated: its particle animation carries on until the image is on screen. */
  rendering?: { editing: boolean };
  /** This browser's own copy of a file just sent: shown at once, nothing is fetched. */
  localUrl?: string | undefined;
  /** The file is still going up: a spinner covers it. */
  uploading?: boolean | undefined;
}) => {
  const [url, setUrl] = useState<string | null>(localUrl ?? null);
  const [failed, setFailed] = useState(false);
  const [decoded, setDecoded] = useState(false);
  // An image fetches when it comes within a screen or so of the viewport,
  // not all at once when the conversation opens.
  const [nearViewport, setNearViewport] = useState(false);
  const [naturalRatio, setNaturalRatio] = useState<number | null>(null);
  const frameRef = useRef<HTMLDivElement | null>(null);
  const loadRef = useRef(load);
  const visual = attachment.kind === "IMAGE" || attachment.kind === "GENERATED_IMAGE";
  const audio = attachment.kind === "AUDIO" || attachment.kind === "GENERATED_AUDIO";
  useEffect(() => {
    loadRef.current = load;
  }, [load]);
  useEffect(() => {
    if (!visual || nearViewport) return;
    const frame = frameRef.current;
    if (!frame || typeof IntersectionObserver === "undefined") {
      setNearViewport(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setNearViewport(true);
          observer.disconnect();
        }
      },
      { rootMargin: "300px 0px" }
    );
    observer.observe(frame);
    return () => observer.disconnect();
  }, [visual, nearViewport]);
  useEffect(() => {
    if (localUrl || (!visual && !audio) || !attachment.downloadPath || (visual && !nearViewport)) return;
    let active = true;
    let objectUrl: string | undefined;
    void loadRef.current(attachment)
      .then((blob) => {
        objectUrl = URL.createObjectURL(blob);
        if (active) setUrl(objectUrl);
      })
      .catch(() => active && setFailed(true));
    return () => {
      active = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [attachment.id, attachment.downloadPath, audio, visual, nearViewport, localUrl]);

  if (visual && !failed) {
    // The frame has the image's own shape from the start (its recorded
    // size; square until an older image without one has loaded), so the
    // placeholder and the image occupy exactly the same box.
    const knownRatio = attachment.width && attachment.height ? attachment.width / attachment.height : null;
    const ratio = knownRatio ?? naturalRatio ?? 1;
    const ratioLabel = attachment.width && attachment.height ? `${attachment.width}:${attachment.height}` : "1:1";
    return (
      <figure className="artifact-preview">
        <div
          ref={frameRef}
          className="artifact-frame"
          style={{ aspectRatio: String(ratio), ["--image-ratio" as string]: String(ratio) }}
        >
          {!decoded &&
            (rendering ? (
              <ImageGenerating aspectRatio={ratioLabel} editing={rendering.editing} />
            ) : (
              <div className="image-skeleton" role="status" aria-label={`Loading ${attachment.name}`} />
            ))}
          {url && (
            <img
              src={url}
              alt={attachment.name}
              decoding="async"
              className={decoded ? "is-loaded" : ""}
              onLoad={(event) => {
                const image = event.currentTarget;
                if (!knownRatio && image.naturalWidth && image.naturalHeight) setNaturalRatio(image.naturalWidth / image.naturalHeight);
                setDecoded(true);
              }}
              onError={() => setFailed(true)}
            />
          )}
          {uploading && (
            <div className="artifact-uploading" role="status" aria-label={`Uploading ${attachment.name}`}>
              <span className="artifact-uploading__spinner" aria-hidden="true" />
            </div>
          )}
        </div>
        <figcaption>{attachment.name}</figcaption>
      </figure>
    );
  }
  if (audio && url) {
    return <div className="artifact-audio"><audio controls src={url} preload="metadata" /><span>{attachment.name}</span></div>;
  }
  return (
    <button
      type="button"
      className="artifact-file"
      disabled={!attachment.downloadPath || failed}
      onClick={() => {
        void load(attachment).then((blob) => {
          const objectUrl = URL.createObjectURL(blob);
          const anchor = document.createElement("a");
          anchor.href = objectUrl;
          anchor.download = attachment.name;
          anchor.click();
          URL.revokeObjectURL(objectUrl);
        });
      }}
    >
      {uploading ? <span className="model-loading-spinner" role="status" aria-label={`Uploading ${attachment.name}`} /> : <FileText size={14} />}<span>{attachment.name}</span><small>{uploading ? "Uploading…" : (attachment.processingSummary ?? attachment.kind)}</small>
    </button>
  );
};

// A file waiting in the composer tray: images and videos show a thumbnail
// (from the file just picked, else the stored copy); anything else a
// document icon with its name and type.
type DraftFile = { id: string; file: File; mediaType: string; previewUrl?: string };

/** A picked, not yet uploaded file as the tray draws any attachment. */
const draftAttachment = (draft: DraftFile, classification: Classification): ChatAttachment => ({
  id: draft.id,
  name: draft.file.name,
  mediaType: draft.mediaType,
  kind: draft.mediaType.startsWith("image/") ? "IMAGE" : "DOCUMENT",
  sizeBytes: Math.min(draft.file.size, 26_214_400),
  sha256: "0".repeat(64),
  status: "READY",
  classification,
  createdAt: new Date().toISOString()
});

const TrayAttachment = ({
  attachment,
  localUrl,
  load,
  onRemove
}: {
  attachment: ChatAttachment;
  localUrl?: string | undefined;
  load: (attachment: ChatAttachment) => Promise<Blob>;
  onRemove: () => void;
}) => {
  const video = attachment.mediaType.startsWith("video/");
  const visual = video || attachment.mediaType.startsWith("image/") || attachment.kind === "IMAGE" || attachment.kind === "GENERATED_IMAGE";
  const [url, setUrl] = useState<string | null>(localUrl ?? null);
  const [failed, setFailed] = useState(false);
  const loadRef = useRef(load);
  useEffect(() => {
    loadRef.current = load;
  }, [load]);
  useEffect(() => {
    if (!visual || localUrl || !attachment.downloadPath) return;
    let active = true;
    let objectUrl: string | undefined;
    void loadRef.current(attachment)
      .then((blob) => {
        objectUrl = URL.createObjectURL(blob);
        if (active) setUrl(objectUrl);
      })
      .catch(() => active && setFailed(true));
    return () => {
      active = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [attachment.id, attachment.downloadPath, visual, localUrl]);
  const remove = (
    <button type="button" className="tray-remove" onClick={onRemove} aria-label={`Remove ${attachment.name}`}><X size={13} /></button>
  );
  if (visual && !failed) {
    return (
      <span className="tray-media" title={attachment.name}>
        {url ? (
          video ? (
            <video src={url} muted playsInline preload="metadata" aria-label={attachment.name} />
          ) : (
            <img src={url} alt={attachment.name} onError={() => setFailed(true)} />
          )
        ) : (
          <span className="image-skeleton" role="status" aria-label={`Loading ${attachment.name}`} />
        )}
        {remove}
      </span>
    );
  }
  const extension = attachment.name.includes(".") ? attachment.name.split(".").pop()!.toUpperCase() : attachment.kind.toLowerCase();
  return (
    <span className="tray-file" title={attachment.name}>
      <span className="tray-file-icon" aria-hidden="true"><FileText size={16} /></span>
      <span className="tray-file-text"><strong>{attachment.name}</strong><small>{extension}</small></span>
      {remove}
    </span>
  );
};

/** How long a message is held while GPU scheduling loads its model — the serving startup probe's ceiling plus margin. */
const MODEL_LOAD_WAIT_MS = 20 * 60_000;

const Message = ({
  message,
  canSpeak,
  loadArtifact,
  onEdit,
  onEscalate,
  onFeedback,
  onRegenerate,
  onSpeak,
  renderingImages,
  localPreviews,
  uploadingIds
}: {
  message: ChatMessage;
  canSpeak: boolean;
  loadArtifact: (attachment: ChatAttachment) => Promise<Blob>;
  onEdit: (message: ChatMessage) => void;
  onEscalate: (message: ChatMessage, reason: string | undefined) => Promise<HumanEscalation>;
  onFeedback: (message: ChatMessage, rating: "UP" | "DOWN") => void;
  onRegenerate: (message: ChatMessage) => void;
  renderingImages?: ReadonlyMap<string, { editing: boolean }>;
  /** Browser copies of files this session sent, by attachment id. */
  localPreviews?: ReadonlyMap<string, string>;
  /** Files of this message still going up. */
  uploadingIds?: ReadonlySet<string>;
  onSpeak: (message: ChatMessage) => void;
}) => {
  const [copied, setCopied] = useState(false);
  const isAssistant = message.role === "ASSISTANT";
  // RBI MRMF §§60-61: a held answer is shown as held, never as an answer.
  const heldForReview = isAssistant && message.governance?.finalStatus === "HELD_FOR_REVIEW";
  // RBI MRMF §59(iii): one request per answer — once made, its status is shown
  // instead of asking again (the server also returns the same case per answer).
  // The server's record wins once the conversation is re-read (a person took
  // or resolved it); the request's own answer shows until then.
  const [requestedEscalation, setEscalation] = useState<HumanEscalation | undefined>(undefined);
  const escalation = message.governance?.humanEscalation ?? requestedEscalation;
  const [handoffOpen, setHandoffOpen] = useState(false);
  const [handoffSubmitting, setHandoffSubmitting] = useState(false);
  const [handoffError, setHandoffError] = useState<string | null>(null);
  const handoffTriggerRef = useRef<HTMLButtonElement>(null);
  const closeHandoff = useCallback(() => {
    setHandoffOpen(false);
    setHandoffError(null);
    handoffTriggerRef.current?.focus();
  }, []);
  const confirmHandoff = async (reason: string | undefined) => {
    if (handoffSubmitting) return;
    setHandoffSubmitting(true);
    setHandoffError(null);
    try {
      setEscalation(await onEscalate(message, reason));
      closeHandoff();
    } catch (caught) {
      setHandoffError(caught instanceof Error ? caught.message : "Your request could not be sent. Please try again.");
    } finally {
      setHandoffSubmitting(false);
    }
  };
  const copy = async () => {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      try {
        await navigator.clipboard.writeText(message.content);
        setCopied(true);
        globalThis.setTimeout(() => setCopied(false), 1200);
        return;
      } catch {
        // fallback
      }
    }
    const textarea = document.createElement("textarea");
    textarea.value = message.content;
    textarea.style.position = "fixed";
    document.body.appendChild(textarea);
    textarea.select();
    try {
      document.execCommand("copy");
      setCopied(true);
      globalThis.setTimeout(() => setCopied(false), 1200);
    } catch (err) {
      console.error("Failed to copy text: ", err);
    }
    document.body.removeChild(textarea);
  };

  return (
    <article className={`message message-${message.role.toLowerCase()} message-${message.status.toLowerCase()}`}>
      <div className="message-avatar" aria-hidden="true">
        {isAssistant ? <ShieldCheck size={17} /> : "You"}
      </div>
      <div className="message-body">
        <div className="message-label">{isAssistant ? "Federis AI" : "You"}</div>
        {heldForReview ? (
          <HeldForReviewNotice message={message.content} {...(message.governance?.reviewHold ? { dueAt: message.governance.reviewHold.dueAt } : {})} />
        ) : (
          <div className="message-content"><RichContent content={message.content} /></div>
        )}
        {message.attachments.length > 0 && (
          <div className="message-attachments">
            {message.attachments.map((attachment) => (
              <ArtifactPreview
                attachment={attachment}
                load={loadArtifact}
                key={attachment.id}
                localUrl={localPreviews?.get(attachment.id)}
                uploading={uploadingIds?.has(attachment.id)}
                {...(renderingImages?.has(attachment.id) ? { rendering: renderingImages.get(attachment.id)! } : {})}
              />
            ))}
          </div>
        )}
        {isAssistant && message.citations.length > 0 && (
          <details className="citation-details">
            <summary>{message.citations.length} governed source{message.citations.length === 1 ? "" : "s"}<ChevronDown size={14} /></summary>
            <div className="citation-list">
              {message.citations.map((citation) => (
                <article key={`${citation.documentId}-${citation.title}`}>
                  {citation.url ? <a href={citation.url} target="_blank" rel="noreferrer"><strong>{citation.title}</strong></a> : <strong>{citation.title}</strong>}
                  <p>{citation.excerpt}</p>
                  <span>{citation.classification} · {Math.round(citation.score * 100)}% relevance</span>
                </article>
              ))}
            </div>
          </details>
        )}
        {isAssistant && message.governance?.aiDisclosure && <AiDisclosureLabel disclosure={message.governance.aiDisclosure} />}
        {isAssistant && message.governance && (
          <details className="governance-details">
            <summary>
              <span className={`status-dot status-${message.governance.finalStatus.toLowerCase()}`} />
              {message.governance.finalStatus === "ANSWERED" ? "Governed response" : message.governance.finalStatus}
              <ChevronDown size={14} />
            </summary>
            <div className="governance-grid">
              <span>Policy</span><strong>{message.governance.policy}</strong>
              <span>Guardrail</span><strong>{message.governance.guardrail}</strong>
              <span>Model</span><strong>{shortModelName(message.governance.model)}</strong>
              <span>Evidence</span><strong>{Math.round(message.governance.evidenceScore * 100)}%</strong>
              <span>Confidence</span><strong>{Math.round(message.governance.confidence * 100)}%</strong>
              <span>Latency</span><strong>{message.governance.latencyMs} ms</strong>
              <span>Audit trail</span><strong>{message.governance.auditEventCount} sealed events</strong>
              <span>Request</span><code>{message.governance.requestId}</code>
              {message.governance.webSearch && (
                <>
                  <span>Web Search</span>
                  <strong
                    className={message.governance.webSearch.succeeded ? undefined : "web-search-failed"}
                    title={message.governance.webSearch.error}
                  >
                    {message.governance.webSearch.succeeded
                      ? `${message.governance.webSearch.resultCount} result${message.governance.webSearch.resultCount === 1 ? "" : "s"}`
                      : `Unavailable — ${message.governance.webSearch.error ?? "search failed"}`}
                  </strong>
                </>
              )}
            </div>
          </details>
        )}
        {isAssistant && message.governance?.preGuardrail?.piiIntervention && (
          <section className="pii-intervention-panel" aria-label="PII guardrail intervention">
            <div className="pii-intervention-head">
              <ShieldCheck size={16} />
              <div>
                <strong>PII intervention applied before inference</strong>
                <span>Boundary guardrail masked customer identifiers before model context.</span>
              </div>
            </div>
            <div className="pii-mask-preview">
              <span>Masked prompt</span>
              <code>{message.governance.preGuardrail.maskedPrompt}</code>
            </div>
            <div className="pii-token-list">
              {message.governance.preGuardrail.interventions.map((intervention, index) => (
                <span key={`${intervention.type}-${index}`}>
                  {intervention.displayToken ?? intervention.after ?? intervention.type}
                  <small>{intervention.type.replaceAll("_", " ").toLowerCase()}</small>
                </span>
              ))}
            </div>
            <p>
              Masking is fail-closed. If this control cannot complete, the request is dropped before retrieval or inference.
            </p>
          </section>
        )}
        <div className="message-actions">
          <button onClick={() => void copy()} title="Copy response" aria-label="Copy response">
            {copied ? <Check size={15} /> : <Copy size={15} />}
          </button>
          {message.role === "USER" && message.status === "COMPLETE" && (
            <button onClick={() => onEdit(message)} title="Edit and resend" aria-label="Edit and resend"><Pencil size={15} /></button>
          )}
          {isAssistant && message.status === "COMPLETE" && (
            <>
              <button onClick={() => onRegenerate(message)} title="Regenerate response" aria-label="Regenerate response"><RefreshCw size={15} /></button>
              {!heldForReview && canSpeak && <button onClick={() => onSpeak(message)} title="Read aloud" aria-label="Read aloud"><Volume2 size={15} /></button>}
              {!heldForReview && (
                <>
                  <button className={message.feedback?.rating === "UP" ? "selected" : ""} onClick={() => onFeedback(message, "UP")} title="Helpful" aria-label="Helpful"><ThumbsUp size={15} /></button>
                  <button className={message.feedback?.rating === "DOWN" ? "selected" : ""} onClick={() => onFeedback(message, "DOWN")} title="Not helpful" aria-label="Not helpful"><ThumbsDown size={15} /></button>
                </>
              )}
              <button
                ref={handoffTriggerRef}
                className={escalation ? "selected" : ""}
                onClick={() => { if (!escalation) setHandoffOpen(true); }}
                aria-disabled={escalation ? true : undefined}
                title={escalation ? "A person has been asked to follow up" : "Talk to a person"}
                aria-label={escalation ? "A person has been asked to follow up" : "Talk to a person"}
              >
                <UserRound size={15} />
              </button>
            </>
          )}
        </div>
        {isAssistant && escalation && <HumanEscalationStatusChip escalation={escalation} />}
        {handoffOpen && (
          <HumanHandoffDialog
            submitting={handoffSubmitting}
            error={handoffError}
            onConfirm={(reason) => void confirmHandoff(reason)}
            onCancel={closeHandoff}
          />
        )}
      </div>
    </article>
  );
};

const LoginScreen = ({
  error,
  loading,
  onLocalLogin
}: {
  error: string | null;
  loading: boolean;
  onLocalLogin: (username: string, password: string) => Promise<void>;
}) => {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const authMode = getAuthConfig().mode;
  const keycloakConfigured = isKeycloakAuthConfigured();

  return (
    <main className="federis-chat-surface login-shell">
      <section className="login-panel">
        <img src="/federis-ai-logo.svg" alt="Federis AI" className="login-logo" />
        <div className="login-copy">
          <span className="eyebrow">Bank employee AI workspace</span>
          <h1>Give every employee a governed AI assistant.</h1>
          <p>Sign in with corporate SSO to use approved models, internal bank knowledge, policy controls, and attributable audit trails.</p>
        </div>
        {error && <div className="error-banner" role="alert">{error}</div>}
        {keycloakConfigured ? (
          <button className="primary-button" disabled={loading} onClick={() => void beginKeycloakLogin()}>
            <ShieldCheck size={18} />Continue with corporate SSO
          </button>
        ) : authMode === "disabled" ? (
          <form className="local-login-form" onSubmit={(event) => { event.preventDefault(); void onLocalLogin(username, password); }}>
            <label><span>Username</span><input autoComplete="username" value={username} onChange={(event) => setUsername(event.target.value)} required /></label>
            <label><span>Password</span><input type="password" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} required /></label>
            <button className="primary-button" disabled={loading} type="submit"><ShieldCheck size={18} />{loading ? "Signing in..." : "Sign in"}</button>
            <p className="configuration-note">Local development login. Production deployments require corporate SSO.</p>
          </form>
        ) : (
          <div className="error-banner" role="alert">Corporate SSO is required but this deployment is missing its identity-provider configuration.</div>
        )}
      </section>
      <aside className="login-context">
        <div className="context-mark"><ShieldCheck size={28} /></div>
        <blockquote>A private alternative to public AI tools for regulated banking work.</blockquote>
        <p>Identity, policy decisions, model routing, citations, and responses remain attributable in the Federis audit trail.</p>
      </aside>
    </main>
  );
};

const emptyDetail = (conversation: ChatConversation): ChatConversationDetail => ({
  ...conversation,
  messages: []
});

export type FederisChatWorkspaceProps = {
  authSession?: AuthSession;
  /**
   * The host's realtime socket, when the chat is embedded (the admin console
   * passes its own): one socket per person, signed in the host's way. Without
   * it the chat opens its own (standalone chat app).
   */
  realtime?: RealtimeClient | undefined;
  embedded?: boolean;
  onRequestSignOut?: () => void;
  /** Called when the sidebar logo is clicked, instead of following its default "/dashboard" link. */
  onLogoClick?: () => void;
};

const StandaloneDisabled = ({ detail }: { detail?: string | null }) => (
  <main className="federis-chat-surface standalone-disabled">
    <section>
      <ShieldCheck size={30} />
      <span className="eyebrow">Admin-authenticated access required</span>
      <h1>Federis AI is available inside the admin console only.</h1>
      <p>
        Open the Federis admin panel and sign in with an authorized organizational
        account to use the governed AI workspace.
      </p>
      {detail && <p className="standalone-disabled__detail">{detail}</p>}
    </section>
  </main>
);

export const FederisChatWorkspace = ({
  authSession,
  realtime: hostRealtime,
  embedded = false,
  onRequestSignOut,
  onLogoClick
}: FederisChatWorkspaceProps = {}) => {
  const [auth, setAuth] = useState<AuthSession>(() => authSession ?? restoreAuthSession());
  const [session, setSession] = useState<ChatSession | null>(null);
  const [capabilities, setCapabilities] = useState<ChatCapabilityStatus | null>(null);
  const [modelStatuses, setModelStatuses] = useState<ModelStatuses>({});
  const [conversations, setConversations] = useState<ChatConversation[]>([]);
  const [activeConversation, setActiveConversation] = useState<ChatConversationDetail | null>(null);
  const [selectedModel, setSelectedModel] = useState("");
  const [prompt, setPrompt] = useState("");
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState<ChatConversationStatus>("ACTIVE");
  const [attachments, setAttachments] = useState<ChatAttachment[]>([]);
  // Files picked but not uploaded yet: shown from the browser's own copy at once, uploaded when Send is clicked.
  const [drafts, setDrafts] = useState<DraftFile[]>([]);
  // Drafts of the message being sent that are still going up (the chat shows each with a spinner over it).
  const [uploadingIds, setUploadingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [messageClassification, setMessageClassification] = useState<Classification>("PUBLIC");
  // Web search only ever carries a PUBLIC message, so leaving PUBLIC switches it off.
  useEffect(() => {
    if (messageClassification !== "PUBLIC") setWebSearch(false);
  }, [messageClassification]);
  const [webSearch, setWebSearch] = useState(false);
  const [imageModeToggled, setImageMode] = useState(false);
  // An image-only model (a diffusion model) turns every message into an image.
  const imageOnlyModel = capabilities?.modelTextOutput === false;
  const imageMode = imageModeToggled || imageOnlyModel;
  // The image being rendered right now, shaped by the server's plan.
  const [imageJob, setImageJob] = useState<{ aspectRatio: string; editing: boolean } | null>(null);
  // Images generated in this session, by attachment id: their preview keeps
  // the particle animation until the image itself has loaded and decoded.
  const [renderingImages, setRenderingImages] = useState<ReadonlyMap<string, { editing: boolean }>>(() => new Map());
  // Files being uploaded and processed — shown in the attachment tray until they're attached.
  const [uploadingNames, setUploadingNames] = useState<string[]>([]);
  // Thumbnails of images/videos picked this session, by attachment id — the
  // tray shows them straight from the local file.
  const localPreviewsRef = useRef(new Map<string, string>());
  const clearDrafts = () => {
    setDrafts((current) => {
      for (const draft of current) if (draft.previewUrl) URL.revokeObjectURL(draft.previewUrl);
      return [];
    });
  };
  const uploading = uploadingNames.length > 0;
  const [recording, setRecording] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
  const [loading, setLoading] = useState(true);
  const [conversationLoading, setConversationLoading] = useState(false);
  const [sending, setSending] = useState(false);
  // §59(ii): the full AI disclosure on first use, until acknowledged.
  const [disclosureSeen, setDisclosureSeen] = useState(disclosureAcknowledged);
  const firstDisclosure = activeConversation?.messages.find((message) => message.governance?.aiDisclosure)?.governance?.aiDisclosure;
  const [error, setError] = useState<string | null>(null);
  // GPU scheduling is loading the model this message needs: the message is
  // held and resent once the server's ETA has passed (MODEL_LOAD_WAIT_MS at most).
  const [modelLoading, setModelLoading] = useState<{
    message: string;
    content: string;
    parentMessageId?: string;
    attachments: ChatAttachment[];
    retryAt: number;
    giveUpAt: number;
  } | null>(null);
  const [loadingNow, setLoadingNow] = useState(() => Date.now());
  // The conversation being renamed in the dialog (from the title or from the list).
  const [renaming, setRenaming] = useState<ChatConversation | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const audioChunksRef = useRef<Blob[]>([]);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const endRef = useRef<HTMLDivElement | null>(null);
  const activeConversationIdRef = useRef<string | undefined>(activeConversation?.id);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    activeConversationIdRef.current = activeConversation?.id;
  }, [activeConversation?.id]);

  // Vision is per-conversation, per-model — not a platform-wide toggle or a
  // separate role assignment. Every time the conversation's selected model
  // changes (switching conversations, or changing the model on the current
  // one), re-fetch capabilities scoped to that model so the upload/
  // generate-image controls reflect what THIS model actually supports.
  useEffect(() => {
    if (!selectedModel || !session) return;
    let cancelled = false;
    void (async () => {
      try {
        const token = await tokenForRequest();
        const scoped = await fetchChatCapabilities(token, selectedModel);
        if (!cancelled) setCapabilities(scoped);
      } catch {
        // Non-fatal — the last-known capabilities (or none) stay in effect;
        // this must never block the chat UI from rendering.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [selectedModel, session]);

  // Model states for the picker: on load, on opening it, and when the
  // catalog changes (a realtime signal; every minute only while the socket
  // is down).
  const refreshModelStatuses = () => {
    void (async () => {
      try {
        setModelStatuses(await fetchChatModelStatuses(await tokenForRequest()));
      } catch {
        // Non-fatal: the picker just shows no states.
      }
    })();
  };
  useEffect(() => {
    if (!session) return;
    refreshModelStatuses();
  }, [session]);
  const realtime = hostRealtime ?? chatRealtime();
  useRealtime(realtime, ["catalog"], refreshModelStatuses, { enabled: Boolean(session), fallbackPollMs: MODEL_STATUS_FALLBACK_POLL_MS });

  // The open conversation is re-read in place when something about it
  // changed for this person (their handoff taken or resolved, a held answer
  // decided) — never while an answer is being written.
  const sendingRef = useRef(sending);
  sendingRef.current = sending;
  useRealtime(
    realtime,
    ["my-conversations"],
    () => {
      const conversationId = activeConversationIdRef.current;
      if (!conversationId || sendingRef.current) return;
      void (async () => {
        try {
          const detail = await fetchChatConversation(await tokenForRequest(), conversationId);
          if (activeConversationIdRef.current === conversationId && !sendingRef.current) setActiveConversation(detail);
        } catch {
          // The next signal or opening the conversation again catches up.
        }
      })();
    },
    { enabled: Boolean(session) }
  );

  useEffect(() => {
    if (authSession) {
      setAuth(authSession);
    }
  }, [authSession]);

  const tokenForRequest = async (): Promise<string | undefined> => {
    if (authSession) {
      return authSession.accessToken;
    }
    const fresh = await ensureFreshAccessToken();
    if (fresh.status === "authenticated") setAuth(fresh);
    return fresh.accessToken ?? auth.accessToken;
  };

  const replaceConversation = (conversation: ChatConversation) => {
    setConversations((current) => {
      const next = current.some((item) => item.id === conversation.id)
        ? current.map((item) => item.id === conversation.id ? conversation : item)
        : [conversation, ...current];
      return next.sort((left, right) => Number(right.pinned) - Number(left.pinned) || right.updatedAt.localeCompare(left.updatedAt));
    });
  };

  const loadWorkspace = async (employeeSession: ChatSession, token: string | undefined) => {
    const [availableCapabilities, listedItems] = await Promise.all([
      fetchChatCapabilities(token),
      listChatConversations(token, "ACTIVE")
    ]);
    let items = listedItems;
    if (items.length === 0) {
      const created = await createChatConversation(token, employeeSession.models[0]!);
      items = [created];
    }
    const detail = await fetchChatConversation(token, items[0]!.id);
    setSession(employeeSession);
    setCapabilities(availableCapabilities);
    setMessageClassification(defaultMessageClassification(employeeSession.user.clearance));
    setConversations(items);
    setActiveConversation(detail);
    setSelectedModel(detail.model);
  };

  useEffect(() => {
    let cancelled = false;
    const initialize = async () => {
      try {
        const completed = embedded ? null : await completeKeycloakLogin();
        const current = authSession ?? completed ?? restoreAuthSession();
        if (cancelled) return;
        setAuth(current);
        if (current.status !== "authenticated") return;
        const employeeSession = await fetchChatSession(current.accessToken);
        if (!cancelled) await loadWorkspace(employeeSession, current.accessToken);
      } catch (caught) {
        if (!cancelled) setError(caught instanceof Error ? caught.message : "Unable to start Federis AI.");
      } finally {
        if (!cancelled) setLoading(false);
      }
    };
    void initialize();
    return () => { cancelled = true; };
  }, [authSession, embedded]);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [activeConversation?.messages, sending]);

  useEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    textarea.style.height = "auto";
    textarea.style.height = `${Math.min(textarea.scrollHeight, 150)}px`;
  }, [prompt]);

  useEffect(
    () => () => mediaStreamRef.current?.getTracks().forEach((track) => track.stop()),
    []
  );

  const filteredConversations = useMemo(
    () => conversations.filter((item) => item.title.toLowerCase().includes(search.toLowerCase())),
    [conversations, search]
  );

  const handleLocalLogin = async (username: string, password: string) => {
    if (embedded) {
      setError("Federis AI must be opened from an authenticated admin session.");
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const login = await loginWithLocalCredentials(username, password);
      const localAuth: AuthSession = { mode: "disabled", status: "authenticated", accessToken: login.accessToken, userId: login.userId };
      const employeeSession = await fetchChatSession(login.accessToken);
      setAuth(localAuth);
      await loadWorkspace(employeeSession, login.accessToken);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Sign-in failed.");
    } finally {
      setLoading(false);
    }
  };

  const signOut = () => {
    if (embedded) {
      onRequestSignOut?.();
      return;
    }
    if (getAuthConfig().mode === "keycloak") return signOutFederisSession();
    setAuth({ mode: "disabled", status: "anonymous" });
    setSession(null);
    setConversations([]);
    setActiveConversation(null);
  };

  const selectConversation = async (conversation: ChatConversation) => {
    setError(null);
    // Mark the clicked conversation active right away so the sidebar highlight
    // is instant, then swap in its messages once they've loaded (skeleton in
    // between) instead of leaving the previous conversation highlighted.
    setActiveConversation(emptyDetail(conversation));
    setSelectedModel(conversation.model);
    setAttachments([]);
    clearDrafts();
    setMobileSidebarOpen(false);
    setConversationLoading(true);
    try {
      const detail = await fetchChatConversation(await tokenForRequest(), conversation.id);
      if (activeConversationIdRef.current !== conversation.id) return;
      setActiveConversation(detail);
      setSelectedModel(detail.model);
    } catch (caught) {
      if (activeConversationIdRef.current !== conversation.id) return;
      setError(caught instanceof Error ? caught.message : "Unable to open conversation.");
    } finally {
      if (activeConversationIdRef.current === conversation.id) setConversationLoading(false);
    }
  };

  const createConversation = async () => {
    if (!session) return;
    setError(null);
    try {
      const created = await createChatConversation(await tokenForRequest(), selectedModel || session.models[0]!);
      setConversations((current) => [created, ...current]);
      setActiveConversation(emptyDetail(created));
      setSelectedModel(created.model);
      setPrompt("");
      setAttachments([]);
      clearDrafts();
      setMobileSidebarOpen(false);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Unable to create conversation.");
    }
  };

  const refreshList = async (status: ChatConversationStatus) => {
    setStatusFilter(status);
    try {
      const items = await listChatConversations(await tokenForRequest(), status);
      setConversations(items);
      if (items.length > 0) await selectConversation(items[0]!);
      // No conversations left under this filter — rather than leaving the
      // workspace on a dead "No conversation" screen, open a fresh one the
      // same way first-load bootstrap does when the account has none yet.
      else await createConversation();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Unable to load conversations.");
    }
  };

  const patchConversation = async (
    conversation: ChatConversation,
    update: Partial<Pick<ChatConversation, "title" | "model" | "status" | "pinned">>
  ) => {
    try {
      const updated = await updateChatConversation(await tokenForRequest(), conversation, update);
      if (updated.status !== statusFilter) {
        setConversations((current) => current.filter((item) => item.id !== updated.id));
        setActiveConversation((current) => (current?.id === updated.id ? null : current));
      } else {
        replaceConversation(updated);
        setActiveConversation((current) => (current?.id === updated.id ? { ...current, ...updated } : current));
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Unable to update conversation.");
    }
  };

  const patchActiveConversation = async (
    update: Partial<Pick<ChatConversation, "title" | "model" | "status" | "pinned">>
  ) => {
    if (!activeConversation) return;
    await patchConversation(activeConversation, update);
  };

  const removeConversation = async (conversation: ChatConversation) => {
    if (!globalThis.confirm(`Delete “${conversation.title}”? This permanently removes its chat history.`)) return;
    try {
      await deleteChatConversation(await tokenForRequest(), conversation.id);
      const remaining = conversations.filter((item) => item.id !== conversation.id);
      setConversations(remaining);
      if (activeConversation?.id === conversation.id) {
        if (remaining[0]) await selectConversation(remaining[0]);
        // Deleted the last remaining conversation — auto-create and open a
        // new one instead of leaving the workspace with no active
        // conversation and every chat control disabled.
        else await createConversation();
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Unable to delete conversation.");
    }
  };

  const downloadExport = async (conversation: ChatConversation | null = activeConversation) => {
    if (!conversation) return;
    try {
      const exported = await exportChatConversation(await tokenForRequest(), conversation.id);
      const url = URL.createObjectURL(new Blob([JSON.stringify(exported, null, 2)], { type: "application/json" }));
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = `federis-${conversation.id}.json`;
      anchor.click();
      URL.revokeObjectURL(url);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Unable to export conversation.");
    }
  };

  const addFiles = async (files: FileList | null) => {
    if (!files || !session || !activeConversation || !capabilities) return;
    const targetConversationId = activeConversation.id;
    const extensionTypes: Record<string, string> = {
      txt: "text/plain", md: "text/markdown", markdown: "text/markdown", csv: "text/csv", json: "application/json",
      pdf: "application/pdf", docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp",
      wav: "audio/wav", mp3: "audio/mpeg", m4a: "audio/mp4", webm: "audio/webm"
    };
    const room = 5 - attachments.length - drafts.length;
    const picked = Array.from(files).slice(0, Math.max(0, room));
    const newDrafts: DraftFile[] = [];
    setError(null);
    try {
      const next: ChatAttachment[] = [];
      for (const file of picked) {
        const extension = file.name.split(".").pop()?.toLowerCase() ?? "";
        // The extension first: browsers label the same file differently
        // (.md as text/x-markdown or nothing, .csv as application/vnd.ms-excel).
        const mediaType = (extensionTypes[extension] || file.type || "").split(";")[0]!;
        const binaryDocument = mediaType === "application/pdf" || mediaType.includes("officedocument");
        if (!mediaType) throw new Error(`${file.name}: unsupported file type.`);
        if (binaryDocument && !capabilities.binaryDocuments) throw new Error("Binary document processing is not configured.");
        // Vision is per-model, not a platform-wide toggle: modelImageInput
        // reflects whether THIS conversation's selected model actually
        // supports image input (declared at deploy time, or confirmed by
        // real HF/provider capability discovery).
        if (mediaType.startsWith("image/") && !capabilities.modelImageInput) {
          throw new Error(`"${shortModelName(selectedModel)}" does not support image input. Switch to a vision-capable model to upload images.`);
        }
        if (mediaType.startsWith("audio/") && !capabilities.voiceInput) throw new Error("Voice input is not configured.");
        if (file.size > capabilities.maximumUploadBytes) {
          throw new Error(`${file.name}: maximum size is ${Math.floor(capabilities.maximumUploadBytes / 1_048_576)} MB.`);
        }
        if (!mediaType.startsWith("audio/")) {
          // Shown from this browser's copy now; uploaded and processed when Send is clicked.
          newDrafts.push({
            id: `draft_${crypto.randomUUID()}`,
            file,
            mediaType,
            ...(mediaType.startsWith("image/") || mediaType.startsWith("video/") ? { previewUrl: URL.createObjectURL(file) } : {})
          });
          continue;
        }
        // A voice note is transcribed into the message, so it is read as soon as it is picked.
        setUploadingNames((current) => [...current, file.name]);
        const uploaded = await uploadChatArtifact(await tokenForRequest(), {
          conversationId: targetConversationId,
          name: file.name,
          mediaType,
          dataBase64: await fileToBase64(file),
          classification: messageClassification
        });
        next.push(uploaded.artifact);
        if (uploaded.transcript && activeConversationIdRef.current === targetConversationId) {
          setPrompt((current) => [current, uploaded.transcript].filter(Boolean).join("\n"));
        }
      }
      if (newDrafts.length > 0 && activeConversationIdRef.current === targetConversationId) {
        setDrafts((current) => [...current, ...newDrafts]);
      } else {
        for (const draft of newDrafts) if (draft.previewUrl) URL.revokeObjectURL(draft.previewUrl);
      }
      if (activeConversationIdRef.current === targetConversationId) {
        setAttachments((current) => [...current, ...next]);
      }
    } catch (caught) {
      if (activeConversationIdRef.current === targetConversationId) {
        setError(caught instanceof Error ? caught.message : "Unable to attach file.");
      }
    } finally {
      if (activeConversationIdRef.current === targetConversationId) {
        setUploadingNames([]);
      }
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  };

  const executeMessage = async (content: string, parentMessageId?: string, carriedAttachments?: ChatAttachment[]) => {
    if (!activeConversation || sending || content.trim().length < 5) return;
    setSending(true);
    setError(null);
    // Files picked but not uploaded yet go up as the message is sent (not when they were picked): the
    // message appears in the chat at once, each file shown from this browser's copy with a spinner on it.
    const toUpload = carriedAttachments === undefined && parentMessageId === undefined && !imageMode ? drafts : [];
    const carried: ChatAttachment[] = carriedAttachments ?? attachments;
    let sentAttachments: ChatAttachment[] = carried;
    const shown: ChatAttachment[] = toUpload.map((draft) => draftAttachment(draft, messageClassification));
    for (const draft of toUpload) if (draft.previewUrl) localPreviewsRef.current.set(draft.id, draft.previewUrl);
    if (toUpload.length > 0) {
      setUploadingIds(new Set(toUpload.map((draft) => draft.id)));
      setDrafts([]);
    }
    setPrompt("");
    // Sent with this message: off the composer now, back in it if the send fails.
    setAttachments([]);
    const base = activeConversation;
    const pendingId = `pending_${crypto.randomUUID()}`;
    const pendingMessage: ChatMessage = {
      id: pendingId,
      conversationId: base.id,
      role: "USER",
      status: "PENDING",
      content: content.trim(),
      classification: messageClassification,
      createdAt: new Date().toISOString(),
      ...(parentMessageId ? { parentMessageId } : {}),
      model: selectedModel,
      attachments: [...carried, ...shown],
      citations: []
    };
    // A live placeholder assistant bubble, filled in token-by-token as the
    // stream arrives. Its final content is always overwritten by the real
    // exchange.assistantMessage once the stream completes — this is only
    // for the responsive "it's typing" feel, never trusted as the actual
    // answer (see sendChatMessageStream's doc comment: guardrail/
    // hallucination refusals and rule-based grounded answers can replace
    // the raw streamed text entirely).
    const streamingId = `streaming_${crypto.randomUUID()}`;
    const streamingMessage: ChatMessage = {
      id: streamingId,
      conversationId: base.id,
      role: "ASSISTANT",
      status: "PENDING",
      content: "",
      classification: messageClassification,
      createdAt: new Date().toISOString(),
      parentMessageId: pendingId,
      model: selectedModel,
      attachments: [],
      citations: []
    };
    setActiveConversation({ ...base, messages: [...base.messages, pendingMessage] });
    const controller = new AbortController();
    abortRef.current = controller;
    let uploadedAll = toUpload.length === 0;
    try {
      if (toUpload.length > 0) {
        const uploadedNow: ChatAttachment[] = [];
        for (const draft of toUpload) {
          const uploaded = await uploadChatArtifact(await tokenForRequest(), {
            conversationId: base.id,
            name: draft.file.name,
            mediaType: draft.mediaType,
            dataBase64: await fileToBase64(draft.file),
            classification: messageClassification
          });
          uploadedNow.push(uploaded.artifact);
          if (draft.previewUrl) localPreviewsRef.current.set(uploaded.artifact.id, draft.previewUrl);
          setUploadingIds((current) => {
            const next = new Set(current);
            next.delete(draft.id);
            return next;
          });
        }
        uploadedAll = true;
        sentAttachments = [...carried, ...uploadedNow];
      }
      if (imageMode) {
        // Square until the server has read the prompt; the plan then gives
        // the real shape (and whether this edits the previous image).
        setImageJob({ aspectRatio: "1:1", editing: false });
        const exchange = await generateChatImageStream(
          await tokenForRequest(),
          base.id,
          { prompt: content.trim(), classification: messageClassification },
          (plan) => setImageJob({ aspectRatio: plan.aspectRatio, editing: plan.mode === "EDIT" }),
          controller.signal
        );
        const editing = exchange.plan?.mode === "EDIT";
        setRenderingImages((current) => {
          const next = new Map(current);
          for (const attachment of exchange.assistantMessage.attachments) {
            if (attachment.kind === "GENERATED_IMAGE") next.set(attachment.id, { editing });
          }
          return next;
        });
        replaceConversation(exchange.conversation);
        setActiveConversation({
          ...base,
          ...exchange.conversation,
          messages: [...base.messages, exchange.userMessage, exchange.assistantMessage]
        });
        setImageMode(false);
      } else {
        const exchange = await sendChatMessageStream(
          await tokenForRequest(),
          base.id,
          {
            content: content.trim(),
            model: selectedModel,
            classification: messageClassification,
            webSearch,
            artifactReferences: sentAttachments.map((attachment) => ({ artifactId: attachment.id })),
            ...(parentMessageId ? { parentMessageId } : {})
          },
          (token) => {
            if (activeConversationIdRef.current !== base.id) return;
            setActiveConversation((current) => {
              if (!current) return current;
              const existing = current.messages.find((message) => message.id === streamingId);
              const updated = existing
                ? { ...existing, content: existing.content + token }
                : { ...streamingMessage, content: token };
              return {
                ...current,
                messages: existing
                  ? current.messages.map((message) => (message.id === streamingId ? updated : message))
                  : [...current.messages, updated]
              };
            });
          },
          controller.signal
        );
        replaceConversation(exchange.conversation);
        setActiveConversation({
          ...base,
          ...exchange.conversation,
          // Drop the transient streaming bubble (if any tokens arrived) and
          // append the real, persisted messages — this is the
          // reconciliation step: whatever was streamed is discarded in
          // favor of exchange.assistantMessage, the actual source of truth.
          messages: [
            ...base.messages.filter((message) => message.id !== streamingId),
            exchange.userMessage,
            exchange.assistantMessage
          ]
        });
      }
      setModelLoading(null);
    } catch (caught) {
      if (caught instanceof ChatRequestError && caught.errorCode === MODEL_LOADING_ERROR_CODE) {
        // Not persisted: drop the pending turn and resend it when the model is up.
        setActiveConversation((current) => current ? {
          ...current,
          messages: current.messages.filter((message) => message.id !== pendingId && message.id !== streamingId)
        } : current);
        const now = Date.now();
        setModelLoading((current) => ({
          message: caught.message,
          content: content.trim(),
          ...(parentMessageId ? { parentMessageId } : {}),
          attachments: sentAttachments,
          retryAt: now + Math.max(5, caught.retryAfterSeconds ?? 30) * 1000,
          giveUpAt: current?.content === content.trim() ? current.giveUpAt : now + MODEL_LOAD_WAIT_MS
        }));
        return;
      }
      setModelLoading(null);
      // A file that did not go up goes back to the composer, to be sent again.
      if (!uploadedAll) setDrafts((current) => [...toUpload, ...current]);
      setAttachments((current) => (current.length > 0 ? current : sentAttachments));
      if (caught instanceof ChatRequestError && caught.errorCode === MODEL_SUSPENDED_ERROR_CODE) {
        // RBI MRMF kill switch: the partial answer is withdrawn (the streaming
        // bubble is dropped below); the user is told why and what to do.
        setError("This model has been suspended by governance, so its answer was withdrawn. Please choose another model and send your message again.");
      } else if (!(caught instanceof DOMException && caught.name === "AbortError")) {
        setError(caught instanceof Error ? caught.message : "The request could not be completed.");
      }
      setActiveConversation((current) => current ? {
        ...current,
        messages: current.messages
          .filter((message) => message.id !== streamingId)
          .map((message) => message.id === pendingId ? { ...message, status: "FAILED" } : message)
      } : current);
    } finally {
      abortRef.current = null;
      setImageJob(null);
      setUploadingIds(new Set());
      setSending(false);
    }
  };

  // Resend a held message once its model's ETA has passed.
  useEffect(() => {
    if (!modelLoading) return;
    const timer = setInterval(() => setLoadingNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [modelLoading]);
  useEffect(() => {
    if (!modelLoading || sending || loadingNow < modelLoading.retryAt) return;
    if (loadingNow > modelLoading.giveUpAt) {
      setModelLoading(null);
      setError("The model is taking too long to load. Please try again later.");
      return;
    }
    void executeMessage(modelLoading.content, modelLoading.parentMessageId, modelLoading.attachments);
  }, [modelLoading, loadingNow, sending]);

  const sendPrompt = async (event?: FormEvent) => {
    event?.preventDefault();
    await executeMessage(prompt);
  };

  const handleComposerKey = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void sendPrompt();
    }
  };

  const regenerate = (message: ChatMessage) => {
    const parent = activeConversation?.messages.find((item) => item.id === message.parentMessageId);
    if (parent) void executeMessage(parent.content, parent.id);
  };

  const submitFeedback = async (message: ChatMessage, rating: "UP" | "DOWN") => {
    if (!activeConversation) return;
    try {
      const updated = await submitChatFeedback(await tokenForRequest(), activeConversation.id, message.id, rating);
      setActiveConversation((current) => current ? {
        ...current,
        messages: current.messages.map((item) => item.id === updated.id ? updated : item)
      } : current);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Unable to record feedback.");
    }
  };

  const escalateMessage = async (message: ChatMessage, reason: string | undefined): Promise<HumanEscalation> => {
    if (!activeConversation) throw new Error("Open the conversation again and retry.");
    return requestHumanEscalation(await tokenForRequest(), activeConversation.id, message.id, reason);
  };

  const loadArtifact = async (attachment: ChatAttachment): Promise<Blob> => {
    if (!attachment.downloadPath) throw new Error("Artifact download is unavailable.");
    return fetchChatArtifact(await tokenForRequest(), attachment.downloadPath);
  };

  const speakMessage = async (message: ChatMessage) => {
    if (!activeConversation || !capabilities?.voiceOutput) return;
    let audioUrl: string | undefined;
    try {
      const attachment = await synthesizeChatSpeech(
        await tokenForRequest(),
        activeConversation.id,
        message.id
      );
      const blob = await loadArtifact(attachment);
      audioUrl = URL.createObjectURL(blob);
      const audio = new Audio(audioUrl);
      audio.onended = () => {
        if (audioUrl) URL.revokeObjectURL(audioUrl);
      };
      await audio.play();
    } catch (caught) {
      if (audioUrl) URL.revokeObjectURL(audioUrl);
      if (caught instanceof DOMException && caught.name === "NotAllowedError") return;
      setError(caught instanceof Error ? caught.message : "Unable to synthesize speech.");
    }
  };

  const toggleRecording = async () => {
    if (recording) {
      mediaRecorderRef.current?.stop();
      return;
    }
    if (!activeConversation || !capabilities?.voiceInput || !navigator.mediaDevices?.getUserMedia) {
      setError("Voice input is not available in this deployment or browser.");
      return;
    }
    const targetConversationId = activeConversation.id;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const recorder = new MediaRecorder(stream);
      mediaStreamRef.current = stream;
      mediaRecorderRef.current = recorder;
      audioChunksRef.current = [];
      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) audioChunksRef.current.push(event.data);
      };
      recorder.onstop = () => {
        const mediaType = recorder.mimeType.split(";")[0] || "audio/webm";
        const blob = new Blob(audioChunksRef.current, { type: mediaType });
        mediaStreamRef.current?.getTracks().forEach((track) => track.stop());
        mediaStreamRef.current = null;
        mediaRecorderRef.current = null;
        setRecording(false);
        setUploadingNames(["Voice note"]);
        void (async () => {
          try {
            const uploaded = await uploadChatArtifact(await tokenForRequest(), {
              conversationId: targetConversationId,
              name: `voice-note-${Date.now()}.${mediaType === "audio/mp4" ? "m4a" : "webm"}`,
              mediaType,
              dataBase64: await fileToBase64(blob),
              classification: messageClassification
            });
            if (activeConversationIdRef.current === targetConversationId) {
              setAttachments((current) => [...current, uploaded.artifact]);
              if (uploaded.transcript) setPrompt((current) => [current, uploaded.transcript].filter(Boolean).join("\n"));
            }
          } catch (caught) {
            if (activeConversationIdRef.current === targetConversationId) {
              setError(caught instanceof Error ? caught.message : "Unable to process voice note.");
            }
          } finally {
            if (activeConversationIdRef.current === targetConversationId) {
              setUploadingNames([]);
            }
          }
        })();
      };
      recorder.start();
      setRecording(true);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Microphone permission was denied.");
    }
  };

  if (loading) return <div className="federis-chat-surface loading-screen"><img src="/federis-ai-logo.svg" alt="Federis AI" /><span>Opening secure workspace...</span></div>;
  if (!session && embedded) return <StandaloneDisabled detail={error} />;
  if (!session) return <LoginScreen error={error} loading={loading} onLocalLogin={handleLocalLogin} />;

  const isArchived = activeConversation?.status === "ARCHIVED";

  return (
    <div className={`federis-chat-surface app-shell ${embedded ? "embedded" : "standalone"} ${sidebarOpen ? "chat-sidebar-visible" : "chat-sidebar-collapsed"}`}>
      <aside className={`chat-sidebar ${mobileSidebarOpen ? "mobile-visible" : ""}`}>
        <div className="chat-sidebar-head">
          <a
            className="chat-sidebar-logo"
            href="/dashboard"
            title="Go to dashboard"
            onClick={(event) => {
              if (onLogoClick) {
                event.preventDefault();
                onLogoClick();
              }
            }}
          >
            <img className="chat-sidebar-mark" src="/federis-mark.svg" alt="" width={32} height={32} />
            <span className="chat-sidebar-brand">
              <span className="chat-sidebar-name">Federis</span>
              <span className="chat-sidebar-tag">Sovereign AI Control Plane</span>
            </span>
          </a>
          <button className="icon-button desktop-only" onClick={() => setSidebarOpen(false)} title="Collapse sidebar"><PanelLeftClose size={18} /></button>
          <button className="icon-button mobile-only" onClick={() => setMobileSidebarOpen(false)} title="Close menu"><X size={19} /></button>
        </div>
        <button className="new-chat" onClick={() => void createConversation()}><MessageSquarePlus size={17} />New conversation</button>
        <label className="search-box"><Search size={15} /><input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search conversations" /></label>
        <div className="conversation-filters">
          <button className={statusFilter === "ACTIVE" ? "active" : ""} onClick={() => void refreshList("ACTIVE")}>Chats</button>
          <button className={statusFilter === "ARCHIVED" ? "active" : ""} onClick={() => void refreshList("ARCHIVED")}>Archived</button>
        </div>
        <nav className="conversation-list" aria-label="Conversations">
          {filteredConversations.map((conversation) => (
            <div className={`conversation-row ${conversation.id === activeConversation?.id ? "active" : ""}`} key={conversation.id}>
              <button onClick={() => void selectConversation(conversation)}>
                <span>{conversation.pinned && <Pin size={11} fill="currentColor" />}{conversation.title}</span>
              </button>
              <ConversationMenu
                title={conversation.title}
                pinned={conversation.pinned}
                archived={conversation.status === "ARCHIVED"}
                onRename={() => setRenaming(conversation)}
                onTogglePin={() => void patchConversation(conversation, { pinned: !conversation.pinned })}
                onToggleArchive={() => void patchConversation(conversation, { status: conversation.status === "ARCHIVED" ? "ACTIVE" : "ARCHIVED" })}
                onExport={() => void downloadExport(conversation)}
                onDelete={() => void removeConversation(conversation)}
              />
            </div>
          ))}
        </nav>
        <div className="chat-sidebar-profile">
          <div className="avatar" aria-hidden="true"><User size={16} /></div>
          <div><strong>{session.user.displayName}</strong><span className="clearance-pill">{session.user.clearance}</span></div>
          <button className="icon-button" onClick={signOut} title="Sign out"><LogOut size={17} /></button>
        </div>
      </aside>

      {mobileSidebarOpen && <button className="chat-sidebar-scrim" onClick={() => setMobileSidebarOpen(false)} aria-label="Close navigation" />}

      <main className="workspace">
        <header className="topbar">
          <div className="topbar-start">
            <button className="icon-button mobile-only" onClick={() => setMobileSidebarOpen(true)} title="Open menu"><Menu size={20} /></button>
            {!sidebarOpen && <button className="icon-button desktop-only" onClick={() => setSidebarOpen(true)} title="Expand sidebar"><PanelLeftOpen size={19} /></button>}
            <button className="conversation-title title-button" onClick={() => activeConversation && setRenaming(activeConversation)} disabled={!activeConversation} title="Rename conversation">{activeConversation?.title ?? "No conversation"}</button>
          </div>
          <div className="topbar-actions">
            {activeConversation && <button className={`icon-button ${activeConversation.pinned ? "active-control" : ""}`} onClick={() => void patchActiveConversation({ pinned: !activeConversation.pinned })} title={activeConversation.pinned ? "Unpin conversation" : "Pin conversation"}><Pin size={16} /></button>}
            {activeConversation && <button className="icon-button" onClick={() => void patchActiveConversation({ status: isArchived ? "ACTIVE" : "ARCHIVED" })} title={isArchived ? "Restore conversation" : "Archive conversation"}><Archive size={16} /></button>}
            {activeConversation && <button className="icon-button" onClick={() => void downloadExport()} title="Export conversation"><Download size={16} /></button>}
            <Dropdown
              variant="model"
              icon={<ShieldCheck size={15} />}
              ariaLabel="Model"
              value={selectedModel}
              disabled={!activeConversation || isArchived}
              options={session.models.map((model) => {
                const badge = modelBadge(modelStatuses[model]);
                return { value: model, label: shortModelName(model), ...(badge ? { badge } : {}) };
              })}
              onOpen={refreshModelStatuses}
              onChange={(model) => { setSelectedModel(model); void patchActiveConversation({ model }); }}
            />
          </div>
        </header>

        <section className="chat-scroll">
          {conversationLoading ? (
            <div className="messages messages-skeleton" aria-busy="true" aria-label="Loading conversation">
              {[0, 1, 2, 3].map((row) => (
                <div className={`skeleton-row ${row % 2 ? "skeleton-row--assistant" : "skeleton-row--user"}`} key={row}>
                  <div className="skeleton-bubble">
                    <span className="skeleton-line" />
                    <span className="skeleton-line" />
                    <span className="skeleton-line skeleton-line--short" />
                  </div>
                </div>
              ))}
            </div>
          ) : activeConversation?.messages.length ? (
            <div className="messages">
              {firstDisclosure && !disclosureSeen && (
                <AiDisclosureBanner
                  disclosure={firstDisclosure}
                  onAcknowledge={() => {
                    acknowledgeDisclosure();
                    setDisclosureSeen(true);
                  }}
                />
              )}
              {activeConversation.messages.map((message) => (
                <Message
                  message={message}
                  key={message.id}
                  canSpeak={Boolean(capabilities?.voiceOutput)}
                  loadArtifact={loadArtifact}
                  onEdit={(item) => setPrompt(item.content)}
                  onEscalate={escalateMessage}
                  onFeedback={(item, rating) => void submitFeedback(item, rating)}
                  onRegenerate={regenerate}
                  onSpeak={(item) => void speakMessage(item)}
                  renderingImages={renderingImages}
                  localPreviews={localPreviewsRef.current}
                  uploadingIds={uploadingIds}
                />
              ))}
              {sending && imageJob && (
                <article className="message message-assistant">
                  <div className="message-avatar" aria-hidden="true"><ShieldCheck size={17} /></div>
                  <div className="message-body">
                    <div className="message-label">Federis AI</div>
                    <ImageGenerating aspectRatio={imageJob.aspectRatio} editing={imageJob.editing} />
                  </div>
                </article>
              )}
              {sending && !imageJob && <div className="thinking"><ShieldCheck size={17} /><span /><span /><span /></div>}
              <div ref={endRef} />
            </div>
          ) : (
            <div className="empty-state">
              {isArchived ? (
                <>
                  <div className="empty-symbol"><ShieldCheck size={28} /></div>
                  <h1 style={{color:"#18231f"}}>Archived conversation</h1>
                  <p style={{color:"var(--muted)"}}>Restore this conversation to continue it.</p>
                </>
              ) : (
                <>
                  <div className="welcome-hero">
                    <div className="empty-symbol"><ShieldCheck size={30} /></div>
                    <h1>How can Federis help?</h1>
                    <p className="hero-sub">Available models, sources, and governance controls depend on the connected workspace.</p>
                    <div className="suggestion-grid">
                      {suggestions.map((suggestion) => (
                        <button key={suggestion} onClick={() => void executeMessage(suggestion)}>
                          <span className="suggestion-text">{suggestion}</span>
                        </button>
                      ))}
                    </div>
                  </div>
                  <div className="welcome-caps">
                    <span className="welcome-cap"><ShieldCheck size={10} />Workspace-scoped</span>
                    <span className="welcome-cap">Capabilities verified at runtime</span>
                  </div>
                </>
              )}
            </div>
          )}
        </section>

        <footer className="composer-wrap">
          {modelLoading && !sending && (
            <div className="model-loading" role="status" aria-live="polite">
              <span className="model-loading-spinner" aria-hidden="true" />
              <span>
                {modelLoading.message.replace(/ Your request will go through once it's ready\.$/u, "")}{" "}
                <strong>Sending your message in {Math.max(0, Math.ceil((modelLoading.retryAt - loadingNow) / 1000))} s.</strong>
              </span>
              <button onClick={() => { setPrompt(modelLoading.content); setAttachments(modelLoading.attachments); setModelLoading(null); }} aria-label="Cancel sending">Cancel</button>
            </div>
          )}
          {error && <div className="request-error" role="alert"><span>{error}</span><button onClick={() => setError(null)} aria-label="Dismiss error"><X size={15} /></button></div>}
          {(attachments.length > 0 || drafts.length > 0 || uploading) && (
            <div className="attachment-tray">
              {uploadingNames.map((name, index) => (
                <span key={`uploading-${index}`} className="uploading" role="status" aria-label={`Processing ${name}`}>
                  <span className="model-loading-spinner" aria-hidden="true" />{name}<small>Processing securely…</small>
                </span>
              ))}
              {drafts.map((draft) => (
                <TrayAttachment
                  key={draft.id}
                  attachment={draftAttachment(draft, messageClassification)}
                  localUrl={draft.previewUrl}
                  load={loadArtifact}
                  onRemove={() => {
                    if (draft.previewUrl) URL.revokeObjectURL(draft.previewUrl);
                    setDrafts((current) => current.filter((item) => item.id !== draft.id));
                  }}
                />
              ))}
              {attachments.map((attachment) => (
                <TrayAttachment
                  key={attachment.id}
                  attachment={attachment}
                  localUrl={localPreviewsRef.current.get(attachment.id)}
                  load={loadArtifact}
                  onRemove={() => {
                    const localUrl = localPreviewsRef.current.get(attachment.id);
                    if (localUrl) URL.revokeObjectURL(localUrl);
                    localPreviewsRef.current.delete(attachment.id);
                    setAttachments((current) => current.filter((item) => item.id !== attachment.id));
                  }}
                />
              ))}
            </div>
          )}
          <div className="composer-tools" aria-label="Chat capabilities">
            <button
              type="button"
              className={webSearch ? "active" : ""}
              disabled={!capabilities?.publicWebSearch || imageMode || messageClassification !== "PUBLIC"}
              onClick={() => setWebSearch((current) => !current)}
              title={!capabilities?.publicWebSearch ? "Web search is not enabled on this deployment" : messageClassification !== "PUBLIC" ? "Web search is available when Data is PUBLIC: the question is sent to public search engines" : webSearch ? "Web search active — click to disable" : "Search the public web for up-to-date answers"}
            ><Globe2 size={14} />Web</button>
            {capabilities?.modelImageOutput && (
              <button
                type="button"
                className={imageMode ? "active" : ""}
                disabled={!capabilities?.imageGeneration || imageOnlyModel}
                onClick={() => {
                  setImageMode((current) => !current);
                  setWebSearch(false);
                  setAttachments([]);
                  clearDrafts();
                }}
                title="Generate a governed image"
              ><Image size={14} />Create image</button>
            )}
            <label className="message-classification">
              Data
              <Dropdown
                variant="classification"
                ariaLabel="Message classification"
                value={messageClassification}
                options={classificationOrder
                  .slice(0, classificationOrder.indexOf(session.user.clearance) + 1)
                  .map((classification) => ({ value: classification, label: classification }))}
                onChange={(next) => setMessageClassification(next as Classification)}
              />
            </label>
          </div>
          <form className="composer" onSubmit={(event) => void sendPrompt(event)}>
            <input
              ref={fileInputRef}
              type="file"
              multiple
              hidden
              accept={`.txt,.md,.csv,.json,.pdf,.docx,.pptx,.xlsx${capabilities?.modelImageInput ? ",.png,.jpg,.jpeg,.webp" : ""},.wav,.mp3,.m4a,.webm`}
              onChange={(event) => void addFiles(event.target.files)}
            />
            <button type="button" className="attach-button" disabled={isArchived || imageMode || uploading || attachments.length + drafts.length >= 5} onClick={() => fileInputRef.current?.click()} title="Attach governed document, image, or audio" aria-label="Attach file"><Paperclip size={18} /></button>
            <button type="button" className={`attach-button ${recording ? "recording" : ""}`} disabled={isArchived || imageMode || !capabilities?.voiceInput || uploading} onClick={() => void toggleRecording()} title={recording ? "Stop recording" : "Record voice note"} aria-label={recording ? "Stop recording" : "Record voice note"}>{recording ? <Square size={14} fill="currentColor" /> : <Mic size={18} />}</button>
            <textarea ref={textareaRef} value={prompt} onChange={(event) => setPrompt(event.target.value)} onKeyDown={handleComposerKey} placeholder={isArchived ? "Restore this conversation to continue" : imageMode ? "Describe the image to create" : webSearch ? "Ask anything — I'll search the web for you" : "Ask Federis AI anything"} rows={1} maxLength={4000} aria-label="Message" disabled={isArchived} />
            {sending ? (
              <button type="button" className="send-button stop" onClick={() => abortRef.current?.abort()} title="Stop response"><Square size={15} fill="currentColor" /></button>
            ) : (
              <button type="submit" className="send-button" disabled={isArchived || uploading || sending || prompt.trim().length < 5} title={imageMode ? "Generate image" : "Send message"}>{imageMode ? <Image size={18} /> : <Send size={18} />}</button>
            )}
          </form>
          <div className="composer-meta"><ShieldCheck size={13} />Responses follow the controls reported by the connected Federis workspace</div>
        </footer>
      </main>
      {renaming && (
        <RenameConversationModal
          title={renaming.title}
          onSave={(title) => patchConversation(renaming, { title })}
          onClose={() => setRenaming(null)}
        />
      )}
    </div>
  );
};

export const App = () => {
  if (!getRuntimeConfig().standaloneEnabled) {
    return <StandaloneDisabled />;
  }

  return <FederisChatWorkspace />;
};
