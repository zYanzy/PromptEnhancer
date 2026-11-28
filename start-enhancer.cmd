@echo off
setlocal
set "ROOT=%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo [pe] 未找到 node，请先安装 Node.js 22 或更高版本。
  pause
  exit /b 1
)

if not exist "%ROOT%dist\inject.js" (
  echo [pe] 首次运行，正在构建注入脚本...
  pushd "%ROOT%"
  node build.mjs
  if errorlevel 1 (
    echo [pe] 构建失败，请检查上方报错。
    popd
    pause
    exit /b 1
  )
  popd
)

echo [pe] 启动提示词增强守护进程，日志见插件数据目录的 daemon.log
start "PromptEnhancer" /min cmd /c node "%ROOT%daemon.mjs" --launch
ping -n 3 127.0.0.1 >nul

echo.
echo [pe] 已启动，输入框左下方出现增强按钮即表示注入成功。
echo [pe] 如果 Antigravity 已开着但按钮没出现，请完全退出它（含托盘）后再运行本脚本。
echo.
exit /b 0
