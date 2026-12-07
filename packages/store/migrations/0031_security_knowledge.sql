-- Vulnerability knowledge plane (ADR-022): inventory snapshots, mirrored advisories and exploitation
-- signals, deterministic findings, public bulletins (CERT-FR, CISA) and the durable CVE archive.
CREATE TABLE security_assets (
 id uuid PRIMARY KEY,
 key text NOT NULL UNIQUE CHECK(length(key) BETWEEN 3 AND 200),
 kind text NOT NULL CHECK(kind IN('image','repository','platform','service','host')),
 label text NOT NULL CHECK(length(label) BETWEEN 1 AND 120),
 project_id uuid REFERENCES projects(id),
 environment_id uuid,
 exposure text NOT NULL CHECK(exposure IN('public','private','unknown')),
 current_snapshot_id uuid,
 created_at timestamptz NOT NULL,
 updated_at timestamptz NOT NULL
);
CREATE TABLE security_snapshots (
 id uuid PRIMARY KEY,
 asset_id uuid NOT NULL REFERENCES security_assets(id) ON DELETE CASCADE,
 source text NOT NULL CHECK(source IN('sbom','lockfile','probe','package-manager','manual')),
 reference text NOT NULL CHECK(length(reference) BETWEEN 1 AND 200),
 digest text NOT NULL CHECK(digest ~ '^[a-f0-9]{64}$'),
 components integer NOT NULL CHECK(components BETWEEN 0 AND 20000),
 collected_at timestamptz NOT NULL
);
CREATE INDEX security_snapshots_asset_idx ON security_snapshots(asset_id, collected_at DESC);
CREATE TABLE security_components (
 snapshot_id uuid NOT NULL REFERENCES security_snapshots(id) ON DELETE CASCADE,
 ecosystem text NOT NULL,
 name text NOT NULL CHECK(length(name) BETWEEN 1 AND 214),
 version text NOT NULL CHECK(length(version) BETWEEN 1 AND 128),
 scope text NOT NULL CHECK(scope IN('runtime','development','unknown')),
 direct boolean,
 PRIMARY KEY(snapshot_id, ecosystem, name, version)
);
CREATE INDEX security_components_package_idx ON security_components(ecosystem, name);
CREATE TABLE security_advisories (
 id text PRIMARY KEY CHECK(length(id) BETWEEN 3 AND 80),
 aliases jsonb NOT NULL,
 cve_ids jsonb NOT NULL,
 summary text NOT NULL CHECK(length(summary) <= 2000),
 details text NOT NULL CHECK(length(details) <= 32768),
 severity jsonb NOT NULL,
 affected jsonb NOT NULL,
 "references" jsonb NOT NULL,
 published_at timestamptz,
 modified_at timestamptz NOT NULL,
 withdrawn_at timestamptz,
 fetched_at timestamptz NOT NULL
);
CREATE INDEX security_advisories_cve_idx ON security_advisories USING gin(cve_ids);
CREATE TABLE security_signals (
 cve_id text PRIMARY KEY CHECK(cve_id ~ '^CVE-[0-9]{4}-[0-9]{4,7}$'),
 kev jsonb,
 epss_score double precision CHECK(epss_score BETWEEN 0 AND 1),
 epss_percentile double precision CHECK(epss_percentile BETWEEN 0 AND 1),
 epss_date text,
 updated_at timestamptz NOT NULL
);
CREATE TABLE security_findings (
 id uuid PRIMARY KEY,
 asset_id uuid NOT NULL REFERENCES security_assets(id) ON DELETE CASCADE,
 ecosystem text NOT NULL,
 component text NOT NULL,
 version text NOT NULL,
 scope text NOT NULL CHECK(scope IN('runtime','development','unknown')),
 advisory_id text NOT NULL REFERENCES security_advisories(id),
 priority text NOT NULL CHECK(priority IN('P1','P2','P3','P4')),
 reasons jsonb NOT NULL,
 fixed_in text,
 status text NOT NULL CHECK(status IN('new','triaged','fix_proposed','fixed','waived','false_positive')),
 waiver_until timestamptz,
 note text CHECK(note IS NULL OR length(note) <= 8192),
 first_seen_at timestamptz NOT NULL,
 last_seen_at timestamptz NOT NULL,
 resolved_at timestamptz,
 notified_at timestamptz,
 revision integer NOT NULL CHECK(revision > 0),
 UNIQUE(asset_id, ecosystem, component, version, advisory_id),
 CHECK((status = 'waived') = (waiver_until IS NOT NULL)),
 CHECK((status IN('fixed','false_positive')) = (resolved_at IS NOT NULL))
);
CREATE INDEX security_findings_open_idx ON security_findings(priority, last_seen_at DESC)
 WHERE status IN('new','triaged','fix_proposed');
CREATE INDEX security_findings_advisory_idx ON security_findings(advisory_id);
CREATE TABLE security_bulletins (
 id text PRIMARY KEY CHECK(length(id) BETWEEN 3 AND 80),
 source text NOT NULL CHECK(source IN('cert-fr','cisa')),
 kind text NOT NULL CHECK(kind IN('avis','alerte','kev','advisory')),
 title text NOT NULL CHECK(length(title) BETWEEN 1 AND 400),
 url text NOT NULL CHECK(url LIKE 'https://%' AND length(url) <= 2048),
 published_at timestamptz NOT NULL,
 cve_ids jsonb NOT NULL,
 fetched_at timestamptz NOT NULL
);
CREATE INDEX security_bulletins_cve_idx ON security_bulletins USING gin(cve_ids);
CREATE INDEX security_bulletins_published_idx ON security_bulletins(published_at DESC);
CREATE TABLE security_dossiers (
 cve_id text PRIMARY KEY CHECK(cve_id ~ '^CVE-[0-9]{4}-[0-9]{4,7}$'),
 title text NOT NULL CHECK(length(title) <= 400),
 summary text NOT NULL CHECK(length(summary) <= 8192),
 severity jsonb NOT NULL,
 advisory_ids jsonb NOT NULL,
 affects_us text NOT NULL CHECK(affects_us IN('yes','no','unknown')),
 first_archived_at timestamptz NOT NULL,
 updated_at timestamptz NOT NULL,
 revision integer NOT NULL CHECK(revision > 0)
);
CREATE INDEX security_dossiers_updated_idx ON security_dossiers(updated_at DESC);
CREATE TABLE security_dossier_entries (
 id uuid PRIMARY KEY,
 cve_id text NOT NULL REFERENCES security_dossiers(cve_id),
 kind text NOT NULL CHECK(kind IN('source','analysis')),
 source text NOT NULL CHECK(source IN('osv','nvd','cisa-kev','epss','cert-fr','ghsa','owner','deterministic','hermes')),
 url text CHECK(url IS NULL OR (url LIKE 'https://%' AND length(url) <= 2048)),
 text text NOT NULL CHECK(length(text) <= 32768),
 model text,
 agent_task_id uuid,
 created_at timestamptz NOT NULL
);
CREATE INDEX security_dossier_entries_cve_idx ON security_dossier_entries(cve_id, created_at);
CREATE TABLE security_feed_state (
 feed text PRIMARY KEY CHECK(feed IN('osv','cisa-kev','epss','nvd','cert-fr')),
 cursor text,
 last_attempt_at timestamptz,
 last_success_at timestamptz,
 last_error text CHECK(last_error IS NULL OR length(last_error) <= 60),
 items integer NOT NULL CHECK(items >= 0)
);
