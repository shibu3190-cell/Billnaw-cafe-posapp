#!/usr/bin/env bash
# deploy/cloudrun-deploy.sh — Repeatable Google Cloud Run Deployment (Bash / CI)
# Region: asia-southeast1 | Profile: min=0, max=1, concurrency=80, 512Mi RAM, 1 vCPU
set -euo pipefail

PROJECT_ID="${PROJECT_ID:-abhi-pro-cafe-pos}"
SERVICE_NAME="${SERVICE_NAME:-billnaw-pos-api}"
REGION="${REGION:-asia-southeast1}"
SERVICE_ACCOUNT="${SERVICE_ACCOUNT:-billnaw-pos-run-sa@${PROJECT_ID}.iam.gserviceaccount.com}"
ALLOWED_ORIGINS="${ALLOWED_ORIGINS:-https://billnawpos.pages.dev,https://billnawcafepos.netlify.app}"
ENFORCE_ORIGIN_PROXY_SECRET="${ENFORCE_ORIGIN_PROXY_SECRET:-false}"
INCLUDE_RESEND_SECRET="${INCLUDE_RESEND_SECRET:-false}"

if [[ "${ALLOWED_ORIGINS}" == *"@"* ]]; then
  echo "ERROR: ALLOWED_ORIGINS must not contain '@'" >&2
  exit 1
fi

ENV_VARS="NODE_ENV=production@API_ONLY=true@DATA_DIR=/tmp/billnaw@FIREBASE_PROJECT_ID=${PROJECT_ID}@FIRESTORE_DATABASE_ID=ai-studio-billnawcafepos-3ac17879-08c8-4e15-9a3d-a965f7d92fda@REQUIRE_SIGNED_STAFF_TOKEN=true@ENABLE_DEMO_ACCOUNT=false@ENFORCE_ORIGIN_PROXY_SECRET=${ENFORCE_ORIGIN_PROXY_SECRET}@STORE_TZ_OFFSET_MIN=330@SMTP_HOST=smtp.gmail.com@SMTP_PORT=587@SMTP_SECURE=false@ALLOWED_ORIGINS=${ALLOWED_ORIGINS}"

SECRETS="JWT_SECRET=JWT_SECRET:latest,DEVICE_TOKEN_SECRET=DEVICE_TOKEN_SECRET:latest,ORIGIN_PROXY_SECRET=ORIGIN_PROXY_SECRET:latest,FIREBASE_SERVICE_ACCOUNT_JSON=FIREBASE_SERVICE_ACCOUNT_JSON:latest,GEMINI_API_KEY=GEMINI_API_KEY:latest,SMTP_USER=SMTP_USER:latest,SMTP_PASS=SMTP_PASS:latest,ADMIN_SECRET=ADMIN_SECRET:latest"
if [[ "${INCLUDE_RESEND_SECRET}" == "true" ]]; then
  SECRETS="${SECRETS},RESEND_API_KEY=RESEND_API_KEY:latest"
fi

echo "Deploying ${SERVICE_NAME} to Cloud Run (${REGION}, project ${PROJECT_ID}, SA ${SERVICE_ACCOUNT})..."

gcloud run deploy "${SERVICE_NAME}" \
  --project="${PROJECT_ID}" \
  --source=. \
  --region="${REGION}" \
  --platform=managed \
  --service-account="${SERVICE_ACCOUNT}" \
  --allow-unauthenticated \
  --port=8080 \
  --cpu=1 \
  --memory=512Mi \
  --min-instances=0 \
  --max-instances=1 \
  --concurrency=80 \
  --timeout=60 \
  --set-env-vars="^@^${ENV_VARS}" \
  --set-secrets="${SECRETS}"

echo "Cloud Run deployment complete. Verify /api/health next!"
