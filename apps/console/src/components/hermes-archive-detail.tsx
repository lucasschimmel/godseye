import type { CveDossierView } from "@godseye/contracts";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, ExternalLink } from "lucide-react";
import { useState } from "react";
import { api, timestamp } from "@/lib/api";
import { dossierTimeline, safeExternalUrl, type TimelineEntry } from "@/lib/hermes-archive";
import {
  AFFECTS_US_LABELS,
  DOSSIER_AUTHOR_LABELS,
  DOSSIER_SOURCE_LABELS,
  EXPOSURE_LABELS,
  SEVERITY_LABELS,
} from "@/lib/hermes-labels";
import { hermesProblem } from "@/lib/hermes-problem";
import { dossierQueryOptions, type FindingPageView } from "@/lib/hermes-queries";
import { epssLabel } from "@/lib/hermes-security";
import type { AgentPost } from "./agents-labels";
import { EmptyState, Failure, Loading } from "./shared";
import { Button } from "./ui/button";

/** One CVE dossier: summary, signals, affected assets, timeline, bulletins and owner notes. */
export function HermesDossier({
  cveId,
  post,
  disabled,
  back,
}: {
  cveId: string;
  post: AgentPost;
  disabled: boolean;
  back: () => void;
}) {
  const dossier = useQuery(dossierQueryOptions(cveId));
  return (
    <section className="hp-view" aria-label={`Dossier ${cveId}`}>
      <Button variant="ghost" className="hp-back" onClick={back}>
        <ArrowLeft /> Archive CVE
      </Button>
      {dossier.data ? (
        <Dossier dossier={dossier.data} post={post} disabled={disabled} />
      ) : dossier.isError ? (
        <Failure error={dossier.error} retry={() => void dossier.refetch()} />
      ) : (
        <Loading />
      )}
    </section>
  );
}

function Dossier({
  dossier,
  post,
  disabled,
}: {
  dossier: CveDossierView;
  post: AgentPost;
  disabled: boolean;
}) {
  const { kev, epss } = dossier.signals;
  return (
    <>
      <article className="hp-detail card">
        <div className="hp-chips">
          <span className="tag">{SEVERITY_LABELS[dossier.severity.level]}</span>
          {dossier.severity.score !== null && (
            <span className="hp-badge">CVSS {dossier.severity.score}</span>
          )}
          {kev && (
            <span className="hp-badge hp-kev">{kev.ransomware ? "KEV · rançongiciel" : "KEV"}</span>
          )}
          {epss && <span className="hp-badge">EPSS {epssLabel(epss.score)}</span>}
          <span className={`hp-badge hp-affects-${dossier.affectsUs}`}>
            Nous concerne : {AFFECTS_US_LABELS[dossier.affectsUs]}
          </span>
        </div>
        <h2 className="mono">{dossier.cveId}</h2>
        {dossier.title && <p className="hp-wrap">{dossier.title}</p>}
        {dossier.summary && <p className="hp-text dim">{dossier.summary}</p>}
        <dl className="kv compact hp-kv">
          <div>
            <dt>Avis</dt>
            <dd className="mono hp-wrap">{dossier.advisoryIds.join(", ") || "Aucun"}</dd>
          </div>
          <div>
            <dt>Constats</dt>
            <dd>
              {dossier.openFindings} ouvert(s) sur {dossier.totalFindings}
            </dd>
          </div>
          <div>
            <dt>Archivé</dt>
            <dd>
              {timestamp(dossier.firstArchivedAt)} · mis à jour {timestamp(dossier.updatedAt)}
            </dd>
          </div>
        </dl>
      </article>
      <AffectedAssets cveId={dossier.cveId} />
      <section className="card" aria-label="Chronologie">
        <h3>Chronologie</h3>
        <ol className="hp-timeline">
          {dossierTimeline(dossier).map((entry, index) => (
            // Entries have no id; the sorted order is stable for one revision.
            // biome-ignore lint/suspicious/noArrayIndexKey: see above
            <TimelineItem key={`${entry.at}-${index}`} entry={entry} />
          ))}
        </ol>
      </section>
      <Bulletins bulletins={dossier.bulletins} />
      <NoteForm dossier={dossier} post={post} disabled={disabled} />
    </>
  );
}

