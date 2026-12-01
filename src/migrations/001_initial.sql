CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text NOT NULL UNIQUE,
  password_hash text,
  google_sub text UNIQUE,
  role text NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'admin')),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (password_hash IS NOT NULL OR google_sub IS NOT NULL)
);

CREATE TABLE IF NOT EXISTS applications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL REFERENCES users(id),
  name text NOT NULL,
  repo text NOT NULL,
  branch text NOT NULL DEFAULT 'main',
  port integer NOT NULL DEFAULT 3000 CHECK (port BETWEEN 1024 AND 65535),
  profile text NOT NULL DEFAULT 'small' CHECK (profile IN ('small', 'medium')),
  framework text NOT NULL DEFAULT 'Auto-detect',
  build_command text NOT NULL DEFAULT '',
  start_command text NOT NULL DEFAULT '',
  environment_keys text[] NOT NULL DEFAULT '{}',
  environment_ciphertext text,
  status text NOT NULL DEFAULT 'CREATED',
  public_url text,
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  UNIQUE (owner_id, name)
);

CREATE INDEX IF NOT EXISTS applications_owner_created_idx
  ON applications(owner_id, created_at DESC) WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS deployments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  application_id uuid NOT NULL REFERENCES applications(id),
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'cloning', 'analyzing', 'building', 'deploying', 'health_check', 'running', 'failed', 'cancelled')),
  image text,
  error text,
  queued_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  finished_at timestamptz
);

CREATE INDEX IF NOT EXISTS deployments_app_queued_idx
  ON deployments(application_id, queued_at DESC);

CREATE TABLE IF NOT EXISTS deployment_logs (
  id bigserial PRIMARY KEY,
  deployment_id uuid NOT NULL REFERENCES deployments(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  line text NOT NULL
);

CREATE INDEX IF NOT EXISTS deployment_logs_deployment_id_idx
  ON deployment_logs(deployment_id, id DESC);

CREATE TABLE IF NOT EXISTS audit_logs (
  id bigserial PRIMARY KEY,
  user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  action text NOT NULL,
  detail text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS audit_logs_created_idx ON audit_logs(created_at DESC);
