import { expect, type Page } from "@playwright/test";

const CREATION_TOGGLES = {
  profils: "Nouveau profil Hermès",
  taches: "Nouvelle tâche",
} as const;

/**
 * Opens a Hermes view and unfolds its creation form. The profile and task forms sit behind a
 * disclosure that is only open by default while their list is empty, and journeys in a shared
 * instance cannot know whether earlier ones already created rows.
 */
export async function openHermes(page: Page, view: keyof typeof CREATION_TOGGLES) {
  await page.goto(`/hermes?vue=${view}`);
  await expect(page.getByRole("heading", { name: "Hermes", level: 1 })).toBeVisible();
  const toggle = page.getByRole("button", { name: CREATION_TOGGLES[view], exact: true });
  if ((await toggle.count()) === 0) return;
  if ((await toggle.getAttribute("aria-expanded")) === "false") await toggle.click();
}
