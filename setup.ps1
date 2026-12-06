# One-time setup on a new Windows machine.  Usage:  powershell -ExecutionPolicy Bypass -File .\setup.ps1 [-Cpu]
# Needs: Python 3.11+ (3.13 tested), Node.js 20+, and optionally an NVIDIA GPU (CUDA 12.x driver).
param([switch]$Cpu)
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $root

if (-not (Test-Path ".venv")) { python -m venv .venv }
$py = ".\.venv\Scripts\python.exe"
& $py -m pip install --upgrade pip
if ($Cpu) {
    & $py -m pip install torch torchvision --index-url https://download.pytorch.org/whl/cpu
} else {
    & $py -m pip install torch torchvision --index-url https://download.pytorch.org/whl/cu128
}
& $py -m pip install -r backend\requirements.txt

# Fine-tuned weights: download from Hugging Face if missing (falls back to COCO yolov8n otherwise)
if (-not (Test-Path "models\traffic_yolov8n.pt")) {
    & $py -c "from huggingface_hub import hf_hub_download; import shutil; p=hf_hub_download('nikkuisgoodboy/traffic-yolov8n-vehicles','traffic_yolov8n.pt'); shutil.copy(p,'models/traffic_yolov8n.pt'); print('downloaded fine-tuned weights')"
    if ($LASTEXITCODE -ne 0) {
        Write-Host "Could not download the fine-tuned weights; the backend will use the COCO yolov8n fallback." -ForegroundColor Yellow
    }
}
if (-not (Test-Path "models\yolov8n.pt")) {
    & $py -c "from ultralytics import YOLO; import shutil; YOLO('yolov8n.pt'); shutil.move('yolov8n.pt','models/yolov8n.pt')"
}

Push-Location frontend
npm install
Pop-Location
Write-Host "Setup complete. Run .\start.ps1" -ForegroundColor Green
