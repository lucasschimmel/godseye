CREATE TABLE cell_provisioning (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES projects(id),
  environment_id uuid NOT NULL UNIQUE REFERENCES environments(id),
  application_preparation_id uuid NOT NULL UNIQUE REFERENCES infrastructure_preparations(id),
  database_preparation_id uuid NOT NULL UNIQUE REFERENCES database_preparations(id),
  database_allocation_id uuid NOT NULL,
  intent_hash text NOT NULL,
  state text NOT NULL CHECK(state IN ('preparing','queued','waiting','interrupted','ready','stopping','stopped','resuming','releasing','released')),
  transition_key text,
  error_code text,
  backend_revision integer,
  job_id uuid,
  updated_at timestamptz NOT NULL
);
