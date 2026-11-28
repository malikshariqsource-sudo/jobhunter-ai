CREATE TABLE automation_health (id INTEGER PRIMARY KEY CHECK(id=1), last_contact TEXT NOT NULL);
--> statement-breakpoint
ALTER TABLE daily_reports ADD COLUMN email_status TEXT;
--> statement-breakpoint
ALTER TABLE daily_reports ADD COLUMN email_receipt TEXT;
