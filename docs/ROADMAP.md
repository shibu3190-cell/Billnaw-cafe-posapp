# BILLNAW CAFE POS — PRODUCTION IMPLEMENTATION ROADMAP

> Execution Strategy: 5 Foundational Blueprint Milestones + Priority 1–3 Production Hardening & Cloud Migration (`v4.5.14` / `ASSET_VER = '3026'` LIVE on `main` @ `dde885e` — Cloudflare Pages `https://billnawpos.pages.dev` + Google Cloud Run `billnaw-pos-api-00017-4c7` with `ENFORCE_ORIGIN_PROXY_SECRET=true` + R2 Firestore/Storage Rules Live)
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
- [x] Auto-updating zero-data-loss Service Worker (`sw.js`, `js/sw-register.js`, `billnaw-pos-shell-v4.5.14`, `ASSET_VER = '3026'`, `requiresCleanResync: false`) preserving IndexedDB/OPFS/session storage across updates.
- [x] Automated verification suite (`npm test` running CSS bundle + **68** Node scripts under `scratch/`, plus `npm run test:refactor` and standalone P0/OTP/presence/listener regression suites).
- [ ] Optional native Capacitor Android / USB+Bluetooth ESC/POS native bridge (PWA Web Bluetooth/Serial + Android Print/BT active today).

---

## PRIORITY 1: LIVE SECURITY, LOCKOUT, POLLING, PHOTO LOSS & CULINARY FIRESTORE (COMPLETED — `139eea2`)
- [x] Non-dismissible security overlays (`#terminalLockOverlay`, `#loginOverlay`, `#staffProfileSelector`, `#deviceRevokedOverlay`, `#subscriptionRevokedOverlay`, `#firstLoginPinModal`) across backdrop click, `Escape`/Back, and onboarding Skip.
- [x] Fail-closed subscription status (`server/subscription-service.js`, `js/shop-auth.js`) on Firestore `503`/`429`.
- [x] Durable Culinary Inventory Firestore persistence (`/shops|cafes|clients/{code}/culinary/state` with CAS `updateTime` + offline `/api/inventory/pos-deduct` queue).
- [x] Chart.js cache alignment (`?v=3014`), SW bump (`v4.5.2`), and menu photo preservation.
- [x] Verified with `scratch/test_p1_introspection_remediations.cjs` (`18/18 PASS`), full `58`-script `npm test`, and dual `code-reviewer` + `security-reviewer` `APPROVE`.

---

## PRIORITY 2: BACKEND HARDENING, MULTI-ROLE WORKFLOW FIXES, AUTO-VERSION / ZERO-"CLEAR DATA", NETLIFY CREDITS & CLOUD RUN READINESS (MERGED & LIVE ON `main` — `6783719` → `19878d4`)
Locked via `/grill-me` + Multi-Role Business Review (`2026-12-03`), verified & merged live to `main` (`2026-12-07`, `v4.5.4` / `ASSET_VER = '3016'`):
- [x] **P2-A (Auth & Production Runtime Safety):** Fail-closed both `JWT_SECRET` and `REQUIRE_SIGNED_STAFF_TOKEN` in production (verified set in Netlify site env vars); fixed `isProductionRuntime()` for Cloud Run (`K_SERVICE`); added `trust proxy` and explicit CORS allowlist in `server.js`.
- [x] **P2-B (Multi-Role Business Workflow & Override Fixes):**
  - Granted **Manager Full Reports** & Daily Z-Report statements (`dashboard` unlocked + `can_view_reports`, `can_view_expenses`, `can_view_tables`, `can_dispatch_kot` aligned across `src/core/rbac.js`, `js/staff.js`, `js/dashboard.js`, `js/settings.js`, `js/defensive-stubs.js`, and `server/auth-service.js`; `Cashier` remains Today Shift Summary).
  - Fixed `switchTabDirect()` (`js/settings.js`) to honor verified Spot Admin/Manager PIN overrides (`bypassTabRbac: true`).
  - Minted least-privilege 5-min signed `elevateVoid` supervisor token with `allowVoidOnly` financial immutability, non-refreshable guard, and offline/failure rollback (`js/dashboard.js`, `js/staff.js`, `js/core.js`, `server/auth-service.js`, `server/sync-service.js`).
