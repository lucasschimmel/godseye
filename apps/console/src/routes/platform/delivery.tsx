import type { CiRunView, PlatformBuildsView } from "@godseye/contracts";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { ArrowRight, Box, GitBranch, Rocket, ShieldCheck } from "lucide-react";
import { DeliveryPanel } from "@/components/delivery-panel";
import { Note, Section } from "@/components/ds/layout";
import { PlatformBuildInsightsPanel } from "@/components/platform-build-insights-panel";
import { PlatformBuildsPanel } from "@/components/platform-builds-panel";
import { ReleaseVisibility } from "@/components/release-visibility";
import { EmptyState, Failure, Loading, PageHeading, Status, Step } from "@/components/shared";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { resource, timestamp } from "@/lib/api";
import { lastGreenPlatformBuild, onlineBuildAgents } from "@/lib/platform-builds";
import { useDeployment } from "@/lib/use-deployment";

export const Route = createFileRoute("/platform/delivery")({ component: Pipelines });
function Pipelines() {
  const deployment = useDeployment();
  const runs = useQuery(resource<CiRunView[]>("ci-runs", "/ci/runs"));
  const platformBuilds = useQuery({
    ...resource<PlatformBuildsView>("platform-builds", "/infrastructure/jenkins"),
    enabled: !deployment.isLocal,
  });
  const green = deployment.isLocal ? null : lastGreenPlatformBuild(platformBuilds.data);
  const agents = onlineBuildAgents(platformBuilds.data);
  const jenkinsQualified = green !== null && agents > 0;
  return (
    <>
      <PageHeading
        eyebrow="Plateforme"
        title="Livraison"
        description="Du dépôt au déploiement : politiques, builds, releases et previews."
      />
      <div className="section-gap">
        <Section
          title="Parcours cible"
          actions={
            <Status value={deployment.isLocal ? "planned" : green ? "partial" : "unqualified"} />
          }
        >
          <div className="pipeline-stages">
            {[
              { title: "GitHub", note: "Push signé · branche suivie", icon: GitBranch },
              { title: "Jenkins", note: "Tests · audit · build isolé", icon: ShieldCheck },
              { title: "Artefact", note: "Version immuable · digest", icon: Box },
              { title: "Déploiement", note: "Branche revérifiée · santé", icon: Rocket },
            ].map(({ title, note, icon: Icon }, index) => (
              <div className="pipeline-stage" key={title}>
                <span>
                  <Icon size={21} />
                </span>
                <h3>{title}</h3>
                <p>{note}</p>
                {index < 3 && <ArrowRight className="stage-arrow" size={18} />}
              </div>
            ))}
          </div>
          <Note>
            {deployment.isLocal
              ? "La réception des événements est disponible localement. L’exécution Jenkins et les déploiements attendent le raccordement des services."
              : green
                ? `Le build #${green.number} de main${green.commitSha ? ` (commit ${green.commitSha.slice(0, 10)})` : ""}, démarré le ${timestamp(green.startedAt)}, est vert : la construction de la plateforme est qualifiée. La réception signée des événements GitHub et les déploiements d’applications restent à qualifier.`
                : "Jenkins est installé sur le serveur dédié. La réception signée des événements GitHub, la première construction validée de la plateforme et les déploiements d’applications restent à qualifier."}
          </Note>
        </Section>
        <ReleaseVisibility />
        <PlatformBuildsPanel />
        <PlatformBuildInsightsPanel />
        <DeliveryPanel />
        <Section
          title="Exécutions"
          count={runs.data?.length ?? 0}
          actions={
            <span className="muted">{deployment.isLocal ? "Historique local" : "Historique"}</span>
          }
        >
          {runs.isError ? (
            <Failure error={runs.error} />
          ) : !runs.data ? (
            <Loading />
          ) : !runs.data.length ? (
            <EmptyState
              title="Aucune exécution reçue"
              description="Associez un dépôt à un projet, puis configurez la GitHub App pour recevoir les mises à jour de branche."
            />
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Projet</TableHead>
                  <TableHead>Version</TableHead>
                  <TableHead>État</TableHead>
                  <TableHead>Reçu le</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {runs.data.map((run) => (
                  <TableRow key={run.id}>
                    <TableCell>{run.projectName}</TableCell>
                    <TableCell>
                      <span className="mono">{run.commitSha.slice(0, 10)}</span>
                      <small className="block muted">{run.branch}</small>
                    </TableCell>
                    <TableCell>
                      <Status value={run.status} />
                    </TableCell>
                    <TableCell>{timestamp(run.createdAt)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </Section>
        <Section title="Activation de la chaîne">
          <Step
            title="Enregistrer les associations GitHub"
            description="Un dépôt, une installation d’application et une branche explicites par projet."
            done
          />
          <Step
            title={
              deployment.isLocal
                ? "Installer Jenkins et ses agents"
                : "Qualifier Jenkins et ses agents"
            }
            description={
              jenkinsQualified
                ? `Contrôleur privé sans exécuteur. ${agents} agent${agents > 1 ? "s" : ""} isolé${agents > 1 ? "s" : ""} en ligne ; le build #${green?.number} de main est vert.`
                : "Contrôleur privé sans exécuteur. Les builds utilisent des agents isolés."
            }
            done={jenkinsQualified}
            status={jenkinsQualified ? "verified" : undefined}
          />
          <Step
            title="Vérifier la livraison automatique"
            description="Tests réussis, version immuable, protection contre une ancienne révision et contrôle de santé."
          />
        </Section>
      </div>
    </>
  );
}
