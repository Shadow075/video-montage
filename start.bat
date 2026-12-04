@echo off
setlocal EnableExtensions
cd /d "%~dp0"

rem Перезапуск внутри "cmd /k", чтобы окно НИКОГДА не закрывалось само,
rem даже если что-то пошло не так.
if /i not "%~1"=="__run" (
    cmd /k ""%~f0" __run"
    exit /b
)

chcp 65001 >nul
title Split Shorts Studio

echo ============================================================
echo   Split Shorts Studio - запуск
echo ============================================================
echo.

rem ---------- 1. Поиск Python ----------
set "PY_CMD="

python -c "import sys; sys.exit(0 if sys.version_info >= (3, 9) else 1)" >nul 2>&1
if not errorlevel 1 set "PY_CMD=python"
if defined PY_CMD goto :python_ok

py -3 -c "import sys; sys.exit(0 if sys.version_info >= (3, 9) else 1)" >nul 2>&1
if not errorlevel 1 set "PY_CMD=py -3"
if defined PY_CMD goto :python_ok

rem Python может быть установлен, но не добавлен в PATH - ищем в стандартных папках
call :find_python_dirs
if defined PY_CMD goto :python_ok

rem ---- Автоустановка Python: скачиваем официальный установщик с python.org ----
set "PY_VER=3.12.10"
set "PY_ARCH=amd64"
if /i "%PROCESSOR_ARCHITECTURE%"=="ARM64" set "PY_ARCH=arm64"
if /i "%PROCESSOR_ARCHITECTURE%"=="x86" if not defined PROCESSOR_ARCHITEW6432 set "PY_ARCH="
if defined PY_ARCH (set "PY_FILE=python-%PY_VER%-%PY_ARCH%.exe") else (set "PY_FILE=python-%PY_VER%.exe")
set "PY_URL=https://www.python.org/ftp/python/%PY_VER%/%PY_FILE%"
set "PY_INSTALLER=%TEMP%\%PY_FILE%"

echo [!] Python не найден. Скачиваю Python %PY_VER% с python.org...
echo     %PY_URL%
if exist "%PY_INSTALLER%" del /f /q "%PY_INSTALLER%" >nul 2>&1
curl.exe -L --fail --retry 3 -o "%PY_INSTALLER%" "%PY_URL%"
if not errorlevel 1 if exist "%PY_INSTALLER%" goto :py_install
powershell -NoProfile -ExecutionPolicy Bypass -Command "[Net.ServicePointManager]::SecurityProtocol='Tls12'; Invoke-WebRequest -UseBasicParsing -Uri '%PY_URL%' -OutFile '%PY_INSTALLER%'"
if not errorlevel 1 if exist "%PY_INSTALLER%" goto :py_install
echo [!] Не удалось скачать установщик Python.
goto :py_winget

:py_install
echo [*] Устанавливаю Python %PY_VER% (1-3 минуты, права администратора не нужны)...
"%PY_INSTALLER%" /quiet InstallAllUsers=0 PrependPath=1 Include_launcher=1 Include_test=0 Include_doc=0
del /f /q "%PY_INSTALLER%" >nul 2>&1
call :find_python_dirs
if defined PY_CMD goto :python_ok

:py_winget
rem ---- Запасной вариант: winget ----
where winget >nul 2>&1
if errorlevel 1 goto :python_fail
echo [*] Пробую установить Python через winget...
winget install --id Python.Python.3.12 -e --scope user --accept-source-agreements --accept-package-agreements
call :find_python_dirs
if defined PY_CMD goto :python_ok

:python_fail
echo [!] Python не найден на этом компьютере.
echo.
echo Установите Python 3.10 - 3.12 с сайта: https://www.python.org/downloads/
echo ВАЖНО: при установке поставьте галочку "Add python.exe to PATH".
echo После установки закройте это окно и снова запустите start.bat.
echo.
pause
exit /b 1

:python_ok
echo [+] Python: %PY_CMD%

rem ---------- 2. Проверка FFmpeg ----------
set "WINGET_LINKS=%LOCALAPPDATA%\Microsoft\WinGet\Links"
if exist "%WINGET_LINKS%\ffmpeg.exe" set "PATH=%WINGET_LINKS%;%PATH%"

where ffmpeg >nul 2>&1
if not errorlevel 1 goto :ffmpeg_ok

echo [!] FFmpeg не найден. Пробую установить автоматически через winget...
where winget >nul 2>&1
if errorlevel 1 goto :ffmpeg_fail

winget install --id Gyan.FFmpeg -e --accept-source-agreements --accept-package-agreements
if exist "%WINGET_LINKS%\ffmpeg.exe" set "PATH=%WINGET_LINKS%;%PATH%"

where ffmpeg >nul 2>&1
if not errorlevel 1 goto :ffmpeg_ok

:ffmpeg_fail
echo.
echo [!] Не удалось найти FFmpeg.
echo Если FFmpeg только что установился - закройте это окно и запустите start.bat ещё раз.
echo Иначе установите вручную: откройте командную строку и выполните
echo     winget install Gyan.FFmpeg
echo или скачайте сборку с https://www.gyan.dev/ffmpeg/builds/
echo.
pause
exit /b 1

:ffmpeg_ok
echo [+] FFmpeg найден.

rem ---------- 3. Виртуальное окружение .venv ----------
if exist ".venv\Scripts\python.exe" goto :venv_ok

echo [*] Первый запуск: создаю окружение .venv...
%PY_CMD% -m venv .venv
if exist ".venv\Scripts\python.exe" goto :venv_ok

echo [!] Не удалось создать виртуальное окружение .venv.
pause
exit /b 1

:venv_ok
if exist ".venv\.installed" goto :run

echo [*] Устанавливаю библиотеки из requirements.txt (2-5 минут, только один раз)...
".venv\Scripts\python.exe" -m pip install --upgrade pip
".venv\Scripts\python.exe" -m pip install -r requirements.txt
if errorlevel 1 goto :pip_fail

echo ok> ".venv\.installed"
echo [+] Установка завершена!
echo.
goto :run

:pip_fail
echo.
echo [!] Ошибка при установке библиотек. Проверьте интернет и попробуйте снова.
pause
exit /b 1

rem ---------- 4. Запуск сервера ----------
:run
".venv\Scripts\python.exe" server.py
echo.
echo Сервер остановлен.
pause
exit /b 0

rem ---------- Подпрограмма: поиск python.exe в стандартных папках ----------
:find_python_dirs
for %%V in (313 312 311 310 39) do (
    if not defined PY_CMD if exist "%LOCALAPPDATA%\Programs\Python\Python%%V\python.exe" set "PY_CMD="%LOCALAPPDATA%\Programs\Python\Python%%V\python.exe""
    if not defined PY_CMD if exist "%LOCALAPPDATA%\Programs\Python\Python%%V-arm64\python.exe" set "PY_CMD="%LOCALAPPDATA%\Programs\Python\Python%%V-arm64\python.exe""
    if not defined PY_CMD if exist "%LOCALAPPDATA%\Programs\Python\Python%%V-32\python.exe" set "PY_CMD="%LOCALAPPDATA%\Programs\Python\Python%%V-32\python.exe""
    if not defined PY_CMD if exist "%ProgramFiles%\Python%%V\python.exe" set "PY_CMD="%ProgramFiles%\Python%%V\python.exe""
    if not defined PY_CMD if exist "C:\Python%%V\python.exe" set "PY_CMD="C:\Python%%V\python.exe""
)
exit /b 0