- [x] **P2-C (Cloud Run Readiness, Netlify Parity & Credit Reduction):** `keepAliveTimeout=65000`/`headersTimeout=70000`, `12mb` JSON limit, `/api/*` 404 JSON, `no-store` on `/sw.js`/`/service-worker.js`/`/version.json`, `api.js` `isBase64Encoded`, gated `/api/print/network` behind `ENABLE_LAN_PRINTER_PROXY=true`, validated `relayGoogleSheetsAction`, wired RFC 5322 `RESEND_API_KEY` + SMTP timeouts + no prod OTP stdout logging, atomic tmp+rename `revokedTokenHashes`/`reportTokens`, added `netlify.toml` `ignore` rule for docs/tests, lazy-loaded `/api/ai/quota` with 5-min TTL.
- [x] **P2-D (Auto-Version & Zero-"Clear Data" Smooth Updates):** Single-source `package.json` (`4.5.3` / `3015`, bumped to `4.5.4` / `3016` in `19878d4`) -> `scripts/sync-version.cjs` -> static `/version.json` (`0` function invocations) + auto-sync `#settingsAppVersionBadge`, `#supportAppVersion`, SW & `index.html`; Network-First `index.html` in SW; precached all 43 `/src/**/*.js` files (`service-worker.js` == `public/sw.js`); silent boot migration + `<24h` shift preservation + non-intrusive idle-only "Update Ready" banner guarding modals, PIN overlays & focused inputs; removed duplicate 12s `/api/version` poll.
- [x] **P2-E (Firebase Rules Deployed Live & Async Hygiene):** Fixed `isWithin30DayEditWindow()` & `isValidInvoiceCreate()` in byte-identical `firestore.rules` == `database/firestore.rules` for ISO-string `created_at` & int `timestamp`; hardened byte-identical `storage.rules` == `database/storage.rules` with `/clients/{clientId}` (`id != '_auth'`) and `isReservedFolder()` anti-OR-bypass guard; **DEPLOYED BOTH LIVE (`2026-12-07`)** to `abhi-pro-cafe-pos` (`firestore` Job `1796584635988`, `storage` Job `1796584859604`); guarded `bundleStylesheets()` to non-prod; added `hashPasswordAsync`; ran `npm audit fix` (`0` vulnerabilities).
- [x] **P2-F (Cashier Cloud KOT Relay Fix `19878d4` + Full Verification):** Fixed `ServiceResult` contract mismatch in `processCloudKotJob()`, `pairPrinterSlot()`, `testPrinterSlot()`, and `sendKotToPrinter()`; added `SYSTEM_DIALOG` HTML KOT printing (`populateKotPrintDom` + `executeHtmlPrint('print-kot')`), consumer-side KOT-only guard, `clearTable()` immediate KOT sync, server-side LWW `kots` merge (`server/sync-service.js`), and unique `getActiveKOTs()` numbering. Verified with `scratch/test_p2_hardening_rbac_and_updates.cjs` (`19/19 PASS`), `scratch/test_cashier_kot_print_relay_fix.cjs` (`9/9 PASS`), full **60-script `npm test`**, `npm run test:refactor` (`62/62 PASS`), live production verification (`v4.5.4`), and dual `code-reviewer` + `security-reviewer` **`APPROVE`**.

---

