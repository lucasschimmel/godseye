import { existsSync, readFileSync, statSync } from "node:fs";
import { fingerprint } from "@godseye/core";
import { describe, expect, it, vi } from "vitest";
import type {
  CommandResult,
  CommandRunner,
} from "../apps/control-api/src/delivery/command-runner.js";
import { DockerRuntime } from "../apps/control-api/src/delivery/docker-runtime.js";
import {
  PreviewEnrollments,
  previewRequestHandler,
} from "../apps/control-api/src/delivery/preview-runtime-helper.js";
import { RegistryClient } from "../apps/control-api/src/delivery/registry-client.js";
import {
  applicationWorkerEnvironment,
  withEnvFile,
} from "../apps/control-api/src/delivery/worker-environment.js";
import { deliveryLabManifest } from "./delivery-lab-manifest.js";

const TOKEN = "gjw_secret-token-value_0123456789";
const DIGEST = `sha256:${"a".repeat(64)}`;

function previewSetup() {
  const { scope, manifest } = deliveryLabManifest();
  const { projectId, environmentId, policyId, limits } = manifest;
  const approved = PreviewEnrollments.parse([
    { projectId, environmentId, policyId, limits, expiresAt: "2999-01-01T00:00:00.000Z" },
  ]);
  const runtime = { stage: vi.fn(), promote: vi.fn(), inspect: vi.fn(), cleanup: vi.fn() };
  const previewScope = { ...scope, ownership: fingerprint({ projectId, environmentId, policyId }) };
  const previewManifest = {
    projectId,
    limits,
    intent: "release",
    syntheticDataOnly: true,
    artifactDigest: DIGEST,
  };
  const env = applicationWorkerEnvironment({
    appUrl: `https://${environmentId}.apps.example.test`,
    projectId,
    environmentId,
    token: TOKEN,
  });
  const dispatch = previewRequestHandler(runtime, approved);
  return { runtime, dispatch, scope: previewScope, manifest: previewManifest, env };
}

/** Minimal docker CLI stand-in for one `stage`; reads the env file while `create` runs. */
function fakeDocker() {
  const log: string[][] = [];
  let created: string[] | undefined;
  let envFile: { path: string; content: string; mode: number } | undefined;
  const ok = (stdout = ""): CommandResult => ({ code: 0, stdout, stderr: "" });
  const flag = (args: readonly string[], name: string) =>
    args.includes(name) ? (args[args.indexOf(name) + 1] ?? "") : "";
  const inspect = (a: string[]) => [
    {
      Config: {
        Labels: Object.fromEntries(
          a.flatMap((x, i) => (a[i - 1] === "--label" ? [x.split("=") as [string, string]] : [])),
        ),
        User: flag(a, "--user"),
        Image: a.at(-1),
      },
      State: { Running: false },
      Mounts: [],
      HostConfig: {
        Runtime: "runsc",
        ReadonlyRootfs: true,
        Privileged: false,
        CapDrop: ["ALL"],
        CapAdd: [],
        SecurityOpt: ["no-new-privileges"],
        NetworkMode: flag(a, "--network"),
        PidMode: "",
        IpcMode: "private",
        Memory: Number.parseInt(flag(a, "--memory"), 10) * 1024 * 1024,
        MemorySwap: Number.parseInt(flag(a, "--memory-swap"), 10) * 1024 * 1024,
        NanoCpus: Math.round(Number(flag(a, "--cpus")) * 1_000_000_000),
        PidsLimit: Number(flag(a, "--pids-limit")),
        Binds: [],
        Devices: [],
        PortBindings: {},
        PublishAllPorts: false,
      },
    },
  ];
  const run: CommandRunner = async (argv) => {
    log.push([...argv]);
    const [command, sub] = argv.slice(1);
    if (command === "network" && sub === "inspect")
      return { code: 1, stdout: "", stderr: "No such network" };
    if (command === "inspect")
      return created
        ? ok(JSON.stringify(inspect(created)))
        : { code: 1, stdout: "", stderr: "No such container" };
    if (command === "create") {
      created = argv.slice(1) as string[];
      const path = flag(created, "--env-file");
      if (path)
        envFile = { path, content: readFileSync(path, "utf8"), mode: statSync(path).mode & 0o777 };
    }
    return ok();
  };
  return { run, log, envFile: () => envFile };
}

function stageSetup() {
  const docker = fakeDocker();
  const runtime = new DockerRuntime({
    registry: new RegistryClient({
      baseUrl: "http://registry.internal:5000",
      repositoryPrefix: "apps",
    }),
    routes: { read: async () => null, write: async () => undefined, remove: async () => undefined },
    run: docker.run,
    caddyContainer: "godseye-edge",
    appDomain: "apps.example.test",
  });
  const { scope, manifest } = deliveryLabManifest();
  const runtimeManifest = { ...manifest, intent: "release" as const, artifactDigest: DIGEST };
  const env = applicationWorkerEnvironment({
    appUrl: `https://${scope.environmentId}.apps.example.test`,
    projectId: scope.projectId,
    environmentId: scope.environmentId,
    token: TOKEN,
  });
  return { docker, runtime, scope, manifest: runtimeManifest, env };
}

