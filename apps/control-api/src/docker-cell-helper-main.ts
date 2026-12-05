import { lstat, realpath } from "node:fs/promises";
import { DomainError } from "../../../packages/core/src/errors.js";
import { DOCKER_HELPER_REQUEST_BYTES } from "../../../packages/core/src/infra-docker-rpc.js";
import { DockerEngineTransport } from "../../../packages/core/src/infra-docker-transport.js";
import { DockerCellHelper, DockerHelperHost } from "./docker-cell-helper.js";
import { probeDockerCellHost } from "./docker-cell-probe.js";
import { DockerCellStorage } from "./docker-cell-storage.js";
import { readPrivateJson } from "./private-json.js";

async function readRequest() {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const part of process.stdin as AsyncIterable<Buffer>) {
    length += part.length;
    if (length > DOCKER_HELPER_REQUEST_BYTES) throw new Error("Docker helper request too large");
    chunks.push(part);
    if (part.includes(10)) {
      const line = Buffer.concat(chunks).toString("utf8");
      if (line.indexOf("\n") !== line.length - 1) throw new Error("Expected one request");
      return JSON.parse(line);
    }
  }
  throw new Error("Incomplete Docker helper request");
}

async function run() {
  const file = process.argv[2];
  if (process.getuid?.() !== 0 || !file || process.argv.length !== 3)
    throw new Error("Docker cell helper requires its root-owned binding");
  if ((await lstat(file)).uid !== 0) throw new Error("Docker helper binding must be root-owned");
  const host = DockerHelperHost.parse(readPrivateJson(file));
  const directory = await lstat(host.stateDirectory);
  if (
    (await realpath(host.stateDirectory)) !== host.stateDirectory ||
    !directory.isDirectory() ||
    directory.uid !== 0 ||
    (directory.mode & 0o077) !== 0
  )
    throw new Error("Docker helper state directory must be private and root-owned");
  const docker = new DockerEngineTransport({ socketPath: "/run/docker.sock" });
  const storage = new DockerCellStorage(docker, {
    quotaMount: host.quotaMount,
    targetId: host.binding.targetId,
  });
  const helper = new DockerCellHelper(host, docker, storage, () =>
    probeDockerCellHost(host, storage),
  );
  const value = await helper.execute(await readRequest());
  process.stdout.write(`${JSON.stringify({ ok: true, value: value ?? null })}\n`);
}

void run().catch((error: unknown) => {
  process.stderr.write("Docker cell helper refused or could not confirm an operation\n");
  const code =
    error instanceof DomainError && error.code === "CELL_DATA_RETAINED"
      ? error.code
      : "HELPER_UNAVAILABLE";
  process.stdout.write(`${JSON.stringify({ ok: false, code })}\n`);
  process.exitCode = 1;
});
