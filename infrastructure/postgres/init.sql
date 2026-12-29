-- Twitch Stream Highlights System - Database Schema

-- Streamers table: stores metadata about monitored streamers
CREATE TABLE streamers (
    streamer_id BIGINT PRIMARY KEY,
    streamer_login VARCHAR(255) NOT NULL,
    allows_clipping BOOLEAN DEFAULT TRUE,
    first_seen_at TIMESTAMPTZ DEFAULT NOW(),
    last_seen_at TIMESTAMPTZ DEFAULT NOW(),
    -- Both marks carry the same 7-day self-heal rule (spec 004 D5). A NULL
    -- means "never refused". A mark older than 7 days is stale: the channel
    -- is tried once more, success clears it, a fresh refusal resets it.
    -- Without the timestamp a channel that fixes its settings stays dark
    -- forever, which is what allows_clipping did on its own.
    eventsub_refused_at TIMESTAMPTZ,   -- last "subscription missing proper authorization"
    clipping_disabled_at TIMESTAMPTZ   -- last time allows_clipping was set FALSE
);

CREATE INDEX idx_streamers_last_seen ON streamers(last_seen_at);
CREATE INDEX idx_streamers_login ON streamers(streamer_login);

-- Clips table: stores clip metadata created by anomaly detection
CREATE TABLE clips (
    id SERIAL PRIMARY KEY,
    broadcaster_id BIGINT NOT NULL,
    clip_id VARCHAR(255) NOT NULL UNIQUE,
    embed_url TEXT NOT NULL,
    thumbnail_url TEXT NOT NULL,
    detected_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    intensity FLOAT,  -- Standard deviations above mean (Z-score), nullable for legacy clips
    duration FLOAT,   -- seconds, from Twitch Get Clips; null if video unavailable or offset not yet computed
    vod_offset INTEGER,  -- seconds into the VOD where the clip starts; null under the same conditions as duration
    published_at TIMESTAMPTZ,  -- when the public site accepted the clip; null while it waits to be sent
    publish_error TEXT  -- why the site refused the clip; such a clip is not sent again
);

CREATE INDEX idx_clips_detected_at ON clips(detected_at DESC);
CREATE INDEX idx_clips_broadcaster_id ON clips(broadcaster_id);
CREATE INDEX idx_clips_created_at ON clips(created_at DESC);
CREATE INDEX idx_clips_intensity_detected ON clips(intensity, detected_at DESC);  -- For filtered queries

-- The clip publisher looks for these every few seconds.
CREATE INDEX idx_clips_unpublished ON clips(id) WHERE published_at IS NULL AND publish_error IS NULL;

-- Add foreign key relationship (optional, as streamers may be transient)
-- ALTER TABLE clips ADD CONSTRAINT fk_clips_broadcaster
--     FOREIGN KEY (broadcaster_id) REFERENCES streamers(streamer_id);
