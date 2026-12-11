#!/bin/bash
# StockWise AutoPilot for Schwab (Mac). Double-click this file in the morning: it trades today and
# stops by itself after the market closes. Keep the window open and the Mac plugged in and awake.
cd "$(dirname "$0")/.." || exit 1
clear
echo "StockWise AutoPilot"
echo "==================="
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
# Schwab needs a fresh login every 7 days: this only asks when it's due.
node bot/schwab-bot.js login --if-needed || { read -r -p "Press Enter to close."; exit 1; }
# caffeinate keeps the Mac from sleeping while the bot runs (the screen can still turn off).
caffeinate -i node bot/schwab-bot.js run --today
echo
read -r -p "AutoPilot is done for today. Press Enter to close this window."
