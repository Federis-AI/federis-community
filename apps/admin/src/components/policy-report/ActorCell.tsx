// Who: the person's name when the user directory has one, with their id beneath;
// an actor that is not a person (a service, "system") shows its id alone.

export function ActorCell({ actorId, actorName }: { actorId: string; actorName: string | null }) {
  return (
    <div style={{ minWidth: 0 }}>
      {actorName && <div style={{ fontWeight: 600 }}>{actorName}</div>}
      <code className="gov-mono" style={{ fontSize: actorName ? 11.5 : 12.5, color: actorName ? "var(--text-muted)" : undefined, overflowWrap: "anywhere" }}>{actorId}</code>
    </div>
  );
}
