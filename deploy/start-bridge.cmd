@echo off
rem Starts the Sahayogi bridge. Used by the scheduled task; can also be double-clicked.
set "NODE=C:\Program Files\nodejs\node.exe"
cd /d "%~dp0.."
if not exist bridge\data mkdir bridge\data
"%NODE%" bridge\index.js bridge\config.json >> bridge\data\bridge.console.log 2>&1
