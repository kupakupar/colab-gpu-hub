@echo off
setlocal
if defined COLAB_HUB_NODE_EXE if exist "%COLAB_HUB_NODE_EXE%" (
  "%COLAB_HUB_NODE_EXE%" "%~dp0src\cli.mjs" %*
  exit /b %ERRORLEVEL%
)
node "%~dp0src\cli.mjs" %*
