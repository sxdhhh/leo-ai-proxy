@echo off
setlocal enabledelayedexpansion
chcp 65001 >nul 2>&1
title Leo AI Proxy

cd /d "%~dp0"

echo ================================================
echo   小猿 AI 号池反代 - 一键启动
echo ================================================
echo.

REM ---------- 找 node ----------
set "NODE_EXE="
where node >nul 2>&1
if not errorlevel 1 (
    set "NODE_EXE=node"
    goto :found_node
)

REM 常见安装位置兜底
for %%P in (
    "%ProgramFiles%\nodejs\node.exe"
    "%ProgramFiles(x86)%\nodejs\node.exe"
    "%LOCALAPPDATA%\Programs\nodejs\node.exe"
    "%APPDATA%\nvm\node.exe"
) do (
    if exist %%P (
        set "NODE_EXE=%%~P"
        goto :found_node
    )
)

echo [错误] 没找到 Node.js
echo.
echo 请先安装 Node.js 18 或更高版本：
echo   https://nodejs.org/zh-cn/download
echo.
echo 安装后重开本窗口再试。
echo.
pause
exit /b 1

:found_node
for /f "tokens=*" %%v in ('%NODE_EXE% -v 2^>nul') do set "NODE_VER=%%v"
echo [OK] Node.js !NODE_VER!

REM ---------- 端口 ----------
set "PORT=8790"
if not "%~1"=="" set "PORT=%~1"
echo [OK] 端口 !PORT!

REM ---------- 准备目录 ----------
if not exist "data" mkdir "data"
if not exist "logs" mkdir "logs"

REM ---------- 检查是否已在运行 ----------
netstat -ano 2>nul | findstr /R /C:":!PORT! .*LISTENING" >nul
if not errorlevel 1 (
    echo.
    echo [提示] 端口 !PORT! 已被占用，可能服务已在运行。
    echo        面板: http://127.0.0.1:!PORT!/panel
    echo.
    choice /C YN /M "要强制重启吗"
    if errorlevel 2 goto :open_browser
    for /f "tokens=5" %%p in ('netstat -ano 2^>nul ^| findstr /R /C:":!PORT! .*LISTENING"') do (
        taskkill /F /PID %%p >nul 2>&1
    )
    timeout /t 2 /nobreak >nul
)

REM ---------- 启动 ----------
echo.
echo 正在启动...
set "PORT=!PORT!"
start "Leo AI Proxy" /min cmd /c ""%NODE_EXE%" src\proxy.js >> logs\proxy.log 2>&1"

timeout /t 4 /nobreak >nul

REM ---------- 探活 ----------
set "ALIVE="
for /l %%i in (1,1,10) do (
    if not defined ALIVE (
        powershell -NoProfile -Command "try{(Invoke-WebRequest -Uri 'http://127.0.0.1:!PORT!/health' -TimeoutSec 2 -UseBasicParsing).StatusCode}catch{exit 1}" >nul 2>&1
        if not errorlevel 1 set "ALIVE=1"
        if not defined ALIVE timeout /t 1 /nobreak >nul
    )
)

echo.
if defined ALIVE (
    echo ================================================
    echo   启动成功
    echo ================================================
    echo   面板: http://127.0.0.1:!PORT!/panel
    echo   API : http://127.0.0.1:!PORT!/v1
    echo.
    echo   日志: logs\proxy.log
    echo   停止: 关闭弹出的 "Leo AI Proxy" 窗口
    echo ================================================
) else (
    echo [警告] 服务可能没起来，看日志:
    echo   logs\proxy.log
    if exist logs\proxy.log (
        echo.
        echo ---- 日志最后 20 行 ----
        powershell -NoProfile -Command "Get-Content logs\proxy.log -Tail 20" 2>nul
    )
)

:open_browser
echo.
choice /C YN /M "现在打开面板吗"
if errorlevel 2 goto :end
start "" "http://127.0.0.1:!PORT!/panel"

:end
echo.
echo 按任意键关闭本窗口（服务继续在后台运行）
pause >nul
endlocal