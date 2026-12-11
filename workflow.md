# Billnaw Cafe POS — Complete Operational Workflow & Multi-Device Playbook

> **Role Perspective**: Team Lead & Project Manager end-to-end operational review covering **Single-Device** and **Multi-Device (2–10 devices)** cafe workflows, every **Add / Edit / Delete / Sync** operation from **Login to Invoice**, all **Phone / Network / Printer conditions**, and release QA sign-off criteria.

---

## 1. End-to-End Lifecycle (Login to Settled Invoice)

```mermaid
flowchart TD
    L1["1. Shop Login / Sign Up\n(Email + Password or 6-Digit OTP)"] --> L2["2. Auto-Authorize Device\n(Passive registration in /devices/{id})"]
    L2 --> L3["3. Staff Profile Picker\n(Up to 10 Staff: Admin, Manager, Cashier, Floor Server, Chef)"]
    L3 --> L4{"First Login?"}
    L4 -->|"Yes"| L5["Verify 4-Digit Onboarding OTP\n-> Create Private Salted SHA-256 PIN"]
    L4 -->|"No"| L6["Enter 4-Digit Personal PIN\n(Starts 24-Hour Shift Session)"]
    L5 --> L7
    L6 --> L7["4. Role-Scoped Workspace Hydration\n(IndexedDB Instant Boot + Firestore Real-Time Listeners)"]

    L7 --> M1["5. Menu & Catalog Ready\n(Add / Edit / Delete / AI OCR Scan / Stock Sync)"]
    L7 --> O1["6. Select Table (POS Strip or Tables Page)\nAdd Items (Windowed 200+ Grid, Frozen Price Snapshot)"]
    O1 --> K1["7. Print / Save KOT\n(Delta-KOT -> BLE / USB / Cloud Relay + SYSTEM_DIALOG HTML / KDS)\nTable = Normal KOT"]
    K1 --> K2{"Add-On Item Taken?"}
    K2 -->|"Yes (+new dish or +qty)"| K3["Table Glows Yellow: ITEM ADDED\n(POS + Tables View + Cashier Toast, No Bell)\nClears BILL READY if set"]
    K3 -->|"Deducted back OR Add-On KOT Printed"| K1
    K3 -->|"Cashier checks out immediately"| C1
    K1 -->|"Floor Server taps Ready for Billing"| B1["Table Pulses Orange: BILL READY\n(Audio Bell + Toast on Cashier/Admin)"]
    B1 -->|"Add-On taken"| K3
    B1 --> C1

    C1["8. Checkout Modal (Cashier / Manager / Admin Only)\nCash Tender / Dynamic UPI QR / Card / Khata\nShows Unprinted Add-On Banner if applicable"] --> C2{"Customer Phone\nSelected or Entered?"}
    C2 -->|"No"| C3["Normal Silent Settlement\n(Table Cleared, Stock & Inventory Deducted, KOT=SERVED, Print)"]
    C2 -->|"Yes"| C4["Save customerPhone + Settle\n-> Auto-Open WhatsApp Bill (1-Tap Fallback if Blocked)\n-> Print Receipt"]
    C3 --> R1
    C4 --> R1["9. Reports & Total Orders Log\nClick Invoice # -> Tax Invoice Modal (On Top)\nWhatsApp Button -> Direct Send or Phone Prompt\nManager/Admin -> Edit (editVersion++) or Permanent VOID"]
```

---

## 2. Operating Modes: Single-Device vs. Multi-Device

### Mode A: Single-Device Cafe Workflow (1 Phone, Tablet, or Counter PC)
- **Typical Setup**: Owner or Counter Cashier runs everything from one device with 1 Bluetooth thermal printer (`Single Printer Mode` enabled in Settings -> `printer1` handles both Customer Tax Invoices and KOTs) or browser print / WhatsApp-only digital billing.
- **How It Flows**:
  1. Sign in with Shop Email/Password -> select Admin/Cashier profile -> unlock 24h PIN session.
  2. Punch items on Table 1..N (or Takeaway) -> optionally print KOT -> click Checkout -> select Cash/UPI/Card/Khata -> Print & optionally auto-share on WhatsApp if a phone number is selected/entered.
  3. **Zero-Network Resilience**: Works 100% offline via IndexedDB + Service Worker cache; bills generate monotonic IDs (`billnaw_last_bill_no`), queue locally, and auto-sync when connectivity returns.
  4. **Same-Device Multi-Tab**: If Admin opens Reports in Tab 2 while taking orders in Tab 1, `BroadcastChannel('billnaw_pos_mesh')` syncs tables and history instantaneously in memory.

