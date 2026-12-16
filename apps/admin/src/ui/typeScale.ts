import type { CSSProperties } from "react";

// One type scale for inline-styled admin pages, so a section heading never
// outranks the page title and body text, labels and meta read as distinct
// steps:
//   title 22 · section 15 · body 13 · meta 12 · label 11 · stat 24
export const typeScale = {
  pageTitle: { fontSize: "22px", fontWeight: 700, lineHeight: 1.25, color: "var(--text-primary)" },
  pageSubtitle: { fontSize: "13px", lineHeight: 1.5, color: "var(--text-muted)" },
  sectionTitle: { fontSize: "15px", fontWeight: 650, lineHeight: 1.35, color: "var(--text-primary)", margin: 0 },
  sectionDescription: { fontSize: "13px", lineHeight: 1.55, color: "var(--text-secondary)" },
  body: { fontSize: "13px", lineHeight: 1.5 },
  meta: { fontSize: "12px", lineHeight: 1.45, color: "var(--text-muted)" },
  label: { fontSize: "11px", fontWeight: 600, letterSpacing: "0.04em", textTransform: "uppercase", color: "var(--text-muted)" },
  statValue: { fontSize: "24px", fontWeight: 700, lineHeight: 1.1 },
  statLabel: { fontSize: "12px", color: "var(--text-muted)" },
  badge: { fontSize: "11px", fontWeight: 700, letterSpacing: "0.03em" }
} satisfies Record<string, CSSProperties>;
