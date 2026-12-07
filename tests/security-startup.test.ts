import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SubmitInventory } from "@godseye/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  platformInventory,
  repositoryInventory,
  securityStartupOptions,
} from "../apps/control-api/src/security-startup.js";
import { repository } from "./helpers.js";
import { BASE, FakeGithub } from "./pull-request-fake.js";

describe("security startup", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "godseye-security-startup-"));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("enables public feeds only in server mode or when explicitly turned on", async () => {
    expect((await securityStartupOptions("local", {})).feeds).toBeUndefined();
    expect((await securityStartupOptions("server", {})).feeds).toBeDefined();
    expect(
      (await securityStartupOptions("server", { GODSEYE_SECURITY_FEEDS: "off" })).feeds,
    ).toBeUndefined();
    expect(
      (await securityStartupOptions("local", { GODSEYE_SECURITY_FEEDS: "on" })).feeds,
    ).toBeDefined();
  });

  it("inventories the platform checkout's own lockfiles as contract-valid submissions", async () => {
    await writeFile(join(root, "requirements.txt"), "requests==2.31.0\n# comment\nflask>=2\n");
    const submissions = await platformInventory(root, { GODSEYE_PLATFORM_COMMIT: "abc123" });
    expect(submissions).toHaveLength(1);
    const [only] = submissions;
    expect(() => SubmitInventory.parse(only)).not.toThrow();
    expect(only?.asset.key).toBe("platform:godseye/requirements.txt");
    expect(only?.reference).toBe("abc123");
    expect(only?.components).toEqual([
      expect.objectContaining({ ecosystem: "PyPI", name: "requests", version: "2.31.0" }),
    ]);
  });

  it("parses this repository's bun.lock", async () => {
    const submissions = await platformInventory(process.cwd(), {});
    const bun = submissions.find((s) => s.asset.key === "platform:godseye/bun.lock");
    expect(bun?.components.length).toBeGreaterThan(100);
    expect(() => SubmitInventory.parse(bun)).not.toThrow();
  });

  it("inventories project repository lockfiles and isolates per-project failures", async () => {
    const github = new FakeGithub({
      "requirements.txt": "requests==2.31.0\n",
      "svc/README.md": "not inventoried",
    });
    const projectId = "6f1c1b8e-6c1f-4b4e-9d7e-0d1a2b3c4d5e";
    const broken = { ...repository, fullName: "fixture/missing" };
    const reports: unknown[] = [];
    const submissions = await repositoryInventory({
      transport: github,
      listProjects: async () => [
        { id: "7f1c1b8e-6c1f-4b4e-9d7e-0d1a2b3c4d5e", repository: broken },
        { id: projectId, repository },
        { id: "8f1c1b8e-6c1f-4b4e-9d7e-0d1a2b3c4d5e", repository: null },
      ],
      report: (summary) => reports.push(summary),
    });
    expect(submissions).toHaveLength(1);
    const [only] = submissions;
    expect(() => SubmitInventory.parse(only)).not.toThrow();
    expect(only).toMatchObject({
      asset: {
        key: "repository:fixture/observatory/requirements.txt",
        kind: "repository",
        projectId,
        exposure: "unknown",
      },
      source: "lockfile",
      reference: BASE,
    });
    expect(only?.components).toEqual([
      expect.objectContaining({ ecosystem: "PyPI", name: "requests", version: "2.31.0" }),
    ]);
    expect(reports).toEqual([{ projects: 2, failed: 1, submissions: 1 }]);
  });

  it("adds the repository collector only when a read transport is configured", async () => {
    const source = { transport: new FakeGithub(), listProjects: async () => [] };
    expect((await securityStartupOptions("local", {})).inventoryCollectors).toHaveLength(1);
    expect((await securityStartupOptions("local", {}, source)).inventoryCollectors).toHaveLength(2);
  });
});
