import type { AccessOverviewView } from "@godseye/contracts";
import { purposeLabels, states } from "@/components/access-labels";
import { Row, Rows } from "@/components/ds/layout";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

type Identity = AccessOverviewView["identities"][number];
type Slot = AccessOverviewView["slots"][number];
type Adapter = AccessOverviewView["adapters"][number];
export type Tone = "ok" | "warn" | "danger" | "decl" | "unk";

const slotTones: Record<string, Tone> = {
  active: "ok",
  staged: "warn",
  empty: "decl",
  unknown: "unk",
  pending: "unk",
  succeeded: "ok",
  failed: "danger",
  revoked: "danger",
};
export const stateTone = (state: string): Tone => slotTones[state] ?? "decl";

/** Status pill following the truth grammar: solid when observed, dashed when declared or unknown. */
export function StatePill({ tone, children }: { tone: Tone; children: string }) {
  return (
    <span className={`pill-status ${tone}`}>
      <span className={`dot ${tone}`} aria-hidden="true" />
      {children}
    </span>
  );
}

/** One service identity: its scope, its slots and the actions it still admits. */
export function ServiceIdentityCard({
  identity,
  slots,
  adapters,
  vaultBlock,
  busy,
  onRevoke,
  onCreateSlot,
  onActivate,
}: {
  identity: Identity;
  slots: Slot[];
  adapters: Adapter[];
  vaultBlock: string | null;
  busy: boolean;
  onRevoke: () => void;
  onCreateSlot: (name: string, reset: () => void) => void;
  onActivate: (slot: Slot, adapterId: string) => void;
}) {
  const active = identity.status === "active";
  return (
    <article className="identity-card" aria-label={`Identité ${identity.name}`}>
      <header className="identity-card-head">
        <div className="ds-row-main">
          <div className="ds-row-title">
            <h3>{identity.name}</h3>
            <StatePill tone={active ? "ok" : "danger"}>{states[identity.status] ?? ""}</StatePill>
          </div>
          <p className="ds-row-meta">
            {purposeLabels[identity.purpose]} · révision {identity.revision}
          </p>
          <p className="ds-row-meta">
            {identity.proofIssued ? "Preuve privée remise" : "Preuve privée à remettre"}
            {identity.workerId ? ` · Worker ${identity.workerId}` : ""}
          </p>
          <p className="ds-row-meta mono">
            {identity.projectId} / {identity.environmentId}
          </p>
        </div>
        <Button variant="outline" size="sm" disabled={busy || !active} onClick={onRevoke}>
          Révoquer l’identité
        </Button>
      </header>
      {identity.upstreamRevocation === "pending" && (
        <p role="status" className="callout">
          La révocation des accès déjà montés reste à effectuer sur le service.
        </p>
      )}
      {slots.length > 0 && (
        <Rows label={`Emplacements de ${identity.name}`}>
          {slots.map((slot) => (
            <Row
              key={slot.id}
              title={
                <>
                  <span>{slot.name}</span>
                  <StatePill tone={stateTone(slot.state)}>{states[slot.state] ?? ""}</StatePill>
                </>
              }
              meta={
                <>
                  Version active {slot.activeVersion ?? "—"} · candidat {slot.stagedVersion ?? "—"}
                  <br />
                  <span className="mono">{slot.id}</span>
                </>
              }
              aside={<SlotAction {...{ slot, adapters, vaultBlock, busy, active, onActivate }} />}
            />
          ))}
        </Rows>
      )}
      <form
        aria-label={`Créer un emplacement pour ${identity.name}`}
        className="identity-slot-form"
        onSubmit={(event) => {
          event.preventDefault();
          const form = event.currentTarget;
          const name = String(new FormData(form).get("name") ?? "");
          onCreateSlot(name, () => form.reset());
        }}
      >
        <div className="ds-field">
          <label htmlFor={`slot-${identity.id}`}>Nom de l’emplacement</label>
          <Input
            id={`slot-${identity.id}`}
            name="name"
            required
            maxLength={80}
            autoComplete="off"
          />
        </div>
        <Button type="submit" variant="outline" disabled={busy || !active}>
          Créer l’emplacement
        </Button>
      </form>
    </article>
  );
}

function SlotAction({
  slot,
  adapters,
  vaultBlock,
  busy,
  active,
  onActivate,
}: {
  slot: Slot;
  adapters: Adapter[];
  vaultBlock: string | null;
  busy: boolean;
  active: boolean;
  onActivate: (slot: Slot, adapterId: string) => void;
}) {
  if (!slot.stagedVersion) return null;
  if (vaultBlock) return <span className="ds-row-meta">{vaultBlock}</span>;
  if (adapters.length === 0)
    return <span className="ds-row-meta">Transition et révocation à qualifier.</span>;
  return (
    <>
      {adapters.map((adapter) => (
        <Button
          key={adapter.id}
          size="sm"
          disabled={busy || !active || slot.state !== "staged"}
          onClick={() => onActivate(slot, adapter.id)}
        >
          Activer via {adapter.id}
        </Button>
      ))}
    </>
  );
}
