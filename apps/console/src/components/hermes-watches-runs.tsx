import type { Watch } from "@godseye/contracts";
import { useInfiniteQuery } from "@tanstack/react-query";
import { X } from "lucide-react";
import { useEffect, useId } from "react";
import { api, timestamp } from "@/lib/api";
import { WATCH_ERROR_LABELS, WATCH_TRIGGER_LABELS } from "@/lib/hermes-labels";
import { formatMicros } from "@/lib/hermes-money";
import { FAST_REFRESH_MS, IDLE_REFRESH_MS, type RunPage } from "@/lib/hermes-queries";
import { RunDelta, RunState } from "./hermes-watches-card";
import { EmptyState, Failure, Loading } from "./shared";
import { Button } from "./ui/button";

/** Paged run history of one watch, in a side drawer (bottom sheet on phones). */
export function HermesWatchRuns({ watch, close }: { watch: Watch; close: () => void }) {
  const title = useId();
  const runs = useInfiniteQuery({
    queryKey: ["watch-runs", watch.id],
    queryFn: ({ pageParam }) =>
      api<RunPage>(
        `/watches/${watch.id}/runs${pageParam ? `?cursor=${encodeURIComponent(pageParam)}` : ""}`,
      ),
    initialPageParam: "",
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    refetchInterval: (query) =>
      query.state.data?.pages[0]?.runs.some(
        (run) => run.state === "running" || run.state === "queued",
      )
        ? FAST_REFRESH_MS
        : IDLE_REFRESH_MS,
  });
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") close();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [close]);
  const all = runs.data?.pages.flatMap((page) => page.runs) ?? [];
  return (
    <div className="hp-overlay hp-drawer-overlay">
      <button
        type="button"
        className="hp-backdrop"
        aria-label="Fermer l’historique"
        onClick={close}
      />
      <aside className="hp-drawer" role="dialog" aria-modal="true" aria-labelledby={title}>
        <header className="hp-drawer-head">
          <h2 id={title}>Historique · {watch.name}</h2>
          <Button variant="ghost" size="icon" aria-label="Fermer" onClick={close}>
            <X />
          </Button>
        </header>
        {runs.isPending ? (
          <Loading />
        ) : runs.isError && !all.length ? (
          <Failure error={runs.error} retry={() => void runs.refetch()} />
        ) : !all.length ? (
          <EmptyState
            title="Aucune exécution"
            description="Lancez la veille ou attendez son calendrier."
          />
        ) : (
          <ol className="hp-runs">
            {all.map((run) => (
              <li key={run.id} className="hp-run">
                <div className="hp-run-top">
                  <RunState run={run} />
                  <span className="chip">{WATCH_TRIGGER_LABELS[run.trigger]}</span>
                  <RunDelta run={run} />
                  <time className="faint small" dateTime={run.queuedAt}>
                    {timestamp(run.queuedAt)}
                  </time>
                </div>
                {run.error && <p className="agents-problem">{WATCH_ERROR_LABELS[run.error]}</p>}
                {run.summary && <p className="hp-text">{run.summary}</p>}
                {run.delta && run.delta.items.length > 0 && (
                  <ul className="hp-delta-items">
                    {run.delta.items.map((item, index) => (
                      // Items are plain strings without identity; their order is stable per run.
                      // biome-ignore lint/suspicious/noArrayIndexKey: see above
                      <li key={index}>{item}</li>
                    ))}
                  </ul>
                )}
                <p className="faint small">
                  {run.costMicros !== null
                    ? `Coût ${formatMicros(run.costMicros)}`
                    : "Coût non mesuré"}
                  {run.notified ? " · notification envoyée" : ""}
                </p>
              </li>
            ))}
          </ol>
        )}
        {runs.hasNextPage && (
          <Button
            variant="outline"
            disabled={runs.isFetchingNextPage}
            onClick={() => void runs.fetchNextPage()}
          >
            {runs.isFetchingNextPage ? "Chargement…" : "Exécutions plus anciennes"}
          </Button>
        )}
      </aside>
    </div>
  );
}
