import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const workflow = readFileSync(
  resolve(import.meta.dirname, "../.github/workflows/external-observer.yml"),
  "utf8",
);

describe("external uptime observer workflow", () => {
  it("runs every thirty minutes and on demand only", () => {
    expect(workflow).toContain('cron: "*/30 * * * *"');
    expect(workflow).toContain("workflow_dispatch:");
    expect(workflow).not.toMatch(/pull_request|push:/);
  });
  it("holds no permissions, no secrets and no third-party actions", () => {
    expect(workflow).toContain("permissions: {}");
    expect(workflow).not.toContain("secrets.");
    expect(workflow).not.toMatch(/^\s*-?\s*uses:/m);
  });
  it("refuses unknown hosts and keeps the console private and its certificate fresh", () => {
    expect(workflow).toContain("CONSOLE_HOST: console.godseye.lucasschimmel.fr");
    expect(workflow).toContain("expected 404");
    expect(workflow).toContain("non-private address");
    expect(workflow).toContain("crt.sh");
  });
  it("checks health body, certificate lifetime and the closed admin ports", () => {
    expect(workflow).toContain("godseye-edge-ok");
    expect(workflow).toContain("/healthz");
    expect(workflow).toContain('MIN_CERT_DAYS: "14"');
    expect(workflow).toContain("-checkend");
    for (const port of ["22", "8006", "8080", "8200", "5432", "6379"])
      expect(workflow).toMatch(new RegExp(`CLOSED_PORTS: "[^"]*\\b${port}\\b`));
  });
  it("observes the IPv6 edge from external probes because hosted runners have no IPv6", () => {
    expect(workflow).toContain("GLOBALPING_API: https://api.globalping.io/v1");
    expect(workflow).toContain("ipVersion: 6");
    expect(workflow).toContain('EDGE_V6: "2a01:4f9:3080:344e::100"');
    expect(workflow).toContain("expected ${EDGE_V6}");
    expect(workflow).toContain("The private console name has a public AAAA record");
  });
  it("alerts on admin ports answering over IPv6 on the edge, the host and the games guest", () => {
    expect(workflow).toContain("Admin ports answer on the public IPv6");
    expect(workflow).toContain("${HOST_V6}/22 ${HOST_V6}/8006 ${HOST_V6}/443 ${GAMES_V6}/22");
  });
  it("treats an unavailable or rate-limited probe network as a warning, never an alert", () => {
    expect(workflow).toContain("IPv6 health not observed this run");
    expect(workflow).toContain("IPv6 ports not observed this run");
  });
});
