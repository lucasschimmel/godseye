import type { SecurityFindingView } from "@godseye/contracts";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { ArrowLeft, MessageSquare } from "lucide-react";
import { useState } from "react";
import { timestamp } from "@/lib/api";
import {
  ASSET_KIND_LABELS,
  EXPOSURE_LABELS,
  reasonLabel,
  SEVERITY_LABELS,
} from "@/lib/hermes-labels";
import { hermesProblem } from "@/lib/hermes-problem";
import { findingQueryOptions } from "@/lib/hermes-queries";
import {
  askHermesMessage,
  epssLabel,
  findingAge,
  waiverBounds,
  waiverInstant,
} from "@/lib/hermes-security";
import type { AgentPost } from "./agents-labels";
import { FindingSignals } from "./hermes-security-findings";
import { Failure, Loading } from "./shared";
import { Button } from "./ui/button";

type Triage = "new" | "triaged" | "waived" | "false_positive";

/** One finding: evidence, explained priority and owner triage with expected revisions. */
export function HermesFindingDetail({
  id,
  post,
  disabled,
  back,
}: {
  id: string;
  post: AgentPost;
  disabled: boolean;
  back: () => void;
}) {
  const finding = useQuery(findingQueryOptions(id));
  return (
    <section className="hp-view" aria-label="Détail de la vulnérabilité">
      <Button variant="ghost" className="hp-back" onClick={back}>
        <ArrowLeft /> Toutes les vulnérabilités
      </Button>
      {finding.data ? (
        <Detail finding={finding.data} post={post} disabled={disabled} />
      ) : finding.isError ? (
        <Failure error={finding.error} retry={() => void finding.refetch()} />
      ) : (
        <Loading />
      )}
    </section>
  );
}

function Detail({
  finding,
  post,
  disabled,
}: {
  finding: SecurityFindingView;
  post: AgentPost;
  disabled: boolean;
}) {
  const cve = finding.cveIds[0];
  return (
    <article className="hp-detail card">
      <div className="hp-chips">
        <FindingSignals finding={finding} />
      </div>
      <h2 className="mono hp-wrap">{finding.advisoryId}</h2>
      {finding.summary && <p className="hp-text">{finding.summary}</p>}
      <FindingFacts finding={finding} />
      <div>
        <h3>Pourquoi cette priorité</h3>
        <ul className="hp-reasons">
          {finding.reasons.map((reason) => (
            <li key={reason}>{reasonLabel(reason)}</li>
          ))}
        </ul>
      </div>
      <div className="hp-actions">
        {cve && (
          <Link className="link" to="/hermes" search={{ vue: "archive", cve }}>
            Dossier {cve}
          </Link>
        )}
        <Link
          className="link"
          to="/hermes"
          search={{
            vue: "conversations",
            prefill: askHermesMessage(finding),
            grounding: "security",
          }}
        >
          <MessageSquare size={14} /> Demander à Hermès
        </Link>
      </div>
      <TriageActions finding={finding} post={post} disabled={disabled} />
    </article>
  );
}

