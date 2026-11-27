@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"

echo ==================================================
echo   Antigravity 插件管理中心 (Plugin Hub) 安全卸载
echo ==================================================
echo.

where node >nul 2>nul
if errorlevel 1 (
  echo [错误] 未检测到 Node.js，请先安装 Node.js 18+ 后重试。
  pause
  exit /b 1
)

node "%~dp0setup.cjs" --uninstall --kill --relaunch
if errorlevel 1 (
  echo.
  echo [失败] 卸载过程中出现错误，请检查上方输出信息。
  pause
  exit /b 1
)

echo.
echo [完成] 已无损清理 app.asar 中的 Hub 引导层并保留您的插件备份数据。
timeout /t 4 >nul
