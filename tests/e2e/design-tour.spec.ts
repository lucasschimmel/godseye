import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { createProject } from "./a11y-fixtures.js";
import { enrollConsoleOwner } from "./owner-fixture.js";

/**
 * Design tour: full-page screenshots of every console screen, empty and populated, for visual review.
 * Not an assertion suite; run with `bunx playwright test -c playwright.tour.config.ts`.
 */
const OUT = process.env.GODSEYE_TOUR_DIR ?? "artifacts/design-tour/current";
const NOW = Date.now();
const iso = (offsetMs: number) => new Date(NOW + offsetMs).toISOString();

async function settle(page: Page) {
  await page.waitForLoadState("networkidle");
  await expect(page.getByText("Chargement des données…")).toHaveCount(0, { timeout: 15_000 });
}

async function shoot(page: Page, name: string) {
  await settle(page);
  mkdirSync(OUT, { recursive: true });
  await page.screenshot({ path: join(OUT, `${name}.png`), fullPage: true });
}

/** Serves a configured edge target and three domains in distinct states for the domains tab. */
async function mockDomains(page: Page, project: { id: string; environments: { id: string }[] }) {
  const environmentId = project.environments[0]?.id ?? "";
  const base = {
    projectId: project.id,
    environmentId,
    apex: false,
    revision: 1,
    challenge: null,
    failure: null,
    lastCheckedAt: iso(-120_000),
    verifiedAt: null,
    activatedAt: null,
    createdAt: iso(-86_400_000),
    updatedAt: iso(-120_000),
  };
  await page.route(`**/api/v1/projects/${project.id}/domains`, async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    const response = await route.fetch();
    await route.fulfill({
      response,
      json: {
        limit: 5,
        target: { cname: "edge.godseye.example.net", ipv4: ["203.0.113.24"] },
        domains: [
          {
            ...base,
            id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1",
            hostname: "app.exemple.fr",
            state: "active",
            method: "dns",
            verifiedAt: iso(-3_600_000),
            activatedAt: iso(-3_500_000),
          },
          {
            ...base,
            id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2",
            hostname: "exemple.fr",
            apex: true,
            state: "pending_verification",
            method: "txt",
            challenge: {
              name: "_godseye-challenge.exemple.fr",
              value: "gx-7f3c9a1e44d0b2a85c61e9f0",
            },
          },
          {
            ...base,
            id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3",
            hostname: "staging.exemple.fr",
            state: "failed",
            method: "dns",
            failure: {
              code: "DNS_POINTS_ELSEWHERE",
              message: "Le CNAME pointe vers une autre cible que la plateforme.",
            },
          },
        ],
      },
    });
  });
}

// GODSEYE_TOUR_WIDTH=375 renders the same tour at phone width for a mobile review.
const width = Number(process.env.GODSEYE_TOUR_WIDTH ?? 1440);
test.use({ viewport: { width, height: width < 768 ? 812 : 900 } });

test("design tour", async ({ page, baseURL }, testInfo) => {
  await enrollConsoleOwner(page, baseURL, testInfo.project.metadata);
  const project = await createProject(page, "Cellule jetable PR74 reprise");
  const global = [
    ["today", "/"],
    ["projects", "/projects"],
    ["projects-new", "/projects/new"],
    ["hermes", "/hermes"],
    ["server", "/platform/server"],
    ["delivery", "/platform/delivery"],
    ["data", "/platform/data"],
    ["data-backups", "/platform/data?vue=sauvegardes"],
    ["data-recovery", "/platform/data?vue=restauration"],
    ["data-rotation", "/platform/data?vue=rotation"],
    ["jobs", "/platform/jobs"],
    ["costs", "/costs"],
    ["journal", "/journal"],
    ["journal-observability", "/journal?vue=observabilite"],
    ["settings", "/settings"],
    ["settings-services", "/settings?section=services"],
    ["settings-notifications", "/settings?section=notifications"],
  ] as const;
  for (const [name, path] of global) {
    await page.goto(path);
    await expect(page.locator("main h1").first()).toBeVisible();
    await shoot(page, name);
  }
  for (const tab of ["apercu", "livraison", "domaines", "backend", "cycle", "reglages"]) {
    await page.goto(`/projects/${project.id}?onglet=${tab}`);
    await expect(page.locator("main h1").first()).toBeVisible();
    await shoot(page, `project-${tab}`);
  }
  await mockDomains(page, project);
  await page.goto(`/projects/${project.id}?onglet=domaines`);
  await expect(page.getByText("staging.exemple.fr").first()).toBeVisible();
  await shoot(page, "project-domaines-populated");
});
