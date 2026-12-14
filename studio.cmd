@echo off
setlocal
cd /d "%~dp0"
set "R="
where py >nul 2>nul && set "R=py -3"
where python >nul 2>nul && set "R=python"
where uv >nul 2>nul && set "R=uv run --no-sync python"
if not defined R (echo Python or uv required.>&2 & exit /b 1)
%R% scripts\launch.py studio %*
