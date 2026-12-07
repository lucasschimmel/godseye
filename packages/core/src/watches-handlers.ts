import type { SecurityFindingView, WatchKind } from "@godseye/contracts";
import { FeedError, type SecurityKnowledge } from "./security-ports.js";
import {
  emptyDelta,
  type WatchDelta,
  type WatchError,
  type WatchRow,
  type WatchRunRow,
  type WatchState,
} from "./watches-state.js";

/** A run failure with a fixed code; remote text never reaches the run record. */
export class WatchFailure extends Error {
  constructor(readonly code: WatchError) {
    super(`Watch run failed: ${code}`);
    this.name = "WatchFailure";
  }
}
export interface HandlerResult {
  summary: string;
  delta: WatchDelta;
  costMicros: number;
  agentTaskId?: string | null;
  /** New or reopened findings that may need an immediate alert (security watches). */
  newFindings?: string[];
  /** Built-in watch kinds to enqueue as event-triggered runs. */
  triggers?: WatchKind[];
  /** Replacement for the watch's opaque state (delta memory). */
  state?: Record<string, unknown>;
}
export interface HandlerContext {
  state: WatchState;
  watch: WatchRow;
  run: WatchRunRow;
}
export type DeterministicHandler = (context: HandlerContext) => Promise<HandlerResult>;

export function knowledgeOf(state: WatchState): SecurityKnowledge {
  const knowledge = state.knowledge();
  if (!knowledge) throw new WatchFailure("FEED_UNAVAILABLE");
  return knowledge;
}
/** Maps feed and knowledge failures to fixed run codes. */
export function failureCode(error: unknown): WatchError {
  if (error instanceof WatchFailure) return error.code;
  if (error instanceof FeedError) return error.code;
  return "INTERNAL";
}

const plural = (count: number, one: string, many: string) => `${count} ${count > 1 ? many : one}`;
export function describeFinding(finding: SecurityFindingView) {
  const id = finding.cveIds[0] ?? finding.advisoryId;
  return `${finding.priority} ${id} — ${finding.component.name} ${finding.component.version} (${finding.asset.label})`.slice(
    0,
    400,
  );
}
async function findingItems(knowledge: SecurityKnowledge, ids: readonly string[]) {
  if (!ids.length) return [];
  const wanted = new Set(ids);
  const open = await knowledge.findingsSystem({ open: true, limit: 500 });
  return open.filter((f) => wanted.has(f.id));
}

async function matchResult(knowledge: SecurityKnowledge, prefix: string): Promise<HandlerResult> {
  const match = await knowledge.matchSystem();
  const fresh = [...match.opened, ...match.reopened];
  const findings = await findingItems(knowledge, fresh);
  const delta: WatchDelta = {
    added: fresh.length,
    removed: match.fixed.length,
    changed: 0,
    items: findings.map(describeFinding).slice(0, 50),
  };
  const urgent = findings.some((f) => f.priority === "P1" || f.priority === "P2");
  return {
    summary: `${prefix}${plural(match.opened.length, "nouvelle vulnérabilité", "nouvelles vulnérabilités")}, ${plural(match.reopened.length, "réouverte", "réouvertes")}, ${plural(match.fixed.length, "corrigée", "corrigées")}.`,
    delta,
    costMicros: 0,
    newFindings: fresh,
    triggers: urgent ? ["cve-triage"] : [],
  };
}

const advisorySync: DeterministicHandler = async ({ state }) =>
  matchResult(knowledgeOf(state), "Avis synchronisés : ");

const vulnerabilityMatch: DeterministicHandler = async ({ state }) => {
  const knowledge = knowledgeOf(state);
  const signals = await knowledge.refreshSignalsSystem();
  return matchResult(
    knowledge,
    `Signaux mis à jour (KEV ${signals.kev}, EPSS ${signals.epss}). Croisement : `,
  );
};

const certFrBulletins: DeterministicHandler = async ({ state }) => {
  const { added } = await knowledgeOf(state).refreshBulletinsSystem();
  return {
    summary: added.length
      ? `${plural(added.length, "nouveau bulletin", "nouveaux bulletins")} CERT-FR.`
      : "Aucun nouveau bulletin CERT-FR.",
    delta: { ...emptyDelta(), added: added.length, items: added.slice(0, 50) },
    costMicros: 0,
  };
};

const inventoryRefresh: DeterministicHandler = async ({ state }) => {
  const knowledge = knowledgeOf(state);
  const changed: string[] = [];
  let submitted = 0;
  let failed = 0;
  for (const collect of state.inventoryCollectors) {
    let inputs: Awaited<ReturnType<typeof collect>>;
    try {
      inputs = await collect();
    } catch (error) {
      // One failing collector must not hide the others; it is counted, never echoed.
      if (error instanceof Error) failed += 1;
      else throw error;
      continue;
    }
    for (const input of inputs) {
      const result = await knowledge.submitInventorySystem(input);
      submitted += 1;
      if (result.changed) changed.push(input.asset.key);
    }
  }
  if (failed && !submitted) throw new WatchFailure("FEED_UNAVAILABLE");
  const collectors = state.inventoryCollectors.length;
  return {
    summary: collectors
      ? `${plural(submitted, "inventaire relevé", "inventaires relevés")}, ${plural(changed.length, "modifié", "modifiés")}${failed ? `, ${plural(failed, "collecteur en échec", "collecteurs en échec")}` : ""}.`
      : "Aucun collecteur d'inventaire configuré.",
    delta: { ...emptyDelta(), changed: changed.length, items: changed.slice(0, 50) },
    costMicros: 0,
  };
};

export const DETERMINISTIC_HANDLERS: Partial<Record<WatchKind, DeterministicHandler>> = {
  "advisory-sync": advisorySync,
  "vulnerability-match": vulnerabilityMatch,
  "cert-fr-bulletins": certFrBulletins,
  "inventory-refresh": inventoryRefresh,
};
