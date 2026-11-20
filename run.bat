@echo off
cd /d "%~dp0"
where go >nul 2>nul
if errorlevel 1 (
  echo Go is not installed. Get it from https://go.dev/dl/ ^(version 1.21 or newer^),
  echo or download a ready-made program from the repo's Releases page.
  pause
  exit /b 1
)
go run . -app %*
