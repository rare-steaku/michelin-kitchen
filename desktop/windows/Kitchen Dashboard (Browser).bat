@echo off
setlocal
title Kitchen Dashboard (Browser)
cd /d "%~dp0\..\.."

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is required to run Kitchen Dashboard.
  echo Download Node.js LTS from https://nodejs.org and try again.
  pause
  exit /b 1
)

if "%KITCHEN_DATA_DIR%"=="" set "KITCHEN_DATA_DIR=%APPDATA%\Kitchen Dashboard"
node desktop\launch-desktop.mjs --browser
if errorlevel 1 pause
