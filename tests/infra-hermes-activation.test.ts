import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { SubmitInventory } from "@godseye/contracts";
import { describe, expect, it } from "vitest";

const root = resolve(import.meta.dirname, "../infra/dedicated-server");
const read = (name: string) => readFileSync(resolve(root, name), "utf8");
const activation = read("p19-activate-hermes.sh");
const bindingWriter = read("p19-hermes-binding-write.sh");

describe("p19 Hermes activation script", () => {
  it("fails fast and refuses anything but a main deploy on the pro VM as root", () => {
    expect(activation).toContain("set -euo pipefail");
    expect(activation).toContain('[ "$(id -u)" -eq 0 ] || fail');
    expect(activation).toContain('[ "$(hostname -s)" = "$PRO_HOSTNAME" ]');
    expect(activation).toContain('[ "$DEPLOY_REF" = main ] || fail');
    expect(activation).toContain("rev-parse refs/remotes/origin/main");
    expect(activation).toContain("diff --quiet HEAD");
  });

  it("offers a check mode that only reports", () => {
    expect(activation).toContain("--check) CHECK=1");
    // Every mutating helper is gated by act() (CHECK=0).
    expect(activation).toContain('act() { [ "$CHECK" = 0 ]; }');
    for (const step of ["step_linger", "step_units", "step_approle", "step_tools", "step_restart"])
      expect(activation).toContain(`${step}()`);
  });

  it("runs the installers as the service user on the native Linux path", () => {
    expect(activation).toContain('-p "User=${SERVICE_USER}"');
    for (const script of [
      "runsc:install",
      "hermes:install",
      "hermes:runtime:install",
      "hermes:tools:install",
    ])
      expect(activation).toContain(script);
    expect(activation).not.toMatch(/wsl(\.exe)? -d|GODSEYE_HERMES_WSL_DISTRO/);
    expect(activation).toContain('loginctl enable-linger "$SERVICE_USER"');
  });

  it("renders every placeholder of the units it installs", () => {
    expect(activation).toContain("s#@@WORKSPACE@@#${WORKSPACE}#g");
    expect(activation).toContain("s#@@OPENBAO_ADDR@@#");
    expect(activation).toContain("s#/run/user/1000#/run/user/${SERVICE_UID}#g");
    expect(activation).toContain("a template placeholder was left unrendered");
    for (const template of [
      "templates/godseye-hermes-gateway-ready.service.tmpl",
      "templates/godseye-hermes-tools-ready.service.tmpl",
      "templates/godseye-bindings-render.service.tmpl",
      "templates/godseye-control-api-hermes.conf.tmpl",
      "templates/render-bindings.sh.tmpl",
    ])
      expect(() => read(template)).not.toThrow();
  });

  it("gives the renderer a dedicated read-only AppRole limited to the provider binding paths", () => {
    expect(activation).toContain("RENDER_POLICY=godseye-hermes-bindings-render");
    expect(activation).toContain("token_no_default_policy: true");
    expect(activation).not.toContain("openbao-approle.env");
    // Without the default policy the renderer token cannot read lookup-self (HTTP 403),
    // so its policies must be checked from the AppRole login response.
    expect(activation).toContain("token_policies");
    expect(activation).not.toContain(
      'token_header "$RENDER_TOKEN") "${BAO_ADDR}/v1/auth/token/lookup-self"',
    );
    const policy = read("templates/godseye-hermes-bindings-render.hcl");
    const paths = [...policy.matchAll(/^path "([^"]+)"/gm)].map((match) => match[1]);
    const hermes = [
      "hermes",
      "hermes-anthropic",
      "hermes-gemini",
      "hermes-mistral",
      "hermes-openrouter",
      "hermes-openai-subscription",
    ];
    expect(paths).toEqual([
      ...hermes.map((name) => `godseye/data/bindings/${name}`),
      "godseye/data/bindings/coding",
      ...hermes.map((name) => `godseye/metadata/bindings/${name}`),
      "godseye/metadata/bindings/coding",
      "sys/internal/ui/mounts/godseye",
    ]);
    expect(policy.replace(/^#.*$/gm, "")).not.toMatch(/"(create|update|delete|list|sudo)"/);
  });

  it("never reads, prints or accepts a secret value", () => {
    // Presence is checked through KV metadata only; the binding value is never fetched.
    expect(activation).toContain('"${BAO_ADDR}/v1/godseye/metadata/$1"');
    expect(activation).toContain("binding_status bindings/hermes)");
    expect(activation).toContain('binding_status "bindings/hermes-${provider}"');
    expect(activation).not.toContain("/v1/godseye/data/bindings");
    expect(activation).not.toMatch(/echo[^\n]*\$\{?(BAO_ADMIN_TOKEN|RENDER_TOKEN|SECRET)/);
    expect(activation).toContain("read -rs -p");
    // Tokens only reach curl through a process-substitution config, never argv.
    expect(activation).not.toMatch(/-H "X-Vault-Token/);
    expect(bindingWriter).toContain('read -rs -p "${PROVIDER_LABEL} API key');
    expect(bindingWriter).toContain("unknown argument (keys are never accepted as arguments)");
    // Check-and-set: 0 for a new document, the version read for an explicit --append.
    expect(bindingWriter).toContain("VERSION=0");
    expect(bindingWriter).toContain("{options: {cas: $cas}");
    expect(bindingWriter).not.toMatch(/--arg k|apiKey: \$/);
  });

  it("appends to an existing document only on request, through pipes, refusing duplicates", () => {
    expect(bindingWriter).toContain("(add --append to add this entry to it)");
    // Existing secret data is never captured in a variable: curl pipes it into jq --slurpfile.
    expect(bindingWriter).not.toMatch(/=\s*"\$\(curl[^\n]*\/v1\/godseye\/data\//);
    expect(bindingWriter).toContain("--slurpfile current <(current_data)");
    expect(bindingWriter).toContain(
      "an entry for this project, environment, role and scope already exists",
    );
  });

  it("marks a platform key explicitly and never by default (ADR-028)", () => {
    expect(bindingWriter).toContain("--platform) PLATFORM=1; shift ;;");
    expect(bindingWriter).toContain("PLATFORM=0");
    expect(bindingWriter).toContain('(if $s == "platform" then {scope: $s} else {} end)');
  });

  it("writes one create-only binding per provider, OpenAI on the historical path", () => {
    expect(bindingWriter).toContain("PROVIDER=openai");
    expect(bindingWriter).toContain("openai) BINDING=bindings/hermes;");
    for (const provider of ["anthropic", "gemini", "mistral", "openrouter"])
      expect(bindingWriter).toContain(`${provider}) BINDING=bindings/hermes-${provider};`);
    expect(bindingWriter).toContain('"${BAO_ADDR}/v1/godseye/data/${BINDING}"');
    expect(bindingWriter).toContain(
      "--provider must be openai, anthropic, gemini, mistral or openrouter",
    );
    const renderer = read("templates/render-bindings.sh.tmpl");
    expect(renderer).toContain("HERMES_PROVIDERS=(anthropic gemini mistral openrouter)");
    expect(renderer).toContain('"hermes-${provider}-bindings.json"');
    expect(read("templates/godseye-bindings-render.service.tmpl")).toContain(
      "/run/godseye-bindings/hermes-openrouter-bindings.json",
    );
    expect(activation).toContain("--refresh-policy) REFRESH_POLICY=1");
  });

  it("writes the OpenAI subscription credential from a file, never for other providers", () => {
    expect(bindingWriter).toContain("BINDING=bindings/hermes-openai-subscription");
    expect(bindingWriter).toContain(
      "--billing subscription is only available for --provider openai",
    );
    expect(bindingWriter).toContain('index("chatgpt.tokens.use.direct")');
    expect(bindingWriter).toContain(".extAgentHostId == $host");
    expect(bindingWriter).not.toMatch(/--arg [a-z]+ "\$\(cat "\$CREDENTIAL_FILE/);
    const renderer = read("templates/render-bindings.sh.tmpl");
    expect(renderer).toContain('for provider in "${HERMES_PROVIDERS[@]}" openai-subscription; do');
    expect(read("templates/godseye-bindings-render.service.tmpl")).toContain(
      "/run/godseye-bindings/hermes-openai-subscription-bindings.json",
    );
    expect(activation).toContain('"${HERMES_PROVIDERS[@]}" openai-subscription');
    const hostId = read("p19-hermes-host-id.sh");
    expect(hostId).toContain("/proc/sys/kernel/random/uuid");
    expect(hostId).toContain("hermes-ext-agent-host-id");
  });

  it("restarts the control API and polls its health", () => {
    expect(activation).toContain('API_HEALTH="http://127.0.0.1:4301/api/v1/health"');
    expect(activation).toContain('systemctl restart "$CONTROL_API"');
    expect(activation).toContain("DropInPaths");
    expect(activation).toContain("Environment=GODSEYE_HERMES_TOOLS_ENABLED=true");
  });
});

describe("Hermes admin session", () => {
  const session = read("p19-hermes-admin-session.sh");
  const recovery = read("p13-openbao-recover-admin.sh");

  it("verifies the admin token before changing anything and revokes it on every exit", () => {
    const verify = session.indexOf('[ "$(lookup_code)" = 200 ] ||');
    const trap = session.indexOf("trap revoke_token EXIT");
    const firstChange = session.indexOf('bash "$DIR/p19-activate-hermes.sh"');
    expect(verify).toBeGreaterThan(0);
    expect(trap).toBeGreaterThan(verify);
    expect(firstChange).toBeGreaterThan(trap);
    expect(session).toContain("auth/token/revoke-self");
    expect(session).toContain("ADMIN_TOKEN_REVOKED_AND_VERIFIED");
  });

  it("installs the dedicated renderer policy and never the older broad AppRole", () => {
    expect(session).toContain('p19-activate-hermes.sh" --refresh-policy');
    expect(session).not.toContain('p12-openbao-owner-setup.sh"');
    expect(session).not.toContain('p13-openbao-owner-session.sh"');
  });

  it("writes provider keys only through the binding writer's own silent prompt", () => {
    expect(session).toContain('bash "$DIR/p19-hermes-binding-write.sh" --provider "$PROVIDER"');
    expect(session).not.toMatch(/read -r[^\n]*(API_KEY|apiKey)/);
    expect(bindingWriter).toContain('if [ -z "${BAO_ADMIN_TOKEN:-}" ]; then');
    expect(bindingWriter).toContain('read -rs -p "${PROVIDER_LABEL} API key');
  });

  it("forces a renderer restart after writing a binding so the control API sees the new key", () => {
    // Without the flag the renderer only restarts when its own files or credentials change (2026-12-09).
    const reload = session.slice(session.indexOf("== 3/3 reload the bindings"));
    expect(reload).toContain('bash "$DIR/p19-activate-hermes.sh" --reload-bindings');
    expect(activation).toContain("--reload-bindings) RENDER_CHANGED=1 ;;");
    expect(activation).toContain(
      'if [ "$RENDER_CHANGED" = 1 ] || ! systemctl is-active --quiet "$RENDERER"; then',
    );
    expect(bindingWriter).toContain("Next: sudo p19-activate-hermes.sh --reload-bindings");
  });

  it("is reachable from the admin recovery, which closes the legacy endpoint afterwards", () => {
    expect(recovery).toContain("--then-hermes) NEXT=hermes");
    expect(recovery).toContain('bash "$DIR/p19-hermes-admin-session.sh" "${HERMES_ARGS[@]}"');
    const handOver = recovery.indexOf("== 5/6 hand the token over");
    const close = recovery.indexOf("== 6/6 restart OpenBao");
    expect(close).toBeGreaterThan(handOver);
    expect(recovery.slice(close)).toContain("restart_and_unseal");
    expect(recovery.slice(close)).toContain("unset SHARE1 SHARE2");
    expect(recovery.slice(close)).toContain('if [ "$LEGACY_CODE" = 200 ]; then');
  });
});

describe("inventory collectors", () => {
  it("ships the units the installer enables, hardened and on a persistent daily timer", () => {
    const installer = read("p19-install-inventory-collectors.sh");
    expect(installer).toContain("set -euo pipefail");
    for (const kind of ["dpkg", "platform"]) {
      const service = read(`units/godseye-inventory-${kind}.service`);
      const timer = read(`units/godseye-inventory-${kind}.timer`);
      for (const line of [
        "NoNewPrivileges=yes",
        "PrivateTmp=yes",
        "ProtectSystem=strict",
        "PrivateNetwork=yes",
        "CapabilityBoundingSet=",
      ])
        expect(service).toContain(line);
      expect(service).toContain("StateDirectory=godseye-inventory");
      expect(timer).toContain("Persistent=true");
      expect(timer).toMatch(/RandomizedDelaySec=\d+h/);
    }
  });

  it("queries dpkg with a fixed read-only command keyed by source package", () => {
    const collector = read("bin/godseye-inventory-dpkg");
    expect(collector).toContain(
      "dpkg-query -W -f='${db:Status-Abbrev}\\t${source:Package}\\t${source:Version}\\n'",
    );
    expect(collector).toContain('--arg key "host:${HOST}"');
    expect(collector).toContain('source: "package-manager"');
    expect(collector).not.toMatch(/^\s*(\.|source) \/etc\/os-release/m);
  });

  it("submits as the owner through a private curl config, never a token argument", () => {
    const submit = read("bin/godseye-inventory-submit");
    expect(submit).toContain('-K "$SESSION"');
    expect(submit).toContain("/security/inventory");
    expect(submit).toContain("idempotency-key: ${key}");
    expect(submit).not.toMatch(/Cookie: \$|-b "\$/);
  });
});

interface LockComponent {
  name: string;
  version: string;
  scope: string;
  direct: boolean;
}
const reader = (await import(
  pathToFileURL(resolve(root, "bin/godseye-inventory-lockfile.mjs")).href
)) as {
  parseBunLock(text: string): LockComponent[];
  parsePackageLock(text: string): LockComponent[];
  buildInventory(options: Record<string, string>, components: unknown[]): unknown;
};

describe("standalone lockfile reader", () => {
  const options = {
    assetKey: "platform:godseye",
    assetKind: "platform",
    label: "Plateforme G.O.D.S.E.Y.E",
    exposure: "private",
    reference: "0123456789abcdef0123456789abcdef01234567",
  };
  const bunLock = `{
    "lockfileVersion": 1,
    "workspaces": {
      "": { "name": "app", "dependencies": { "zod": "4.0.0", }, "devDependencies": { "vitest": "5.0.0", }, },
      "packages/core": { "name": "@app/core", "dependencies": { "@scope/lib": "1.2.3", }, },
    },
    "packages": {
      "@app/core": ["@app/core@workspace:packages/core"],
      "@scope/lib": ["@scope/lib@1.2.3", "", {}, "sha512-x"],
      "vitest": ["vitest@5.0.0", "", { "dependencies": { "zod": "3.0.0" } }, "sha512-y"],
      "vitest/zod": ["zod@3.0.0", "", {}, "sha512-z"],
      "zod": ["zod@4.0.0", "", {}, "sha512-w"],
      "git-dep": ["git-dep@github:owner/repo#abc", {}, "abc"],
      "text, with comma": ["odd@1.0.0", "", {}, "sha512-\\",],"],
    },
  }`;

  it("reads registry packages from bun.lock and marks direct dependencies", () => {
    const components = reader.parseBunLock(bunLock);
    expect(components).toContainEqual({
      name: "zod",
      version: "4.0.0",
      scope: "runtime",
      direct: true,
    });
    expect(components).toContainEqual({
      name: "zod",
      version: "3.0.0",
      scope: "unknown",
      direct: false,
    });
    expect(components).toContainEqual({
      name: "vitest",
      version: "5.0.0",
      scope: "development",
      direct: true,
    });
    expect(components).toContainEqual({
      name: "@scope/lib",
      version: "1.2.3",
      scope: "runtime",
      direct: true,
    });
    expect(components.map((c) => c.name)).not.toContain("@app/core");
    expect(components.map((c) => c.name)).not.toContain("git-dep");
  });

  it("reads package-lock.json v3 with its dev flags", () => {
    const lock = JSON.stringify({
      lockfileVersion: 3,
      packages: {
        "": { name: "app", dependencies: { a: "^1.0.0" }, devDependencies: { b: "^2.0.0" } },
        "node_modules/a": { version: "1.0.1" },
        "node_modules/b": { version: "2.0.0", dev: true },
        "node_modules/a/node_modules/@s/c": { version: "3.0.0" },
        "node_modules/linked": { link: true, resolved: "packages/linked" },
      },
    });
    expect(reader.parsePackageLock(lock)).toEqual([
      { name: "a", version: "1.0.1", scope: "runtime", direct: true },
      { name: "b", version: "2.0.0", scope: "development", direct: true },
      { name: "@s/c", version: "3.0.0", scope: "runtime", direct: false },
    ]);
  });

  it("builds a document the SubmitInventory contract accepts", () => {
    const document = reader.buildInventory(options, reader.parseBunLock(bunLock));
    const parsed = SubmitInventory.parse(document);
    expect(parsed.source).toBe("lockfile");
    expect(parsed.components.every((c) => c.ecosystem === "npm")).toBe(true);
  });

  it("parses this repository's own bun.lock into a contract-valid snapshot", () => {
    const text = readFileSync(resolve(import.meta.dirname, "../bun.lock"), "utf8");
    const document = SubmitInventory.parse(
      reader.buildInventory(options, reader.parseBunLock(text)),
    );
    expect(document.components.length).toBeGreaterThan(100);
    expect(document.components.find((c) => c.name === "zod" && c.direct)).toBeDefined();
  });

  it("refuses values the contract would reject", () => {
    expect(() => reader.buildInventory({ ...options, assetKey: "Bad Key" }, [])).toThrow();
    expect(() => reader.buildInventory({ ...options, exposure: "internet" }, [])).toThrow();
    expect(() => reader.buildInventory({ ...options, reference: "" }, [])).toThrow();
  });
});
