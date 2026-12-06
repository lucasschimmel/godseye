import type { ProjectDTO, SecurityOverviewView } from "@godseye/contracts";
import { timestamp } from "@/lib/api";
import {
  ASSET_KIND_LABELS,
  EXPOSURE_LABELS,
  FEED_LABELS,
  feedErrorLabel,
} from "@/lib/hermes-labels";
import { relativeTime } from "@/lib/hermes-schedule";
import { StatusPill } from "./ds/viz";
import { EmptyState, SectionTitle } from "./shared";

/** Inventoried assets and the health of each advisory feed. */
export function HermesSecurityAssets({
  assets,
  feeds,
  projects,
}: {
  assets: SecurityOverviewView["assets"];
  feeds: SecurityOverviewView["feeds"];
  projects: ProjectDTO[];
}) {
  return (
    <div className="hp-split">
      <section className="card flush" aria-label="Actifs inventoriés">
        <div className="card-head pad">
          <SectionTitle count={assets.length}>Actifs</SectionTitle>
        </div>
        {!assets.length ? (
          <EmptyState
            title="Aucun inventaire"
            description="Les actifs apparaissent après la première soumission d’inventaire (SBOM, fichier de verrouillage ou sonde)."
          />
        ) : (
          <ul className="hp-rows">
            {assets.map((asset) => (
              <li key={asset.id} className="hp-asset">
                <div className="hp-row-main">
                  <strong className="hp-wrap">{asset.label}</strong>
                  <span className="faint small mono hp-wrap">{asset.key}</span>
                </div>
                <div className="hp-chips">
                  <span className="chip">{ASSET_KIND_LABELS[asset.kind]}</span>
                  <span className="chip">{EXPOSURE_LABELS[asset.exposure]}</span>
                  {asset.projectId && (
                    <span className="chip scope">
                      {projects.find((row) => row.id === asset.projectId)?.name ?? "Projet retiré"}
                    </span>
                  )}
                </div>
                <dl className="kv compact hp-kv">
                  <div>
                    <dt>Relevé</dt>
                    <dd>{asset.snapshot ? timestamp(asset.snapshot.collectedAt) : "Aucun"}</dd>
                  </div>
                  <div>
                    <dt>Composants</dt>
                    <dd className="mono">{asset.snapshot?.components ?? 0}</dd>
                  </div>
                  <div>
                    <dt>Ouvertes</dt>
                    <dd className="mono">{asset.openFindings}</dd>
                  </div>
                </dl>
              </li>
            ))}
          </ul>
        )}
      </section>
      <section className="card flush" aria-label="Santé des sources">
        <div className="card-head pad">
          <SectionTitle>Sources d’avis</SectionTitle>
        </div>
        <ul className="hp-rows">
          {feeds.map((feed) => (
            <li key={feed.feed} className="hp-feed">
              <strong>{FEED_LABELS[feed.feed]}</strong>
              <StatusPill tone={feed.lastError ? "danger" : feed.lastSuccessAt ? "ok" : "unk"}>
                {feed.lastError
                  ? feedErrorLabel(feed.lastError)
                  : feed.lastSuccessAt
                    ? "À jour"
                    : "Jamais synchronisée"}
              </StatusPill>
              <span className="faint small">
                {feed.lastSuccessAt
                  ? `Dernier succès ${relativeTime(feed.lastSuccessAt)}`
                  : "Aucun succès"}{" "}
                · {feed.items} éléments
              </span>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}
