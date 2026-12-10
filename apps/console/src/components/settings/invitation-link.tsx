import { Check, Copy, Link2 } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { invitationLink } from "@/lib/accounts";
import { timestamp } from "@/lib/api";

/**
 * A freshly issued activation link. It is shown once: the server keeps only its digest, so a lost
 * link is replaced by issuing a new one (which invalidates this one).
 */
export function InvitationLink({
  name,
  ticket,
  expiresAt,
  onDismiss,
}: {
  name: string;
  ticket: string;
  expiresAt: string;
  onDismiss: () => void;
}) {
  const link = invitationLink(ticket);
  const [copied, setCopied] = useState(false);
  return (
    <section className="invitation-link" aria-label={`Lien d’activation de ${name}`}>
      <header>
        <Link2 size={16} aria-hidden="true" />
        <strong>Lien d’activation pour {name}</strong>
      </header>
      <p className="small dim">
        Transmettez ce lien à la personne par un canal privé. Il ouvre l’enregistrement de sa clé
        d’accès, ne sert qu’une fois et expire le {timestamp(expiresAt)}. Il ne sera plus affiché
        ensuite.
      </p>
      <div className="invitation-copy">
        <input
          readOnly
          value={link}
          aria-label="Lien d’activation"
          onFocus={(e) => e.target.select()}
        />
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() =>
            void navigator.clipboard.writeText(link).then(
              () => setCopied(true),
              () => setCopied(false),
            )
          }
        >
          {copied ? <Check size={14} /> : <Copy size={14} />}
          {copied ? "Copié" : "Copier"}
        </Button>
        <Button type="button" variant="ghost" size="sm" onClick={onDismiss}>
          J’ai transmis le lien
        </Button>
      </div>
    </section>
  );
}
