# deploy/cloudrun-deploy.ps1 — Repeatable Google Cloud Run Deployment (Windows PowerShell)
# Region: asia-southeast1 (co-located with live Firestore DB)
# Cost Profile: min-instances=0, max-instances=1, concurrency=80, 512Mi RAM, 1 vCPU (₹0/mo GCP free tier)
#
# Prerequisites:
#   1. gcloud auth login && gcloud config set project abhi-pro-cafe-pos
#   2. Create dedicated least-privilege runtime SA (see docs/PRIORITY3_CLOUDRUN_PAGES_RUNBOOK.md):
#      billnaw-pos-run-sa@abhi-pro-cafe-pos.iam.gserviceaccount.com
#   3. Create Secret Manager secrets (8 required; RESEND_API_KEY optional if using Gmail SMTP):
#      JWT_SECRET, DEVICE_TOKEN_SECRET, ORIGIN_PROXY_SECRET, FIREBASE_SERVICE_ACCOUNT_JSON,
#      GEMINI_API_KEY, SMTP_USER, SMTP_PASS, ADMIN_SECRET

param(
  [string]$ProjectId = "abhi-pro-cafe-pos",
  [string]$ServiceName = "billnaw-pos-api",
  [string]$Region = "asia-southeast1",
  [string]$ServiceAccount = "",
  [string]$AllowedOrigins = "https://billnawpos.pages.dev,https://billnawcafepos.netlify.app",
  [switch]$EnforceOriginProxySecret,
  [switch]$IncludeResendSecret
)

$ErrorActionPreference = "Stop"

if (-not $ServiceAccount) {
  $ServiceAccount = "billnaw-pos-run-sa@$ProjectId.iam.gserviceaccount.com"
}
if ($ProjectId -match '[\r\n]' -or $AllowedOrigins -match '[\r\n]') {
  throw "ProjectId and AllowedOrigins must not contain CR/LF characters."
}

$enforceFlag = if ($EnforceOriginProxySecret) { "true" } else { "false" }

# Use a temporary YAML file with --env-vars-file to avoid Windows cmd.exe/gcloud.cmd ^ delimiter escaping bugs
$tmpEnvFile = Join-Path ([System.IO.Path]::GetTempPath()) ("billnaw-cloudrun-env-" + [System.Guid]::NewGuid().ToString("N") + ".yaml")
$safeOriginsYaml = $AllowedOrigins.Replace("'", "''")

$yamlContent = @"
NODE_ENV: 'production'
API_ONLY: 'true'
DATA_DIR: '/tmp/billnaw'
FIREBASE_PROJECT_ID: '$ProjectId'
FIRESTORE_DATABASE_ID: 'ai-studio-billnawcafepos-3ac17879-08c8-4e15-9a3d-a965f7d92fda'
REQUIRE_SIGNED_STAFF_TOKEN: 'true'
ENABLE_DEMO_ACCOUNT: 'false'
ENFORCE_ORIGIN_PROXY_SECRET: '$enforceFlag'
STORE_TZ_OFFSET_MIN: '330'
SMTP_HOST: 'smtp.gmail.com'
SMTP_PORT: '587'
SMTP_SECURE: 'false'
ALLOWED_ORIGINS: '$safeOriginsYaml'
"@

$secretList = @(
  "JWT_SECRET=JWT_SECRET:latest",
  "DEVICE_TOKEN_SECRET=DEVICE_TOKEN_SECRET:latest",
  "ORIGIN_PROXY_SECRET=ORIGIN_PROXY_SECRET:latest",
  "FIREBASE_SERVICE_ACCOUNT_JSON=FIREBASE_SERVICE_ACCOUNT_JSON:latest",
  "GEMINI_API_KEY=GEMINI_API_KEY:latest",
  "SMTP_USER=SMTP_USER:latest",
  "SMTP_PASS=SMTP_PASS:latest",
  "ADMIN_SECRET=ADMIN_SECRET:latest"
)
if ($IncludeResendSecret) {
  $secretList += "RESEND_API_KEY=RESEND_API_KEY:latest"
}
$secrets = $secretList -join ","

try {
  # Write UTF-8 WITHOUT BOM (PowerShell 5.1 Set-Content -Encoding UTF8 prepends a BOM that breaks YAML parsers)
  [System.IO.File]::WriteAllText($tmpEnvFile, $yamlContent, [System.Text.UTF8Encoding]::new($false))
  Write-Host "Deploying $ServiceName to Cloud Run ($Region, project $ProjectId, SA $ServiceAccount)..." -ForegroundColor Cyan

  gcloud run deploy $ServiceName `
    --project=$ProjectId `
    --source=. `
    --region=$Region `
    --platform=managed `
    --service-account=$ServiceAccount `
    --allow-unauthenticated `
    --port=8080 `
    --cpu=1 `
    --memory=512Mi `
    --min-instances=0 `
    --max-instances=1 `
    --concurrency=80 `
    --timeout=60 `
    --env-vars-file=$tmpEnvFile `
    --set-secrets="$secrets"

  Write-Host "Cloud Run deployment complete. Verify /api/health next!" -ForegroundColor Green
} finally {
  if (Test-Path $tmpEnvFile) {
    Remove-Item -Path $tmpEnvFile -Force -ErrorAction SilentlyContinue
  }
}