describe("application worker environment", () => {
  it("is absent when the environment has no running job cell token", () => {
    expect(
      applicationWorkerEnvironment({
        appUrl: "https://env.apps.example.test",
        projectId: "p",
        environmentId: "e",
        token: undefined,
      }),
    ).toBeUndefined();
  });

  it("carries exactly the four variables the SDK worker reads", () => {
    const env = applicationWorkerEnvironment({
      appUrl: "https://env.apps.example.test",
      projectId: "p",
      environmentId: "e",
      token: TOKEN,
    });
    expect(env).toEqual({
      GODSEYE_APP_URL: "https://env.apps.example.test",
      GODSEYE_PROJECT_ID: "p",
      GODSEYE_ENVIRONMENT_ID: "e",
      GODSEYE_JOBS_TOKEN: TOKEN,
    });
  });

  it("refuses an application URL that is not a bare HTTPS origin", () => {
    const build = (appUrl: string) => () =>
      applicationWorkerEnvironment({ appUrl, projectId: "p", environmentId: "e", token: TOKEN });
    expect(build("https://env.apps.example.test/api")).toThrow("bare HTTPS origin");
    expect(build("http://127.0.0.1:4512")).toThrow("bare HTTPS origin");
  });

  it("refuses a token with a newline without echoing it", () => {
    const build = () =>
      applicationWorkerEnvironment({
        appUrl: "https://env.apps.example.test",
        projectId: "p",
        environmentId: "e",
        token: `${TOKEN}\nLD_PRELOAD=/tmp/x`,
      });
    expect(build).toThrow("Worker environment is invalid");
    expect(build).not.toThrow(TOKEN);
  });

  it("removes the private env file once the work settles, even on failure", async () => {
    let seen = "";
    await expect(
      withEnvFile({ GODSEYE_JOBS_TOKEN: TOKEN }, async (path) => {
        seen = path ?? "";
        throw new Error("docker failed");
      }),
    ).rejects.toThrow("docker failed");
    expect(seen).not.toBe("");
    expect(existsSync(seen)).toBe(false);
  });
});

describe("delivered container staging with a worker environment", () => {
  it("passes the token through a 0600 env file and never on the docker command line", async () => {
    const { docker, runtime, scope, manifest, env } = stageSetup();
    await runtime.stage(scope, manifest, { digest: DIGEST }, env);
    const file = docker.envFile();
    expect(file?.content).toContain(`GODSEYE_JOBS_TOKEN=${TOKEN}\n`);
    if (process.platform !== "win32") expect(file?.mode).toBe(0o600);
    expect(existsSync(file?.path ?? "")).toBe(false);
    expect(docker.log.flat().some((arg) => arg.includes(TOKEN))).toBe(false);
  });

  it("creates the container without an env file when jobs are not enabled", async () => {
    const { docker, runtime, scope, manifest } = stageSetup();
    await runtime.stage(scope, manifest, { digest: DIGEST });
    expect(docker.log.flat()).not.toContain("--env-file");
  });
});

describe("privileged stage RPC worker environment", () => {
  it("forwards a valid worker environment for the enrolled environment", async () => {
    const { runtime, dispatch, scope, manifest, env } = previewSetup();
    await dispatch({ operation: "stage", scope, manifest, env });
    expect(runtime.stage).toHaveBeenCalledExactlyOnceWith(scope, manifest, { digest: DIGEST }, env);
  });

  it.each([
    ["a non-platform key", { LD_PRELOAD: "/tmp/x" }],
    ["a lowercase key", { GODSEYE_jobs: "x" }],
    ["a multi-line value", { GODSEYE_JOBS_TOKEN: "a\nPATH=/tmp" }],
    ["an oversized value", { GODSEYE_JOBS_TOKEN: "x".repeat(513) }],
    [
      "more than eight entries",
      Object.fromEntries(
        Array.from({ length: 9 }, (_, i) => [`GODSEYE_K${"A".repeat(i + 1)}`, "v"]),
      ),
    ],
  ])("refuses %s", async (_label, env) => {
    const { runtime, dispatch, scope, manifest } = previewSetup();
    await expect(dispatch({ operation: "stage", scope, manifest, env })).rejects.toThrow(
      "Invalid preview operation",
    );
    expect(runtime.stage).not.toHaveBeenCalled();
  });

  it("refuses a worker environment naming another environment", async () => {
    const { runtime, dispatch, scope, manifest, env } = previewSetup();
    const foreign = { ...env, GODSEYE_ENVIRONMENT_ID: crypto.randomUUID() };
    await expect(dispatch({ operation: "stage", scope, manifest, env: foreign })).rejects.toThrow(
      "outside this preview",
    );
    expect(runtime.stage).not.toHaveBeenCalled();
  });

  it("refuses a worker environment on a non-stage operation", async () => {
    const { dispatch, scope, manifest, env } = previewSetup();
    await expect(dispatch({ operation: "inspect", scope, manifest, env })).rejects.toThrow(
      "Invalid preview operation",
    );
  });
});
