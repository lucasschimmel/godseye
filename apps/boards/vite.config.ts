import { fileURLToPath } from "node:url";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { excalidrawAssets } from "./excalidraw-assets";

const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 4500;
const port = Number(process.env.BOARDS_PORT ?? DEFAULT_PORT);
const host = process.env.BOARDS_HOST ?? DEFAULT_HOST;
/** Hosted mode: the preview server answers only the public hostname (and loopback for checks). */
const publicHost = process.env.BOARDS_BASE_URL
  ? new URL(process.env.BOARDS_BASE_URL).hostname
  : undefined;

export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  plugins: [tanstackStart(), react(), excalidrawAssets()],

  server: { host, port, strictPort: true },
  preview: {
    host,
    port,
    strictPort: true,
    allowedHosts: publicHost ? [publicHost, DEFAULT_HOST] : [],
  },
});
