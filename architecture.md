# Billnaw Cafe POS — System Architecture & Engineering Reference

> **Purpose**: Authoritative architectural blueprint for developers, team leads, and AI assistants working on Billnaw Cafe POS. Designed to explain how every layer connects, why specific guardrails exist, and exactly where to make safe feature adjustments without breaking single-device, multi-device, or low-RAM mobile reliability.
>
> **Production State (`main` @ `dde885e`, `v4.5.14` / `ASSET_VER = '3026'`)**: Live on **Cloudflare Pages** (`https://billnawpos.pages.dev`) + **Google Cloud Run** (`billnaw-pos-api-00017-4c7`, `https://billnaw-pos-api-323985422709.asia-southeast1.run.app`, `asia-southeast1`, **`ENFORCE_ORIGIN_PROXY_SECRET=true`** verified `Pages 200` / `Direct origin 403` / `Health 200`), with **R2 Firestore & Storage rules released live (`2026-12-30`)** and `requiresCleanResync: false` | **Default Local Server**: `http://localhost:5000` (`0.0.0.0:5000`)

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
        SW["Service Worker\n(service-worker.js + js/sw-register.js\nNetwork-First HTML + Static /version.json + Idle Banner)"]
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
| [js/dashboard.js](file:///c:/Users/abhij/OneDrive/Desktop/Billnaw-cafe-posapp-main/js/dashboard.js) | Executive KPI cards, Donut charts, `#ordersLogModal`, `renderOrderHistoryCard` (WhatsApp button + clickable `.order-inv-link`), upgraded `#editOrderModal` (`openEditOrderModal`, Menu Search Picker + `+ Custom Item` + live totals delta preview + `saveEditedOrder(shouldPrint)` with net Menu `stockDeltas`, `adjustOrderDelta`, and append-only `editHistory`), `voidTransaction`, expense CRUD | Uses strict XSS escaping (`esc` / `_escEditHtml`), custom-item isolation (`_isCustomEditItem`), legacy ID resolution before delta diffing, and `renderMenuUI()` refresh. |
| [js/customers.js](file:///c:/Users/abhij/OneDrive/Desktop/Billnaw-cafe-posapp-main/js/customers.js) | Customer directory, loyalty tiers, dual Khata ledger (Customer Udhar & Supplier Dues), `formatWhatsAppPhone()`, AI WhatsApp campaign hub | Provides `window.formatWhatsAppPhone`. |
| [js/culinary_inventory.js](file:///c:/Users/abhij/OneDrive/Desktop/Billnaw-cafe-posapp-main/js/culinary_inventory.js) | Opt-in zero-load Culinary Inventory (`GET /api/inventory/snapshot` with `ETag`/`304`, `culinaryEnabled` skip for 0-recipe shops, Raw Stock + Direct `trackStock` Menu items, Morning Prep `+` modal, Dish Picker -> Portion Yield `#invRecipeDetailModal`, 25-item low-RAM pagination, 50-order batched offline reconnect flush, `adjustOrderDelta` + store-scoped `billnaw_pending_pos_adjust_delta_queue`) | Hooked from `confirmCheckout()` (`deductOrder`) & `saveEditedOrder()` (`adjustOrderDelta`); `0` calls/writes for existing shops with 0 recipes. |
| [js/settings.js](file:///c:/Users/abhij/OneDrive/Desktop/Billnaw-cafe-posapp-main/js/settings.js) | Store profile, custom logo, UPI ID/QR, table count/names, subscription status, Authorized Terminals Hub, `switchTabDirect()`, `applySettingsRoleRestrictions()` | Allows Floor Server access solely to Bluetooth KOT printer pairing tile. |
| [src/core/platform-bridge.js](file:///c:/Users/abhij/OneDrive/Desktop/Billnaw-cafe-posapp-main/src/core/platform-bridge.js) | Web Bluetooth, USB, Serial, Network & System Dialog print routing (`singlePrinterMode`, `printer1` bill + `printer2` KOT, `isPrinterReady()`, `ServiceResult` envelope `{ data, error, offlineQueued }`, ESC/POS logo bitmap + UPI QR, strict KOT isolation, Cloud KOT Relay + `SYSTEM_DIALOG` HTML KOT fallback via `populateKotPrintDom` + `executeHtmlPrint('print-kot')`) | Isolates KOT from billing metadata at both producer (`enqueueCloudKotPrintJob`) and consumer (`processCloudKotJob`); single shared ESM singleton via unversioned import in `index.html`. |
| [app.js](file:///c:/Users/abhij/OneDrive/Desktop/Billnaw-cafe-posapp-main/app.js) | Top-down modal dismissal (`dismissTopModal`), backdrop click close, Escape/Back handlers | Sorts visible `.modal-overlay` elements by computed `zIndex` descending. |
| [js/sw-register.js](file:///c:/Users/abhij/OneDrive/Desktop/Billnaw-cafe-posapp-main/js/sw-register.js) | Registers `service-worker.js` (`v4.5.14`, `ASSET_VER = '3026'`, Network-First `index.html`, all 43 `/src/**/*.js` precached), polls static `/version.json` (`0` function calls), runs silent boot migration preserving `<24h` shifts, and defers idle-only "Update Ready" banner while modals, PIN overlays, or inputs are active | Prevents rush-hour mid-bill reloads and eliminates manual "Clear Site Data". |

---

## 3. Data Storage & Multi-Tenant Cloud Schema

### 3.1 Local Client Storage
- **IndexedDB (`cafe_tables`, `cafe_menu`, `cafe_categories`, `cafe_history`, `cafe_customers`, `cafe_expenses`, `cafe_staff`, `cafe_profile`, `cafe_logo`, `cafe_khata`, `cafe_raw_materials`, `cafe_sub_recipes`, `cafe_unsettled_orders`, `billnaw_devices`, `billnaw_sessions`)**: Primary fast offline store. Transactional local `orderHistory` & `dailyExpenses` keep a 10-day rolling window filtered prior to snapshot hydration while `recordHighestBillNumber()` preserves `billnaw_last_bill_no`.
- **`localStorage`**: Auth token (`billnaw_auth_token`), signed staff token (`billnaw_staff_token`), store ID (`billnaw_store_code`), device ID (`billnaw_device_id`), device status (`billnaw_device_status`), terminal lock (`billnaw_terminal_locked`), 24h shift timestamp (`billnaw_pin_verified_at`), monotonic invoice counter (`billnaw_last_bill_no`), active KOTs (`billnaw_active_kots`), offline retry queue.

### 3.2 Cloud Firestore Schema (Multi-Collection `/shops/{code}`, `/cafes/{code}`, `/clients/{code}`)

| Document / Subcollection | Contents | Purpose & Scale Guardrails |
|---|---|---|
| `/shops/{code}` (Root Doc) | `profile`, `menu`, `categories`, `menuVersion`, `deletedMenuIds`, `deletedMenuNames`, `tables` (map), `history` (**capped at 50**), `kots` (**capped at 50, LWW merged**), `customers` (**250**), `expenses` (**100**), `khata` (**200**), `staff`, `subscription` | Legacy single-read bootstrap & fallback sync; dual-written `tables`/`history` slated for gradual phase-out once all shops are past `v4.5.4`. |
| `/shops/{code}/tables/{tId}` | Per-table doc (`items`, `status`, `tableSessionId`, `clearedSessionId`, `kotPrintedMap`, `savedTime`, `updatedAt`, `clearedAt`, `addonAddedAt`, `addonAddedBy`, `lastAddonItemName`, `readyForBillingBy`, `readyForBillingTime`) | Sub-second multi-device table sync without contending on sibling tables. `tId` strictly validated via `isSafeTableId` (`/^[A-Za-z0-9_-]{1,64}$/`); cold-container fallback fetches targeted `/tables/{tId}` subdocs before patching and retries transient subdoc PATCH errors once. |
| `/shops/{code}/invoices/{invId}` | Full historical invoice archive (unlimited depth) | Long-term reports & `loadOlderInvoicesFromCloud()`. Protected via `?currentDocument.exists=false` for new Cashier bills and `updateMask` for VOID / Cashier WA metadata patches. |
| `/shops/{code}/reports/{date}` | Pre-aggregated daily report summaries (`YYYY-MM-DD`) | Fast reports & role-redacted Cashier Today Shift Summary (`resolveReportsForRole`). |
| `/shops/{code}/inventory_stock/levels` | `{ levels, itemTimestamps, updatedAt }` | Decouples high-frequency checkout `stockDeltas` (Firestore `updateTime` CAS retries) from `menuVersion` so sales never trigger catalog re-downloads across devices. |
| `/shops/{code}/menu_meta/version` | `{ version, menuVersion, updatedAt, updatedBy }` | Lightweight listener triggering menu refresh across all 10 devices only when catalog actually changes. |
| `/shops/{code}/staff/{staffId}` | Staff profiles (`role`, `pin_hash`, `pin_salt`, `onboardingOtp`, `permissions`) | Isolated staff management & instant remote revocation on delete; masked read via `getStoreAuthStateFromFirestoreREST()`. |
| `/shops/{code}/devices/{deviceId}` | Registered terminal audit records (`name`, `status: AUTHORIZED \| REVOKED`, `lastSeen`) | Passive multi-device audit & 1-click Admin revocation. |
| `/shops/{code}/staffSessions/{sessionId}` & `/sessions/{sessionId}` | Active staff shift sessions (`staffId`, `staffRole`, `isLocked`, `lastActive`) | Live presence (`Active now`, `Inactive Xm`) & instant remote lockout. |
| `/shops/{code}/quota/menu_scans` | Monthly `YYYY-MM` AI scan counter (15 scans/month limit) | Server-enforced AI OCR quota with BYOK bypass. |
| `/shops/{code}/print_queue/{jobId}` | Cloud KOT-only print relay jobs (`jobType == 'KOT'`) | Enables iOS/non-BLE waiter phones to print KOTs through the Counter Cashier's Bluetooth, USB, Serial, or `SYSTEM_DIALOG` HTML printer via `processCloudKotJob()`. |
| `/clients/_auth/users/{email}` | Auth user index (`uid`, `email`, `storeCode`, `role`, `passwordHash`, `salt`) | Fast cold-start store resolution & password verification for returning shops (legacy OTP-only shops fall back to `findExistingStoreByOwnerEmailREST`). |
| `/shops/{code}/culinary/state` | Durable Culinary Inventory (`materials`, `subRecipes`, `recipes`, `purchaseOrders`, `wastage`, `transfers`, `culinaryVersion`, `orderEditVersions`) | **Upgraded (`v4.5.5`):** Persisted in Firestore via CAS (`updateTime`) `executeTenantInventoryMutation()`; opt-in zero-load mode (`0` calls/writes for existing 0-recipe shops); bundled `GET /api/inventory/snapshot` (`ETag`/`304`), 50-order `pos-deduct-batch`, and monotonic `pos-adjust-delta` for settled bill edits (`0` Waiter reads). |

---

## 4. Multi-Device Sync & Conflict Resolution Architecture

| Domain | Client Push Mechanism | Conflict Resolution Rule | Special Protections |
|---|---|---|---|
| **Tables** | `debouncedPersistTables(350)` -> Firestore `/tables/{tId}` + single-flight coalesced REST `/api/sync/store-data` + `posMeshChannel` | **Session-Aware Last-Edit-Wins (`tableSessionId` / `clearedSessionId` + `updatedAt`)** via `mergeTableEntry()` ([server/sync-service.js](file:///c:/Users/abhij/OneDrive/Desktop/Billnaw-cafe-posapp-main/server/sync-service.js)) & client listeners (`handleRemoteFirestoreUpdate`, `subscribeTablesCloudListener`, `posMeshChannel`) | `clearedSessionId` + `clearedAt` unconditionally block same-session post-checkout resurrection regardless of clock skew and block delayed prior-diner clears from wiping brand-new KOTs; distinct new KOT sessions tolerate up to 10-min prior-checkout forward clock skew with monotonic `updatedAt` advance; `saveStoreStateToPersistentCache()` merges Blobs tables per key before writing so concurrent `{ kots }` writes never poison checkout clears; `persistCheckoutPacket()` reconciles `pendingBackendSyncByStore` and cancels pre-checkout debounce timers; `checkAndRolloverStaleTables()` protects active midnight-crossing KOTs. |
| **Menu & Categories** | `persistMenu()` -> `menuVersion = Date.now()` -> `/menu_meta/version` + root doc | Per-item **LWW (`updatedAt`)** + Tombstone set (`deletedMenuIds`, `deletedMenuNames`) | Re-adding a previously deleted item strips its ID/name from tombstones; non-Admin devices strip `menu` from sync unless Cashier/Manager or temporary Admin-PIN unlock is active. |
| **Invoices / History** | Immediate `persistHistoryFirebase(order, { stockDeltas })` -> `/invoices/{invId}` + root `history` + `HISTORY_UPDATED` mesh | **Hierarchy**: `VOID` tombstone > `editVersion` > `updatedAt` | Permanent `VOID` cannot be un-voided by stale clients; Cashiers (`allowVoidAndEdit: false`, `canRestoreStock: false`) receive HTTP `403` on financial/VOID tampering (unless carrying a verified 5-min `elevateVoid` `allowVoidOnly` supervisor token) and cannot submit positive `stockDeltas`; server enforces non-empty items, verified `editedByRole`, and append-only `editHistory` across all edit paths while `_extractSafeWhatsappMetadata` permits safe non-financial phone backfill. |
| **KOTs (`kots`)** | `persistKots()` / `clearTable()` immediate sync (`<= 50`) + KDS updates | **Server-side LWW by `kot_id`** ([server/sync-service.js](file:///c:/Users/abhij/OneDrive/Desktop/Billnaw-cafe-posapp-main/server/sync-service.js)) | Terminal `SERVED`/`CANCELLED` beats stale active status; newest `updated_at`/`created_at` wins; capped at 50 entries; case-insensitive table matching in `clearTable()` & `getActiveKOTs()`. |
| **Same-Device Tabs** | `BroadcastChannel('billnaw_pos_mesh')` | Per-table delta merge + `_mergePeerOrderWhatsappMeta` | Scoped by `storeCode` + `canAccessStoreData()` + prototype-key filtering (`__proto__`, `constructor`, `prototype`). |
| **Offline & Quota 429 / Cost Opt** | Local-first write to IDB/localStorage + single-flight coalesced retry queue | Exponential backoff with per-store single-flight coalescing + ISO/session-safe `_subtractCommittedFromQueue()`; immediate flush on `online` event; server `?since=` conditional polling + subcollection no-op write guards (`staff/*`, `menu_meta/version`, `inventory_stock/levels`) | Server uses pluggable `getStoreCacheAdapter()` (Netlify Blobs `consistency: 'strong'` / Cloudflare KV-ready, 25s warm TTL + `_hasFullSnapshot` guard + pre-write LWW table merge) to answer unchanged `?since=` polls with `~110B` `notModified: true` (**0 Firestore reads**) + `Cache-Control: no-store`. On Firestore `429` `quotaFallback`, client sets `_cloudQuotaFallbackActive` to bypass stale Firestore SDK listeners and pull fresh Blobs state via REST. Client polls every `8s` active / `60s` with healthy listeners, **pauses completely when `document.hidden === true`** (15s resume debounce), and skips boot uploads when queue is empty. |

---

## 5. Security, Auth & RBAC Architecture

### 5.1 Canonical Role Permission Matrix ([src/core/rbac.js](file:///c:/Users/abhij/OneDrive/Desktop/Billnaw-cafe-posapp-main/src/core/rbac.js) & [js/staff.js](file:///c:/Users/abhij/OneDrive/Desktop/Billnaw-cafe-posapp-main/js/staff.js))

| Capability | Admin / Owner | Manager | Cashier | Floor Server | Kitchen Chef |
|---|:---:|:---:|:---:|:---:|:---:|
| Take Orders & View Tables | Yes | Yes | Yes | Yes | No |
| Dispatch / Print KOT & Mark `Ready for Billing` | Yes | Yes | Yes | Yes | No |
| Settle Bills (`#checkoutModal` / `confirmCheckout`) | Yes | Yes | Yes | **No (Strict Block)** | No |
| Apply Discounts | Yes | Yes | Override PIN | No | No |
| Edit / Void Settled Invoices | Yes | Yes | **No (403; VOID via 5-min `elevateVoid` Override PIN)** | No | No |
| Share Bill on WhatsApp & Backfill Missing Phone | Yes | Yes | Yes | No | No |
| Manage Menu & Categories | Yes | Yes | Yes | Admin-PIN Scoped | No |
| View Reports, Analytics & Expenses | Yes | Yes (Full Reports) | Today Shift Summary (Full via Override PIN) | No | No |
| Manage Staff, Devices & Store Settings | Yes | Printer / Updates / Logout | Printer / Updates / Logout | BLE KOT Printer / Updates / Logout | Printer / Updates / Logout |
| Kitchen Display System (KDS) Prep Updates | Yes | Yes (KDS Station) | No | No | Yes |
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
| Table status colors / badges / add-on logic | `js/pos.js` (`hasUnprintedAddonItems`, `getTableVisualState`, `addToCart`, `checkAndRolloverStaleTables`), `css/pos.css`, `css/responsive.css` -> `npm run build` | `test_amberoak_checkout_kot_lww_fixes.cjs`, `test_addon_item_notification_and_sync.cjs`, `test_fullscreen_table_view.cjs` |
| Cashier notifications (Bell / Toast) | `js/core.js` (`triggerBillingReadyAlert`, `triggerItemAddedAlert`, `isBillingAlertEligibleRole`), `js/shop-auth.js` (`clearAlertDedupeCaches`) | `test_billing_sound_and_back_nav.cjs`, `test_addon_item_notification_and_sync.cjs` |
| Checkout / Payment / WhatsApp Share | `js/pos.js` (`openCheckoutModal`, `confirmCheckout`, `shareOrderBillWhatsApp`), `index.html` (`#checkoutModal`, `#waBillPhoneModal`), `server/sync-service.js` | `test_whatsapp_bill_share_and_modal_stack.cjs`, `test_realtime_lww_multidevice_pos.cjs` |
| Reports Cards / Total Orders / Edit / Void | `js/dashboard.js` (`renderOrderHistoryCard`, `openEditOrderModal`, `addMenuItemToEditOrder`, `addCustomItemToEditOrder`, `saveEditedOrder`, `voidTransaction`), `server/inventory-service.js` (`adjustOrderInventoryDelta`), `css/modals.css`, `css/inventory.css` | `test_edit_bill_add_item_and_delta.cjs`, `test_report_total_orders_card_view.cjs`, `test_rush_hour_hardening_and_logo.cjs` |
| Culinary Inventory / Morning Prep / Recipes | `js/culinary_inventory.js`, `server/inventory-service.js`, `css/inventory.css`, `index.html` (`#invAddMaterialModal`, `#invDishPickerModal`, `#invSubRecipeModal`, `#invRecipeDetailModal`) | `test_culinary_inventory_ux_and_zero_load.cjs`, `test_p1_introspection_remediations.cjs` |
| Menu CRUD / 200+ Catalog / AI OCR | `js/menu.js`, `server/gemini-service.js`, `server/quota-service.js` | `test_realtime_lww_multidevice_pos.cjs`, `test_slow_device_browser_cdp.cjs` |
| Thermal Printing / KOT / Cloud Relay | `src/core/platform-bridge.js`, `js/pos.js` (`processCloudKotJob`, `populateKotPrintDom`, `computeKotDelta`, `markTableKotItemsPrinted`), `src/features/kot/kot.service.js` | `test_cashier_kot_print_relay_fix.cjs`, `test_single_printer_and_delta.cjs`, `test_logo_qr_and_kot_isolation.cjs` |
| Staff Roles / PIN / 24h Shift / Lockout | `src/core/rbac.js`, `js/staff.js`, `server/auth-service.js` | `test_p2_hardening_rbac_and_updates.cjs`, `test_p1_signed_staff_token_and_debug_hardening.cjs`, `test_multidevice_rbac_deltakot.cjs` |
| Cloud Cost & Cache-First Sync (`?since=`) | `server/sync-service.js`, `server/quota-service.js`, `js/core.js`, `service-worker.js` | `test_stage1_firestore_cost_optimization.cjs`, `test_comprehensive_data_sync_verification.cjs` |

---

## 8. Team Lead Risk Register (Known Non-Blocking Tech Debt)

These items are **non-blocking** for current production operation but are tracked for upcoming hardening sprints:

| Priority | Item | Location | Status & Notes |
|---|---|---|---|
| **P1** | Server-signed per-staff PIN JWTs & `JWT_SECRET` fail-closed | `server/auth-service.js`, `server.js`, `netlify/functions/api.js`, `js/staff.js`, `js/core.js`, `js/cloud-sync.js`, `js/shop-auth.js` | **RESOLVED (P2, `6783719`)** — `POST /api/auth/staff-token` mints 24h HS256 `staff_session` JWTs + 5-min `elevateVoid` tokens; both `JWT_SECRET` and `REQUIRE_SIGNED_STAFF_TOKEN` fail closed in production (Cloud Run `K_SERVICE` + Netlify). |
| **P1** | Non-dismissible security overlays & fail-closed subscriptions | `app.js`, `js/shop-auth.js`, `js/staff.js`, `server/subscription-service.js` | **RESOLVED (P1, `139eea2`)** — Backdrop click, Escape/Back, and Skip cannot bypass lock/revocation/PIN overlays; subscription service fails closed on Firestore `503`/`429`. |
| **P2** | Close operational modals on idle `lockTerminal()` | `js/staff.js` (`lockTerminal`) | **RESOLVED** — Hides open operational `.modal-overlay` elements while preserving auth & revocation overlays (`deviceRevokedOverlay`, `subscriptionRevokedOverlay`, etc.). |
| **P2** | `subscribeInvoicesCloudListener` WA metadata parity | `js/core.js` (`subscribeInvoicesCloudListener`) | **RESOLVED** — Routes real-time `/invoices` subcollection updates through `_mergePeerOrderWhatsappMeta()`. |
| **P3** | Strict Content Security Policy (CSP) header | `server.js`, `netlify.toml` | **OPEN (Non-Blocking)** — Add report-only then enforced CSP once inline `onclick` handlers are progressively migrated to delegated listeners. |
| **P3** | Minor edge-case polish | `js/dashboard.js` (`openEditOrderModal`), `js/pos.js` (`extractNormalizedPhone`) | **RESOLVED** — `openEditOrderModal` uses `String(o.id) === String(id)`, and `extractNormalizedPhone` ignores unprefixed 2-digit table/flat prefixes (`"Table 12 9876543210"` -> `919876543210`) while preserving `+CC` and `91` prefixes. |
| **P1** | Culinary Inventory serverless persistence gap | `server/inventory-service.js`, `js/culinary_inventory.js`, `js/pos.js` | **RESOLVED (P1, `139eea2`)** — Persisted to `/shops|cafes|clients/{code}/culinary/state` with CAS `updateTime` retries and offline `pos-deduct` queue (`0` Waiter reads). |
| **P1** | Inline base64 image leak vs upload wipe + missing R2 | `netlify/functions/api.js` (`L1672-L1757`), `js/core.js` (`sanitizeMenuItemForStorage`, `resizeAndCompressLogo`) | **MITIGATED (P1) / R2 IN PHASE 3** — P1 prevents silent Unsplash photo loss; Phase 3 moves dish/logo uploads to Cloudflare R2 (`*.r2.dev`) UUID WebP URLs. |
| **P2** | Hardcoded app version, "Clear Data" SW drift & Netlify credit burn | `package.json`, `scripts/sync-version.cjs`, `service-worker.js`, `js/sw-register.js`, `netlify.toml`, `js/settings.js` | **RESOLVED (P2, `6783719` → `19878d4`, `v4.5.4`/`3016`)** — Single-source `package.json` version -> static `/version.json` (`0` function calls), Network-First `index.html`, all 43 `/src/**/*.js` precached, silent boot migration + idle-only update banner, `netlify.toml` build-ignore, lazy `/api/ai/quota`. |
| **P2** | Live `firestore.rules` ISO-string `created_at` void check & `storage.rules` `/clients/*` + OR-bypass + R2 subcollection lockdown | `firestore.rules`, `database/firestore.rules`, `storage.rules`, `database/storage.rules` | **RESOLVED & DEPLOYED LIVE (`2026-12-30`)** — Released byte-identical R2 `firestore.rules` (locks `/private/*`, `/quota/*` writes, direct client writes on `devices`/`sessions`/`staffSessions`/`history`/`expenses`, Admin-only invoice void, `hasVerifiedEmail()` `shopEmail`+`isOwner`) and `storage.rules` (`/clients/{clientId}`, `_auth` blocked, `isReservedFolder()`, 6 forbidden fallback write blocks) to `abhi-pro-cafe-pos`. |
| **P0** | Cloud Run origin-proxy lockdown, presence `403` storm, `action: 'end'` RBAC, awaited OTP SMTP, & listener auth guard | `server.js`, `server/auth-service.js`, `server/sync-service.js`, `js/core.js`, `js/cloud-sync.js`, `js/firebase-init.js` | **RESOLVED & LIVE (`2026-12-30`, `v4.5.14` / `00017-4c7`)** — `ENFORCE_ORIGIN_PROXY_SECRET=true` (`Pages 200` / `Direct 403` / `Health 200`); `registerStaffSessionCloud` halts on `401`/`403`; `billnawFetch` guards `sentAuthToken`/`sentStaffToken`/pathname & stops heartbeats; `action: 'end'` verifies payload + Firestore doc owner; `sendOtpAsync` awaits dispatch (`12s` deadline, `502`/`5s` CAS); Firestore listeners wait for `window.auth.currentUser` & detach inside `try/catch` before `signOut`. |
| **P2** | Root-doc dual-write bandwidth & cost | `server/sync-service.js`, `js/core.js` | **PLANNED** — Keep short-term dual-write safety, then phase out root `tables`/`history` patching after active shops exceed `v4.5.4` (~35% fewer writes, ~80% smaller mobile snapshots). |
| **P2** | Cross-origin APK `/api/*` + SW `cors` cache (Chart.js `?v=3016` auto-synced) | `js/core.js` (`isSameOriginApiUrl`), `service-worker.js` (`L263`) | **OPEN (Phases 3–4)** — Chart.js `?v=3016` auto-synced by `scripts/sync-version.cjs`; `isSameOriginApiUrl()` + SW `cors` R2 caching remain for Phases 3–4. |
| **P2** | Monolithic client/server module sizes | `js/core.js`, `js/pos.js`, `index.html`, `netlify/functions/api.js` | **PLANNED (Incremental)** — Lazy-load heavy Admin scripts (`js/culinary_inventory.js`, `js/dashboard.js`, `js/marketing_inventory.js`) on Floor Server phones; gradually split `js/core.js` domains. |

---

## 9. Cloud Run, Cloudflare Pages + R2 Migration & Multi-App Hub Plan (`2026-12-02`)

Aligned architectural decisions recorded from the **4-Agent Audit + `/grill-me` review** (superseding the earlier Netlify-retention note):

### 9.1 Agreed Target Architecture (Zero-Rewrite Backend + \$0 Bandwidth Edge)
- **Web & PWA Hosting (`Cloudflare Pages` — `*.pages.dev`)**: Unlimited free static bandwidth + global edge caching controlled via root `_headers` (copied from `netlify.toml`, strict `no-store`/`no-cache` on `service-worker.js`, `sw.js`, `index.html`, `/src/*`) and clean `dist/` publish output (never expose `server/`, `database/`, or `netlify/`).
- **Backend API (`Google Cloud Run` running Express `server.js`) + CF Pages Function Proxy**: Rather than rewriting 3,898 lines of `netlify/functions/api.js` (`nodemailer` SMTP port 587, `@netlify/blobs`, `/tmp` `fs`, `@google/genai`, RS256/HS256 crypto) for Cloudflare Workers, run existing Express [server.js](file:///c:/Users/abhij/OneDrive/Desktop/Billnaw-cafe-posapp-main/server.js) directly on **Cloud Run** (under Firebase Blaze / GCP) with an explicit CORS allowlist, fronted by a thin Cloudflare Pages Function (`functions/api/[[path]].js`) so web browsers remain 100% same-origin (`/api/*`).
- **APK & Media Object Storage (`Cloudflare R2` — `*.r2.dev`)**: Dedicated public bucket (`\$0.00` egress up to 10 GB storage) for release APKs (`/apks/<app>/v<ver>.apk`), resized WebP dish photos (`/stores/{code}/menu/{uuid}.webp`), and shop logos uploaded strictly through authenticated magic-byte server validation (replacing inline base64 strings). Private invoices and reports stay strictly inside Firestore.
- **Firebase Blaze (`Auth, Firestore`)**: Existing production database `ai-studio-billnawcafepos-3ac17879-08c8-4e15-9a3d-a965f7d92fda` stays untouched. Note: neither Firebase Storage SDK nor FCM (`firebase-messaging`) is initialized in runtime JS today (alerts run on `onSnapshot` + Web Audio + `BroadcastChannel`).
- **Legacy Netlify Router (`301` + `/api/*` Bridge)**: Active shops currently run Chrome PWA only (no distributed APKs yet). Netlify executes an immediate off-peak **`301` redirect** on web navigations (`/* -> https://<project>.pages.dev/:splat`), keeping `/api/* -> https://<cloud-run-url>/api/:splat` (`200`, `force = true`) above the `301` so lingering cached SW tabs never downgrade `POST` to `GET`, with Netlify auto-builds locked at `0` credits. *(Shops complete a 1-time Email + OTP login on `*.pages.dev` because browser `localStorage`/IndexedDB are origin-bound; cloud Firestore data remains intact.)*
- **Multi-App Hub Isolation (`Phase 5`)**: Deploy each PWA as its own isolated Cloudflare Pages project (`*.pages.dev` prevents `CafePOS_DB`/`localStorage`/`sw.js` collisions) backed by its own **Named Firestore Database** per new app + `appId` JWT claim enforcement in `server/auth-service.js` and `firestore.rules`.

### 9.2 Estimated Monthly Costing Comparison (Cloud Run + CF Pages + R2 vs. Netlify)
*(Baseline per active shop: 5 devices, ~120 orders/day, ~550 API reqs/day with active `onSnapshot` + R2 media URLs removing base64 root-doc bloat.)*

| Scale Scenario | Previous Plan (`Netlify + Blaze`) | Target Plan (`Cloud Run + CF Pages + R2 + Blaze`) | Notes |
|---|---|---|---|
| **1–5 Shops** | **\$9.00/mo** *(Netlify Personal + \$0 Blaze)* | **~\$0–\$2/mo** total | Cloud Run free tier + \$0 Pages/R2/Blaze |
| **20 Shops** | **\$12.42–\$23.42/mo** | **~\$3.50–\$5.50/mo** total | Removes Netlify 1,000-credit ceiling |
| **50 Shops + 80 GB APKs** | **\$33.32+/mo** *(exceeds Pro 3,000-credit cap)* | **~\$8.50–\$18.50/mo** total | **\$0.00 R2 egress** for APKs & photos; drops to ~\$8.50/mo after root dual-write retirement |

### 9.3 5-Phase Gated Execution Order
1. **Phase 1 — Cloud Run + Cloudflare Pages + Firebase Domains**: Persist Culinary Inventory (`server/inventory-service.js`) to Firestore, add CORS + `dist/` build script + `_headers` + `functions/api/[[path]].js` proxy, add `<project>.pages.dev` to Firebase Authorized Domains & GCP API Key referrers.
2. **Phase 2 — Zero-Downtime Netlify `301` & Build Lock**: Update `netlify.toml` (`/api/* -> Cloud Run 200` above `/* -> 301`), lock Netlify continuous builds, verify off-peak shop Email+OTP cutover.
3. **Phase 3 — Cloudflare R2 (`*.r2.dev`) Media & APK Offload**: Add R2 CORS + S3 upload in `server.js`, eliminate base64 dish/logo leaks, fix `service-worker.js` (`cors` R2 image caching) & `chart.umd.min.js?v=3013`.
4. **Phase 4 — Capacitor Android (`webDir: "dist"`)**: Patch `isSameOriginApiUrl()` + `BILLNAW_API_ORIGIN` for `https://localhost`, install `@capacitor/*` + `npx cap add android`, add `*.pages.dev` to `allowNavigation`, ship signed release `.apk` to R2.
5. **Phase 5 — Multi-App Hub**: Launch catalog Hub on dedicated `*.pages.dev` origin pointing to R2 APKs (with SHA-256) and per-app isolated Pages projects + Named Firestore DBs + `appId` JWT claims.
