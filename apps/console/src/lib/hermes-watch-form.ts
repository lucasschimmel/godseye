import { WATCH_LIMITS } from "@godseye/contracts";
import { dollarsText, parseDollars } from "./hermes-money";
import {
  isCronShape,
  SCHEDULE_PRESETS,
  type SchedulePresetId,
  schedulePreset,
} from "./hermes-schedule";

/** Form state shared by the watch creation and edit forms, and its conversion to API bodies. */
export interface ScheduleState {
  preset: SchedulePresetId;
  cron: string;
}
export interface BudgetState {
  perRun: string;
  monthly: string;
}
export type MinimumPriority = "P1" | "P2" | "P3" | "P4" | "";
export interface NotifyState {
  onDelta: boolean;
  minimumPriority: MinimumPriority;
}

export function scheduleState(cron: string | null): ScheduleState {
  return { preset: cron ? schedulePreset(cron) : "daily", cron: cron ?? "" };
}
export function scheduleCron(state: ScheduleState): string {
  return state.preset === "custom"
    ? state.cron.trim().replace(/\s+/g, " ")
    : (SCHEDULE_PRESETS.find((preset) => preset.id === state.preset)?.cron ?? "");
}
export function budgetState(perRunMicros: number, monthlyMicros: number): BudgetState {
  return { perRun: dollarsText(perRunMicros), monthly: dollarsText(monthlyMicros) };
}

/** Sources typed one per line; only https URLs are accepted by the API. */
export function parseSources(text: string) {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const invalid = lines.filter((line) => !/^https:\/\/[^\s/]+[^\s]*$/.test(line));
  return { sources: lines.filter((line) => !invalid.includes(line)), invalid };
}

export type Checked<T> = { ok: true; value: T } | { ok: false; error: string };

export function checkSchedule(state: ScheduleState): Checked<string> {
  const cron = scheduleCron(state);
  return isCronShape(cron)
    ? { ok: true, value: cron }
    : { ok: false, error: "Le calendrier doit compter cinq champs cron (UTC)." };
}

export function checkBudget(
  state: BudgetState,
): Checked<{ perRunMicros: number; monthlyMicros: number }> {
  const perRunMicros = parseDollars(state.perRun, WATCH_LIMITS.maxRunMicros);
  const monthlyMicros = parseDollars(state.monthly, WATCH_LIMITS.maxMonthlyMicros);
  if (perRunMicros === null)
    return { ok: false, error: "Plafond par exécution : un montant entre 0 et 2 $." };
  if (monthlyMicros === null)
    return { ok: false, error: "Budget sur 30 jours : un montant entre 0 et 50 $." };
  if (perRunMicros > monthlyMicros)
    return { ok: false, error: "Le plafond par exécution dépasse le budget sur 30 jours." };
  return { ok: true, value: { perRunMicros, monthlyMicros } };
}

export function notifyBody(state: NotifyState) {
  return { onDelta: state.onDelta, minimumPriority: state.minimumPriority || null };
}

export interface CustomWatchDraft {
  name: string;
  objective: string;
  sources: string;
  outputFormat: "digest" | "table" | "bullets";
  schedule: ScheduleState;
  profileId: string;
  budget: BudgetState;
  notify: NotifyState;
}

/** Quick-start templates for owner research watches. */
export const WATCH_TEMPLATES = {
  competitive: {
    label: "Veille concurrentielle",
    name: "Veille concurrentielle",
    objective:
      "Suivre les annonces, tarifs et nouvelles fonctionnalités des concurrents listés. Signaler uniquement ce qui change depuis la dernière exécution, avec le lien de la source.",
    outputFormat: "table",
    preset: "weekly",
  },
  technology: {
    label: "Veille technologique",
    name: "Veille technologique",
    objective:
      "Repérer les nouvelles versions, dépréciations et changements incompatibles des technologies de la plateforme. Résumer l’impact pour nos projets.",
    outputFormat: "bullets",
    preset: "weekly",
  },
  regulatory: {
    label: "Veille réglementaire",
    name: "Veille réglementaire",
    objective:
      "Suivre les textes et recommandations (CNIL, ANSSI, Union européenne) qui concernent l’hébergement et les données personnelles. Résumer les obligations nouvelles et leurs échéances.",
    outputFormat: "digest",
    preset: "weekly",
  },
} as const satisfies Record<
  string,
  {
    label: string;
    name: string;
    objective: string;
    outputFormat: CustomWatchDraft["outputFormat"];
    preset: SchedulePresetId;
  }
>;
export type WatchTemplateId = keyof typeof WATCH_TEMPLATES;

export function emptyDraft(): CustomWatchDraft {
  return {
    name: "",
    objective: "",
    sources: "",
    outputFormat: "digest",
    schedule: { preset: "weekly", cron: "" },
    profileId: "",
    budget: { perRun: "0,5", monthly: "5" },
    notify: { onDelta: true, minimumPriority: "" },
  };
}

export function applyTemplate(draft: CustomWatchDraft, id: WatchTemplateId): CustomWatchDraft {
  const template = WATCH_TEMPLATES[id];
  return {
    ...draft,
    name: template.name,
    objective: template.objective,
    outputFormat: template.outputFormat,
    schedule: { preset: template.preset, cron: "" },
  };
}

/** Validates the creation form and returns the POST /watches body. */
export function createWatchBody(
  draft: CustomWatchDraft,
  projectId: string | null,
): Checked<unknown> {
  if (!draft.name.trim()) return { ok: false, error: "Donnez un nom à la veille." };
  if (!draft.objective.trim()) return { ok: false, error: "Décrivez l’objectif de la veille." };
  if (!draft.profileId) return { ok: false, error: "Choisissez le profil Hermès qui l’exécute." };
  const { sources, invalid } = parseSources(draft.sources);
  if (invalid.length)
    return {
      ok: false,
      error: `Sources refusées (https uniquement) : ${invalid.slice(0, 3).join(", ")}`,
    };
  if (sources.length > WATCH_LIMITS.customSources)
    return { ok: false, error: `Au plus ${WATCH_LIMITS.customSources} sources.` };
  const schedule = checkSchedule(draft.schedule);
  if (!schedule.ok) return schedule;
  const budget = checkBudget(draft.budget);
  if (!budget.ok) return budget;
  return {
    ok: true,
    value: {
      name: draft.name.trim().slice(0, 80),
      schedule: schedule.value,
      projectId,
      profileId: draft.profileId,
      config: { objective: draft.objective.trim(), sources, outputFormat: draft.outputFormat },
      budget: budget.value,
      notify: notifyBody(draft.notify),
    },
  };
}
