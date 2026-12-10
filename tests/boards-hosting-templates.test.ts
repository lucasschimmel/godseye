import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const read = (name: string) => readFileSync(resolve(import.meta.dirname, "..", name), "utf8");
const infra = (name: string) => read(`infra/dedicated-server/${name}`);
const install = infra("p21-install-boards.sh");
const check = infra("p21-check-boards.sh");
const window = infra("p21-boards-signup-window.sh");
const edge = infra("p10-install-edge-caddy.sh");
const deploy = infra("p07-deploy-platform.sh");
const firewall = infra("guest/g01-guest-firewall.sh");
const viteConfig = read("apps/boards/vite.config.ts");

/** The heredoc body that starts after `marker` (a `cat >… <<TAG` line) and ends at TAG. */
function heredoc(script: string, marker: string): string {
  const start = script.indexOf(marker);
  expect(start, `missing heredoc ${marker}`).toBeGreaterThan(-1);
  const tag = /<<'?(\w+)'?\n/.exec(script.slice(start))?.[1];
  const body = script.slice(script.indexOf("\n", start) + 1);
  return body.slice(0, body.indexOf(`\n${tag}\n`));
}
const unit = heredoc(install, 'cat >"${UNIT_DIR}/godseye-boards.service"');
const site = heredoc(install, 'cat >"${SITE_FILE}.new"');
const envFile = heredoc(install, 'cat >"${ENV_FILE}.new"');

describe("Boards service unit (p21-install-boards.sh)", () => {
  it("runs the built app in production as its own unprivileged user from the app directory", () => {
    expect(unit).toContain("User=${SERVICE_USER}");
    expect(install).toContain('SERVICE_USER="${BOARDS_SERVICE_USER:-godseye-boards}"');
    // TanStack's preview plugin resolves dist/ from the working directory.
    expect(unit).toContain("WorkingDirectory=${APP_DIR}");
    expect(unit).toContain("vite.js preview --config ${APP_DIR}/vite.config.ts");
    expect(envFile).toContain("NODE_ENV=production");
  });
  it("listens on loopback only and reaches the edge through a gateway socket proxy", () => {
    expect(envFile).toContain("BOARDS_HOST=127.0.0.1");
    expect(install).toContain("ListenStream=${EDGE_GATEWAY}:${BOARDS_PORT}");
    expect(install).toContain("systemd-socket-proxyd 127.0.0.1:${BOARDS_PORT}");
    expect(firewall).toContain("tcp dport { 4300, 4301, 4500 }");
  });
  it("sandboxes the process: read-only system, no capabilities, control-plane secrets hidden", () => {
    for (const line of [
      "ProtectSystem=strict",
      "NoNewPrivileges=true",
      "CapabilityBoundingSet=",
      "ProtectHome=true",
      "RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX",
    ])
      expect(unit).toContain(line);
    expect(unit).toMatch(
      /InaccessiblePaths=.*-\/etc\/godseye .*-\/var\/lib\/godseye .*-\/etc\/openbao/,
    );
    // Vite's bundled-config directory is the only writable path, created by a privileged pre-start.
    expect(unit).toContain("ReadWritePaths=-${VITE_TEMP}");
    expect(unit).toContain("ExecStartPre=+/usr/bin/install -d -m 0700 -o ${SERVICE_USER}");
  });
});

describe("Boards secrets and persistent state", () => {
  it("keeps the auth secret and database URL in a root-only env file read by systemd", () => {
    expect(unit).toContain("EnvironmentFile=${ENV_FILE}");
    expect(install).toContain('ENV_FILE="${BOARDS_ENV_FILE:-/etc/godseye/boards.env}"');
    expect(install).toContain('chown root:root "${ENV_FILE}.new"');
    expect(install).toContain('chmod 0600 "${ENV_FILE}.new"');
    expect(envFile).toContain("BOARDS_AUTH_SECRET=${AUTH_SECRET}");
    expect(envFile).toContain("BOARDS_DATABASE_URL=${DB_URL}");
    expect(envFile).toContain("BOARDS_BASE_URL=https://${BOARDS_HOSTNAME}");
  });
  it("reuses existing secrets on a rerun instead of rotating them", () => {
    expect(install).toContain('AUTH_SECRET="$(read_existing BOARDS_AUTH_SECRET)"');
    expect(install).toContain('DB_URL="$(read_existing BOARDS_DATABASE_URL)"');
    expect(install).toMatch(/\[ -n "\$\{AUTH_SECRET\}" \] \|\| AUTH_SECRET=/);
  });
  it("never puts a secret on a command line or in the repository", () => {
    // The role password reaches psql through a heredoc on stdin.
    expect(install).toMatch(/su - postgres -c "psql[^"]*" <<SQL\n[\s\S]*?PASSWORD '\$\{DB_PASS\}'/);
    expect(check).toMatch(/printf '\{"email":"%s","password":"%s"\}'[\s\S]*?--data-binary @-/);
    for (const script of [install, check, window])
      expect(script).not.toMatch(/(SECRET|PASSWORD)=[A-Za-z0-9+/]{12,}/);
  });
  it("stores boards in a dedicated database of the backed-up control cluster, with a nightly dump", () => {
    expect(install).toContain('DB_NAME="${BOARDS_DB_NAME:-godseye_boards}"');
    expect(install).toContain("REVOKE ALL ON DATABASE ${DB_NAME} FROM PUBLIC;");
    expect(install).toContain("pg_dump -p ${DB_PORT} -Fc --no-owner");
    expect(install).toContain("OnCalendar=*-*-* 03:40:00");
    expect(install).not.toMatch(/DROP (DATABASE|ROLE)/);
  });
});

