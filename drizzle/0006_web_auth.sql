CREATE TABLE IF NOT EXISTS web_login_requests (
  state_hash TEXT PRIMARY KEY NOT NULL,
  verifier TEXT NOT NULL,
  nonce TEXT NOT NULL,
  return_to TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS web_login_requests_expiry ON web_login_requests(expires_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS web_sessions (
  token_hash TEXT PRIMARY KEY NOT NULL,
  owner TEXT NOT NULL,
  email TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS web_sessions_expiry ON web_sessions(expires_at);
