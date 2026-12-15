@echo off
setlocal
chcp 65001 >nul
title Khlangya Setup
set "SRC=%~dp0system"
if not defined KHL_HOME set "KHL_HOME=%LOCALAPPDATA%\KhlangyaSetup"
set "NODEVER=v24.20.0"
set "NODESHA=6cac9ffbca8f6a47091e4b5c772e0606049c3871cb67d900c0cedde630e545ba"
set "NODEDIR=%KHL_HOME%\node-%NODEVER%-win-x64"
set "SYS=%SystemRoot%\System32"

if not exist "%SRC%\install.mjs" goto notextracted
if not exist "%SYS%\curl.exe" goto oldwindows
if not exist "%SYS%\tar.exe" goto oldwindows
if not exist "%KHL_HOME%" mkdir "%KHL_HOME%"
type "%SRC%\welcome.txt"

if exist "%NODEDIR%\ok.txt" goto tool
echo.
echo   [A] Downloading Node.js ...
"%SYS%\curl.exe" -fL --retry 3 -# -o "%KHL_HOME%\node.zip" "https://nodejs.org/dist/%NODEVER%/node-%NODEVER%-win-x64.zip"
if errorlevel 1 goto neterror
"%SYS%\certutil.exe" -hashfile "%KHL_HOME%\node.zip" SHA256 | "%SYS%\findstr.exe" /i /c:"%NODESHA%" >nul
if errorlevel 1 goto neterror
if exist "%NODEDIR%" rmdir /s /q "%NODEDIR%"
"%SYS%\tar.exe" -xf "%KHL_HOME%\node.zip" -C "%KHL_HOME%"
if errorlevel 1 goto neterror
del "%KHL_HOME%\node.zip"
echo ok> "%NODEDIR%\ok.txt"

:tool
"%SYS%\fc.exe" /b "%SRC%\package-lock.json" "%KHL_HOME%\tool\installed.json" >nul 2>nul
if not errorlevel 1 goto run
echo.
echo   [B] Downloading Cloudflare tools (1-3 min) ...
if not exist "%KHL_HOME%\tool" mkdir "%KHL_HOME%\tool"
copy /y "%SRC%\package.json" "%KHL_HOME%\tool\" >nul
copy /y "%SRC%\package-lock.json" "%KHL_HOME%\tool\" >nul
set "PATH=%NODEDIR%;%PATH%"
pushd "%KHL_HOME%\tool"
call "%NODEDIR%\npm.cmd" ci --no-audit --no-fund --loglevel=error
if errorlevel 1 (popd & goto neterror)
popd
copy /y "%SRC%\package-lock.json" "%KHL_HOME%\tool\installed.json" >nul

:run
"%NODEDIR%\node.exe" "%SRC%\install.mjs"
set "RC=%ERRORLEVEL%"
goto end

:notextracted
echo.
echo   Please extract the ZIP first: right-click the ZIP file - Extract All
echo   กรุณาแตกไฟล์ ZIP ก่อน: คลิกขวาที่ไฟล์ ZIP แล้วเลือก Extract All
set "RC=1"
goto end

:oldwindows
echo.
echo   Windows 10 (1803) or newer is required.
echo   ต้องใช้ Windows 10 รุ่น 1803 ขึ้นไป
set "RC=1"
goto end

:neterror
echo.
echo   Download failed. Check the internet connection and run this file again.
echo   ดาวน์โหลดไม่สำเร็จ ตรวจอินเทอร์เน็ตแล้วเปิดไฟล์นี้ใหม่
set "RC=1"

:end
echo.
if not defined KHL_NOPAUSE pause
exit /b %RC%