### Mode B: Multi-Device Cafe Workflow (2 to 10 Concurrent Devices)
- **Typical Rush-Hour Topology**:
  - **Device 1 (Admin PC / Tablet)**: Store settings, menu pricing/AI OCR, staff management, reports, edits/voids, device audit.
  - **Device 2 (Counter Cashier Tablet/Phone + BLE Bill Printer)**: Table monitoring, Checkout settlement, Cash/UPI/Khata, Cloud KOT Print Relay receiver, WhatsApp bill sharing.
  - **Devices 3–8 (Floor Server Phones — including low-RAM 2 GB Android / iOS)**: Table order taking, add-on items, KOT printing (own BLE printer or Cloud Relay to Counter Cashier), marking `Ready for Billing`.
  - **Device 9–10 (Kitchen KDS Tablet / Chef Phone)**: Live KOT prep status (`PENDING` -> `PREPARING` -> `READY` -> `SERVED`).
- **Real-Time Sync Timings**:
  - **Table edits (`addToCart` / `modifyQty`)**: Debounced `350ms` client push -> Firestore `/tables/{tId}` (`onSnapshot` delivers to peers in ~200–800ms) + REST backup.
  - **KOT & Checkout settlement**: Immediate flush (`flushDebouncedTablePersist()`) before KOT print; `confirmCheckout()` cancels any pending pre-checkout debounce timer and sends one atomic `persistCheckoutPacket()` (reconciling `pendingBackendSyncByStore` + offline queue with `clearedSessionId` + monotonic `settledAtTs`) so pre-checkout occupied snapshots can never race against table clears; settled order writes immediately to `/invoices/{invId}` and root `history`.
  - **Background REST fallback poll**: `SYNC_ACTIVE_INTERVAL = 8s` when listeners aren't active and `SYNC_REALTIME_FALLBACK_INTERVAL = 60s` when Firestore live listeners are active and offline queue is empty; unchanged `?since=` polls return `~110B` `notModified: true` (**0 Firestore reads**), and polling **pauses completely when `document.hidden === true`** (15s resume debounce) — protecting battery, cellular data, and Firestore quota.

---

## 3. Complete CRUD & Data Mutation Matrix (Every Entity)

### 3.1 Login, Sessions, Staff & Devices

| Action | Allowed Roles | Local Effect | Backend & Multi-Device Sync | Edge Cases Handled |
|---|---|---|---|---|
| **Shop Signup / Login** | Owner / Staff (Store Credentials) | Sets `billnaw_auth_token`, auto-authorizes device (`AUTHORIZED`), hydrates from cloud | Registers `/devices/{deviceId}`, validates subscription (`ACTIVE`/`PAUSED`/`REVOKED`), discovers unmigrated custom-prefix shops (`PRO-*`, `SHOP_*`) via `findExistingStoreByOwnerEmailREST()` | Immutable `ownerEmail` prevents login poisoning; `api.js` fails closed (`503`) on transient lookup errors; stale cross-tenant responses dropped via `storeCode` check. |
| **Add Staff (max 10)** | Admin | Generates 4-digit `onboardingOtp`, saves to `staffList` | Syncs `/shops/{code}/staff/{id}` | Capped at `MAX_STAFF_PROFILES = 10`; role normalized to canonical 5 roles. |
| **Staff PIN Unlock / First Login** | Assigned Staff | Verifies 4-digit PIN (or onboarding OTP -> salted `billnaw_pin_v2` PIN), clears any stale prior staff token | `POST /api/auth/staff-token` uses masked Firestore read (`staff`/`profile`/`deletedStaffIds`), enforces `deletedStaffIds` tombstones, `8000ms` client timeout + 1 retry | Unverified boot default `staffList[0]` (`_isDefaultBootStaffFallback`) defers admin cloud writes & prompts PIN selector instead of firing `403` bursts. |
| **24h Shift Lock / Switch** | Any Staff | `start24hShiftMonitor()` locks after 86,400,000 ms; PIN unlock switches `currentStaff` | Updates session `lastActive` | Alert role checks, `/api/inventory/*`, `/api/ai/quota`, invoice & WhatsApp actions fail closed while `isTerminalLocked === true`. |
| **Delete Staff / Revoke Device** | Admin | Removes staff / marks device `REVOKED` | Deletes `/staff/{id}`, marks `/sessions` `REVOKED`, triggers `lockTerminalByRemote()` | Target device purges local tenant data (`clearAllTenantLocalData` + `clearAlertDedupeCaches`) and locks immediately. |

