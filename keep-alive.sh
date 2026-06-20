#!/bin/bash
# Keep-alive script that ensures Next.js dev server stays running
cd /home/z/my-project
while true; do
  # Check if server is responding
  if ! curl --max-time 3 -s -o /dev/null http://localhost:3000 2>/dev/null; then
    # Server not responding, kill any stale processes
    pkill -f "next dev" 2>/dev/null
    pkill -f "next-server" 2>/dev/null
    sleep 2
    # Start fresh
    node node_modules/.bin/next dev -p 3000 &>/home/z/my-project/dev.log &
    disown
    sleep 8
    echo "[$(date)] Server restarted" >> /home/z/my-project/keep-alive.log
  fi
  sleep 5
done
