/**
 * Watch schedules: five-field UTC cron expressions rendered in plain French, and the presets
 * offered by the watch forms. Unknown shapes fall back to the raw expression, never a guess.
 */

export const SCHEDULE_PRESETS = [
  { id: "hourly", label: "Toutes les heures", cron: "0 * * * *" },
  { id: "six-hours", label: "Toutes les 6 heures", cron: "0 */6 * * *" },
  { id: "daily", label: "Chaque jour à 07:00 UTC", cron: "0 7 * * *" },
  { id: "weekdays", label: "Du lundi au vendredi à 07:00 UTC", cron: "0 7 * * 1-5" },
  { id: "weekly", label: "Chaque lundi à 07:00 UTC", cron: "0 7 * * 1" },
  { id: "monthly", label: "Le 1er de chaque mois à 07:00 UTC", cron: "0 7 1 * *" },
] as const;
export type SchedulePresetId = (typeof SCHEDULE_PRESETS)[number]["id"] | "custom";

const DAYS = ["dimanche", "lundi", "mardi", "mercredi", "jeudi", "vendredi", "samedi", "dimanche"];
const NUMBER = /^\d{1,2}$/;
const STEP = /^\*\/(\d{1,2})$/;

const pad = (value: string) => value.padStart(2, "0");
const clock = (minute: string, hour: string) => `${pad(hour)}:${pad(minute)} UTC`;

/** Whether the text has the five whitespace-separated fields the API accepts. */
export function isCronShape(value: string): boolean {
  return /^(\S+\s+){4}\S+$/.test(value.trim());
}

/** The preset matching a stored expression, or "custom". */
export function schedulePreset(cron: string | null): SchedulePresetId {
  const value = cron?.trim().replace(/\s+/g, " ");
  return SCHEDULE_PRESETS.find((preset) => preset.cron === value)?.id ?? "custom";
}

function dayLabel(field: string): string | null {
  if (field === "1-5") return "du lundi au vendredi";
  if (field === "0,6" || field === "6,0") return "le week-end";
  if (/^[0-7]$/.test(field)) return `chaque ${DAYS[Number(field)]}`;
  if (/^[0-7](,[0-7])+$/.test(field))
    return `le ${field
      .split(",")
      .map((day) => DAYS[Number(day)])
      .join(", ")}`;
  return null;
}

function minuteLabel(minute: string, hour: string, rest: string): string | null {
  if (rest !== "* * *") return null;
  if (minute === "*" && hour === "*") return "chaque minute";
  const minuteStep = STEP.exec(minute);
  if (minuteStep && hour === "*") return `toutes les ${Number(minuteStep[1])} minutes`;
  if (!NUMBER.test(minute)) return null;
  if (hour === "*")
    return minute === "0" ? "toutes les heures" : `toutes les heures à :${pad(minute)}`;
  const hourStep = STEP.exec(hour);
  if (hourStep) return `toutes les ${Number(hourStep[1])} heures`;
  return null;
}

/** "toutes les heures", "chaque lundi à 07:00 UTC", … or the raw expression. */
export function cronLabel(cron: string | null): string {
  if (!cron) return "Manuelle ou sur événement";
  const fields = cron.trim().split(/\s+/);
  if (fields.length !== 5) return `Calendrier « ${cron.trim()} »`;
  const [minute = "", hour = "", dayOfMonth = "", month = "", dayOfWeek = ""] = fields;
  const frequent = minuteLabel(minute, hour, `${dayOfMonth} ${month} ${dayOfWeek}`);
  if (frequent) return capitalize(frequent);
  if (!NUMBER.test(minute) || !NUMBER.test(hour) || month !== "*")
    return `Calendrier cron « ${fields.join(" ")} » (UTC)`;
  const at = clock(minute, hour);
  if (dayOfMonth === "*" && dayOfWeek === "*") return `Tous les jours à ${at}`;
  if (dayOfMonth === "*") {
    const days = dayLabel(dayOfWeek);
    if (days) return capitalize(`${days} à ${at}`);
  }
  if (NUMBER.test(dayOfMonth) && dayOfWeek === "*")
    return `Le ${dayOfMonth === "1" ? "1er" : Number(dayOfMonth)} de chaque mois à ${at}`;
  return `Calendrier cron « ${fields.join(" ")} » (UTC)`;
}

function capitalize(value: string) {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

/** "dans 3 h", "il y a 2 j", "à l’instant". */
export function relativeTime(iso: string, now: number = Date.now()): string {
  const delta = Date.parse(iso) - now;
  const minutes = Math.round(Math.abs(delta) / 60_000);
  if (minutes < 1) return "à l’instant";
  const amount =
    minutes < 60
      ? `${minutes} min`
      : minutes < 60 * 48
        ? `${Math.round(minutes / 60)} h`
        : `${Math.round(minutes / 1440)} j`;
  return delta > 0 ? `dans ${amount}` : `il y a ${amount}`;
}
