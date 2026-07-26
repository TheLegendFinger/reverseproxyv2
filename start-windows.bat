@echo off
title Reverse Proxy
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo   Node.js is not installed.
  echo   Download the LTS installer from https://nodejs.org and run this again.
  echo.
  pause
  exit /b 1
)

node server.js

echo.
echo   Server stopped.
pause
