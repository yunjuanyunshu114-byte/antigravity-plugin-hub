@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"

echo ==================================================
echo   Antigravity 插件管理中心 (Plugin Hub) 一键安装
echo ==================================================
echo.

where node >nul 2>nul
if errorlevel 1 (
  echo [错误] 未检测到 Node.js，请先安装 Node.js 18+ 后重试。
  pause
  exit /b 1
)

echo 正在部署插件管理中心、同步外部隔离运行时、挂载 app.asar 核心引导并注册更新守护...
node "%~dp0setup.cjs" --kill --relaunch --install-guardian --with-examples
if errorlevel 1 (
  echo.
  echo [失败] 安装过程中出现错误，请检查上方输出信息。
  pause
  exit /b 1
)

echo.
echo [完成] 安装成功！Antigravity 正在重新启动。
echo 您可在 Antigravity 右侧 Sidecar 面板打开「插件管理中心」，或点击右上角「插件中心」胶囊 / 按 Alt+Shift+P。
timeout /t 4 >nul
