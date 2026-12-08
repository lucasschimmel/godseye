import { useInfiniteQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { api, timestamp } from "@/lib/api";
import { AFFECTS_US_LABELS, SEVERITY_LABELS } from "@/lib/hermes-labels";
import { hermesProblem } from "@/lib/hermes-problem";
import { type DossierPageView, IDLE_REFRESH_MS } from "@/lib/hermes-queries";
import { normalizeCveId } from "@/lib/hermes-security";
import type { AgentPost } from "./agents-labels";
import { HermesDossier } from "./hermes-archive-detail";
import { EmptyState, Failure, Loading, SectionTitle } from "./shared";
import { Button } from "./ui/button";

type AffectsFilter = "" | "yes" | "no" | "unknown";

/** Archive CVE: searchable dossiers kept after findings close, and on-demand archiving. */
export function HermesArchive({
  post,
  disabled,
  initialCve,
}: {
  post: AgentPost;
  disabled: boolean;
  initialCve?: string;
}) {
  const [selected, setSelected] = useState(initialCve ?? "");
  const [search, setSearch] = useState("");
  const [affects, setAffects] = useState<AffectsFilter>("");
  const [query, setQuery] = useState("");
  useEffect(() => {
    const timer = setTimeout(() => setQuery(search.trim()), 300);
    return () => clearTimeout(timer);
  }, [search]);
  if (selected)
    return (
      <HermesDossier
        cveId={selected}
        post={post}
        disabled={disabled}
        back={() => setSelected("")}
      />
    );
  return (
    <section className="hp-view" aria-label="Archive CVE">
      <header className="hp-view-head">
        <SectionTitle>Archive CVE</SectionTitle>
      </header>
      <ArchiveForm post={post} disabled={disabled} opened={setSelected} />
      <div className="hp-filters">
        <label className="hp-field hp-grow">
          Rechercher
          <input
            type="search"
            value={search}
            maxLength={120}
            placeholder="CVE, produit, titre…"
            onChange={(event) => setSearch(event.target.value)}
          />
        </label>
        <label className="hp-field">
          Nous concerne
          <select value={affects} onChange={(e) => setAffects(e.target.value as AffectsFilter)}>
            <option value="">Tous</option>
            <option value="yes">Oui</option>
            <option value="no">Non</option>
            <option value="unknown">Inconnu</option>
          </select>
        </label>
      </div>
      <DossierList q={query} affects={affects} open={setSelected} />
    </section>
  );
}

function ArchiveForm({
  post,
  disabled,
  opened,
}: {
  post: AgentPost;
  disabled: boolean;
  opened: (cveId: string) => void;
}) {
  const [value, setValue] = useState("");
  const [problem, setProblem] = useState("");
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    setProblem("");
    const cveId = normalizeCveId(value);
    if (!cveId) return setProblem("Format attendu : CVE-AAAA-NNNN.");
    setBusy(true);
    try {
      await post("/security/dossiers", { cveId });
      setValue("");
      opened(cveId);
    } catch (error) {
      setProblem(hermesProblem(error));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form
      className="hp-inline-form"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <label className="hp-field hp-grow">
        Archiver une CVE
        <input
          className="mono"
          value={value}
          placeholder="CVE-2024-3094"
          autoCapitalize="characters"
          spellCheck={false}
          onChange={(event) => setValue(event.target.value)}
        />
      </label>
      <Button type="submit" disabled={disabled || busy || !value.trim()}>
        {busy ? "Archivage…" : "Archiver"}
      </Button>
      {problem && (
        <p className="agents-problem hp-full" role="alert">
          {problem}
        </p>
      )}
    </form>
  );
}

function DossierList({
  q,
  affects,
  open,
}: {
  q: string;
  affects: AffectsFilter;
  open: (cveId: string) => void;
}) {
  const parameters = new URLSearchParams();
  if (q) parameters.set("q", q);
  if (affects) parameters.set("affectsUs", affects);
  const base = parameters.toString();
  const dossiers = useInfiniteQuery({
    queryKey: ["security-dossiers", base],
    queryFn: ({ pageParam }) => {
      const page = new URLSearchParams(base);
      if (pageParam) page.set("cursor", pageParam);
      const text = page.toString();
      return api<DossierPageView>(`/security/dossiers${text ? `?${text}` : ""}`);
    },
    initialPageParam: "",
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    refetchInterval: IDLE_REFRESH_MS,
  });
  if (dossiers.isPending) return <Loading />;
  if (dossiers.isError && !dossiers.data)
    return <Failure error={dossiers.error} retry={() => void dossiers.refetch()} />;
  const rows = dossiers.data?.pages.flatMap((page) => page.dossiers) ?? [];
  if (!rows.length)
    return (
      <EmptyState
        title="Aucun dossier"
        description={
          q || affects
            ? "Aucun dossier ne correspond à cette recherche."
            : "Archivez une CVE pour conserver ses sources, bulletins et analyses."
        }
      />
    );
  return (
    <>
      <ul className="hp-list">
        {rows.map((row) => (
          <li key={row.cveId}>
            <button type="button" className="hp-finding card" onClick={() => open(row.cveId)}>
              <span className="hp-chips">
                <strong className="mono">{row.cveId}</strong>
                <span className="tag">{SEVERITY_LABELS[row.severity.level]}</span>
                {row.kev && <span className="hp-badge hp-kev">KEV</span>}
                <span className={`hp-badge hp-affects-${row.affectsUs}`}>
                  Nous concerne : {AFFECTS_US_LABELS[row.affectsUs]}
                </span>
              </span>
              <span className="hp-wrap">{row.title || "Titre non publié"}</span>
              <span className="faint small">
                {row.bulletins} bulletin(s) · {row.openFindings} ouverte(s) · mis à jour{" "}
                {timestamp(row.updatedAt)}
              </span>
            </button>
          </li>
        ))}
      </ul>
      {dossiers.hasNextPage && (
        <Button
          variant="outline"
          disabled={dossiers.isFetchingNextPage}
          onClick={() => void dossiers.fetchNextPage()}
        >
          {dossiers.isFetchingNextPage ? "Chargement…" : "Afficher plus"}
        </Button>
      )}
    </>
  );
}
