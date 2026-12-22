#!/usr/bin/env bash
# Unattended night: Omega Studio in the background, the night under caffeinate, restart on failure, trace export.
# Usage: scripts/night-supervisor.sh [--date YYYY-MM-DD] [--hours 6] [--every 60m] [--check-args]
set -u

DATE="$(date +%F)"
HOURS=6
EVERY=60m
CHECK_ARGS=0
MAX_RESTARTS=20
RESTART_DELAY=30
PORT=4318
STUDIO_WAIT=60

usage() { echo "Usage: $0 [--date YYYY-MM-DD] [--hours N] [--every Nm] [--check-args]" >&2; }

while [ $# -gt 0 ]; do
  case "$1" in
    --date) [ $# -ge 2 ] || { usage; exit 2; }; DATE="$2"; shift 2 ;;
    --hours) [ $# -ge 2 ] || { usage; exit 2; }; HOURS="$2"; shift 2 ;;
    --every) [ $# -ge 2 ] || { usage; exit 2; }; EVERY="$2"; shift 2 ;;
    --check-args) CHECK_ARGS=1; shift ;;
    *) usage; exit 2 ;;
  esac
done

case "$DATE" in [0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]) ;; *) echo "bad --date: $DATE" >&2; exit 2 ;; esac
case "$HOURS" in ''|*[!0-9.]*) echo "bad --hours: $HOURS" >&2; exit 2 ;; esac
case "$EVERY" in [0-9]*m) ;; *) echo "bad --every: $EVERY (e.g. 60m)" >&2; exit 2 ;; esac

if [ "$CHECK_ARGS" -eq 1 ]; then
  echo "date=$DATE hours=$HOURS every=$EVERY"
  exit 0
fi

cd "$(dirname "$0")/.." || exit 1
ROOT="$PWD"
OMEGA="$ROOT/node_modules/.bin/omega"
[ -x "$OMEGA" ] || { echo "missing $OMEGA: run npm install first" >&2; exit 1; }
RUN_DIR="runs/$DATE"
LOG="$RUN_DIR/run.log"
mkdir -p "$RUN_DIR/omega-traces"
log() { echo "$(date -u +%FT%TZ) supervisor: $*" | tee -a "$LOG"; }

STUDIO_PID=""
stop_studio() { [ -n "$STUDIO_PID" ] && kill "$STUDIO_PID" 2>/dev/null; STUDIO_PID=""; }
trap 'stop_studio' EXIT
trap 'log "interrupted"; exit 130' INT TERM

export NIGHT_WATCH_STUDIO_URL="http://127.0.0.1:$PORT"
NIGHT_WATCH_DATE="$DATE" "$OMEGA" dev --project . --no-open --reload off --port "$PORT" >"$RUN_DIR/studio.log" 2>&1 &
STUDIO_PID=$!
log "Omega Studio started (pid $STUDIO_PID): http://127.0.0.1:$PORT/ (key in .omega/studio.key)"

# Wait until Studio answers GET /studio/v1/info (up to STUDIO_WAIT seconds); the night then runs its stages through it.
KEY="$(cat .omega/studio.key 2>/dev/null || true)"
waited=0
until [ -n "$KEY" ] && curl -fsS -m 2 -o /dev/null -H "Authorization: Bearer $KEY" "$NIGHT_WATCH_STUDIO_URL/studio/v1/info" 2>/dev/null; do
  KEY="$(cat .omega/studio.key 2>/dev/null || true)"
  if [ "$waited" -ge "$STUDIO_WAIT" ]; then log "Studio did not answer in ${STUDIO_WAIT}s; the night runs in-process"; break; fi
  sleep 1; waited=$((waited + 1))
done
[ "$waited" -lt "$STUDIO_WAIT" ] && log "Studio answered after ${waited}s"

restarts=0
while :; do
  caffeinate -dis node src/cli.ts night --hours "$HOURS" --every "$EVERY" --date "$DATE"
  code=$?
  [ "$code" -eq 0 ] && { log "night finished"; break; }
  if [ "$restarts" -ge "$MAX_RESTARTS" ]; then log "giving up after $MAX_RESTARTS restarts (exit $code)"; break; fi
  restarts=$((restarts + 1))
  log "night exited $code; restart $restarts/$MAX_RESTARTS in ${RESTART_DELAY}s (resumes from checkpoint)"
  sleep "$RESTART_DELAY"
done

log "exporting traces"
# Night mode lists the Studio runs it started in studio-runs.txt (ids only); export each one's trace.
RUNS_FILE="$RUN_DIR/studio-runs.txt"
if [ -s "$RUNS_FILE" ]; then
  stamp="$(date +%H%M%S)"
  n=0
  while IFS= read -r run_id; do
    [ -n "$run_id" ] || continue
    n=$((n + 1))
    "$OMEGA" trace export --run "$run_id" --server "http://127.0.0.1:$PORT" --token-file .omega/studio.key \
      --format jsonl --out "$RUN_DIR/omega-traces/$run_id.jsonl" >>"$LOG" 2>&1 || log "trace export failed for $run_id"
  done < "$RUNS_FILE"
  log "exported $n Studio run traces"
else
  log "no Studio runs to export"
fi
stop_studio
log "Studio stopped"
[ "${code:-1}" -eq 0 ]
