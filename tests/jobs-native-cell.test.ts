import { randomUUID } from "node:crypto";
import type { ApplicationJobEnvelopeInput } from "@godseye/contracts";
import { InfrastructureEngine } from "@godseye/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ApplicationJobTransport } from "../packages/app-backend/src/jobs-bridge.js";
import { createNativeCell } from "../packages/core/src/jobs-native-cell.js";
import { type BackendFixture, backendFixture } from "./backend-fixture.js";
import { type JobsFixture, jobsFixture } from "./jobs-helpers.js";

describe("native job cell", () => {
  let fixture: JobsFixture;
  let backend: BackendFixture | undefined;
  const sources = new Map<string, ApplicationJobEnvelopeInput>();
  const producerId = randomUUID();
  beforeEach(async () => {
    sources.clear();
    fixture = await jobsFixture();
  });
  afterEach(async () => {
    await backend?.close();
    backend = undefined;
    await fixture.store.close();
  });

  /** An engine whose development cell runs on the native engine (or another engine set). */
  const engine = (
    cells: { native?: string[]; inngest?: string[] } = { native: [fixture.development.id] },
  ) =>
    new InfrastructureEngine(fixture.store, {
      ...fixture.configuration,
      jobs: {
        handlers: new Map([["fixture.work", fixture.handler]]),
        timeoutMs: () => 1000,
        nativeEnvironmentIds: new Set(cells.native ?? []),
        inngestEnvironmentIds: new Set(cells.inngest ?? []),
        applicationEventLoader: async (_authority, id) => sources.get(id),
      },
    });
  const authority = () => ({
    projectId: fixture.project.id,
    environmentId: fixture.development.id,
    producerId,
  });
  const envelope = (changes: Partial<ApplicationJobEnvelopeInput> = {}) => {
    const input: ApplicationJobEnvelopeInput = {
      id: randomUUID(),
      ...authority(),
      epoch: 1,
      eventType: "document.updated",
      payload: { revision: 1 },
      userId: "synthetic-native-user",
      occurredAt: fixture.clock.now().toISOString(),
      ...changes,
    };
    sources.set(input.id, structuredClone(input));
    return input;
  };
  const registerEventDefinition = (name = "native-document-sync") =>
    fixture.register({ name, trigger: { kind: "event", eventType: "document.updated" } });
  const signal = () => new AbortController().signal;
  const runs = async (infrastructure: InfrastructureEngine) =>
    (await infrastructure.jobs.overview(fixture.freshOwner())).runs;

  describe("event admission", () => {
    it("creates exactly one run per matching event definition and records a durable receipt", async () => {
      const first = await registerEventDefinition("native-document-sync");
      const second = await registerEventDefinition("native-document-index");
      await fixture.register({
        name: "native-other-event",
        trigger: { kind: "event", eventType: "document.deleted" },
      });
      const infrastructure = engine();
      const cell = createNativeCell({ authority: authority(), jobs: infrastructure.jobs });
      const input = envelope();

      await cell.transport.send(input, signal());

      const admitted = await runs(infrastructure);
      expect(admitted.map((run) => run.definitionId).sort()).toEqual([first.id, second.id].sort());
      expect(admitted.every((run) => run.dedupeKey === `application:${input.id}`)).toBe(true);
      expect(await infrastructure.jobs.applicationEventAccepted(authority(), input)).toBe(true);
    });

    it("does not create another run when the same envelope is sent again", async () => {
      await registerEventDefinition();
      const infrastructure = engine();
      const cell = createNativeCell({ authority: authority(), jobs: infrastructure.jobs });
      const input = envelope();
      await cell.transport.send(input, signal());

      await cell.transport.send(structuredClone(input), signal());

      expect(await runs(infrastructure)).toHaveLength(1);
    });

    it("rejects a reused event id carrying a different payload without admitting another run", async () => {
      await registerEventDefinition();
      const infrastructure = engine();
      const cell = createNativeCell({ authority: authority(), jobs: infrastructure.jobs });
      const input = envelope();
      await cell.transport.send(input, signal());

      const replay = cell.transport.send({ ...input, payload: { revision: 999 } }, signal());

      await expect(replay).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
      expect(await runs(infrastructure)).toHaveLength(1);
    });

    it("rejects envelopes from another project, environment or producer as forbidden", async () => {
      await registerEventDefinition();
      const infrastructure = engine();
      const cell = createNativeCell({ authority: authority(), jobs: infrastructure.jobs });
      const valid = envelope();

      const outcomes = await Promise.allSettled(
        [
          { projectId: fixture.secondProject.id },
          { environmentId: fixture.production.id },
          { producerId: randomUUID() },
        ].map((changes) => cell.transport.send({ ...valid, ...changes }, signal())),
      );

      expect(outcomes.map((outcome) => outcome.status)).toEqual([
        "rejected",
        "rejected",
        "rejected",
      ]);
      for (const outcome of outcomes)
        if (outcome.status === "rejected")
          expect(outcome.reason).toMatchObject({ code: "FORBIDDEN" });
      expect(await runs(infrastructure)).toHaveLength(0);
    });

    it("refuses to dispatch when the caller has already aborted", async () => {
      await registerEventDefinition();
      const infrastructure = engine();
      const cell = createNativeCell({ authority: authority(), jobs: infrastructure.jobs });
      const aborted = new AbortController();
      aborted.abort();

      await expect(cell.transport.send(envelope(), aborted.signal)).rejects.toThrow(/aborted/i);
      expect(await runs(infrastructure)).toHaveLength(0);
    });
  });

  describe("settlement", () => {
    it("reports an admitted event as unsettled while its run has not reached a terminal state", async () => {
      await registerEventDefinition();
      const infrastructure = engine();
      const cell = createNativeCell({ authority: authority(), jobs: infrastructure.jobs });
      const input = envelope();
      await cell.transport.send(input, signal());

      const settled = await cell.transport.settled(input, signal());

      expect(settled).toBe(false);
    });

    it("reports an admitted event as settled once the Foundation worker completes its run", async () => {
      await registerEventDefinition();
      const infrastructure = engine();
      const cell = createNativeCell({ authority: authority(), jobs: infrastructure.jobs });
      const input = envelope();
      await cell.transport.send(input, signal());

      await infrastructure.jobs.tick();
      await infrastructure.foundation.tick("native-cell-worker");
      await infrastructure.jobs.tick();

      expect((await runs(infrastructure))[0]?.state).toBe("succeeded");
      expect(fixture.handler.calls[0]?.event?.payload).toEqual({ revision: 1 });
      expect(await cell.transport.settled(input, signal())).toBe(true);
    });
  });

  describe("engine status", () => {
    it("reports local_native when only native cells are configured", async () => {
      const infrastructure = engine({ native: [fixture.development.id] });

      const overview = await infrastructure.jobs.overview(fixture.freshOwner());

      expect(overview.engine.state).toBe("local_native");
    });

    it("reports local_inngest with a mixed-cell reason when native and Inngest cells coexist", async () => {
      const infrastructure = engine({
        native: [fixture.development.id],
        inngest: [fixture.production.id],
      });

      const overview = await infrastructure.jobs.overview(fixture.freshOwner());

      expect(overview.engine.state).toBe("local_inngest");
      expect(overview.engine.reason).toMatch(/native and inngest/i);
    });
  });

  describe("cron calendar", () => {
    const registerCron = () => fixture.register({ trigger: { kind: "cron", cron: "*/5 * * * *" } });

    it("fires a native cell cron definition once per due fire with a cron:<iso> dedupe key", async () => {
      const definition = await registerCron();
      const infrastructure = engine();
      const firstFire = definition.nextFireAt;
      if (!firstFire) throw new Error("Cron definition has no first fire");

      fixture.clock.advance(5 * 60_000);
      await infrastructure.jobs.tick();
      await infrastructure.jobs.tick();
      const afterFirst = await runs(infrastructure);
      fixture.clock.advance(5 * 60_000);
      await infrastructure.jobs.tick();

      expect(afterFirst).toHaveLength(1);
      expect(afterFirst[0]).toMatchObject({ trigger: "cron", dedupeKey: `cron:${firstFire}` });
      const all = await runs(infrastructure);
      expect(all).toHaveLength(2);
      expect(new Set(all.map((run) => run.dedupeKey)).size).toBe(2);
    });

    it("leaves an Inngest cell cron definition to the Inngest calendar instead of firing it on tick", async () => {
      await registerCron();
      const infrastructure = engine({ inngest: [fixture.development.id] });

      fixture.clock.advance(5 * 60_000);
      await infrastructure.jobs.tick();

      expect(await runs(infrastructure)).toHaveLength(0);
    });
  });

  describe("application source bridge", () => {
    /** The backend producer delivers through a swappable transport bound to the native cell. */
    async function bridge(infrastructure: InfrastructureEngine) {
      const scope = { projectId: fixture.project.id, environmentId: fixture.development.id };
      let send: ApplicationJobTransport["send"] = async () => {
        throw new Error("Synthetic transport is not bound yet");
      };
      const active = await backendFixture({
        scope,
        jobs: { transport: { send: (event, abort) => send(event, abort) } },
      });
      backend = active;
      active.lifecycle.epoch = 1;
      const nativeAuthority = { ...scope, producerId: active.store.id };
      const cell = createNativeCell({ authority: nativeAuthority, jobs: infrastructure.jobs });
      const { user } = await active.register();
      const publish = () =>
        active.runtime.publishEvent({
          userId: user.id,
          type: "document.updated",
          payload: { revision: 7 },
          idempotencyKey: randomUUID(),
        });
      return {
        active,
        nativeAuthority,
        publish,
        bind(next: ApplicationJobTransport["send"]) {
          send = next;
        },
        native: cell.transport.send,
      };
    }

    it("acknowledges a published application event only after the native cell admits it", async () => {
      await registerEventDefinition();
      const infrastructure = engine();
      const { active, publish, bind, native } = await bridge(infrastructure);
      bind(native);
      await publish();

      const flushed = await active.runtime.flushJobs();

      expect(flushed).toMatchObject({ delivered: 1, pending: 0 });
      expect(await runs(infrastructure)).toHaveLength(1);
    });

    it("leaves the source event undelivered when its id was already admitted with another payload", async () => {
      await registerEventDefinition();
      const infrastructure = engine();
      const { active, nativeAuthority, publish, bind, native } = await bridge(infrastructure);
      const captured: ApplicationJobEnvelopeInput[] = [];
      bind(async (event) => {
        captured.push(structuredClone(event));
        throw new Error("Synthetic transport outage");
      });
      await publish();
      await active.runtime.flushJobs();
      const original = captured[0];
      if (!original) throw new Error("Source event was never offered to the transport");
      await infrastructure.jobs.ingestApplicationEvent(nativeAuthority, {
        ...original,
        payload: { revision: 999 },
      });
      bind(native);

      const flushed = await active.runtime.flushJobs();

      expect(flushed).toMatchObject({ delivered: 0, pending: 1 });
      expect(await runs(infrastructure)).toHaveLength(1);
    });
  });
});
