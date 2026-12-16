import type { ReactNode } from "react";

import { Tooltip } from "./Tooltip.js";

// Facts as rows: the label on the left, its value on the right, a rule
// between. A "?" beside a label explains it on hover.

export type DefinitionRow = { label: string; value: ReactNode; help?: string; mono?: boolean; muted?: boolean };

const cell = { padding: "9px 0", borderBottom: "1px solid var(--gov-border)", fontSize: 13 } as const;

export function DefinitionList({ rows, label }: { rows: readonly DefinitionRow[]; label?: string }) {
  return (
    <dl aria-label={label} style={{ display: "grid", gridTemplateColumns: "minmax(110px, 36%) minmax(0, 1fr)", margin: 0, borderTop: "1px solid var(--gov-border)" }}>
      {rows.map((row) => (
        <div key={row.label} style={{ display: "contents" }}>
          <dt style={{ ...cell, paddingRight: 12, color: "var(--text-secondary)", display: "flex", gap: 6, alignItems: "baseline" }}>
            {row.label}
            {row.help && <Tooltip text={row.help} />}
          </dt>
          <dd className={row.mono && !row.muted ? "gov-mono" : undefined} style={{ ...cell, margin: 0, overflowWrap: "anywhere", color: row.muted ? "var(--text-muted)" : "var(--text-primary)" }}>
            {row.value}
          </dd>
        </div>
      ))}
    </dl>
  );
}
