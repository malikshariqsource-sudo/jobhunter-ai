ALTER TABLE profiles ADD COLUMN employment_confirmed INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS discovery_queries (
  owner TEXT NOT NULL,
  provider TEXT NOT NULL,
  day TEXT NOT NULL,
  PRIMARY KEY(owner,provider,day)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS application_reviews (
  owner TEXT NOT NULL,
  job_id TEXT NOT NULL,
  company TEXT NOT NULL,
  title TEXT NOT NULL,
  url TEXT NOT NULL,
  reason TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(owner,job_id)
);
