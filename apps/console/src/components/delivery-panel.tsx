import type { CiRunView, DeliveryOverviewView, ProjectDTO } from "@godseye/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { RefreshCw } from "lucide-react";
import { useEffect, useState } from "react";
import { api, resource } from "@/lib/api";
import { useDeployment } from "@/lib/use-deployment";
import { DeliveryResources } from "./delivery-evidence";
import { DeliveryHistory } from "./delivery-history";
import { DeliveryPolicyForm } from "./delivery-policy-form";
import { Disclosure, Section } from "./ds/layout";
import { Failure, Loading } from "./shared";
import { Button } from "./ui/button";

export function DeliveryPanel() {
  const deployment = useDeployment();
  const overview = useQuery({
    ...resource<DeliveryOverviewView>("delivery", "/delivery"),
    refetchInterval: 5000,
  });
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const future =
      overview.data?.previews
        .map((preview) => Date.parse(preview.expiresAt))
        .filter((expiry) => expiry > now) ?? [];
    if (!future.length) return;
    const timer = setTimeout(
      () => setNow(Date.now()),
      Math.max(1, Math.min(86400000, Math.min(...future) - Date.now())),
    );
    return () => clearTimeout(timer);
  }, [overview.data, now]);
  const projects = useQuery(resource<ProjectDTO[]>("projects", "/projects"));
  const ciRuns = useQuery({
    ...resource<CiRunView[]>("ci-runs", "/ci/runs"),
    refetchInterval: 5000,
  });
  const cache = useQueryClient();
  const mutation = useMutation({
    mutationFn: ({ path, body }: { path: string; body: unknown }) =>
      api(path, {
        method: "POST",
        body: JSON.stringify(body),
        headers: { "idempotency-key": crypto.randomUUID() },
      }),
    onSuccess: () => cache.invalidateQueries(),
  });
  if (overview.isPending || projects.isPending) return <Loading />;
  if (overview.isError)
    return <Failure error={overview.error} retry={() => void overview.refetch()} />;
  if (projects.isError)
    return <Failure error={projects.error} retry={() => void projects.refetch()} />;
  const disabled = mutation.isPending;
  // Every delivery command is enforced server-side; a STEP_UP_REQUIRED refusal opens the shell's
  // passkey sheet and replays the command (router.tsx).
  const post = (path: string, body: unknown) => mutation.mutate({ path, body });
  const executing = overview.data.execution !== "unconfigured";
  return (
    <>
      <Section
        title="Déploiements des sites et back-ends"
        actions={
          <Button
            variant="outline"
            disabled={overview.isFetching || ciRuns.isFetching}
            onClick={() =>
              void Promise.all([overview.refetch(), ciRuns.refetch(), projects.refetch()])
            }
          >
            <RefreshCw size={15} />
            Actualiser les livraisons
          </Button>
        }
      >
        <h3 className="recovery-state">
          <span className={`dot ${executing ? "decl" : "unk"}`} aria-hidden="true" />
          {executing
            ? "Fournisseur configuré, contrôles d’admission requis"
            : "Exécution des déploiements indisponible"}
        </h3>
        <ul className="ds-checklist">
          <li>
            <span
              className={`dot ${overview.data.source === "unconfigured" ? "unk" : "ok"}`}
              aria-hidden="true"
            />
            {overview.data.source === "unconfigured"
              ? "La GitHub App n’est pas connectée : aucune branche n’est présentée comme vérifiée."
              : "Chaque construction revérifie l’installation, le dépôt et la tête de branche."}
          </li>
          <li>
            <span className="dot unk" aria-hidden="true" />
            {deployment.isLocal
              ? "Jenkins, agents isolés, runtime Docker, quotas et domaines restent à qualifier. Aucun code n’est exécuté sur cet ordinateur."
              : "Jenkins, agents isolés, runtime Docker, quotas et domaines restent à qualifier sur le serveur dédié."}
          </li>
        </ul>
      </Section>
      {mutation.isError && <Failure error={mutation.error} />}
      {mutation.isSuccess && (
        <p className="success-message" role="status">
          Demande enregistrée. Consultez les preuves et l’état physique ci-dessous.
        </p>
      )}
      <DeliveryHistory
        overview={overview.data}
        projects={projects.data}
        ciRuns={ciRuns.data ?? []}
        now={now}
        disabled={disabled}
        sourceAvailable={overview.data.source === "configured"}
        executionAvailable={overview.data.execution === "configured"}
        post={post}
        policyForm={
          <Disclosure
            label="Nouvelle politique de livraison"
            defaultOpen={overview.data.policies.length === 0}
          >
            <DeliveryPolicyForm
              projects={projects.data}
              disabled={disabled}
              submit={(body) => void post("/delivery/policies", body)}
            />
          </Disclosure>
        }
      />
      <DeliveryResources overview={overview.data} />
    </>
  );
}