## `v4.5.5` — CULINARY INVENTORY UX OVERHAUL, ZERO-LOAD OPT-IN, LOW-RAM OPTIMIZATION & EDIT BILL ADD-ITEM (MERGED & LIVE ON `main` — `08cd7ad`)
Locked via 3 `/grill-me` architecture reviews + parallel `/team-builder` (`code-reviewer` + `security-reviewer`) audits (keeping `main` untouched until merge sign-off):
- [x] **Culinary Inventory UX & Full CRUD (`d09914c`)**: Bundled `GET /api/inventory/snapshot` (replacing 8 parallel `GET`s with 1 request), strict recipe-only deduction (`0` Firestore writes for 0-recipe shops), `PUT`/`DELETE` Raw Materials & Morning Prep (`409` dependency guard), `DELETE` Dish Recipes, Dish Picker -> Portion Yield modal (`#invRecipeDetailModal`), Morning Prep `+` modal (`produceNow=true`), Raw Stock Edit/Delete + Menu `trackStock` Direct Stock section, and context-aware 4 KPI cards.
- [x] **Opt-In Zero-Load, Version-Stamped Lazy Sync, Low-RAM UI & Batched Offline Flush (`73b4a5e`)**: Auto-detected `culinaryEnabled` opt-in (`0` API calls for existing 0-recipe shops), `culinaryVersion` + tenant-scoped `ETag` / `304` + `Cache-Control: no-store` + `BroadcastChannel` (`0` new Firestore listeners), 25-item progressive pagination + 200ms search debounce + Lite No-Image Dish Picker on low-RAM (`<=2GB` / Slow 3G) devices, and `POST /api/inventory/pos-deduct-batch` (up to 50 offline-queued orders flushed in 1 API call & 1 Firestore write).
- [x] **Edit Bill — Add Menu / Custom Item, Automatic Net Stock Delta & Audit Trail**: Searchable Menu Picker (200ms debounce, 25-item Load More) + `+ Custom Item` (strict price/qty validation, unique `CUSTOM-*` IDs) + 1-tap item remove + live Subtotal/Discount/GST/Grand Total & delta preview inside `#editOrderModal`; 0-item bill save blocked; automatic net stock delta for tracked Menu items (atomic `stockDeltas` with `canRestoreStock` supervisor guard blocking Cashier stock inflation) & mapped Dish Recipes (`POST /api/inventory/pos-adjust-delta` with monotonic per-order `orderEditVersions`, coalesced component deltas, custom-item ignore, and store-scoped offline queue `billnaw_pending_pos_adjust_delta_queue`); server-validated append-only `editHistory` with verified `editedByRole`; **Save Changes** + **Save & Print** (`reprintReceipt`).
- [x] **Pre-P3 Log Audit & `SHOP-AMBEROAK-9AE7` Session-Aware Table LWW Hardening (`8880308` + follow-up)**: Per-store single-flight `POST /api/sync/store-data` coalescing, 3-attempt OCC CAS retry (`server/inventory-service.js`), subcollection no-op write guards (`staff/*`, `menu_meta/version`, `inventory_stock/levels`), reload staff presence recovery, session-aware table LWW (`tableSessionId` / `clearedSessionId`, 10-min forward-skew new-KOT allowance, unconditional same-session resurrection & delayed-clear blocking), Blobs pre-write LWW table merge, cold-container `/tables/{tId}` subdoc LWW fallback, midnight-crossing KOT rollover protection, Cashier/Waiter KOT profile-write guard, and `_cloudQuotaFallbackActive` listener bypass.
- [x] **Verification & Live Browser Introspection**: `scratch/test_amberoak_checkout_kot_lww_fixes.cjs` (`12/12 PASS`), `scratch/test_pre_p3_log_audit_fixes.cjs` (`8/8 PASS`), `scratch/test_culinary_inventory_ux_and_zero_load.cjs` (`11/11 PASS`), `scratch/test_edit_bill_add_item_and_delta.cjs` (`9/9 PASS`), `scratch/test_p1_introspection_remediations.cjs` (`18/18 PASS`), `scratch/test_branch_full_e2e_browser.cjs` (real Express + Chrome E2E across existing 0-recipe shop, culinary workflow & 390x844 mobile), `scratch/test_slow_device_browser_cdp.cjs` (4x CPU + Slow 3G Chrome CDP), full **64-script `npm test`**, and `npm run test:refactor` (`62/62 PASS`).

---

## PRIORITY 3–5 (MILESTONE 6): CLOUD RUN + CLOUDFLARE PAGES/R2 MIGRATION, R2 MEDIA OFFLOAD & MULTI-APP HUB (APPROVED 2026-12-02)
Locked via 4-Agent Audit + `/grill-me` review (`9f0df4b` -> target migration):

