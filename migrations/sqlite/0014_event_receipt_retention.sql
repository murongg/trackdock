-- Preview receipts used unscoped keys and expire on the first sweep.
ALTER TABLE event_receipts ADD COLUMN received_at BIGINT NOT NULL DEFAULT 0;
ALTER TABLE event_receipts DROP COLUMN name_hash;
CREATE INDEX IF NOT EXISTS idx_event_receipts_received_at ON event_receipts (received_at);
