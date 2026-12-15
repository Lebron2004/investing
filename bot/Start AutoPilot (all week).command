#!/bin/bash
# StockWise AutoPilot for Schwab (Mac), all-week mode. Double-click once, e.g. Monday morning: it trades
# every market day (9:30am-4pm New York) and waits overnight and on weekends, until you close the window
# or press Ctrl+C. Keep the Mac plugged in with the lid open.
cd "$(dirname "$0")/.." || exit 1
clear
echo "StockWise AutoPilot (all week)"
echo "=============================="
if [ -d .git ] && command -v git >/dev/null 2>&1; then
  git pull --ff-only --quiet 2>/dev/null && echo "Up to date."
fi
if ! command -v node >/dev/null 2>&1; then
  echo "Node.js isn't installed. Install the LTS version from https://nodejs.org, then double-click this again."
  read -r -p "Press Enter to close."
  exit 1
fi
if [ ! -f bot/config.json ]; then
  echo "First run: let's set it up."
  node bot/schwab-bot.js setup || { read -r -p "Press Enter to close."; exit 1; }
fi
# Schwab's login lasts 7 days: log in now if it would run out within 5, so it lasts the whole week.
node bot/schwab-bot.js login --if-needed 5 || { read -r -p "Press Enter to close."; exit 1; }
# caffeinate keeps the Mac from sleeping while the bot runs (the screen can still turn off).
caffeinate -i node bot/schwab-bot.js run
echo
read -r -p "AutoPilot stopped. Press Enter to close this window."
