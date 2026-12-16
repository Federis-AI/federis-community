import { Search, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import { suggestPages, type NavGroup } from "../lib/sidebar.js";

// The header's search: type a word and it suggests the console pages the signed-in role may open.
// Arrows move through the suggestions, Enter opens one, Escape closes the list; Ctrl+K or Cmd+K focuses it.

export function HeaderSearch({ groups, onNavigate }: { groups: NavGroup[]; onNavigate: (tabId: string) => void }) {
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const root = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const suggestions = useMemo(() => suggestPages(groups, query), [groups, query]);
  const showList = open && query.trim() !== "";

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        input.current?.focus();
        input.current?.select();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  const pick = (tabId: string) => {
    onNavigate(tabId);
    setQuery("");
    setOpen(false);
  };

  return (
    <div ref={root} className="hsearch" onBlur={(event) => !root.current?.contains(event.relatedTarget as Node | null) && setOpen(false)}>
      <Search size={15} aria-hidden="true" className="hsearch__icon" />
      <input
        ref={input}
        className="hsearch__input"
        role="combobox"
        aria-label="Search pages"
        aria-expanded={showList}
        aria-controls="header-search-results"
        aria-autocomplete="list"
        autoComplete="off"
        placeholder="Search pages and settings"
        value={query}
        onChange={(event) => { setQuery(event.target.value); setOpen(true); setActive(0); }}
        onFocus={() => setOpen(true)}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown") { event.preventDefault(); setOpen(true); setActive((index) => Math.min(index + 1, suggestions.length - 1)); }
          else if (event.key === "ArrowUp") { event.preventDefault(); setActive((index) => Math.max(index - 1, 0)); }
          else if (event.key === "Enter" && showList && suggestions[active]) { event.preventDefault(); pick(suggestions[active]!.item.id); }
          else if (event.key === "Escape") { setOpen(false); if (!query) input.current?.blur(); }
        }}
      />
      {query ? (
        <button type="button" className="hsearch__clear" aria-label="Clear search" onClick={() => { setQuery(""); input.current?.focus(); }}><X size={14} /></button>
      ) : (
        <kbd className="hsearch__kbd" aria-hidden="true">⌘+K</kbd>
      )}

      {showList && (
        <div id="header-search-results" role="listbox" className="hsearch__list">
          {suggestions.length > 0 ? (
            suggestions.map((suggestion, index) => (
              <button
                key={suggestion.item.id}
                type="button"
                role="option"
                aria-selected={index === active}
                className="hsearch__option"
                data-active={index === active}
                onMouseDown={(event) => { event.preventDefault(); pick(suggestion.item.id); }}
                onMouseEnter={() => setActive(index)}
              >
                <span className="hsearch__text">
                  <strong>{suggestion.item.label}</strong>
                  <span>{suggestion.item.hint}</span>
                </span>
                <span className="hsearch__group">{suggestion.group}</span>
              </button>
            ))
          ) : (
            <p className="hsearch__empty">No page matches "{query.trim()}".</p>
          )}
        </div>
      )}
    </div>
  );
}
