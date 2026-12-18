@echo off
chcp 65001 >nul
cd /d "%~dp0"
if not exist "node_modules\electron" (
  echo 首次启动，正在安装依赖（约 100MB，请耐心等待）...
  set ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/
  set npm_config_registry=https://registry.npmmirror.com
  call npm install --no-audit --no-fund
)
start "" "%~dp0node_modules\electron\dist\electron.exe" "%~dp0."
