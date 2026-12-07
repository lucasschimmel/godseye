import type { AgentProfileView, ProjectDTO } from "@godseye/contracts";
import {
  cronLabel,
  isCronShape,
  SCHEDULE_PRESETS,
  type SchedulePresetId,
} from "@/lib/hermes-schedule";
import {
  type BudgetState,
  type NotifyState,
  type ScheduleState,
  scheduleCron,
} from "@/lib/hermes-watch-form";
import { agentProfileScope, agentRoleLabels } from "./agents-labels";

export function ScheduleField({
  value,
  onChange,
}: {
  value: ScheduleState;
  onChange: (next: ScheduleState) => void;
}) {
  const cron = scheduleCron(value);
  const valid = isCronShape(cron);
  return (
    <div className="hp-field-group">
      <label className="hp-field">
        Calendrier
        <select
          value={value.preset}
          onChange={(event) =>
            onChange({ ...value, preset: event.target.value as SchedulePresetId })
          }
        >
          {SCHEDULE_PRESETS.map((preset) => (
            <option key={preset.id} value={preset.id}>
              {preset.label}
            </option>
          ))}
          <option value="custom">Expression cron personnalisée</option>
        </select>
      </label>
      {value.preset === "custom" && (
        <label className="hp-field">
          Expression cron (5 champs, UTC)
          <input
            className="mono"
            value={value.cron}
            onChange={(event) => onChange({ ...value, cron: event.target.value })}
            placeholder="0 7 * * 1"
            autoCapitalize="off"
            spellCheck={false}
            aria-invalid={!valid}
          />
        </label>
      )}
      <p className={valid ? "faint small" : "agents-problem"}>
        {valid
          ? cronLabel(cron)
          : "Saisissez cinq champs : minute heure jour mois jour-de-semaine."}
      </p>
    </div>
  );
}

export function ProfileField({
  value,
  onChange,
  profiles,
  projects,
  allowNone,
}: {
  value: string;
  onChange: (id: string) => void;
  profiles: AgentProfileView[];
  projects: ProjectDTO[];
  allowNone?: boolean;
}) {
  return (
    <label className="hp-field">
      Profil Hermès
      <select value={value} onChange={(event) => onChange(event.target.value)}>
        <option value="">{allowNone ? "Aucun profil" : "Choisir un profil"}</option>
        {profiles.map((profile) => (
          <option key={profile.id} value={profile.id} disabled={profile.paused}>
            {agentRoleLabels[profile.role]} · {agentProfileScope(profile, projects).label}
            {profile.paused ? " (en pause)" : ""}
          </option>
        ))}
      </select>
    </label>
  );
}

export function BudgetFields({
  value,
  onChange,
}: {
  value: BudgetState;
  onChange: (next: BudgetState) => void;
}) {
  return (
    <div className="hp-row">
      <label className="hp-field">
        Plafond par exécution ($, max 2)
        <input
          inputMode="decimal"
          value={value.perRun}
          onChange={(event) => onChange({ ...value, perRun: event.target.value })}
        />
      </label>
      <label className="hp-field">
        Budget sur 30 jours ($, max 50)
        <input
          inputMode="decimal"
          value={value.monthly}
          onChange={(event) => onChange({ ...value, monthly: event.target.value })}
        />
      </label>
    </div>
  );
}

export function NotifyFields({
  value,
  onChange,
  security,
}: {
  value: NotifyState;
  onChange: (next: NotifyState) => void;
  security: boolean;
}) {
  return (
    <div className="hp-row">
      <label className="hp-check">
        <input
          type="checkbox"
          checked={value.onDelta}
          onChange={(event) => onChange({ ...value, onDelta: event.target.checked })}
        />
        Notifier en cas de changement
      </label>
      {security && (
        <label className="hp-field">
          Alerte immédiate à partir de
          <select
            value={value.minimumPriority}
            onChange={(event) =>
              onChange({
                ...value,
                minimumPriority: event.target.value as NotifyState["minimumPriority"],
              })
            }
          >
            <option value="">Jamais</option>
            <option value="P1">P1</option>
            <option value="P2">P2 et plus</option>
            <option value="P3">P3 et plus</option>
            <option value="P4">Toutes priorités</option>
          </select>
        </label>
      )}
    </div>
  );
}
