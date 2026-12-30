# BILLNAW CAFE POS — SERVICES & API SPECIFICATION

> Service Contract Standard: `{ data, error, offlineQueued }` | Platform: Express (`server.js` on Cloud Run `billnaw-pos-api-00017-4c7`, `ENFORCE_ORIGIN_PROXY_SECRET=true`) + Cloudflare Pages Proxy (`functions/api/[[path]].js`) + Firestore (R2 Rules Live) | Version: `v4.5.14` (`ASSET_VER = '3026'`, live on `main` @ `dde885e`)

---

## 1. STANDARDIZED SERVICE RETURN CONTRACT

Every service method across the application returns a uniform promise resolving to `ServiceResult<T>`:

```typescript
interface ServiceResult<T> {
  data: T | null;
  error: {
    code: string;       // e.g. "AUTH_INVALID_PIN", "INSUFFICIENT_STOCK", "NETWORK_OFFLINE"
    message: string;    // Human-readable message suitable for toast notification
    details?: any;
  } | null;
  offlineQueued: boolean;// True if committed locally to Firestore cache/queue while offline
}
```

---

## 2. FEATURE SERVICES SPECIFICATION

### 2.1. Billing Service (`src/features/billing/billing.service.js`)
*Orchestrates atomic settlement of bills.*

```javascript
/**
 * Executes atomic bill settlement.
 * Bundles in a single Firestore writeBatch:
 * 1. Create Invoice (/cafes/{cafe_id}/invoices/{invoice_id})
 * 2. Deduct ingredient inventory for all recipe-linked items
 * 3. Update customer total visits & Khata credit debt balance
 * 4. Reset table status to AVAILABLE and clear active_cart
 * 
 * @param {InvoicePayload} billData - Must contain integer paise amounts
 * @returns {Promise<ServiceResult<InvoiceDocument>>}
 */
async function settleBill(billData) { ... }

/**
 * Marks an existing invoice as VOID. Never physically deletes the document.
 * 
 * @param {string} invoiceId
 * @param {string} voidReason
 * @param {StaffMember} authorizedStaff - Must have can_void_invoice permission
 * @returns {Promise<ServiceResult<InvoiceDocument>>}
 */
async function voidBill(invoiceId, voidReason, authorizedStaff) { ... }
```

### 2.2. Table Service (`src/features/tables/tables.service.js`)
*Manages real-time floor occupancy and cart staging.*

```javascript
/**
 * Subscribes to real-time table updates for the active cafe.
 * @param {string} cafeId
 * @param {Function} onUpdate - Receives TableDocument[]
 * @returns {UnsubscribeFunction}
 */
function subscribeToTables(cafeId, onUpdate) { ... }

/**
 * Updates active cart items for a specific table without overwriting other tables.
 * @param {string} tableId
 * @param {CartItem[]} items
 * @returns {Promise<ServiceResult<TableDocument>>}
 */
async function updateTableCart(tableId, items) { ... }

/**
 * Transitions table state: AVAILABLE -> OCCUPIED_DRAFT -> KOT_SENT -> SERVED -> BILLED -> PAID_CLOSED.
 * @param {string} tableId
 * @param {TableStatus} newStatus
 * @returns {Promise<ServiceResult<void>>}
 */
async function setTableStatus(tableId, newStatus) { ... }
```

### 2.3. KOT Service (`src/features/kot/kot.service.js`)
*Manages kitchen order tickets and modification audits.*

```javascript
/**
 * Dispatches items to the kitchen, generates a KOT ticket, and updates table status to KOT_SENT.
 * @param {string} tableId
 * @param {CartItem[]} newItems - Only items not yet sent to KOT
 * @returns {Promise<ServiceResult<KotDocument>>}
 */
async function dispatchKot(tableId, newItems) { ... }

/**
 * Cancels a KOT ticket with an audit reason.
 * @param {string} kotId
 * @param {string} reason
 * @param {string} staffId
 * @returns {Promise<ServiceResult<void>>}
 */
async function cancelKot(kotId, reason, staffId) { ... }
```

