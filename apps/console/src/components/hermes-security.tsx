import { FINDING_STATUSES, type ProjectDTO } from "@godseye/contracts";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { FINDING_STATUS_LABELS, PRIORITY_LABELS } from "@/lib/hermes-labels";
import { PRIORITY_ORDER, securityQuery } from "@/lib/hermes-queries";
import {
  DEFAULT_FILTERS,
  type FindingFilters,
  parsePriority,
  parseStatus,
} from "@/lib/hermes-security";
import type { AgentPost } from "./agents-labels";
import { HermesSecurityAssets } from "./hermes-security-assets";
import { HermesFindingDetail } from "./hermes-security-detail";
import { HermesFindings } from "./hermes-security-findings";
import { Failure, Loading, SectionTitle } from "./shared";

/** Sécurité: open findings by priority, filters, triage, assets and feed health. */
export function HermesSecurity({
  projects,
  post,
  disabled,
  initialFinding,
}: {
  projects: ProjectDTO[];
  post: AgentPost;
  disabled: boolean;
  initialFinding?: string;
}) {
  const overview = useQuery(securityQuery);
  const [filters, setFilters] = useState<FindingFilters>(DEFAULT_FILTERS);
  const [selected, setSelected] = useState(initialFinding ?? "");
  if (!overview.data)
    return overview.isError ? (
      <Failure error={overview.error} retry={() => void overview.refetch()} />
    ) : (
      <Loading />
    );
  const data = overview.data;
  if (selected)
    return (
      <HermesFindingDetail
        id={selected}
        post={post}
        disabled={disabled}
        back={() => setSelected("")}
      />
    );
  return (
    <section className="hp-view" aria-label="Sécurité">
      <header className="hp-view-head">
        <SectionTitle>Sécurité</SectionTitle>
        <span className="faint small">{data.dossiers} CVE archivées</span>
      </header>
      {overview.isError && (
        <p className="agents-notice" role="alert">
          Actualisation échouée : les compteurs peuvent être périmés.
        </p>
      )}
      <fieldset className="hp-counters" aria-label="Vulnérabilités ouvertes par priorité">
        {PRIORITY_ORDER.map((priority) => (
          <button
            key={priority}
            type="button"
            className={`hp-counter hp-${priority.toLowerCase()}`}
            aria-pressed={filters.priority === priority}
            onClick={() =>
              setFilters((value) => ({
                ...value,
                priority: value.priority === priority ? undefined : priority,
              }))
            }
          >
            <strong>{data.open[priority] ?? 0}</strong>
            <span>{PRIORITY_LABELS[priority]}</span>
          </button>
        ))}
      </fieldset>
      <Filters filters={filters} setFilters={setFilters} projects={projects} />
      <HermesFindings filters={filters} select={setSelected} />
      <HermesSecurityAssets assets={data.assets} feeds={data.feeds} projects={projects} />
    </section>
  );
}

function Filters({
  filters,
  setFilters,
  projects,
}: {
  filters: FindingFilters;
  setFilters: (update: (value: FindingFilters) => FindingFilters) => void;
  projects: ProjectDTO[];
}) {
  const set = (patch: Partial<FindingFilters>) => setFilters((value) => ({ ...value, ...patch }));
  return (
    <fieldset className="hp-filters" aria-label="Filtres">
      <label className="hp-field">
        Priorité
        <select
          value={filters.priority ?? ""}
          onChange={(e) => set({ priority: parsePriority(e.target.value) })}
        >
          <option value="">Toutes</option>
          {PRIORITY_ORDER.map((priority) => (
            <option key={priority} value={priority}>
              {PRIORITY_LABELS[priority]}
            </option>
          ))}
        </select>
      </label>
      <label className="hp-field">
        Statut
        <select
          value={filters.status ?? ""}
          onChange={(e) => set({ status: parseStatus(e.target.value) })}
        >
          <option value="open">Ouverts</option>
          <option value="">Tous</option>
          {FINDING_STATUSES.map((status) => (
            <option key={status} value={status}>
              {FINDING_STATUS_LABELS[status]}
            </option>
          ))}
        </select>
      </label>
      <label className="hp-field">
        Projet
        <select
          value={filters.projectId ?? ""}
          onChange={(e) => set({ projectId: e.target.value || undefined })}
        >
          <option value="">Tous les projets</option>
          {projects.map((project) => (
            <option key={project.id} value={project.id}>
              {project.name}
            </option>
          ))}
        </select>
      </label>
      <label className="hp-check">
        <input
          type="checkbox"
          checked={filters.kevOnly}
          onChange={(e) => set({ kevOnly: e.target.checked })}
        />
        Exploitées (KEV) uniquement
      </label>
      <label className="hp-check">
        <input
          type="checkbox"
          checked={filters.actionable}
          onChange={(e) => set({ actionable: e.target.checked })}
        />
        Avec correctif disponible
      </label>
    </fieldset>
  );
}
