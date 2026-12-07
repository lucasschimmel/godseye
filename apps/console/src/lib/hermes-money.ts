/** Cost micros ($1 = 1,000,000) as entered and displayed by the watch screens. */
export const MICROS_PER_DOLLAR = 1_000_000;

export function formatMicros(micros: number): string {
  return new Intl.NumberFormat("fr-FR", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: micros > 0 && micros < 10_000 ? 4 : 2,
  }).format(micros / MICROS_PER_DOLLAR);
}

/** Dollars typed by the owner ("1,50", "2.5", "0") to micros; null when invalid or above `max`. */
export function parseDollars(text: string, max: number): number | null {
  const normalized = text.trim().replace(/\s/g, "").replace(",", ".");
  if (!/^\d+(\.\d{1,4})?$/.test(normalized)) return null;
  const micros = Math.round(Number(normalized) * MICROS_PER_DOLLAR);
  return micros <= max ? micros : null;
}

/** Micros to the editable dollar text ("1,5"). */
export function dollarsText(micros: number): string {
  return String(micros / MICROS_PER_DOLLAR).replace(".", ",");
}

/** Share of the monthly budget spent over the rolling 30 days, with a tone for the meter. */
export function budgetUse(spent: number, monthly: number) {
  if (monthly <= 0)
    return { ratio: spent > 0 ? 1 : 0, tone: spent > 0 ? "danger" : "muted" } as const;
  const ratio = Math.min(1, spent / monthly);
  return { ratio, tone: ratio >= 1 ? "danger" : ratio >= 0.8 ? "warn" : "ok" } as const;
}
