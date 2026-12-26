-- Keep an inconclusive R2 PUT in the queue until it has had time to finish.
-- Existing entries and normal cleanup retries remain immediately eligible.
ALTER TABLE r2_cleanup_queue ADD COLUMN not_before TEXT;
