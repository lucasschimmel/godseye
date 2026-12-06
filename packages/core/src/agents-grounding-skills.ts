import {
  AGENT_ROLES,
  AGENT_SKILL_IDS,
  type AgentProfileView,
  type AgentSkillId,
  type AgentSkillSelectionInput,
} from "@godseye/contracts";
import catalog from "../../../infra/hermes/catalog.json" with { type: "json" };
import { DomainError } from "./errors.js";

type Role = (typeof AGENT_ROLES)[number];
export type PinnedSkill = AgentProfileView["skill"];

/** Which reviewed skill a role may load; the context bootstrap skill stays valid for every role. */
const SKILL_ROLES: Record<AgentSkillId, readonly Role[]> = {
  "godseye-context": AGENT_ROLES,
  "godseye-security": ["security"],
  "godseye-concierge": AGENT_ROLES,
  "godseye-research": ["research-marketing"],
};

/** Exact reviewed catalog entries (id, version, LF-normalized SKILL.md digest). */
export const CATALOG_SKILLS: readonly PinnedSkill[] = catalog.skills.flatMap((entry) => {
  const id = AGENT_SKILL_IDS.find((value) => value === entry.id);
  const sha256 = entry.files["SKILL.md"];
  return id && sha256 && /^[a-f0-9]{64}$/.test(sha256)
    ? [{ id, version: entry.version, sha256 }]
    : [];
});

/** Default bootstrap skill: existing profiles and requests without a selection keep it. */
export const DEFAULT_SKILL_SELECTION: AgentSkillSelectionInput = {
  id: "godseye-context",
  version: "1.0.0",
};

/** Resolve an owner selection to its exact catalog digest, refusing unknown or role-incompatible skills. */
export function resolveSkill(role: string, selection: AgentSkillSelectionInput): PinnedSkill {
  const entry = CATALOG_SKILLS.find(
    (value) => value.id === selection.id && value.version === selection.version,
  );
  if (!entry || !roleAllows(entry.id, role))
    throw new DomainError("AGENT_SKILL_UNAVAILABLE", "Skill is not reviewed for this role", 422);
  return { ...entry };
}

/** True only when the stored skill is exactly one current reviewed catalog entry for this role. */
export function isPinnedSkill(value: PinnedSkill, role: string): boolean {
  return (
    Object.keys(value).length === 3 &&
    roleAllows(value.id, role) &&
    CATALOG_SKILLS.some(
      (entry) =>
        entry.id === value.id && entry.version === value.version && entry.sha256 === value.sha256,
    )
  );
}
function roleAllows(id: string, role: string): boolean {
  const roles: readonly string[] | undefined = SKILL_ROLES[id as AgentSkillId];
  return roles?.includes(role) === true;
}
