/** Default port of the local Boards dev server (`apps/boards/vite.config.ts`, `BOARDS_PORT`). */
export const LOCAL_BOARDS_PORT = 4500;

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Address of the Boards whiteboards next to this console, or undefined when there is none to
 * guess. Hosted, Boards sits beside the console on the same private network
 * (`console.<domain>` → `boards.<domain>`, `docs/operations/boards-hosting.md`); locally it is the
 * Boards dev server. Boards keeps its own accounts, so this is a plain link, not a sign-in.
 */
export function boardsUrl(location: { protocol: string; hostname: string }): string | undefined {
  if (LOOPBACK.has(location.hostname)) return `http://${location.hostname}:${LOCAL_BOARDS_PORT}/`;
  if (location.hostname.startsWith("console."))
    return `${location.protocol}//boards.${location.hostname.slice("console.".length)}/`;
  return undefined;
}
