CREATE TABLE google_alert_feeds (
  owner TEXT PRIMARY KEY,
  url_cipher TEXT NOT NULL,
  last_checked INTEGER,
  state TEXT
);
