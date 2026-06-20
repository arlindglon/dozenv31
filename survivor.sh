#!/bin/bash
# Survivor script - keeps Next.js alive no matter what
# Writes PID file so we can track it

cd /home/z/my-project
PIDFILE="/home/z/my-project/.next-dev.pid"
LOGFILE="/home/z/my-project/dev.log"

while true; do
  # Kill any stale server
  if [ -f "$PIDFILE" ]; then
    OLD_PID=$(cat "$PIDFILE" 2>/dev/null)
    if [ -n "$OLD_PID" ] && kill -0 "$OLD_PID" 2>/dev/null; then
      # Still running, check if responding
      if curl --max-time 2 -s -o /dev/null http://localhost:3000 2>/dev/null; then
        sleep 10
        continue
      fi
      # Not responding, kill it
      kill "$OLD_PID" 2>/dev/null
      sleep 2
    fi
  fi

  # Start fresh
  node node_modules/.bin/next dev -p 3000 &>"$LOGFILE" &
  NEW_PID=$!
  echo "$NEW_PID" > "$PIDFILE"
  disown "$NEW_PID"
  
  # Wait for it to be ready
  sleep 10
  
  # Verify
  if curl --max-time 3 -s -o /dev/null http://localhost:3000 2>/dev/null; then
    echo "[$(date)] Server started PID=$NEW_PID" >> /home/z/my-project/survivor.log
  else
    echo "[$(date)] Server failed to start" >> /home/z/my-project/survivor.log
  fi
  
  sleep 5
done
