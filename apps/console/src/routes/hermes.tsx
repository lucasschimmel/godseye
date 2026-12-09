import { createFileRoute } from "@tanstack/react-router";
import { AgentsPanel } from "@/components/agents-panel";
import { type HermesSearch, parseHermesSearch } from "@/lib/hermes-search";
import { HERMES_VIEWS, type HermesView } from "@/lib/hermes-views";

export const Route = createFileRoute("/hermes")({
  validateSearch: (search: Record<string, unknown>): HermesSearch<HermesView> =>
    parseHermesSearch(search, HERMES_VIEWS),
  component: Hermes,
});

function Hermes() {
  const { vue = "conversations", prefill, grounding, finding, cve } = Route.useSearch();
  return (
    <AgentsPanel view={vue} prefill={prefill} grounding={grounding} finding={finding} cve={cve} />
  );
}
