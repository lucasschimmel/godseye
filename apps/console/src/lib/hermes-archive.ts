import type { CveDossierView } from "@godseye/contracts";

export type TimelineEntry =
  | { kind: "source"; at: string; item: CveDossierView["sources"][number] }
  | { kind: "analysis"; at: string; item: CveDossierView["analyses"][number] };

/** Sources and analyses of a dossier, newest first (ties keep analyses before sources). */
export function dossierTimeline(
  dossier: Pick<CveDossierView, "sources" | "analyses">,
): TimelineEntry[] {
  const entries: TimelineEntry[] = [
    ...dossier.analyses.map((item) => ({ kind: "analysis" as const, at: item.createdAt, item })),
    ...dossier.sources.map((item) => ({ kind: "source" as const, at: item.fetchedAt, item })),
  ];
  return entries.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
}

/** Only http(s) links are rendered as anchors; anything else is shown as text. */
export function safeExternalUrl(value: string | null): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url.toString() : null;
  } catch {
    return null;
  }
}
