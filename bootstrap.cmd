@echo off
setlocal
cd /d "%~dp0"
set "RUNNER="
where py >nul 2>nul && set "RUNNER=py -3"
where python >nul 2>nul && set "RUNNER=python"
where uv >nul 2>nul && set "RUNNER=uv run --no-sync python"
if not defined RUNNER (
  powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "irm https://astral.sh/uv/install.ps1 | iex"
  if exist "%USERPROFILE%\.local\bin\uv.exe" set "RUNNER=%USERPROFILE%\.local\bin\uv.exe run --no-sync python"
)
if not defined RUNNER (
  echo Python or uv is required to run scripts\launch.py. >&2
  exit /b 1
)
%RUNNER% scripts\launch.py bootstrap %*
exit /b %ERRORLEVEL%