function FindingFacts({ finding }: { finding: SecurityFindingView }) {
  const { kev, epss } = finding.signals;
  return (
    <dl className="kv hp-kv">
      <div>
        <dt>Composant</dt>
        <dd className="mono hp-wrap">
          {finding.component.ecosystem} · {finding.component.name}@{finding.component.version}
        </dd>
      </div>
      <div>
        <dt>Corrigé en</dt>
        <dd className="mono">{finding.fixedIn ?? "Aucun correctif publié"}</dd>
      </div>
      <div>
        <dt>Actif</dt>
        <dd className="hp-wrap">
          {ASSET_KIND_LABELS[finding.asset.kind]} {finding.asset.label} ·{" "}
          {EXPOSURE_LABELS[finding.asset.exposure]}
        </dd>
      </div>
      <div>
        <dt>Gravité</dt>
        <dd>
          {SEVERITY_LABELS[finding.severity.level]}
          {finding.severity.score !== null ? ` · CVSS ${finding.severity.score}` : ""}
        </dd>
      </div>
      {kev && (
        <div>
          <dt>CISA KEV</dt>
          <dd>
            Ajoutée le {kev.dateAdded}
            {kev.dueDate ? ` · échéance ${kev.dueDate}` : ""}
          </dd>
        </div>
      )}
      {epss && (
        <div>
          <dt>EPSS</dt>
          <dd>
            {epssLabel(epss.score)} (percentile {epssLabel(epss.percentile)})
          </dd>
        </div>
      )}
      <div>
        <dt>Détectée</dt>
        <dd>
          {timestamp(finding.firstSeenAt)} ({findingAge(finding.firstSeenAt)})
        </dd>
      </div>
      {finding.waiverUntil && (
        <div>
          <dt>Risque accepté</dt>
          <dd>jusqu’au {timestamp(finding.waiverUntil)}</dd>
        </div>
      )}
      {finding.note && (
        <div>
          <dt>Note</dt>
          <dd className="hp-text">{finding.note}</dd>
        </div>
      )}
    </dl>
  );
}

function TriageActions({
  finding,
  post,
  disabled,
}: {
  finding: SecurityFindingView;
  post: AgentPost;
  disabled: boolean;
}) {
  const [waiving, setWaiving] = useState(false);
  const [date, setDate] = useState("");
  const [reason, setReason] = useState("");
  const [problem, setProblem] = useState("");
  const bounds = waiverBounds();
  const send = async (status: Triage, extra: { waiverUntil?: string; note?: string } = {}) => {
    setProblem("");
    try {
      await post(`/security/findings/${finding.id}`, {
        expectedRevision: finding.revision,
        status,
        ...extra,
      });
      setWaiving(false);
    } catch (error) {
      setProblem(hermesProblem(error));
    }
  };
  const waive = () => {
    const until = waiverInstant(date);
    if (!until) return setProblem("Choisissez une échéance entre demain et 180 jours.");
    if (!reason.trim()) return setProblem("Indiquez le motif de l’acceptation du risque.");
    void send("waived", { waiverUntil: until, note: reason.trim() });
  };
  return (
    <div className="hp-triage">
      <h3>Triage</h3>
      <div className="hp-actions">
        {finding.status === "new" && (
          <Button variant="outline" disabled={disabled} onClick={() => void send("triaged")}>
            Trier
          </Button>
        )}
        {finding.status !== "false_positive" && (
          <Button variant="outline" disabled={disabled} onClick={() => void send("false_positive")}>
            Faux positif
          </Button>
        )}
        {finding.status !== "waived" && (
          <Button variant="outline" disabled={disabled} onClick={() => setWaiving((v) => !v)}>
            Accepter le risque
          </Button>
        )}
        {finding.status !== "new" && (
          <Button variant="outline" disabled={disabled} onClick={() => void send("new")}>
            Rouvrir
          </Button>
        )}
      </div>
      {waiving && (
        <form
          className="hp-form"
          onSubmit={(event) => {
            event.preventDefault();
            waive();
          }}
        >
          <label className="hp-field">
            Échéance (180 jours au plus)
            <input
              type="date"
              min={bounds.min}
              max={bounds.max}
              value={date}
              required
              onChange={(event) => setDate(event.target.value)}
            />
          </label>
          <label className="hp-field">
            Motif
            <textarea
              rows={3}
              maxLength={8192}
              value={reason}
              required
              onChange={(event) => setReason(event.target.value)}
            />
          </label>
          <div className="hp-actions">
            <Button type="submit" disabled={disabled}>
              Accepter jusqu’à l’échéance
            </Button>
            <Button type="button" variant="ghost" onClick={() => setWaiving(false)}>
              Annuler
            </Button>
          </div>
        </form>
      )}
      {problem && (
        <p className="agents-problem" role="alert">
          {problem}
        </p>
      )}
    </div>
  );
}
