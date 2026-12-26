# Priority 3 Runbook — Google Cloud Run (`asia-southeast1`) + Cloudflare Pages (`billnawpos.pages.dev`) + Zero-Downtime Netlify Cutover

> **Safety Guarantee:** Live `netlify.toml`, `_redirects`, and `netlify/functions/api.js` remain **100% untouched** until Step 5 (`--apply`). All 5 live shops continue operating normally on `billnawcafepos.netlify.app` throughout Steps 1–4.
> **Live Deployment Status (2026-12-27, `main` @ `79679ab`):**
> - **Google Cloud Run (`asia-southeast1`):** LIVE at `https://billnaw-pos-api-323985422709.asia-southeast1.run.app` (`v4.5.5`, all 8 Secret Manager secrets verified live including 100% Netlify `JWT_SECRET` parity, dedicated SA `billnaw-pos-run-sa@abhi-pro-cafe-pos.iam.gserviceaccount.com`, preview CORS `204`, unclaimed `billnawcafepos.pages.dev` blocked `403`).
> - **Cloudflare Pages:** LIVE at `https://billnawpos.pages.dev` (tracking `main`, CORS & Firebase Authorized Domains active, test login verified).
> - **Netlify Zero-Downtime Cutover (Step 5):** LIVE & VERIFIED (`netlify.toml` proxies `/api/*` → Cloud Run `200`, keeps `/sw.js`, `/service-worker.js`, and `/version.json` `200` `no-store`, and `301`-redirects `/*` → `https://billnawpos.pages.dev/:splat`; rollback backups stored in `deploy/netlify.rollback.toml` & `deploy/redirects.rollback`).
> - **Final Security Lock Status (PENDING):** `ENFORCE_ORIGIN_PROXY_SECRET=false` intentionally kept open during the 48–72h transition window so active Netlify tabs keep syncing via the `200` `/api/*` proxy. Once Netlify **Stop Builds** is active and Netlify `/api/*` traffic reaches `0` (after 48–72h), enable `ENFORCE_ORIGIN_PROXY_SECRET=true` on Cloud Run.

---

## Architecture & Locked Decisions
- **Backend:** Express `server.js` (`API_ONLY=true`, `NODE_ENV=production`) on **Google Cloud Run** (`asia-southeast1`, co-located with Firestore DB `ai-studio-billnawcafepos-3ac17879-08c8-4e15-9a3d-a965f7d92fda`).
- **Scaling & Cost Profile:** `min-instances=0`, `max-instances=1`, `concurrency=80`, `512Mi` RAM, `1 vCPU` (within GCP free tier: 2M requests / 180k vCPU-sec / 360k GiB-sec/mo; zero cross-container cache drift).
- **Frontend:** Clean allowlisted `dist/` bundle (`npm run build:pages`) hosted on **Cloudflare Pages** (`billnawpos.pages.dev`, env-configurable for custom domains).
- **Same-Origin API Proxy:** Repo-root `functions/api/[[path]].js` proxies `/api/*` → Cloud Run (`CLOUD_RUN_API_ORIGIN`) with `dist/_routes.json` restricting Functions execution exclusively to `/api/*` (`0` invocations on static assets).
- **Zero-Downtime Cutover:** Staged in `deploy/netlify.cutover.toml` via `scripts/apply-netlify-cutover.cjs`.

---

## Step 1 — GCP Setup & Secret Manager Parity

Enable required GCP APIs on project `abhi-pro-cafe-pos`:
```bash
gcloud config set project abhi-pro-cafe-pos
gcloud services enable run.googleapis.com artifactregistry.googleapis.com cloudbuild.googleapis.com secretmanager.googleapis.com
```

Create secrets in **GCP Secret Manager** (copy exact values from Netlify Site Settings → Environment Variables):

