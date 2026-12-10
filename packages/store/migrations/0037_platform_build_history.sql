-- Finished builds of the platform's own Jenkins jobs. Jenkins keeps a short retention; the control
-- plane keeps the summary it needs for trends. One row per (job, build number), written once.
CREATE TABLE platform_build_records (
  job text NOT NULL CHECK(length(job) BETWEEN 1 AND 100),
  number integer NOT NULL CHECK(number > 0),
  result text NOT NULL CHECK(result IN('SUCCESS','FAILURE','UNSTABLE','ABORTED','NOT_BUILT')),
  started_at timestamptz NOT NULL,
  duration_ms bigint NOT NULL CHECK(duration_ms >= 0),
  branch text CHECK(branch IS NULL OR length(branch) BETWEEN 1 AND 200),
  commit_sha text CHECK(commit_sha IS NULL OR commit_sha ~ '^[a-f0-9]{40}$'),
  failed_stage text CHECK(failed_stage IS NULL OR length(failed_stage) BETWEEN 1 AND 200),
  failed_tests jsonb NOT NULL DEFAULT '[]'::jsonb CHECK(jsonb_typeof(failed_tests) = 'array'),
  recorded_at timestamptz NOT NULL,
  PRIMARY KEY(job, number)
);
CREATE INDEX platform_build_records_started_idx ON platform_build_records(started_at);
-- Owner requests to start a platform job. The idempotency key makes a retried request return the
-- first outcome instead of queueing a second build.
CREATE TABLE platform_build_triggers (
  key text PRIMARY KEY CHECK(key ~ '^[A-Za-z0-9._:-]{16,128}$'),
  fingerprint text NOT NULL,
  job text NOT NULL CHECK(length(job) BETWEEN 1 AND 100),
  branch text CHECK(branch IS NULL OR length(branch) BETWEEN 1 AND 200),
  state text NOT NULL CHECK(state IN('pending','accepted','failed')),
  actor_id text NOT NULL,
  requested_at timestamptz NOT NULL,
  settled_at timestamptz
);
