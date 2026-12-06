import { randomUUID } from "node:crypto";
import { schema } from "@godseye/store";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type AgentsFixture, agentsFixture } from "./helpers/agents-fixture.js";

describe("agent kill switch and watch delegation through Foundation", () => {
  let f: AgentsFixture;
  beforeEach(async () => {
    f = await agentsFixture();
  });
  afterEach(async () => {
    await f.store.close();
  });
  const pause = () =>
    f.infrastructure.controls.update(
      f.freshOwner(),
      { expectedRevision: 0, paused: true, reason: "Kill switch drill" },
      randomUUID(),
    );

  it("refuses new agent, coding and plan admission while paused", async () => {
    const profile = await f.create();
    await pause();
    await expect(f.launch(profile.id, profile.revision)).rejects.toMatchObject({
      code: "AGENTS_PAUSED",
      status: 409,
    });
    await expect(
      f.infrastructure.coding.admit(f.freshOwner(), {}, randomUUID()),
    ).rejects.toMatchObject({ code: "AGENTS_PAUSED" });
    await expect(
      f.infrastructure.orchestration.approve(f.freshOwner(), randomUUID(), {}, randomUUID()),
    ).rejects.toMatchObject({ code: "AGENTS_PAUSED" });
    await f.infrastructure.controls.update(
      f.freshOwner(),
      { expectedRevision: 1, paused: false },
      randomUUID(),
    );
    expect((await f.launch(profile.id, profile.revision)).state).toBe("queued");
  });

  it("honours a pause committed between the early check and the launch transaction", async () => {
    const profile = await f.create();
    const controls = f.infrastructure.controls;
    const original = controls.assertRunning.bind(controls);
    const seen: boolean[] = [];
    // The early (lock-free) check passes, then the owner pauses before the launch commits.
    controls.assertRunning = async (db) => {
      seen.push(db !== undefined);
      await original(db);
      if (db === undefined) await pause();
    };
    await expect(f.launch(profile.id, profile.revision)).rejects.toMatchObject({
      code: "AGENTS_PAUSED",
    });
    expect(seen).toEqual([false, true]);
    expect(await f.store.db.select().from(schema.agentTasks)).toHaveLength(0);
  });

  it("requests a protective stop of active agent tasks when paused", async () => {
    const profile = await f.create();
    const task = await f.launch(profile.id, profile.revision);
    await pause();
    const [row] = await f.store.db
      .select()
      .from(schema.agentTasks)
      .where(eq(schema.agentTasks.id, task.id));
    expect(["cancel_requested", "cancelled"]).toContain(row?.state);
    expect(row?.cancelRequested).toBe(true);
  });

  it("runs a custom Hermes watch as a delegated watch-worker task and settles it", async () => {
    const profile = await f.create();
    const watches = f.infrastructure.watches;
    const watch = await watches.create(
      f.freshOwner(),
      {
        name: "Veille concurrence",
        schedule: "0 8 * * 1",
        profileId: profile.id,
        config: { objective: "Suivre les offres concurrentes", sources: [] },
        budget: { perRunMicros: 20_000, monthlyMicros: 200_000 },
        notify: { onDelta: true, minimumPriority: null },
      },
      randomUUID(),
    );
    const run = await watches.runNow(
      f.freshOwner(),
      watch.id,
      { expectedRevision: 1 },
      randomUUID(),
    );
    await watches.tick();
    const [launched] = await f.store.db
      .select()
      .from(schema.watchRuns)
      .where(eq(schema.watchRuns.id, run.id));
    expect(launched).toMatchObject({ state: "running" });
    const taskId = launched?.agentTaskId ?? "";
    const [task] = await f.store.db
      .select()
      .from(schema.agentTasks)
      .where(eq(schema.agentTasks.id, taskId));
    expect(task?.runId).toBeTruthy();
    expect(task?.input).toContain("Suivre les offres concurrentes");
    expect(await f.work()).toBe(true);
    await watches.tick();
    const [settled] = await f.store.db
      .select()
      .from(schema.watchRuns)
      .where(eq(schema.watchRuns.id, run.id));
    expect(settled).toMatchObject({
      state: "succeeded",
      summary: "A scoped fixture result",
      agentTaskId: taskId,
    });
    expect(settled?.costMicros).toBeGreaterThanOrEqual(0);
  });

  it("rejects a Hermes watch whose profile cost exceeds the per-run budget", async () => {
    const profile = await f.create();
    const watches = f.infrastructure.watches;
    const watch = await watches.create(
      f.freshOwner(),
      {
        name: "Veille trop chère",
        schedule: "0 8 * * 1",
        profileId: profile.id,
        config: { objective: "Objectif", sources: [] },
        budget: { perRunMicros: 1_000, monthlyMicros: 200_000 },
        notify: { onDelta: false, minimumPriority: null },
      },
      randomUUID(),
    );
    const run = await watches.runNow(
      f.freshOwner(),
      watch.id,
      { expectedRevision: 1 },
      randomUUID(),
    );
    await watches.tick();
    const [row] = await f.store.db
      .select()
      .from(schema.watchRuns)
      .where(eq(schema.watchRuns.id, run.id));
    expect(row).toMatchObject({ state: "skipped", error: "BUDGET_EXHAUSTED" });
  });
});
