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

## MILESTONE 6: PRODUCTION SCALE, PERSISTENCE & INCREMENTAL MODULARIZATION (APPROVED 2026-12-02)
Locked via `/grill-me` architectural review on `c1c20be`:

1. **Hosting & Scaling Path (Confirmed):**
   - [ ] Upgrade Netlify from Free (`300 credits/mo` hard-pause cap) to Personal (`$9/mo`, `1,000` credits) or Pro (`$20/mo`, `3,000` credits, 30-day observability) paired with Firebase Blaze (~$0–$5/mo at low shop counts under daily free quotas of `50K` reads / `20K` writes).
   - [ ] Defer Cloudflare Workers Paid (`$5/mo`, `10M` req/mo, `$0` egress) + Cloudflare Pages migration until exceeding **20–30 active shops** or approaching Netlify credit ceilings.
2. **Next Feature Sprint — Culinary Inventory Firestore Persistence (Approved Next):**
   - [ ] Replace ephemeral in-memory `tenantInventoryStores = new Map()` in `server/inventory-service.js` with Firestore persistence under `/shops/{code}/culinary/*` (or subcollection docs for `materials`, `recipes`, `purchase_orders`, `stock_logs`).
   - [ ] Lazy-fetch Culinary data **only** when Admin/Manager opens the Culinary tab (`0` extra reads on Waiter / Cashier / Kitchen phones).
3. **Low-RAM Android & Firestore Cost Optimization (Incremental):**
   - [ ] Phase 6A: Lazy-load heavy Admin-only scripts (`js/culinary_inventory.js`, `js/dashboard.js`, `js/marketing_inventory.js`) so Waiter/Cashier phones do not download or parse them at boot.
   - [ ] Phase 6B: Phase out dual-write of full `tables` and `history` arrays on the root `/shops/{code}` document once all active terminals run `v4.5.1+` (~80% snapshot payload reduction on mobile & ~35% write reduction).
   - [ ] Phase 6C: Incrementally split `js/core.js` (sync engine, cache/IDB helpers, realtime listeners) and consolidate duplicated routes between `server.js` and `netlify/functions/api.js`.
