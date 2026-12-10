import { expect, test } from "@playwright/test";
import { enrollConsoleOwner, virtualOwnerAuthenticator } from "./owner-fixture.js";

test("T-ACC-E2E-01 invites a member who signs in with their own passkey and a restricted console", async ({
  page,
  browser,
  baseURL,
}, testInfo) => {
  // Arrange: the owner opens account administration.
  await enrollConsoleOwner(page, baseURL, testInfo.project.metadata);
  await page.goto("/settings?section=comptes");
  await expect(page.getByRole("heading", { name: "Comptes et accès", exact: true })).toBeVisible();

  // Act: invite a member and read the one-time activation link.
  await page.getByLabel("Nom affiché").fill("Camille Martin");
  await page.getByRole("button", { name: "Créer et obtenir le lien d’activation" }).click();
  const link = await page.getByLabel("Lien d’activation", { exact: true }).inputValue();
  expect(link).toMatch(/\/#enroll=[\w-]{32,}$/);
  await expect(page.getByText("Invitation en attente")).toBeVisible();

  // The invitee activates the account in a separate browser with a separate authenticator.
  const invitee = await browser.newContext({ baseURL });
  const memberPage = await invitee.newPage();
  await virtualOwnerAuthenticator(memberPage);
  await memberPage.goto(link);
  await expect(
    memberPage.getByRole("heading", { name: "Activer votre compte", level: 1 }),
  ).toBeVisible();
  await memberPage.getByRole("button", { name: "Enregistrer ma clé d’accès", exact: true }).click();

  // Assert: the member only reaches the projects granted to them.
  const navigation = memberPage.getByRole("navigation", { name: "Navigation principale" });
  await expect(navigation).toBeVisible();
  await expect(navigation.getByRole("link", { name: "Projets" })).toBeVisible();
  await expect(navigation.getByRole("link", { name: "Hermes" })).toHaveCount(0);
  await expect(memberPage.getByText("Aucun projet ne vous est encore attribué.")).toBeVisible();
  await memberPage.goto("/platform/delivery");
  await expect(
    memberPage.getByRole("heading", { name: "Accès réservé aux administrateurs" }),
  ).toBeVisible();
  const denied = await memberPage.evaluate(async () => (await fetch("/api/v1/overview")).status);
  expect(denied).toBe(403);
  await invitee.close();

  // The owner now sees the activated account.
  await page.reload();
  await expect(page.getByText("Camille Martin")).toBeVisible();
  await expect(page.getByText("Invitation en attente")).toHaveCount(0);
});
