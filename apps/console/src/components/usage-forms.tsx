import {
  ImportUsageInvoice,
  type ProjectDTO,
  PutUsageBudget,
  PutUsagePrice,
  USAGE_CATEGORIES,
  type UsageBudgetView,
} from "@godseye/contracts";
import { useId, useState } from "react";
import type { AgentPost } from "./agents-labels";
import { Disclosure, Field, FieldGrid, FormActions } from "./ds/layout";
import { Failure } from "./shared";
import { micros } from "./telemetry-shared";
import { Button } from "./ui/button";

type FormProps = { post: AgentPost; disabled: boolean };

/** Text, number or date input stacked under its label. Names double as ids within one form. */
function Input({
  scope,
  name,
  label,
  type = "text",
  required = true,
  value,
  hint,
}: {
  scope: string;
  name: string;
  label: string;
  type?: string;
  required?: boolean;
  value?: string | number;
  hint?: string;
}) {
  const id = `${scope}-${name}`;
  return (
    <Field id={id} label={label} hint={hint}>
      <input
        id={id}
        name={name}
        type={type}
        required={required}
        defaultValue={value}
        step={type === "number" ? "1" : undefined}
        min={type === "number" ? "0" : undefined}
      />
    </Field>
  );
}
function ProviderSelect({ scope }: { scope: string }) {
  return (
    <Field id={`${scope}-provider`} label="Fournisseur">
      <select id={`${scope}-provider`} name="provider">
        <option value="openai">OpenAI</option>
        <option value="anthropic">Anthropic</option>
      </select>
    </Field>
  );
}
function ProjectSelect({
  scope,
  projects,
  value,
}: {
  scope: string;
  projects: ProjectDTO[];
  value?: string;
}) {
  return (
    <Field id={`${scope}-project`} label="Projet">
      <select id={`${scope}-project`} name="projectId" required defaultValue={value ?? ""}>
        <option value="" disabled>
          Choisir un projet
        </option>
        {projects.map((p) => (
          <option value={p.id} key={p.id}>
            {p.name}
          </option>
        ))}
      </select>
    </Field>
  );
}
function useFormAction(post: AgentPost) {
  const [problem, setProblem] = useState<Error | null>(null);
  const [success, setSuccess] = useState(false);
  return {
    problem,
    success,
    run: async (action: () => Promise<unknown>) => {
      setProblem(null);
      setSuccess(false);
      try {
        await action();
        setSuccess(true);
      } catch (error) {
        setProblem(error instanceof Error ? error : new Error("La demande n’a pas été confirmée."));
      }
    },
    post,
  };
}
function FormFeedback({ action }: { action: ReturnType<typeof useFormAction> }) {
  return (
    <>
      {action.problem && <Failure error={action.problem} />}
      {action.success && <p role="status">Enregistrement confirmé.</p>}
    </>
  );
}

