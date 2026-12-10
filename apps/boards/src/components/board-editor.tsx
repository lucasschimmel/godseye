import {
  Excalidraw,
  LiveCollaborationTrigger,
  MainMenu,
  WelcomeScreen,
} from "@excalidraw/excalidraw";
import "@excalidraw/excalidraw/index.css";
import "./excalidraw-skin.css";
import type { ExcalidrawElement } from "@excalidraw/excalidraw/element/types";
import type { BinaryFiles, ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import { useEffect, useRef, useState } from "react";
import type { BoardDetail, PresenceEntry } from "../lib/contracts";
import { toBinaryFiles } from "../lib/live-board";
import { useTheme } from "../lib/theme";
import {
  type LinkStatus,
  type LiveBoardOptions,
  type SaveStatus,
  useLiveBoard,
} from "../lib/use-live-board";

declare global {
  interface Window {
    EXCALIDRAW_ASSET_PATH?: string | string[];
  }
}
/**
 * Canvas fonts are served by Boards itself (see `excalidraw-assets.ts`), never by a public CDN.
 * Set before the first render, which is when Excalidraw starts loading them.
 */
window.EXCALIDRAW_ASSET_PATH = "/excalidraw-assets/";

export interface LiveState {
  saveStatus: SaveStatus;
  link: LinkStatus;
  presence: PresenceEntry[];
}

export interface BoardEditorProps
  extends Pick<LiveBoardOptions, "push" | "fetchFiles" | "fetchBoard" | "onRenamed" | "onClosed"> {
  board: BoardDetail;
  onLiveState: (state: LiveState) => void;
  onShare: () => void;
  onBack: () => void;
}

function initialDataFor(board: BoardDetail) {
  return {
    elements: board.scene.elements as unknown as ExcalidrawElement[],
    appState: {
      viewBackgroundColor: board.scene.appState.viewBackgroundColor ?? "#ffffff",
      gridSize: board.scene.appState.gridSize ?? undefined,
    },
    files: Object.fromEntries(
      toBinaryFiles(board.files).map((file) => [file.id, file]),
    ) as unknown as BinaryFiles,
    scrollToContent: true,
  };
}

export default function BoardEditor({
  board,
  onLiveState,
  onShare,
  onBack,
  ...io
}: BoardEditorProps) {
  const readOnly = board.role === "viewer";
  const [theme, toggleTheme] = useTheme();
  const [api, setApi] = useState<ExcalidrawImperativeAPI | null>(null);
  // The loaded scene is only the starting point; later state lives inside Excalidraw.
  const [initialData] = useState(() => initialDataFor(board));
  const live = useLiveBoard({ board, api, ...io });
  const { saveStatus, link, presence } = live;
  useEffect(
    () => onLiveState({ saveStatus, link, presence }),
    [saveStatus, link, presence, onLiveState],
  );
  const others = new Set(presence.map((entry) => entry.userId)).size > 1;
  // Live element count, written straight to the DOM (no re-render) for tests and diagnostics.
  const canvas = useRef<HTMLDivElement>(null);

  return (
    <div className="editor-canvas" ref={canvas}>
      <Excalidraw
        excalidrawAPI={setApi}
        initialData={initialData}
        viewModeEnabled={readOnly}
        theme={theme}
        langCode="fr-FR"
        name={board.name}
        isCollaborating={others}
        aiEnabled={false}
        onChange={(elements, appState, files) => {
          live.onChange(elements, appState, files);
          canvas.current?.setAttribute(
            "data-elements",
            String(elements.filter((element) => !element.isDeleted).length),
          );
        }}
        onPointerUpdate={live.onPointerUpdate}
        UIOptions={{
          canvasActions: {
            loadScene: !readOnly,
            clearCanvas: !readOnly,
            changeViewBackgroundColor: !readOnly,
            toggleTheme: false,
            export: { saveFileToDisk: true },
          },
        }}
        renderTopRightUI={() => (
          <LiveCollaborationTrigger isCollaborating={others} onSelect={onShare} />
        )}
      >
        <MainMenu>
          <MainMenu.Item onSelect={onBack}>← Mes boards</MainMenu.Item>
          <MainMenu.Separator />
          {!readOnly && <MainMenu.DefaultItems.LoadScene />}
          <MainMenu.DefaultItems.Export />
          <MainMenu.DefaultItems.SaveAsImage />
          <MainMenu.DefaultItems.SearchMenu />
          <MainMenu.DefaultItems.Help />
          {!readOnly && <MainMenu.DefaultItems.ClearCanvas />}
          <MainMenu.Separator />
          <MainMenu.Item onSelect={onShare}>Partager et participants</MainMenu.Item>
          <MainMenu.Item onSelect={toggleTheme}>
            {theme === "dark" ? "Passer au thème clair" : "Passer au thème sombre"}
          </MainMenu.Item>
          {!readOnly && <MainMenu.DefaultItems.ChangeCanvasBackground />}
        </MainMenu>
        <WelcomeScreen>
          <WelcomeScreen.Hints.MenuHint>Menu, export et thème</WelcomeScreen.Hints.MenuHint>
          <WelcomeScreen.Hints.ToolbarHint>
            {readOnly
              ? "Lecture seule : vous suivez les modifications en direct"
              : "Choisissez un outil et dessinez"}
          </WelcomeScreen.Hints.ToolbarHint>
          <WelcomeScreen.Hints.HelpHint>Raccourcis et aide</WelcomeScreen.Hints.HelpHint>
          <WelcomeScreen.Center>
            <WelcomeScreen.Center.Logo>
              <span className="welcome-brand">
                G.O.D.S.E.Y.E <span>Boards</span>
              </span>
            </WelcomeScreen.Center.Logo>
            <WelcomeScreen.Center.Heading>
              {board.name} — les modifications sont enregistrées et partagées en direct.
            </WelcomeScreen.Center.Heading>
            <WelcomeScreen.Center.Menu>
              {!readOnly && <WelcomeScreen.Center.MenuItemLoadScene />}
              <WelcomeScreen.Center.MenuItem onSelect={onShare}>
                Inviter quelqu’un
              </WelcomeScreen.Center.MenuItem>
              <WelcomeScreen.Center.MenuItemHelp />
            </WelcomeScreen.Center.Menu>
          </WelcomeScreen.Center>
        </WelcomeScreen>
      </Excalidraw>
    </div>
  );
}
