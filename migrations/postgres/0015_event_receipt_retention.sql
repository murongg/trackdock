-- Preview receipts used unscoped keys and expire on the first sweep.
ALTER TABLE event_receipts ADD COLUMN IF NOT EXISTS received_at BIGINT NOT NULL DEFAULT 0;
ALTER TABLE event_receipts DROP COLUMN IF EXISTS name_hash;
CREATE INDEX IF NOT EXISTS idx_event_receipts_received_at ON event_receipts (received_at);
