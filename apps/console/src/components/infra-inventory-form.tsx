import type {
  DeclareInventoryInput,
  InfrastructureCapacityInput,
  InfrastructureOverviewView,
} from "@godseye/contracts";
import { useId, useState } from "react";
import { Field, FieldGrid, FormActions } from "@/components/ds/layout";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { serverInventory, serverInventoryBasis } from "@/lib/infra-server-inventory";

const capacities = ["cpuMilliCores", "memoryMiB", "storageGiB", "pids"] as const;
const labels = {
  cpuMilliCores: "CPU (millicœurs)",
  memoryMiB: "Mémoire (MiB)",
  storageGiB: "Stockage (GiB)",
  pids: "Plafond PID",
};
const capacity = (
  cpuMilliCores: number,
  memoryMiB: number,
  storageGiB: number,
  pids: number,
): InfrastructureCapacityInput => ({ cpuMilliCores, memoryMiB, storageGiB, pids });
const plannedInventory: DeclareInventoryInput = {
  expectedRevision: 0,
  host: {
    name: "Hôte dédié prévu",
    capacity: capacity(8000, 65536, 960, 65536),
    headroom: capacity(1000, 4096, 32, 1024),
  },
  guests: [
    { role: "professional", capacity: capacity(4000, 40960, 512, 32768) },
    { role: "games", capacity: capacity(2000, 16384, 256, 8192) },
  ],
  pool: {
    capacity: capacity(3500, 32768, 400, 16384),
    headroom: capacity(500, 2048, 16, 256),
    ipv4Pool: "10.80.0.0/16",
    ipv6Pool: "fd80:4753:4500::/48",
  },
  publicIpv4Count: 1,
};
const guestLabels = {
  professional: "VM professionnelle",
  games: "VM jeux",
  task: "VM tâche jetable",
} as const;

/** Four capacity inputs under one legend; each input keeps a full accessible name. */
function CapacityFields({
  label,
  value,
  onChange,
}: {
  label: string;
  value: InfrastructureCapacityInput;
  onChange: (next: InfrastructureCapacityInput) => void;
}) {
  const prefix = useId();
  return (
    <fieldset className="ds-fieldset">
      <legend>{label}</legend>
      <FieldGrid dense>
        {capacities.map((field) => (
          <Field key={field} id={`${prefix}-${field}`} label={labels[field]}>
            <Input
              id={`${prefix}-${field}`}
              aria-label={`${label} · ${labels[field]}`}
              type="number"
              min="1"
              required
              value={value[field]}
              onChange={(event) => onChange({ ...value, [field]: Number(event.target.value) })}
            />
          </Field>
        ))}
      </FieldGrid>
    </fieldset>
  );
}

