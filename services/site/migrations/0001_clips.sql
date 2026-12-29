-- Times are epoch milliseconds, as the clip detector reports them.
CREATE TABLE clips (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    clip_id TEXT NOT NULL UNIQUE,
    broadcaster_id INTEGER NOT NULL,
    streamer_login TEXT,
    embed_url TEXT NOT NULL,
    thumbnail_url TEXT NOT NULL,
    detected_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    intensity REAL NOT NULL,
    duration REAL,
    vod_offset INTEGER
);

-- One index per tier, so a page reads about 25 rows even in a rare tier.
-- SQLite uses a partial index only when the query repeats its condition as a
-- literal, which is why src/index.js has literal SQL per tier.
CREATE INDEX idx_clips_detected ON clips(detected_at, id);
CREATE INDEX idx_clips_detected_9 ON clips(detected_at, id) WHERE intensity >= 9;
CREATE INDEX idx_clips_detected_11 ON clips(detected_at, id) WHERE intensity >= 11;

-- Running counts, because COUNT(*) is billed for every row it reads. Each row
-- counts the clips at that tier or higher. The triggers keep them exact: an
-- insert skipped by ON CONFLICT DO NOTHING does not fire one.
CREATE TABLE tier_counts (
    tier INTEGER PRIMARY KEY,
    clips INTEGER NOT NULL DEFAULT 0
);
INSERT INTO tier_counts (tier) VALUES (7), (9), (11);

CREATE TRIGGER clips_count_insert AFTER INSERT ON clips
BEGIN
    UPDATE tier_counts SET clips = clips + 1 WHERE tier <= NEW.intensity;
END;

CREATE TRIGGER clips_count_delete AFTER DELETE ON clips
BEGIN
    UPDATE tier_counts SET clips = clips - 1 WHERE tier <= OLD.intensity;
END;
