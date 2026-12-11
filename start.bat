@echo off
setlocal

cd /d "%~dp0"

if not exist ".dev.vars" (
    echo [WARN] .dev.vars not found. Copy .env.example to .dev.vars and fill in DISCORD_TOKEN, DISCORD_CLIENT_ID, DISCORD_PUBLIC_KEY, and ENCRYPTION_KEY for local testing.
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

echo Applying local D1 migrations...
call npm run db:migrate:local
if errorlevel 1 (
    echo [ERROR] Local D1 migration failed.
    pause
    exit /b 1
)

echo Starting GitHub Notification Bot v0.2.27 (Cloudflare Workers local dev)...
call npx wrangler dev
pause
