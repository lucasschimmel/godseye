import type { OwnerSecurityView } from "@godseye/contracts";
import { useQuery } from "@tanstack/react-query";
import { KeyRound, LogOut } from "lucide-react";
import { useState } from "react";
import { Field, FormActions, Note, Row, Rows, Section } from "@/components/ds/layout";
import { useOwner } from "@/components/owner-gate";
import { Failure, Loading, SubHeading } from "@/components/shared";
import { Button } from "@/components/ui/button";
import { WithReason } from "@/components/with-reason";
import { api, isStepUpRequired, resource, timestamp } from "@/lib/api";
import {
  OWNER_RECOVER_COMMAND,
  OWNER_RECOVER_OFFLINE_COMMAND,
  recoveryCopy,
} from "@/lib/deployment";
import { ownerAuth } from "@/lib/owner";
import { confirmIdentity, withStepUp } from "@/lib/step-up";
import { useDeployment } from "@/lib/use-deployment";
import { StatePill } from "./service-identity";

const LAST_KEY_REASON =
  "Dernière clé d’accès : ajoutez-en une autre avant de la révoquer. La procédure de récupération reste le seul moyen de la remplacer.";
const FORBIDDEN = 403;

async function revoke(kind: "passkeys" | "sessions", id: string) {
  await api(`/owner/${kind}/${id}/revoke`, {
    method: "POST",
    body: "{}",
    headers: { "idempotency-key": crypto.randomUUID() },
  });
}

/**
 * Registers a new passkey. The registration options are refused (403) when the session is not
 * recent; the owner then confirms with an existing key in the shell sheet and the ceremony runs once more.
 */
async function addPasskey(name: string) {
  const register = () => ownerAuth.passkey.addPasskey({ createSession: true, name });
  let result = await register();
  if (result?.error?.status === FORBIDDEN) {
    if (!(await confirmIdentity("Ajouter une clé d’accès"))) return false;
    result = await register();
  }
  if (result?.error) throw new Error("L’enregistrement de la clé n’a pas abouti.");
  return true;
}

/** Owner passkeys, sessions and recovery. Sensitive writes confirm identity at the moment of the action. */
export function OwnerSecurity() {
  const owner = useOwner();
  const deployment = useDeployment();
  const recovery = recoveryCopy(deployment);
  const security = useQuery(resource<OwnerSecurityView>("owner-security", "/owner/security"));
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<Error | null>(null);
  const [message, setMessage] = useState("");
  const [keyName, setKeyName] = useState("");
  async function action(work: () => Promise<void>) {
    setBusy(true);
    setFailure(null);
    setMessage("");
    try {
      await work();
      await security.refetch();
      await owner.refresh();
    } catch (error) {
      if (!isStepUpRequired(error))
        setFailure(error instanceof Error ? error : new Error("L’action n’a pas abouti."));
    } finally {
      setBusy(false);
    }
  }
  const passkeys = security.data?.passkeys ?? [];
  return (
    <div className="section-gap">
      <SubHeading
        eyebrow="IDENTITÉ & AUTORISATIONS"
        title="Accès propriétaire"
        description="Vos clés d’accès et les sessions autorisées à piloter votre infrastructure."
        action={
          <Button variant="outline" onClick={() => void action(owner.logout)} disabled={busy}>
            <LogOut size={15} /> Se déconnecter
          </Button>
        }
      />
      {failure && <Failure error={failure} />}
      {message && (
        <p className="success-message" role="status">
          {message}
        </p>
      )}
      <Note>
        Ajouter ou révoquer une clé, révoquer une session ou approuver une action sensible demande
        une confirmation par clé d’accès de moins de cinq minutes, au moment de l’action.
      </Note>
      {security.isError ? (
        <Failure error={security.error} retry={() => void security.refetch()} />
      ) : !security.data ? (
        <Loading />
      ) : (
        <>
          <Section
            title="Clés d’accès"
            count={passkeys.length}
            description={`Gardez une deuxième clé sur un autre appareil. La dernière ne peut être remplacée que par la procédure de récupération ${deployment.isLocal ? "locale" : "sur le serveur"}.`}
          >
            <Rows label="Clés d’accès">
              {passkeys.map((key) => (
                <Row
                  key={key.id}
                  title={
                    <>
                      <KeyRound size={15} aria-hidden="true" />
                      <span>{key.name}</span>
                    </>
                  }
                  meta={
                    key.createdAt ? `Ajoutée le ${timestamp(key.createdAt)}` : "Date non disponible"
                  }
                  aside={
                    <WithReason reason={passkeys.length <= 1 ? LAST_KEY_REASON : null}>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={busy || passkeys.length <= 1}
                        onClick={() =>
                          void action(async () => {
                            await withStepUp("Révoquer une clé d’accès", () =>
                              revoke("passkeys", key.id),
                            );
                            setMessage("Clé d’accès révoquée.");
                          })
                        }
                      >
                        Révoquer
                      </Button>
                    </WithReason>
                  }
                />
              ))}
            </Rows>
            <form
              className="ds-form passkey-add-form"
              onSubmit={(event) => {
                event.preventDefault();
                void action(async () => {
                  const added = await addPasskey(
                    keyName.trim() || "Clé propriétaire supplémentaire",
                  );
                  if (!added) return;
                  setKeyName("");
                  setMessage("Votre nouvelle clé d’accès est enregistrée.");
                });
              }}
            >
              <Field id="passkey-name" label="Nom de la nouvelle clé" hint="Facultatif.">
                <input
                  id="passkey-name"
                  maxLength={60}
                  placeholder="Clé de secours USB"
                  value={keyName}
                  onChange={(event) => setKeyName(event.target.value)}
                />
              </Field>
              <FormActions>
                <Button type="submit" variant="outline" disabled={busy}>
                  <KeyRound size={14} /> Ajouter une clé d’accès
                </Button>
              </FormActions>
            </form>
          </Section>
          <Section
            title="Sessions actives"
            count={security.data.sessions.length}
            description="Chaque session expire au plus tard huit heures après son ouverture."
          >
            <Rows label="Sessions actives">
              {security.data.sessions.map((session) => (
                <Row
                  key={session.id}
                  title={
                    <>
                      <span>
                        {session.current ? "Cette session" : "Autre session propriétaire"}
                      </span>
                      {session.current && <StatePill tone="ok">Actuelle</StatePill>}
                    </>
                  }
                  meta={`Ouverte le ${timestamp(session.createdAt)} · expire le ${timestamp(session.expiresAt)}`}
                  aside={
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={busy}
                      onClick={() =>
                        void action(async () => {
                          if (session.current) await owner.logout();
                          else
                            await withStepUp("Révoquer une session", () =>
                              revoke("sessions", session.id),
                            );
                        })
                      }
                    >
                      {session.current ? "Déconnecter" : "Révoquer"}
                    </Button>
                  }
                />
              ))}
            </Rows>
          </Section>
        </>
      )}
      <Section title={recovery.title} description={recovery.intro}>
        <code className="ds-command">{OWNER_RECOVER_COMMAND}</code>
        <p className="ds-section-lede">{recovery.offline}</p>
        <code className="ds-command">{OWNER_RECOVER_OFFLINE_COMMAND}</code>
        {recovery.procedure && <Note>Procédures documentées : {recovery.procedure}</Note>}
      </Section>
    </div>
  );
}
