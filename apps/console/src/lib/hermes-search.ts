/**
 * Search parameters of the Hermès workspace (`/hermes?vue=…`). Everything is optional and
 * validated; anything unexpected is dropped rather than trusted.
 */
export const HERMES_GROUNDINGS = ["none", "security", "platform"] as const;
export type HermesGrounding = (typeof HERMES_GROUNDINGS)[number];
export const PREFILL_MAX = 2_000;

export interface HermesSearch<View extends string> {
  vue?: View;
  /** Message seeded into the chat composer (conversations view). */
  prefill?: string;
  grounding?: HermesGrounding;
  /** Finding shown in the security view. */
  finding?: string;
  /** CVE dossier shown in the archive view. */
  cve?: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CVE = /^CVE-\d{4}-\d{4,7}$/;

export function parseHermesSearch<View extends string>(
  search: Record<string, unknown>,
  views: Readonly<Record<View, string>>,
): HermesSearch<View> {
  const text = (key: string) => (typeof search[key] === "string" ? (search[key] as string) : "");
  const vue = text("vue");
  const prefill = text("prefill").trim().slice(0, PREFILL_MAX);
  const grounding = text("grounding");
  const finding = text("finding");
  const cve = text("cve").toUpperCase();
  return {
    vue: Object.hasOwn(views, vue) ? (vue as View) : undefined,
    prefill: prefill || undefined,
    grounding: (HERMES_GROUNDINGS as readonly string[]).includes(grounding)
      ? (grounding as HermesGrounding)
      : undefined,
    finding: UUID.test(finding) ? finding.toLowerCase() : undefined,
    cve: CVE.test(cve) ? cve : undefined,
  };
}
