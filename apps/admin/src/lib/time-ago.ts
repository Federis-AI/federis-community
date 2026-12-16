/** How long ago, in the coarsest unit that fits ("just now", "5m ago", "3h ago", "2d ago", then the date). */
export const timeAgo = (iso: string, now = Date.now()): string => {
  const then = new Date(iso);
  const minutes = Math.floor((now - then.getTime()) / 60000);
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  if (hours < 24) return `${hours}h ago`;
  if (days < 7) return `${days}d ago`;
  return then.toLocaleDateString();
};
