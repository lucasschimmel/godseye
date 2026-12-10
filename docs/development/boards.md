# Boards (Excalidraw)

Status: local software with live co-editing, 2026-12-10. Not deployed on the dedicated server; the
hosting scripts are prepared ([Boards hosting](../operations/boards-hosting.md)).

Boards is a separate TanStack Start application, `apps/boards`, built on the upstream
`@excalidraw/excalidraw` editor (MIT). Excalidraw is a dependency, not a fork: updating it is a version
bump. Boards adds accounts, several boards per account, sharing, live co-editing and the Godseye look.

## Why Excalidraw is kept as the engine

A rewrite was considered and rejected for now. Excalidraw's value is its canvas engine (hand-drawn
rendering, text measurement, bindings and arrows, fractional ordering, undo, export, touch support),
which represents years of work. Godseye only needs to own what surrounds it, and the public API
covers all of it: the menus and welcome screen are replaced, the chrome is re-skinned, fonts are
self-hosted, and synchronization uses the exported `reconcileElements`. The persistence and live
contracts (`apps/boards/src/lib/contracts.ts`) store plain element JSON and do not depend on the
editor, so a later rewrite would not require a data migration.

## Run locally

```sh
bun run --filter @godseye/boards dev
```

Open `http://localhost:4500` (`BOARDS_PORT` changes it) and create an account. State lives under
`.local/boards` (PGlite database and a generated auth secret, never committed).

| Variable | Purpose |
| --- | --- |
| `BOARDS_DATABASE_URL` | External PostgreSQL. Without it, embedded PGlite under `BOARDS_STATE_DIR`. |
| `BOARDS_STATE_DIR` | Local state directory (default `.local/boards`). |
| `BOARDS_AUTH_SECRET` | Required in production. Outside production a private one is generated once. |
| `BOARDS_BASE_URL` | Public origin used by auth cookies and trusted origins. |
| `BOARDS_ALLOW_SIGNUP` | `false` disables self-registration (hosted instances). |

## Model

- Accounts use Better Auth email/password (12 characters minimum, HttpOnly cookies). They are
  separate from the console owner and from application-backend users by design.
- A board has exactly one owner and any number of `editor` / `viewer` members (25 maximum).
- Owner: rename, delete, share, change roles. Editor: edit. Viewer: read only, but follows changes
  live. A member may leave.
- A non-member always receives `NOT_FOUND`, so board existence is not disclosed. Sharing is by the
  e-mail address of an existing account; there is no invitation flow yet.
- Images are stored once per board by Excalidraw file id. Limits (`server/limits.ts`): 100 boards per
  owner, 5 MiB per scene, 10,000 elements, 100 images per board, 4 MiB per image.

## Saving and live co-editing

Saving is element-level, not whole-scene:

1. The editor sends only the elements whose `version`/`versionNonce` differ from what the server
   acknowledged (`lib/scene-sync.ts`), at most every 250 ms while drawing.
2. The server merges them into the stored scene under a row lock (`server/scene-merge.ts`) with
   Excalidraw's own rule: the higher `version` wins, and the lower `versionNonce` wins a tie. A stale
   copy never overwrites a newer element, and two people editing different elements both keep their
   work. The push answer returns the stored elements that beat the pushed ones, and the client adopts
   them.
3. Accepted elements are relayed to the other connections of the board.

Deleted elements are kept as tombstones for 24 hours, so a deletion reaches clients that were offline
for a while; older tombstones are dropped at the next push.

The live channel is a server-sent event stream, `GET /api/boards/:id/events` (members only), plus
`POST /api/boards/:id/pointer` for cursors (`server/realtime-hub.ts`, `server/event-stream.ts`):

- Events: `hello` (connection id, revision, presence), `presence`, `elements`, `pointer`, `renamed`,
  `closed`. Nothing on the channel is stored.
- Bounds: 50 connections per board, 8 per person, 30 pointer updates per second per connection
  (extra ones are dropped), a 16 KiB pointer body, and a 15-minute stream lifetime after which the
  browser reconnects and is authorized again.
- Removing a member or deleting a board closes the affected streams at once. A role change closes
  them too, and the editor reopens with the new role.
- After any reconnect, the client re-reads the board and reconciles, so changes made while it was
  offline are not lost.

The hub is per process. One Boards process must serve all connections; running several replicas would
need a shared bus.

## Godseye integration

- **Design:** the console's tokens (`apps/console/src/styles/theme.css`) are copied into
  `apps/boards/src/styles.css`; `tests/boards-design-tokens.test.ts` fails when the two drift. The
  editor chrome uses the amber accent and Geist (`components/excalidraw-skin.css`).
- **Console link:** the console sidebar (Pilotage group) opens Boards in a new tab. The address is
  derived from the console's own (`console.<domain>` → `boards.<domain>`, `localhost` → port 4500;
  `apps/console/src/lib/boards-link.ts`); with no derivable address the link is hidden. It is a plain
  link: Boards keeps its own accounts.
- **Theme:** dark by default, light with the same `godseye-theme` storage key and `data-theme`
  attribute as the console, applied before the first paint. The editor menu switches it.
- **Menus:** the main menu and welcome screen are Godseye's (back to the list, export, share and
  participants, theme). Excalidraw+ links, social links and the AI diagram feature, which would call
  Excalidraw's hosted service, are not shown.
- **Fonts:** the canvas fonts (Excalifont, Virgil, Nunito…) are served by Boards from
  `/excalidraw-assets/fonts/` (`apps/boards/excalidraw-assets.ts`: a dev middleware and emitted build
  assets). Without this, Excalidraw downloads them from `esm.sh` at runtime.

## Verification

- `tests/boards-service.test.ts`: visibility, roles, element merging (stale copies, nonce ties, a
  concurrent race, tombstones, ordering, limits), image storage and cascade deletion against an
  in-memory PGlite database.
- `tests/boards-realtime.test.ts`: presence, relaying, board isolation, pointer rate limit, connection
  bounds, revocation and the SSE stream.
- `bun run test:e2e:boards` (`playwright.boards.config.ts`, isolated temporary state): two browsers
  sign up, share, see each other present, draw in both directions live, persist after reload, demote
  and remove a member while the board is open; a viewer follows live but cannot draw; and the editor
  makes no request to any host other than Boards itself.

## Known limits

- Live text is element-granular: two people typing in the same text element at the same moment keep
  the last version (there is no character-level merge).
- The application does not use `@godseye/app-backend`: its custom routes are fixed-path GET/POST with a
  16 KiB body, too small for scenes. It needs a database and a persistent volume, which the delivery
  runtime does not provide yet, so it cannot be deployed by the platform today. It is hosted instead
  as a dedicated service behind the edge: [Boards hosting](../operations/boards-hosting.md) (prepared,
  not executed).
- The reverse proxy in front of a hosted instance must not buffer `text/event-stream` responses (the
  stream sends `X-Accel-Buffering: no`; the hosted Caddy site sets `flush_interval -1` on
  `/api/boards/*/events`).
- With `BOARDS_BASE_URL` set, `vite preview` answers only that hostname and loopback.
- `apps/boards` is excluded from the root TypeScript project (two TanStack routers cannot share one
  `Register` declaration) and is checked by its own `tsc -p apps/boards/tsconfig.json` in `bun run typecheck`.
