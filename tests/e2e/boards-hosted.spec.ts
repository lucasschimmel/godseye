import { type Browser, type BrowserContext, expect, type Page, test } from "@playwright/test";

/**
 * Post-deploy journey against the hosted instance (playwright.boards-hosted.config.ts): sign-in, board
 * creation, sharing and live co-editing through the real edge and certificate. Two existing accounts are
 * required, because a hosted instance keeps self-registration closed.
 */
const owner = {
  email: process.env.GODSEYE_BOARDS_HOSTED_OWNER_EMAIL ?? "",
  password: process.env.GODSEYE_BOARDS_HOSTED_OWNER_PASSWORD ?? "",
};
const peer = {
  email: process.env.GODSEYE_BOARDS_HOSTED_PEER_EMAIL ?? "",
  password: process.env.GODSEYE_BOARDS_HOSTED_PEER_PASSWORD ?? "",
};

async function signIn(browser: Browser, account: { email: string; password: string }) {
  const context = await browser.newContext();
  const origin = new URL(test.info().project.use.baseURL ?? "").origin;
  const response = await context.request.post("/api/auth/sign-in/email", {
    data: account,
    headers: { origin },
  });
  expect(response.status(), `sign-in of ${account.email}`).toBe(200);
  return { context, page: await context.newPage() };
}

function canvas(page: Page) {
  return page.locator(".editor-canvas");
}

async function openBoard(page: Page, name: string) {
  await page.goto("/");
  await page.getByRole("link", { name }).click();
  await expect(canvas(page)).toHaveAttribute("data-elements", /\d+/);
}

test.describe("Hosted Boards", () => {
  test.skip(
    !owner.email || !owner.password || !peer.email || !peer.password,
    "Set GODSEYE_BOARDS_HOSTED_{OWNER,PEER}_{EMAIL,PASSWORD} to two existing hosted accounts",
  );
  let contexts: BrowserContext[] = [];
  test.afterEach(async () => {
    for (const context of contexts) await context.close();
    contexts = [];
  });

  test("signs in, creates a board, shares it and co-edits it live through the edge", async ({
    browser,
  }) => {
    const a = await signIn(browser, owner);
    const b = await signIn(browser, peer);
    contexts = [a.context, b.context];
    const name = `godseye-hosted-check-${Date.now()}`;

    // Creation through the UI (server function) on the hosted build.
    await a.page.goto("/");
    const field = a.page.getByRole("textbox", { name: "Nom du nouveau board" });
    const create = a.page.getByRole("button", { name: "Créer" });
    await expect(async () => {
      await field.fill(name);
      await expect(create).toBeEnabled({ timeout: 1_000 });
    }).toPass();
    await create.click();
    await expect(a.page.getByRole("link", { name })).toBeVisible();

    try {
      // The live channel (SSE through the edge) is up.
      await openBoard(a.page, name);
      await expect(a.page.getByText("En direct", { exact: true })).toBeVisible();

      // Sharing by e-mail with the second account, which then sees both people present.
      await a.page.getByRole("button", { name: "Partager", exact: true }).first().click();
      const dialog = a.page.getByRole("dialog", { name: "Partager ce board" });
      await dialog
        .getByRole("textbox", { name: "Adresse e-mail du compte à inviter" })
        .fill(peer.email);
      await dialog.getByRole("button", { name: "Ajouter" }).click();
      await expect(dialog.getByText(peer.email)).toBeVisible();
      await dialog.getByRole("button", { name: "Fermer" }).click();
      await openBoard(b.page, name);
      for (const page of [a.page, b.page])
        await expect(page.getByTestId("presence").locator("li")).toHaveCount(2);

      // A drawing reaches the other browser live, and is stored.
      await canvas(a.page)
        .locator("canvas")
        .last()
        .click({ position: { x: 640, y: 600 } });
      await a.page.keyboard.press("Escape");
      await a.page.keyboard.press("r");
      await a.page.mouse.move(300, 300);
      await a.page.mouse.down();
      await a.page.mouse.move(420, 380, { steps: 6 });
      await a.page.mouse.up();
      await expect(canvas(b.page)).toHaveAttribute("data-elements", "1");
      await expect(a.page.getByTestId("save-status")).toHaveText("Enregistré");
      await b.page.reload();
      await expect(canvas(b.page)).toHaveAttribute("data-elements", "1");
    } finally {
      // Leave nothing behind on the hosted instance.
      await a.page.goto("/");
      a.page.once("dialog", (dialog) => dialog.accept());
      await a.page
        .locator(".card", { has: a.page.getByRole("link", { name }) })
        .getByRole("button", { name: "Supprimer" })
        .click();
      await expect(a.page.getByRole("link", { name })).toHaveCount(0);
    }
  });
});