1. **Priority 3 — Cloud Run (`server.js`) + Cloudflare Pages (`billnawpos.pages.dev`) + Zero-Downtime Netlify `301` Cutover (LIVE ON `main` @ `79679ab`):**
   - [x] Persist volatile `tenantInventoryStores` (`Map`) in `server/inventory-service.js` to `/shops|cafes|clients/{code}/culinary/state` (completed in Priority 1 `139eea2`; lazy-fetched for Admin/Manager only; `0` Waiter reads).
   - [x] Harden Express `server.js` & `server/*.js` for Cloud Run (`asia-southeast1`, `min=0`, `max=1`, `concurrency=80`, `512Mi`): `K_SERVICE`/`K_REVISION` `/tmp/billnaw` storage, `@netlify/blobs` gated strictly to `NETLIFY`, `API_ONLY` JSON 404 mode, `SIGTERM`/`SIGINT` graceful drain, `Vary: Origin` fix, `X-Proxy-Secret` verified 2-hop client IP resolution, `sendSafe500()` prod error sanitization, Cloud Run data-URL parity on `/api/food-images/{save,upload}`, fail-closed startup secret checks, non-root `Dockerfile` + `.dockerignore`, and repeatable `deploy/cloudrun-deploy.{ps1,sh}` (dedicated least-privilege SA).
   - [x] Create `dist/` client-only allowlist build (`npm run build:pages` -> `scripts/build-pages.cjs`), Cloudflare `dist/_headers` + `dist/_routes.json`, and hardened same-origin API proxy `functions/api/[[path]].js` -> Cloud Run (`asia-southeast1`).
   - [x] Stage zero-downtime Netlify cutover (`deploy/netlify.cutover.toml` + `scripts/apply-netlify-cutover.cjs` `--dry-run`/`--apply`/`--rollback` + `docs/PRIORITY3_CLOUDRUN_PAGES_RUNBOOK.md`) keeping live `netlify.toml` and `_redirects` untouched until Cloud Run + Cloudflare Pages are deployed & verified.
   - [x] Live Cloud Infrastructure & Zero-Downtime Cutover Verified (`2026-12-27`, `79679ab`): Google Cloud Run `billnaw-pos-api` LIVE at `https://billnaw-pos-api-323985422709.asia-southeast1.run.app` (all 8 secrets & Netlify `JWT_SECRET` parity verified live, preview CORS `204`, unclaimed `billnawcafepos.pages.dev` blocked `403`) + Cloudflare Pages LIVE at `https://billnawpos.pages.dev` (tracking `main`, test login verified) + Step 5 Netlify cutover verified live (`/` → `301` `https://billnawpos.pages.dev/`, `/api/*` → `200` Cloud Run proxy, `/sw.js` & `/service-worker.js` & `/version.json` → `200`, instant rollback backups in `deploy/`).
   - [x] Final Operator Lockdown (`2026-12-30`): `firestore.rules` & `storage.rules` R2 lockdown released live to `abhi-pro-cafe-pos`, and **`ENFORCE_ORIGIN_PROXY_SECRET=true`** enabled on `billnaw-pos-api-00017-4c7` after fresh Cloudflare Pages deploy `dde885e` (verified `Pages 200` / `Direct origin 403` / `Health 200`). *(Optional: mirror `ORIGIN_PROXY_SECRET` into Cloudflare Preview env vars for branch preview `/api/*` tests.)*
   - [x] `v4.5.6` → `v4.5.14` Feature, Security & Reliability Releases (`3e70c77` → `dde885e`):
     - `v4.5.6–v4.5.8`: KOT comment print, full-page Selling Items view with Executive Overview filter sync & CSV download, scrollable inventory categories, menu long-press multi-select, KOT Save vs Save & Print + `KOT Pending` badge, Dynamic/Normal QR toggle, checkout/print hang fixes, Floor Server re-login RBAC, PWA manifest scope fix.
     - `v4.5.9–v4.5.11`: Strict single-table selection, removed reserved OIDC claims from Firebase custom tokens (fixed `400` sign-in error), pinned authoritative table IDs & isolated transfer sessions, bill-safe hard refresh on update.
     - `v4.5.12`: P0 security/rules/durability hardening (`a2575ce`, `edb2b5f`, `0669379`), 90d Shop JWT with 21d sliding refresh & 1y cap + staff-only PIN lock (`dcd519a`), post-relogin Floor Server Ready-for-Billing preservation (`0306a9e`), resync/refresh guards & coverage suite (`7a93717`).
     - `v4.5.13`: Stopped presence `403` 32× retry storm, extended `billnawFetch` `401` cleanup & heartbeat stops (`54c0238`), enforced Express/Netlify `action: 'end'` ownership checks, awaited email OTP SMTP dispatch with `12s` wall-clock cap & `502`/`5s` CAS cooldown (`65567fc`, `0e4ba39`).
     - `v4.5.14`: Auth-guarded Firestore listeners until `window.auth.currentUser` hydrates, detached listeners inside `try/catch` before token awaits & `signOut`, fixed `sessions`/`staff` recovery gated on `canStoreData` (`d414be2`, `9db6ba2`), and fresh Pages deploy for origin-proxy lockdown (`dde885e`).
