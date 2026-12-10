import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  ClientOnly,
  createFileRoute,
  Link,
  notFound,
  useNavigate,
  useRouter,
} from "@tanstack/react-router";
import { lazy, Suspense, useCallback, useState } from "react";
import type { LiveState } from "../components/board-editor";
import { PresenceStack } from "../components/presence-stack";
import { ShareDialog } from "../components/share-dialog";
import type { BoardDetail } from "../lib/contracts";
import { toBinaryFiles } from "../lib/live-board";
import { OutcomeError } from "../lib/outcome";
import type { ClosedReason, LiveBoardOptions, SaveStatus } from "../lib/use-live-board";
import { getBoardFn, getFilesFn, pushChangesFn, renameBoardFn } from "../server/api";

// Excalidraw touches `window` on import: it is loaded in the browser only.
const BoardEditor = lazy(() => import("../components/board-editor"));

export const Route = createFileRoute("/_app/boards/$boardId")({
  loader: async ({ params }) => {
    const result = await getBoardFn({ data: { boardId: params.boardId } });
    if (!result.ok) {
      if (result.code === "NOT_FOUND") throw notFound();
      throw new OutcomeError(result.code, result.message);
    }
    return result.value;
  },
  // A board is a working copy: never serve a cached one when coming back to it.
  gcTime: 0,
  staleTime: 0,
  component: BoardPage,
});

const SAVE_LABEL: Record<SaveStatus, string> = {
  saved: "Enregistré",
  dirty: "Modifications en attente…",
  saving: "Enregistrement…",
  error: "Échec de l’enregistrement, nouvel essai…",
  readonly: "Lecture seule",
};
const CLOSED_LABEL: Record<ClosedReason, string> = {
  revoked: "Votre accès à ce board a changé.",
  deleted: "Ce board a été supprimé par son propriétaire.",
  unavailable: "Ce board n’est plus accessible depuis cette session.",
};

function useBoardIo(board: BoardDetail, setName: (name: string) => void) {
  const router = useRouter();
  const [closed, setClosed] = useState<ClosedReason>();
  // Bumped when the server closes the live channel for a role change: the editor remounts.
  const [generation, setGeneration] = useState(0);
  const push = useCallback<LiveBoardOptions["push"]>(
    async (input) => pushChangesFn({ data: { boardId: board.id, ...input } }),
    [board.id],
  );
  const fetchFiles = useCallback(
    async (fileIds: string[]) => {
      const result = await getFilesFn({ data: { boardId: board.id, fileIds } });
      return result.ok ? toBinaryFiles(result.value) : [];
    },
    [board.id],
  );
  const fetchBoard = useCallback(async () => {
    const result = await getBoardFn({ data: { boardId: board.id } });
    return result.ok ? result.value : undefined;
  }, [board.id]);
  const onClosed = useCallback(
    (reason: ClosedReason) => {
      // A role change keeps access: reload the board with the new role. Otherwise explain.
      if (reason === "revoked") void router.invalidate().then(() => setGeneration((n) => n + 1));
      setClosed(reason);
    },
    [router],
  );
  return { closed, generation, io: { push, fetchFiles, fetchBoard, onRenamed: setName, onClosed } };
}

function BoardPage() {
  const board = Route.useLoaderData();
  const { user } = Route.useRouteContext();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [sharing, setSharing] = useState(false);
  const [name, setName] = useState(board.name);
  const [live, setLive] = useState<LiveState>({
    saveStatus: board.role === "viewer" ? "readonly" : "saved",
    link: "connecting",
    presence: [],
  });
  const { closed, generation, io } = useBoardIo(board, setName);
  const rename = useMutation({
    mutationFn: async (next: string) => {
      const result = await renameBoardFn({ data: { boardId: board.id, name: next } });
      if (!result.ok) throw new OutcomeError(result.code, result.message);
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["boards"] }),
  });
  const openShare = useCallback(() => setSharing(true), []);
  const back = useCallback(() => void navigate({ to: "/" }), [navigate]);

  return (
    <>
      {closed && closed !== "revoked" && (
        <div className="banner" role="alert">
          <span>{CLOSED_LABEL[closed]}</span>
          <Link to="/">Revenir à mes boards</Link>
        </div>
      )}
      <div className="editor-shell">
        <div className="editor-bar">
          <div className="row">
            <Link to="/">← Mes boards</Link>
            {board.role === "owner" ? (
              <input
                aria-label="Nom du board"
                value={name}
                maxLength={120}
                onChange={(event) => setName(event.target.value)}
                onBlur={() => {
                  const next = name.trim();
                  if (next && next !== board.name) rename.mutate(next);
                  else setName(board.name);
                }}
              />
            ) : (
              <strong>{name}</strong>
            )}
          </div>
          <div className="row">
            <PresenceStack presence={live.presence} currentUserId={user.id} />
            <span className={`link-state ${live.link}`} title="Connexion en direct">
              {live.link === "live"
                ? "En direct"
                : live.link === "connecting"
                  ? "Connexion…"
                  : "Hors ligne"}
            </span>
            <span data-testid="save-status">
              <span className={`dot ${live.saveStatus}`} aria-hidden="true" />
              {SAVE_LABEL[live.saveStatus]}
            </span>
            <button type="button" onClick={openShare}>
              Partager
            </button>
          </div>
        </div>
        <ClientOnly fallback={<p className="page muted">Chargement de l’éditeur…</p>}>
          <Suspense fallback={<p className="page muted">Chargement de l’éditeur…</p>}>
            <BoardEditor
              key={`${board.id}:${board.role}:${generation}`}
              board={board}
              onLiveState={setLive}
              onShare={openShare}
              onBack={back}
              {...io}
            />
          </Suspense>
        </ClientOnly>
      </div>
      <ShareDialog
        boardId={board.id}
        isOwner={board.role === "owner"}
        currentUserId={user.id}
        open={sharing}
        presence={live.presence}
        onClose={() => setSharing(false)}
      />
    </>
  );
}
