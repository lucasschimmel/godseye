import type {
  PlatformBuildStageView,
  PlatformBuildTestsView,
  PlatformTrendPointView,
} from "@godseye/contracts";
import { formatDuration } from "./platform-builds";

/** "92 %" or "—" when the window holds no decisive build. */
export function formatRate(rate: number | null): string {
  return rate === null ? "—" : `${Math.round(rate * 100)} %`;
}

/** "—" for a missing duration, the compact French duration otherwise. */
export function formatOptionalDuration(ms: number | null): string {
  return ms === null ? "—" : formatDuration(ms);
}

/** Status tone of a recorded build: reserved health colors, always shown with a label. */
export type TrendTone = "ok" | "danger" | "attention" | "neutral";
export function trendTone(result: PlatformTrendPointView["result"]): TrendTone {
  if (result === "SUCCESS") return "ok";
  if (result === "FAILURE") return "danger";
  if (result === "UNSTABLE") return "attention";
  return "neutral";
}
export const trendLabel: Record<PlatformTrendPointView["result"], string> = {
  SUCCESS: "Réussi",
  FAILURE: "Échec",
  UNSTABLE: "Instable",
  ABORTED: "Interrompu",
  NOT_BUILT: "Non construit",
};

export interface DurationBar {
  number: number;
  x: number;
  y: number;
  width: number;
  height: number;
  tone: TrendTone;
  label: string;
}

/**
 * Bars of the duration chart, oldest left, heights scaled to the longest build. A 2px gap
 * separates neighbours; a zero-length build still gets a visible 2px stub.
 */
export function durationBars(
  points: readonly PlatformTrendPointView[],
  width: number,
  height: number,
): { bars: DurationBar[]; maxMs: number } {
  const maxMs = Math.max(1, ...points.map((p) => p.durationMs));
  const slot = points.length ? width / points.length : width;
  const barWidth = Math.max(2, Math.min(18, slot - 2));
  const bars = points.map((point, index) => {
    const barHeight = Math.max(2, Math.round((point.durationMs / maxMs) * height));
    const stage = point.failedStage ? ` · étape ${point.failedStage}` : "";
    return {
      number: point.number,
      x: Math.round(index * slot + (slot - barWidth) / 2),
      y: height - barHeight,
      width: Math.round(barWidth),
      height: barHeight,
      tone: trendTone(point.result),
      label: `#${point.number} · ${trendLabel[point.result]} · ${formatDuration(point.durationMs)}${stage}`,
    };
  });
  return { bars, maxMs };
}

export const stageLabel: Record<PlatformBuildStageView["status"], string> = {
  SUCCESS: "Réussie",
  FAILED: "Échec",
  UNSTABLE: "Instable",
  ABORTED: "Interrompue",
  IN_PROGRESS: "En cours",
  PAUSED_PENDING_INPUT: "En attente d’une saisie",
  NOT_EXECUTED: "Non exécutée",
};
export function stageTone(status: PlatformBuildStageView["status"]): TrendTone {
  if (status === "SUCCESS") return "ok";
  if (status === "FAILED") return "danger";
  if (status === "UNSTABLE" || status === "IN_PROGRESS" || status === "PAUSED_PENDING_INPUT")
    return "attention";
  return "neutral";
}

/** One-line summary of a build's JUnit results. */
export function testsSummary(tests: PlatformBuildTestsView): string {
  if (tests.state === "none") return "Aucun rapport de tests publié par ce build.";
  if (tests.state === "unavailable") return "Résultats des tests indisponibles.";
  const parts = [`${tests.passed} réussi${tests.passed > 1 ? "s" : ""}`];
  parts.push(`${tests.failed} en échec`);
  if (tests.skipped) parts.push(`${tests.skipped} ignoré${tests.skipped > 1 ? "s" : ""}`);
  return parts.join(" · ");
}

/** Stable keys for stages, which have no id and may repeat a name (parallel branches). */
export function keyedStages(stages: readonly PlatformBuildStageView[]) {
  const seen = new Map<string, number>();
  return stages.map((stage) => {
    const occurrence = (seen.get(stage.name) ?? 0) + 1;
    seen.set(stage.name, occurrence);
    return { key: `${stage.name}#${occurrence}`, stage };
  });
}
