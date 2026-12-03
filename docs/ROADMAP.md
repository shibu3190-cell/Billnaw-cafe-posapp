# BILLNAW CAFE POS — PRODUCTION IMPLEMENTATION ROADMAP

> Execution Strategy: 5 Foundational Blueprint Milestones + Priority 1 & Priority 2 Production Hardening (`v4.5.2` / `ASSET_VER = '3014'`)
> See [architecture.md](../architecture.md), [workflow.md](../workflow.md), and [memory.md](../memory.md) for live module inventory, `/grill-me` decisions, and verification suite results.

---

## MILESTONE 1: PHASE 1 — AUDIT & DATABASE SELECTION (COMPLETED)
- [x] Full repository scan and asset inventory (`CONTEXT.md`).
- [x] Identification of security exposures, plaintext credentials, and mathematical drift.
- [x] Initial architectural blueprint (`docs/ARCHITECTURE.md`) and roadmap (`docs/ROADMAP.md`).
- [x] Database selection confirmed: Google Cloud Firestore (`shops/{code}`, `cafes/{code}`, `clients/{code}`) paired with dual Express (`server.js`) + Netlify Functions (`netlify/functions/api.js`) API and IndexedDB/OPFS local cache.
- [x] Formal CEO / User decision confirmation (locked across `b992ea9`, `c1c20be`, and `2026-12-02` `/grill-me` review).

---

## MILESTONE 2: PHASE 2 — SYSTEM SPECIFICATIONS & BLUEPRINTS (COMPLETED)
- [x] Deliver `docs/DATABASE_SCHEMA.md` with multi-tenant data structures, live Firestore paths, and indexes.
- [x] Deliver `docs/SERVICES_AND_API.md` defining service layer contracts and dual Express/Netlify REST endpoints.
- [x] Deliver `docs/UI_DESIGN_SYSTEM.md` defining CSS token scales, keyboard shortcuts, and state patterns.
- [x] Review and user sign-off on production architecture & workflow documentation.

---