export function BudgetForm({
  projects,
  budgets,
  post,
  disabled,
}: FormProps & { projects: ProjectDTO[]; budgets: UsageBudgetView[] }) {
  const [selected, select] = useState("");
  const budget = budgets.find((b) => b.id === selected);
  const action = useFormAction(post);
  const scope = useId();
  return (
    <Disclosure label="Limites de consommation" defaultOpen={budgets.length === 0}>
      <fieldset className="ds-form usage-budget-group" aria-label="Limites de consommation">
        <Field
          id={`${scope}-budget`}
          label="Budget à modifier"
          hint="Si une autre session modifie ce budget, les champs repartent de la nouvelle révision."
        >
          <select id={`${scope}-budget`} value={selected} onChange={(e) => select(e.target.value)}>
            <option value="">Nouveau budget</option>
            {budgets.map((b) => (
              <option key={b.id} value={b.id}>
                {b.scope} · {b.scopeId} · révision {b.revision}
              </option>
            ))}
          </select>
        </Field>
        <form
          key={`${selected || "new"}:${budget?.revision ?? 0}`}
          className="ds-form"
          onSubmit={(e) => {
            e.preventDefault();
            const f = new FormData(e.currentTarget);
            void action.run(async () => {
              const projectId = String(f.get("projectId"));
              const budgetScope = String(f.get("scope"));
              const parsed = PutUsageBudget.safeParse({
                projectId,
                scope: budgetScope,
                scopeId: budgetScope === "project" ? projectId : String(f.get("scopeId")),
                expectedRevision: Number(f.get("expectedRevision")),
                limitMicros: Number(f.get("limitMicros")),
                windowSeconds: Number(f.get("windowSeconds")),
                maxRuns: Number(f.get("maxRuns")),
                maxConcurrent: Number(f.get("maxConcurrent")),
              });
              if (!parsed.success)
                throw new Error(
                  "Vérifiez le périmètre, les limites entières et la fenêtre (60 à 2678400 secondes).",
                );
              await post("/usage/budgets", parsed.data, "PUT");
            });
          }}
        >
          <input type="hidden" name="expectedRevision" defaultValue={budget?.revision ?? 0} />
          <FieldGrid>
            <ProjectSelect scope={scope} projects={projects} value={budget?.projectId} />
            <Field id={`${scope}-scope`} label="Périmètre">
              <select id={`${scope}-scope`} name="scope" defaultValue={budget?.scope ?? "project"}>
                <option value="project">Projet</option>
                <option value="profile">Profil</option>
                <option value="runner">Runner</option>
              </select>
            </Field>
            <Input
              scope={scope}
              name="scopeId"
              label="Profil ou runner (codex / claude-code)"
              value={budget?.scopeId}
              required={false}
            />
          </FieldGrid>
          <FieldGrid dense>
            <Input
              scope={scope}
              name="limitMicros"
              label="Plafond (µUSD)"
              type="number"
              value={budget?.limitMicros}
            />
            <Input
              scope={scope}
              name="windowSeconds"
              label="Fenêtre (secondes)"
              type="number"
              value={budget?.windowSeconds}
            />
            <Input
              scope={scope}
              name="maxRuns"
              label="Exécutions par fenêtre"
              type="number"
              value={budget?.maxRuns}
            />
            <Input
              scope={scope}
              name="maxConcurrent"
              label="Exécutions simultanées"
              type="number"
              value={budget?.maxConcurrent}
            />
          </FieldGrid>
          <FormActions
            note={
              <>
                Révision attendue : {budget?.revision ?? 0}.
                {budget &&
                  ` Dépensé ${micros(budget.spentMicros)}, réservé ${micros(budget.reservedMicros)}.`}
              </>
            }
          >
            <Button disabled={disabled}>Enregistrer les limites</Button>
          </FormActions>
        </form>
        <FormFeedback action={action} />
      </fieldset>
    </Disclosure>
  );
}

export function PriceForm({ post, disabled }: FormProps) {
  const action = useFormAction(post);
  const scope = useId();
  return (
    <Disclosure label="Ajouter une révision tarifaire">
      <form
        className="ds-form"
        aria-label="Ajouter une révision tarifaire"
        onSubmit={(e) => {
          e.preventDefault();
          const f = new FormData(e.currentTarget);
          void action.run(async () => {
            const rates = Object.fromEntries(
              USAGE_CATEGORIES.map((k) => [k, f.get(k) === "" ? null : Number(f.get(k))]),
            );
            const ttl = String(f.get("cacheWriteTtl"));
            const result = PutUsagePrice.safeParse({
              provider: f.get("provider"),
              model: f.get("model"),
              currency: "USD",
              revision: f.get("revision"),
              source: f.get("source"),
              reviewedAt: new Date(String(f.get("reviewedAt"))).toISOString(),
              expiresAt: new Date(String(f.get("expiresAt"))).toISOString(),
              ratesMicrosPerMillion: rates,
              ...(ttl ? { cacheWriteTtl: ttl } : {}),
            });
            if (!result.success)
              throw new Error(
                "Vérifiez les tarifs entiers, la source et une expiration postérieure à la revue.",
              );
            await post("/usage/prices", result.data);
          });
        }}
      >
        <FieldGrid>
          <ProviderSelect scope={scope} />
          <Input scope={scope} name="model" label="Modèle exact" />
          <Input scope={scope} name="revision" label="Révision" />
          <Input scope={scope} name="source" label="Source du tarif" />
          <Input scope={scope} name="reviewedAt" label="Revu le" type="datetime-local" />
          <Input scope={scope} name="expiresAt" label="Expire le" type="datetime-local" />
          <Field id={`${scope}-ttl`} label="TTL écriture cache">
            <select id={`${scope}-ttl`} name="cacheWriteTtl">
              <option value="">Non renseigné</option>
              <option value="5m">5 minutes</option>
              <option value="1h">1 heure</option>
            </select>
          </Field>
        </FieldGrid>
        <FieldGrid dense>
          {USAGE_CATEGORIES.map((k) => (
            <Input
              key={k}
              scope={scope}
              name={k}
              label={`${k} · µUSD / million`}
              type="number"
              required={false}
            />
          ))}
        </FieldGrid>
        <FormActions note="Une catégorie vide reste inconnue ; zéro signifie gratuit. Aucun modèle par défaut n’est modifié.">
          <Button disabled={disabled}>Ajouter le tarif</Button>
        </FormActions>
      </form>
      <FormFeedback action={action} />
    </Disclosure>
  );
}

