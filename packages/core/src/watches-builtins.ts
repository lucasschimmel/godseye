import { createHash } from "node:crypto";
import type { WatchKind } from "@godseye/contracts";
import { schema } from "@godseye/store";
import { nextCronFire } from "./jobs-cron.js";
import type { WatchState } from "./watches-state.js";

interface Builtin {
  key: string;
  kind: WatchKind;
  executor: "deterministic" | "hermes";
  name: string;
  description: string;
  schedule: string;
  enabled: boolean;
  minimumPriority: "P1" | "P2" | "P3" | "P4" | null;
}
/** Hermes budget defaults: 0.05 USD per run, 2 USD per rolling 30 days. */
export const HERMES_BUDGET = { perRunMicros: 50_000, monthlyMicros: 2_000_000 } as const;

export const BUILTIN_WATCHES: readonly Builtin[] = [
  {
    key: "advisory-sync",
    kind: "advisory-sync",
    executor: "deterministic",
    name: "Synchronisation des avis de sécurité",
    description:
      "Rafraîchit les avis OSV de chaque composant inventorié et recalcule les vulnérabilités.",
    schedule: "0 * * * *",
    enabled: true,
    minimumPriority: "P1",
  },
  {
    key: "cert-fr-bulletins",
    kind: "cert-fr-bulletins",
    executor: "deterministic",
    name: "Bulletins CERT-FR",
    description: "Récupère les derniers avis et alertes du CERT-FR et les rattache aux CVE.",
    schedule: "15 */2 * * *",
    enabled: true,
    minimumPriority: "P1",
  },
  {
    key: "inventory-refresh",
    kind: "inventory-refresh",
    executor: "deterministic",
    name: "Inventaire des dépendances",
    description: "Relève les composants des images, dépôts et services de la plateforme.",
    schedule: "30 2 * * *",
    enabled: true,
    minimumPriority: null,
  },
  {
    key: "vulnerability-match",
    kind: "vulnerability-match",
    executor: "deterministic",
    name: "Croisement CVE / inventaire",
    description:
      "Met à jour les signaux d'exploitation (KEV, EPSS) puis croise les avis avec l'inventaire.",
    schedule: "45 * * * *",
    enabled: true,
    minimumPriority: "P1",
  },
  {
    key: "cve-triage",
    kind: "cve-triage",
    executor: "hermes",
    name: "Analyse des CVE par Hermès",
    description:
      "Hermès rédige une analyse en français des nouvelles vulnérabilités P1/P2 (désactivée sans profil).",
    schedule: "0 7 * * *",
    enabled: false,
    minimumPriority: null,
  },
  {
    key: "dependency-freshness",
    kind: "dependency-freshness",
    executor: "hermes",
    name: "Fraîcheur des dépendances",
    description: "Synthèse hebdomadaire des dépendances obsolètes ou en fin de vie.",
    schedule: "0 6 * * 1",
    enabled: false,
    minimumPriority: null,
  },
  {
    key: "platform-releases",
    kind: "platform-releases",
    executor: "hermes",
    name: "Nouvelles versions des composants",
    description:
      "Synthèse hebdomadaire des versions des composants de la plateforme (Bun, PostgreSQL, Caddy…).",
    schedule: "0 6 * * 1",
    enabled: false,
    minimumPriority: null,
  },
];

/** Stable id per built-in key so concurrent seeders converge on the same row. */
function builtinId(key: string) {
  const hex = createHash("sha256").update(`watch:builtin:${key}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** Idempotently inserts the built-in watches; existing rows (owner edits) are never touched. */
export async function seedBuiltins(state: WatchState) {
  const now = state.now();
  const rows = BUILTIN_WATCHES.map((b) => ({
    id: builtinId(b.key),
    key: b.key,
    kind: b.kind,
    executor: b.executor,
    builtin: true,
    name: b.name,
    description: b.description,
    enabled: b.enabled,
    schedule: b.schedule,
    projectId: null,
    profileId: null,
    config: null,
    perRunMicros: b.executor === "hermes" ? HERMES_BUDGET.perRunMicros : 0,
    monthlyMicros: b.executor === "hermes" ? HERMES_BUDGET.monthlyMicros : 0,
    notify: { onDelta: true, minimumPriority: b.minimumPriority },
    state: {},
    nextRunAt: b.enabled ? nextCronFire(b.schedule, now) : null,
    revision: 1,
    createdAt: now,
    updatedAt: now,
  }));
  await state.store.db.insert(schema.watchDefinitions).values(rows).onConflictDoNothing();
}
