#!/bin/bash

# Stream Scout - Start Script
# Run this to start all services from scratch

set -e

echo "=== Stream Scout Startup ==="
echo ""

echo "[1/2] Stopping existing containers..."
docker compose down

echo ""
# All three services run as uid:gid 9999 and refresh the Twitch token by
# writing a temp file into secrets/ and renaming it -- so that directory must
# be owned by (or group 9999 and group-writable). A bind source that Docker
# or an old re-seed created as root:root, or 0755, silently breaks every
# future token refresh. Normalise it here, from inside a throwaway container
# so this works without host root. 2775 keeps new lock/temp files in gid 9999.
if [ -d ./secrets ]; then
    if ! docker run --rm -v "$(pwd)/secrets:/secrets" busybox:1.36 sh -c '
            set -e
            chgrp 9999 /secrets
            chmod 2775 /secrets
            [ -e /secrets/twitch_user_tokens.json ] &&
                chgrp 9999 /secrets/twitch_user_tokens.json || true'; then
        echo "WARNING: could not normalise ./secrets ownership/permissions." >&2
        echo "         Token refresh will fail unless ./secrets is group 9999 and" >&2
        echo "         mode 2775. Fix with: sudo chgrp -R 9999 ./secrets && sudo chmod 2775 ./secrets" >&2
    fi
fi

echo "[2/2] Starting all services..."
# --wait blocks until every service with a health check reports healthy,
# flink-jobmanager included (see its health check in docker-compose.yml).
# That health check itself confirms the Clip Detector job is registered,
# not just that flink-jobmanager's REST API answers -- those are not the
# same moment in Flink Application Mode. See the health check in
# docker-compose.yml for why that distinction matters.
#
# flink-jobmanager runs the job itself, as part of its own startup. There
# is no separate submission step for this script to wait on or perform.
CONTAINERS_UP=1
if ! docker compose up -d --wait --wait-timeout 500; then
    CONTAINERS_UP=0
    echo "" >&2
    echo "ERROR: not every container reported healthy within 500 seconds." >&2
fi

echo ""
echo "Flink job status:"
if ! FLINK_LIST=$(docker exec streamscout-flink-jobmanager flink list 2>&1); then
    echo "Could not check: $FLINK_LIST" >&2
    CONTAINERS_UP=0
else
    echo "$FLINK_LIST"
fi

# The line above is for display. This is the actual check: the health
# check gates --wait on the job being RUNNING already, but that was a
# moment ago -- re-check now, immediately before reporting to the
# operator, the same way the health check itself does (job name and
# state both, not just that the job appears at all in some state).
JOB_STATE=$(curl -sf http://localhost:8081/jobs/overview 2>/dev/null | python3 -c '
import json, sys
try:
    d = json.load(sys.stdin)
    print("RUNNING" if any(j.get("name") == "Clip Detector Job" and j.get("state") == "RUNNING" for j in d.get("jobs", [])) else "NOT_RUNNING")
except Exception:
    print("NOT_RUNNING")
' 2>/dev/null || echo "NOT_RUNNING")
if [ "$JOB_STATE" != "RUNNING" ]; then
    CONTAINERS_UP=0
fi

# The banner below reflects CONTAINERS_UP's final value -- after both
# checks above, not just the first one. Printing it any earlier risked
# showing "Startup Complete" and then having a later check silently
# invalidate it, leaving a misleading banner on screen even though the
# script still exited 1.
echo ""
if [ "$CONTAINERS_UP" -eq 1 ]; then
    echo "=== Startup Complete ==="
else
    echo "=== Startup Failed ==="
    echo ""
    echo "WARNING: see the ERROR above. Check 'docker compose ps' below" >&2
    echo "for which container, then 'docker logs <name>' for why." >&2
fi
echo ""
echo "Services running:"
docker compose ps --format "table {{.Name}}\t{{.Status}}" || true
echo ""
echo "URLs:"
echo "  Site:      $(grep '^SITE_URL=' .env | cut -d= -f2-)"
echo "  Flink UI:  http://localhost:8081"
echo "  Grafana:   http://localhost:3000 (admin/admin)"
echo ""
if [ "$CONTAINERS_UP" -eq 1 ]; then
    exit 0
else
    exit 1
fi
