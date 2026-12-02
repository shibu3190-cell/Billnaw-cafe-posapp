# Billnaw Cafe POS — System Architecture & Engineering Reference

> **Purpose**: Authoritative architectural blueprint for developers, team leads, and AI assistants working on Billnaw Cafe POS. Designed to explain how every layer connects, why specific guardrails exist, and exactly where to make safe feature adjustments without breaking single-device, multi-device, or low-RAM mobile reliability.
>
> **Active Branch**: `main` | **Default Server**: `http://localhost:5000` (`0.0.0.0:5000`)

---

## 1. High-Level System Architecture

Billnaw POS uses an **offline-first, module-free Vanilla JS PWA** backed by a dual-target Node.js API (**Express `server.js`** for local/LAN/VPS deployments and **Netlify Functions `netlify/functions/api.js`** for serverless production) with **Cloud Firestore** as the real-time multi-device source of truth and **IndexedDB + localStorage** as the zero-latency local cache.

```mermaid
flowchart TB
    subgraph Clients["Client Terminals (1 to 10 Concurrent Devices)"]
        D1["Admin / Counter PC\n(Desktop Chrome / Edge)"]
        D2["Cashier Tablet / Phone\n(BLE Bill Printer + Cash Drawer)"]
        D3["Floor Server Phones\n(2GB-RAM Android / iOS PWA)"]
        D4["Kitchen Display (KDS)\n(Tablet / BLE KOT Printer)"]
    end

    subgraph ClientCore["Browser PWA Runtime (index.html + js/*.js)"]
        UI["DOM Views & Modals\n(#pos, #menu, #dashboard, #tables, #customers, #inventory, #settings)"]
        LocalDB["Local Persistence\n(IndexedDB + localStorage + Offline Sync Queue)"]
        Mesh["Same-Device Tab Mesh\n(BroadcastChannel: billnaw_pos_mesh)"]
        SW["Service Worker\n(service-worker.js + js/sw-register.js\nDeferred Rush-Hour Reload)"]
        Print["Hardware Bridge\n(src/core/platform-bridge.js\nWeb Bluetooth ESC/POS + HTML Print + Cloud Relay)"]
    end

    subgraph Backend["Backend API Layer"]
        API["Express (server.js) /\nNetlify Function (netlify/functions/api.js)"]
        SyncSvc["server/sync-service.js\n(LWW Merge, Cache-First ?since= & Adapter, 429 Cache)"]
        AuthSvc["server/auth-service.js\n(HMAC JWT, Email OTP, Salted SHA-256 PINs)"]
        AiSvc["server/gemini-service.js + quota-service.js\n(OCR Vision Cascade, 15/mo Quota, BYOK)"]
        InvSvc["server/inventory-service.js\n(Batching, Recipes, Stock Deduction)"]
        SubSvc["server/subscription-service.js\n(ACTIVE / PAUSED / RESUMED / REVOKED)"]
    end

    subgraph Cloud["Cloud & External Services"]
        FS["Cloud Firestore\n(/shops/{code} + /cafes/{code} + Subcollections)"]
        Blobs["Persistent Cache Adapter\n(Netlify Blobs strong / Cloudflare KV-ready / Disk)"]
        SMTP["Google SMTP (Nodemailer)\n6-Digit OTP Delivery"]
        Gemini["Google Gemini Vision API"]
        WA["WhatsApp Deep Link (wa.me)"]
    end

    Clients --> UI
    UI <--> LocalDB
    UI <--> Mesh
    UI <--> Print
    UI <--> SW
    UI <-->|"Real-time SDK onSnapshot\n(tables, invoices, staff, menu_meta, root)"| FS
    UI <-->|"REST API + Offline Retry Queue"| API
    UI -->|"Client-Side Deep Link (0 Server Load)"| WA

    API --> SyncSvc
    API --> AuthSvc
    API --> AiSvc
    API --> InvSvc
    API --> SubSvc

    SyncSvc <-->|"Firestore REST API"| FS
    SyncSvc <-->|"Warm Cache Adapter + 429 Fallback"| Blobs
    AuthSvc --> SMTP
    AiSvc --> Gemini
```

---

## 2. Frontend Module & Styling Architecture

