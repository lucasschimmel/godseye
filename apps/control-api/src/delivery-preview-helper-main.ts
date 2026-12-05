import { lstatSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { dirname, resolve } from "node:path";
import { z } from "zod";
import { FileRouteStore } from "./delivery/caddy-routes.js";
import { execCommandRunner } from "./delivery/command-runner.js";
import { DockerRuntime } from "./delivery/docker-runtime.js";
import { DOMAIN_ROUTE_SUFFIX } from "./delivery/domain-routes.js";
import {
  PREVIEW_REQUEST_BYTES,
  PreviewEnrollments,
  PreviewRequestRefused,
  previewRequestHandler,
} from "./delivery/preview-runtime-helper.js";
import { RegistryClient } from "./delivery/registry-client.js";
import { readPrivateJson } from "./private-json.js";

const ROUTES = "/etc/godseye/caddy/apps.d";
const Config = z
  .object({
    registry: z.url({ protocol: /^https$/ }).max(256),
    appDomain: z.string().regex(/^[a-z0-9](?:[a-z0-9.-]{0,190}[a-z0-9])?$/),
    enrollments: PreviewEnrollments,
  })
  .strict();

function requireProtectedRoutes(path: string) {
  for (let parent = resolve(path); ; parent = dirname(parent)) {
    const info = lstatSync(parent);
    if (!info.isDirectory() || info.uid !== 0 || (info.mode & 0o022) !== 0)
      throw new Error("Preview route directory and parents must be root-controlled");
    if (parent === dirname(parent)) return;
  }
}

async function readRequest(req: IncomingMessage): Promise<unknown> {
  if (req.method !== "POST" || req.url !== "/preview")
    throw new PreviewRequestRefused("Unknown delivery operation");
  const declared = Number(req.headers["content-length"]);
  if (!Number.isInteger(declared) || declared < 1 || declared > PREVIEW_REQUEST_BYTES)
    throw new PreviewRequestRefused("Invalid delivery request size");
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    bytes += chunk.length;
    if (bytes > declared) throw new PreviewRequestRefused("Invalid delivery request size");
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new PreviewRequestRefused("Invalid delivery request JSON");
  }
}

const config = Config.parse(readPrivateJson("/etc/godseye/delivery-preview-helper.json"));
requireProtectedRoutes(ROUTES);
const registry = new URL(config.registry);
if (
  registry.username ||
  registry.password ||
  registry.pathname !== "/" ||
  registry.search ||
  registry.hash
)
  throw new Error("Preview registry must be an HTTPS origin");
if (process.env.LISTEN_PID !== String(process.pid) || process.env.LISTEN_FDS !== "1")
  throw new Error("Preview helper must be activated by its configured systemd socket");
const operation = previewRequestHandler(
  new DockerRuntime({
    registry: new RegistryClient({ baseUrl: registry.origin, repositoryPrefix: "apps" }),
    routes: new FileRouteStore(ROUTES),
    domainRoutes: new FileRouteStore(ROUTES, DOMAIN_ROUTE_SUFFIX),
    appDomain: config.appDomain,
    caddyContainer: "godseye-edge",
    run: execCommandRunner,
    previewOnly: true,
  }),
  config.enrollments,
);

const server = createServer(
  { requestTimeout: 5000, headersTimeout: 5000, keepAliveTimeout: 1000 },
  (req, res) => {
    void readRequest(req)
      .then(operation)
      .then((result) => {
        res.writeHead(200, { "content-type": "application/json", connection: "close" });
        res.end(JSON.stringify(result));
      })
      .catch((error: unknown) => {
        const refused = error instanceof PreviewRequestRefused;
        if (!refused) {
          // Class and message only (no request body): enough to tell a pull, TLS or Caddy failure apart.
          const name = error instanceof Error ? error.name : typeof error;
          const message = error instanceof Error ? error.message : String(error);
          process.stderr.write(
            `Preview runtime operation failed: ${name}: ${message.replace(/\s+/g, " ").slice(0, 300)}\n`,
          );
        }
        res.writeHead(refused ? 403 : 502, { connection: "close" });
        res.end();
      });
  },
);
server.maxConnections = 16;
server.listen({ fd: 3 });
