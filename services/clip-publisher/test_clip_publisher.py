"""Tests for the clip publisher. The database ones need TEST_POSTGRES_URL."""

import os
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import MagicMock

import psycopg2
import pytest
import requests

import clip_publisher as cp

INIT_SQL = Path(__file__).resolve().parents[2] / "infrastructure/postgres/init.sql"
TEST_SCHEMA = "clip_publisher_test"
WHEN = datetime(2026, 12, 27, 12, 0, 0, 123000, tzinfo=timezone.utc)


def session_replying(status=200, body=None):
    session = MagicMock()
    session.post.return_value = MagicMock(status_code=status, text="reply")
    session.post.return_value.json.return_value = body
    return session


def accept_everything():
    session = MagicMock()

    def post(url, json, headers, timeout):
        ids = [clip["clip_id"] for clip in json["clips"]]
        reply = MagicMock(status_code=200)
        reply.json.return_value = {"accepted": ids, "rejected": []}
        return reply

    session.post.side_effect = post
    return session


def test_payload_uses_milliseconds_and_no_nan():
    payload = cp.to_payload(
        ("c1", 5, "login", "https://e", "https://t", WHEN, float("nan"), None, 7)
    )
    assert payload["detected_at"] == 1798372800123
    assert payload["intensity"] is None
    assert payload["duration"] is None


def test_send_passes_the_token_and_splits_the_reply():
    session = session_replying(
        body={"accepted": ["a"], "rejected": [{"clip_id": "b", "error": "bad"}]}
    )
    result = cp.send(session, "https://site", "tok", [{"clip_id": "a"}, {"clip_id": "b"}])
    assert result == (["a"], {"b": "bad"})
    assert session.post.call_args.kwargs["headers"] == {"Authorization": "Bearer tok"}


@pytest.mark.parametrize("session", [
    session_replying(status=500),
    session_replying(status=401),
    session_replying(body={"accepted": [], "rejected": []}),
    session_replying(body={}),
    MagicMock(post=MagicMock(side_effect=requests.ConnectionError("offline"))),
])
def test_send_raises_when_the_batch_was_not_taken(session):
    with pytest.raises(cp.PublishError):
        cp.send(session, "https://site", "tok", [{"clip_id": "a"}])


def test_delay():
    assert cp.next_delay(handled=3, failures=0) == cp.POLL_SECONDS
    assert cp.next_delay(handled=cp.BATCH_SIZE, failures=0) == 0
    assert [cp.next_delay(0, n) for n in (1, 2, 3)] == [10, 20, 40]
    assert cp.next_delay(0, 5000) == cp.MAX_BACKOFF_SECONDS


@pytest.fixture
def conn():
    url = os.getenv("TEST_POSTGRES_URL")
    if not url:
        pytest.skip("TEST_POSTGRES_URL is not set")
    conn = psycopg2.connect(url, options=f"-c search_path={TEST_SCHEMA}")
    with conn, conn.cursor() as cur:
        cur.execute(f"DROP SCHEMA IF EXISTS {TEST_SCHEMA} CASCADE")
        cur.execute(f"CREATE SCHEMA {TEST_SCHEMA}")
        cur.execute(INIT_SQL.read_text())
        cur.execute("INSERT INTO streamers (streamer_id, streamer_login) VALUES (1, 'known')")
    yield conn
    with conn, conn.cursor() as cur:
        cur.execute(f"DROP SCHEMA {TEST_SCHEMA} CASCADE")
    conn.close()


def save_clips(conn, *ids, broadcaster_id=1):
    with conn, conn.cursor() as cur:
        for clip_id in ids:
            cur.execute(
                "INSERT INTO clips (broadcaster_id, clip_id, embed_url, thumbnail_url,"
                " detected_at, intensity) VALUES (%s, %s, 'https://e', 'https://t', %s, 8)",
                (broadcaster_id, clip_id, WHEN),
            )


def unsent(conn):
    return [row[0] for row in cp.fetch_unsent(conn)]


def test_sent_clips_are_marked_and_not_sent_again(conn):
    save_clips(conn, "a", "b")
    session = accept_everything()
    assert cp.publish_batch(conn, session, "u", "t") == 2
    sent = session.post.call_args.kwargs["json"]["clips"]
    assert [(c["clip_id"], c["streamer_login"]) for c in sent] == [("a", "known"), ("b", "known")]
    assert cp.publish_batch(conn, session, "u", "t") == 0
    assert session.post.call_count == 1


def test_clips_survive_an_outage_and_go_out_afterwards(conn):
    save_clips(conn, "a")
    offline = MagicMock(post=MagicMock(side_effect=requests.ConnectionError("offline")))
    with pytest.raises(cp.PublishError):
        cp.publish_batch(conn, offline, "u", "t")
    save_clips(conn, "b")
    assert unsent(conn) == ["a", "b"]
    assert cp.publish_batch(conn, accept_everything(), "u", "t") == 2
    assert unsent(conn) == []


def test_a_refused_clip_is_recorded_and_does_not_block_others(conn):
    save_clips(conn, "bad", "good")
    session = session_replying(
        body={"accepted": ["good"], "rejected": [{"clip_id": "bad", "error": "why"}]}
    )
    cp.publish_batch(conn, session, "u", "t")
    assert unsent(conn) == []
    with conn, conn.cursor() as cur:
        cur.execute("SELECT publish_error, published_at FROM clips WHERE clip_id = 'bad'")
        assert cur.fetchone() == ("why", None)


def test_a_streamer_without_a_row_is_still_sent(conn):
    save_clips(conn, "a", broadcaster_id=99)
    session = accept_everything()
    cp.publish_batch(conn, session, "u", "t")
    assert session.post.call_args.kwargs["json"]["clips"][0]["streamer_login"] is None
