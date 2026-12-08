import {
  USAGE_PRICE_CATALOG,
  USAGE_PRICE_CATALOG_REVISION,
  type UsageCategoriesView,
} from "@godseye/contracts";
import { useState } from "react";
import { type AgentPost, agentProviderLabels } from "./agents-labels";
import { Disclosure, FormActions } from "./ds/layout";
import { Failure } from "./shared";
import { TableScroll } from "./table-scroll";
import { Button } from "./ui/button";

/** Micros per million tokens shown as USD per million tokens. */
const perMillion = (value: number | null) =>
  value === null
    ? "—"
    : `${new Intl.NumberFormat("fr-FR", { maximumFractionDigits: 4 }).format(value / 1_000_000)} $`;
const day = (iso: string) => new Date(iso).toLocaleDateString("fr-FR", { timeZone: "UTC" });
const rateCells = (rates: UsageCategoriesView) => (
  <>
    <td>{perMillion(rates.input)}</td>
    <td>{perMillion(rates.output)}</td>
    <td>{perMillion(rates.cacheRead)}</td>
  </>
);

/**
 * The reviewed price catalog shipped with this release (ADR-027). Applying it records each entry as
 * an immutable price revision; nothing is priced before the owner applies it.
 */
export function PriceCatalogForm({ post, disabled }: { post: AgentPost; disabled: boolean }) {
  const [problem, setProblem] = useState<Error | null>(null);
  const [applied, setApplied] = useState(false);
  const now = Date.now();
  const current = USAGE_PRICE_CATALOG.filter((p) => Date.parse(p.expiresAt) > now);
  return (
    <Disclosure label={`Tarifs revus de cette version (${current.length} modèles)`}>
      <p>
        Prix publics relevés le {day(USAGE_PRICE_CATALOG[0]?.reviewedAt ?? "")} sur les pages
        officielles des fournisseurs, en dollars par million de jetons, palier standard. Les jetons
        de raisonnement sont facturés au tarif de sortie. Au-delà du seuil « long contexte », toute
        la requête passe au tarif supérieur ; le broker refuse les invites qui pourraient le
        franchir.
      </p>
      <TableScroll label="Tableau défilant : tarifs revus">
        <table className="headroom-table">
          <caption className="sr-only">Tarifs revus par modèle</caption>
          <thead>
            <tr>
              <th scope="col">Fournisseur</th>
              <th scope="col">Modèle</th>
              <th scope="col">Entrée</th>
              <th scope="col">Sortie</th>
              <th scope="col">Cache lu</th>
              <th scope="col">Long contexte</th>
              <th scope="col">Expire le</th>
            </tr>
          </thead>
          <tbody>
            {current.map((p) => (
              <tr key={`${p.provider}/${p.model}`}>
                <td>{agentProviderLabels[p.provider]}</td>
                <td>
                  <code>{p.model}</code>
                </td>
                {rateCells(p.ratesMicrosPerMillion)}
                <td>
                  {p.longContext
                    ? `> ${new Intl.NumberFormat("fr-FR").format(p.longContext.aboveInputTokens)} jetons : ${perMillion(p.longContext.ratesMicrosPerMillion.input)} / ${perMillion(p.longContext.ratesMicrosPerMillion.output)}`
                    : "—"}
                </td>
                <td>{day(p.expiresAt)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </TableScroll>
      {problem && <Failure error={problem} />}
      {applied && <p role="status">Tarifs revus enregistrés.</p>}
      <FormActions note="Chaque tarif devient une révision immuable ; réappliquer le même catalogue ne change rien. Les tarifs expirés ne sont pas enregistrés.">
        <Button
          disabled={disabled || current.length === 0}
          onClick={() => {
            setProblem(null);
            setApplied(false);
            post("/usage/prices/catalog", { revision: USAGE_PRICE_CATALOG_REVISION })
              .then(() => setApplied(true))
              .catch((error: unknown) =>
                setProblem(
                  error instanceof Error ? error : new Error("La demande n’a pas été confirmée."),
                ),
              );
          }}
        >
          Appliquer les tarifs revus
        </Button>
      </FormActions>
    </Disclosure>
  );
}
