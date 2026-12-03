@echo off
chcp 65001 >nul
title 实时数字人对话
cd /d "%~dp0"

if not exist "runtime\node.exe" (
  echo [错误] 项目运行时缺失：runtime\node.exe
  pause
  exit /b 1
)
if not exist ".env" (
  echo [错误] 缺少 .env 配置文件，请先填写 VIDU_API_KEY。
  pause
  exit /b 1
)
if not exist "node_modules\tsx\dist\cli.mjs" (
  echo [错误] 项目依赖缺失，需要重新安装依赖。
  pause
  exit /b 1
)
if not exist "web\dist\index.html" (
  echo [错误] 网页构建文件缺失，需要重新构建前端。
  pause
  exit /b 1
)

echo 正在启动实时数字人对话...
echo 启动后打开 http://127.0.0.1:8787/
echo 关闭此窗口将停止服务。
"runtime\node.exe" "node_modules\tsx\dist\cli.mjs" "server\src\index.ts"
echo 服务已停止。
pause
