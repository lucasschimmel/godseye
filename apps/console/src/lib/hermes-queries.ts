import type {
  CveDossierView,
  FindingPriority,
  SecurityFindingView,
  SecurityOverviewView,
  WatchOverviewView,
  WatchRun,
} from "@godseye/contracts";
import { queryOptions } from "@tanstack/react-query";
import { api } from "./api";

/** Polling: 3 s while a watch runs, slower when idle. */
export const FAST_REFRESH_MS = 3_000;
export const IDLE_REFRESH_MS = 30_000;
const browser = typeof window !== "undefined";

export function watchesBusy(data: WatchOverviewView | undefined): boolean {
  if (!data) return false;
  return (
    data.running.length > 0 ||
    data.watches.some(
      (watch) => watch.lastRun?.state === "running" || watch.lastRun?.state === "queued",
    )
  );
}

export const watchesQuery = queryOptions({
  queryKey: ["watches"],
  queryFn: () => api<WatchOverviewView>("/watches"),
  enabled: browser,
  retry: 1,
  refetchInterval: (query) => (watchesBusy(query.state.data) ? FAST_REFRESH_MS : IDLE_REFRESH_MS),
});

export const securityQuery = queryOptions({
  queryKey: ["security"],
  queryFn: () => api<SecurityOverviewView>("/security"),
  enabled: browser,
  retry: 1,
  refetchInterval: IDLE_REFRESH_MS,
});

export function findingQueryOptions(id: string) {
  return queryOptions({
    queryKey: ["security-finding", id],
    queryFn: () => api<SecurityFindingView>(`/security/findings/${encodeURIComponent(id)}`),
    enabled: browser,
    retry: 1,
  });
}

export function dossierQueryOptions(cveId: string) {
  return queryOptions({
    queryKey: ["security-dossier", cveId],
    queryFn: () => api<CveDossierView>(`/security/dossiers/${encodeURIComponent(cveId)}`),
    enabled: browser,
    retry: 1,
    refetchInterval: IDLE_REFRESH_MS,
  });
}

export type RunPage = { runs: WatchRun[]; nextCursor: string | null };
export type FindingPageView = { findings: SecurityFindingView[]; nextCursor: string | null };
export type DossierPageView = {
  dossiers: {
    cveId: string;
    title: string;
    severity: CveDossierView["severity"];
    affectsUs: CveDossierView["affectsUs"];
    openFindings: number;
    updatedAt: string;
    kev: boolean;
    bulletins: number;
  }[];
  nextCursor: string | null;
};

export const PRIORITY_ORDER: readonly FindingPriority[] = ["P1", "P2", "P3", "P4"];
