-- Watch engine (ADR-023): owner-authorized recurring passive definitions, their runs, and the single
-- agent kill switch checked by every agent, coding, plan and watch admission.
CREATE TABLE watch_definitions (
 id uuid PRIMARY KEY,
 key text NOT NULL UNIQUE CHECK(key ~ '^[a-z][a-z0-9:-]{1,79}$'),
 kind text NOT NULL CHECK(kind IN('advisory-sync','cert-fr-bulletins','inventory-refresh','vulnerability-match','cve-triage','dependency-freshness','platform-releases','custom-research')),
 executor text NOT NULL CHECK(executor IN('deterministic','hermes')),
 builtin boolean NOT NULL,
 name text NOT NULL CHECK(length(name) BETWEEN 1 AND 80),
 description text NOT NULL CHECK(length(description) <= 400),
 enabled boolean NOT NULL,
 schedule text CHECK(schedule IS NULL OR length(schedule) <= 120),
 project_id uuid REFERENCES projects(id),
 profile_id uuid,
 config jsonb,
 per_run_micros integer NOT NULL CHECK(per_run_micros BETWEEN 0 AND 2000000),
 monthly_micros integer NOT NULL CHECK(monthly_micros BETWEEN 0 AND 50000000),
 notify jsonb NOT NULL,
 state jsonb NOT NULL,
 next_run_at timestamptz,
 revision integer NOT NULL CHECK(revision > 0),
 created_at timestamptz NOT NULL,
 updated_at timestamptz NOT NULL,
 CHECK(executor = 'deterministic' OR profile_id IS NOT NULL OR NOT enabled),
 CHECK((kind = 'custom-research') = (config IS NOT NULL))
);
CREATE INDEX watch_definitions_due_idx ON watch_definitions(next_run_at) WHERE enabled;
CREATE TABLE watch_runs (
 id uuid PRIMARY KEY,
 watch_id uuid NOT NULL REFERENCES watch_definitions(id) ON DELETE CASCADE,
 watch_revision integer NOT NULL CHECK(watch_revision > 0),
 trigger text NOT NULL CHECK(trigger IN('schedule','manual','event')),
 state text NOT NULL CHECK(state IN('queued','running','succeeded','failed','skipped','cancelled')),
 idempotency_key text CHECK(idempotency_key IS NULL OR length(idempotency_key) <= 200),
 queued_at timestamptz NOT NULL,
 started_at timestamptz,
 finished_at timestamptz,
 lease_until timestamptz,
 summary text CHECK(summary IS NULL OR length(summary) <= 8192),
 delta jsonb,
 cost_micros integer CHECK(cost_micros IS NULL OR cost_micros >= 0),
 agent_task_id uuid,
 error text CHECK(error IS NULL OR error IN('PAUSED','BUDGET_EXHAUSTED','FEED_UNAVAILABLE','FEED_INVALID','AGENT_UNAVAILABLE','AGENT_FAILED','SOURCE_BLOCKED','TIMED_OUT','INTERNAL')),
 notified boolean NOT NULL,
 UNIQUE(watch_id, idempotency_key)
);
CREATE INDEX watch_runs_watch_idx ON watch_runs(watch_id, queued_at DESC);
CREATE UNIQUE INDEX watch_runs_one_active_idx ON watch_runs(watch_id) WHERE state IN('queued','running');
CREATE TABLE agent_controls (
 id integer PRIMARY KEY CHECK(id = 1),
 paused boolean NOT NULL,
 reason text CHECK(reason IS NULL OR length(reason) <= 400),
 changed_at timestamptz,
 revision integer NOT NULL CHECK(revision >= 0)
);
INSERT INTO agent_controls(id, paused, reason, changed_at, revision) VALUES(1, false, NULL, NULL, 0);
