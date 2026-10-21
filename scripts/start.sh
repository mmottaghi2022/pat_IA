#!/bin/bash
# Start all Pat services: backend server + all panes
cd /Users/mehdimottaghi/projects/pat_IA

# 1. Start backend (if not already running)
if lsof -i :4000 -sTCP:LISTEN > /dev/null 2>&1; then
  echo "Backend already running on :4000"
else
  echo "Starting Pat backend..."
  nohup node server.js > /tmp/pat_server.log 2>&1 &
  sleep 2
fi

# 2. Start panes — 8 personas
echo "Starting persona panes..."
herdr pane run wE:pS  'node pat-cli.js --name "Alex Morgan" --title "CEO" --dept "Executive"'
herdr pane run wE:pV  'node pat-cli.js --name "Tom Reyes" --title "Head of Operations" --dept "Operations"'
herdr pane run wE:pW  'node pat-cli.js --name "Sam Okafor" --title "Warehouse Supervisor" --dept "Operations"'
herdr pane run wE:pX  'node pat-cli.js --name "Lee Park" --title "Production Supervisor" --dept "Operations"'
herdr pane run wE:pT  'node pat-cli.js --name "Jane Lee" --title "Head of Finance" --dept "Finance"'
herdr pane run wE:pY  'node pat-cli.js --name "Priya Nair" --title "Accountant" --dept "Finance"'
herdr pane run wE:p11 'node pat-cli.js --name "Ink" --title "HIL" --dept "IT"'
herdr pane run wE:p0  'node pat-cli.js --name "Pip" --title "Head of Procurement" --dept "Purchase"'

# 3. Start panes — 4 vendors
echo "Starting vendor panes..."
herdr pane run wE:p13 'node pat-vendor-cli.js --name "Acme Metals"'
herdr pane run wE:p14 'node pat-vendor-cli.js --name "Bosch Inc"'
herdr pane run wE:p15 'node pat-vendor-cli.js --name "Continental Tires GmbH"'
herdr pane run wE:p16 'node pat-vendor-cli.js --name "Northwind Co"'

sleep 3
echo "✅ Pat started."
echo "   Server: http://localhost:4000"
echo "   Panes:  $(ps aux | grep -E 'pat-cli|pat-vendor-cli' | grep -v grep | wc -l | tr -d ' ') running"