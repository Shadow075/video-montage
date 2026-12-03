@echo off
setlocal EnableExtensions
chcp 65001 >nul
cd /d "%~dp0"
title Split Shorts Studio

echo ============================================================
echo   Split Shorts Studio — запуск
echo ============================================================
echo.

:: 1. Поиск Python (python или py)
set "PY_CMD="
where python >nul 2>&1
if %errorlevel%==0 (
    python --version >nul 2>&1
    if %errorlevel%==0 set "PY_CMD=python"
)
if not defined PY_CMD (
    where py >nul 2>&1
    if %errorlevel%==0 (
        py -3 --version >nul 2>&1
        if %errorlevel%==0 set "PY_CMD=py -3"
    )
)

if not defined PY_CMD (
    echo [!] Python не найден на этом компьютере.
    echo.
    echo Установите Python 3.10 - 3.12 с сайта: https://www.python.org/downloads/
    echo ВАЖНО: при установке поставьте галочку "Add python.exe to PATH".
    echo После установки снова запустите этот файл.
    echo.
    pause
    exit /b 1
)

:: 2. Проверка FFmpeg (и автоустановка через winget, если нет)
set "WINGET_LINKS=%LOCALAPPDATA%\Microsoft\WinGet\Links"
if exist "%WINGET_LINKS%\ffmpeg.exe" set "PATH=%WINGET_LINKS%;%PATH%"

where ffmpeg >nul 2>&1
if not %errorlevel%==0 (
    echo [!] FFmpeg не найден. Пробую установить автоматически через winget...
    where winget >nul 2>&1
    if %errorlevel%==0 (
        winget install --id Gyan.FFmpeg -e --accept-source-agreements --accept-package-agreements
        if exist "%WINGET_LINKS%\ffmpeg.exe" set "PATH=%WINGET_LINKS%;%PATH%"
    )
)

where ffmpeg >nul 2>&1
if not %errorlevel%==0 (
    echo.
    echo [!] Не удалось автоматически найти FFmpeg.
    echo Если FFmpeg только что установился — просто закройте это окно и запустите start.bat ещё раз.
    echo Иначе установите вручную: откройте командную строку и выполните:
    echo     winget install Gyan.FFmpeg
    echo или скачайте сборку с https://www.gyan.dev/ffmpeg/builds/
    echo.
    pause
    exit /b 1
)

:: 3. Первичная установка Python-библиотек в локальную папку .venv
if not exist ".venv\Scripts\python.exe" (
    echo [*] Первый запуск: создаю изолированное окружение .venv...
    %PY_CMD% -m venv .venv
    if not %errorlevel%==0 (
        echo [!] Не удалось создать виртуальное окружение .venv.
        pause
        exit /b 1
    )
)

if not exist ".venv\.installed" (
    echo [*] Устанавливаю библиотеки из requirements.txt ^(это займёт 2-5 минут только один раз^)...
    ".venv\Scripts\python.exe" -m pip install --upgrade pip
    ".venv\Scripts\python.exe" -m pip install -r requirements.txt
    if not %errorlevel%==0 (
        echo.
        echo [!] Ошибка при установке библиотек. Проверьте интернет и попробуйте снова.
        pause
        exit /b 1
    )
    echo ok> ".venv\.installed"
    echo [*] Установка завершена!
    echo.
)

:: 4. Запуск сервера
".venv\Scripts\python.exe" server.py
echo.
pause
