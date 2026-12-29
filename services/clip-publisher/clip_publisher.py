#!/usr/bin/env python3
"""
Clip Publisher

Sends clips saved in the local Postgres to the public site.

The Flink job only saves a clip. This service finds clips not yet sent, sends
them, and marks them. An internet outage therefore delays saved clips but does
not lose them. The site ignores a clip it already has, so a clip sent twice
(for example, if this service stops before marking it) is harmless.
"""

import logging
import math
import os
import time

import psycopg2
import requests
from prometheus_client import Counter, Gauge, start_http_server

BATCH_SIZE = 50  # the site accepts at most 100
POLL_SECONDS = 10
MAX_BACKOFF_SECONDS = 300
REQUEST_TIMEOUT_SECONDS = 30
METRICS_PORT = int(os.getenv("METRICS_PORT", "9102"))

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s - %(name)s - %(levelname)s - %(message)s"
)
logger = logging.getLogger("clip_publisher")

clips_published_total = Counter("clips_published_total", "Clips the site accepted")
clips_rejected_total = Counter("clips_rejected_total", "Clips the site refused as invalid")
oldest_unsent_clip_age_seconds = Gauge(
    "oldest_unsent_clip_age_seconds",
    "Age of the oldest clip still waiting to be sent, 0 when none is waiting",
)


class PublishError(Exception):
    """The site did not take the batch. Every clip in it stays unsent."""


def fetch_unsent(conn):
    with conn, conn.cursor() as cur:
        cur.execute("""
            SELECT c.clip_id, c.broadcaster_id, s.streamer_login, c.embed_url,
                   c.thumbnail_url, c.detected_at, c.intensity, c.duration,
                   c.vod_offset
            FROM clips c
            LEFT JOIN streamers s ON s.streamer_id = c.broadcaster_id
            WHERE c.published_at IS NULL AND c.publish_error IS NULL
            ORDER BY c.id
            LIMIT %s
        """, (BATCH_SIZE,))
        return cur.fetchall()


def _finite(value):
    """JSON has no NaN or infinity. The site reports a null as invalid."""
    return value if value is not None and math.isfinite(value) else None


def to_payload(row):
    (clip_id, broadcaster_id, streamer_login, embed_url, thumbnail_url,
     detected_at, intensity, duration, vod_offset) = row
    return {
        "clip_id": clip_id,
        "broadcaster_id": broadcaster_id,
        "streamer_login": streamer_login,
        "embed_url": embed_url,
        "thumbnail_url": thumbnail_url,
        "detected_at": round(detected_at.timestamp() * 1000),
        "intensity": _finite(intensity),
        "duration": _finite(duration),
        "vod_offset": vod_offset,
    }


def send(session, url, token, clips):
    """Send a batch. Returns (accepted clip ids, {rejected clip id: reason})."""
    try:
        response = session.post(
            url,
            json={"clips": clips},
            headers={"Authorization": f"Bearer {token}"},
            timeout=REQUEST_TIMEOUT_SECONDS,
        )
        if response.status_code != 200:
            raise PublishError(f"HTTP {response.status_code}: {response.text[:200]}")
        body = response.json()
        accepted = body["accepted"]
        rejected = {item["clip_id"]: item["error"] for item in body["rejected"]}
    except (requests.RequestException, ValueError, KeyError, TypeError) as e:
        raise PublishError(str(e)) from e

    if {clip["clip_id"] for clip in clips} != set(accepted) | set(rejected):
        raise PublishError("the reply does not account for every clip sent")
    return accepted, rejected


def mark(conn, accepted, rejected):
    with conn, conn.cursor() as cur:
        cur.execute(
            "UPDATE clips SET published_at = NOW() WHERE clip_id = ANY(%s)",
            (accepted,),
        )
        for clip_id, reason in rejected.items():
            cur.execute(
                "UPDATE clips SET publish_error = %s WHERE clip_id = %s",
                (reason, clip_id),
            )


def update_age_metric(conn):
    with conn, conn.cursor() as cur:
        cur.execute("""
            SELECT COALESCE(EXTRACT(EPOCH FROM NOW() - MIN(created_at)), 0)
            FROM clips
            WHERE published_at IS NULL AND publish_error IS NULL
        """)
        oldest_unsent_clip_age_seconds.set(float(cur.fetchone()[0]))


def publish_batch(conn, session, url, token):
    """Send one batch of unsent clips. Returns how many were handled."""
    update_age_metric(conn)
    rows = fetch_unsent(conn)
    if not rows:
        return 0
    accepted, rejected = send(session, url, token, [to_payload(row) for row in rows])
    mark(conn, accepted, rejected)
    clips_published_total.inc(len(accepted))
    clips_rejected_total.inc(len(rejected))
    for clip_id, reason in rejected.items():
        logger.error(f"The site refused clip {clip_id}, not retrying: {reason}")
    logger.info(f"Published {len(accepted)} clips")
    return len(rows)


def next_delay(handled, failures):
    """Seconds to wait before the next batch."""
    if failures:
        return min(POLL_SECONDS * 2 ** min(failures - 1, 10), MAX_BACKOFF_SECONDS)
    return 0 if handled == BATCH_SIZE else POLL_SECONDS


def main():
    postgres_url = os.environ["POSTGRES_URL"]
    site_url = os.environ["SITE_URL"].rstrip("/") + "/internal/clips"
    token = os.environ["SITE_INGEST_TOKEN"]
    if not token:
        raise SystemExit("SITE_INGEST_TOKEN is empty")

    start_http_server(METRICS_PORT)
    logger.info(f"Publishing clips to {site_url}")
    session = requests.Session()
    session.headers["User-Agent"] = "stream-scout-publisher"
    conn = None
    failures = 0
    while True:
        handled = 0
        try:
            if conn is None or conn.closed:
                conn = psycopg2.connect(postgres_url)
            handled = publish_batch(conn, session, site_url, token)
            failures = 0
        except (PublishError, psycopg2.Error) as e:
            failures += 1
            logger.warning(f"Publishing failed ({failures} in a row), will retry: {e}")
        time.sleep(next_delay(handled, failures))


if __name__ == "__main__":
    main()
