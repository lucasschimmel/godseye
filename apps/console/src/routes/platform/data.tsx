import type { DatabaseOverviewView, OwnerSecurityView, ProjectDTO } from "@godseye/contracts";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { ArrowUpRight } from "lucide-react";
import { BackupSchedulePanel } from "@/components/backup-schedule-panel";
import { BackupStatus } from "@/components/backup-status";
import { DatabaseProfiles } from "@/components/database-profiles";
import { protectionLabels, protectionTone } from "@/components/protection-labels";
import { RecoveryPanel } from "@/components/recovery-panel";
import { RotationPanel } from "@/components/rotation-panel";
import { Failure, Loading, PageHeading } from "@/components/shared";
import { resource } from "@/lib/api";

const VIEWS = {
  profils: "Profils PostgreSQL",
  sauvegardes: "Sauvegardes",
  restauration: "Restauration",
  rotation: "Rotation des rôles",
} as const;
type DataView = keyof typeof VIEWS;

export const Route = createFileRoute("/platform/data")({
  validateSearch: (search: Record<string, unknown>): { vue?: DataView } => ({
    vue:
      typeof search.vue === "string" && search.vue in VIEWS ? (search.vue as DataView) : undefined,
  }),
  component: Databases,
});

/** One tile of the protection strip: what is proven, in one word and one glyph. */
function ProtectionTile({ label, value, view }: { label: string; value: string; view: DataView }) {
  const tone = protectionTone(value);
  return (
    <Link className="data-tile" to="/platform/data" search={{ vue: view }}>
      <span className="label">{label}</span>
      <span className="data-tile-value">
        <span className={`dot ${tone}`} aria-hidden="true" />
        {protectionLabels[value] ?? value}
      </span>
    </Link>
  );
}

function Databases() {
  const { vue = "profils" } = Route.useSearch();
  const overview = useQuery(resource<DatabaseOverviewView>("databases", "/databases"));
  const projects = useQuery(resource<ProjectDTO[]>("projects", "/projects"));
  const security = useQuery(resource<OwnerSecurityView>("owner-security", "/owner/security"));
  if (overview.isPending || projects.isPending) return <Loading />;
  if (overview.isError)
    return <Failure error={overview.error} retry={() => void overview.refetch()} />;
  if (projects.isError)
    return <Failure error={projects.error} retry={() => void projects.refetch()} />;
  const databases = overview.data;
  const qualified = databases.execution === "qualified";
  return (
    <>
      <PageHeading
        eyebrow="Plateforme"
        title="Données"
        description="Une instance PostgreSQL indépendante par environnement, ses sauvegardes et ses restaurations tenues."
      />
      <section className="data-strip" aria-label="État de la protection des données">
        <div className={`data-tile lead ${qualified ? "" : "decl"}`}>
          <span className="label">Exécution PostgreSQL</span>
          <h2 className="data-tile-value">
            <span className={`dot ${qualified ? "ok" : "decl"}`} aria-hidden="true" />
            {qualified ? "Fournisseur indépendant qualifié" : "Exécution indisponible"}
          </h2>
          <p className="data-tile-note">
            {qualified
              ? "Chaque admission exige les révisions courantes, la capacité disponible et une confirmation récente."
              : "Aucun fournisseur qualifié n’est connecté : préparer un profil est possible, provisionner reste bloqué."}
          </p>
        </div>
        <ProtectionTile label="Sauvegarde" value={databases.backup} view="sauvegardes" />
        <ProtectionTile label="Restauration" value={databases.restore} view="restauration" />
        <ProtectionTile label="Rotation" value={databases.rotation} view="rotation" />
      </section>
      <p className="ds-note data-strip-note">
        États dérivés des preuves conservées. La préparation locale et le laboratoire natif ne
        qualifient pas l’isolation du serveur. Les incidents sont suivis dans le{" "}
        <Link className="link" to="/journal" search={{ vue: "observabilite" }}>
          journal
          <ArrowUpRight size={13} aria-hidden="true" />
        </Link>
        .
      </p>
      <nav className="seg page-tabs" aria-label="Vues des données">
        {(Object.keys(VIEWS) as DataView[]).map((key) => (
          <Link
            key={key}
            to="/platform/data"
            search={{ vue: key }}
            aria-current={vue === key ? "page" : undefined}
          >
            {VIEWS[key]}
          </Link>
        ))}
      </nav>
      {vue === "profils" && <DatabaseProfiles projects={projects.data} databases={databases} />}
      {vue === "sauvegardes" && (
        <div className="section-gap">
          <BackupSchedulePanel />
          <BackupStatus projects={projects.data} />
        </div>
      )}
      {vue === "restauration" && (
        <RecoveryPanel
          projects={projects.data}
          databases={databases}
          fresh={security.data?.fresh === true}
        />
      )}
      {vue === "rotation" && <RotationPanel projects={projects.data} databases={databases} />}
    </>
  );
}