export function InvoiceForm({ projects, post, disabled }: FormProps & { projects: ProjectDTO[] }) {
  const action = useFormAction(post);
  const scope = useId();
  const [rows, setRows] = useState(["initial-line"]);
  return (
    <Disclosure label="Importer une facture">
      <form
        className="ds-form"
        aria-label="Importer une facture"
        onSubmit={(e) => {
          e.preventDefault();
          const f = new FormData(e.currentTarget);
          void action.run(async () => {
            const result = ImportUsageInvoice.safeParse({
              projectId: f.get("projectId"),
              provider: f.get("provider"),
              currency: "USD",
              invoiceId: f.get("invoiceId"),
              source: f.get("source"),
              periodStart: new Date(String(f.get("periodStart"))).toISOString(),
              periodEnd: new Date(String(f.get("periodEnd"))).toISOString(),
              lines: rows.map((id) => ({
                lineId: f.get(`line-${id}`),
                attemptId: f.get(`attempt-${id}`) || null,
                amountMicros: Number(f.get(`amount-${id}`)),
              })),
            });
            if (!result.success)
              throw new Error("Vérifiez le projet, les dates et chaque ligne de facture.");
            await post("/usage/invoices", result.data);
          });
        }}
      >
        <FieldGrid>
          <ProjectSelect scope={scope} projects={projects} />
          <ProviderSelect scope={scope} />
          <Input scope={scope} name="invoiceId" label="Identifiant facture" />
          <Field id={`${scope}-source`} label="Origine">
            <select id={`${scope}-source`} name="source">
              <option value="operator-import">Import opérateur</option>
              <option value="fixture">Données de test</option>
            </select>
          </Field>
          <Input scope={scope} name="periodStart" label="Début de période" type="datetime-local" />
          <Input scope={scope} name="periodEnd" label="Fin de période" type="datetime-local" />
        </FieldGrid>
        {rows.map((id, i) => (
          <fieldset key={id} className="usage-invoice-line">
            <legend>Ligne {i + 1}</legend>
            <FieldGrid dense>
              <Input scope={scope} name={`line-${id}`} label="Identifiant de ligne" />
              <Input
                scope={scope}
                name={`attempt-${id}`}
                label="Tentative liée (facultatif)"
                required={false}
              />
              <Input scope={scope} name={`amount-${id}`} label="Montant (µUSD)" type="number" />
            </FieldGrid>
            <Button
              type="button"
              variant="outline"
              disabled={rows.length === 1}
              onClick={() => setRows(rows.filter((r) => r !== id))}
            >
              Retirer cette ligne
            </Button>
          </fieldset>
        ))}
        <FormActions note="Données déclarées : aucune vérification du compte fournisseur.">
          <Button
            type="button"
            variant="outline"
            disabled={rows.length >= 500}
            onClick={() => setRows([...rows, crypto.randomUUID()])}
          >
            Ajouter une ligne
          </Button>
          <Button disabled={disabled}>Importer la facture</Button>
        </FormActions>
      </form>
      <FormFeedback action={action} />
    </Disclosure>
  );
}
