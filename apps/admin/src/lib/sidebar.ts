// The sidebar's logic: what a search finds, and the initials on the avatars.

export type NavItem = { id: string; label: string; hint: string; badge?: string; badgeTitle?: string };
export type NavGroup = { title: string; items: NavItem[] };

/** The pages whose name or description contain the text (any case), across all groups; undefined for an empty search. */
export const searchNav = (groups: readonly NavGroup[], query: string): NavItem[] | undefined => {
  const needle = query.trim().toLowerCase();
  if (!needle) return undefined;
  const seen = new Set<string>();
  const found: NavItem[] = [];
  for (const item of groups.flatMap((group) => group.items)) {
    if (seen.has(item.id)) continue;
    if (item.label.toLowerCase().includes(needle) || item.hint.toLowerCase().includes(needle)) {
      seen.add(item.id);
      found.push(item);
    }
  }
  return found;
};

/** One or two capital letters for a name: "Platform Admin" is "PA", "alice" is "A". */
export const initials = (name: string): string => {
  const words = name.trim().split(/[\s._-]+/u).filter(Boolean);
  return ((words[0]?.[0] ?? "?") + (words.length > 1 ? (words[1]?.[0] ?? "") : "")).toUpperCase();
};

export type PageSuggestion = { item: NavItem; group: string };

/**
 * The pages to suggest for typed text: every word must appear in a page's name, description or group;
 * a name that starts with a word ranks highest, then a name that contains it, then the group, then the description.
 */
export const suggestPages = (groups: readonly NavGroup[], query: string, limit = 8): PageSuggestion[] => {
  const words = query.toLowerCase().split(/\s+/u).filter(Boolean);
  if (words.length === 0) return [];
  const seen = new Set<string>();
  const scored: Array<PageSuggestion & { score: number; order: number }> = [];
  let order = 0;
  for (const group of groups) {
    for (const item of group.items) {
      order++;
      if (seen.has(item.id)) continue;
      const label = item.label.toLowerCase();
      const hint = item.hint.toLowerCase();
      const title = group.title.toLowerCase();
      let score = 0;
      let matchedAll = true;
      for (const word of words) {
        const wordScore = label.startsWith(word) ? 4 : label.includes(word) ? 3 : title.includes(word) ? 2 : hint.includes(word) ? 1 : 0;
        if (wordScore === 0) {
          matchedAll = false;
          break;
        }
        score += wordScore;
      }
      if (!matchedAll) continue;
      seen.add(item.id);
      scored.push({ item, group: group.title, score, order });
    }
  }
  return scored.sort((a, b) => b.score - a.score || a.order - b.order).slice(0, limit).map(({ item, group }) => ({ item, group }));
};
