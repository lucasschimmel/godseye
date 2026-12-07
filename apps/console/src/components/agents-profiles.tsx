import type { AgentOverviewView, AgentProfileView, ProjectDTO } from "@godseye/contracts";
import { useState } from "react";
import { runtimeHeading } from "@/lib/deployment";
import { useDeployment } from "@/lib/use-deployment";
import { AgentsAction } from "./agents-action";
import {
  type AgentPost,
  agentMoney,
  agentProfileProvider,
  agentProfileScope,
  agentProviderLabels,
  agentRoleLabels,
} from "./agents-labels";
import { AgentsProfileForm } from "./agents-profile-form";
import { Note, Section } from "./ds/layout";
import { StatusPill, type Tone } from "./ds/viz";
import { EmptyState } from "./shared";
import { Button } from "./ui/button";

function profileState(paused: boolean, stale: boolean): { label: string; tone: Tone } {
  if (paused) return { label: "En pause", tone: "warn" };
  if (stale) return { label: "À reconfirmer", tone: "warn" };
  return { label: "Lié", tone: "ok" };
}

export function AgentsProfiles({
  overview,
  projects,
  disabled,
  post,
  selectTask,
}: {
  overview: AgentOverviewView;
  projects: ProjectDTO[];
  disabled: boolean;
  post: AgentPost;
  selectTask: (id: string) => void;
}) {
  const [editing, setEditing] = useState<string | null>(null);
  return (
    <Section
      title="Profils Hermès"
      count={overview.profiles.length}
      description="Un profil lie un rôle à un projet et à un environnement. Chaque tâche et chaque conversation s’ouvre dans l’un d’eux."
    >
      {!overview.profiles.length ? (
        <EmptyState
          title="Aucun profil lié"
          description="Associez un rôle à un environnement pour préparer vos premières tâches Hermès."
        />
      ) : (
        <div className="agents-profile-grid">
          {overview.profiles.map((profile) => (
            <ProfileCard
              key={profile.id}
              profile={profile}
              overview={overview}
              projects={projects}
              disabled={disabled}
              post={post}
              selectTask={selectTask}
              editing={editing === profile.id}
              toggleEditing={() => setEditing(editing === profile.id ? null : profile.id)}
            />
          ))}
        </div>
      )}
    </Section>
  );
}

function ProfileCard({
  profile,
  overview,
  projects,
  disabled,
  post,
  selectTask,
  editing,
  toggleEditing,
}: {
  profile: AgentProfileView;
  overview: AgentOverviewView;
  projects: ProjectDTO[];
  disabled: boolean;
  post: AgentPost;
  selectTask: (id: string) => void;
  editing: boolean;
  toggleEditing: () => void;
}) {
  const deployment = useDeployment();
  const { project, environment, label } = agentProfileScope(profile, projects);
  const busy = profile.busy;
  const stale =
    project?.revision !== profile.projectRevision ||
    environment?.revision !== profile.environmentRevision;
  const state = profileState(profile.paused, stale);
  return (
    <article
      className="agents-profile card"
      aria-label={`${agentRoleLabels[profile.role]} · ${label}`}
    >
      <div className="agents-profile-top">
        <div>
          <h3>{agentRoleLabels[profile.role]}</h3>
          <p className="ds-row-meta">{label}</p>
        </div>
        <StatusPill tone={state.tone}>{state.label}</StatusPill>
      </div>
      <dl className="kv">
        <div>
          <dt>Fournisseur</dt>
          <dd>{agentProviderLabels[agentProfileProvider(profile)]}</dd>
        </div>
        <div>
          <dt>Modèle</dt>
          <dd>{profile.model}</dd>
        </div>
        <div>
          <dt>Skill</dt>
          <dd>
            {profile.skill.id} · {profile.skill.version}
          </dd>
        </div>
        <div>
          <dt>Limites</dt>
          <dd>
            {profile.limits.maxOutputTokens} tokens · {profile.limits.timeoutSeconds} s
          </dd>
        </div>
        <div>
          <dt>Réservation</dt>
          <dd>{agentMoney(profile.limits.maxCostMicros)} / tâche</dd>
        </div>
        <div>
          <dt>Outils</dt>
          <dd>
            {profile.toolPolicy
              ? `${profile.toolPolicy.tools.length} autorisables · ${profile.limits.maxRequests} requêtes max.`
              : "Aucun · une requête modèle"}
          </dd>
        </div>
      </dl>
      <p className="ds-row-meta">
        {runtimeHeading(profile.runtime === "available", deployment.isLocal)} · révision{" "}
        {profile.revision}
      </p>
      <details className="agents-binding-ids">
        <summary>Identifiants du périmètre</summary>
        <dl className="kv mono">
          <div>
            <dt>Projet</dt>
            <dd>{profile.projectId}</dd>
          </div>
          <div>
            <dt>Environnement</dt>
            <dd>{profile.environmentId}</dd>
          </div>
          <div>
            <dt>Profil</dt>
            <dd>{profile.id}</dd>
          </div>
        </dl>
      </details>
      {busy && (
        <div role="status">
          <Note>Une tâche en cours ou incertaine conserve ce profil : réconciliez-la d’abord.</Note>
        </div>
      )}
      <div className="inline-actions">
        {profile.activeTaskId && (
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              if (profile.activeTaskId) selectTask(profile.activeTaskId);
            }}
          >
            Voir la tâche active
          </Button>
        )}
        <AgentsAction
          label={profile.paused ? "Reprendre le profil" : "Mettre en pause"}
          path={`/agents/profiles/${profile.id}/${profile.paused ? "resume" : "pause"}`}
          body={{ expectedRevision: profile.revision }}
          disabled={disabled}
          post={post}
        />
        <Button variant="outline" size="sm" disabled={disabled || busy} onClick={toggleEditing}>
          {editing ? "Fermer la configuration" : "Configurer le profil"}
        </Button>
      </div>
      {editing && (
        <div className="agents-profile-edit">
          <AgentsProfileForm
            key={profile.id}
            overview={overview}
            projects={projects}
            disabled={disabled || busy}
            post={post}
            profile={profile}
          />
        </div>
      )}
    </article>
  );
}