### 2.1 Modular CSS Compilation Pipeline (`css/` -> `style.css`)
- **Rule**: Never edit compiled `style.css` directly. Edit the 9 modular files under `css/` and run `npm run build` (`node scripts/bundle-css.cjs`). `server.js` also auto-bundles on boot.
- **Load Order in `scripts/bundle-css.cjs`**:
  1. `css/tokens.css` — Emerald design tokens (`#0F3D33`, `#143832`), typography (`Poppins`, `tabular-nums`), base variables
  2. `css/modals.css` — Modal overlay system, deterministic z-index stacking ladder, WhatsApp share styles
  3. `css/pos.css` — POS strip, table status cards (`.occupied`, `.kot`, `.item-added`, `.ready-billing`), 4-col desktop / 2-col mobile menu grid
  4. `css/checkout.css` — Cart drawer, tender keypad, denomination pills, UPI QR preview
  5. `css/inventory.css` — Culinary raw materials, morning batching, recipe costing
  6. `css/crm.css` — Customers directory, Khata ledger, AI WhatsApp marketing, `#toast-container`
  7. `css/reports.css` — Executive KPI cards, Donut charts, transaction cards, settings tiles
  8. `css/food-images.css` — Food image picker & preview dock
  9. `css/responsive.css` — Breakpoints (`<=640px` mobile, `641–1080px` tablet, `>1080px` desktop), low-RAM blur/animation disabling, `@media (prefers-reduced-motion: reduce)`

### 2.2 JavaScript Runtime Modules (`index.html` Script Order)
Because the frontend uses a static script architecture (zero bundler overhead for instant load on old phones), **script load order matters**:

