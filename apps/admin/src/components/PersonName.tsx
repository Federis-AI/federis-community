import React from "react";

import { usePersonNames } from "../lib/mrmf-people.js";

/** A person named in a governance record: their directory name, with the user id on hover. */
export function PersonName({ id, fallback = "—" }: { id: string | null | undefined; fallback?: string }) {
  const label = usePersonNames([id]);
  if (!id) return <>{fallback}</>;
  const name = label(id);
  return <span title={name === id ? undefined : id}>{name}</span>;
}
