import type { AgentProfileView, ProjectDTO } from "@godseye/contracts";
import { useQuery } from "@tanstack/react-query";
import { Plus } from "lucide-react";
import { useState } from "react";
import { watchesQuery } from "@/lib/hermes-queries";
import type { AgentPost } from "./agents-labels";
import { HermesWatchCard } from "./hermes-watches-card";
import { HermesWatchForm } from "./hermes-watches-form";
import { HermesWatchRuns } from "./hermes-watches-runs";
import { EmptyState, Failure, Loading, SectionTitle } from "./shared";
import { Button } from "./ui/button";

/** Veilles: built-in and owner watches, run state, budgets and the creation form. */
export function HermesWatches({
  profiles,
  projects,
  post,
  disabled,
}: {
  profiles: AgentProfileView[];
  projects: ProjectDTO[];
  post: AgentPost;
  disabled: boolean;
}) {
  const watches = useQuery(watchesQuery);
  const [creating, setCreating] = useState(false);
  const [history, setHistory] = useState<string | null>(null);
  if (!watches.data)
    return watches.isError ? (
      <Failure error={watches.error} retry={() => void watches.refetch()} />
    ) : (
      <Loading />
    );
  const data = watches.data;
  const paused = data.controls.paused;
  const opened = data.watches.find((watch) => watch.id === history);
  return (
    <section className="hp-view" aria-label="Veilles">
      <header className="hp-view-head">
        <SectionTitle count={data.watches.length}>Veilles</SectionTitle>
        <Button
          variant={creating ? "outline" : "signal"}
          onClick={() => setCreating((value) => !value)}
          aria-expanded={creating}
        >
          {creating ? (
            "Fermer le formulaire"
          ) : (
            <>
              <Plus /> Nouvelle veille
            </>
          )}
        </Button>
      </header>
      <p className="faint small">
        Une veille s’exécute selon son calendrier UTC, dans son budget, et ne notifie qu’en cas de
        changement. {data.running.length ? `${data.running.length} exécution(s) en cours.` : ""}
      </p>
      {watches.isError && (
        <p className="agents-notice" role="alert">
          Actualisation échouée : les états affichés peuvent être périmés.
        </p>
      )}
      {paused && (
        <p className="callout danger">
          <span>
            <b>Agents en pause.</b> Aucune veille n’est admise jusqu’à la reprise.
          </span>
        </p>
      )}
      {creating && (
        <HermesWatchForm
          profiles={profiles}
          projects={projects}
          post={post}
          disabled={disabled}
          done={() => setCreating(false)}
        />
      )}
      {!data.watches.length ? (
        <EmptyState
          title="Aucune veille"
          description="Les veilles intégrées apparaissent après l’activation du moteur. Créez une veille personnalisée à partir d’un modèle."
        />
      ) : (
        <div className="hp-grid">
          {data.watches.map((watch) => (
            <HermesWatchCard
              key={watch.id}
              watch={watch}
              profiles={profiles}
              projects={projects}
              post={post}
              disabled={disabled}
              paused={paused}
              openHistory={() => setHistory(watch.id)}
            />
          ))}
        </div>
      )}
      {opened && <HermesWatchRuns watch={opened} close={() => setHistory(null)} />}
    </section>
  );
}
