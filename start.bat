@echo off
setlocal

cd /d "%~dp0"

if not exist ".env" (
    echo [ERROR] .env file not found. Copy .env.example to .env and fill in DISCORD_TOKEN, DISCORD_CLIENT_ID, and ENCRYPTION_KEY.
    pause
    exit /b 1
)

if not exist "node_modules" (
    echo Installing dependencies...
    call npm install
    if errorlevel 1 (
        echo [ERROR] npm install failed.
        pause
        exit /b 1
    )
)

if not exist "dist\index.js" (
    echo Building TypeScript project...
    call npm run build
    if errorlevel 1 (
        echo [ERROR] Build failed.
        pause
        exit /b 1
    )
)

echo Starting GitHub Notification Bot v0.1.0...
node dist\index.js
pause
