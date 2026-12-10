import {
  type ApiErrorBody,
  CONTROL_API_HEADER,
  LOCAL_DEFAULTS,
  parseControlResponse,
} from "@godseye/contracts";
import { queryOptions } from "@tanstack/react-query";
import { ownerAuthenticationRequired } from "./owner";

const messages: Record<string, string> = {
  SLUG_CONFLICT: "Cet identifiant de projet est déjà utilisé.",
  INVALID_INPUT: "Vérifiez les champs du formulaire.",
  AGENT_PROFILE_LIMIT: "La limite de profils Hermès est atteinte.",
  AGENT_PROFILE_EXISTS: "Ce rôle possède déjà un profil dans cet environnement.",
  AGENT_PROFILE_STALE:
    "Le projet, l’environnement ou la politique ont changé. Reconfigurez le profil.",
  AGENT_PROFILE_PAUSED: "Ce profil Hermès est en pause.",
  AGENT_MODEL_UNAFFORDABLE:
    "La réservation maximale ne couvre pas une seule requête à ce prix. Augmentez-la ou réduisez le plafond de sortie.",
  AGENT_MODEL_UNPRICED:
    "Ce fournisseur et ce modèle n’ont pas de prix revu et non expiré. Enregistrez un prix avant de l’utiliser.",
  AGENT_BILLING_UNSUPPORTED:
    "Ce fournisseur n’accepte pas ce mode de facturation. Seul OpenAI peut utiliser un abonnement ChatGPT.",
  AGENT_SUBSCRIPTION_MODEL_UNSUPPORTED:
    "Ce modèle ne fait pas partie de la liste revue de l’abonnement ChatGPT.",
  AGENT_SUBSCRIPTION_SIGNIN_REQUIRED:
    "La connexion à l’abonnement ChatGPT a expiré ou a été révoquée. Reconnectez-vous puis réécrivez la liaison.",
  AGENT_BUSY:
    "Une tâche en cours ou incertaine conserve ce profil. Vérifiez son résultat avant de continuer.",
  AGENT_TASK_LIMIT: "La capacité de l’historique des tâches est atteinte.",
  CHAT_LIMIT: "La capacité des conversations ou des messages est atteinte.",
  PROPOSAL_EXPIRED: "Cette demande a expiré. Préparez une nouvelle demande d’approbation.",
  PROPOSAL_STALE: "Le plan ou son périmètre a changé. Préparez une nouvelle demande.",
  APPROVAL_MISMATCH: "La demande ne correspond plus à l’empreinte du plan présenté.",
  BUDGET_EXCEEDED:
    "La réservation dépasse le budget disponible du projet. Vérifiez son plafond et les tâches en cours.",
  BUDGET_IN_USE: "Le plafond doit conserver les dépenses et réservations déjà engagées.",
  BACKEND_HELD: "Cet environnement est suspendu ou protégé. Son backend ne peut pas être activé.",
  REVISION_CONFLICT: "Le projet a changé. Actualisez avant de réessayer.",
  CAPABILITY_UNAVAILABLE: "Ce service doit d’abord être connecté et qualifié.",
  NOT_FOUND: "Ce projet est introuvable.",
  UNAUTHENTICATED: "Connectez-vous avec votre clé d’accès propriétaire.",
  STEP_UP_REQUIRED: "Confirmez votre identité avec une clé d’accès avant cette action.",
  LAST_PASSKEY: "Ajoutez une autre clé d’accès avant de supprimer celle-ci.",
  NAME_CONFLICT: "Ce nom d’environnement existe déjà.",
  INVALID_EXPIRY: "Choisissez une expiration dans les trente prochains jours.",
  ENVIRONMENT_LIMIT: "Ce projet possède déjà huit aperçus persistants.",
  ENVIRONMENT_EXPIRED: "Cet aperçu a expiré. Modifiez sa date avant de continuer.",
  CAPACITY_EXCEEDED: "Les limites de l’environnement ou la capacité disponible sont dépassées.",
  ENVIRONMENT_ALLOCATED: "Cet environnement conserve une allocation active ou incertaine.",
  OBSERVATION_CHANGED: "Les mesures d’infrastructure ont changé. Préparez un nouveau profil.",
  PLAN_TAMPERED: "Le profil ne correspond plus à la demande approuvée.",
  INVALID_DATABASE_STATE: "L’état vérifié de la base ne permet pas cette action.",
  SOURCE_REQUIRED: "Associez un dépôt GitHub à ce projet avant de créer une politique.",
  SOURCE_UNAVAILABLE: "La vérification GitHub est indisponible. Aucun code n’a été autorisé.",
  SOURCE_REJECTED:
    "La source ne correspond pas au dépôt, à l’installation ou à la pull request autorisés.",
  STALE_HEAD: "La branche a changé. Synchronisez GitHub pour préparer la version actuelle.",
  NO_CURRENT_RELEASE: "Cet environnement n’a aucune version courante à redéployer.",
  POLICY_REQUIRED:
    "Aucune politique de livraison en cours : enregistrez-en une avant de redéployer.",
  RECOVERY_HOLD: "Cet environnement est en restauration : aucune livraison n’est possible.",
  POLICY_REVOKED: "Cette politique de livraison est révoquée ou expirée.",
  POLICY_STALE: "Le projet ou son association GitHub a changé. Enregistrez une nouvelle politique.",
  DELIVERY_BUSY: "Cet environnement conserve une livraison ou un résultat incertain à réconcilier.",
  DELIVERY_HOLD:
    "Cette preview est expirée ou en cours d’arrêt. Elle ne peut plus recevoir d’accès ordinaire.",
  PREVIEW_CLOSED: "Cette preview est expirée, fermée ou en cours de vérification.",
  PREVIEW_OPEN:
    "La pull request est actuellement ouverte. Son arrêt automatique n’est pas autorisé.",
  PREVIEW_LIMIT:
    "La limite de previews conserve aussi les cellules dont l’arrêt n’est pas confirmé.",
  MIGRATION_APPROVAL_REQUIRED:
    "Une migration destructive exige l’approbation exacte et récente du propriétaire.",
  MIGRATION_LOCKED:
    "Une migration de cet environnement est tenue ou incertaine. Réconciliez-la d’abord.",
  MIGRATION_NOT_BACKWARD_COMPATIBLE:
    "Retour d’image exclu : une migration ultérieure n’est pas rétrocompatible.",
  SCAN_GATE_FAILED: "L’analyse de sécurité dépasse le seuil de gravité de la politique.",
  ARTIFACT_REJECTED:
    "L’artefact ne satisfait pas les contrôles, la provenance ou la configuration actuels.",
  DEFINITION_PAUSED: "Ce job est en pause. Reprenez-le avant de le déclencher.",
  INVALID_CRON: "L’expression cron n’est pas un calendrier UTC valide.",
  INVALID_TRANSITION: "Cette exécution n’est plus modifiable dans son état actuel.",
  PROJECT_SUSPENDED: "Ce projet est suspendu. Aucun job ne peut y être enregistré ou démarré.",
  ROLLBACK_REJECTED: "Ce déploiement précédent n’est pas éligible à un retour d’image.",
  INVALID_LIFECYCLE: "L’état actuel du projet ne permet pas cette action.",
  EXPORT_REQUIRED: "Exportez d’abord la révision actuelle du projet avant la quarantaine.",
  LIFECYCLE_BLOCKED: "Des opérations non résolues bloquent cette étape. Réconciliez-les d’abord.",
  PROJECT_QUARANTINED: "Ce projet est en quarantaine ou purgé : ses réglages sont figés.",
  PURGE_BLOCKED:
    "La purge est refusée : délai de quarantaine en cours ou ressources physiques restantes.",
  SLUG_MISMATCH: "L’identifiant saisi ne correspond pas à ce projet.",
  FORBIDDEN: "Votre compte n’a pas accès à cette action.",
  ACCOUNT_ADMINISTRATION_FORBIDDEN:
    "Seul le propriétaire gère les administrateurs ; les administrateurs gèrent les membres.",
  OWNER_ACCOUNT_PROTECTED:
    "Le compte propriétaire ne se gère que par l’enrôlement et la récupération locaux.",
  SELF_ADMINISTRATION_FORBIDDEN:
    "Un autre administrateur doit modifier le rôle ou l’état de votre propre compte.",
  ACCOUNT_ENROLLED:
    "Ce compte est déjà activé. Réinitialisez son accès pour émettre une nouvelle invitation.",
  ACCOUNT_SUSPENDED: "Ce compte est suspendu. Réactivez-le d’abord.",
  PROJECT_NOT_FOUND: "Un des projets attribués n’existe plus. Actualisez la liste.",
  IDEMPOTENCY_CONFLICT: "Cette demande a déjà été utilisée avec d’autres paramètres.",
  JENKINS_REFUSED: "Jenkins n’a pas accepté la demande de build. Consultez Jenkins puis réessayez.",
};

/** A refused API call; `code` is the stable server error code (for example STEP_UP_REQUIRED). */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export function isStepUpRequired(error: unknown): boolean {
  return error instanceof ApiError && error.code === "STEP_UP_REQUIRED";
}

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${LOCAL_DEFAULTS.apiBase}${path}`, {
    ...init,
    headers: { "content-type": "application/json", ...init?.headers },
  });
  if (!response.ok) {
    if (response.status === 401) ownerAuthenticationRequired();
    const payload = (await response.json()) as ApiErrorBody;
    throw new ApiError(
      messages[payload.error.code] ?? "L’action n’a pas abouti. Réessayez ou consultez le journal.",
      payload.error.code,
      response.status,
    );
  }
  return parseControlResponse<T>(
    init?.method ?? "GET",
    path,
    await response.json(),
    response.headers.get(CONTROL_API_HEADER) ?? "",
  );
}

export function resource<T>(key: string, path: string) {
  return queryOptions({
    queryKey: [key],
    queryFn: () => api<T>(path),
    enabled: typeof window !== "undefined",
    retry: 1,
  });
}

export function timestamp(value: string) {
  return new Intl.DateTimeFormat("fr-FR", {
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(value));
}
