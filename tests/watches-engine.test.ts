import { randomUUID } from "node:crypto";
import { AgentControlEngine, DomainError, WatchEngine, type WatchTaskOutcome } from "@godseye/core";
import { openStore, type Store, schema } from "@godseye/store";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  Clock,
  FakeAgents,
  FakeKnowledge,
  FakeNotifier,
  fakeOutcomes,
  fakeProfiles,
  finding,
  owner,
  staleOwner,
} from "./watches-fakes.js";

const HOUR = 3_600_000;

describe("watch engine", () => {
  let store: Store;
  let clock: Clock;
  let knowledge: FakeKnowledge;
  let notifier: FakeNotifier;
  let agents: FakeAgents;
  let outcomes: Map<string, WatchTaskOutcome>;
  let controls: AgentControlEngine;
  let engine: WatchEngine;
  const profile = {
    id: randomUUID(),
    projectId: randomUUID(),
    revision: 3,
    paused: false,
    maxCostMicros: 10_000,
  };
  const build = () =>
    new WatchEngine(store, {
      now: clock.now,
      knowledge: () => knowledge,
      agents: () => agents,
      notifications: () => notifier,
      controls,
      profiles: fakeProfiles([profile]),
      taskOutcome: fakeOutcomes(outcomes),
    });
  beforeEach(async () => {
    store = await openStore({});
    clock = new Clock();
    knowledge = new FakeKnowledge();
    notifier = new FakeNotifier();
    agents = new FakeAgents();
    outcomes = new Map();
    controls = new AgentControlEngine(store, {
      now: clock.now,
      stops: { watches: () => engine },
    });
    engine = build();
  });
  afterEach(async () => {
    await store.close();
  });
  const watch = async (key: string) =>
    (await engine.overview(owner(clock))).watches.find((w) => w.key === key);
  const runsOf = (watchId: string) =>
    store.db.select().from(schema.watchRuns).where(eq(schema.watchRuns.watchId, watchId));
  const runNow = async (key: string) => {
    const w = await watch(key);
    if (!w) throw new Error(`missing watch ${key}`);
    return engine.runNow(owner(clock), w.id, { expectedRevision: w.revision }, randomUUID());
  };
  const enableTriage = async () => {
    const w = await watch("cve-triage");
    if (!w) throw new Error("missing triage");
    return engine.update(
      owner(clock),
      w.id,
      { expectedRevision: w.revision, enabled: true, profileId: profile.id },
      randomUUID(),
    );
  };

  it("seeds the built-in watches idempotently with French names and budgets", async () => {
    await engine.seedBuiltins();
    await build().seedBuiltins();
    const { watches, controls: view } = await engine.overview(owner(clock));
    expect(watches).toHaveLength(7);
    expect(view).toMatchObject({ paused: false, revision: 0 });
    const byKey = Object.fromEntries(watches.map((w) => [w.key, w]));
    expect(byKey["advisory-sync"]).toMatchObject({
      name: "Synchronisation des avis de sécurité",
      executor: "deterministic",
      enabled: true,
      schedule: "0 * * * *",
      budget: { perRunMicros: 0, monthlyMicros: 0 },
      nextRunAt: "2026-12-07T11:00:00.000Z",
    });
    expect(byKey["cve-triage"]).toMatchObject({
      executor: "hermes",
      enabled: false,
      profileId: null,
      budget: { perRunMicros: 50_000, monthlyMicros: 2_000_000 },
    });
    expect(byKey["platform-releases"]?.schedule).toBe("0 6 * * 1");
  });

  it("coalesces missed fires into one run per watch and advances the schedule", async () => {
    await engine.seedBuiltins();
    clock.advance(5 * HOUR);
    await engine.tick();
    const sync = await watch("advisory-sync");
    const runs = await runsOf(sync?.id ?? "");
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ trigger: "schedule", state: "succeeded", notified: false });
    expect(sync?.nextRunAt).toBe("2026-12-07T16:00:00.000Z");
    expect(knowledge.calls.filter((c) => c === "match")).toHaveLength(2);
    expect(knowledge.calls).toContain("bulletins");
    await engine.tick();
    expect(await runsOf(sync?.id ?? "")).toHaveLength(1);
  });

  it("claims a queued run once across concurrent workers", async () => {
    await runNow("advisory-sync");
    let release!: () => void;
    knowledge.matchGate = new Promise((done) => {
      release = done;
    });
    const first = engine.tick();
    const second = build().tick();
    await new Promise((done) => setTimeout(done, 50));
    release();
    await Promise.all([first, second]);
    expect(knowledge.calls.filter((c) => c === "match")).toHaveLength(1);
  });

  it("fails runs whose lease expired without executing them again", async () => {
    const run = await runNow("advisory-sync");
    await store.db
      .update(schema.watchRuns)
      .set({ state: "running", startedAt: clock.now(), leaseUntil: clock.now() })
      .where(eq(schema.watchRuns.id, run.id));
    clock.advance(1000);
    await engine.tick();
    const [row] = await store.db
      .select()
      .from(schema.watchRuns)
      .where(eq(schema.watchRuns.id, run.id));
    expect(row).toMatchObject({ state: "failed", error: "INTERNAL" });
    expect(knowledge.calls).not.toContain("match");
  });

  it("kill switch cancels active runs, skips new ones and needs step-up to resume", async () => {
    const queued = await runNow("advisory-sync");
    const paused = await controls.update(
      owner(clock),
      { expectedRevision: 0, paused: true, reason: "Incident" },
      randomUUID(),
    );
    expect(paused).toMatchObject({ paused: true, reason: "Incident", revision: 1 });
    const [cancelled] = await store.db
      .select()
      .from(schema.watchRuns)
      .where(eq(schema.watchRuns.id, queued.id));
    expect(cancelled).toMatchObject({ state: "cancelled", error: "PAUSED" });
    await expect(runNow("advisory-sync")).rejects.toMatchObject({ code: "AGENTS_PAUSED" });
    clock.advance(2 * HOUR);
    await engine.tick();
    const sync = await watch("advisory-sync");
    expect(sync?.lastRun).toMatchObject({ trigger: "schedule", state: "skipped", error: "PAUSED" });
    expect(knowledge.calls).toHaveLength(0);
    await expect(
      controls.update(staleOwner(clock), { expectedRevision: 1, paused: false }, randomUUID()),
    ).rejects.toMatchObject({ code: "STEP_UP_REQUIRED" });
    await expect(
      controls.update(owner(clock), { expectedRevision: 0, paused: false }, randomUUID()),
    ).rejects.toMatchObject({ code: "REVISION_CONFLICT" });
    expect(
      await controls.update(owner(clock), { expectedRevision: 1, paused: false }, randomUUID()),
    ).toMatchObject({ paused: false, reason: null, revision: 2 });
  });

  it("skips Hermes runs once the rolling 30-day budget is exhausted", async () => {
    const created = await engine.create(
      owner(clock),
      {
        name: "Veille concurrence",
        schedule: "0 8 * * 1",
        profileId: profile.id,
        config: { objective: "Suivre les concurrents", sources: [] },
        budget: { perRunMicros: 10_000, monthlyMicros: 20_000 },
        notify: { onDelta: true, minimumPriority: null },
      },
      randomUUID(),
    );
    await store.db.insert(schema.watchRuns).values({
      id: randomUUID(),
      watchId: created.id,
      watchRevision: 1,
      trigger: "manual",
      state: "succeeded",
      idempotencyKey: null,
      queuedAt: new Date(clock.now().getTime() - 24 * HOUR),
      notified: false,
      costMicros: 15_000,
    });
    await engine.runNow(owner(clock), created.id, { expectedRevision: 1 }, randomUUID());
    await engine.tick();
    const view = (await engine.overview(owner(clock))).watches.find((w) => w.id === created.id);
    expect(view?.lastRun).toMatchObject({ state: "skipped", error: "BUDGET_EXHAUSTED" });
    expect(view?.spentMicros30d).toBe(15_000);
    expect(agents.launches).toHaveLength(0);
  });

  it("stays silent without a delta and alerts new findings above the threshold", async () => {
    await runNow("advisory-sync");
    await engine.tick();
    expect(notifier.sent).toHaveLength(0);
    const fresh = finding();
    knowledge.open = [fresh, finding({ priority: "P3", cveIds: ["CVE-2026-9999"] })];
    knowledge.nextMatch = { opened: [fresh.id], fixed: [], reopened: [] };
    const run = await runNow("advisory-sync");
    await engine.tick();
    expect(notifier.sent).toEqual([
      expect.objectContaining({
        level: "critical",
        title: "Nouvelle vulnérabilité P1 : CVE-2026-1234 dans app-web",
      }),
    ]);
    expect(knowledge.notified).toEqual([fresh.id]);
    const [row] = await store.db
      .select()
      .from(schema.watchRuns)
      .where(eq(schema.watchRuns.id, run.id));
    expect(row).toMatchObject({ state: "succeeded", notified: true });
    expect(row?.delta).toMatchObject({ added: 1, removed: 0 });
  });

  it("triages new findings with Hermes and stores the analysis on the dossier", async () => {
    knowledge.open = [finding(), finding({ priority: "P4", cveIds: ["CVE-2026-0004"] })];
    await enableTriage();
    const run = await runNow("cve-triage");
    await engine.tick();
    expect(agents.launches).toHaveLength(1);
    const launch = agents.launches[0];
    expect(launch?.actor).toMatchObject({ id: "watch-worker", kind: "service" });
    expect(launch?.input.profileId).toBe(profile.id);
    expect(launch?.input.input).toContain("DONNÉES NON FIABLES");
    expect(launch?.input.input).toContain("OPINION DU MODÈLE");
    expect(launch?.input.input).not.toContain("CVE-2026-0004");
    const taskId = launch?.taskId ?? "";
    outcomes.set(taskId, { state: "running", output: null, reason: null, chargedMicros: null });
    await engine.tick();
    expect((await engine.overview(owner(clock))).running).toHaveLength(1);
    outcomes.set(taskId, {
      state: "succeeded",
      output: "### CVE-2026-1234\nPollution de prototype.",
      reason: null,
      chargedMicros: 4_000,
    });
    await engine.tick();
    const [row] = await store.db
      .select()
      .from(schema.watchRuns)
      .where(eq(schema.watchRuns.id, run.id));
    expect(row).toMatchObject({ state: "succeeded", costMicros: 4_000, agentTaskId: taskId });
    expect(knowledge.analyses).toEqual([
      expect.objectContaining({ cveId: "CVE-2026-1234", author: "hermes", agentTaskId: taskId }),
    ]);
    expect(knowledge.analyses[0]?.text).toContain("Pollution de prototype");
  });

  it("fails with AGENT_UNAVAILABLE when Hermes has no binding, without crashing the tick", async () => {
    knowledge.open = [finding()];
    await enableTriage();
    const run = await runNow("cve-triage");
    agents.failure = new DomainError(
      "CAPABILITY_UNAVAILABLE",
      "Hermes provider is unconfigured",
      503,
    );
    await engine.tick();
    const [row] = await store.db
      .select()
      .from(schema.watchRuns)
      .where(eq(schema.watchRuns.id, run.id));
    expect(row).toMatchObject({ state: "failed", error: "AGENT_UNAVAILABLE" });
  });

  it("guards custom watch creation and bounds the research prompt", async () => {
    const input = {
      name: "Veille technologique",
      schedule: "0 8 * * *",
      profileId: profile.id,
      config: {
        objective: "Nouveautés Bun et PostgreSQL",
        sources: Array.from(
          { length: 20 },
          (_, i) => `https://example.org/${"x".repeat(1900)}/${i}`,
        ),
      },
      budget: { perRunMicros: 20_000, monthlyMicros: 200_000 },
      notify: { onDelta: true, minimumPriority: null },
    };
    await expect(engine.create(staleOwner(clock), input, randomUUID())).rejects.toMatchObject({
      code: "STEP_UP_REQUIRED",
    });
    await expect(
      engine.create(owner(clock), { ...input, profileId: randomUUID() }, randomUUID()),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    const created = await engine.create(owner(clock), input, randomUUID());
    expect(created).toMatchObject({ kind: "custom-research", executor: "hermes", enabled: true });
    expect(created.key).toMatch(/^custom:veille-technologique-[0-9a-f]{8}$/);
    await engine.runNow(owner(clock), created.id, { expectedRevision: 1 }, randomUUID());
    await expect(
      engine.runNow(owner(clock), created.id, { expectedRevision: 1 }, randomUUID()),
    ).rejects.toMatchObject({ code: "WATCH_BUSY" });
    await engine.tick();
    const prompt = agents.launches[0]?.input.input ?? "";
    expect(Buffer.byteLength(prompt, "utf8")).toBeLessThanOrEqual(8_192);
    expect(prompt).toContain("Nouveautés Bun et PostgreSQL");
    expect(prompt).toContain("aucun accès réseau");
  });

  it("retains at most 200 runs per watch and pages them newest first", async () => {
    const sync = await watch("advisory-sync");
    const id = sync?.id ?? "";
    await store.db.insert(schema.watchRuns).values(
      Array.from({ length: 205 }, (_, i) => ({
        id: randomUUID(),
        watchId: id,
        watchRevision: 1,
        trigger: "schedule" as const,
        state: "succeeded" as const,
        idempotencyKey: `old:${i}`,
        queuedAt: new Date(clock.now().getTime() - (300 - i) * 60_000),
        notified: false,
      })),
    );
    await runNow("advisory-sync");
    await engine.tick();
    expect(await runsOf(id)).toHaveLength(200);
    const first = await engine.runs(owner(clock), id, {});
    expect(first.runs).toHaveLength(50);
    expect(first.runs[0]?.trigger).toBe("manual");
    const second = await engine.runs(owner(clock), id, { cursor: first.nextCursor ?? undefined });
    expect((second.runs[0]?.queuedAt ?? "") < (first.runs.at(-1)?.queuedAt ?? "")).toBe(true);
    await expect(engine.runs(owner(clock), id, { cursor: "bogus" })).rejects.toMatchObject({
      code: "INVALID_INPUT",
    });
  });

  it("keeps costly runs of the last 30 days so pruning never hides spend from the budget", async () => {
    const created = await engine.create(
      owner(clock),
      {
        name: "Veille fréquente",
        schedule: "*/15 * * * *",
        profileId: profile.id,
        config: { objective: "Suivre les sorties", sources: [] },
        budget: { perRunMicros: 10_000, monthlyMicros: 260_000 },
        notify: { onDelta: true, minimumPriority: null },
      },
      randomUUID(),
    );
    await store.db.insert(schema.watchRuns).values(
      Array.from({ length: 250 }, (_, i) => ({
        id: randomUUID(),
        watchId: created.id,
        watchRevision: 1,
        trigger: "schedule" as const,
        state: "succeeded" as const,
        idempotencyKey: `costly:${i}`,
        queuedAt: new Date(clock.now().getTime() - (i + 1) * 15 * 60_000),
        notified: false,
        costMicros: 1_000,
      })),
    );
    // A settled run prunes the history; every costly run of the window must survive it.
    await engine.runNow(owner(clock), created.id, { expectedRevision: 1 }, randomUUID());
    await engine.tick();
    expect(agents.launches).toHaveLength(1);
    outcomes.set(agents.launches[0]?.taskId ?? "", {
      state: "succeeded",
      output: "Rien de neuf.",
      reason: null,
      chargedMicros: 4_000,
    });
    await engine.tick();
    expect(await runsOf(created.id)).toHaveLength(251);
    const settled = (await engine.overview(owner(clock))).watches.find((w) => w.id === created.id);
    expect(settled?.spentMicros30d).toBe(254_000);
    clock.advance(60_000);
    await engine.runNow(owner(clock), created.id, { expectedRevision: 1 }, randomUUID());
    await engine.tick();
    const view = (await engine.overview(owner(clock))).watches.find((w) => w.id === created.id);
    expect(view?.lastRun).toMatchObject({ state: "skipped", error: "BUDGET_EXHAUSTED" });
    expect(agents.launches).toHaveLength(1);
  });

  it("rejects watch schedules firing more often than every 15 minutes", async () => {
    const input = {
      name: "Veille trop fréquente",
      schedule: "*/5 * * * *",
      profileId: profile.id,
      config: { objective: "Suivre les sorties", sources: [] },
      budget: { perRunMicros: 1_000, monthlyMicros: 10_000 },
      notify: { onDelta: true, minimumPriority: null },
    };
    await expect(engine.create(owner(clock), input, randomUUID())).rejects.toMatchObject({
      code: "SCHEDULE_TOO_FREQUENT",
    });
    await expect(
      engine.create(owner(clock), { ...input, schedule: "0,10 8 * * *" }, randomUUID()),
    ).rejects.toMatchObject({ code: "SCHEDULE_TOO_FREQUENT" });
    const created = await engine.create(
      owner(clock),
      { ...input, schedule: "0 8 * * *" },
      randomUUID(),
    );
    await expect(
      engine.update(
        owner(clock),
        created.id,
        { expectedRevision: created.revision, schedule: "* * * * *" },
        randomUUID(),
      ),
    ).rejects.toMatchObject({ code: "SCHEDULE_TOO_FREQUENT" });
  });

  it("stores each triage section under its exact CVE, not a longer id sharing its prefix", async () => {
    knowledge.open = [
      finding({ cveIds: ["CVE-2024-1234"] }),
      finding({ cveIds: ["CVE-2024-12345"] }),
    ];
    await enableTriage();
    await runNow("cve-triage");
    await engine.tick();
    const taskId = agents.launches[0]?.taskId ?? "";
    outcomes.set(taskId, {
      state: "succeeded",
      output: "### CVE-2024-12345\nAnalyse longue.\n### CVE-2024-1234\nAnalyse courte.",
      reason: null,
      chargedMicros: 1_000,
    });
    await engine.tick();
    const byCve = Object.fromEntries(knowledge.analyses.map((a) => [a.cveId, a.text]));
    expect(byCve["CVE-2024-1234"]).toBe("### CVE-2024-1234\nAnalyse courte.");
    expect(byCve["CVE-2024-12345"]).toBe("### CVE-2024-12345\nAnalyse longue.");
  });
});
