import { randomUUID } from "node:crypto";
import type { OrchestrationDetailView } from "@godseye/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fingerprint } from "../packages/core/src/journal.js";
import {
  type OrchestrationFixture,
  orchestrationFixture,
} from "./helpers/orchestration-fixture.js";

describe("bounded parallel orchestration dispatch", () => {
  let f: OrchestrationFixture;
  beforeEach(async () => {
    f = await orchestrationFixture();
    profiles = [];
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await f.store.close();
  });
  let profiles: { id: string; revision: number }[] = [];
  /** One active task per profile and one profile per role: concurrent steps use distinct roles. */
  async function ensureProfiles() {
    if (profiles.length) return profiles;
    profiles = [f.profile];
    for (const role of ["security", "research-marketing"] as const)
      profiles.push(
        await f.infrastructure.agents.createProfile(
          f.freshOwner(),
          {
            projectId: f.project.id,
            environmentId: f.development.id,
            expectedProjectRevision: f.project.revision,
            expectedEnvironmentRevision: f.development.revision,
            role,
            model: "gpt-6-luna",
            limits: {
              maxOutputTokens: 1024,
              timeoutSeconds: 5,
              maxCostMicros: 10000,
              maxTurns: 1,
              maxRequests: 1,
            },
          },
          randomUUID(),
        ),
      );
    return profiles;
  }
  async function step(id: string, slot: number, dependsOn: string[] = []) {
    const profile = (await ensureProfiles())[slot];
    if (!profile) throw new Error("Missing parallel test profile");
    return {
      ...f.research,
      id,
      dependsOn,
      profileId: profile.id,
      expectedRevision: profile.revision,
      input: `Input for ${id}`,
    };
  }
  const active = (d: OrchestrationDetailView) =>
    d.children.filter((c) => c.taskId && ["intended", "running"].includes(c.state)).length;
  const bodyHash = (d: OrchestrationDetailView) => {
    const { hash: _hash, ...body } = d.plan;
    return fingerprint(body);
  };

  it("keeps serial plans byte-identical: width 1 is omitted from the frozen hash", async () => {
    const implicit = await f.prepare();
    const explicit = await f.prepare({ parallelism: 1 });
    for (const plan of [implicit, explicit]) {
      expect(Object.hasOwn(plan.plan, "parallelism")).toBe(false);
      expect(plan.plan.hash).toBe(bodyHash(plan));
    }
    const wide = await f.prepare({ parallelism: 3 });
    expect(wide.plan.parallelism).toBe(3);
    expect(wide.plan.hash).toBe(bodyHash(wide));
    const { parallelism: _width, hash: _hash, ...serialBody } = wide.plan;
    expect(fingerprint(serialBody)).not.toBe(wide.plan.hash);
    for (const parallelism of [0, 5])
      await expect(Promise.resolve().then(() => f.prepare({ parallelism }))).rejects.toMatchObject({
        code: "INVALID_INPUT",
      });
  });

  it("serial default still dispatches one ready step per tick", async () => {
    const plan = await f.prepare({
      maxCostMicros: 20000,
      steps: [await step("alpha", 0), await step("beta", 1)],
    });
    await f.approve(plan);
    await f.tick();
    expect(await f.infrastructure.foundation.listRuns(f.freshOwner())).toHaveLength(1);
    expect(active(await f.detail(plan.plan.id))).toBe(1);
  });

  it("dispatches at most the frozen width and honours dependencies", async () => {
    const steps = [
      await step("alpha", 0),
      await step("beta", 1),
      await step("gamma", 2),
      await step("delta", 0, ["alpha", "beta", "gamma"]),
    ];
    const plan = await f.prepare({ maxCostMicros: 40000, parallelism: 2, steps });
    await f.approve(plan);
    let peak = 0;
    for (let n = 0; n < 8; n++) {
      await f.tick();
      const d = await f.detail(plan.plan.id);
      peak = Math.max(peak, active(d));
      if (n === 0) {
        expect(active(d)).toBe(2);
        expect(d.children.find((c) => c.stepId === "delta")?.taskId).toBeNull();
      }
      await f.work();
    }
    await f.tick();
    const result = await f.detail(plan.plan.id);
    expect(peak).toBe(2);
    expect(result.state).toBe("succeeded");
    expect(f.agentProvider.submissions).toHaveLength(4);
    expect(f.agentProvider.submissions.at(-1)?.input).toBe("Input for delta");
    expect(new Set(result.children.map((c) => c.taskId)).size).toBe(4);
  });

  it("a failed child blocks its descendants and stops new dispatch", async () => {
    f.agentProvider.submitScript = async (request) =>
      request.input === "Input for alpha"
        ? { state: "failed", providerRunId: `provider-${request.taskId}`, stopped: true }
        : {
            state: "succeeded",
            providerRunId: `provider-${request.taskId}`,
            stopped: true,
            output: "done",
          };
    const steps = [
      await step("alpha", 0),
      await step("beta", 1),
      await step("gamma", 2, ["alpha"]),
      await step("omega", 2),
    ];
    const plan = await f.prepare({ maxCostMicros: 40000, parallelism: 2, steps });
    await f.approve(plan);
    await f.tick();
    await f.work();
    await f.tick();
    await f.work();
    await f.tick();
    const result = await f.detail(plan.plan.id);
    expect(result.state).toBe("failed");
    expect(result.children.find((c) => c.stepId === "gamma")?.taskId).toBeNull();
    expect(result.children.find((c) => c.stepId === "omega")?.taskId).toBeNull();
    // The running sibling was admitted with alpha; after the failure it is protectively stopped.
    expect(result.children.find((c) => c.stepId === "beta")?.taskId).not.toBeNull();
    const inputs = f.agentProvider.submissions.map((s) => s.input);
    expect(inputs).toContain("Input for alpha");
    expect(inputs).not.toContain("Input for gamma");
    expect(inputs).not.toContain("Input for omega");
  });

  it("cancellation stops every running child", async () => {
    const steps = [await step("alpha", 0), await step("beta", 1), await step("gamma", 2)];
    const plan = await f.prepare({ maxCostMicros: 30000, parallelism: 3, steps });
    await f.approve(plan);
    await f.tick();
    expect(await f.infrastructure.foundation.listRuns(f.freshOwner())).toHaveLength(3);
    await f.infrastructure.orchestration.cancel(f.freshOwner(), plan.plan.id, randomUUID());
    await f.work();
    await f.tick();
    const result = await f.detail(plan.plan.id);
    expect(result.state).toBe("cancelled");
    expect(f.agentProvider.submissions).toHaveLength(0);
    expect(result.children.every((c) => c.state === "cancelled")).toBe(true);
  });

  it("Hermes proposals may carry a parallelism width", async () => {
    const { PrepareOrchestration } = await import("@godseye/contracts");
    const parsed = PrepareOrchestration.safeParse({ ...f.input, parallelism: 4 });
    expect(parsed.success && parsed.data.parallelism).toBe(4);
  });
});
