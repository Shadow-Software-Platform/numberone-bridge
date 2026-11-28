@echo off
setlocal
set "SCRIPT_DIR=%~dp0"
if exist "%SCRIPT_DIR%dist\viewer\cli.js" (
  node "%SCRIPT_DIR%dist\viewer\cli.js" %*
  exit /b %ERRORLEVEL%
)
if exist "%SCRIPT_DIR%..\..\dist\viewer\cli.js" (
  node "%SCRIPT_DIR%..\..\dist\viewer\cli.js" %*
  exit /b %ERRORLEVEL%
)
npx --yes @shadow-software-platform/numberone-bridge bridge-main-viewer %*
exit /b %ERRORLEVEL%
