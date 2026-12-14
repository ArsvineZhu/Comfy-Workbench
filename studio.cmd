@echo off
setlocal
cd /d "%~dp0"
set "RUNNER="
where py >nul 2>nul && set "RUNNER=py -3"
where python >nul 2>nul && set "RUNNER=python"
where uv >nul 2>nul && set "RUNNER=uv run --no-sync python"
if not defined RUNNER (
  echo Python or uv is required to run scripts\launch.py. >&2
  exit /b 1
)
%RUNNER% scripts\launch.py studio %*
exit /b %ERRORLEVEL%
