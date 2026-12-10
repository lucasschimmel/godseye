import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineConfig } from "@playwright/test";

// Boards: one isolated dev instance with a throwaway state directory (database and auth secret).
const port = Number(process.env.GODSEYE_BOARDS_E2E_PORT ?? 4520);
const stateDir =
  process.env.GODSEYE_BOARDS_E2E_STATE_DIR ?? mkdtempSync(join(tmpdir(), "godseye-boards-e2e-"));
process.env.GODSEYE_BOARDS_E2E_STATE_DIR = stateDir;
const baseURL = `http://localhost:${port}`;

export default defineConfig({
  testDir: "./tests/e2e",
  testMatch: "boards.spec.ts",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 120_000,
  expect: { timeout: 15_000 },
  outputDir: "artifacts/boards-e2e-results",
  reporter: [["list"], ["junit", { outputFile: "artifacts/test-results/boards-e2e.xml" }]],
  use: { browserName: "chromium", baseURL, viewport: { width: 1280, height: 800 } },
  webServer: {
    name: "boards",
    command: "bun run --filter @godseye/boards dev",
    url: `${baseURL}/login`,
    reuseExistingServer: false,
    timeout: 180_000,
    env: {
      NODE_ENV: "development",
      BOARDS_PORT: String(port),
      BOARDS_BASE_URL: baseURL,
      BOARDS_STATE_DIR: stateDir,
      BOARDS_DATABASE_URL: "",
    },
    stdout: "ignore",
    stderr: "pipe",
  },
});
