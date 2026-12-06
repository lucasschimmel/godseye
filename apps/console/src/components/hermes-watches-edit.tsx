import type { AgentProfileView, ProjectDTO, Watch } from "@godseye/contracts";
import { useState } from "react";
import { hermesProblem } from "@/lib/hermes-problem";
import {
  budgetState,
  checkBudget,
  checkSchedule,
  type NotifyState,
  notifyBody,
  parseSources,
  scheduleState,
} from "@/lib/hermes-watch-form";
import type { AgentPost } from "./agents-labels";
import { BudgetFields, NotifyFields, ProfileField, ScheduleField } from "./hermes-watches-fields";
import { Button } from "./ui/button";

const SECURITY_KINDS = new Set([
  "advisory-sync",
  "vulnerability-match",
  "cve-triage",
  "cert-fr-bulletins",
]);

/** Edits schedule, budget, profile (Hermes watches), notification and research config. */
export function HermesWatchEdit({
  watch,
  profiles,
  projects,
  post,
  disabled,
  done,
}: {
  watch: Watch;
  profiles: AgentProfileView[];
  projects: ProjectDTO[];
  post: AgentPost;
  disabled: boolean;
  done: () => void;
}) {
  const [schedule, setSchedule] = useState(scheduleState(watch.schedule));
  const [budget, setBudget] = useState(
    budgetState(watch.budget.perRunMicros, watch.budget.monthlyMicros),
  );
  const [notify, setNotify] = useState<NotifyState>({
    onDelta: watch.notify.onDelta,
    minimumPriority: watch.notify.minimumPriority ?? "",
  });
  const [profileId, setProfileId] = useState(watch.profileId ?? "");
  const [objective, setObjective] = useState(watch.config?.objective ?? "");
  const [sources, setSources] = useState(watch.config?.sources.join("\n") ?? "");
  const [problem, setProblem] = useState("");
  const [busy, setBusy] = useState(false);
  const hermes = watch.executor === "hermes";

  const submit = async () => {
    setProblem("");
    const cron = checkSchedule(schedule);
    const money = checkBudget(budget);
    if (!cron.ok) return setProblem(cron.error);
    if (!money.ok) return setProblem(money.error);
    const parsed = parseSources(sources);
    if (watch.config && parsed.invalid.length)
      return setProblem("Les sources doivent être des adresses https, une par ligne.");
    const body = {
      expectedRevision: watch.revision,
      ...(watch.schedule !== null ? { schedule: cron.value } : {}),
      budget: money.value,
      notify: notifyBody(notify),
      ...(hermes ? { profileId: profileId || null } : {}),
      ...(watch.config
        ? { config: { ...watch.config, objective: objective.trim(), sources: parsed.sources } }
        : {}),
    };
    setBusy(true);
    try {
      await post(`/watches/${watch.id}`, body);
      done();
    } catch (error) {
      setProblem(hermesProblem(error));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form
      className="hp-form"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <fieldset disabled={disabled || busy}>
        {watch.schedule !== null && <ScheduleField value={schedule} onChange={setSchedule} />}
        {hermes && (
          <ProfileField
            value={profileId}
            onChange={setProfileId}
            profiles={profiles}
            projects={projects}
            allowNone
          />
        )}
        {watch.config && (
          <>
            <label className="hp-field">
              Objectif
              <textarea
                rows={4}
                maxLength={4096}
                value={objective}
                onChange={(event) => setObjective(event.target.value)}
              />
            </label>
            <label className="hp-field">
              Sources (une adresse https par ligne)
              <textarea
                rows={4}
                value={sources}
                onChange={(event) => setSources(event.target.value)}
              />
            </label>
          </>
        )}
        <BudgetFields value={budget} onChange={setBudget} />
        <NotifyFields
          value={notify}
          onChange={setNotify}
          security={SECURITY_KINDS.has(watch.kind)}
        />
        {problem && (
          <p className="agents-problem" role="alert">
            {problem}
          </p>
        )}
        <div className="hp-actions">
          <Button type="submit">Enregistrer</Button>
          <Button type="button" variant="ghost" onClick={done}>
            Annuler
          </Button>
        </div>
      </fieldset>
    </form>
  );
}