### 3.2 Menu & Category Management (200+ Dishes)

| Action | Allowed Roles | Local Effect | Backend & Multi-Device Sync | Edge Cases Handled |
|---|---|---|---|---|
| **Add Menu Item / AI OCR Bulk Import** | Admin, Manager, Cashier (or Floor Server w/ temporary Admin PIN) | Adds item with `updatedAt`, strips ID/name from `deletedMenuIds`/`deletedMenuNames`, bumps `menuVersion` | Syncs root `menu` + `/menu_meta/version` -> peers pull fresh catalog | Re-adding a previously deleted dish cleanly clears its tombstone; AI OCR enforces 15 scans/month quota (BYOK bypass). |
| **Edit Dish Price / Name / Stock** | Admin, Manager, Cashier | Updates item `updatedAt` & `menuVersion`; quick stock adjust uses null-safe item snapshot | Per-item LWW (`updatedAt`) reconciliation across devices | **Active Running Tables Protected**: Existing cart items freeze `price` / `rate` via `priceSnapshotAt`, so mid-order menu price hikes never silently change a seated guest's running bill. |
| **Delete Menu Item** | Admin, Manager, Cashier | Removes from `menuItems`, appends to `deletedMenuIds` & `deletedMenuNames`, bumps `menuVersion` | Tombstones broadcast to all peers so offline/stale devices cannot resurrect the deleted dish | Stock/menu edits from unauthorized roles are stripped by `dispatchBackendStoreSync` (no 401/403 retry queue poisoning). |

### 3.3 Table Orders, KOT, Add-On Glow & Ready for Billing

| Action | Allowed Roles | Visual State (POS & Tables Page) | Multi-Device Sync & Notifications | Edge Cases Handled |
|---|---|---|---|---|
| **Open Table (First Item)** | Admin, Manager, Cashier, Floor Server | `occupied` (amber timer, NOT `ITEM ADDED`) | Debounced `350ms` push to `/tables/{tId}` | Opening `Send to Kitchen` modal (`status='saved'`, `qtyKotPrinted=0`) does NOT falsely trigger `ITEM ADDED`. |
| **Print / Save Initial KOT** | Admin, Manager, Cashier, Floor Server | Normal `.kot` (blue/calm timer) | `markTableKotItemsPrinted()` sets `qtyKotPrinted` & `kotPrintedMap`; clears `addonAddedAt` | Strict KOT isolation: zero prices, GST, shop logo, or UPI QR on KOT; iOS/non-BLE phones use Cloud KOT Relay with rollback if cancelled. |
| **Add-On Item (+new dish or +qty after KOT)** | Admin, Manager, Cashier, Floor Server | **Glowing Yellow Border + `ITEM ADDED` badge** (desktop pulse; mobile `<=640px` crisp static glow) | Stamps `addonAddedAt`/`addonAddedBy`/`lastAddonItemName`; sends `ITEM_ADDED` over mesh & cloud -> **subtle Toast ONLY on Cashier/Admin/Manager** (8s dedupe, 90s freshness, NO bell sound) | If table was `BILL READY`, automatically clears `ready_for_billing` (`status='kot'`, clears `readyForBillingBy/Time`) and switches to `ITEM ADDED`. Boot hydration suppresses stale historical toasts. |
| **Deduct Add-On Back to Printed Qty** | Admin, Manager, Cashier, Floor Server | Reverts immediately to normal `.kot` | Clears `addonAddedAt/By/Item`, decrements add-on KOTs newest-first without inflating sibling items | Deleting a printed item down to 0 prunes it from `kotPrintedMap` across client & server so re-adding it later properly triggers `ITEM ADDED` + Delta-KOT. |
| **Print Add-On KOT** | Admin, Manager, Cashier, Floor Server | Reverts immediately to normal `.kot` | Prints ONLY delta (`qty - qtyKotPrinted`), updates `kotPrintedMap`, clears `addonAddedAt` | Prevents duplicate kitchen preparation of already-printed dishes. |
| **Mark `Ready for Billing`** | Floor Server (or Staff) | **Orange Pulsing `BILL READY`** | Fires **Audio Bell + Toast** on Cashier/Admin/Manager (`triggerBillingReadyAlert`) | Un-KOTed counter items marked `BILL READY` stay `BILL READY` (never falsely overridden by `ITEM ADDED`). |
| **Transfer / Clear Table / Day Rollover** | Cashier, Manager, Admin | Vacated table resets to `empty` (`VACANT`) | Stamps `clearedAt` + `clearedSessionId`, clears `items`, `tableSessionId`, `kotPrintedMap`, `addonAdded*`, `readyForBilling*`, cancels matching `billnaw_active_kots` (case-insensitive) & syncs via `persistKots()` into server-side LWW `kots` merge | Session-aware LWW (`clearedSessionId` + `clearedAt`) prevents lagging devices from resurrecting cleared/settled tables even under clock skew and blocks delayed prior-diner clears from wiping new KOTs; `checkAndRolloverStaleTables()` checks latest activity (`Math.max(savedTime, updatedAt)`) with a 4h prior-date idle floor so active midnight-crossing KOT tables never auto-clear. |

