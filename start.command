#!/bin/bash
cd "$(dirname "$0")"
if ! command -v node >/dev/null 2>&1; then echo "Node.js is not installed. Get it from nodejs.org, then run this again."; read -r -p "Press Enter to close"; exit 1; fi
[ -d node_modules ] || { echo "First-time setup (takes a minute)..."; npm install || { read -r -p "Setup failed. Press Enter to close"; exit 1; }; }
(sleep 3; open http://localhost:3000) &
npm start
