import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineConfig } from "@playwright/test";

// Design tour: one isolated local instance, full-page screenshots of every console screen for review.
const consolePort = Number(process.env.GODSEYE_TOUR_CONSOLE_PORT ?? 4730);
const apiPort = Number(process.env.GODSEYE_TOUR_API_PORT ?? 4731);
const dataDir =
  process.env.GODSEYE_TOUR_DATA_DIR ?? mkdtempSync(join(tmpdir(), "godseye-design-tour-"));
process.env.GODSEYE_TOUR_DATA_DIR = dataDir;
const stateDir = join(dataDir, "state");
const baseURL = `http://localhost:${consolePort}`;

export default defineConfig({
  testDir: "./tests/e2e",
  testMatch: "design-tour.spec.ts",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 240_000,
  expect: { timeout: 15_000 },
  outputDir: "artifacts/design-tour-results",
  reporter: [["list"]],
  use: { browserName: "chromium", baseURL, colorScheme: "dark" },
  projects: [
    {
      name: "tour",
      metadata: { ownerStateDir: stateDir, ownerApiPort: apiPort, ownerConsolePort: consolePort },
    },
  ],
  webServer: {
    name: "design tour application",
    command: "node scripts/dev.mjs",
    url: `${baseURL}/api/v1/health`,
    reuseExistingServer: false,
    timeout: 240_000,
    env: {
      GODSEYE_MODE: "local",
      NODE_ENV: "development",
      GODSEYE_CONSOLE_PORT: String(consolePort),
      GODSEYE_API_PORT: String(apiPort),
      GODSEYE_DATA_DIR: join(dataDir, "control"),
      GODSEYE_STATE_DIR: stateDir,
      GODSEYE_DATABASE_URL: "",
    },
    stdout: "ignore",
    stderr: "pipe",
  },
});
