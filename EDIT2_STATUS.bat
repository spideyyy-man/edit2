@echo off
REM Shows whether EDIT2 runs, which tools it has, and whether Claude is signed in.
title EDIT2 Status
where node >nul 2>nul
if errorlevel 1 (
  echo EDIT2 needs Node.js 22 or newer. Install the LTS version from https://nodejs.org and double-click this file again.
  if not defined CI pause
  exit /b 1
)
node "%~dp0scripts\launch.mjs" status
set RC=%errorlevel%
echo.
if not defined CI pause
exit /b %RC%