| File | Primary Responsibilities | Key Globals / Cross-Module Notes |
|---|---|---|
| [js/core.js](file:///c:/Users/abhij/OneDrive/Desktop/Billnaw-cafe-posapp-main/js/core.js) | Global state (`tablesInfo`, `menuItems`, `orderHistory`, `customersList`, `shopProfile`), IndexedDB wrapper, Firestore listeners, `handleRemoteFirestoreUpdate`, `dispatchBackendStoreSync`, `posMeshChannel`, alert helpers (`triggerBillingReadyAlert`, `triggerItemAddedAlert`, `isBillingAlertEligibleRole`) | Exports `window.clearAlertDedupeCaches()` because `js/shop-auth.js` shadows `window.clearAllTenantLocalData`. |
| [js/shop-auth.js](file:///c:/Users/abhij/OneDrive/Desktop/Billnaw-cafe-posapp-main/js/shop-auth.js) | Shop signup/login (Email+Password & OTP), forgot password, auto-authorize device flow, device revocation & `window.clearAllTenantLocalData()` | **Loads after `js/core.js`** and owns the active `window.clearAllTenantLocalData()` — any new in-memory cache in `js/core.js` must be cleared from here. |
| [js/staff.js](file:///c:/Users/abhij/OneDrive/Desktop/Billnaw-cafe-posapp-main/js/staff.js) | Up to 10 staff profiles (`MAX_STAFF_PROFILES = 10`), 4-digit onboarding OTP -> salted SHA-256 PIN, 24h shift monitor, PIN lock/unlock, `enforcePermissions()`, `lockTerminalByRemote()`, supervisor PIN override (`requestManagerOverride`) | Mirrors canonical role matrix from [src/core/rbac.js](file:///c:/Users/abhij/OneDrive/Desktop/Billnaw-cafe-posapp-main/src/core/rbac.js). |
| [js/pos.js](file:///c:/Users/abhij/OneDrive/Desktop/Billnaw-cafe-posapp-main/js/pos.js) | POS grid & windowed 200+ item rendering, table visual engine (`hasUnprintedAddonItems`, `getTableVisualState`), `addToCart`, `modifyQty`, Delta-KOT (`computeKotDelta`, `markTableKotItemsPrinted`), `openCheckoutModal`, `confirmCheckout`, `#billInvoiceModal`, WhatsApp Bill Share engine (`extractNormalizedPhone`, `formatOrderBillWhatsAppText`, `openWhatsAppBillLink`, `shareOrderBillWhatsApp`) | Single source of truth for POS strip, dedicated `#tables` page (`renderTablesView`), `syncTableUI`, and `#tableOrderFloatingBar`. |
| [js/menu.js](file:///c:/Users/abhij/OneDrive/Desktop/Billnaw-cafe-posapp-main/js/menu.js) | Menu CRUD, category sync, `deletedMenuIds` / `deletedMenuNames` tombstones, `menuVersion` stamping, AI menu OCR upload/review, 3-dot dropdown, quick stock adjust | Supports Admin-PIN temporary unlock scoped strictly to Cashier level for menu edits. |
| [js/dashboard.js](file:///c:/Users/abhij/OneDrive/Desktop/Billnaw-cafe-posapp-main/js/dashboard.js) | Executive KPI cards, Donut charts, `#ordersLogModal`, `renderOrderHistoryCard` (WhatsApp button + clickable `.order-inv-link`), `openEditOrderModal`, `saveEditedOrder`, `voidTransaction`, expense CRUD | Uses strict XSS escaping (`esc` / `safeOrderIdArg`) for all rendered order fields. |
| [js/customers.js](file:///c:/Users/abhij/OneDrive/Desktop/Billnaw-cafe-posapp-main/js/customers.js) | Customer directory, loyalty tiers, dual Khata ledger (Customer Udhar & Supplier Dues), `formatWhatsAppPhone()`, AI WhatsApp campaign hub | Provides `window.formatWhatsAppPhone`. |
| [js/culinary_inventory.js](file:///c:/Users/abhij/OneDrive/Desktop/Billnaw-cafe-posapp-main/js/culinary_inventory.js) | Raw materials, sub-recipes, morning bulk batching, live order ingredient deduction, liquid froth telemetry, dish food costing | Hooked from `confirmCheckout()` via `deductInventoryForOrder(newOrder)`. |
| [js/settings.js](file:///c:/Users/abhij/OneDrive/Desktop/Billnaw-cafe-posapp-main/js/settings.js) | Store profile, custom logo, UPI ID/QR, table count/names, subscription status, Authorized Terminals Hub, `switchTabDirect()`, `applySettingsRoleRestrictions()` | Allows Floor Server access solely to Bluetooth KOT printer pairing tile. |
| [src/core/platform-bridge.js](file:///c:/Users/abhij/OneDrive/Desktop/Billnaw-cafe-posapp-main/src/core/platform-bridge.js) | Web Bluetooth & Native print routing (`singlePrinterMode`, `printer1` bill + `printer2` KOT, auto-fallback, ESC/POS logo bitmap + UPI QR, strict KOT isolation, Cloud KOT Relay) | Isolates KOT from billing metadata (no prices, GST, logo, or UPI QR on KOT). |
| [app.js](file:///c:/Users/abhij/OneDrive/Desktop/Billnaw-cafe-posapp-main/app.js) | Top-down modal dismissal (`dismissTopModal`), backdrop click close, Escape/Back handlers | Sorts visible `.modal-overlay` elements by computed `zIndex` descending. |
| [js/sw-register.js](file:///c:/Users/abhij/OneDrive/Desktop/Billnaw-cafe-posapp-main/js/sw-register.js) | Registers `service-worker.js` (`v4.5.1`, `ASSET_VER = '3013'`) and defers `controllerchange` reloads while checkout, KOT, edit modal, or backend sync is active | Prevents rush-hour mid-bill reloads. |

---

## 3. Data Storage & Multi-Tenant Cloud Schema

### 3.1 Local Client Storage
- **IndexedDB (`cafe_tables`, `cafe_menu`, `cafe_categories`, `cafe_history`, `cafe_customers`, `cafe_expenses`, `cafe_staff`, `cafe_profile`, `cafe_logo`, `cafe_khata`, `cafe_raw_materials`, `cafe_sub_recipes`, `cafe_unsettled_orders`, `billnaw_devices`, `billnaw_sessions`)**: Primary fast offline store. Transactional local `orderHistory` & `dailyExpenses` keep a 10-day rolling window filtered prior to snapshot hydration while `recordHighestBillNumber()` preserves `billnaw_last_bill_no`.
- **`localStorage`**: Auth token (`billnaw_auth_token`), signed staff token (`billnaw_staff_token`), store ID (`billnaw_store_code`), device ID (`billnaw_device_id`), device status (`billnaw_device_status`), terminal lock (`billnaw_terminal_locked`), 24h shift timestamp (`billnaw_pin_verified_at`), monotonic invoice counter (`billnaw_last_bill_no`), active KOTs (`billnaw_active_kots`), offline retry queue.

### 3.2 Cloud Firestore Schema (Multi-Collection `/shops/{code}`, `/cafes/{code}`, `/clients/{code}`)

| Document / Subcollection | Contents | Purpose & Scale Guardrails |
|---|---|---|
| `/shops/{code}` (Root Doc) | `profile`, `menu`, `categories`, `menuVersion`, `deletedMenuIds`, `deletedMenuNames`, `tables` (map), `history` (**capped at 50**), `customers` (**250**), `expenses` (**100**), `khata` (**200**), `staff`, `subscription` | Legacy single-read bootstrap & fallback sync; dual-written `tables`/`history` slated for gradual phase-out once all shops are past `v4.5.1`. |
| `/shops/{code}/tables/{tId}` | Per-table doc (`items`, `status`, `kotPrintedMap`, `savedTime`, `updatedAt`, `clearedAt`, `addonAddedAt`, `addonAddedBy`, `lastAddonItemName`, `readyForBillingBy`, `readyForBillingTime`) | Sub-second multi-device table sync without contending on sibling tables. `tId` strictly validated via `isSafeTableId` (`/^[A-Za-z0-9_-]{1,64}$/`). |
| `/shops/{code}/invoices/{invId}` | Full historical invoice archive (unlimited depth) | Long-term reports & `loadOlderInvoicesFromCloud()`. Protected via `?currentDocument.exists=false` for new Cashier bills and `updateMask` for VOID / Cashier WA metadata patches. |
| `/shops/{code}/reports/{date}` | Pre-aggregated daily report summaries (`YYYY-MM-DD`) | Fast reports & role-redacted Cashier Today Shift Summary (`resolveReportsForRole`). |
| `/shops/{code}/inventory_stock/levels` | `{ levels, itemTimestamps, updatedAt }` | Decouples high-frequency checkout `stockDeltas` (Firestore `updateTime` CAS retries) from `menuVersion` so sales never trigger catalog re-downloads across devices. |
| `/shops/{code}/menu_meta/version` | `{ version, menuVersion, updatedAt, updatedBy }` | Lightweight listener triggering menu refresh across all 10 devices only when catalog actually changes. |
| `/shops/{code}/staff/{staffId}` | Staff profiles (`role`, `pin_hash`, `pin_salt`, `onboardingOtp`, `permissions`) | Isolated staff management & instant remote revocation on delete; masked read via `getStoreAuthStateFromFirestoreREST()`. |
| `/shops/{code}/devices/{deviceId}` | Registered terminal audit records (`name`, `status: AUTHORIZED \| REVOKED`, `lastSeen`) | Passive multi-device audit & 1-click Admin revocation. |
| `/shops/{code}/staffSessions/{sessionId}` & `/sessions/{sessionId}` | Active staff shift sessions (`staffId`, `staffRole`, `isLocked`, `lastActive`) | Live presence (`Active now`, `Inactive Xm`) & instant remote lockout. |
| `/shops/{code}/quota/menu_scans` | Monthly `YYYY-MM` AI scan counter (15 scans/month limit) | Server-enforced AI OCR quota with BYOK bypass. |
| `/shops/{code}/print_jobs/{jobId}` | Cloud KOT print relay jobs | Enables iOS/non-BLE waiter phones to print KOTs through the counter Cashier's paired Bluetooth printer. |
| `/clients/_auth/users/{email}` | Auth user index (`uid`, `email`, `storeCode`, `role`, `passwordHash`, `salt`) | Fast cold-start store resolution & password verification for returning shops. |
| **Planned:** `/shops/{code}/culinary/*` | Culinary raw materials, sub-recipes, recipes, POs, wastage, transfers | **Current Gap:** `server/inventory-service.js` is in-memory per container (`tenantInventoryStores = new Map()`). Planned lazy-fetched Firestore persistence (Admin/Manager only; 0 Waiter reads). |

---

## 4. Multi-Device Sync & Conflict Resolution Architecture

| Domain | Client Push Mechanism | Conflict Resolution Rule | Special Protections |
|---|---|---|---|
| **Tables** | `debouncedPersistTables(350)` -> Firestore `/tables/{tId}` + REST `/api/sync/store-data` + `posMeshChannel` | **Last-Edit-Wins (`updatedAt`)** via `mergeTableEntry()` ([server/sync-service.js](file:///c:/Users/abhij/OneDrive/Desktop/Billnaw-cafe-posapp-main/server/sync-service.js)) & client listeners | `clearedAt` blocks stale active snapshots from resurrecting a settled table; `kotPrintedMap` takes max printed qty clamped to ordered qty and pruned to active items; earliest `priceSnapshotAt` freezes dish price during active order; cold-container dot-path field masks (`tables.<tId>`) prevent wiping sibling tables. |
| **Menu & Categories** | `persistMenu()` -> `menuVersion = Date.now()` -> `/menu_meta/version` + root doc | Per-item **LWW (`updatedAt`)** + Tombstone set (`deletedMenuIds`, `deletedMenuNames`) | Re-adding a previously deleted item strips its ID/name from tombstones; non-Admin devices strip `menu` from sync unless Cashier/Manager or temporary Admin-PIN unlock is active. |
| **Invoices / History** | Immediate `persistHistoryFirebase(order)` -> `/invoices/{invId}` + root `history` + `HISTORY_UPDATED` mesh | **Hierarchy**: `VOID` tombstone > `editVersion` > `updatedAt` | Permanent `VOID` cannot be un-voided by stale clients; Cashiers (`allowVoidAndEdit: false`) receive HTTP `403` on financial/VOID tampering, while `_extractSafeWhatsappMetadata` (`allowOverwrite: false`) permits safe non-financial `customerPhone` / `whatsappSharedAt` backfill. |
| **Same-Device Tabs** | `BroadcastChannel('billnaw_pos_mesh')` | Per-table delta merge + `_mergePeerOrderWhatsappMeta` | Scoped by `storeCode` + `canAccessStoreData()` + prototype-key filtering (`__proto__`, `constructor`, `prototype`). |
| **Offline & Quota 429 / Cost Opt** | Local-first write to IDB/localStorage + retry queue | Exponential backoff with single-flight lock; immediate flush on `online` event; server `?since=` conditional polling | Server uses pluggable `getStoreCacheAdapter()` (Netlify Blobs `consistency: 'strong'` / Cloudflare KV-ready, 25s warm TTL + `_hasFullSnapshot` guard) to answer unchanged `?since=` polls with `~110B` `notModified: true` (**0 Firestore reads**) + `Cache-Control: no-store`. Client polls every `8s` active / `60s` with healthy listeners, **pauses completely when `document.hidden === true`** (15s resume debounce), and skips boot uploads when queue is empty. |

---

## 5. Security, Auth & RBAC Architecture

### 5.1 Canonical Role Permission Matrix ([src/core/rbac.js](file:///c:/Users/abhij/OneDrive/Desktop/Billnaw-cafe-posapp-main/src/core/rbac.js) & [js/staff.js](file:///c:/Users/abhij/OneDrive/Desktop/Billnaw-cafe-posapp-main/js/staff.js))

| Capability | Admin / Owner | Manager | Cashier | Floor Server | Kitchen Chef |
|---|:---:|:---:|:---:|:---:|:---:|
| Take Orders & View Tables | Yes | Yes | Yes | Yes | No |
| Dispatch / Print KOT & Mark `Ready for Billing` | Yes | Yes | Yes | Yes | No |
| Settle Bills (`#checkoutModal` / `confirmCheckout`) | Yes | Yes | Yes | **No (Strict Block)** | No |
| Apply Discounts | Yes | Yes | Override PIN | No | No |
| Edit / Void Settled Invoices | Yes | Yes | **No (403 / Override PIN)** | No | No |
| Share Bill on WhatsApp & Backfill Missing Phone | Yes | Yes | Yes | No | No |
| Manage Menu & Categories | Yes | Yes | Yes | Admin-PIN Scoped | No |
| View Reports, Analytics & Expenses | Yes | Override / Limited | Override PIN | No | No |
| Manage Staff, Devices & Store Settings | Yes | No | No | BLE KOT Printer Only | No |
| Kitchen Display System (KDS) Prep Updates | Yes | No | No | No | Yes |
| Receive Cashier Alerts (`BILL READY` bell / `ITEM ADDED` toast) | Yes | Yes | Yes | **No (Even w/ BLE)** | No |

### 5.2 Hardened Boundaries
- **PIN Cryptography**: Salted SHA-256 (`${cleanPin}:${cleanSalt}:billnaw_pin_v2`) with 16-byte server salt; zero plaintext/MD5 PINs.
- **Fail-Closed Alert & Modal Guards**: `isBillingAlertEligibleRole()`, `viewOrderInvoiceModal()`, `reprintReceipt()`, and WhatsApp share handlers fail closed when `window.isTerminalLocked` is true or `!canAccessStoreData()`.
- **Multi-Tenant Isolation**: `js/shop-auth.js`'s `clearAllTenantLocalData()` wipes IDB stores, `localStorage`, `sessionStorage`, `_spotCheckoutOverrideActive`, and calls `window.clearAlertDedupeCaches()`. `handleRemoteFirestoreUpdate()` verifies `data.storeCode` matches `getActiveStoreIdentifier()`.
- **Input & Injection Defense**: Strict `isSafeTableId()` (`/^[A-Za-z0-9_-]{1,64}$/`) prevents Firestore path traversal (`..` root overwrite); `Object.create(null)` lookup maps prevent prototype pollution (`toString`/`__proto__`); dashboard cards fully HTML-escape fields and safely quote non-numeric `order.id` values.

---

## 6. Device-Tier Performance & Modal Stacking

### 6.1 Performance Budget by Device Class

| Device Class | Memory / GPU Constraints | Built-In Optimizations |
|---|---|---|
| **Old / Low-RAM Android (2–3 GB RAM, WebView)** | Limited heap, slow `backdrop-filter`, costly `box-shadow` animations | Windowed catalog rendering (max 36 initial DOM cards for 200+ items), in-place qty patching, `backdrop-filter: none` on `<=640px`, static zero-repaint golden border (`animation: none`) for `ITEM ADDED` on `<=640px`, `prefers-reduced-motion` clamp. |
| **Mid-Range Android / Chrome** | Full Web Bluetooth, flaky cafe Wi-Fi | Direct BLE ESC/POS printing, 350ms debounced sync, offline order queue, deferred SW reload. |
| **iOS Safari / Installed PWA** | No Web Bluetooth API; strict popup-blocker on async `window.open` | Cloud KOT Relay (`enqueueCloudKotPrintJob`) routes KOTs to Counter Cashier's BLE printer; HTML print fallback; synchronous `window.open` before `await sendEscPosToPrinter` + `#waFallbackToastHost` 1-tap fallback link. |
| **Desktop / Tablet Counter Terminal** | Large screen, multi-tab Cashier/Admin use | 4-col menu grid, 8-col dedicated Tables floor grid, fixed 360px cart sidebar, subtle pulsing halos, instant `BroadcastChannel` tab sync. |

### 6.2 Deterministic Modal Z-Index Ladder ([css/modals.css](file:///c:/Users/abhij/OneDrive/Desktop/Billnaw-cafe-posapp-main/css/modals.css))
```
1000000  Base .modal-overlay
1000001  #staffProfileSelector
1000005  #loginOverlay, #terminalLockOverlay
1000010  #checkoutModal
1000015  #ordersLogModal, #expensesDetailModal, #staffSwitchModal
1000020  #customerActionHubModal, #reportExportModal
1000022  #billInvoiceModal             (always above #ordersLogModal)
1000025  #moreHubModal, #aiPreviewModal, #devicePairingOverlay
1000026  #editOrderModal               (always above #billInvoiceModal)
1000028  #waBillPhoneModal             (always above #billInvoiceModal & #ordersLogModal)
1000030  #shopAuthModal, #quickExpenseModal, #quickDiscountModal, #reportDatePopover
1000035  #spotManagerOverrideModal     (always above #billInvoiceModal & #editOrderModal)
1000040  #cloudSyncOverlay, #customerModal, #staffModal
1000050  #appUpdateInstallOverlay, #aiMenuZoomModal
1000060  #toast-container
1000065  #waFallbackToastHost          (persistent 1-tap WhatsApp fallback link)
```

---

## 7. System Invariants & Safe Feature-Adjustment Playbook

### 7.1 Four Non-Negotiable Repository Invariants
1. **Exactly 26 `.modal-close-btn` SVGs in `index.html`** (`15x15`, `viewBox="0 0 24 24"`, `stroke-width="2.5"`). Any new modal MUST use its own collision-free close class (e.g., `.wa-bill-close-btn`, `.orders-log-close-btn`).
2. **Zero Raw Unicode Emojis in Operational `<button>` Elements** in `index.html` and dynamic button renderers — use inline 24×24 Lucide SVGs.
3. **CSS Modular Build & Balanced Braces**: Edit `css/*.css` only -> run `npm run build` -> verify `style.css` open/close `{` `}` counts match.
4. **Firestore Rules Binary Parity**: `firestore.rules` and `database/firestore.rules` must remain 100% byte-for-byte identical.

### 7.2 Quick Feature-Adjustment Guide ("Where Do I Edit X?")

| Feature Area to Adjust | Exact Files to Touch | Primary Verification Suites |
|---|---|---|
| Table status colors / badges / add-on logic | `js/pos.js` (`hasUnprintedAddonItems`, `getTableVisualState`), `css/pos.css`, `css/responsive.css` -> `npm run build` | `test_addon_item_notification_and_sync.cjs`, `test_fullscreen_table_view.cjs` |
| Cashier notifications (Bell / Toast) | `js/core.js` (`triggerBillingReadyAlert`, `triggerItemAddedAlert`, `isBillingAlertEligibleRole`), `js/shop-auth.js` (`clearAlertDedupeCaches`) | `test_billing_sound_and_back_nav.cjs`, `test_addon_item_notification_and_sync.cjs` |
| Checkout / Payment / WhatsApp Share | `js/pos.js` (`openCheckoutModal`, `confirmCheckout`, `shareOrderBillWhatsApp`), `index.html` (`#checkoutModal`, `#waBillPhoneModal`), `server/sync-service.js` | `test_whatsapp_bill_share_and_modal_stack.cjs`, `test_realtime_lww_multidevice_pos.cjs` |
| Reports Cards / Total Orders / Edit / Void | `js/dashboard.js` (`renderOrderHistoryCard`, `saveEditedOrder`, `voidTransaction`), `css/modals.css` | `test_report_total_orders_card_view.cjs`, `test_rush_hour_hardening_and_logo.cjs` |
| Menu CRUD / 200+ Catalog / AI OCR | `js/menu.js`, `server/gemini-service.js`, `server/quota-service.js` | `test_realtime_lww_multidevice_pos.cjs`, `test_slow_device_browser_cdp.cjs` |
| Thermal Printing / KOT / Cloud Relay | `src/core/platform-bridge.js`, `js/pos.js` (`computeKotDelta`, `markTableKotItemsPrinted`) | `test_single_printer_and_delta.cjs`, `test_logo_qr_and_kot_isolation.cjs` |
| Staff Roles / PIN / 24h Shift / Lockout | `src/core/rbac.js`, `js/staff.js`, `server/auth-service.js` | `test_p1_signed_staff_token_and_debug_hardening.cjs`, `test_multidevice_rbac_deltakot.cjs` |
| Cloud Cost & Cache-First Sync (`?since=`) | `server/sync-service.js`, `server/quota-service.js`, `js/core.js`, `service-worker.js` | `test_stage1_firestore_cost_optimization.cjs`, `test_comprehensive_data_sync_verification.cjs` |

---

## 8. Team Lead Risk Register (Known Non-Blocking Tech Debt)

These items are **non-blocking** for current production operation but are tracked for upcoming hardening sprints:

| Priority | Item | Location | Status & Notes |
|---|---|---|---|
| **P1** | Server-signed per-staff PIN JWTs | `server/auth-service.js`, `server.js`, `netlify/functions/api.js`, `js/staff.js`, `js/core.js`, `js/cloud-sync.js`, `js/shop-auth.js` | **RESOLVED** — `POST /api/auth/staff-token` mints 24h HS256 `staff_session` JWTs (plus least-privilege `manage_menu`-only elevated tokens) with zero-downtime `x-staff-role` fallback for existing live shifts (`REQUIRE_SIGNED_STAFF_TOKEN=true` opt-in). |
| **P2** | Close operational modals on idle `lockTerminal()` | `js/staff.js` (`lockTerminal`) | **RESOLVED** — Hides open operational `.modal-overlay` elements while preserving auth & revocation overlays (`deviceRevokedOverlay`, `subscriptionRevokedOverlay`, etc.). |
| **P2** | `subscribeInvoicesCloudListener` WA metadata parity | `js/core.js` (`subscribeInvoicesCloudListener`) | **RESOLVED** — Routes real-time `/invoices` subcollection updates through `_mergePeerOrderWhatsappMeta()`. |
| **P3** | Strict Content Security Policy (CSP) header | `server.js`, `netlify.toml` | **OPEN (Non-Blocking)** — Add report-only then enforced CSP once inline `onclick` handlers are progressively migrated to delegated listeners. |
| **P3** | Minor edge-case polish | `js/dashboard.js` (`openEditOrderModal`), `js/pos.js` (`extractNormalizedPhone`) | **RESOLVED** — `openEditOrderModal` uses `String(o.id) === String(id)`, and `extractNormalizedPhone` ignores unprefixed 2-digit table/flat prefixes (`"Table 12 9876543210"` -> `919876543210`) while preserving `+CC` and `91` prefixes. |
| **P1** | Culinary Inventory serverless persistence gap | `server/inventory-service.js` | **OPEN (Next Priority)** — Uses in-memory `tenantInventoryStores = new Map()`, resetting on Netlify cold starts. Persist lazily to Firestore `/culinary/*` (Admin/Manager tab only; 0 Waiter reads). |
| **P2** | Root-doc dual-write bandwidth & cost | `server/sync-service.js`, `js/core.js` | **PLANNED** — Keep short-term dual-write safety, then phase out root `tables`/`history` patching after active shops exceed `v4.5.1` (~35% fewer writes, ~80% smaller mobile snapshots). |
| **P2** | Monolithic client/server module sizes | `js/core.js` (9,796L), `js/pos.js` (5,443L), `index.html` (6,049L), `netlify/functions/api.js` (3,572L) | **PLANNED (Incremental)** — First lazy-load heavy Admin scripts (`js/culinary_inventory.js`, `js/dashboard.js`, `js/marketing_inventory.js`) on Floor Server phones; later extract `js/core.js` domains & deduplicate Express/Netlify routes. |

---

## 9. Production Hosting, Shop-Wise Costing & Evolution Decisions (`2026-12-02`)

Aligned architectural decisions recorded from `/grill-me` review (`c1c20be`):

### 9.1 Infrastructure & Cloudflare Decision
- **Netlify + Firebase Blaze Now**: Stay on Netlify (upgrade from Free 300-credit hard-pause cap to **Personal `\$9/mo`** or **Pro `\$20/mo`** so deploys/traffic never pause live customer shops) + Cloud Firestore **Blaze** with GCP Budget Alerts.
- **Cloudflare Later (`>20–30` Active Shops)**: Do **not** migrate to Cloudflare Workers immediately. Real-time multi-device sync (`onSnapshot`) connects straight to Firestore, and moving `netlify/functions/api.js` to Cloudflare Workers requires replacing Nodemailer Gmail SMTP with an HTTP email API and running Workers Paid (`\$5/mo`, since Workers Free's 10ms CPU limit is tight for cold-start crypto/sync). Re-evaluate Cloudflare Pages + Workers Paid once scale passes 20–30 active shops.

### 9.2 Estimated Shop-Wise Monthly Costing
*(Baseline per active mid-busy shop: ~5 devices, ~120 settled orders/day, ~350–400 sync writes/day, single-region Firestore + `onSnapshot`.)*

| Scale | Firestore Reads / Writes per Day | Firestore Blaze Monthly Cost | Netlify Monthly Plan / Credits | Combined Cost / Shop |
|---|---|---|---|---|
| **1 Shop** | ~3K–4.5K reads / ~1.2K–2K writes | **\$0/mo** *(under 50K R / 20K W daily free quota)* | **Personal `\$9/mo`** *(1,000 credits; Free 300 credits risks deploy pauses)* | ~\$9/mo total *(Firestore \$0)* |
| **10 Shops** | ~35K–45K reads / ~15K–20K writes | **\$0–\$2/mo** total *(near 20K/day write quota)* | **Pro `\$20/mo`** *(3,000 credits, 30-day observability)* | **~\$2.00–\$2.20/shop/mo** |
| **50 Shops** | ~175K–225K reads / ~75K–100K writes | **~\$3.50–\$5.50/mo** total *(~\$0.07–\$0.11/shop)* | **Pro `\$20/mo`** *(3,000 credits covers ~30–60+ shops depending on deploy cadence)* | **~\$0.47–\$0.51/shop/mo** |

### 9.3 Immediate Architecture Execution Order
1. **Live Production Stability (`c1c20be` / `v4.5.1`)**: Masked `/api/auth/staff-token` (`8s` timeout + 1 retry), `reconcileExistingShopCloudSync()` role & boot fallback guard + `403` `reason` loop breaker, locked/Waiter gating on `/api/inventory/*` & `/api/ai/quota`, legacy `ownerEmail` OTP discovery (`PRO-*`, `SHOP_*`), and pre-hydration 10-day snapshot filtering.
2. **Next Sprint — Culinary Firestore Persistence**: Replace volatile in-memory `tenantInventoryStores` (`Map`) in `server/inventory-service.js` with Firestore persistence lazy-fetched only when Admin/Manager opens Culinary Inventory (0 Waiter reads).
3. **Follow-Up — Low-RAM Waiter Lazy Loading & Root-Doc Phase-Out**: Lazy-load Culinary/Dashboard/Marketing JS only for Admin/Manager/Cashier, then retire root-doc `tables`/`history` dual writes after shops roll onto `>= v4.5.1`.
