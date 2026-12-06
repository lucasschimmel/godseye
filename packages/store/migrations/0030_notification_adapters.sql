-- Notification channels become an adapter system: a second kind (Discord incoming webhook), an optional
-- project binding (NULL = global channel receiving every project's messages), a non-secret display hint
-- (last 4 characters of the Discord webhook id) and the RATE_LIMITED failure reason (HTTP 429).
ALTER TABLE notification_channels DROP CONSTRAINT notification_channels_kind_check;
ALTER TABLE notification_channels ADD CONSTRAINT notification_channels_kind_check CHECK(kind IN('webhook','discord'));
ALTER TABLE notification_channels DROP CONSTRAINT notification_channels_test_reason_check;
ALTER TABLE notification_channels ADD CONSTRAINT notification_channels_test_reason_check CHECK(test_reason IN('TARGET_BLOCKED','DNS_FAILED','CONNECTION_FAILED','TLS_FAILED','TIMED_OUT','REJECTED','RATE_LIMITED','REDIRECT_REFUSED','SERVER_ERROR','NO_CONFIRMATION'));
ALTER TABLE notification_channels DROP CONSTRAINT notification_channels_delivery_reason_check;
ALTER TABLE notification_channels ADD CONSTRAINT notification_channels_delivery_reason_check CHECK(delivery_reason IN('TARGET_BLOCKED','DNS_FAILED','CONNECTION_FAILED','TLS_FAILED','TIMED_OUT','REJECTED','RATE_LIMITED','REDIRECT_REFUSED','SERVER_ERROR','NO_CONFIRMATION'));
ALTER TABLE notification_channels ADD COLUMN project_id uuid REFERENCES projects(id);
ALTER TABLE notification_channels ADD COLUMN hint text CHECK(hint IS NULL OR length(hint) BETWEEN 1 AND 8);
CREATE INDEX notification_channels_project_idx ON notification_channels(project_id) WHERE state='active' AND project_id IS NOT NULL;