### 2.4. Inventory & Commissary Service (`src/features/inventory/inventory.service.js`)
*Handles stock deductions, batch recipes, and food cost simulations.*

```javascript
/**
 * Deducts raw materials for sold items based on their recipe ingredient ratios.
 * Runs atomically inside the billing writeBatch.
 * @param {WriteBatch} batch
 * @param {InvoiceItem[]} items
 * @returns {void}
 */
function appendStockDeductionsToBatch(batch, items) { ... }

/**
 * Prepares a sub-recipe commissary batch (e.g., 20L Makhani Gravy), deducting raw ingredients
 * and crediting sub-recipe stock.
 * @param {BatchRecipePayload} batchData
 * @returns {Promise<ServiceResult<BatchResult>>}
 */
async function executeBatchPreparation(batchData) { ... }
```

### 2.5. Customer & Khata Service (`src/features/customers/customers.service.js`)
*Tracks customer visit metrics, loyalty tiers, and debt ledgers.*

```javascript
/**
 * Records a partial or full payment against customer's outstanding Khata debt.
 * @param {string} customerId
 * @param {number} paymentAmountPaise - Integer paise
 * @param {string} paymentMode - CASH, UPI
 * @returns {Promise<ServiceResult<KhataTransaction>>}
 */
async function recordKhataPayment(customerId, paymentAmountPaise, paymentMode) { ... }
```

### 2.6. Platform Hardware & Printer Service (`src/core/platform-bridge.js`)
*Decoupled hardware abstraction for thermal receipt and KOT printing (single shared ESM singleton imported unversioned in `index.html`). All async methods return `ServiceResult<T>` (`{ data, error, offlineQueued }`, **no `.success` property** — callers check `!res.error && res.success !== false && res.data?.printed === true`).*

```javascript
/**
 * Dispatches ESC/POS bytes to a configured slot ('printer1' | 'printer2' | 'SYSTEM_DIALOG').
 * Pass { skipBrowserFallback: true } for hardware slots so disconnected BLE/USB fails loudly.
 * Returns { data: { printed: true, method, slot }, error: null } on success; when method === 'BROWSER_DIALOG',
 * callers populate #print-kot (populateKotPrintDom) or #print-receipt and invoke executeHtmlPrint().
 */
async function dispatchToPrinterSlot(printerSlot, bytes, dispatchOpts) { ... }

/** Routes RECEIPT vs KOT jobs honoring singlePrinterMode, isPrinterReady(), and printer2 -> printer1 fallback. */
async function routePrintJob(jobPayload, options) { ... }

/** Cloud KOT Relay (strictly jobType === 'KOT'; billing keys rejected at producer, consumer, and firestore.rules). */
async function enqueueCloudKotPrintJob(jobPayload, options) { ... }
async function claimPrintJob(db, shopId, jobId, workerDeviceId, options) { ... }
async function completePrintJob(db, shopId, jobId, success, error, options) { ... }
```

---

## 3. PRODUCTION & TARGET MIGRATION BACKEND API (`server.js` on Cloud Run + Cloudflare Pages Proxy / Legacy Netlify Functions)

Production currently runs the shared REST surface across Express (`server.js`) and Netlify Functions (`netlify/functions/api.js`) backed by modular services in `server/`. Under the approved **Cloud Run + Cloudflare Pages + R2** migration plan, Express (`server.js`) deploys directly to Google Cloud Run fronted by a same-origin Cloudflare Pages Function (`functions/api/[[path]].js`), while Netlify proxies `/api/* -> Cloud Run 200` above a web `301 -> *.pages.dev`:

