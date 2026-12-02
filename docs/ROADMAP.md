# BILLNAW CAFE POS — PRODUCTION IMPLEMENTATION ROADMAP

> Execution Strategy: 5 Foundational Blueprint Milestones + Production Scale & Modularization (`v4.5.1` / `c1c20be`)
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
- [x] Auto-updating zero-data-loss Service Worker (`sw.js`, `js/sw-register.js`, `billnaw-pos-shell-v4.5.1`, `ASSET_VER = '3013'`) preserving IndexedDB/OPFS/session storage across updates.
- [x] Automated verification suite (`npm test` running 57 Node scripts under `scratch/` + CSS bundle, plus `npm run test:refactor`).
- [ ] Optional native Capacitor Android / USB+Bluetooth ESC/POS native bridge (PWA Web Bluetooth/Serial + Android Print/BT active today).

---

## MILESTONE 6: CLOUD RUN + CLOUDFLARE PAGES/R2 MIGRATION, PERSISTENCE & MULTI-APP HUB (APPROVED 2026-12-02)
Locked via 4-Agent Audit + `/grill-me` review (`9f0df4b` -> target migration):

1. **Phase 1 — Cloud Run (`server.js`) + Culinary Firestore Persistence + Cloudflare Pages (`*.pages.dev`):**
   - [ ] Persist volatile `tenantInventoryStores` (`Map`) in `server/inventory-service.js` to `/shops/{code}/culinary/*` (lazy-fetched for Admin/Manager only; `0` Waiter reads) so Cloud Run scale-to-zero never drops recipes/materials/POs.
   - [ ] Add explicit CORS allowlist in `server.js`, create `dist/` client-only build (`npm run build:pages`), add Cloudflare `_headers` (ported from `netlify.toml`), `_redirects`, and same-origin API proxy `functions/api/[[path]].js` -> Cloud Run.
   - [ ] Register `<project>.pages.dev` in Firebase Authorized Domains and GCP API Key HTTP referrers.
2. **Phase 2 — Zero-Downtime Netlify `301` & Build Lock (Off-Peak Cutover):**
   - [ ] Update `netlify.toml` keeping `/api/* -> Cloud Run 200` above `/* -> https://<project>.pages.dev/:splat 301` (preserving in-flight `POST` bodies from cached Chrome PWA tabs) and lock Netlify auto-builds (`0` credits).
   - [ ] Complete 1-time Email+OTP login on `*.pages.dev` for active PWA shops (cloud Firestore state untouched).
3. **Phase 3 — Cloudflare R2 (`*.r2.dev`, `\$0.00` Egress) Media & APK Offload + Low-RAM Fixes:**
   - [ ] Provision `billnaw-public-media` R2 bucket with CORS (`GET`/`HEAD`) and authenticated server S3 upload (`/api/food-images/upload`, `/save`, store logo) using non-guessable UUID WebP keys—fixing inline `data:image/` bloat & `sanitizeMenuItemForStorage` reload wipes.
   - [ ] Allow `networkResponse.type === 'cors'` in `service-worker.js` for R2 images, fix `chart.umd.min.js?v=3012 -> 3013` in `js/dashboard.js`, lazy-load Admin JS (`culinary_inventory.js`, `dashboard.js`, `marketing_inventory.js`) on Waiter phones, and retire root `tables`/`history` dual writes after `v4.5.1+`.
4. **Phase 4 — Capacitor Android (`webDir: "dist"`) Release APK:**
   - [ ] Patch `isSameOriginApiUrl()` in `js/core.js` + `BILLNAW_API_ORIGIN` resolver so `https://localhost` bundled APKs send auth/staff/tenant headers cleanly.
   - [ ] Install `@capacitor/*`, run `npx cap add android`, update `capacitor.config.json` (`webDir: "dist"`, `*.pages.dev` in `allowNavigation`), build signed release `.apk`, and host APK + `latest.json` (SHA-256) on R2.
5. **Phase 5 — Multi-App Hub Under One Firebase Project (`abhi-pro-cafe-pos`):**
   - [ ] Isolate every PWA on its own Cloudflare Pages project (`*.pages.dev` origin prevents `CafePOS_DB`/`localStorage`/`sw.js` collisions).
   - [ ] Isolate each new app in its own Named Firestore Database + enforce `appId` JWT claim checks in `server/auth-service.js` and `firestore.rules`.
