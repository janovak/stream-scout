-- Move the display tiers from 7, 9, 11 to 11, 15, 19. The count triggers read
-- the tiers from tier_counts, so they need no change.
DROP INDEX idx_clips_detected_9;
CREATE INDEX idx_clips_detected_15 ON clips(detected_at, id) WHERE intensity >= 15;
CREATE INDEX idx_clips_detected_19 ON clips(detected_at, id) WHERE intensity >= 19;

DELETE FROM tier_counts;
INSERT INTO tier_counts (tier, clips)
SELECT t.value, (SELECT COUNT(*) FROM clips WHERE intensity >= t.value)
FROM json_each('[11, 15, 19]') AS t;
