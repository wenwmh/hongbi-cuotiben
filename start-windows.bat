@echo off
chcp 65001 >nul
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js not found. Please install it first: https://nodejs.org/zh-cn
  echo 没有找到 Node.js，请先安装：https://nodejs.org/zh-cn
  pause
  exit /b 1
)
start "" cmd /c "timeout /t 2 >nul & start http://localhost:3000"
node server.js
pause
