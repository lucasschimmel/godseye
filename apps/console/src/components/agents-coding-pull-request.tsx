import type { CodingTaskView } from "@godseye/contracts";
import { useState } from "react";
import { ApiError } from "@/lib/api";
import type { AgentPost } from "./agents-labels";
import { Button } from "./ui/button";
import { Input } from "./ui/input";

const PROBLEMS: Record<string, string> = {
  GITHUB_WRITE_NOT_GRANTED:
    "L’application GitHub ne peut pas écrire dans ce dépôt. Accordez-lui les permissions « Contents : lecture et écriture » et « Pull requests : lecture et écriture » dans les réglages de l’App GitHub, puis réessayez.",
  GITHUB_BRANCH_EXISTS:
    "La branche de correction existe déjà sur GitHub. Rien n’a été poussé sur une branche existante.",
  GITHUB_BRANCH_CHANGED: "La branche de correction a changé sur GitHub ; la demande est arrêtée.",
  PATCH_REJECTED:
    "Le patch ne s’applique pas exactement sur le commit source (contexte différent, chemin refusé ou fichier binaire).",
  APPROVAL_MISMATCH: "Le patch retenu ne correspond plus à l’empreinte présentée.",
  PULL_REQUEST_IN_PROGRESS: "Une demande de pull request est déjà en cours pour cette tâche.",
  CAPABILITY_UNAVAILABLE: "Les pull requests GitHub ne sont pas configurées sur ce serveur.",
  BRANCH_NOT_CREATED: "La branche n’a pas été créée ; une nouvelle demande reste possible.",
  BRANCH_OUTCOME_UNKNOWN: "Résultat incertain à la création de la branche.",
  PULL_OUTCOME_UNKNOWN: "Résultat incertain à l’ouverture de la pull request.",
};
const STATES = {
  intended: "intention enregistrée",
  committed: "commit préparé, branche non créée",
  branch_created: "branche créée, pull request non ouverte",
  opened: "ouverte",
  unknown: "résultat incertain",
  failed: "échec sans effet visible",
} as const;

/** Explicit owner action: GitHub receives a new branch and pull request, never a merge. */
export function AgentsCodingPullRequest({
  task,
  patchDigest,
  post,
  disabled,
}: {
  task: CodingTaskView;
  patchDigest: string;
  post: AgentPost;
  disabled: boolean;
}) {
  const [confirming, setConfirming] = useState(false);
  const [title, setTitle] = useState("");
  const [problem, setProblem] = useState("");
  const [busy, setBusy] = useState(false);
  const pr = task.pullRequest;
  if (task.state !== "succeeded") return null;
  const submit = async () => {
    setProblem("");
    setBusy(true);
    try {
      await post(`/agents/coding/tasks/${task.id}/pull-request`, {
        expectedPatchDigest: patchDigest,
        ...(title.trim() ? { title: title.trim() } : {}),
      });
      setConfirming(false);
    } catch (error) {
      setProblem(
        error instanceof ApiError
          ? (PROBLEMS[error.code] ?? error.message)
          : "La demande de pull request n’a pas abouti.",
      );
    } finally {
      setBusy(false);
    }
  };
  const action =
    pr?.state === "unknown" || pr?.state === "intended" || pr?.state === "committed"
      ? "Réconcilier sans relancer"
      : pr?.state === "branch_created"
        ? "Ouvrir la pull request sur la branche créée"
        : "Ouvrir une pull request";
  return (
    <div className="agents-notice">
      <h4>Pull request GitHub</h4>
      {pr && (
        <p>
          Branche <code>{pr.branch}</code> · {STATES[pr.state]}
          {pr.reason ? ` · ${PROBLEMS[pr.reason] ?? pr.reason}` : ""}
        </p>
      )}
      {pr?.state === "opened" && pr.url ? (
        <p>
          <a href={pr.url} target="_blank" rel="noreferrer noopener">
            Pull request n° {pr.number}
          </a>{" "}
          · à relire avant toute fusion ; aucune fusion automatique.
        </p>
      ) : confirming ? (
        <div className="agents-form">
          <p>
            Une nouvelle branche sera créée depuis le commit source exact, avec le patch d’empreinte{" "}
            <code>{patchDigest}</code>, puis une pull request sera ouverte vers la branche
            configurée. Rien n’est fusionné.
          </p>
          <label htmlFor={`pr-title-${task.id}`}>
            Titre (facultatif)
            <Input
              id={`pr-title-${task.id}`}
              maxLength={200}
              value={title}
              onChange={(event) => setTitle(event.target.value)}
            />
          </label>
          <Button type="button" disabled={disabled || busy} onClick={() => void submit()}>
            Confirmer l’ouverture
          </Button>
          <Button type="button" variant="outline" onClick={() => setConfirming(false)}>
            Annuler
          </Button>
        </div>
      ) : (
        <Button
          type="button"
          disabled={disabled || busy}
          onClick={() => (pr && pr.state !== "failed" ? void submit() : setConfirming(true))}
        >
          {action}
        </Button>
      )}
      {problem && (
        <p className="agents-problem" role="alert">
          {problem}
        </p>
      )}
    </div>
  );
}
