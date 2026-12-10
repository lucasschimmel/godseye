import { randomUUID } from "node:crypto";
import type { JobHandler, JobHandlerContext } from "@godseye/core";
import { describe, expect, it } from "vitest";
import type { createCellBroker } from "../apps/jobs-runtime/src/broker.js";
import { reconcileCellCatalog } from "../apps/jobs-runtime/src/catalog.js";
import {
  brokerCellAdmission,
  buildCellIntegration,
} from "../apps/jobs-runtime/src/cell-integration.js";
import type { WorkerChild } from "../apps/jobs-runtime/src/child.js";
import {
  autonomousCells,
  InngestWorkerSettings,
  inngestCellConfig,
  isNativeWorker,
  NativeWorkerSettings,
  parsePlatformSelection,
  WorkerSettings,
} from "../apps/jobs-runtime/src/config.js";
import { runNativeMaintenance } from "../apps/jobs-runtime/src/maintenance.js";
import {
  cellWorkerSettings,
  type PreparedCell,
  registerProxiedHandlers,
} from "../apps/jobs-runtime/src/runtime-cells.js";
import { inputCell } from "./inngest-runtime-fixture.js";

const nativeCell = (applicationPort = 45000) => ({
  engine: "native" as const,
  projectId: randomUUID(),
  environmentId: randomUUID(),
  applicationPort,
});
const limits = {
  allowedOrigins: [],
  registrationEnabled: true,
  maxFileMiB: 1,
  storageMiB: 16,
  maxFiles: 8,
  eventRetention: 16,
};
const envelope = (authority: { projectId: string; environmentId: string; producerId: string }) => ({
  id: randomUUID(),
  projectId: authority.projectId,
  environmentId: authority.environmentId,
  producerId: authority.producerId,
  epoch: 1,
  userId: "synthetic-user",
  eventType: "document.updated",
  payload: {},
  occurredAt: new Date().toISOString(),
});
/** Records broker RPC methods; `accepted` flips to true once `ingest` was called. */
function fakeBroker() {
  const calls: string[] = [];
  let ingested = false;
  const call = async (method: string, _payload: unknown) => {
    calls.push(method);
    if (method === "ingest") {
      ingested = true;
      return [];
    }
    if (method === "accepted") return ingested;
    if (method === "settled") return true;
    throw new Error(`Unexpected broker method ${method}`);
  };
  return { calls, call };
}
const prepared = (config: PreparedCell["config"], seen: string[]): PreparedCell => ({
  config,
  settings: { enabled: true, ...limits } as PreparedCell["settings"],
  broker: {
    execute: async (context: JobHandlerContext, reconcile = false) => {
      seen.push(`${context.environmentId}:${reconcile ? "reconcile" : "execute"}`);
      return { status: "succeeded" as const };
    },
  } as unknown as ReturnType<typeof createCellBroker>,
});

describe("autonomous native cell configuration", () => {
  it("accepts native, explicit inngest and legacy engine-less inngest cells together", () => {
    const native = nativeCell();
    const legacy = inputCell(1);
    const explicit = { ...inputCell(2), engine: "inngest" };

    const cells = autonomousCells(JSON.stringify([native, legacy, explicit]));

    expect(cells.map((cell) => cell.engine)).toEqual(["native", "inngest", "inngest"]);
    expect(cells[1]).toEqual({ ...legacy, engine: "inngest" });
  });

  it("refuses port reuse across engines, Inngest listeners on native cells and unknown engines", () => {
    const legacy = inputCell();
    for (const input of [
      [legacy, nativeCell(legacy.applicationPort)],
      [{ ...nativeCell(), workerPort: 45001 }],
      [{ ...nativeCell(), engine: "temporal" }],
      [nativeCell(), { ...nativeCell(45001), environmentId: legacy.environmentId }, legacy],
    ])
      expect(() => autonomousCells(JSON.stringify(input))).toThrow();
  });

  it("selects native platform maintenance or an independent (legacy) platform Inngest cell", () => {
    const cell = inputCell();

    expect(parsePlatformSelection('{"engine":"native"}')).toEqual({ engine: "native" });
    expect(parsePlatformSelection(JSON.stringify(cell))).toEqual({ engine: "inngest", cell });
    expect(parsePlatformSelection(JSON.stringify({ ...cell, engine: "inngest" }))).toEqual({
      engine: "inngest",
      cell,
    });
    expect(() => parsePlatformSelection('{"engine":"native","workerPort":4511}')).toThrow();
    expect(() => parsePlatformSelection("not json")).toThrow();
  });

  it("strips the engine selector for Inngest consumers and refuses a native cell there", () => {
    const cell = inputCell();

    expect(inngestCellConfig({ ...cell, engine: "inngest" })).toEqual(cell);
    expect(() => inngestCellConfig(nativeCell())).toThrow();
  });

  it("bootstraps a native child with no engine directory, keys or SDK port", () => {
    const configured = { cell: nativeCell(), directory: "cell/application", settings: limits };

    expect(NativeWorkerSettings.safeParse(configured).success).toBe(true);
    expect(isNativeWorker(WorkerSettings.parse(configured))).toBe(true);
    for (const extra of [
      { eventKey: "a".repeat(64) },
      { engineDirectory: "cell/engine" },
      { ownerDatabaseUrl: "owner-placeholder" },
    ])
      expect(WorkerSettings.safeParse({ ...configured, ...extra }).success).toBe(false);
  });
});

