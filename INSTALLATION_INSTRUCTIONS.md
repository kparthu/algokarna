# K.A.R.N.A. Installation Steps (Windows)

## 1. Install these programs on the new PC

1. Node.js 22 LTS: https://nodejs.org/en/download/
2. PostgreSQL 18: https://www.postgresql.org/download/windows/
   - Keep the default folder: `C:\Program Files\PostgreSQL\18\bin`
3. Python 3.11 or newer: https://www.python.org/downloads/windows/
4. Ollama (optional): https://ollama.com/download/windows

Open PowerShell and check:

```powershell
node --version
npm --version
python --version
& 'C:\Program Files\PostgreSQL\18\bin\pg_ctl.exe' --version
```

## 2. Folders to copy from the old PC

Copy the project to a folder like `C:\AlgoKarna`.

Copy these:

```
backend\src
backend\package.json
backend\.env
frontend\src
frontend\package.json
frontend\index.html
frontend\vite.config.js
scripts
docs
README.md
```

Do NOT copy these:

```
.pgdata
backend\node_modules
backend\logs
frontend\node_modules
frontend\dist
.database-backups
backups
.cloud-attachments
.freebuff
.pytest_cache
```

Keep `backend\.env` private. It has your passwords and keys.

## 3. Create the database on the new PC

Open PowerShell. Run these lines one by one.

```powershell
$Root = 'C:\AlgoKarna'
$PgBin = 'C:\Program Files\PostgreSQL\18\bin'
$PgData = Join-Path $Root '.pgdata'
New-Item -ItemType Directory -Force (Join-Path $Root 'backend\logs') | Out-Null
& "$PgBin\initdb.exe" -D $PgData -U postgres -E UTF8 --auth=scram-sha-256 -W
```

Type a new password for the `postgres` user. Remember it.

```powershell
& "$PgBin\pg_ctl.exe" start -D $PgData -l (Join-Path $Root 'backend\logs\postgres-5433.log') -o '-p 5433 -c listen_addresses=127.0.0.1' -w
& "$PgBin\psql.exe" -h 127.0.0.1 -p 5433 -U postgres -d postgres -W -c 'CREATE DATABASE karna_rebuild OWNER postgres;'
```

Type the same password again.

## 4. Copy old data (only if you want old trades and settings)

On the old PC, stop services from the tray. Then run:

```powershell
& 'C:\Program Files\PostgreSQL\18\bin\pg_dump.exe' -h 127.0.0.1 -p 5433 -U postgres -Fc -f C:\Temp\karna.dump karna_rebuild
```

Copy `C:\Temp\karna.dump` to the new PC. Then run on the new PC:

```powershell
& 'C:\Program Files\PostgreSQL\18\bin\pg_restore.exe' -h 127.0.0.1 -p 5433 -U postgres -d karna_rebuild --exit-on-error C:\Temp\karna.dump
```

Skip step 4 if you want a fresh start.

## 5. Edit `backend\.env`

Open `C:\AlgoKarna\backend\.env` in Notepad. Set:

```
KARNA_DATABASE_URL=postgresql://postgres:<new password>@127.0.0.1:5433/karna_rebuild
KARNA_TRADING_MODE=paper
KARNA_LIVE_TRADING_ENABLED=false
```

- Replace `<new password>` with the password from step 3.
- Keep the old `KARNA_CREDENTIAL_ENCRYPTION_KEY` if you restored old data.
- For a fresh start, put a new key in `KARNA_CREDENTIAL_ENCRYPTION_KEY`. Make it with:

```powershell
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
```

## 6. Install backend

```powershell
Set-Location C:\AlgoKarna\backend
npm install
node src/scripts/check-db.js
node src/scripts/migrate.js
node src/scripts/seed.js
```

## 7. Install frontend

```powershell
Set-Location C:\AlgoKarna\frontend
npm install
npm run build
```

## 8. Make the tray icon work (optional)

```powershell
Set-Location C:\AlgoKarna\backend
python -m venv .venv
```

## 9. Start the app

Option A: tray icon.

```powershell
powershell -ExecutionPolicy Bypass -File C:\AlgoKarna\scripts\start-tray.ps1
```

Right-click the tray icon and click **Start Services**.

Option B: two PowerShell windows.

Window 1:

```powershell
Set-Location C:\AlgoKarna\backend
node src/server.js
```

Window 2:

```powershell
Set-Location C:\AlgoKarna\frontend
npm run preview -- --host 127.0.0.1 --port 5170 --strictPort
```

## 10. Open the app

1. Open `http://127.0.0.1:5170` in a browser.
2. Log in with today's date in IST as `DDMMYYYY`.
3. Open Settings and enter your Angel One details again.
4. Open Market, click **Sync Instruments**, then start the feed.
5. Do not run the app on both PCs at the same time with the same Angel One account.
