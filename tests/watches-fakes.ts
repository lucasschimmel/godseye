import { randomUUID } from "node:crypto";
import type { CveDossierView, SecurityFindingView } from "@godseye/contracts";
import type {
  Actor,
  WatchAgents,
  WatchNotifier,
  WatchProfile,
  WatchTaskOutcome,
} from "@godseye/core";
import type { SecurityKnowledge } from "../packages/core/src/security-ports.js";

/** Mutable test clock. */
export class Clock {
  constructor(public current = new Date("2026-12-07T10:00:30.000Z")) {}
  now = () => new Date(this.current);
  advance(ms: number) {
    this.current = new Date(this.current.getTime() + ms);
  }
}
export const owner = (clock: Clock, authenticatedAt = clock.now()): Actor => ({
  id: "owner",
  kind: "owner",
  projectIds: [],
  sessionId: "watches-test-session",
  authenticatedAt: authenticatedAt.toISOString(),
});
export const staleOwner = (clock: Clock) =>
  owner(clock, new Date(clock.now().getTime() - 86_400_000));

export function finding(change: Partial<SecurityFindingView> = {}): SecurityFindingView {
  const at = "2026-12-07T09:00:00.000Z";
  return {
    id: randomUUID(),
    asset: {
      id: randomUUID(),
      key: "image:zot/app@sha256",
      label: "app-web",
      kind: "image",
      projectId: null,
      exposure: "public",
    },
    component: { ecosystem: "npm", name: "lodash", version: "4.17.20", scope: "runtime" },
    advisoryId: "GHSA-aaaa-bbbb-cccc",
    cveIds: ["CVE-2026-1234"],
    summary: "Prototype pollution",
    severity: { level: "critical", score: 9.8, vector: null },
    signals: { kev: null, epss: null },
    priority: "P1",
    reasons: ["severity-critical"],
    fixedIn: "4.17.21",
    status: "new",
    waiverUntil: null,
    note: null,
    firstSeenAt: at,
    lastSeenAt: at,
    resolvedAt: null,
    revision: 1,
    ...change,
  };
}

/** Knowledge plane stand-in recording every system call. */
export class FakeKnowledge implements SecurityKnowledge {
  calls: string[] = [];
  open: SecurityFindingView[] = [];
  nextMatch = { opened: [] as string[], fixed: [] as string[], reopened: [] as string[] };
  analyses: { cveId: string; author: string; text: string; agentTaskId: string | null }[] = [];
  notified: string[] = [];
  bulletins: string[] = [];
  matchGate?: Promise<void>;
  async submitInventorySystem() {
    this.calls.push("submitInventory");
    return { assetId: randomUUID(), changed: true };
  }
  async matchSystem() {
    this.calls.push("match");
    await this.matchGate;
    const result = this.nextMatch;
    this.nextMatch = { opened: [], fixed: [], reopened: [] };
    return result;
  }
  async refreshSignalsSystem() {
    this.calls.push("signals");
    return { kev: 2, epss: 3 };
  }
  async refreshBulletinsSystem() {
    this.calls.push("bulletins");
    return { added: this.bulletins };
  }
  async archiveSystem(): Promise<CveDossierView> {
    throw new Error("not used");
  }
  async addAnalysisSystem(
    cveId: string,
    analysis: { author: "hermes" | "deterministic"; text: string; agentTaskId: string | null },
  ): Promise<CveDossierView> {
    this.analyses.push({ cveId, ...analysis });
    return {} as CveDossierView;
  }
  async findingsSystem(filter: { minimumPriority?: "P1" | "P2" | "P3" | "P4"; limit: number }) {
    const rank = { P1: 1, P2: 2, P3: 3, P4: 4 };
    return this.open
      .filter((f) => !filter.minimumPriority || rank[f.priority] <= rank[filter.minimumPriority])
      .slice(0, filter.limit);
  }
  async dossierSystem(cveId: string): Promise<CveDossierView | null> {
    const hermes = this.analyses.some((a) => a.cveId === cveId && a.author === "hermes");
    return hermes ? ({ analyses: [{ author: "hermes" }] } as unknown as CveDossierView) : null;
  }
  async markNotifiedSystem(ids: readonly string[]) {
    this.notified.push(...ids);
  }
}

export class FakeNotifier implements WatchNotifier {
  sent: { projectId: string | null; level: string; title: string; body: string }[] = [];
  async notify(projectId: string | null, level: string, title: string, body: string) {
    this.sent.push({ projectId, level, title, body });
    return { state: "notified" };
  }
}

export class FakeAgents implements WatchAgents {
  launches: { actor: Actor; input: { profileId: string; input: string }; taskId: string }[] = [];
  failure: Error | null = null;
  async launchDelegated(
    actor: Actor,
    input: { profileId: string; expectedRevision: number; input: string },
    _key: string,
    delegated: { taskId: string },
  ) {
    if (this.failure) throw this.failure;
    this.launches.push({ actor, input, taskId: delegated.taskId });
    return {};
  }
}

export function fakeProfiles(profiles: WatchProfile[]) {
  return async (_db: unknown, id: string) => profiles.find((p) => p.id === id) ?? null;
}
export function fakeOutcomes(outcomes: Map<string, WatchTaskOutcome>) {
  return async (_db: unknown, id: string) => outcomes.get(id) ?? null;
}
