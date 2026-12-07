import type { NotificationChannelKind, NotificationChannelView } from "@godseye/contracts";

export interface NotificationKindInfo {
  /** Short name shown in the kind selector and on each channel. */
  label: string;
  /** One line under the kind in the selector. */
  summary: string;
  /** What the kind does, in plain French, with the honest limits of its confirmation. */
  explanation: string;
  urlLabel: string;
  urlPlaceholder: string;
  urlHelp: string;
  /** Whether this kind can sign requests with a shared secret. */
  signable: boolean;
}

/** One entry per channel kind; adding a kind to the contracts forces an entry here. */
export const KIND_INFO: Record<NotificationChannelKind, NotificationKindInfo> = {
  webhook: {
    label: "Webhook classique",
    summary: "JSON vers une adresse https que vous contrôlez, signature HMAC facultative.",
    explanation:
      "Envoie un message JSON vers une adresse https publique que vous contrôlez, avec une signature HMAC facultative que le récepteur peut vérifier. C’est le canal d’origine : il reste inchangé. « Confirmé » veut dire que le récepteur a répondu 2xx, pas qu’une personne a lu le message.",
    urlLabel: "Adresse https du webhook",
    urlPlaceholder: "https://hooks.exemple.org/…",
    urlHelp: "Port 443 uniquement ; les adresses privées, locales ou internes sont refusées.",
    signable: true,
  },
  discord: {
    label: "Discord",
    summary: "Message dans un salon Discord, via un webhook entrant.",
    explanation:
      "Publie un message dans un salon Discord grâce à un webhook entrant : titre, couleur selon la gravité, projet concerné et texte factuel. « Confirmé » veut dire que Discord a répondu 2xx. Si la connexion coupe après l’envoi, le résultat est « inconnu » : le message a peut-être été publié. Le salon n’est pas lu en retour.",
    urlLabel: "Adresse du webhook Discord",
    urlPlaceholder: "https://discord.com/api/webhooks/…",
    urlHelp:
      "Au format exact https://discord.com/api/webhooks/<id>/<jeton> (ou discordapp.com), sans rien après le jeton. L’adresse contient un secret : elle est chiffrée et seuls l’hôte et les 4 derniers caractères de l’identifiant sont réaffichés.",
    signable: false,
  },
};

export const BINDING_EXPLANATION =
  "Un canal lié à un projet ne reçoit que les messages de ce projet. Un canal global reçoit ceux de tous les projets, ainsi que les messages sans projet.";

/** One-line description of where a channel lands: kind, host, short reference and binding. */
export function channelSummary(channel: NotificationChannelView): string {
  const parts = [
    KIND_INFO[channel.kind].label,
    channel.hint ? `${channel.host} · identifiant …${channel.hint}` : channel.host,
  ];
  if (channel.signed) parts.push("signé (HMAC)");
  parts.push(channel.projectName ? `projet « ${channel.projectName} »` : "tous les projets");
  return parts.join(" · ");
}
