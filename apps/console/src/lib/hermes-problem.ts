import { ApiError } from "./api";

const PROBLEMS: Record<string, string> = {
  REVISION_CONFLICT: "L’élément a changé entre-temps. Actualisez avant de réessayer.",
  NOT_FOUND: "Cet élément est introuvable ou a été retiré.",
  AGENTS_PAUSED: "Les agents sont en pause : reprenez-les avant de lancer une exécution.",
  PAUSED: "Les agents sont en pause : reprenez-les avant de lancer une exécution.",
  WATCH_LIMIT: "La limite de veilles est atteinte.",
  WATCH_BUSY: "Une exécution de cette veille est déjà en cours.",
  BUDGET_EXHAUSTED: "Le budget mensuel de cette veille est épuisé.",
  INVALID_CRON: "L’expression cron n’est pas un calendrier UTC valide.",
  INVALID_WAIVER: "Choisissez une échéance dans les 180 prochains jours et un motif.",
  SOURCE_BLOCKED: "Une source est refusée par la politique de sortie.",
};
/** Contextual French text for a refused call; unknown codes keep the generic message. */
export function hermesProblem(error: unknown): string {
  if (error instanceof ApiError) return PROBLEMS[error.code] ?? error.message;
  return error instanceof Error ? error.message : "L’action n’a pas été confirmée.";
}
