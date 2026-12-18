-- An automatic retry waits for a jittered exponential backoff; the scheduler leaves a queued run
-- alone until this instant. NULL means the run may be dispatched as soon as limits allow.
ALTER TABLE job_runs ADD COLUMN not_before timestamptz;
-- Repeated failures of one job definition raise their own incident kind.
ALTER TABLE incidents DROP CONSTRAINT incidents_kind_check;
ALTER TABLE incidents ADD CONSTRAINT incidents_kind_check CHECK(kind IN('archive-lag','headroom','rotation-failure','health','provider','accounting','budget','external-uptime','job'));
