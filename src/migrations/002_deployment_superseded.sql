ALTER TABLE deployments DROP CONSTRAINT IF EXISTS deployments_status_check;

ALTER TABLE deployments
  ADD CONSTRAINT deployments_status_check
  CHECK (status IN (
    'pending', 'cloning', 'analyzing', 'building', 'deploying',
    'health_check', 'running', 'failed', 'cancelled', 'superseded'
  ));

CREATE UNIQUE INDEX IF NOT EXISTS applications_active_name_unique_idx
  ON applications (lower(name))
  WHERE deleted_at IS NULL;
