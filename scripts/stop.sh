#!/bin/bash
# Stop all Pat services: backend server + all CLI processes
# NOTE: This kills the CLI processes but leaves the herdr panes alive
# (so `start.sh` can restart them without recreating panes).
cd /Users/mehdimottaghi/projects/pat_IA

echo "Stopping Pat backend..."
pkill -f "node server.js" 2>/dev/null
sleep 1

echo "Stopping CLI processes (panes stay alive)..."
pkill -f "pat-cli.js" 2>/dev/null
pkill -f "pat-vendor-cli.js" 2>/dev/null
sleep 1

echo "✅ All Pat services stopped."
echo "   Server: $(lsof -i :4000 -sTCP:LISTEN 2>/dev/null | wc -l | tr -d ' ') listeners"
echo "   CLI processes: $(ps aux | grep -E 'pat-cli|pat-vendor-cli' | grep -v grep | wc -l | tr -d ' ') running"
echo "   Panes are still open — run scripts/start.sh to restart."