ALTER TABLE profiles ADD COLUMN cv_attachment TEXT;
--> statement-breakpoint
CREATE TABLE oauth_requests (state TEXT PRIMARY KEY, owner TEXT NOT NULL, verifier TEXT NOT NULL, expires_at INTEGER NOT NULL);
--> statement-breakpoint
CREATE TABLE gmail_connections (owner TEXT PRIMARY KEY, refresh_token TEXT NOT NULL, connected_at TEXT NOT NULL);
--> statement-breakpoint
CREATE TABLE recruiter_messages (
  owner TEXT NOT NULL, message_id TEXT NOT NULL, thread_id TEXT NOT NULL,
  sender TEXT NOT NULL, subject TEXT NOT NULL, category TEXT NOT NULL,
  received_at TEXT NOT NULL, interview_at TEXT, job_id TEXT,
  PRIMARY KEY(owner,message_id)
);
--> statement-breakpoint
CREATE INDEX recruiter_by_date ON recruiter_messages(owner,received_at DESC);
--> statement-breakpoint
CREATE TABLE private_jobs (
  owner TEXT NOT NULL, job_id TEXT NOT NULL, payload TEXT NOT NULL, expires_at INTEGER NOT NULL,
  PRIMARY KEY(owner,job_id)
);
--> statement-breakpoint
CREATE TABLE automation_runs (
  id TEXT PRIMARY KEY, owner TEXT NOT NULL, day TEXT NOT NULL, trigger TEXT NOT NULL,
  status TEXT NOT NULL, started_at TEXT NOT NULL, completed_at TEXT, summary TEXT
);
--> statement-breakpoint
CREATE UNIQUE INDEX automation_owner_running ON automation_runs(owner) WHERE status='running';
--> statement-breakpoint
CREATE INDEX automation_owner_date ON automation_runs(owner,day DESC,started_at DESC);
--> statement-breakpoint
CREATE TABLE submission_attempts (
  owner TEXT NOT NULL, job_id TEXT NOT NULL, day TEXT NOT NULL, status TEXT NOT NULL,
  company TEXT NOT NULL, title TEXT NOT NULL, receipt TEXT, updated_at TEXT NOT NULL,
  PRIMARY KEY(owner,job_id)
);
