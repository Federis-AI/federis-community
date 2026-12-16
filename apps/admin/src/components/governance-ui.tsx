import React from "react";
import { Check, ChevronRight, Plus } from "lucide-react";

import "../styles/governance-ui.css";

// The MRMF governance screens' shared building blocks (styles in
// styles/governance-ui.css): one look for every tab — page header, tabs
// with counts, the dashed action banner, stat cards, record cards with
// pills, outlined actions and a key/value strip, detail columns with
// checklists, section cards, tables, notices and empty states. Everything
// is theme-token based; nothing here fetches or holds data.

export type GovTone = "success" | "warning" | "danger" | "info" | "purple" | "indigo" | "neutral";

/** Wraps a governance screen so the shared tokens apply. */
export function GovScope({ children, className }: { children: React.ReactNode; className?: string }) {
  return <div className={`gov${className ? ` ${className}` : ""}`}>{children}</div>;
}

export function GovPageHeader({ icon, title, subtitle }: { icon: React.ReactNode; title: string; subtitle?: React.ReactNode }) {
  return (
    <div className="gov-header">
      <span className="gov-header__icon" aria-hidden="true">
        {icon}
      </span>
      <div style={{ minWidth: 0 }}>
        <h1 className="gov-header__title">{title}</h1>
        {subtitle && <p className="gov-header__subtitle">{subtitle}</p>}
      </div>
    </div>
  );
}

export type GovTabItem<T extends string> = { id: T; label: string; count?: number | undefined };

export function GovTabs<T extends string>({
  tabs,
  active,
  onChange,
  label = "Sections"
}: {
  tabs: ReadonlyArray<GovTabItem<T>>;
  active: T;
  onChange: (tab: T) => void;
  label?: string;
}) {
  return (
    <div className="gov-tabs" role="tablist" aria-label={label}>
      {tabs.map((tab) => (
        <button key={tab.id} type="button" role="tab" aria-selected={tab.id === active} className="gov-tab" onClick={() => onChange(tab.id)}>
          {tab.label}
          {tab.count !== undefined && tab.count > 0 && <span className="gov-tab__count">{tab.count}</span>}
        </button>
      ))}
    </div>
  );
}

/** Small segmented tabs inside a section (e.g. Parties · Attestations · Validation). */
export function GovSubTabs<T extends string>({ tabs, active, onChange, label }: { tabs: ReadonlyArray<GovTabItem<T>>; active: T; onChange: (tab: T) => void; label: string }) {
  return (
    <div className="gov-subtabs" role="tablist" aria-label={label}>
      {tabs.map((tab) => (
        <button key={tab.id} type="button" role="tab" aria-selected={tab.id === active} className="gov-subtab" onClick={() => onChange(tab.id)}>
          {tab.label}
          {tab.count !== undefined && tab.count > 0 ? ` (${tab.count})` : ""}
        </button>
      ))}
    </div>
  );
}

/** The dashed call-to-action row ("Register an AI model … Start registration ›"). */
export function GovActionBanner({
  title,
  detail,
  actionLabel,
  onAction,
  expanded
}: {
  title: string;
  detail?: string;
  actionLabel: string;
  onAction: () => void;
  expanded?: boolean;
}) {
  return (
    <div className="gov-banner">
      <div className="gov-banner__lead">
        <span className="gov-banner__icon" aria-hidden="true">
          <Plus size={15} />
        </span>
        <span>
          <strong>{title}</strong>
          {detail && <> {detail}</>}
        </span>
      </div>
      <button type="button" className="gov-banner__action" onClick={onAction} aria-expanded={expanded}>
        {actionLabel}
        <ChevronRight size={15} style={{ transform: expanded ? "rotate(90deg)" : undefined, transition: "transform 0.15s" }} />
      </button>
    </div>
  );
}

export type GovStatItem = {
  label: string;
  value: React.ReactNode;
  caption?: string;
  /** success: all good; warning/danger highlight the card; neutral: plain. */
  tone?: "success" | "warning" | "danger" | "neutral";
  /** A status dot in the corner. */
  dot?: boolean;
  /** Force text-mode typography (14px sans-serif) vs metric/number mono (22px). */
  isText?: boolean;
  /** Extra content under the value (a chart). */
  footer?: React.ReactNode;
  /** An icon before the label. */
  icon?: React.ReactNode;
  /** A line of explanation under the value. */
  sub?: React.ReactNode;
  /** The figure in a colour of its own, in large sans-serif type (a headline number). */
  valueColor?: string;
  /** Full explanation on hover. */
  title?: string;
};

