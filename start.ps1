# Starts the FastAPI backend (port 8000) and the React frontend (port 5173) in two windows,
# then opens the browser.  Usage:  powershell -ExecutionPolicy Bypass -File .\start.ps1
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$py = Join-Path $root ".venv\Scripts\python.exe"
if (-not (Test-Path $py)) { Write-Host "Python venv missing - run .\setup.ps1 first" -ForegroundColor Red; exit 1 }
if (-not (Test-Path (Join-Path $root "frontend\node_modules"))) { Write-Host "node_modules missing - run .\setup.ps1 first" -ForegroundColor Red; exit 1 }

Write-Host "Starting backend on http://127.0.0.1:8000 ..." -ForegroundColor Cyan
Start-Process powershell -WorkingDirectory $root -ArgumentList "-NoExit", "-Command", "& '$py' -m uvicorn backend.app.main:app --host 127.0.0.1 --port 8000"

Write-Host "Starting frontend on http://localhost:5173 ..." -ForegroundColor Cyan
Start-Process powershell -WorkingDirectory (Join-Path $root "frontend") -ArgumentList "-NoExit", "-Command", "npm run dev"

Start-Sleep -Seconds 6
Start-Process "http://localhost:5173"
