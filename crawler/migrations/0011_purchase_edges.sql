CREATE INDEX IF NOT EXISTS offer_purchase_destinations
  ON offer_discovery_edges(destination, observed_at DESC) WHERE relation='purchase';

PRAGMA user_version=11;
