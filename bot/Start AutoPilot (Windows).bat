@echo off
rem StockWise AutoPilot for Schwab (Windows). Double-click in the morning: it trades today and stops
rem by itself after the market closes. Keep the window open and the PC from sleeping.
cd /d "%~dp0\.."
title StockWise AutoPilot
where git >nul 2>nul && if exist .git git pull --ff-only -q
where node >nul 2>nul || (echo Node.js isn't installed. Install the LTS version from https://nodejs.org, then try again. & pause & exit /b 1)
if not exist bot\config.json (node bot\schwab-bot.js setup || (pause & exit /b 1))
node bot\schwab-bot.js login --if-needed || (pause & exit /b 1)
node bot\schwab-bot.js run --today
echo.
echo AutoPilot is done for today.
pause
