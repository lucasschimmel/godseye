import { defineConfig } from "@playwright/test";

// Hosted Boards journey: runs against the deployed instance (no local server), from a workstation that
// reaches it (over WireGuard for a private instance). Accounts come from the environment; see
// docs/operations/boards-hosting.md. It creates one board and deletes it at the end.
const baseURL = process.env.GODSEYE_BOARDS_HOSTED_URL ?? "https://boards.godseye.lucasschimmel.fr";

export default defineConfig({
  testDir: "./tests/e2e",
  testMatch: "boards-hosted.spec.ts",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 120_000,
  expect: { timeout: 20_000 },
  outputDir: "artifacts/boards-hosted-results",
  reporter: [["list"]],
  use: { browserName: "chromium", baseURL, viewport: { width: 1280, height: 800 } },
});
