-- Older local validation could overwrite the admission status of a suspended project.
-- Preserve the lifecycle phase and invalidate any plans prepared with that stale status.
UPDATE projects AS project
SET status = 'suspended',
    revision = project.revision + 1,
    updated_at = now()
FROM project_lifecycles AS lifecycle
WHERE lifecycle.project_id = project.id
  AND project.status <> 'suspended';