2. **Priority 4 — Cloudflare R2 (`*.r2.dev`, `\$0.00` Egress) Media/APK Offload, Low-RAM Lazy Loading & Root Dual-Write Retirement:**
   - [ ] Provision `billnaw-public-media` R2 bucket with CORS (`GET`/`HEAD`) and authenticated server S3 upload (`/api/food-images/upload`, `/save`, store logo) using non-guessable UUID WebP keys—eliminating inline `data:image/` bloat.
   - [ ] Allow `networkResponse.type === 'cors'` in `service-worker.js` for R2 images, lazy-load Admin JS (`culinary_inventory.js`, `dashboard.js`, `marketing_inventory.js`) on Waiter phones, add real-time KDS listener / modal cancel (replacing `prompt()`), and retire root `tables`/`history` dual writes after `v4.5.4+`. *(Chart.js `?v=3016` auto-synced via `scripts/sync-version.cjs`.)*
3. **Priority 5 — Capacitor Android (`webDir: "dist"`) Release APK & Multi-App Hub:**
   - [ ] Patch `isSameOriginApiUrl()` in `js/core.js` + `BILLNAW_API_ORIGIN` resolver so `https://localhost` bundled APKs send auth/staff/tenant headers cleanly.
   - [ ] Install `@capacitor/*`, run `npx cap add android`, update `capacitor.config.json` (`webDir: "dist"`, `*.pages.dev` in `allowNavigation`), build signed release `.apk`, and host APK + `latest.json` (SHA-256) on R2.
   - [ ] Launch Multi-App Hub: isolate each PWA on its own Cloudflare Pages project (`*.pages.dev`) + its own Named Firestore Database + `appId` JWT claim checks in `server/auth-service.js` and `firestore.rules`.

---

## PRIORITY 6 (FINOPS — ACTIVE): FIRESTORE ENTERPRISE UNIT-COST ELIMINATION (`~₹400/mo → ₹0/mo` FOR 1–10 CAFES)
Root cause proven via live Cloud Monitoring (`2026-12-30`, DB `ai-studio-billnawcafepos-*`, `FREE_TIER: True`, Storage `5.18 MB`, PITR `0`, Backups `0`, Artifact Registry `151.99 MB`): database bills on **Firestore Enterprise size units** (`4 KiB` read/realtime, `1 KiB` write). 1 active cafe burned `1,074,670` read units (`30.2×`/read, ~121 KiB root doc), `2,656,385` realtime read units (peak `240,620/d` vs `50k` free — **4.8× over**), and `3,025,620` write units (`44.2×`/write, peak `214,006/d` vs `40k` free — **5.4× over**), plus `3,626` Gemini API calls.

