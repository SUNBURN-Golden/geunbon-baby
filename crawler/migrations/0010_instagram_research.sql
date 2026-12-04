CREATE TABLE IF NOT EXISTS offer_instagram_research (
  observation_id TEXT PRIMARY KEY REFERENCES offer_social_observations(id),
  source_type TEXT NOT NULL CHECK(source_type = 'instagram_post'),
  capture TEXT NOT NULL,
  observed_at INTEGER NOT NULL,
  processed_at INTEGER
);
CREATE INDEX IF NOT EXISTS offer_instagram_research_pending ON offer_instagram_research(processed_at, observed_at);
PRAGMA user_version=10;
