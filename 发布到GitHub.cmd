@echo off
rem Publish AIPC Harness to GitHub. The only interactive step is the GitHub
rem sign-in, which opens a browser once; everything else is automatic.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0publish.ps1"
pause