- **Phase 1 — Instant Bleed Stop (`perf/finops-phase1-bleed-stop` — COMPLETED & DUAL-APPROVED, Zero Schema Break, 100% Compatible with `v4.5.14`):**
  - [x] Fixed `ownerEmail` trap in `server/sync-service.js`: bare `ownerEmail` no longer triggers `needsProfileMerge` / `needsAuthSecretsRead` / unconditional `private/auth_secrets` PATCH on operational table taps; deep-diffed `auth_secrets` with `authSecretsReadOk` fail-closed guard; preserved legacy `profile.ownerEmail` immutability (fail-closed `503` on unverified `profile.ownerEmail` writes during transient root GET errors); added explicit `needsKotMerge`; excluded `deletedStaffIds` & pruned omitted IDs on `replaceStaff: true` so revoked staff hashes never resurrect from cache.
  - [x] Added dynamic `mask.fieldPaths` to `needsRootRead` in `server/sync-service.js` (fetching only mutated fields instead of the full ~121 KiB root doc, preserving `_hasFullSnapshot` safety, including `deletedMenuIds`/`deletedMenuNames` in `needsMenuVersionCheck`, and awaiting `_runStockDocPatchWithCas()` inline when `!hasRootFieldsToPatch` so stock-only `429`s still fail closed `503` on Cloud Run).
  - [x] Strengthened `_tableSemanticKey` dedup (`occupied`, `tableSeq`, `kotPending`, sorted `kotPrintedMap`, `removedItemIds`, `addonAddedBy`, `customer*`, per-item `notes`/`gstRate`) for bulk (`>5`) uploads while keeping targeted 1–5 table writes self-healing (`server/sync-service.js`).
  - [x] Detached heavy operational listeners (`root`, `invoices`, `tables`, `menu_meta`, `inventory_stock`, `staff`) when terminal is locked (including locked Master — keeping only `devices` + `sessions`), tracked via `lastSubscribedWasLocked`, and gated `persistAllToFirestore()` SDK `tables` write behind `_shouldDirectWriteFirestoreSdk()` (`js/core.js`).
  - [x] Bounded `subscribeInvoicesCloudListener()` to `orderBy('created_at', 'desc'), limit(50)` + hardened `recordHighestBillNumber(invoices)` (`<= 999999999`, `Number.isSafeInteger`, trailing sequence extraction) (`js/core.js`).
  - [x] Raised `TABLE_PERSIST_DEBOUNCE_MS` (`350ms → 1000ms`) for rapid `+`/`-` item taps in `js/pos.js` while keeping direct `persistTables()` & `flushDebouncedTablePersist()` immediate on KOT/checkout/Ready-for-Billing.
  - [x] Optimized `server/inventory-service.js` (`INVENTORY_HYDRATION_TTL_MS = 120000`, 5-min negative 404 cache + `?currentDocument.exists=false` CAS on first write, in-memory `deductionHistory` cap `<= 200`) and `server/gemini-service.js` (60s `liveProbe` cache + in-flight dedup + 2-model cap + consecutive-`429` break + hashed `clientsCache` keys + protected server-default key slots + 1h `FREE_TIER_NO_IMAGE_QUOTA` cache).
  - [x] Verified with `scratch/test_finops_phase1_bleed_stop.cjs` (`6/6 PASS`), full `npm test` (CSS bundle + `68` scratch suites), `npm run build:pages` (`77` files, `0` forbidden), rules/SW parity, and dual `code-reviewer` + `security-reviewer` **`VERDICT: APPROVE`**.
