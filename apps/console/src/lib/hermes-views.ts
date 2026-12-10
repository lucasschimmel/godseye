/** Views of the Hermès workspace (`/hermes?vue=…`) and how the navigation groups them. */
export const HERMES_VIEWS = {
  conversations: "Conversations",
  veilles: "Veilles",
  securite: "Sécurité",
  archive: "Archive CVE",
  taches: "Tâches",
  plans: "Plans",
  code: "Code",
  profils: "Profils",
} as const;
export type HermesView = keyof typeof HERMES_VIEWS;

/**
 * Sub-sections shown under a top-level view, in order. The CVE archive is reached from Sécurité,
 * not from the main bar; `/hermes?vue=archive` keeps working for bookmarks and dossier links.
 */
export const HERMES_SUBVIEWS: Partial<Record<HermesView, readonly HermesView[]>> = {
  securite: ["securite", "archive"],
};
/** Labels inside a sub-section bar, where they differ from the view's own label. */
export const HERMES_SUBVIEW_LABELS: Partial<Record<HermesView, string>> = {
  securite: "Constats",
};

/** The top-level view a view belongs to (itself when it is not a sub-section). */
export function hermesParentView(view: HermesView): HermesView {
  const parents = Object.keys(HERMES_SUBVIEWS) as HermesView[];
  return parents.find((parent) => HERMES_SUBVIEWS[parent]?.includes(view)) ?? view;
}

/** Views listed in the main Hermes bar: every view that is not a sub-section of another. */
export const HERMES_NAV_VIEWS: readonly HermesView[] = (
  Object.keys(HERMES_VIEWS) as HermesView[]
).filter((key) => hermesParentView(key) === key);
