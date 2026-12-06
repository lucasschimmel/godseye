import type { AgentChatGrounding, AgentChatGroundingSummaryView } from "@godseye/contracts";

const MARKER = "\n\n<<<GODSEYE_CONTEXT v1 ";

export const groundingOptions: { value: AgentChatGrounding; label: string }[] = [
  { value: "none", label: "aucun" },
  { value: "security", label: "sécurité" },
  { value: "platform", label: "plateforme" },
];

const parts: [keyof AgentChatGroundingSummaryView, string, string][] = [
  ["cves", "CVE", "CVE"],
  ["findings", "vulnérabilité", "vulnérabilités"],
  ["bulletins", "bulletin", "bulletins"],
  ["projects", "projet", "projets"],
  ["incidents", "incident", "incidents"],
  ["deploys", "livraison", "livraisons"],
  ["watches", "veille", "veilles"],
];

/** "contexte : 3 CVE, 5 vulnérabilités" from the server-derived summary of a grounded turn. */
export function groundingLabel(summary: AgentChatGroundingSummaryView): string {
  const items = parts.flatMap(([key, one, many]) => {
    const count = summary[key];
    return typeof count === "number" && count > 0 ? [`${count} ${count > 1 ? many : one}`] : [];
  });
  const text = items.length ? items.join(", ") : "aucune donnée";
  const notes = [
    summary.unavailable.length ? "données indisponibles en partie" : "",
    summary.truncated ? "tronqué" : "",
  ].filter(Boolean);
  return `Contexte ${summary.mode === "security" ? "sécurité" : "plateforme"} : ${text}${
    notes.length ? ` (${notes.join(", ")})` : ""
  }`;
}

/** Owner message and quoted context block of a grounded input, for inert display. */
export function splitGroundedInput(input: string, grounded: boolean) {
  const cut = grounded ? input.lastIndexOf(MARKER) : -1;
  return cut < 0
    ? { message: input, context: null }
    : { message: input.slice(0, cut), context: input.slice(cut + 2) };
}

export function GroundingSelect({
  id,
  value,
  onChange,
  disabled,
}: {
  id: string;
  value: AgentChatGrounding;
  onChange: (value: AgentChatGrounding) => void;
  disabled: boolean;
}) {
  return (
    <label htmlFor={id} className="chat-grounding">
      Contexte :
      <select
        id={id}
        value={value}
        disabled={disabled}
        onChange={(event) =>
          onChange(
            groundingOptions.find((option) => option.value === event.target.value)?.value ?? "none",
          )
        }
      >
        {groundingOptions.map((option) => (
          <option value={option.value} key={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    </label>
  );
}
