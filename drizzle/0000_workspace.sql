CREATE TABLE IF NOT EXISTS profiles (
  owner TEXT PRIMARY KEY,
  preferences TEXT NOT NULL DEFAULT '{}',
  cv TEXT,
  cv_updated TEXT,
  daily INTEGER NOT NULL DEFAULT 0
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS applications (
  owner TEXT NOT NULL,
  job_id TEXT NOT NULL,
  company TEXT NOT NULL,
  title TEXT NOT NULL,
  url TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'saved',
  applied_at TEXT,
  reply_at TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(owner,job_id)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS applications_by_owner ON applications (owner,updated_at DESC);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS feed_cache (
  feed TEXT PRIMARY KEY,
  payload TEXT NOT NULL,
  fetched_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS daily_reports (
  owner TEXT NOT NULL,
  day TEXT NOT NULL,
  payload TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY(owner,day)
);
