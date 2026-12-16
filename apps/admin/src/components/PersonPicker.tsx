import React, { useEffect, useId, useRef, useState } from "react";

import { searchPeople, usePersonNames, type PeopleScope, type PersonMatch } from "../lib/mrmf-people.js";
import { typeScale } from "../ui/typeScale.js";

// Choosing a person from the tenant's directory by name (GET
// /api/v2/mrmf/people/search) instead of typing a user id. The value is the
// user id; the field shows the person's name.

const SEARCH_DELAY_MS = 250;
const MIN_QUERY = 2;

export function PersonPicker({
  id,
  value,
  onChange,
  placeholder = "Search by name or email",
  disabled = false,
  scope = "governance"
}: {
  id?: string;
  /** The chosen user id ("" for none). */
  value: string;
  onChange: (userId: string) => void;
  placeholder?: string;
  disabled?: boolean;
  /** Which directory search to use; a Model Factory request form passes "model-requests". */
  scope?: PeopleScope;
}) {
  const label = usePersonNames([value]);
  const [query, setQuery] = useState("");
  const [matches, setMatches] = useState<PersonMatch[]>([]);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [state, setState] = useState<"idle" | "searching" | "error">("idle");
  const listId = useId();
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (query.trim().length < MIN_QUERY) {
      setMatches([]);
      setState("idle");
      return;
    }
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      setState("searching");
      searchPeople(query, controller.signal, scope)
        .then((found) => {
          setMatches(found);
          setActive(0);
          setState("idle");
        })
        .catch(() => !controller.signal.aborted && setState("error"));
    }, SEARCH_DELAY_MS);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [query]);

  const choose = (person: PersonMatch) => {
    onChange(person.id);
    setQuery("");
    setOpen(false);
  };

  if (value) {
    // Chosen: the name, and a way to choose someone else.
    return (
      <div className="form-input" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px", minWidth: 0 }}>
        <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={value}>
          {label(value)}
        </span>
        {!disabled && (
          <button
            type="button"
            className="btn btn--secondary btn--sm"
            onClick={() => {
              onChange("");
              window.setTimeout(() => inputRef.current?.focus(), 0);
            }}
          >
            Change
          </button>
        )}
      </div>
    );
  }

  const showList = open && query.trim().length >= MIN_QUERY;
  return (
    <div style={{ position: "relative", minWidth: 0 }}>
      <input
        id={id}
        ref={inputRef}
        className="form-input"
        role="combobox"
        aria-expanded={showList}
        aria-controls={listId}
        aria-autocomplete="list"
        autoComplete="off"
        placeholder={placeholder}
        value={query}
        disabled={disabled}
        onChange={(event) => {
          setQuery(event.target.value);
          setOpen(true);
        }}
        onFocus={() => setOpen(true)}
        onBlur={() => window.setTimeout(() => setOpen(false), 150)}
        onKeyDown={(event) => {
          if (!showList || matches.length === 0) return;
          if (event.key === "ArrowDown") {
            event.preventDefault();
            setActive((index) => (index + 1) % matches.length);
          } else if (event.key === "ArrowUp") {
            event.preventDefault();
            setActive((index) => (index - 1 + matches.length) % matches.length);
          } else if (event.key === "Enter") {
            event.preventDefault();
            choose(matches[active]!);
          } else if (event.key === "Escape") {
            setOpen(false);
          }
        }}
      />
      {showList && (
        <ul
          id={listId}
          role="listbox"
          style={{
            position: "absolute",
            zIndex: 20,
            top: "calc(100% + 4px)",
            left: 0,
            right: 0,
            margin: 0,
            padding: "4px",
            listStyle: "none",
            background: "var(--bg-primary)",
            border: "1px solid var(--glass-border)",
            borderRadius: "var(--border-radius-sm)",
            boxShadow: "0 8px 24px var(--glass-shadow)",
            maxHeight: "240px",
            overflowY: "auto"
          }}
        >
          {state === "searching" && matches.length === 0 && <li style={{ ...typeScale.meta, padding: "8px" }}>Searching…</li>}
          {state === "error" && <li style={{ ...typeScale.meta, padding: "8px" }}>The directory could not be searched.</li>}
          {state === "idle" && matches.length === 0 && <li style={{ ...typeScale.meta, padding: "8px" }}>No one matches “{query.trim()}”.</li>}
          {matches.map((person, index) => (
            <li
              key={person.id}
              role="option"
              aria-selected={index === active}
              onMouseDown={(event) => {
                event.preventDefault();
                choose(person);
              }}
              onMouseEnter={() => setActive(index)}
              style={{
                padding: "8px",
                borderRadius: "var(--border-radius-sm)",
                cursor: "pointer",
                background: index === active ? "var(--surface-nested)" : "transparent"
              }}
            >
              <div style={{ fontWeight: 600, color: "var(--text-primary)" }}>{person.displayName}</div>
              {person.email && <div style={typeScale.meta}>{person.email}</div>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
