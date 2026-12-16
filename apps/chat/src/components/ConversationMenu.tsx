import { Archive, ArchiveRestore, Download, MoreHorizontal, Pencil, Pin, PinOff, Trash2 } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

// The three dots on a conversation in the sidebar: what can be done to it, in a small menu that
// opens beside the dots (and flips upward near the bottom of the screen).

export type ConversationMenuActions = {
  pinned: boolean;
  archived: boolean;
  onRename: () => void;
  onTogglePin: () => void;
  onToggleArchive: () => void;
  onExport: () => void;
  onDelete: () => void;
};

const MENU_WIDTH = 190;

export const ConversationMenu = ({ title, ...actions }: ConversationMenuActions & { title: string }) => {
  const [open, setOpen] = useState(false);
  const [place, setPlace] = useState<{ left: number; top?: number; bottom?: number }>({ left: 0 });
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (!open || !buttonRef.current) return;
    const rect = buttonRef.current.getBoundingClientRect();
    const left = Math.min(Math.max(8, rect.right - MENU_WIDTH), window.innerWidth - MENU_WIDTH - 8);
    const below = window.innerHeight - rect.bottom;
    setPlace(below < 230 ? { left, bottom: window.innerHeight - rect.top + 4 } : { left, top: rect.bottom + 4 });
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const close = (event: Event) => {
      if (event.target instanceof Node && (menuRef.current?.contains(event.target) || buttonRef.current?.contains(event.target))) return;
      setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen(false);
        buttonRef.current?.focus();
      }
    };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", onKey);
    window.addEventListener("resize", close);
    window.addEventListener("scroll", close, true);
    menuRef.current?.querySelector<HTMLElement>("button")?.focus();
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", close);
      window.removeEventListener("scroll", close, true);
    };
  }, [open]);

  const choose = (action: () => void) => () => {
    setOpen(false);
    action();
  };

  const surface = buttonRef.current?.closest(".federis-chat-surface") ?? document.body;

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        className={`conversation-more${open ? " open" : ""}`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`Options for ${title}`}
        title="Options"
        onClick={() => setOpen((current) => !current)}
      >
        <MoreHorizontal size={16} />
      </button>
      {open &&
        createPortal(
          <div ref={menuRef} className="conversation-menu" role="menu" style={{ left: place.left, ...(place.top !== undefined ? { top: place.top } : {}), ...(place.bottom !== undefined ? { bottom: place.bottom } : {}), width: MENU_WIDTH }}>
            <button type="button" role="menuitem" onClick={choose(actions.onRename)}><Pencil size={14} />Rename</button>
            <button type="button" role="menuitem" onClick={choose(actions.onTogglePin)}>{actions.pinned ? <PinOff size={14} /> : <Pin size={14} />}{actions.pinned ? "Unpin" : "Pin"}</button>
            <button type="button" role="menuitem" onClick={choose(actions.onToggleArchive)}>{actions.archived ? <ArchiveRestore size={14} /> : <Archive size={14} />}{actions.archived ? "Restore" : "Archive"}</button>
            <button type="button" role="menuitem" onClick={choose(actions.onExport)}><Download size={14} />Export</button>
            <button type="button" role="menuitem" className="danger" onClick={choose(actions.onDelete)}><Trash2 size={14} />Delete</button>
          </div>,
          surface
        )}
    </>
  );
};
