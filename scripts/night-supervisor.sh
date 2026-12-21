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

NIGHT_WATCH_DATE="$DATE" "$OMEGA" dev --project . --no-open --port "$PORT" >"$RUN_DIR/studio.log" 2>&1 &
STUDIO_PID=$!
log "Omega Studio started (pid $STUDIO_PID): http://127.0.0.1:$PORT/ (key in .omega/studio.key)"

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
"$OMEGA" trace export --format jsonl --out "$RUN_DIR/omega-traces/traces-$(date +%H%M%S).jsonl" >>"$LOG" 2>&1 \
  || log "trace export failed"
stop_studio
log "Studio stopped"
[ "${code:-1}" -eq 0 ]
