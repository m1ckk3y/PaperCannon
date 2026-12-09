#!/usr/bin/env bash
# Start the arbitrage bot: FastAPI backend (:8000) + Vite dev server (:5173).
#
#   ./start.sh            # backend + frontend
#   ./start.sh backend    # backend only
#   ./start.sh frontend   # frontend only
#   ./start.sh stop       # stop both
#
# Logs land in ./logs/. The Vite dev server proxies /api to the backend, so
# the dashboard is reachable at http://localhost:5173 and the API directly at
# http://127.0.0.1:8000.
set -euo pipefail

cd "$(dirname "$0")"
ROOT="$PWD"
LOGS="$ROOT/logs"
mkdir -p "$LOGS"

# Paper-trading seed. Override by exporting these before calling the script.
export ARBITRAGE_PAPER_STARTING_QUOTE="${ARBITRAGE_PAPER_STARTING_QUOTE:-3000}"
export ARBITRAGE_PAPER_BASE_SEED_QUOTE="${ARBITRAGE_PAPER_BASE_SEED_QUOTE:-3000}"
export ARBITRAGE_PAPER_NOTIONAL_PCT="${ARBITRAGE_PAPER_NOTIONAL_PCT:-0.15}"
export ARBITRAGE_PAPER_REBALANCE_TARGET="${ARBITRAGE_PAPER_REBALANCE_TARGET:-5}"

PY="$ROOT/venv/bin/python"

# node/npm must be found even when this script is launched from a context that
# has a minimal PATH (cron, systemd, a bare `sh -c`, an IDE task). That is what
# produced "nohup: failed to run command 'npm': No such file or directory":
# npm lives in ~/.local/bin, which such shells do not include. Prepend the
# usual install locations and then pin npm to an absolute path.
for d in "$HOME/.local/bin" "$HOME/.hermes/tools/node-26.12.1-linux-x64/bin" \
         "$HOME/.hermes/tools/npm-12.2.2-linux-x64/bin"; do
  [ -d "$d" ] && case ":$PATH:" in *":$d:"*) ;; *) PATH="$d:$PATH" ;; esac
done
export PATH

NPM="$(command -v npm || true)"
if [ -z "$NPM" ]; then
  echo "error: npm not found — cannot start the frontend." >&2
  echo "       Looked in: $HOME/.local/bin, ~/.hermes/tools/node-*/bin, and \$PATH." >&2
  echo "       Fix: export PATH=\"$HOME/.local/bin:$PATH\"  (or install Node.js)." >&2
  echo "       The backend can still be started alone:  ./start.sh backend" >&2
  exit 1
fi

# The script binds Vite explicitly (see start_frontend), so the readiness
# probe targets the same address the browser will use. Probing "localhost"
# used to be required because Vite defaulted to ::1 only.
FRONT_HOST="${ARBITRAGE_FRONTEND_HOST:-0.0.0.0}"
# Probe loopback: it answers regardless of whether Vite bound 0.0.0.0 or
# 127.0.0.1, so readiness works in both LAN and loopback-only modes.
FRONT_URL="http://127.0.0.1:5173/"

# Seconds to wait for each service. The backend seeds inventory by probing a
# live ticker on every venue (6 venues x 6 pairs), which can take 60-90s, so
# the old hard-coded 60s sometimes declared "did NOT come up" while the server
# was merely still seeding. Override with WAIT=... if your host is slower.
WAIT="${WAIT:-120}"

is_up() { curl -sf -m 2 -o /dev/null "$1"; }

start_backend() {
  if is_up http://127.0.0.1:8000/health; then
    echo "backend already running on :8000"
    return
  fi
  echo "starting backend on :8000 ..."
  # setsid puts the server in its own session so it survives the parent shell
  # exiting (a plain nohup child is still in the caller's process group and dies
  # when that group is torn down, e.g. when the launching terminal closes).
  setsid nohup "$PY" -m uvicorn backend.app.main:app \
    --host 127.0.0.1 --port 8000 \
    >"$LOGS/backend.log" 2>&1 < /dev/null &
  echo $! >"$LOGS/backend.pid"

  for _ in $(seq 1 "$WAIT"); do
    if is_up http://127.0.0.1:8000/health; then
      echo "backend ready (pid $(cat "$LOGS/backend.pid"))"
      return
    fi
    sleep 1
  done
  echo "backend did NOT come up — see $LOGS/backend.log" >&2
  tail -n 20 "$LOGS/backend.log" >&2 || true
  exit 1
}

start_frontend() {
  if is_up "$FRONT_URL"; then
    echo "frontend already running on :5173"
    return
  fi
  echo "starting frontend on ${FRONT_HOST}:5173 ..."
  # Bind to FRONT_HOST (default 0.0.0.0) so the dashboard is reachable from
  # the local network. Set ARBITRAGE_FRONTEND_HOST=127.0.0.1 to keep it
  # loopback-only. Binding explicitly matters: left to itself Vite may listen
  # on ::1 only, which the 127.0.0.1 readiness probe would not see.
  ( cd "$ROOT/frontend" && setsid nohup "$NPM" run dev -- --host "$FRONT_HOST" \
      >"$LOGS/frontend.log" 2>&1 < /dev/null & echo $! >"$LOGS/frontend.pid" )

  for _ in $(seq 1 "$WAIT"); do
    if is_up "$FRONT_URL"; then
      echo "frontend ready (pid $(cat "$LOGS/frontend.pid"))"
      return
    fi
    sleep 1
  done
  echo "frontend did NOT come up — see $LOGS/frontend.log" >&2
  tail -n 20 "$LOGS/frontend.log" >&2 || true
  exit 1
}

stop_all() {
  for name in backend frontend; do
    pidfile="$LOGS/$name.pid"
    if [ -f "$pidfile" ]; then
      pid="$(cat "$pidfile")"
      if kill -0 "$pid" 2>/dev/null; then
        kill "$pid" 2>/dev/null || true
        echo "stopped $name (pid $pid)"
      fi
      rm -f "$pidfile"
    fi
  done
  # Catch strays started outside this script.
  pkill -f "uvicorn backend.app.main" 2>/dev/null || true
  pkill -f "vite" 2>/dev/null || true
}

case "${1:-all}" in
  backend)  start_backend ;;
  frontend) start_frontend ;;
  stop)     stop_all ;;
  all)      start_backend; start_frontend ;;
  *) echo "usage: $0 [all|backend|frontend|stop]" >&2; exit 2 ;;
esac

if [ "${1:-all}" != "stop" ]; then
  echo
  echo "dashboard : http://localhost:5173"
  if [ "$FRONT_HOST" = "0.0.0.0" ] || [ "$FRONT_HOST" = "::" ]; then
    LAN_IP="$(ip -4 route get 1.1.1.1 2>/dev/null | awk '{print $7; exit}')"
    [ -n "$LAN_IP" ] && echo "LAN       : http://${LAN_IP}:5173"
  fi
  echo "api       : http://127.0.0.1:8000/api/state"
  echo "logs      : $LOGS/"
fi