| Secret Name | Requirement / Notes |
|---|---|
| `JWT_SECRET` | **MUST match Netlify's exact `JWT_SECRET`** (32+ chars recommended) so active 30-day shop sessions & 24h staff sessions stay valid seamlessly. |
| `DEVICE_TOKEN_SECRET` | `>= 16` chars (copy exact Netlify value so existing device attestations stay valid). |
| `ORIGIN_PROXY_SECRET` | New random 32+ byte secret (`node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`). Shared between Cloudflare Pages Function (`X-Proxy-Secret`) and Cloud Run for safe 2-hop client IP rate limiting. |
| `FIREBASE_SERVICE_ACCOUNT_JSON` | Full GCP Service Account JSON (needed for Firestore REST SA auth + RS256 Firebase custom token minting for `onSnapshot`). |
| `GEMINI_API_KEY` | Gemini API key for menu OCR & visual search (also add `GEMINI_API_KEY2` if used). |
| `SMTP_USER` / `SMTP_PASS` | Exact Gmail SMTP OTP delivery credentials from Netlify (`RESEND_API_KEY` is optional — omit when using Gmail SMTP only; pass `INCLUDE_RESEND_SECRET=true` / `-IncludeResendSecret` only if configured). |
| `ADMIN_SECRET` | Platform SuperAdmin secret (`>= 32` chars). |

Create a dedicated least-privilege runtime service account (do **not** use the broad Default Compute Service Account):
```bash
gcloud iam service-accounts create billnaw-pos-run-sa \
  --display-name="Billnaw POS Cloud Run Runtime SA"
```

Grant `billnaw-pos-run-sa@abhi-pro-cafe-pos.iam.gserviceaccount.com` strictly `roles/secretmanager.secretAccessor` on each of the 8 active secrets above, `roles/datastore.user` for Firestore REST, and `roles/iam.serviceAccountTokenCreator` scoped to the runtime SA resource itself (not broad project-wide impersonation) for RS256 Firebase custom token signing.

---

## Step 2 — Deploy Backend to Google Cloud Run (`asia-southeast1`)

Run from repo root:
- **Windows PowerShell:** `.\deploy\cloudrun-deploy.ps1`
- **Bash:** `bash deploy/cloudrun-deploy.sh`

Verify Cloud Run directly (`https://billnaw-pos-api-323985422709.asia-southeast1.run.app`):
```bash
# Public minimal probe (never exposes internal service/revision/secret flags)
curl -sS https://billnaw-pos-api-323985422709.asia-southeast1.run.app/api/health
# Expected: {"status":"ok","version":"4.5.5"}

# Operator readiness check (pass ADMIN_SECRET directly to Cloud Run)
curl -sS -H "x-admin-secret: <ADMIN_SECRET>" https://billnaw-pos-api-323985422709.asia-southeast1.run.app/api/health
# Expected: {"status":"ok","version":"4.5.5","runtime":"cloud-run","apiOnly":true,"storageMode":"tmp-ephemeral","netlifyBlobsEnabled":false,"jwtSecretConfigured":true,"firebaseAuthConfigured":true,...}

curl -i https://billnaw-pos-api-323985422709.asia-southeast1.run.app/server.js
# Expected: HTTP 403 or 404 JSON (never 200)
```

---

## Step 3 — Deploy Frontend + Edge Proxy to Cloudflare Pages

1. Connect the GitHub repository in **Cloudflare Dashboard → Workers & Pages → Create → Pages** (project name: `billnawpos` → `https://billnawpos.pages.dev`):
   - **Production branch:** `main` *(active)*
   - **Build command:** `npm run build:pages`
   - **Build output directory:** `dist`
   - **Root directory:** `/` *(so Cloudflare automatically detects repo-root `functions/api/[[path]].js`)*
   - **Node version env var:** `NODE_VERSION = 22`
2. Configure **Cloudflare Pages Environment Variables (Production + Preview)**:
   - `CLOUD_RUN_API_ORIGIN` = `https://billnaw-pos-api-323985422709.asia-southeast1.run.app` *(bare HTTPS origin, no trailing slash)*
   - `CLOUD_RUN_ALLOWED_ORIGINS` = `https://billnaw-pos-api-323985422709.asia-southeast1.run.app` *(exact origin pinning so only your Cloud Run service is accepted)*
   - `ORIGIN_PROXY_SECRET` = *(exact same secret stored in GCP Secret Manager)* *(set as Encrypted Secret)*
   - *(Optional)* `ALLOW_PROXY_ADMIN_SECRET` = `false` *(default; keep SuperAdmin operations off the public edge proxy)*

---

## Step 4 — Register Domain in Firebase & GCP + Pre-Cutover Smoke Tests