### 3.4 Checkout, Settlement, Printing, WhatsApp & Reports CRUD

| Action | Allowed Roles | Local Effect | Backend & Multi-Device Sync | Edge Cases Handled |
|---|---|---|---|---|
| **Open Checkout (`#checkoutModal`)** | Cashier, Manager, Admin (Floor Server routed to `Ready for Billing`) | Shows bill total, payment modes, cash tender, dynamic UPI QR, and **`#checkoutAddonNoticeBanner`** if unprinted add-ons exist | `syncTableUI()` **live-refreshes** `#checkoutTotal`, item count, add-on banner, and cash change preview if a remote server adds an item while modal is open | Cashier can settle both printed + unprinted add-ons immediately without being blocked. |
| **Settle Bill (`confirmCheckout`)** | Cashier, Manager, Admin | Generates monotonic `billNo` & `order.id`, deducts stock & culinary inventory, records Khata due if Khata, clears table (`clearedAt`), marks KDS KOTs `SERVED`, prints receipt | Immediate `persistHistoryFirebase(newOrder)` + `persistTables()` + `persistCustomersFirebase()` | **Conditional WhatsApp**: If NO phone selected/entered -> silent normal checkout. If phone selected/entered -> saves `customerPhone` & `customerId`, auto-opens `wa.me/{phone}` before `await sendEscPosToPrinter` (with `#waFallbackToastHost` 1-tap fallback if popup blocked). |
| **View Invoice Details (Reports / Total Orders)** | Admin, Manager (Full Reports); Cashier (Today Shift Summary; Full via Admin/Manager PIN) | Clicking underlined `#BillNo` or card opens `#billInvoiceModal` **ON TOP** (`z-index: 1000022 > 1000015`) | Reads live `orderHistory` (plus `loadOlderInvoicesFromCloud()` for >50 bills) | `Escape` & Back button dismiss modals strictly top-down (`#waBillPhoneModal` -> `#billInvoiceModal` -> `#ordersLogModal`). |
| **WhatsApp Share from Reports / Invoice** | Admin, Manager, Cashier | If phone exists -> opens `wa.me/{phone}` immediately; if walk-in -> opens `#waBillPhoneModal` (`Save & Send` or `Pick Contact`) | Persists `customerPhone`, `whatsappSharedAt`, `whatsappShareCount` to root `history` & `/invoices/{invId}` (`updateMask`) | **RBAC-Safe**: Server allows Cashier to backfill missing phone & share telemetry while keeping financial fields immutable and blocking stale phone overwrites or VOID bill sharing. |
| **Edit Settled Invoice** | Admin, Manager (Cashier blocked `403` on backend) | Searchable Menu Picker (200ms debounce, 25-item Load More) + `+ Custom Item` (strict price/qty validation) + 1-tap remove + live Subtotal/Discount/GST/Grand Total & delta preview; blocks 0-item saves (direct to Void); **Save Changes** or **Save & Print** (`reprintReceipt`) | Computes per-item net delta (`newQty - oldQty`), updates tracked Menu `stockDeltas` atomically (supervisor `canRestoreStock` guard), dispatches monotonic `POST /api/inventory/pos-adjust-delta` for mapped recipes (0 calls for 0-recipe shops; offline-queued in `billnaw_pending_pos_adjust_delta_queue`), and appends server-validated `editHistory` (`editVersion++`, verified `editedByRole`) | Custom items (`CUSTOM-*`) never touch catalog or recipe stock; legacy items resolve catalog IDs before diffing; duplicate/out-of-order edit versions deduplicated with `0` Firestore writes. |
| **Void Settled Invoice** | Admin, Manager (Cashier via signed 5-min `elevateVoid` Supervisor PIN override) | Marks `status: 'VOID'`, records `void_audit`, excludes from revenue KPIs | Permanent `VOID` tombstone synced with `updateMask` to `/invoices/{invId}` using least-privilege `allowVoidOnly` token (rolls back cleanly if offline/rejected) | Cannot be un-voided by lagging devices; financial fields stay immutable; refused on WhatsApp share. |
| **Add / Delete Expense & Khata Payment** | Admin, Manager (Khata payments: Cashier+) | Updates KPI net profit & customer/supplier balance | Synced via `dispatchBackendStoreSync` + IDB | Stored safely offline when network drops. |

