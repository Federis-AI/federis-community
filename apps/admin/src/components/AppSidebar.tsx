import { LogOut, PanelLeftClose, Search, User, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type MouseEvent } from "react";

import { searchNav, type NavGroup, type NavItem } from "../lib/sidebar.js";
import "../styles/sidebar.css";

// The console's navigation: Quick find, every page the role may open in
// groups, and who is signed in with Exit. Each page is a real link.

type Props = {
  groups: NavGroup[];
  activeTab: string;
  onNavigate: (tabId: string) => void;
  roleLabel: string;
  userName: string;
  onSignOut: () => void;
  onOpenProfile: () => void;
  onCollapse: () => void;
  mobileOpen: boolean;
};

function NavLink({ item, active, onOpen }: { item: NavItem; active: boolean; onOpen: (tabId: string) => void }) {
  const open = (event: MouseEvent<HTMLAnchorElement>) => {
    // A modified click or a middle click keeps the browser's own behaviour (a new tab).
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
    event.preventDefault();
    onOpen(item.id);
  };
  return (
    <a href={`/${item.id}`} className="snav__link" data-active={active} aria-current={active ? "page" : undefined} onClick={open}>
      <span className="snav__text">
        <span className="snav__label">{item.label}</span>
        <span className="snav__hint">{item.hint}</span>
      </span>
      {item.badge && <span className={`snav__badge${item.badge === "2" ? " snav__badge--warn" : item.badge === "EE" ? " snav__badge--ee" : ""}`} title={item.badgeTitle}>{item.badge}</span>}
    </a>
  );
}

export function AppSidebar({ groups, activeTab, onNavigate, roleLabel, userName, onSignOut, onOpenProfile, onCollapse, mobileOpen }: Props) {
  const [search, setSearch] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const results = useMemo(() => searchNav(groups, search), [groups, search]);

  // "/" focuses Quick find from anywhere that is not a field.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      const typing = target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT" || target.isContentEditable);
      if (event.key === "/" && !typing && !event.metaKey && !event.ctrlKey) {
        event.preventDefault();
        input.current?.focus();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  const open = (tabId: string) => {
    onNavigate(tabId);
    setSearch("");
  };
  return (
    <aside className={`sidebar snav${mobileOpen ? " sidebar--open" : ""}`} aria-label="Console navigation">
      <div className="snav__brand">
        <img className="snav__mark" src="/favicon.svg" alt="" width={30} height={30} />
        <span className="snav__name">FEDERIS</span>
        <button type="button" className="snav__collapse" onClick={onCollapse} aria-label="Collapse sidebar" title="Collapse sidebar"><PanelLeftClose size={18} aria-hidden="true" /></button>
      </div>

      <div className="snav__search">
        <Search size={14} aria-hidden="true" />
        <input
          ref={input}
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape") setSearch("");
            else if (event.key === "Enter" && results?.[0]) open(results[0].id);
          }}
          placeholder="Quick find"
          aria-label="Quick find"
          autoComplete="off"
        />
        {search ? (
          <button type="button" className="snav__clear" onClick={() => setSearch("")} aria-label="Clear search"><X size={13} /></button>
        ) : (
          <kbd className="snav__kbd" aria-hidden="true">/</kbd>
        )}
      </div>

      <nav className="snav__nav" aria-label="Sidebar navigation">
        {results ? (
          results.length > 0 ? results.map((item) => <NavLink key={item.id} item={item} active={activeTab === item.id} onOpen={open} />) : <p className="snav__empty">No page matches "{search}".</p>
        ) : (
          groups.map((group) => (
            <section key={group.title} className="snav__group" aria-label={group.title}>
              <h2 className="snav__group-label">{group.title}</h2>
              {group.items.map((item) => <NavLink key={item.id} item={item} active={activeTab === item.id} onOpen={open} />)}
            </section>
          ))
        )}
      </nav>

      <div className="snav__footer">
        <button type="button" className="snav__me" onClick={onOpenProfile} aria-label="Open your profile">
          <span className="snav__avatar snav__avatar--user" aria-hidden="true"><User size={16} /></span>
          <span className="snav__user">
            <strong>{userName}</strong>
            <span className="snav__role-pill">{roleLabel}</span>
          </span>
        </button>
        <button type="button" className="snav__exit" onClick={onSignOut} aria-label="Exit" title="Exit: sign out">
          <LogOut size={15} aria-hidden="true" />
          {/* <span>Exit</span> */}
        </button>
      </div>
    </aside>
  );
}
