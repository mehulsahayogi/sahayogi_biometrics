@echo off
rem Starts the Sahayogi server. Used by the scheduled task; can also be double-clicked.
rem Edit NODE if Node.js is installed somewhere else. Settings (PORT, HOST, DATABASE_URL, COOKIE_SECURE...) can be set below.
set "NODE=C:\Program Files\nodejs\node.exe"
rem set PORT=8090
rem set HOST=127.0.0.1
cd /d "%~dp0.."
if not exist server\data mkdir server\data
"%NODE%" server\index.js >> server\data\server.log 2>&1
