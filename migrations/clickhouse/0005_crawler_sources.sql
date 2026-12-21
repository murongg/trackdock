ALTER TABLE ai_crawler_hits ADD COLUMN IF NOT EXISTS verification LowCardinality(String) DEFAULT 'unverified';
ALTER TABLE ai_crawler_hits ADD COLUMN IF NOT EXISTS network LowCardinality(String) DEFAULT '';
