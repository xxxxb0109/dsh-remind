@echo off
setlocal DisableDelayedExpansion
rem 双击时保留窗口。命令行参数传给安装器，原样返回它的退出码。
call "%~dp0install.cmd" --uninstall %*
set "RC=%ERRORLEVEL%"
if "%~1"=="" pause
exit /b %RC%
