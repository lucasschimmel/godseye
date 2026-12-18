// Forward-compatibility guard tests for the versioned migration runner.
// Concurrency note: PGlite is a single in-process connection, so row-lock contention on
// control_migration_lock cannot be exercised meaningfully here. Real-PostgreSQL concurrent
// migration is covered by the PG lab; it is intentionally not faked in this file.
import { PGlite } from "@electric-sql/pglite";
import { afterEach, describe, expect, it } from "vitest";
import { MigrationCompatibilityError, migrate } from "../packages/store/src/migrations.js";

const clients: PGlite[] = [];
afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
});

async function run(client: PGlite) {
  await migrate(
    (statement) => client.exec(statement),
    (work) =>
      client.transaction(async (connection) => {
        await work({
          exec: (statement) => connection.exec(statement),
          rows: async (statement) =>
            (await connection.query<Record<string, unknown>>(statement)).rows,
        });
      }),
  );
}
async function migrated() {
  const client = new PGlite("memory://");
  await client.waitReady;
  clients.push(client);
  await run(client);
  return client;
}
const snapshot = async (client: PGlite) =>
  (
    await client.query<{ name: string; checksum: string }>(
      "SELECT name, checksum FROM control_migrations ORDER BY name",
    )
  ).rows;

describe("migration forward-compatibility guard", () => {
  it("refuses unknown future migrations with a typed error and no mutation", async () => {
    const client = await migrated();
    const before = await snapshot(client);
    await client.exec(
      "INSERT INTO control_migrations(name,checksum) VALUES('9999_from_the_future.sql','x')",
    );
    const expected = [...before, { name: "9999_from_the_future.sql", checksum: "x" }];
    const error = await run(client).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(MigrationCompatibilityError);
    expect(error).toMatchObject({
      reason: "unknown_applied_migration",
      migrations: ["9999_from_the_future.sql"],
    });
    expect(await snapshot(client)).toEqual(expected);
  });

  it("refuses a partial or out-of-order applied set without mutation", async () => {
    const client = await migrated();
    const second = (await snapshot(client))[1]?.name as string;
    await client.exec(`DELETE FROM control_migrations WHERE name='${second}'`);
    const before = await snapshot(client);
    await expect(run(client)).rejects.toMatchObject({
      reason: "applied_set_has_gap",
      migrations: [second],
    });
    expect(await snapshot(client)).toEqual(before);
  });

  it("keeps the checksum mismatch message", async () => {
    const client = await migrated();
    const name = (await snapshot(client))[0]?.name as string;
    await client.exec(`UPDATE control_migrations SET checksum='bad' WHERE name='${name}'`);
    await expect(run(client)).rejects.toThrow(`Applied migration checksum mismatch: ${name}`);
  });

  it("is idempotent when re-run on a current database", async () => {
    const client = await migrated();
    const before = await snapshot(client);
    await run(client);
    await run(client);
    expect(await snapshot(client)).toEqual(before);
  });

  it("restores suspension when a previous version validated a suspended project", async () => {
    const client = await migrated();
    await client.exec(`
      ALTER TABLE agent_profiles DROP CONSTRAINT agent_profile_scope_model;
      ALTER TABLE agent_profiles DROP CONSTRAINT agent_profiles_platform_no_tools;
      ALTER TABLE agent_profiles DROP COLUMN scope, DROP COLUMN origin;
      ALTER TABLE agent_profiles ADD CONSTRAINT agent_profile_scope_role
        UNIQUE(project_id, environment_id, role);
      ALTER TABLE agent_profiles DROP COLUMN billing;
      ALTER TABLE agent_tasks DROP COLUMN billing;
      ALTER TABLE agent_profiles DROP COLUMN provider;
      ALTER TABLE agent_tasks DROP COLUMN price;
      DROP TABLE watch_runs, watch_definitions, agent_controls;
      DROP TABLE security_dossier_entries, security_dossiers, security_bulletins, security_findings,
        security_signals, security_advisories, security_components, security_snapshots,
        security_assets, security_feed_state;
      DROP TABLE console_project_grants, console_members;
      DROP TABLE platform_build_records, platform_build_triggers;
      DROP TABLE cell_provisioning;
      ALTER TABLE job_runs DROP COLUMN not_before;
      DROP INDEX notification_channels_project_idx;
      ALTER TABLE notification_channels DROP COLUMN project_id, DROP COLUMN hint;
      DELETE FROM control_migrations WHERE name IN ('0028_project_lifecycle_consistency.sql', '0029_cell_provisioning.sql', '0030_notification_adapters.sql', '0031_security_knowledge.sql', '0032_watches.sql', '0033_agent_providers.sql', '0034_agent_billing.sql', '0035_conversation_profiles.sql', '0036_console_accounts.sql', '0037_platform_build_history.sql', '0038_job_reliability.sql');
      INSERT INTO projects(id, name, slug, kind, status, revision, created_at, updated_at)
      VALUES ('11111111-1111-4111-8111-111111111111', 'Suspended', 'suspended', 'web',
               'validated', 3, now(), now());
      INSERT INTO project_lifecycles(project_id, phase, resume_status, revision, suspended_at, updated_at)
      VALUES ('11111111-1111-4111-8111-111111111111', 'suspended', 'draft', 1, now(), now());
    `);

    await run(client);
    await run(client);

    const { rows } = await client.query("SELECT status, revision FROM projects");
    expect(rows).toEqual([{ status: "suspended", revision: 4 }]);
  });
});
