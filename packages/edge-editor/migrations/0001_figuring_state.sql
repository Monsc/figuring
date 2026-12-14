-- Figuring Production Control Plane — Cloudflare D1 Schema (0001)
-- Safe to apply via: wrangler d1 migrations apply figuring-state --remote

CREATE TABLE IF NOT EXISTS sessions (
  session_id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  owner_email TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions (expires_at);

CREATE TABLE IF NOT EXISTS drafts (
  draft_id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  base_sha TEXT NOT NULL,
  edits_json TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(site_id, owner_id)
);

CREATE TABLE IF NOT EXISTS releases (
  release_id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  state TEXT NOT NULL,
  summary TEXT NOT NULL,
  base_sha TEXT NOT NULL,
  commit_sha TEXT,
  target_branch TEXT NOT NULL,
  workflow_run_id INTEGER,
  workflow_run_url TEXT,
  deployment_url TEXT,
  rollback_of_release_id TEXT,
  edits_json TEXT NOT NULL,
  diffs_json TEXT NOT NULL,
  verification_json TEXT,
  error_code TEXT,
  error_message TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_releases_site_created ON releases (site_id, created_at DESC);

CREATE TABLE IF NOT EXISTS manual_ledger (
  element_id TEXT NOT NULL,
  site_id TEXT NOT NULL,
  file_path TEXT NOT NULL,
  page_path TEXT NOT NULL,
  locale TEXT,
  author TEXT NOT NULL,
  previous_hash TEXT NOT NULL,
  current_hash TEXT NOT NULL,
  current_text_preview TEXT NOT NULL,
  source_sha TEXT NOT NULL,
  published_sha TEXT,
  status TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(site_id, element_id)
);

CREATE TABLE IF NOT EXISTS idempotency_keys (
  idem_key TEXT NOT NULL,
  scope TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  status_code INTEGER NOT NULL,
  response_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY(scope, idem_key)
);

CREATE TABLE IF NOT EXISTS audit_logs (
  audit_id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  outcome TEXT NOT NULL,
  release_id TEXT,
  error_code TEXT,
  metadata_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_audit_logs_site_created ON audit_logs (site_id, created_at DESC);

CREATE TABLE IF NOT EXISTS rate_limits (
  bucket_key TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL
);
