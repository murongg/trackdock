ALTER TABLE events ADD COLUMN IF NOT EXISTS asn LowCardinality(String) DEFAULT '';
ALTER TABLE events ADD COLUMN IF NOT EXISTS network_provider LowCardinality(String) DEFAULT '';