| Endpoint | Service Module | Request / Query | Purpose & Production Behavior (`v4.5.14`) |
|---|---|---|---|
| `GET /version.json` / `GET /api/version` / `GET /api/health` | Static build artifact / `server.js` | None | Static `/version.json` (`package.json` single source via `scripts/sync-version.cjs`, `0` serverless invocations, `no-store`); `/api/health` stays open (`no-store`) while all other direct `*.run.app/api/*` requests without `x-proxy-secret` return `403`. |
| `POST /api/auth/send-otp` | `server/auth-service.js` | `{ email, purpose }` | Generates 6-digit CSPRNG OTP, persists CAS record in `clients/_auth/otp`, and **awaits** dispatch via `RESEND_API_KEY` or Gmail SMTP (`12s` overall wall-clock cap, `transporter.close()` in `finally`). Returns HTTP `502` (no `otpTicket`/`devOtp`) + CAS-guarded `5s` retry cooldown on live delivery failure. |
| `POST /api/auth/verify-otp` | `server/auth-service.js` | `{ email, otp }` | Constant-time OTP verification (3-attempt locked tombstone, purpose/generation binding); discovers legacy shops via `clients/_auth/users`, `shops`/`cafes` owner queries (`findExistingStoreByOwnerEmailREST`), and `SHOP_<LOCALPART>` candidates; issues `90d` Shop JWT (`21d` sliding refresh, `1y` `auth_time` cap). |
| `POST /api/devices/sync` | `server/sync-service.js` | `{ storeCode, action, device }` | Admin SDK device registration/pairing parity route (`register`, `pair_request`, `heartbeat`; `approve_pair`/`revoke`/`resume` require `manage_devices`). |
| `POST /api/sessions/sync` | `server/sync-service.js` | `{ storeCode, action, session }` | Admin SDK session upsert/heartbeat/end/remote_lock. Non-admin `action: 'end'` enforces payload + existing Firestore doc `staffId` ownership (fails closed `503` on GET/JSON error, `403` on ownerless/`isMaster`/mismatch, strips extra fields); `remote_lock` requires `manage_staff`. |
| `POST /api/staff-sessions/presence` | `server/sync-service.js` | `{ storeCode, action, staffId, status }` | Admin SDK staff presence (`online`, `away`, `offline`, `heartbeat`); rejects non-admin cross-staff spoofing & `REVOKED` status (`403`). Client halts retry/heartbeat/visibility listeners immediately on `401`/`403`. |
| `POST /api/invoices/void` | `server/sync-service.js` | `{ storeCode, invoiceId, voidReason }` | Admin SDK invoice void (`void_invoice` or 5-min `elevateVoid` supervisor token, 30-day edit window, audit fields required). |
| `POST /api/auth/staff-token` | `server/auth-service.js` | `{ storeCode, staffId, pin, elevateVoid?, elevateMenu? }` | Verifies salted SHA-256 PIN against `staff/{id}` using masked Firestore read; enforces fail-closed `JWT_SECRET` & `REQUIRE_SIGNED_STAFF_TOKEN` in production; mints 24h signed HS256 `staff_session` JWTs plus non-refreshable 5-min `elevateVoid` (`allowVoidOnly`) supervisor tokens. |
| `GET /api/auth/firebase-token` | `server/auth-service.js` | Bearer terminal token | Mints RS256 Firebase Custom Token scoped to `storeCode` / `cafe_id` (plus planned `appId` claim for Multi-App Hub) for direct Firestore `onSnapshot` listeners. |
| `GET /api/sync/store-data` | `server/sync-service.js` | `?storeCode=...&since=<ts>` | Delta-aware pull returning `tables`, `invoices`, `reports`, `inventory_stock`, `menu`, `kots`, and config; returns `~110B` `notModified: true` (`0` Firestore reads) when unchanged and `403` with explicit `reason` (`device_revoked`, `store_not_found`, `device_mismatch`) for immediate eviction. |
| `POST /api/sync/store-data` | `server/sync-service.js` | Store sync payload | Batched cloud push across subcollections and root metadata with session-aware LWW merges for `tables` (`tableSessionId` / `clearedSessionId`, 10-min forward-skew new-KOT allowance, Blobs pre-write LWW merge, cold-container `/tables/{tId}` fallback), subcollection no-op write guards (`staff/*`, `menu_meta/version`, `inventory_stock/levels`), `history` (`allowVoidOnly` immutability, server-validated append-only `editHistory`, verified `editedByRole`, 0-item edit rejection), `stockDeltas` (`canRestoreStock` supervisor guard blocking Cashier stock inflation), `khata`, and `kots` (`SERVED`/`CANCELLED` terminal priority, capped at 50); phasing out root `tables`/`history` arrays after `v4.5.5+`. |
| `GET/POST /api/sync/invoices` & `/api/sync/reports` | `server/sync-service.js` | Date / delta query | Subcollection ledger and daily Z-report sync (`reports/{date}`); Manager receives Full Reports & Z-Reports, Cashier receives Today Shift Summary. |
| `GET /api/inventory/snapshot` | `server/inventory-service.js` | `If-None-Match` / `?sinceVersion=` | Single bundled 8-in-1 Culinary Inventory fetch (`materials`, `subRecipes`, `recipes`, `costing`, `wastage`, `transfers`, `purchaseOrders`, `forecast`, `culinary_version`, `has_culinary_data`, `has_recipes`) with tenant-scoped `ETag` / HTTP `304`, `Cache-Control: no-store`, and `manage_inventory` RBAC (`0` calls for opted-out/0-recipe shops). |
| `POST/PUT/DELETE /api/inventory/raw-materials`, `/sub-recipes`, `/recipes/:id` | `server/inventory-service.js` | Material / Morning Prep / Recipe payloads | Full CRUD for Raw Materials (`PUT`/`DELETE` with `409` dependency guard & `?force=true`), Morning Prep sub-recipes (`POST` with optional `produceNow=true`, `PUT`, `DELETE` with `409` guard), and Dish Recipe unlink (`DELETE /api/inventory/recipes/:id`); bumps `culinaryVersion` on every mutation via CAS (`updateTime`). |
| `POST /api/inventory/pos-deduct` & `/pos-deduct-batch` | `server/inventory-service.js` | `{ order }` or `{ orders: [...] }` (max 50) | Strict recipe-only POS stock deduction (`0` Firestore writes & instant `skipped: true` when shop has `0` recipes); `/pos-deduct-batch` flushes up to 50 offline-queued rush-hour orders in **1 API call & 1 Firestore write** with per-order idempotency. |
| `POST /api/inventory/pos-adjust-delta` | `server/inventory-service.js` | `{ orderId, editVersion, deltas }` | Settled-bill edit net stock delta (`manage_inventory` RBAC only; `403` Cashier). Enforces per-order monotonic `orderEditVersions` idempotency, coalesces duplicate recipe/component deltas before clamping at `0`, skips `isCustom` / `CUSTOM-*` items, and does `0` Firestore writes for 0-recipe shops. |
| `POST /api/food-images/upload` & `/save` | `server.js` + R2 S3 SDK | `{ dishId, base64Data, mimeType }` | Prevents silent Unsplash photo loss on reload; **Priority 4** uploads validated JPEG/PNG/WebP to Cloudflare R2 (`stores/{code}/menu/{uuid}.{ext}`) and returns permanent `*.r2.dev` URLs. |
| `POST /api/ai/*` & `GET /api/ai/quota` | `server/quota-service.js` | `{ storeCode, image, prompt }` | Gemini Vision OCR menu extraction with Firestore `quota/menu_scans` enforcement, `/tmp` fallback, bounded 500-entry TTL cache, and customer BYOK key support; `/api/ai/quota` is lazy-loaded with a 5-min throttle on Menu/Settings tabs. |
| `GET/POST /api/subscription/*` | `server/subscription-service.js` | `{ storeCode }` | Fail-closed plan/entitlement checks returning explicit error on Firestore `503`/`429` instead of defaulting to `ACTIVE`; backed by Firestore + `/tmp` disk fallback + bounded 500-entry TTL memory cache. |
| `POST /api/print/network` | `server.js` | `{ host, port, bytes }` | LAN TCP 9100 thermal printer proxy with SSRF loopback/private validation; cloud-gated (`501`) unless `ENABLE_LAN_PRINTER_PROXY=true` on local PC Express installs. |

> **Capacitor APK Client Note (`isSameOriginApiUrl`):** In `js/core.js:112`, `billnawFetch()` only injects auth/tenant/staff headers when requests match `window.location.origin`. Phase 4 patches `isSameOriginApiUrl` + `BILLNAW_API_ORIGIN` alongside explicit CORS allowlisting in `server.js` before shipping bundled `https://localhost` Android APKs.
