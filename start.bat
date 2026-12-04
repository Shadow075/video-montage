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
