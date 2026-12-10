import { randomUUID } from "node:crypto";
import { type Browser, type BrowserContext, expect, type Page, test } from "@playwright/test";

/** A throwaway account in the isolated test instance, signed in within its own browser context. */
async function person(browser: Browser, name: string, email: string) {
  const context = await browser.newContext();
  // Sign-up is rate limited (a few per ten seconds): retry instead of failing the next journey.
  await expect(async () => {
    const response = await context.request.post("/api/auth/sign-up/email", {
      data: { name, email, password: randomUUID() },
    });
    expect(response.status()).toBe(200);
  }).toPass({ intervals: [2_000, 4_000, 6_000], timeout: 30_000 });
  return { context, page: await context.newPage() };
}

function canvas(page: Page) {
  return page.locator(".editor-canvas");
}

/** Draws a shape with Excalidraw's keyboard shortcut and a mouse drag on an empty area. */
async function draw(page: Page, tool: "r" | "o", from: [number, number]) {
  await canvas(page)
    .locator("canvas")
    .last()
    .click({ position: { x: 640, y: 600 } });
  await page.keyboard.press("Escape");
  await page.keyboard.press(tool);
  await page.mouse.move(from[0], from[1]);
  await page.mouse.down();
  await page.mouse.move(from[0] + 120, from[1] + 80, { steps: 6 });
  await page.mouse.up();
}

/** Creates a board from the list page; retries the fill until the page is hydrated. */
async function createBoard(page: Page, name: string) {
  await page.goto("/");
  const field = page.getByRole("textbox", { name: "Nom du nouveau board" });
  const create = page.getByRole("button", { name: "Créer" });
  await expect(async () => {
    await field.fill(name);
    await expect(create).toBeEnabled({ timeout: 1_000 });
  }).toPass();
  await create.click();
  await expect(page.getByRole("link", { name })).toBeVisible();
}

async function openBoard(page: Page, name: string) {
  await page.goto("/");
  await page.getByRole("link", { name }).click();
  await expect(canvas(page)).toHaveAttribute("data-elements", /\d+/);
}

test.describe("Boards live collaboration", () => {
  let contexts: BrowserContext[] = [];
  test.afterEach(async () => {
    for (const context of contexts) await context.close();
    contexts = [];
  });

  test("two members see each other and each other's drawings live, and access changes apply at once", async ({
    browser,
  }) => {
    const alice = await person(browser, "Alice Martin", "alice@example.test");
    const bob = await person(browser, "Bob Durand", "bob@example.test");
    contexts = [alice.context, bob.context];

    // Alice creates a board and shares it with Bob as an editor.
    await createBoard(alice.page, "Plan commun");
    await openBoard(alice.page, "Plan commun");
    await alice.page.getByRole("button", { name: "Partager", exact: true }).first().click();
    const dialog = alice.page.getByRole("dialog", { name: "Partager ce board" });
    await dialog
      .getByRole("textbox", { name: "Adresse e-mail du compte à inviter" })
      .fill("bob@example.test");
    await dialog.getByRole("button", { name: "Ajouter" }).click();
    await expect(dialog.getByText("bob@example.test")).toBeVisible();
    await dialog.getByRole("button", { name: "Fermer" }).click();

    // Both are on the board: each sees two people present.
    await openBoard(bob.page, "Plan commun");
    for (const page of [alice.page, bob.page])
      await expect(page.getByTestId("presence").locator("li")).toHaveCount(2);
    await expect(alice.page.getByText("En direct", { exact: true })).toBeVisible();

    // Bob's cursor is accepted for relay to Alice.
    const relayed = bob.page.waitForResponse(
      (response) => response.url().endsWith("/pointer") && response.status() === 204,
    );
    await bob.page.mouse.move(500, 400);
    await bob.page.mouse.move(540, 430, { steps: 4 });
    await relayed;

    // A drawing by one appears on the other's canvas without a reload, in both directions.
    await draw(alice.page, "r", [300, 300]);
    await expect(canvas(bob.page)).toHaveAttribute("data-elements", "1");
    await draw(bob.page, "o", [700, 350]);
    await expect(canvas(alice.page)).toHaveAttribute("data-elements", "2");
    await expect(alice.page.getByTestId("save-status")).toHaveText("Enregistré");
    await expect(bob.page.getByTestId("save-status")).toHaveText("Enregistré");

    // Both drawings were stored, not only relayed.
    await alice.page.reload();
    await expect(canvas(alice.page)).toHaveAttribute("data-elements", "2");

    // Demoting Bob to viewer switches his open editor to read-only immediately.
    await alice.page.getByRole("button", { name: "Partager", exact: true }).first().click();
    await dialog.getByRole("combobox", { name: "Rôle de Bob Durand" }).selectOption("viewer");
    await expect(bob.page.getByTestId("save-status")).toHaveText("Lecture seule");

    // Removing Bob closes his access to the open board.
    await dialog.getByRole("button", { name: "Retirer" }).click();
    await expect(bob.page.getByRole("heading", { name: "Page introuvable" })).toBeVisible();
  });

  test("a viewer follows changes live but cannot draw", async ({ browser }) => {
    const owner = await person(browser, "Chloé Bernard", "chloe@example.test");
    const viewer = await person(browser, "David Petit", "david@example.test");
    contexts = [owner.context, viewer.context];
    await createBoard(owner.page, "Revue");
    await openBoard(owner.page, "Revue");
    await owner.page.getByRole("button", { name: "Partager", exact: true }).first().click();
    const dialog = owner.page.getByRole("dialog", { name: "Partager ce board" });
    await dialog
      .getByRole("textbox", { name: "Adresse e-mail du compte à inviter" })
      .fill("david@example.test");
    await dialog.getByRole("combobox", { name: "Rôle", exact: true }).selectOption("viewer");
    await dialog.getByRole("button", { name: "Ajouter" }).click();
    await dialog.getByRole("button", { name: "Fermer" }).click();

    await openBoard(viewer.page, "Revue");
    await expect(viewer.page.getByTestId("save-status")).toHaveText("Lecture seule");
    await draw(owner.page, "r", [320, 320]);

    await expect(canvas(viewer.page)).toHaveAttribute("data-elements", "1");
    await draw(viewer.page, "o", [700, 350]);
    await expect(canvas(viewer.page)).toHaveAttribute("data-elements", "1");
  });

  test("the editor never fetches anything from a third-party host", async ({ browser }) => {
    const solo = await person(browser, "Emma Roux", "emma@example.test");
    contexts = [solo.context];
    const external: string[] = [];
    solo.page.on("request", (request) => {
      const url = new URL(request.url());
      if (url.hostname !== "localhost") external.push(url.href);
    });
    await createBoard(solo.page, "Hors ligne");
    const handwriting = solo.page.waitForResponse(/\/excalidraw-assets\/fonts\//);
    await openBoard(solo.page, "Hors ligne");
    await canvas(solo.page)
      .locator("canvas")
      .last()
      .click({ position: { x: 640, y: 600 } });
    await solo.page.keyboard.press("t");
    await solo.page.mouse.click(400, 400);
    await solo.page.keyboard.type("Texte manuscrit");
    await solo.page.keyboard.press("Escape");

    await expect(canvas(solo.page)).toHaveAttribute("data-elements", "1");
    // The handwritten canvas font came from Boards itself, and nothing left for another host.
    expect((await handwriting).ok()).toBe(true);
    expect(external).toEqual([]);
  });
});
