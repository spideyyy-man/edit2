@echo off
REM Stops the EDIT2 server that START_EDIT2.bat started, and nothing else.
title EDIT2 Stop
where node >nul 2>nul
if errorlevel 1 (
  echo EDIT2 needs Node.js 22 or newer. Install the LTS version from https://nodejs.org and double-click this file again.
  if not defined CI pause
  exit /b 1
)
node "%~dp0scripts\launch.mjs" stop
set RC=%errorlevel%
echo.
if not defined CI pause
exit /b %RC%
