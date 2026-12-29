@echo off
chcp 65001 >nul 2>nul
setlocal DisableDelayedExpansion
rem 安装和卸载共用此入口。直接指定 install.mjs 路径，保留含空格及感叹号的目录。
set "NODE="
if defined DSH_DESKTOP_NODE_EXECUTABLE set "ELECTRON_RUN_AS_NODE=1"
if defined DSH_DESKTOP_NODE_EXECUTABLE call :tryNode "%DSH_DESKTOP_NODE_EXECUTABLE%"
if not defined NODE for %%N in (node.exe) do if not "%%~$PATH:N"=="" call :tryNode "%%~$PATH:N"
if not defined NODE if defined DSH_HOME call :managed "%DSH_HOME%"
if not defined NODE call :managed "%USERPROFILE%\.dsh"
if not defined NODE for %%D in (C: D: E: F:) do (
  if not defined NODE call :managed "%%D\dsh-home"
  if not defined NODE call :managed "%%D\dsh\dsh-home"
  if not defined NODE call :managed "%%D\deepseek\dsh-home"
)

rem 启动器自带运行时和便携版
if not defined NODE for %%R in ("%LOCALAPPDATA%\Programs\DeepSeek Harness" "%LOCALAPPDATA%\DeepSeek Harness" "%ProgramFiles%\DeepSeek Harness" "%ProgramFiles(x86)%\DeepSeek Harness") do (
  if not defined NODE call :tryNode "%%~R\resources\runtime\primary-runtime\dependencies\node\bin\node.exe"
  if not defined NODE call :tryNode "%%~R\resources\runtime\dsh-primary-runtime\dependencies\node\bin\node.exe"
)

if not defined NODE for %%D in (C: D: E: F:) do (
  if not defined NODE call :portable "%%D\dsh"
  if not defined NODE call :portable "%%D\deepseek"
)
if not defined NODE goto :missing
echo [1/2] Node "%NODE%"
"%NODE%" "%~dp0install.mjs" %*
set "RC=%ERRORLEVEL%"
if not "%RC%"=="0" goto :failed
echo [2/2] OK
goto :finish

:missing
set "RC=1"
echo [ERROR] Node.js 22+ required.
echo [失败] 找不到 Node.js 22 或更新版本。
echo 打开 DSH 设置 -^> 桌面，查看运行时位置。可将 node.exe 的完整路径设为 DSH_DESKTOP_NODE_EXECUTABLE。
goto :finish

:failed
echo [ERROR] install.mjs failed. Exit code %RC%.
:finish
if "%~1"=="" pause
exit /b %RC%

:portable
if not defined NODE call :tryNode "%~1\resources\runtime\primary-runtime\dependencies\node\bin\node.exe"
if not defined NODE call :tryNode "%~1\resources\runtime\dsh-primary-runtime\dependencies\node\bin\node.exe"
exit /b 0

:managed
if defined NODE exit /b 0
if not exist "%~1\dsh-runtimes\" exit /b 0
call :tryNode "%~1\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe"
if not defined NODE for /d %%D in ("%~1\dsh-runtimes\*") do if not defined NODE call :tryNode "%%~D\dependencies\node\bin\node.exe"
exit /b 0

:tryNode
if defined NODE exit /b 0
if not exist "%~1" exit /b 0
"%~1" -e "process.exit(Number(process.versions.node.split('.')[0]) >= 22 ? 0 : 1)" >nul 2>nul
if not errorlevel 1 set "NODE=%~1"
exit /b 0
