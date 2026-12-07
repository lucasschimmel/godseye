import type { SecurityFindingView } from "@godseye/contracts";
import type { HandlerResult } from "./watches-handlers.js";
import { deltaIsEmpty, type WatchRow, type WatchState } from "./watches-state.js";

const RANK = { P1: 1, P2: 2, P3: 3, P4: 4 } as const;
/** Immediate alerts per run are bounded; the delta notice summarizes the rest. */
const MAX_IMMEDIATE = 10;

function findingTitle(finding: SecurityFindingView) {
  const id = finding.cveIds[0] ?? finding.advisoryId;
  return `Nouvelle vulnérabilité ${finding.priority} : ${id} dans ${finding.asset.label}`.slice(
    0,
    200,
  );
}
function findingBody(finding: SecurityFindingView) {
  return [
    `Composant : ${finding.component.name} ${finding.component.version} (${finding.component.ecosystem})`,
    `Sévérité : ${finding.severity.level}${finding.signals.kev ? " — exploitée (CISA KEV)" : ""}`,
    finding.fixedIn ? `Correctif : ${finding.fixedIn}` : "Correctif : aucun connu",
    `Avis : ${finding.advisoryId}`,
  ].join("\n");
}

/** Immediate alerts for new findings at or above the watch threshold; returns how many were sent. */
async function notifyFindings(state: WatchState, watch: WatchRow, ids: readonly string[]) {
  const threshold = watch.notify.minimumPriority;
  const knowledge = state.knowledge();
  const notifier = state.notifications();
  if (!threshold || !ids.length || !knowledge || !notifier) return { sent: 0, covered: 0 };
  const wanted = new Set(ids);
  const findings = (
    await knowledge.findingsSystem({ open: true, minimumPriority: threshold, limit: 500 })
  )
    .filter((f) => wanted.has(f.id) && RANK[f.priority] <= RANK[threshold])
    .slice(0, MAX_IMMEDIATE);
  const notified: string[] = [];
  for (const finding of findings) {
    const result = await notifier.notify(
      finding.asset.projectId,
      finding.priority === "P1" ? "critical" : "warning",
      findingTitle(finding),
      findingBody(finding),
      `watch-finding:${finding.id}`,
    );
    if (result.state === "notified") notified.push(finding.id);
  }
  if (notified.length) await knowledge.markNotifiedSystem(notified);
  return { sent: notified.length, covered: findings.length };
}

/**
 * "Deltas or silence": a notice only when the run changed something and the watch asks for it.
 * Security watches first alert each new finding above their threshold; the delta notice is then
 * sent only if the delta holds more than those findings. Returns whether anything was delivered.
 */
export async function notifyRun(
  state: WatchState,
  watch: WatchRow,
  runId: string,
  result: HandlerResult,
) {
  const immediate = await notifyFindings(state, watch, result.newFindings ?? []);
  let delivered = immediate.sent > 0;
  const delta = result.delta;
  const covered =
    immediate.covered > 0 &&
    delta.removed === 0 &&
    delta.changed === 0 &&
    delta.added <= immediate.covered;
  const notifier = state.notifications();
  if (!deltaIsEmpty(delta) && watch.notify.onDelta && !covered && notifier) {
    const items = delta.items.slice(0, 10).map((item) => `- ${item}`);
    const sent = await notifier.notify(
      watch.projectId,
      "info",
      `Veille « ${watch.name} » : du nouveau`,
      [result.summary.slice(0, 1_500), ...items].join("\n"),
      `watch-run:${runId}`,
    );
    delivered ||= sent.state === "notified";
  }
  return delivered;
}
