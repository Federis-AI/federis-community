import { useEffect, useState } from "react";

import { NO_USER_FILTERS, fetchUserPage, type GovernedUser } from "../../lib/access.js";
import { GovButton, GovPill } from "../governance-ui.js";

// Choosing a user: type to search, and the server answers with the matches. It
// replaces typing a user id from memory.

export function UserPicker({ onPick, pickLabel = "Choose", exclude = [] }: { onPick: (user: GovernedUser) => void; pickLabel?: string; exclude?: readonly string[] }) {
  const [query, setQuery] = useState("");
  const [matches, setMatches] = useState<GovernedUser[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (query.trim().length < 2) {
      setMatches(null);
      return;
    }
    let live = true;
    const timer = setTimeout(() => {
      fetchUserPage({ page: 1, limit: 8, filters: { ...NO_USER_FILTERS, search: query } })
        .then((page) => {
          if (!live) return;
          setError(null);
          setMatches(page.users.filter((user) => !exclude.includes(user.id)));
        })
        .catch((err: unknown) => live && setError(err instanceof Error ? err.message : "Could not search users."));
    }, 250);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [query, exclude]);

  return (
    <div className="gov-field">
      <input className="form-input" placeholder="Search users by name, id, role or department (2 letters or more)" aria-label="Search users" value={query} onChange={(event) => setQuery(event.target.value)} />
      {error && <span className="gov-request__bad">{error}</span>}
      {matches && (
        <div className="gov-rulepick" role="list" aria-label="Matching users">
          {matches.length === 0 ? (
            <div className="gov-meta" style={{ padding: 12, margin: 0 }}>No user matches.</div>
          ) : (
            matches.map((user) => (
              <div key={user.id} role="listitem" className="gov-rulepick__row" style={{ cursor: "default" }}>
                <span className="gov-rulepick__name">
                  <strong>{user.name}</strong> <span className="gov-meta gov-mono" style={{ margin: 0 }}>{user.id}</span>
                </span>
                <GovPill>{user.role}</GovPill>
                <GovButton
                  onClick={() => {
                    onPick(user);
                    setQuery("");
                    setMatches(null);
                  }}
                >
                  {pickLabel}
                </GovButton>
              </div>
            ))
          )}
        </div>
      )}
    </div>
  );
}
