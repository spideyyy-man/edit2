@echo off
REM One-click launcher for EDIT2. Runs preflight, first-run setup, starts the server and opens the browser.
title EDIT2 Launcher
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\start.ps1"
echo.
pause
