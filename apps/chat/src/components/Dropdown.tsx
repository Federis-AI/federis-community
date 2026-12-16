import { Check, ChevronDown } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";

export type DropdownBadge = {
  label: string;
  /** warn: on its way (loading); muted: off / scaled down; bad: degraded or down. */
  tone: "warn" | "muted" | "bad";
  title?: string;
};

export type DropdownOption = {
  value: string;
  label: ReactNode;
  /** A state worth seeing before choosing (e.g. a model that's scaled down). */
  badge?: DropdownBadge;
};

const Badge = ({ badge }: { badge: DropdownBadge }) => (
  <span className={`dropdown-badge dropdown-badge--${badge.tone}`} title={badge.title}>
    {badge.label}
  </span>
);

type DropdownProps = {
  value: string;
  options: DropdownOption[];
  onChange: (value: string) => void;
  disabled?: boolean;
  ariaLabel: string;
  icon?: ReactNode;
  /** Visual variant — picks up the matching `.dropdown--<variant>` accent colors. */
  variant?: "model" | "classification";
  className?: string;
  /** Called each time the menu opens (e.g. to refresh option badges). */
  onOpen?: () => void;
};

/**
 * A fully custom-styled single-select dropdown, replacing the native
 * <select> (whose open menu is unstylable OS/browser chrome). Renders as a
 * button trigger + an absolutely-positioned, keyboard-navigable listbox
 * menu so every pixel — including the open menu — follows the app theme.
 */
const MENU_ESTIMATED_HEIGHT = 220;
/** Gap kept between an open menu and the viewport edge. */
const VIEWPORT_GAP = 12;

export const Dropdown = ({ value, options, onChange, disabled, ariaLabel, icon, variant = "model", className = "", onOpen }: DropdownProps) => {
  const [open, setOpen] = useState(false);
  const [openUp, setOpenUp] = useState(false);
  const [alignEnd, setAlignEnd] = useState(false);
  const [activeIndex, setActiveIndex] = useState(() => Math.max(0, options.findIndex((option) => option.value === value)));
  const rootRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLUListElement>(null);

  // Flip the menu to open upward when there isn't enough room below the
  // trigger (e.g. a composer-bar dropdown near the bottom of the viewport),
  // so it never pushes the rest of the UI around.
  const openMenu = () => {
    const rect = rootRef.current?.getBoundingClientRect();
    if (rect) {
      const spaceBelow = window.innerHeight - rect.bottom;
      const spaceAbove = rect.top;
      setOpenUp(spaceBelow < MENU_ESTIMATED_HEIGHT && spaceAbove > spaceBelow);
    }
    setOpen(true);
    onOpen?.();
  };

  useEffect(() => {
    if (!open) return;
    const handlePointer = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", handlePointer);
    return () => document.removeEventListener("mousedown", handlePointer);
  }, [open]);

  // Likewise sideways: a menu wider than its trigger, opened near the right
  // edge (the header's model picker), lines up with the trigger's right edge
  // instead of running off the screen. Measured before paint, so no jump.
  useLayoutEffect(() => {
    if (!open) {
      setAlignEnd(false);
      return;
    }
    const menu = menuRef.current?.getBoundingClientRect();
    const trigger = rootRef.current?.getBoundingClientRect();
    if (menu && trigger && trigger.left + menu.width > window.innerWidth - VIEWPORT_GAP) setAlignEnd(true);
  }, [open]);

  useEffect(() => {
    if (open) setActiveIndex(Math.max(0, options.findIndex((option) => option.value === value)));
  }, [open, value, options]);

  useEffect(() => {
    if (!open) return;
    const el = menuRef.current?.querySelector<HTMLElement>(`[data-index="${activeIndex}"]`);
    el?.scrollIntoView({ block: "nearest" });
  }, [open, activeIndex]);

  const commit = (index: number) => {
    const option = options[index];
    if (!option) return;
    onChange(option.value);
    setOpen(false);
  };

  const handleTriggerKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (disabled) return;
    if (event.key === "ArrowDown" || event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      openMenu();
    }
  };

  const handleMenuKeyDown = (event: KeyboardEvent<HTMLUListElement>) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActiveIndex((index) => Math.min(options.length - 1, index + 1));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setActiveIndex((index) => Math.max(0, index - 1));
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      commit(activeIndex);
    } else if (event.key === "Escape" || event.key === "Tab") {
      setOpen(false);
    }
  };

  const selected = options.find((option) => option.value === value);

  return (
    <div className={`dropdown dropdown--${variant} ${open ? "dropdown--open" : ""} ${disabled ? "dropdown--disabled" : ""} ${className}`} ref={rootRef}>
      <button
        type="button"
        className="dropdown-trigger"
        onClick={() => {
          if (disabled) return;
          if (open) setOpen(false);
          else openMenu();
        }}
        onKeyDown={handleTriggerKeyDown}
        disabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={ariaLabel}
      >
        {icon}
        <span className="dropdown-trigger-label">{selected?.label ?? value}</span>
        {selected?.badge && <span className={`dropdown-dot dropdown-dot--${selected.badge.tone}`} title={`${selected.badge.label}${selected.badge.title ? ` — ${selected.badge.title}` : ""}`} />}
        <ChevronDown size={14} className="dropdown-chevron" />
      </button>
      {open && (
        <ul
          className={`dropdown-menu ${openUp ? "dropdown-menu--up" : ""} ${alignEnd ? "dropdown-menu--end" : ""}`}
          role="listbox"
          aria-label={ariaLabel}
          tabIndex={-1}
          onKeyDown={handleMenuKeyDown}
          ref={(el) => {
            menuRef.current = el;
            el?.focus();
          }}
        >
          {options.map((option, index) => (
            <li key={option.value} role="option" aria-selected={option.value === value}>
              <button
                type="button"
                data-index={index}
                className={`dropdown-option ${option.value === value ? "dropdown-option--selected" : ""} ${index === activeIndex ? "dropdown-option--active" : ""}`}
                onMouseEnter={() => setActiveIndex(index)}
                onClick={() => commit(index)}
              >
                <span className={`dropdown-option-label ${option.badge ? `dropdown-option-label--${option.badge.tone}` : ""}`}>{option.label}</span>
                <span className="dropdown-option-end">
                  {option.badge && <Badge badge={option.badge} />}
                  {option.value === value && <Check size={13} />}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
};
