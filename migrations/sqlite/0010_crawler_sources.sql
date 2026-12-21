ALTER TABLE ai_crawler_hits ADD COLUMN verification TEXT NOT NULL DEFAULT 'unverified';
ALTER TABLE ai_crawler_hits ADD COLUMN network TEXT NOT NULL DEFAULT '';