export function GovStatGrid({ items, minWidth, className }: { items: readonly GovStatItem[]; minWidth?: number; className?: string }) {
  return (
    <div className={`gov-stats${className ? ` ${className}` : ""}`} style={minWidth ? { gridTemplateColumns: `repeat(auto-fit, minmax(${minWidth}px, 1fr))` } : undefined}>
      {items.map((item) => {
        const isText =
          item.isText ??
          (typeof item.value === "string" && !/^\s*[\d.,%+\-—/]+\s*$/.test(item.value));
        return (
          <div key={item.label} className="gov-stat" data-tone={item.tone ?? "neutral"} title={item.title}>
            {item.dot && <span className="gov-stat__dot" aria-hidden="true" />}
            <div className="gov-stat__label" data-icon={item.icon ? "true" : undefined}>
              {item.icon}
              {item.label}
            </div>
            <div className="gov-stat__row">
              <span className="gov-stat__value" data-text={isText ? "true" : undefined} data-large={item.valueColor ? "true" : undefined} style={item.valueColor ? { color: item.valueColor } : undefined}>
                {item.value}
              </span>
              {item.caption && <span className="gov-stat__caption">{item.caption}</span>}
            </div>
            {item.sub && <div className="gov-stat__sub">{item.sub}</div>}
            {item.footer && <div className="gov-stat__footer">{item.footer}</div>}
          </div>
        );
      })}
    </div>
  );
}

export function GovCard({
  children,
  highlight,
  tone,
  as: Tag = "div",
  ...rest
}: {
  children: React.ReactNode;
  highlight?: boolean | undefined;
  tone?: "danger" | "warning" | undefined;
  as?: "div" | "section" | "article" | undefined;
} & Omit<React.HTMLAttributes<HTMLElement>, "children">) {
  return (
    <Tag className="gov-card" data-highlight={highlight ? "true" : undefined} data-tone={tone} {...rest}>
      {children}
    </Tag>
  );
}

/** A section card's heading row: title, description and actions on the right. */
export function GovSectionHead({ title, description, actions }: { title: React.ReactNode; description?: React.ReactNode; actions?: React.ReactNode }) {
  return (
    <div className="gov-section-head">
      <div style={{ minWidth: 0 }}>
        <h2 className="gov-section-head__title">{title}</h2>
        {description && <p className="gov-section-head__description">{description}</p>}
      </div>
      {actions && <div className="gov-section-head__actions">{actions}</div>}
    </div>
  );
}

export function GovRecordHeader({
  icon,
  title,
  version,
  subtitle,
  tag,
  badges
}: {
  icon?: React.ReactNode;
  title: React.ReactNode;
  version?: string | undefined;
  /** Monospace identifiers line ("id · runtime · provider model"). */
  subtitle?: React.ReactNode;
  /** A small pill after the title (e.g. "Expanded record"). */
  tag?: React.ReactNode;
  badges?: React.ReactNode;
}) {
  return (
    <div className="gov-record__head">
      <div className="gov-record__identity">
        {icon && (
          <span className="gov-record__icon" aria-hidden="true">
            {icon}
          </span>
        )}
        <div style={{ minWidth: 0 }}>
          <div className="gov-record__title">
            <span>{title}</span>
            {version && <span className="gov-record__version">({version})</span>}
            {tag}
          </div>
          {subtitle && <div className="gov-record__subtitle">{subtitle}</div>}
        </div>
      </div>
      {badges && <div className="gov-record__badges">{badges}</div>}
    </div>
  );
}

/** The action row under a record header: tone-coded actions left, secondary actions right. */
export function GovRecordActions({ left, right }: { left?: React.ReactNode; right?: React.ReactNode }) {
  return (
    <div className="gov-record__actions">
      <div className="gov-record__actions-left">{left}</div>
      <div className="gov-record__actions-right">{right}</div>
    </div>
  );
}

export function GovPill({
  tone = "neutral",
  icon,
  dot,
  solid,
  title,
  children
}: {
  tone?: GovTone | undefined;
  icon?: "check" | undefined;
  dot?: boolean | undefined;
  solid?: boolean | undefined;
  title?: string | undefined;
  children: React.ReactNode;
}) {
  return (
    <span className="gov-pill" data-tone={tone} data-solid={solid ? "true" : undefined} title={title}>
      {icon === "check" && <Check size={12} aria-hidden="true" />}
      {dot && <span className="gov-pill__dot" aria-hidden="true" />}
      {children}
    </span>
  );
}

export function GovButton({
  tone = "neutral",
  variant,
  icon,
  children,
  type = "button",
  className,
  ...rest
}: {
  tone?: GovTone | undefined;
  variant?: "primary" | undefined;
  icon?: React.ReactNode;
  children?: React.ReactNode;
} & React.ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button type={type} className={className ? `gov-btn ${className}` : "gov-btn"} data-tone={tone} data-variant={variant} {...rest}>
      {icon}
      {children}
    </button>
  );
}

