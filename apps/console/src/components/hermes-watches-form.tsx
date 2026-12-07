import type { AgentProfileView, ProjectDTO } from "@godseye/contracts";
import { useState } from "react";
import { hermesProblem } from "@/lib/hermes-problem";
import {
  applyTemplate,
  type CustomWatchDraft,
  createWatchBody,
  emptyDraft,
  WATCH_TEMPLATES,
  type WatchTemplateId,
} from "@/lib/hermes-watch-form";
import type { AgentPost } from "./agents-labels";
import { BudgetFields, NotifyFields, ProfileField, ScheduleField } from "./hermes-watches-fields";
import { Button } from "./ui/button";

const OUTPUT_LABELS = { digest: "Synthèse", table: "Tableau", bullets: "Liste à puces" } as const;

/** "Nouvelle veille": an owner research watch run by a Hermes profile (Éclaireur). */
export function HermesWatchForm({
  profiles,
  projects,
  post,
  disabled,
  done,
}: {
  profiles: AgentProfileView[];
  projects: ProjectDTO[];
  post: AgentPost;
  disabled: boolean;
  done: () => void;
}) {
  const [draft, setDraft] = useState<CustomWatchDraft>(emptyDraft);
  const [problem, setProblem] = useState("");
  const [busy, setBusy] = useState(false);
  const set = (patch: Partial<CustomWatchDraft>) => setDraft((value) => ({ ...value, ...patch }));
  const profile = profiles.find((row) => row.id === draft.profileId);

  const submit = async () => {
    setProblem("");
    const body = createWatchBody(draft, profile?.projectId ?? null);
    if (!body.ok) return setProblem(body.error);
    setBusy(true);
    try {
      await post("/watches", body.value);
      done();
    } catch (error) {
      setProblem(hermesProblem(error));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form
      className="hp-form card"
      aria-label="Nouvelle veille"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <h3>Nouvelle veille</h3>
      <fieldset className="hp-templates" aria-label="Partir d’un modèle">
        {(Object.keys(WATCH_TEMPLATES) as WatchTemplateId[]).map((id) => (
          <Button
            key={id}
            type="button"
            variant="outline"
            size="sm"
            onClick={() => setDraft((value) => applyTemplate(value, id))}
          >
            {WATCH_TEMPLATES[id].label}
          </Button>
        ))}
      </fieldset>
      <fieldset disabled={disabled || busy}>
        <label className="hp-field">
          Nom
          <input
            value={draft.name}
            maxLength={80}
            onChange={(e) => set({ name: e.target.value })}
          />
        </label>
        <label className="hp-field">
          Objectif
          <textarea
            rows={4}
            maxLength={4096}
            value={draft.objective}
            onChange={(e) => set({ objective: e.target.value })}
            placeholder="Ce que la veille doit surveiller et ce qui mérite une notification."
          />
        </label>
        <label className="hp-field">
          Sources (une adresse https par ligne, 20 au plus)
          <textarea
            rows={4}
            value={draft.sources}
            onChange={(e) => set({ sources: e.target.value })}
            placeholder="https://exemple.fr/blog"
            autoCapitalize="off"
            spellCheck={false}
          />
        </label>
        <div className="hp-row">
          <ProfileField
            value={draft.profileId}
            onChange={(profileId) => set({ profileId })}
            profiles={profiles}
            projects={projects}
          />
          <label className="hp-field">
            Format du rapport
            <select
              value={draft.outputFormat}
              onChange={(e) =>
                set({ outputFormat: e.target.value as CustomWatchDraft["outputFormat"] })
              }
            >
              {Object.entries(OUTPUT_LABELS).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </label>
        </div>
        <ScheduleField value={draft.schedule} onChange={(schedule) => set({ schedule })} />
        <BudgetFields value={draft.budget} onChange={(budget) => set({ budget })} />
        <NotifyFields
          value={draft.notify}
          onChange={(notify) => set({ notify })}
          security={false}
        />
        {!profiles.length && (
          <p className="agents-notice">Créez d’abord un profil Hermès dans la vue Profils.</p>
        )}
        {problem && (
          <p className="agents-problem" role="alert">
            {problem}
          </p>
        )}
        <div className="hp-actions">
          <Button type="submit" variant="signal">
            Créer la veille
          </Button>
          <Button type="button" variant="ghost" onClick={done}>
            Annuler
          </Button>
        </div>
      </fieldset>
    </form>
  );
}
