@echo off
REM One-click launcher for EDIT2: sets up what is missing, starts the server and opens the browser.
title EDIT2 Launcher
where node >nul 2>nul
if errorlevel 1 (
  echo EDIT2 needs Node.js 22 or newer. Install the LTS version from https://nodejs.org and double-click this file again.
  if not defined CI pause
  exit /b 1
)
node "%~dp0scripts\launch.mjs" start
set RC=%errorlevel%
echo.
if not defined CI pause
exit /b %RC%
