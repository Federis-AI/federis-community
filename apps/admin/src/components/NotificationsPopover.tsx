import { AlertOctagon, AlertTriangle, BellOff, CheckCircle2, ChevronRight, Info } from "lucide-react";

// What needs the signed-in person's attention, from the bell: newest first, each with what it is
// (a coloured mark and word), a title and a line of detail, and how long ago.

export type BellKind = "critical" | "warning" | "info" | "success";

export type BellItem = {
  id: number;
  title: string;
  desc: string;
  /** When it happened: an ISO time is shown as "5 min ago", anything else as it is. */
  time: string;
  type: BellKind;
};

const KIND: Record<BellKind, { label: string; Icon: typeof Info }> = {
  critical: { label: "Critical", Icon: AlertOctagon },
  warning: { label: "Needs action", Icon: AlertTriangle },
  info: { label: "Info", Icon: Info },
  success: { label: "Done", Icon: CheckCircle2 }
};

const ISO = /^\d{4}-\d{2}-\d{2}T/;

/** "just now", "5 min ago", "3 hr ago", "2 days ago"; a time that is not ISO is shown as it is. */
export const bellTime = (time: string, now = new Date()): string => {
  if (!ISO.test(time)) return time;
  const at = new Date(time).getTime();
  if (Number.isNaN(at)) return time;
  const minutes = Math.floor((now.getTime() - at) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} hr ago`;
  const days = Math.floor(hours / 24);
  return `${days} day${days === 1 ? "" : "s"} ago`;
};

/** Newest first. A time that is not ISO (such as "just now") counts as now; ties keep their order. */
export const newestFirst = (items: readonly BellItem[], now = new Date()): BellItem[] => {
  const at = (item: BellItem): number => {
    const parsed = ISO.test(item.time) ? new Date(item.time).getTime() : Number.NaN;
    return Number.isNaN(parsed) ? now.getTime() : parsed;
  };
  return [...items].sort((a, b) => at(b) - at(a));
};

export function NotificationsPopover({ items, count, onSelect, onViewAll }: { items: readonly BellItem[]; count: number; onSelect: (item: BellItem) => void; onViewAll?: (() => void) | undefined }) {
  return (
    <div className="nfy" role="dialog" aria-label="Notifications">
      <div className="nfy__head">
        <span className="nfy__title">Notifications</span>
        {count > 0 && <span className="nfy__count">{count}</span>}
      </div>
      {items.length === 0 ? (
        <div className="nfy__empty">
          <BellOff size={18} aria-hidden="true" />
          <strong>You're all caught up</strong>
          <span>Nothing needs your attention.</span>
        </div>
      ) : (
        <ul className="nfy__list">
          {newestFirst(items).map((item) => {
            const { label, Icon } = KIND[item.type];
            return (
              <li key={item.id}>
                <button type="button" className="nfy__item" data-kind={item.type} onClick={() => onSelect(item)}>
                  <span className="nfy__mark" aria-hidden="true">
                    <Icon size={14} />
                  </span>
                  <span className="nfy__body">
                    <span className="nfy__row">
                      <span className="nfy__kind">{label}</span>
                      <span className="nfy__time">{bellTime(item.time)}</span>
                    </span>
                    <span className="nfy__name">{item.title}</span>
                    {item.desc && <span className="nfy__desc">{item.desc}</span>}
                  </span>
                  <ChevronRight size={13} className="nfy__go" aria-hidden="true" />
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {onViewAll && (
        <button type="button" className="nfy__all" onClick={onViewAll}>
          Open governance notifications
        </button>
      )}
    </div>
  );
}