function ExternalAnchor({ href, children }: { href: string | null; children: string }) {
  const url = safeExternalUrl(href);
  if (!url) return <span>{children}</span>;
  return (
    <a className="link" href={url} target="_blank" rel="noopener noreferrer external">
      {children} <ExternalLink size={12} aria-hidden="true" />
    </a>
  );
}

function TimelineItem({ entry }: { entry: TimelineEntry }) {
  if (entry.kind === "source")
    return (
      <li className="hp-event">
        <div className="hp-run-top">
          <span className="chip">Source</span>
          <ExternalAnchor href={entry.item.url}>
            {DOSSIER_SOURCE_LABELS[entry.item.source]}
          </ExternalAnchor>
          <time className="faint small" dateTime={entry.at}>
            {timestamp(entry.at)}
          </time>
        </div>
        {entry.item.excerpt && <p className="hp-text hp-quote">{entry.item.excerpt}</p>}
      </li>
    );
  return (
    <li className="hp-event">
      <div className="hp-run-top">
        <span className="chip">Analyse · {DOSSIER_AUTHOR_LABELS[entry.item.author]}</span>
        {entry.item.model && <span className="faint small mono">{entry.item.model}</span>}
        <time className="faint small" dateTime={entry.at}>
          {timestamp(entry.at)}
        </time>
      </div>
      <p className="hp-text">{entry.item.text}</p>
    </li>
  );
}

function AffectedAssets({ cveId }: { cveId: string }) {
  const findings = useQuery({
    queryKey: ["security-findings", `cve:${cveId}`],
    queryFn: () => api<FindingPageView>(`/security/findings?cveId=${encodeURIComponent(cveId)}`),
  });
  const assets = new Map(
    (findings.data?.findings ?? []).map((finding) => [finding.asset.id, finding.asset]),
  );
  return (
    <section className="card" aria-label="Actifs concernés">
      <h3>Actifs concernés</h3>
      {findings.isPending ? (
        <Loading />
      ) : findings.isError ? (
        <Failure error={findings.error} retry={() => void findings.refetch()} />
      ) : !assets.size ? (
        <p className="faint small">Aucun actif inventorié n’est concerné.</p>
      ) : (
        <ul className="hp-plain">
          {[...assets.values()].map((asset) => (
            <li key={asset.id}>
              {asset.label} <span className="faint small">· {EXPOSURE_LABELS[asset.exposure]}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function Bulletins({ bulletins }: { bulletins: CveDossierView["bulletins"] }) {
  return (
    <section className="card" aria-label="Bulletins">
      <h3>Bulletins</h3>
      {!bulletins.length ? (
        <EmptyState
          title="Aucun bulletin"
          description="Aucun bulletin CERT-FR ou CISA ne cite cette CVE."
        />
      ) : (
        <ul className="hp-plain">
          {bulletins.map((bulletin) => (
            <li key={`${bulletin.source}-${bulletin.id}`}>
              <ExternalAnchor
                href={bulletin.url}
              >{`${bulletin.source === "cert-fr" ? "CERT-FR" : "CISA"} ${bulletin.id}`}</ExternalAnchor>
              <span className="hp-wrap"> {bulletin.title}</span>
              <span className="faint small"> · {timestamp(bulletin.publishedAt)}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function NoteForm({
  dossier,
  post,
  disabled,
}: {
  dossier: CveDossierView;
  post: AgentPost;
  disabled: boolean;
}) {
  const [text, setText] = useState("");
  const [problem, setProblem] = useState("");
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    setProblem("");
    setBusy(true);
    try {
      await post(`/security/dossiers/${encodeURIComponent(dossier.cveId)}/notes`, {
        expectedRevision: dossier.revision,
        text: text.trim(),
      });
      setText("");
    } catch (error) {
      setProblem(hermesProblem(error));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form
      className="hp-form card"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <label className="hp-field">
        Note du propriétaire
        <textarea
          rows={3}
          maxLength={8192}
          value={text}
          onChange={(event) => setText(event.target.value)}
        />
      </label>
      {problem && (
        <p className="agents-problem" role="alert">
          {problem}
        </p>
      )}
      <Button type="submit" disabled={disabled || busy || !text.trim()}>
        Ajouter la note
      </Button>
    </form>
  );
}