describe("Boards edge site (sites.d/boards.caddy)", () => {
  it("streams the live event route without buffering", () => {
    expect(site).toContain("@events path /api/boards/*/events");
    expect(site).toMatch(/handle @events \{\n\t\treverse_proxy [^\n]+ \{\n\t\t\tflush_interval -1/);
    expect(site).not.toContain("encode");
  });
  it("serves the private exposure on the WireGuard listener with a DNS-01 certificate", () => {
    expect(install).toContain('BOARDS_EXPOSURE="${BOARDS_EXPOSURE:-private}"');
    expect(install).toContain('SITE_ADDRESS="https://${BOARDS_HOSTNAME}:8443"');
    expect(install).toContain("dns ovh {");
    expect(install).toContain("application_key {env.OVH_APPLICATION_KEY}");
  });
  it("refuses a public exposure with open self-registration", () => {
    const publicCase = install.slice(install.indexOf("  public)"), install.indexOf("  *) fail"));
    expect(publicCase).toContain('[ "${BOARDS_ALLOW_SIGNUP}" = false ] || fail');
    expect(install).toContain('BOARDS_ALLOW_SIGNUP="${BOARDS_ALLOW_SIGNUP:-false}"');
  });
  it("bounds request bodies and adds browser hardening headers", () => {
    expect(site).toContain("max_size ${BOARDS_MAX_BODY}");
    expect(site).toContain('Strict-Transport-Security "max-age=31536000"');
    expect(site).toContain("X-Frame-Options DENY");
  });
  it("validates in the running edge and restores the previous site when the edge rejects it", () => {
    const validate = install.indexOf(
      "caddy validate --config /etc/caddy/Caddyfile || restore_site",
    );
    const reload = install.indexOf("caddy reload --config /etc/caddy/Caddyfile || restore_site");
    expect(validate).toBeGreaterThan(-1);
    expect(validate).toBeLessThan(reload);
  });
  it("is imported by the edge Caddyfile before the catch-all unknown-host blocks", () => {
    const caddyfile = edge.slice(edge.indexOf('cat >"${CADDYFILE_DIR}/Caddyfile"'));
    const sites = caddyfile.indexOf("import /etc/caddy/sites.d/*.caddy");
    expect(sites).toBeGreaterThan(-1);
    expect(sites).toBeLessThan(caddyfile.indexOf("# --- UNKNOWN HOSTS"));
    expect(install).toContain("^import /etc/caddy/sites.d/\\*.caddy$");
  });
});

describe("Boards deployment flow", () => {
  it("deploys only from main and rebuilds and restarts Boards with every platform deploy", () => {
    expect(install).toContain('DEPLOY_REF="${GODSEYE_DEPLOY_REF:-main}"');
    expect(install).toMatch(/\[ "\$\{BRANCH\}" = "\$\{DEPLOY_REF\}" \] \|\| fail/);
    expect(install).toContain("HEAD differs from origin/main");
    expect(install).toContain(
      'diff --quiet HEAD -- || fail "${REPO_DIR} has tracked local changes"',
    );
    expect(deploy).toContain(
      "if systemctl is-enabled godseye-boards >/dev/null 2>&1; then bun run build:boards; fi",
    );
    expect(deploy).toContain(
      "if systemctl is-enabled godseye-boards >/dev/null 2>&1; then systemctl restart godseye-boards; fi",
    );
  });
  it("answers only the hosted hostname (plus loopback) in preview mode", () => {
    expect(viteConfig).toContain("new URL(process.env.BOARDS_BASE_URL).hostname");
    expect(viteConfig).toContain("allowedHosts: publicHost ? [publicHost, DEFAULT_HOST] : []");
  });
  it("arms the automatic close before opening a sign-up window", () => {
    const open = window.slice(window.indexOf("  open)"), window.indexOf("  close)"));
    expect(open.indexOf("systemd-run")).toBeGreaterThan(-1);
    expect(open.indexOf("systemd-run")).toBeLessThan(open.indexOf("set_policy true"));
  });
});

describe("Boards post-deploy check (p21-check-boards.sh)", () => {
  it("verifies the certificate through the edge listener instead of skipping TLS verification", () => {
    expect(check).toContain('--resolve "${BOARDS_HOSTNAME}:443:$1"');
    expect(check).toContain("%{ssl_verify_result}");
    expect(check).not.toMatch(/curl[^\n]*\s(-k|--insecure)\b/);
  });
  it("requires an unbuffered text/event-stream hello and refuses anonymous streams", () => {
    expect(check).toContain("grep -qi '^content-type: text/event-stream'");
    expect(check).toContain("grep -qx 'event: hello'");
    expect(check).toContain('[ "$code" = 401 ] && pass "anonymous stream refused (401)"');
  });
  it("checks that the other listener does not serve Boards and that sign-up stays refused", () => {
    expect(check).toContain('fail "Boards is also served via ${NOT_SERVED}');
    expect(check).toContain('pass "self-registration refused');
  });
  it("enrolls its check account only while a sign-up window is open", () => {
    const enroll = check.slice(check.indexOf('if [ "${1:-}" = "--enroll" ]'));
    expect(enroll).toContain("grep -qx 'BOARDS_ALLOW_SIGNUP=true'");
    expect(enroll).toContain('chmod 0600 "${CHECK_FILE}"');
  });
});