1. **Firebase Console → Authentication → Settings → Authorized Domains:** Add `billnawpos.pages.dev` (keep `billnawcafepos.netlify.app` during transition).
2. **GCP Console → APIs & Services → Credentials → Browser API Key:** If HTTP referrer restrictions are enabled, add `https://billnawpos.pages.dev/*` and `https://*.billnawpos.pages.dev/*`.
3. **Run Pre-Cutover Security & Functional Smoke Checks** on `https://billnawpos.pages.dev`:
   - `curl -i https://billnawpos.pages.dev/api/health` → `200`, `{"status":"ok","version":"4.5.5"}`, `X-Frame-Options: DENY`, `Cache-Control: no-store`.
   - `curl -i https://billnawpos.pages.dev/api/__nonexistent__` → `404` JSON (not `index.html`).
   - `curl -i --path-as-is "https://billnawpos.pages.dev/api/auth/%2e%2e/server.js"` → `400`/`403`/`404`.
   - `curl -i https://billnawpos.pages.dev/version.json` → `200`, `Cache-Control: no-cache, no-store, must-revalidate`.
   - `curl -i https://billnawpos.pages.dev/server.js` & `/package.json` & `/firestore.rules` → never `200` raw source.
   - Sign in on a test shop via `https://billnawpos.pages.dev`: verify Email OTP, Staff PIN unlock, table sync (`onSnapshot`), KOT print, checkout, Reports, and Inventory ETag `304`.

---

## Step 5 — Zero-Downtime Staged Netlify Cutover

Only **after** Step 4 passes 100%:

1. Preview cutover (dry-run — touches 0 files):
   ```bash
   node scripts/apply-netlify-cutover.cjs --backend-url https://billnaw-pos-api-323985422709.asia-southeast1.run.app --pages-url https://billnawpos.pages.dev --dry-run
   ```
2. Apply cutover (automatically backs up live `netlify.toml` → `deploy/netlify.rollback.toml` and `_redirects` → `deploy/redirects.rollback`, removes shadowing root `_redirects`, and writes the verified cutover `netlify.toml`):
   ```bash
   node scripts/apply-netlify-cutover.cjs --backend-url https://billnaw-pos-api-323985422709.asia-southeast1.run.app --pages-url https://billnawpos.pages.dev --apply
   ```
3. Commit and push to `main` (1 final Netlify deploy).
4. Verify live cutover:
   - `curl -I https://billnawcafepos.netlify.app/` → `301` → `https://billnawpos.pages.dev/`
   - `curl -sS https://billnawcafepos.netlify.app/api/health` → `200` `{"status":"ok","version":"4.5.5"}` proxied from Cloud Run
   - `curl -I https://billnawcafepos.netlify.app/service-worker.js` → `200` (`no-store`, not `301`)
5. **Lock Netlify Auto-Builds:** In Netlify Site Settings → Build & Deploy → Stop Builds (`0` Netlify build credits going forward).
6. **Post-Cutover Lockdown (after 48–72h observation when Netlify `/api/*` traffic reaches 0):**
   - *(Note: During the 48–72h Netlify `200` proxy transition, requests still originating from `billnawcafepos.netlify.app` do not carry `X-Proxy-Secret` and share Netlify's edge IP rate-limit bucket; keep `ENFORCE_ORIGIN_PROXY_SECRET=false` until shops complete migration to `billnawpos.pages.dev`.)*
   - Re-deploy Cloud Run with `-EnforceOriginProxySecret` (`ENFORCE_ORIGIN_PROXY_SECRET=true`) so direct `*.run.app` calls without Cloudflare's `X-Proxy-Secret` are blocked (`403`).

---

## Step 6 — 3-Layer Instant Rollback Matrix

| Layer | Instant Rollback Command / Action |
|---|---|
| **Netlify Cutover** | `node scripts/apply-netlify-cutover.cjs --rollback` + commit/push (restores `netlify.toml` and `_redirects` pointing to `/.netlify/functions/api`) or re-publish previous deploy in Netlify UI. |
| **Cloudflare Pages** | Cloudflare Dashboard → Pages → `billnawpos` → Deployments → **Rollback** to previous deployment. |
| **Google Cloud Run** | `gcloud run services update-traffic billnaw-pos-api --region=asia-southeast1 --to-revisions=<PREV_REVISION>=100` |