---

## 4. Device, Network & Rush-Hour Condition Matrix

| Real-World Condition | What Happens in Billnaw POS | Built-In Safeguard |
|---|---|---|
| **Old 2 GB RAM Android Phone + 220+ Menu Items** | Menu, Edit Bill Picker & Culinary Inventory render smoothly without freezing or OOM crash | Windowed POS catalog (max 36 initial mobile cards), 25-item progressive Load More + 200ms debounced search + Lite No-Image Dish Picker on low-RAM/Slow-3G, in-place `+`/`-` DOM patching, `backdrop-filter: none`, static zero-repaint golden `ITEM ADDED` glow (`<=640px`). |
| **iPhone / iOS Safari Floor Server (No Web Bluetooth)** | Waiter takes order & taps Print KOT | Automatically detects missing BLE printer -> prompts **Cloud KOT Relay** -> queues KOT-only job to Counter Cashier's station (`processCloudKotJob()` validates `ServiceResult`, honors `singlePrinterMode`/`isPrinterReady`, prints via BLE/USB/Serial or `SYSTEM_DIALOG` HTML via `populateKotPrintDom` + `executeHtmlPrint('print-kot')`, and rolls back cleanly if cancelled). |
| **Sudden Cafe Wi-Fi Drop Mid-Checkout** | Cashier taps Pay & Print while offline | Bill settles locally immediately with monotonic bill #, toast confirms `"saved locally (Offline — will auto-sync)"`, table clears, and `online` listener flushes queue with backoff bypass on reconnect. |
| **Firestore Free/Blaze Quota Spike (`HTTP 429`)** | Cloud patch returns 429 during peak Friday night | Server caches 100% LWW state in Netlify Blobs / local persistent cache, keeps returning live data to all 10 devices, client flags `_cloudQuotaFallbackActive` to bypass stale Firestore SDK listeners and poll REST cache directly, and server flushes dirty fields on first `200` recovery. |
| **2 Staff Edit Same Table Simultaneously** | Server A adds Fries at `t=2000`; Server B has older `t=1500` snapshot | Server `mergeTableEntry()` applies LWW on `updatedAt`, unions `kotPrintedMap` max values, preserves earliest `priceSnapshotAt`, and prevents stale overwrites. |
| **Cashier Opens Checkout While Waiter Adds Item** | Remote `ITEM ADDED` arrives while `#checkoutModal` is open | `syncTableUI()` updates `#checkoutTotal`, `#checkoutTotalItems`, `#checkoutAddonNoticeBanner`, and Cash change preview live in real time. |
| **New App Version Deployed During Dinner Rush** | Service Worker installs updated assets (`v4.5.4` / `3016`, static `/version.json` + Network-First `index.html`) | `js/sw-register.js` detects open modals, PIN/auth overlays, focused inputs, or in-flight sync and **defers reload** until idle, running silent boot cache/schema migration so devices **never** need manual "Clear Data" while keeping shop login & `<24h` shift intact. |
| **Locked / Revoked Terminal Bypass Attempt** | Staff presses `Escape`, browser Back, backdrop click, or onboarding Skip on security overlay | P1 (`139eea2`) makes `#terminalLockOverlay`, `#loginOverlay`, `#staffProfileSelector`, `#deviceRevokedOverlay`, `#subscriptionRevokedOverlay`, and `#firstLoginPinModal` strictly non-dismissible; subscription checks fail closed on `503`/`429`. |
| **Offline Checkout & Settled-Bill Edit Culinary Sync** | Cashier settles orders or Manager edits a settled bill while cafe Wi-Fi is down | Orders settle locally immediately; offline POS deductions queue in `billnaw_pending_pos_deduct_queue` and flush up to 50 orders in **1 single `/api/inventory/pos-deduct-batch` call & 1 Firestore write** on reconnect, while offline bill edits queue in store-scoped `billnaw_pending_pos_adjust_delta_queue` and flush in ascending `editVersion` order. Shops with `0` recipes (`culinaryEnabled: false`) make **0 calls & 0 writes**. |
| **Browser Popup Blocker Blocks Checkout WhatsApp** | `window.open(waUrl, '_blank')` returns `null` | Renders a persistent `#waFallbackToastHost` 1-tap green button (`Tap to open WhatsApp for Bill #XXXX`) isolated from `showToast()` clears for 12s. |
| **Staff Fired / Phone Lost Mid-Shift** | Admin clicks Delete Staff or Revoke Device | Target device receives real-time snapshot -> `lockTerminalByRemote()` / `handleDeviceRevocation()` wipes local tenant data & locks screen immediately. |

