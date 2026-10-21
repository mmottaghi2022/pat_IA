#!/bin/bash
# Restart all Pat CLI processes — called by the dashboard reset button.
# IMPORTANT: kills CLI processes but keeps panes alive (never sends 'exit',
# which would close the pane permanently).
cd /Users/mehdimottaghi/projects/pat_IA

# Kill existing CLI processes (panes stay open)
pkill -f "pat-cli.js" 2>/dev/null
pkill -f "pat-vendor-cli.js" 2>/dev/null
sleep 2

# Restart 8 persona panes
herdr pane run wE:pS  'node pat-cli.js --name "Alex Morgan" --title "CEO" --dept "Executive"'
herdr pane run wE:pV  'node pat-cli.js --name "Tom Reyes" --title "Head of Operations" --dept "Operations"'
herdr pane run wE:pW  'node pat-cli.js --name "Sam Okafor" --title "Warehouse Supervisor" --dept "Operations"'
herdr pane run wE:pX  'node pat-cli.js --name "Lee Park" --title "Production Supervisor" --dept "Operations"'
herdr pane run wE:pT  'node pat-cli.js --name "Jane Lee" --title "Head of Finance" --dept "Finance"'
herdr pane run wE:pY  'node pat-cli.js --name "Priya Nair" --title "Accountant" --dept "Finance"'
herdr pane run wE:p11 'node pat-cli.js --name "Ink" --title "HIL" --dept "IT"'
herdr pane run wE:p0  'node pat-cli.js --name "Pip" --title "Head of Procurement" --dept "Purchase"'

# Restart 4 vendor panes
herdr pane run wE:p13 'node pat-vendor-cli.js --name "Acme Metals"'
herdr pane run wE:p14 'node pat-vendor-cli.js --name "Bosch Inc"'
herdr pane run wE:p15 'node pat-vendor-cli.js --name "Continental Tires GmbH"'
herdr pane run wE:p16 'node pat-vendor-cli.js --name "Northwind Co"'