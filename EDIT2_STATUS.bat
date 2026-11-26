@echo off
REM Shows EDIT2 health: backend, frontend, database, ffmpeg, Claude CLI + auth, storage, ports.
title EDIT2 Status
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\status.ps1"
echo.
pause