---

## 5. Team Lead & PM Release Verification Checklist

Run these checks before committing to `main` or deploying to existing customer cafes:

1. **Full Automated Suite + Build & Syntax Integrity**:
   ```powershell
   npm test
   npm run test:refactor
   node --check server.js
   node --check server/sync-service.js
   node --check js/core.js
   node --check js/pos.js
   node --check js/dashboard.js
   node --check js/shop-auth.js
   ```
2. **Core Feature, Cost Optimization & Security Regression Suites**:
   ```powershell
   node scratch/test_amberoak_checkout_kot_lww_fixes.cjs
   node scratch/test_pre_p3_log_audit_fixes.cjs
   node scratch/test_edit_bill_add_item_and_delta.cjs
   node scratch/test_culinary_inventory_ux_and_zero_load.cjs
   node scratch/test_p2_hardening_rbac_and_updates.cjs
   node scratch/test_cashier_kot_print_relay_fix.cjs
   node scratch/test_p1_introspection_remediations.cjs
   node scratch/test_phase1_2_multidevice_sync.cjs
   node scratch/test_prod_fixes_1_2_3_5.cjs
   node scratch/test_fix4_legacy_otp_discovery.cjs
   node scratch/test_stage1_firestore_cost_optimization.cjs
   node scratch/test_p1_signed_staff_token_and_debug_hardening.cjs
   node scratch/test_addon_item_notification_and_sync.cjs
   node scratch/test_whatsapp_bill_share_and_modal_stack.cjs
   node scratch/test_report_total_orders_card_view.cjs
   node scratch/test_realtime_lww_multidevice_pos.cjs
   node scratch/test_rush_hour_hardening_and_logo.cjs
   node scratch/test_single_printer_and_delta.cjs
   node scratch/test_fullscreen_table_view.cjs
   node scratch/test_billing_sound_and_back_nav.cjs
   node scratch/test_ui_ux_production_refactor.cjs
   ```
3. **Invariants & Rules Parity**:
   - Confirm **exactly 26** `.modal-close-btn` SVGs and **0** raw button emojis in `index.html`.
   - Confirm balanced `{` / `}` braces in `style.css`.
   - Confirm byte-for-byte parity (and live Firebase deployment): `cmd /c fc /b firestore.rules database\firestore.rules`, `cmd /c fc /b storage.rules database\storage.rules`, and `cmd /c fc /b service-worker.js public\sw.js`.
4. **Live Browser & Multi-Device Smoke Check**:
   - Test on both desktop (`1280x820`) and mobile (`390x844`, Slow 3G + 4x CPU throttle via `scratch/test_slow_device_browser_cdp.cjs`).
   - Verify 2-device flow: Floor Server adds item after KOT -> Cashier sees yellow `ITEM ADDED` + toast -> Cashier settles with/without phone -> Invoice opens on top in Total Orders Log -> WhatsApp button sends cleanly.
5. **Cloud Run + Cloudflare Pages / R2 Cutover Gates (Migration Rollout)**:
   - Confirm `GET /api/health` (`200`) on Cloud Run and `GET /api/version` (`200`) via Cloudflare Pages proxy `functions/api/[[path]].js`, plus `Cache-Control: no-cache, no-store, must-revalidate` on `/service-worker.js`.
   - Confirm `netlify.toml` keeps `/api/* -> Cloud Run 200` above `/* -> 301` (`*.pages.dev`) so cached Netlify PWA tabs never drop `POST` bodies, and Netlify continuous builds are locked at `0` credits.
   - Verify R2 UUID dish/logo uploads persist across reload without inline base64 growth in Firestore `/shops/{code}`, and test Capacitor `https://localhost` (`webDir: "dist"`) auth/sync headers cleanly before APK release.
