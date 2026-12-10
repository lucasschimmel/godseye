import { createReadStream, readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { join, relative, resolve, sep } from "node:path";
import type { Plugin } from "vite";

/** URL prefix the editor sets as `window.EXCALIDRAW_ASSET_PATH`. */
export const EXCALIDRAW_ASSET_PREFIX = "/excalidraw-assets/";

/** The `dist/prod/fonts` directory of the installed Excalidraw package. */
function fontsDirectory(): string {
  const entry = createRequire(import.meta.url).resolve("@excalidraw/excalidraw");
  const root = entry.slice(0, entry.lastIndexOf(`${sep}dist${sep}`));
  return join(root, "dist", "prod", "fonts");
}

function listFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    return entry.isDirectory() ? listFiles(path) : [path];
  });
}

/**
 * Serves Excalidraw's canvas fonts from Boards itself. Without this, the editor downloads them
 * from a public CDN (esm.sh) at runtime, which leaks usage and breaks on a private network. The
 * dev server streams them from the package; the client build emits them as static assets.
 */
export function excalidrawAssets(): Plugin {
  const fonts = fontsDirectory();
  const prefix = `${EXCALIDRAW_ASSET_PREFIX}fonts/`;
  return {
    name: "godseye-excalidraw-assets",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const url = request.url?.split("?")[0] ?? "";
        if (!url.startsWith(prefix)) return next();
        const path = resolve(fonts, decodeURIComponent(url.slice(prefix.length)));
        // Never serve anything outside the fonts directory.
        if (!path.startsWith(fonts + sep) || !statSync(path, { throwIfNoEntry: false })?.isFile())
          return next();
        response.setHeader("content-type", "font/woff2");
        response.setHeader("cache-control", "public, max-age=86400");
        createReadStream(path).pipe(response);
      });
    },
    generateBundle() {
      if (this.environment.name !== "client") return;
      for (const path of listFiles(fonts))
        this.emitFile({
          type: "asset",
          fileName: `${prefix.slice(1)}${relative(fonts, path).split(sep).join("/")}`,
          source: readFileSync(path),
        });
    },
  };
}
