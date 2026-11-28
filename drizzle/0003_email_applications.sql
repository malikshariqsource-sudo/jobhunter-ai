ALTER TABLE oauth_requests ADD COLUMN wants_send INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE gmail_connections ADD COLUMN can_send INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE gmail_connections ADD COLUMN sender TEXT;
--> statement-breakpoint
ALTER TABLE submission_attempts ADD COLUMN channel TEXT NOT NULL DEFAULT 'form';
--> statement-breakpoint
ALTER TABLE submission_attempts ADD COLUMN recipient TEXT;
--> statement-breakpoint
ALTER TABLE submission_attempts ADD COLUMN sender TEXT;
--> statement-breakpoint
ALTER TABLE submission_attempts ADD COLUMN provider_thread_id TEXT;
--> statement-breakpoint
ALTER TABLE submission_attempts ADD COLUMN thread_checked_at TEXT;
--> statement-breakpoint
CREATE INDEX submission_threads ON submission_attempts(owner,provider_thread_id) WHERE provider_thread_id IS NOT NULL;