export function InfrastructureInventoryForm({
  overview,
  disabled,
  save,
  serverDefaults = false,
}: {
  overview: InfrastructureOverviewView;
  disabled: boolean;
  save: (input: DeclareInventoryInput) => Promise<void>;
  /** Pre-fill from the facts recorded on the dedicated server instead of generic planning values. */
  serverDefaults?: boolean;
}) {
  const prefilled = serverDefaults && !overview.desired;
  const [draft, setDraft] = useState<DeclareInventoryInput>(() =>
    structuredClone(overview.desired ?? (serverDefaults ? serverInventory : plannedInventory)),
  );
  const setHost = (host: Partial<DeclareInventoryInput["host"]>) =>
    setDraft({ ...draft, host: { ...draft.host, ...host } });
  const setPool = (pool: Partial<DeclareInventoryInput["pool"]>) =>
    setDraft({ ...draft, pool: { ...draft.pool, ...pool } });
  return (
    <form
      className="ds-form"
      onSubmit={(event) => {
        event.preventDefault();
        void save({ ...draft, expectedRevision: overview.revision });
      }}
    >
      {prefilled && (
        <div className="infra-basis" data-testid="inventory-basis">
          <ul className="ds-checklist">
            {serverInventoryBasis.measured.map((line) => (
              <li key={line}>
                <span className="dot ok" aria-hidden="true" />
                {line}
              </li>
            ))}
          </ul>
          <p className="ds-note">{serverInventoryBasis.commitment}</p>
          <p className="ds-note">{serverInventoryBasis.proposals}</p>
        </div>
      )}
      <Field id="infra-host-name" label="Nom de l’hôte">
        <Input
          id="infra-host-name"
          required
          value={draft.host.name}
          onChange={(event) => setHost({ name: event.target.value })}
        />
      </Field>
      <CapacityFields
        label="Hôte physique"
        value={draft.host.capacity}
        onChange={(next) => setHost({ capacity: next })}
      />
      <CapacityFields
        label="Marge hôte"
        value={draft.host.headroom}
        onChange={(next) => setHost({ headroom: next })}
      />
      {draft.guests.map((guest, index) => (
        <CapacityFields
          key={guest.role}
          label={guestLabels[guest.role]}
          value={guest.capacity}
          onChange={(next) =>
            setDraft({
              ...draft,
              guests: draft.guests.map((item, position) =>
                position === index ? { ...item, capacity: next } : item,
              ),
            })
          }
        />
      ))}
      <label className="ds-choice ds-choice-inline">
        <input
          type="checkbox"
          checked={draft.guests.some((guest) => guest.role === "task")}
          onChange={(event) =>
            setDraft({
              ...draft,
              guests: event.target.checked
                ? [...draft.guests, { role: "task", capacity: capacity(500, 1024, 16, 256) }]
                : draft.guests.filter((guest) => guest.role !== "task"),
            })
          }
        />
        <strong>Prévoir une VM tâche jetable</strong>
      </label>
      <CapacityFields
        label="Pool professionnel"
        value={draft.pool.capacity}
        onChange={(next) => setPool({ capacity: next })}
      />
      <CapacityFields
        label="Marge du pool"
        value={draft.pool.headroom}
        onChange={(next) => setPool({ headroom: next })}
      />
      <FieldGrid>
        <Field id="infra-ipv4-pool" label="Pool IPv4 privé">
          <Input
            id="infra-ipv4-pool"
            value={draft.pool.ipv4Pool}
            required
            onChange={(event) => setPool({ ipv4Pool: event.target.value })}
          />
        </Field>
        <Field id="infra-ipv6-pool" label="Pool IPv6 ULA">
          <Input
            id="infra-ipv6-pool"
            value={draft.pool.ipv6Pool}
            required
            onChange={(event) => setPool({ ipv6Pool: event.target.value })}
          />
        </Field>
        <Field id="infra-ipv4-count" label="IPv4 publiques prévues">
          <select
            id="infra-ipv4-count"
            value={draft.publicIpv4Count}
            onChange={(event) =>
              setDraft({ ...draft, publicIpv4Count: Number(event.target.value) as 1 | 2 })
            }
          >
            <option value="1">1 · référence</option>
            <option value="2">2 · exception justifiée</option>
          </select>
        </Field>
        {draft.publicIpv4Count === 2 && (
          <Field id="infra-second-ipv4" label="Justification de la seconde IPv4">
            <Input
              id="infra-second-ipv4"
              required
              minLength={10}
              value={draft.secondIpv4Justification ?? ""}
              onChange={(event) =>
                setDraft({ ...draft, secondIpv4Justification: event.target.value })
              }
            />
          </Field>
        )}
      </FieldGrid>
      <FormActions
        note={
          prefilled
            ? "Valeurs relevées sur ce serveur, à confirmer. La déclaration n’accorde aucune qualification."
            : "Valeurs de planification. La déclaration ne mesure aucun serveur et n’accorde aucune qualification."
        }
      >
        <Button disabled={disabled} type="submit">
          Enregistrer l’inventaire souhaité
        </Button>
      </FormActions>
    </form>
  );
}
