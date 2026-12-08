import type { SecurityFindingView } from "@godseye/contracts";
import { useInfiniteQuery } from "@tanstack/react-query";
import { api } from "@/lib/api";
import {
  ASSET_KIND_LABELS,
  EXPOSURE_LABELS,
  FINDING_STATUS_LABELS,
  reasonLabel,
} from "@/lib/hermes-labels";
import { type FindingPageView, IDLE_REFRESH_MS } from "@/lib/hermes-queries";
import {
  epssLabel,
  type FindingFilters,
  findingAge,
  findingQuery,
  matchesClientFilters,
} from "@/lib/hermes-security";
import { EmptyState, Failure, Loading } from "./shared";
import { Button } from "./ui/button";

export function HermesFindings({
  filters,
  select,
}: {
  filters: FindingFilters;
  select: (id: string) => void;
}) {
  const query = findingQuery(filters);
  const findings = useInfiniteQuery({
    queryKey: ["security-findings", query],
    queryFn: ({ pageParam }) =>
      api<FindingPageView>(`/security/findings${findingQuery(filters, pageParam || undefined)}`),
    initialPageParam: "",
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    refetchInterval: IDLE_REFRESH_MS,
  });
  if (findings.isPending) return <Loading />;
  if (findings.isError && !findings.data)
    return <Failure error={findings.error} retry={() => void findings.refetch()} />;
  const rows = (findings.data?.pages.flatMap((page) => page.findings) ?? []).filter((finding) =>
    matchesClientFilters(finding, filters),
  );
  return (
    <div className="hp-findings">
      {!rows.length ? (
        <EmptyState
          title="Aucune vulnérabilité"
          description="Aucun résultat ne correspond à ces filtres. Les inventaires et les sources d’avis sont rapprochés à chaque synchronisation."
        />
      ) : (
        <ul className="hp-list">
          {rows.map((finding) => (
            <li key={finding.id}>
              <FindingCard finding={finding} open={() => select(finding.id)} />
            </li>
          ))}
        </ul>
      )}
      {findings.hasNextPage && (
        <Button
          variant="outline"
          disabled={findings.isFetchingNextPage}
          onClick={() => void findings.fetchNextPage()}
        >
          {findings.isFetchingNextPage ? "Chargement…" : "Afficher plus"}
        </Button>
      )}
    </div>
  );
}

export function FindingSignals({ finding }: { finding: SecurityFindingView }) {
  const { kev, epss } = finding.signals;
  return (
    <>
      <span className={`hp-priority hp-${finding.priority.toLowerCase()}`}>{finding.priority}</span>
      {kev && (
        <span className="hp-badge hp-kev">{kev.ransomware ? "KEV · rançongiciel" : "KEV"}</span>
      )}
      {epss && <span className="hp-badge">EPSS {epssLabel(epss.score)}</span>}
      <span className="tag">{FINDING_STATUS_LABELS[finding.status]}</span>
    </>
  );
}

function FindingCard({ finding, open }: { finding: SecurityFindingView; open: () => void }) {
  const cves = finding.cveIds.filter((id) => id !== finding.advisoryId);
  return (
    <button type="button" className="hp-finding card" onClick={open}>
      <span className="hp-chips">
        <FindingSignals finding={finding} />
      </span>
      <strong className="mono hp-wrap">
        {finding.advisoryId}
        {cves.length ? ` · ${cves.join(", ")}` : ""}
      </strong>
      <span className="mono hp-wrap">
        {finding.component.name}@{finding.component.version} →{" "}
        {finding.fixedIn ?? "aucun correctif publié"}
      </span>
      <span className="dim hp-wrap">
        {ASSET_KIND_LABELS[finding.asset.kind]} {finding.asset.label} ·{" "}
        {EXPOSURE_LABELS[finding.asset.exposure]}
      </span>
      {finding.reasons.length > 0 && (
        <span className="faint small hp-wrap">{finding.reasons.map(reasonLabel).join(" · ")}</span>
      )}
      <span className="faint small">Détectée {findingAge(finding.firstSeenAt)}</span>
    </button>
  );
}