describe("autonomous native supervisor wiring", () => {
  it("derives strict native and Inngest child settings from prepared cells", () => {
    const native = prepared(nativeCell(), []);
    const inngest: PreparedCell = {
      ...prepared({ ...inputCell(), engine: "inngest" }, []),
      directory: "state/inngest/cell",
      material: { event: "a".repeat(64), signing: "b".repeat(64), auth: "c".repeat(64) },
    };

    const nativeSettings = cellWorkerSettings(native, "root");
    const inngestSettings = cellWorkerSettings(inngest, "root");

    expect(NativeWorkerSettings.parse(nativeSettings).cell).toEqual(native.config);
    expect(InngestWorkerSettings.parse(inngestSettings).cell).not.toHaveProperty("engine");
    expect(() => cellWorkerSettings({ ...inngest, material: undefined }, "root")).toThrow();
  });

  it("proxies child handlers so the Foundation cron claim sees them and routes by cell scope", async () => {
    const seen: string[] = [];
    const first = prepared(nativeCell(), seen);
    const second = prepared(nativeCell(45001), seen);
    const handlers = new Map<string, JobHandler>();
    registerProxiedHandlers(["application.archive"], [first, second], handlers);
    const handler = handlers.get("application.archive");
    if (!handler?.reconcile) throw new Error("Proxied handler was not registered");
    const context = (scope: Pick<JobHandlerContext, "projectId" | "environmentId">) =>
      ({ ...scope }) as JobHandlerContext;

    await handler.execute(context(second.config));
    await handler.reconcile(context(first.config));

    expect(seen).toEqual([
      `${second.config.environmentId}:execute`,
      `${first.config.environmentId}:reconcile`,
    ]);
    expect(() =>
      handler.execute(context({ projectId: randomUUID(), environmentId: randomUUID() })),
    ).toThrow("Handler does not belong to a managed cell");
  });

  it("never mirrors a native cell catalog into a child or an Inngest registration", async () => {
    const requests: string[] = [];
    const worker = {
      peer: { request: async (method: string) => requests.push(method) },
    } as unknown as WorkerChild;

    const changed = await reconcileCellCatalog({ config: nativeCell(), worker }, [], true);

    expect(changed).toBe(false);
    expect(requests).toEqual([]);
  });
});

describe("native cell transport over the supervisor broker", () => {
  const settings = () => ({ cell: nativeCell(), directory: "cell/application", settings: limits });

  it("admits an unseen event through the broker and acknowledges only the durable receipt", async () => {
    const input = settings();
    const producerId = randomUUID();
    const broker = fakeBroker();
    const integration = buildCellIntegration(input, producerId, [], broker.call);

    await integration.transport.send(
      envelope({ ...input.cell, producerId }),
      new AbortController().signal,
    );

    expect(integration.app).toBeUndefined();
    expect(broker.calls).toEqual(["accepted", "ingest", "accepted"]);
  });

  it("refuses a foreign producer envelope before any broker call", async () => {
    const input = settings();
    const broker = fakeBroker();
    const integration = buildCellIntegration(input, randomUUID(), [], broker.call);

    await expect(
      integration.transport.send(
        envelope({ ...input.cell, producerId: randomUUID() }),
        new AbortController().signal,
      ),
    ).rejects.toThrow();
    expect(broker.calls).toEqual([]);
  });

  it("rejects a malformed broker answer instead of trusting it", async () => {
    const admission = brokerCellAdmission(async () => "yes");
    const authority = {
      projectId: randomUUID(),
      environmentId: randomUUID(),
      producerId: randomUUID(),
    };

    await expect(
      admission.applicationEventAccepted(authority, envelope(authority)),
    ).rejects.toThrow();
  });
});

describe("native platform maintenance timer", () => {
  it("reconciles immediately, then on every interval until aborted", async () => {
    const abort = new AbortController();
    let passes = 0;

    await runNativeMaintenance({
      intervalMs: 5,
      signal: abort.signal,
      reconcile: async () => {
        passes++;
        if (passes === 3) abort.abort();
      },
    });

    expect(passes).toBe(3);
  });

  it("surfaces a reconciliation failure instead of swallowing it", async () => {
    await expect(
      runNativeMaintenance({
        intervalMs: 5,
        signal: new AbortController().signal,
        reconcile: async () => {
          throw new Error("journal unavailable");
        },
      }),
    ).rejects.toThrow("journal unavailable");
  });

  it("refuses an invalid interval and does nothing once already aborted", async () => {
    const abort = new AbortController();
    abort.abort();
    let passes = 0;

    await expect(
      runNativeMaintenance({ intervalMs: 0, signal: abort.signal, reconcile: async () => {} }),
    ).rejects.toThrow("Invalid native maintenance interval");
    await runNativeMaintenance({ signal: abort.signal, reconcile: async () => passes++ });
    expect(passes).toBe(0);
  });
});