- **Phase 2 — Decouple Root Doc Fan-Out (`perf/finops-phase2-decouple-root` — COMPLETED & DUAL-APPROVED, Backward-Compatible Dual-Write + Client Cutover):**
  - [x] Added `/kots/{kotId}` subcollection dual-write (semantic dedup keyed by `safeId`, `table_id`, sanitized `kot_id`, `+60s` timestamp clamp) + tiny ~200B `settings/live_meta` version doc (`profileVersion`, `subVersion`, `customersVersion`, `khataVersion`, `expensesVersion`, `voidVersion`; ZERO PII; transition-only `voidVersion` & non-empty domain guards; locked `write: if false` + `settingId != 'live_meta'` in byte-identical `firestore.rules` === `database/firestore.rules`; bumped in `voidInvoiceWithAuditInFirestore` & `persistSubscriptionToFirestore` with immediate cache update).
  - [x] Upgraded `getInvoicesFromFirestoreREST` to `:runQuery` `orderBy created_at DESC` with `rq:<created_at>` cursor pagination (fail-closed `502` on page-2+ errors, page-1 empty fallback for legacy docs), updated `getStoreFromFirestoreREST` to hydrate `/tables` + `/kots` (`:runQuery` `updatedAt DESC`) + `/invoices` (`?hydrateInvoices=1` overlaying authoritative `VOID` & higher `editVersion`, cache gated on `subcollectionHydrationOk`), and updated Express/Netlify `POST /api/reports/generate-statement` to paginate up to 500 invoices & block `voidedIds` across all sources.
  - [x] Added strict table-only fast path (`GET /tables/{tId}` → `mergeTableEntry` → `PATCH /tables/{tId}`, `0` root ops, `BILLNAW_DISABLE_TABLE_FAST_PATH=true` rollback, HTTP `400` primitive-table rejection, fail-closed `503` on any non-404 GET failure or Cloud Run `429`, raw unclamped future-timestamp clamp, zero stale-cache spread).
  - [x] Shipped client `subscribeKotsCloudListener` (bounded `orderBy updatedAt DESC limit(50)`, `playKdsAudioChime()` on new `PENDING` KOTs, REST fallback), `subscribeLiveMetaListener` (zero-baseline on `!snap.exists()`, watched-key advancement, `_pendingLiveMetaRefreshOpts` queue, `hydrateInvoices=1` on `voidVersion`, `REVOKED` full listener teardown, 10-min `checkSubscriptionStatusNow` backstop), bounded `subscribeSessionsCloudListener` (`orderBy lastActiveAt DESC limit(30)` + server-forced `lastActiveAt: nowIso`), and dropped heavy root `firestoreUnsubscribe` for ALL unlocked stations (`__BILLNAW_FORCE_ROOT_LISTENER__` emergency rollback preserved).
  - [x] Verified with `scratch/test_finops_phase2_decouple_root.cjs` (`6/6 PASS`), full 75-suite regression & `npm run build:pages`, rules/SW parity, and dual `code-reviewer` + `security-reviewer` **`VERDICT: APPROVE`**. *(Deploy `firebase deploy --only firestore:rules` alongside Phase 2 rollout to activate `settings/live_meta` client write lock.)*
- **Phase 3 — Retire Root Duplication & Shrink Root Doc (`≤ 2 KiB`):**
  - [ ] After all live terminals upgrade past Phase 2, flip server flag to stop duplicating `tables`, `history`, and `kots` into `shops/{storeCode}` (preserving root doc + `ownerEmail` for `firestore.rules`).
  - [ ] Offload `profile.logo` base64 to Firebase Storage / Cloudflare R2 (`logoUrl`) and remove synchronous full-map `/tmp/stores_state_cache.json` `writeFileSync` on Cloud Run.
  - [ ] Split `culinary/state` audit histories (`deductionHistory`, POs, transfers) out of the hot per-bill stock doc.

---

## BACKLOG — READY / DEFERRED
- **POS Restock Badge Patch (`fix/pos-restock-badge-patch` @ `5f9e650` — Committed Locally, Dual-Approved, Included as Ancestor of `perf/finops-phase1-bleed-stop`):** Fixes `renderMenuUI()` `canPatchInPlace` stuck `Out of Stock` indicator / missing `.stock-badge` & `.stock-pill`, unifies `stockQty ?? stock` fallback, clears stale bulk flags, and hardens client/server `stockUpdatedAt` LWW & `inventory_stock/levels` deletion RBAC (`5/5` new TDD suite + full `72`-suite green).
- **Indian Legal Compliance & Subscription Plans (Deferred — Plan Locked in Artifact):** 2-PR rollout — PR-1 (`privacy.html`, `terms.html`, `refund.html`, unchecked signup DPDP consent, Owner-only soft banner, `legalConsent` audit) and PR-2 (`Starter ₹899/yr`, `Pro ₹1,499/yr` + `₹499/device`, 14-day trial, `Legacy / Complimentary` grandfathering for Amber & Oak, manual QR + UTR + Bill of Supply `₹0` GST, 1-click Cancel Anytime + 7-day refund + 30-day Read-Only export window).
