@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo [错误] 未检测到 Node.js，请先安装 Node.js 18+。
  pause
  exit /b 1
)

node "%~dp0setup.cjs" --launch
if errorlevel 1 (
  echo [错误] 启动守护执行失败。
  pause
  exit /b 1
)
