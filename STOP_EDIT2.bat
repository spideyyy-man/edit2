@echo off
REM Safely stops the EDIT2 server that START_EDIT2.bat launched (and nothing else).
title EDIT2 Stop
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\stop.ps1"
echo.
pause
