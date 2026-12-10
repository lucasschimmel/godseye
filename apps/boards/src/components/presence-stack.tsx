import type { PresenceEntry } from "../lib/contracts";

const MAX_SHOWN = 4;

/** One entry per person, even when they have the board open in several tabs. */
export function people(presence: readonly PresenceEntry[]): PresenceEntry[] {
  const byUser = new Map<string, PresenceEntry>();
  for (const entry of presence) if (!byUser.has(entry.userId)) byUser.set(entry.userId, entry);
  return [...byUser.values()];
}

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  const letters =
    parts.length > 1 ? `${parts[0]?.[0] ?? ""}${parts.at(-1)?.[0] ?? ""}` : name.slice(0, 2);
  return letters.toUpperCase() || "?";
}

/** The people currently on the board, as colored initials matching their cursor color. */
export function PresenceStack({
  presence,
  currentUserId,
}: {
  presence: readonly PresenceEntry[];
  currentUserId: string;
}) {
  const everyone = people(presence);
  if (everyone.length === 0) return null;
  const shown = everyone.slice(0, MAX_SHOWN);
  const label = everyone
    .map((entry) => (entry.userId === currentUserId ? `${entry.name} (vous)` : entry.name))
    .join(", ");
  return (
    <ul className="presence" aria-label={`Sur ce board : ${label}`} data-testid="presence">
      {shown.map((entry) => (
        <li
          key={entry.userId}
          title={entry.userId === currentUserId ? `${entry.name} (vous)` : entry.name}
        >
          <span className="avatar" style={{ borderColor: entry.color, color: entry.color }}>
            {initials(entry.name)}
          </span>
        </li>
      ))}
      {everyone.length > MAX_SHOWN && (
        <li>
          <span className="avatar more">+{everyone.length - MAX_SHOWN}</span>
        </li>
      )}
    </ul>
  );
}