export function GovButtonGroup({ children }: { children: React.ReactNode }) {
  return <div className="gov-btn-group">{children}</div>;
}

export type GovKeyValue = {
  label: string;
  value: React.ReactNode;
  sub?: React.ReactNode;
  tone?: "danger" | "warning" | "success" | undefined;
  /** Full text on hover when the value is cut short. */
  title?: string | undefined;
  /** Wrap a long value (hash, URI) over lines instead of cutting it short. */
  wrap?: boolean;
};

export function GovKeyValueStrip({ items }: { items: readonly GovKeyValue[] }) {
  return (
    <dl className="gov-kv" style={{ margin: "14px 0 0" }}>
      {items.map((item) => (
        <div key={item.label} style={{ minWidth: 0 }}>
          <dt className="gov-kv__label">{item.label}</dt>
          <dd className="gov-kv__value" data-tone={item.tone} data-wrap={item.wrap ? "true" : undefined} title={item.title} style={{ margin: "4px 0 0" }}>
            {item.value}
          </dd>
          {item.sub && <dd className="gov-kv__sub" style={{ margin: 0 }}>{item.sub}</dd>}
        </div>
      ))}
    </dl>
  );
}

/** The expanded record's columns. */
export function GovDetails({ children }: { children: React.ReactNode }) {
  return <div className="gov-details">{children}</div>;
}

export function GovDetailSection({ title, tone, children }: { title: string; tone?: "success" | "warning" | "danger" | "neutral"; children: React.ReactNode }) {
  return (
    <section style={{ minWidth: 0 }}>
      <h3 className="gov-detail__title">
        {title}
        <span className="gov-detail__title-dot" data-tone={tone ?? "neutral"} aria-hidden="true" />
      </h3>
      {children}
    </section>
  );
}

/** A labelled value in a detail column; `empty` shows the muted placeholder. */
export function GovField({ label, value, sub, empty = "Not recorded" }: { label: string; value?: React.ReactNode; sub?: React.ReactNode; empty?: string }) {
  const missing = value === undefined || value === null || value === "";
  return (
    <div className="gov-field">
      <div className="gov-field__label">{label}:</div>
      <div className="gov-field__value" data-muted={missing ? "true" : undefined}>
        {missing ? empty : value}
      </div>
      {sub && <div className="gov-field__sub">{sub}</div>}
    </div>
  );
}

export type GovCheckState = "pass" | "fail" | "watch" | "none";

export function GovChecklist({ items }: { items: ReadonlyArray<{ label: string; state: GovCheckState }> }) {
  return (
    <ul className="gov-checklist">
      {items.map((item) => (
        <li key={item.label} className="gov-check" data-state={item.state}>
          <span>{item.label}</span>
          {item.state === "pass" && (
            <span className="gov-check__mark" aria-hidden="true">
              <Check size={13} />
            </span>
          )}
        </li>
      ))}
    </ul>
  );
}

export function GovNotice({ tone = "info", icon, children, action }: { tone?: "info" | "success" | "warning" | "danger"; icon?: React.ReactNode; children: React.ReactNode; action?: React.ReactNode }) {
  return (
    <div className="gov-notice" data-tone={tone} role={tone === "danger" ? "alert" : "status"}>
      {icon && <span className="gov-notice__icon">{icon}</span>}
      <div style={{ flex: 1, minWidth: 0 }}>{children}</div>
      {action}
    </div>
  );
}

export function GovEmpty({ children }: { children: React.ReactNode }) {
  return <div className="gov-empty">{children}</div>;
}

export function GovTable({ children, minWidth }: { children: React.ReactNode; minWidth?: number }) {
  return (
    <div className="gov-table-wrap">
      <table className="gov-table" style={minWidth ? { minWidth } : undefined}>
        {children}
      </table>
    </div>
  );
}

/** Maps an MRMF status word to a pill tone. */
export const statusTone = (status: string | null | undefined): GovTone => {
  switch ((status ?? "").toUpperCase()) {
    case "PASS":
    case "APPROVED":
    case "ACTIVE":
    case "IMPLEMENTED":
    case "ACCEPTED":
    case "COMPLETED":
    case "RESOLVED":
    case "ACKNOWLEDGED":
    case "LOW":
      return "success";
    case "WATCH":
    case "PARTIAL":
    case "PENDING":
    case "IN_PROGRESS":
    case "MEDIUM":
    case "INCONCLUSIVE":
    case "VALIDATION_PENDING":
    case "OVERSIGHT_PENDING":
      return "warning";
    case "FAIL":
    case "REJECTED":
    case "GAP":
    case "HIGH":
    case "CRITICAL":
    case "SUSPENDED":
    case "FAILED":
    case "DECOMMISSIONED":
      return "danger";
    default:
      return "neutral";
  }
};