## MILESTONE 3: PHASE 3 — CORE ENGINE, SECURITY & TWO-TIER AUTH (COMPLETED IN PRODUCTION)
- [x] Two-tier authentication (`js/shop-auth.js` + `server/auth-service.js`): OTP terminal provisioning (`findExistingStoreByOwnerEmailREST` legacy shop discovery on Fix #4), salted SHA-256 PIN verification, custom RS256 Firebase tokens, and 24-hour shift lock (`staffSessions/{id}`).
- [x] Branded terminal eviction & token auto-recovery (`reason: "device_revoked"` / `"store_not_found"` / `"device_mismatch"`, zero infinite `403` retry loops).
- [x] IndexedDB (`billnaw_pos_db`) + OPFS archival + Firestore offline persistence & queued mutations.
- [x] Hardened Firestore Security Rules (`firestore.rules` and byte-identical `database/firestore.rules`) enforcing tenant isolation, signed claims (`cafe_id` / `storeCode`), and invoice immutability (`DELETE` blocked).

---

## MILESTONE 4: PHASE 4 — FEATURE MODULES, MULTI-DEVICE SYNC & COST OPTIMIZATION (COMPLETED IN PRODUCTION)
- [x] Billing, tables, atomic split/merge, KOT printing, WhatsApp bill share, and Addon Order / Chef Item Glow (`js/pos.js`, `js/core.js`, `js/addons.js`).
- [x] Subcollection multi-device delta sync (`tables/{tId}`, `invoices/{invId}`, `reports/{date}`, `inventory_stock/levels`, `menu_meta/version`) paired with `GET /api/sync/store-data?since=` and sub-20KB deltas.
- [x] Menu & Gemini OCR scan quota + BYOK (`js/menu.js`, `server/quota-service.js`, `quota/menu_scans`).
- [x] Staff management, Customers/Khata ledger, Expenses/Reports, and Settings (`js/staff.js`, `js/customers.js`, `js/settings.js`).

---

## MILESTONE 5: PHASE 5 — PWA PACKAGING, SERVICE WORKER & REGRESSION SUITE (COMPLETED IN PRODUCTION)
- [x] Dual Express (`server.js`) and Netlify Functions (`netlify/functions/api.js`) packaging with automated CSS bundle (`scripts/bundle-css.cjs` -> `style.css`).
- [x] Auto-updating zero-data-loss Service Worker (`sw.js`, `js/sw-register.js`, `billnaw-pos-shell-v4.5.2`, `ASSET_VER = '3014'`) preserving IndexedDB/OPFS/session storage across updates.
- [x] Automated verification suite (`npm test` running 58 Node scripts under `scratch/` + CSS bundle, plus `npm run test:refactor`).
- [ ] Optional native Capacitor Android / USB+Bluetooth ESC/POS native bridge (PWA Web Bluetooth/Serial + Android Print/BT active today).

---

## PRIORITY 1: LIVE SECURITY, LOCKOUT, POLLING, PHOTO LOSS & CULINARY FIRESTORE (COMPLETED — `139eea2`)
- [x] Non-dismissible security overlays (`#terminalLockOverlay`, `#loginOverlay`, `#staffProfileSelector`, `#deviceRevokedOverlay`, `#subscriptionRevokedOverlay`, `#firstLoginPinModal`) across backdrop click, `Escape`/Back, and onboarding Skip.
- [x] Fail-closed subscription status (`server/subscription-service.js`, `js/shop-auth.js`) on Firestore `503`/`429`.
- [x] Durable Culinary Inventory Firestore persistence (`/shops|cafes|clients/{code}/culinary/state` with CAS `updateTime` + offline `/api/inventory/pos-deduct` queue).
- [x] Chart.js cache alignment (`?v=3014`), SW bump (`v4.5.2`), and menu photo preservation.
- [x] Verified with `scratch/test_p1_introspection_remediations.cjs` (`18/18 PASS`), full `58`-script `npm test`, and dual `code-reviewer` + `security-reviewer` `APPROVE`.

---

## PRIORITY 2: BACKEND HARDENING, MULTI-ROLE WORKFLOW FIXES, AUTO-VERSION / ZERO-"CLEAR DATA", NETLIFY CREDITS & CLOUD RUN READINESS (PLANNED — `fix/p2-backend-hardening`)
Locked via `/grill-me` + Multi-Role Business Review (`2026-12-03`) — keeping `main` untouched until ONE combined merge/deploy:
- [ ] **P2-A (Auth & Production Runtime Safety):** Fail-closed both `JWT_SECRET` and `REQUIRE_SIGNED_STAFF_TOKEN` in production; fix `isProductionRuntime()` for Cloud Run (`K_SERVICE`); add `trust proxy` and explicit CORS allowlist in `server.js`. *(Pre-deploy reminder: verify `JWT_SECRET` is set in Netlify site env vars before merging to `main`.)*
- [ ] **P2-B (Multi-Role Business Workflow & Override Fixes):**
  - Grant **Manager Full Reports** (`dashboard` unlocked + `can_view_reports`, `can_view_tables`, `can_dispatch_kot` aligned across `src/core/rbac.js`, `js/staff.js`, `js/dashboard.js`, and backend `server/auth-service.js`; `Cashier` remains Today Shift Summary).
  - Fix `switchTabDirect()` (`js/settings.js`) to honor verified Spot Admin/Manager PIN overrides instead of immediately rejecting non-Menu tabs.
  - Mint a short-lived signed supervisor override token on Cashier VOID Manager/Admin PIN approval (`js/dashboard.js`, `js/staff.js`, `server/auth-service.js`) to eliminate `403` local/cloud split-brain.
- [ ] **P2-C (Cloud Run Readiness, Netlify Parity & Credit Reduction):** `keepAliveTimeout`/`headersTimeout`, `12mb` JSON limit, `/api/*` 404 JSON, `no-store` on `/sw.js`, `api.js` `isBase64Encoded`, gate `/api/print/network` behind `ENABLE_LAN_PRINTER_PROXY=true`, validate `handleSheetsRelay`, wire `RESEND_API_KEY` + SMTP timeouts, persist `revokedTokenHashes`/`reportTokens`, add `netlify.toml` `ignore` rule for docs/tests, lazy-load `/api/ai/quota`.
- [ ] **P2-D (Auto-Version & Zero-"Clear Data" Smooth Updates):** Single-source `package.json` version -> build-generated static `/version.json` (`0` function invocations) + auto-sync `#settingsAppVersionBadge`, `#supportAppVersion`, SW & `index.html`; Network-First `index.html` in SW; precache 18 missing `/src/**/*.js` files; silent boot migration + non-intrusive idle-only "Update Ready" banner with expanded `_isPosTransactionActive()` guard (Menu/Customer/Staff/Expense/Settings modals & focused inputs); remove duplicate 12s `/api/version` poll.
- [ ] **P2-E (Firebase Rules & Async Hygiene — Git Only):** Fix `isWithinVoidWindow()` in `firestore.rules` & `database/firestore.rules` (byte-identical) for ISO-string `created_at`; add `/clients/{clientId}` to `storage.rules` (do not deploy live yet; leave live test docs untouched); remove sync `bundleStylesheets()` from `server.js` prod boot; async `pbkdf2`/disk writes.
- [ ] **P2-F (TDD + Dual Reviews + Commit):** Add P2 TDD test suite, verify `npm run build`, full `npm test`, `npm run test:refactor`, parity checks, dual `code-reviewer` + `security-reviewer` `APPROVE`, and commit to `fix/p2-backend-hardening`.

---

## PRIORITY 3–5 (MILESTONE 6): CLOUD RUN + CLOUDFLARE PAGES/R2 MIGRATION, R2 MEDIA OFFLOAD & MULTI-APP HUB (APPROVED 2026-12-02)
Locked via 4-Agent Audit + `/grill-me` review (`9f0df4b` -> target migration):

1. **Priority 3 — Cloud Run (`server.js`) + Cloudflare Pages (`*.pages.dev`) + Zero-Downtime Netlify `301` Cutover:**
   - [x] Persist volatile `tenantInventoryStores` (`Map`) in `server/inventory-service.js` to `/shops|cafes|clients/{code}/culinary/state` (completed in Priority 1 `139eea2`; lazy-fetched for Admin/Manager only; `0` Waiter reads).
   - [ ] Create `dist/` client-only build (`npm run build:pages`), add Cloudflare `_headers` (ported from `netlify.toml`), `_redirects`, and same-origin API proxy `functions/api/[[path]].js` -> Cloud Run (`asia-southeast1` / `asia-south1`).
   - [ ] Register `<project>.pages.dev` in Firebase Authorized Domains and GCP API Key HTTP referrers.
   - [ ] Update `netlify.toml` keeping `/api/* -> Cloud Run 200` above `/* -> https://<project>.pages.dev/:splat 301` (preserving in-flight `POST` bodies from cached Chrome PWA tabs) and lock Netlify auto-builds (`0` credits); active PWA shops complete 1-time Email+OTP login on `*.pages.dev` (cloud Firestore state untouched).
2. **Priority 4 — Cloudflare R2 (`*.r2.dev`, `\$0.00` Egress) Media/APK Offload, Low-RAM Lazy Loading & Root Dual-Write Retirement:**
   - [ ] Provision `billnaw-public-media` R2 bucket with CORS (`GET`/`HEAD`) and authenticated server S3 upload (`/api/food-images/upload`, `/save`, store logo) using non-guessable UUID WebP keys—eliminating inline `data:image/` bloat.
   - [ ] Allow `networkResponse.type === 'cors'` in `service-worker.js` for R2 images, lazy-load Admin JS (`culinary_inventory.js`, `dashboard.js`, `marketing_inventory.js`) on Waiter phones, add real-time KDS listener / modal cancel (replacing `prompt()`), and retire root `tables`/`history` dual writes after `v4.5.2+`. *(Chart.js `?v=3014` mismatch resolved in P1.)*
3. **Priority 5 — Capacitor Android (`webDir: "dist"`) Release APK & Multi-App Hub:**
   - [ ] Patch `isSameOriginApiUrl()` in `js/core.js` + `BILLNAW_API_ORIGIN` resolver so `https://localhost` bundled APKs send auth/staff/tenant headers cleanly.
   - [ ] Install `@capacitor/*`, run `npx cap add android`, update `capacitor.config.json` (`webDir: "dist"`, `*.pages.dev` in `allowNavigation`), build signed release `.apk`, and host APK + `latest.json` (SHA-256) on R2.
   - [ ] Launch Multi-App Hub: isolate each PWA on its own Cloudflare Pages project (`*.pages.dev`) + its own Named Firestore Database + `appId` JWT claim checks in `server/auth-service.js` and `firestore.rules`.
