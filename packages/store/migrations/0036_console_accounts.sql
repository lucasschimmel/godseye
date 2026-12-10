-- Console accounts beyond the single owner. The owner stays the owner_identity singleton and never
-- appears here. Administrators hold delegated platform authority; members hold only explicit
-- project grants. Authentication objects (users, passkeys, sessions) stay in the owner_* tables.
CREATE TABLE console_members (
  user_id text PRIMARY KEY REFERENCES owner_user(id),
  role text NOT NULL CHECK(role IN('admin','member')),
  status text NOT NULL CHECK(status IN('active','suspended')),
  email text CHECK(email IS NULL OR length(email) BETWEEN 3 AND 254),
  revision integer NOT NULL DEFAULT 0 CHECK(revision >= 0),
  created_by text NOT NULL,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL
);
CREATE TABLE console_project_grants (
  user_id text NOT NULL REFERENCES console_members(user_id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  role text NOT NULL CHECK(role IN('viewer','editor')),
  granted_by text NOT NULL,
  created_at timestamptz NOT NULL,
  PRIMARY KEY(user_id, project_id)
);
CREATE INDEX console_project_grants_project ON console_project_grants(project_id);
