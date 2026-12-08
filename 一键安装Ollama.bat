@echo off
chcp 65001 >nul
setlocal EnableDelayedExpansion
REM ============================================================
REM  LawSearch —— 一键安装 Ollama（含运行库与对话模型）
REM  用途：本机没有 Ollama 时运行本脚本，自动下载官方完整安装包并
REM        静默安装，然后拉取 LawSearch 需要的对话模型。
REM  说明：脚本不随 exe 捆绑 Ollama，仅在此处按需安装。
REM  用法：右键「以管理员身份运行」或直接双击。
REM ============================================================

title LawSearch - 一键安装 Ollama

echo.
echo  ============================================================
echo   LawSearch - Ollama 一键安装
echo  ============================================================
echo.

REM ---- 0. 若已安装 Ollama，直接跳到拉取模型 ----
where ollama >nul 2>&1
if %errorlevel%==0 (
    echo [检测] 系统已安装 Ollama，跳过安装步骤。
    goto PULL_MODEL
)
if exist "%LOCALAPPDATA%\Programs\Ollama\ollama.exe" (
    echo [检测] 已发现 Ollama（%LOCALAPPDATA%\Programs\Ollama）。
    set "OLLAMA_BIN=%LOCALAPPDATA%\Programs\Ollama\ollama.exe"
    goto PULL_MODEL
)
if exist "C:\Program Files\Ollama\ollama.exe" (
    echo [检测] 已发现 Ollama（C:\Program Files\Ollama）。
    set "OLLAMA_BIN=C:\Program Files\Ollama\ollama.exe"
    goto PULL_MODEL
)

REM ---- 1. 下载官方完整安装包 ----
echo [1/3] 正在下载 Ollama 官方安装包（约 200MB，请耐心等待）...
set "SETUP=%TEMP%\OllamaSetup.exe"
powershell -NoProfile -Command ^
  "$ProgressPreference='SilentlyContinue';" ^
  "try {" ^
  "  Invoke-WebRequest -Uri 'https://ollama.com/download/OllamaSetup.exe' -OutFile '%SETUP%' -UseBasicParsing;" ^
  "  Write-Host '[下载] 完成。'" ^
  "} catch {" ^
  "  Write-Host ('[下载] 失败: ' + $_.Exception.Message);" ^
  "  exit 1" ^
  "}"
if not exist "%SETUP%" (
    echo [错误] 下载失败。请手动访问 https://ollama.com/download 下载安装。
    goto FAIL
)

REM ---- 2. 静默安装 ----
echo [2/3] 正在静默安装 Ollama...
"%SETUP%" /VERYSILENT /NORESTART
if errorlevel 1 (
    echo [警告] 静默安装返回非零，尝试继续检测...
)
REM 刷新 PATH（安装器通常写入用户 PATH）
set "PATH=%PATH%;%LOCALAPPDATA%\Programs\Ollama"
if exist "%LOCALAPPDATA%\Programs\Ollama\ollama.exe" (
    set "OLLAMA_BIN=%LOCALAPPDATA%\Programs\Ollama\ollama.exe"
) else (
    echo [错误] 安装后未找到 ollama.exe，请手动安装后重试。
    goto FAIL
)
echo [安装] 完成：!OLLAMA_BIN!

:PULL_MODEL
if not defined OLLAMA_BIN set "OLLAMA_BIN=ollama"
echo [3/3] 正在拉取 LawSearch 推荐的对话模型 qwen3.5:9b（约 6.6GB）...
echo       如需更小的模型，可改为 qwen3.5:3b 或 gemma4:12b。
"!OLLAMA_BIN!" pull qwen3.5:9b
if errorlevel 1 (
    echo [警告] 模型拉取失败，可稍后手动执行: ollama pull qwen3.5:9b
)

echo.
echo  ============================================================
echo   安装完成！
echo   现在可以启动 LawSearch 了（用 启动-LawSearch.bat）。
echo   应用会自动检测并拉起 Ollama，无需手动启动。
echo  ============================================================
echo.
pause
exit /b 0

:FAIL
echo.
echo [安装失败] 请手动处理：
echo   1) 访问 https://ollama.com/download 下载并安装 Ollama
echo   2) 命令行执行: ollama pull qwen3.5:9b
echo   3) 重新启动 LawSearch
echo.
pause
exit /b 1
