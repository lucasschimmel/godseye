import type { AgentBillingMode, AgentProviderName } from "@godseye/contracts";
import {
  agentBillingLabels,
  agentBillingModes,
  agentSubscriptionNotes,
  parseAgentBilling,
} from "./agents-labels";
import { Field } from "./ds/layout";

/** Billing choice, shown only when the provider allows more than an API key (OpenAI). */
export function AgentsBillingField({
  prefix,
  provider,
  billing,
  onChange,
}: {
  prefix: string;
  provider: AgentProviderName;
  billing: AgentBillingMode;
  onChange: (billing: AgentBillingMode) => void;
}) {
  const modes = agentBillingModes(provider);
  if (modes.length < 2) return null;
  return (
    <Field
      id={`${prefix}-billing`}
      label="Facturation"
      hint="Clé API : usage facturé au token. Abonnement ChatGPT : usage inclus dans votre forfait."
    >
      <select
        id={`${prefix}-billing`}
        name="billing"
        value={billing}
        onChange={(event) => {
          const next = parseAgentBilling(event.target.value);
          if (next) onChange(next);
        }}
      >
        {modes.map((mode) => (
          <option key={mode} value={mode}>
            {agentBillingLabels[mode]}
          </option>
        ))}
      </select>
    </Field>
  );
}

/** The caveats the owner accepts when choosing subscription billing. */
export function AgentsSubscriptionNote() {
  return (
    <ul className="agents-subscription-note" aria-label="Conditions de l’abonnement ChatGPT">
      {agentSubscriptionNotes.map((note) => (
        <li key={note}>{note}</li>
      ))}
    </ul>
  );
}
