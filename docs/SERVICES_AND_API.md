# BILLNAW CAFE POS — SERVICES & API SPECIFICATION

> Service Contract Standard: `{ data, error, offlineQueued }` | Platform: Express (`server.js`) + Netlify Functions + Firestore | Version: `v4.5.2` (`139eea2`)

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
*Decoupled hardware abstraction for thermal receipt and KOT printing.*

```javascript
/**
 * Prints ESC/POS thermal receipt. Fails gracefully without throwing unhandled exceptions.
 * @param {InvoiceDocument} invoice
 * @param {PrinterConfig} config - 58mm or 80mm
 * @returns {Promise<ServiceResult<{ printed: boolean }>>}
 */
async function printInvoice(invoice, config) { ... }

/**
 * Prints Kitchen Order Ticket to kitchen thermal printer.
 * @param {KotDocument} kot
 * @returns {Promise<ServiceResult<{ printed: boolean }>>}
 */
async function printKotTicket(kot) { ... }
```

---

## 3. PRODUCTION & TARGET MIGRATION BACKEND API (`server.js` on Cloud Run + Cloudflare Pages Proxy / Legacy Netlify Functions)

Production currently runs the shared REST surface across Express (`server.js`) and Netlify Functions (`netlify/functions/api.js`) backed by modular services in `server/`. Under the approved **Cloud Run + Cloudflare Pages + R2** migration plan, Express (`server.js`) deploys directly to Google Cloud Run fronted by a same-origin Cloudflare Pages Function (`functions/api/[[path]].js`), while Netlify proxies `/api/* -> Cloud Run 200` above a web `301 -> *.pages.dev`:

| Endpoint | Service Module | Request / Query | Purpose & Production / Migration Behavior (`v4.5.2`) |
|---|---|---|---|
| `GET /version.json` *(P2)* / `GET /api/version` | Static build artifact / `server.js` | None | Priority 2 moves version checks to a build-generated static `/version.json` (`package.json` single source, `0` Netlify function invocations) while keeping `/api/version` as a lightweight fallback. |
| `POST /api/auth/send-otp` | `server/auth-service.js` | `{ email, purpose }` | Generates 6-digit OTP and dispatches email via Gmail SMTP (`SMTP_USER`, `SMTP_PASS`) or `RESEND_API_KEY` (P2) with explicit timeouts. |
| `POST /api/auth/verify-otp` | `server/auth-service.js` | `{ email, otp }` | Constant-time OTP verification; discovers legacy shops via `clients/_auth/users`, `shops`/`cafes` owner queries (`findExistingStoreByOwnerEmailREST`), and `SHOP_<LOCALPART>` candidates; issues owner/terminal credentials. |
| `POST /api/auth/staff-token` | `server/auth-service.js` | `{ storeCode, staffId, pin, deviceId }` | Verifies salted SHA-256 PIN against `staff/{id}` using masked Firestore read (zero heavy menu/history pull); issues signed HS256 `staff_session` JWT + enforces `24h` shift lock (`staffSessions/{id}`). Priority 2 enforces fail-closed `JWT_SECRET` & `REQUIRE_SIGNED_STAFF_TOKEN` in production. |
| `GET /api/auth/firebase-token` | `server/auth-service.js` | Bearer terminal token | Mints RS256 Firebase Custom Token scoped to `storeCode` / `cafe_id` (plus planned `appId` claim for Multi-App Hub) for direct Firestore `onSnapshot` listeners. |
| `GET /api/sync/store-data` | `server/sync-service.js` | `?storeCode=...&since=<ts>` | Delta-aware pull returning `tables`, `invoices`, `reports`, `inventory_stock`, `menu`, and config; returns `403` with explicit `reason` (`device_revoked`, `store_not_found`, `device_mismatch`) for immediate eviction instead of retry loops. |
| `POST /api/sync/store-data` | `server/sync-service.js` | Store sync payload | Batched cloud push across subcollections and root metadata (phasing out root `tables`/`history` arrays after `v4.5.2` adoption). |
| `GET/POST /api/sync/invoices` & `/api/sync/reports` | `server/sync-service.js` | Date / delta query | Subcollection ledger and daily Z-report sync (`reports/{date}`). |
| `GET/POST /api/inventory/*` | `server/inventory-service.js` | Culinary materials, recipes, POs, `pos-deduct` | **Persisted in P1 (`139eea2`):** Tenant-scoped Firestore `/shops|cafes|clients/{code}/culinary/state` via `executeTenantInventoryRead()` and CAS (`updateTime`) `executeTenantInventoryMutation()`, with offline-queued `/api/inventory/pos-deduct` flushes on reconnect (Admin/Manager lazy-loaded; `0` Waiter reads). |
| `POST /api/food-images/upload` & `/save` | `server.js` + R2 S3 SDK | `{ dishId, base64Data, mimeType }` | P1 prevents silent Unsplash photo loss on reload; **Phase 3** uploads validated JPEG/PNG/WebP to Cloudflare R2 (`stores/{code}/menu/{uuid}.{ext}`) and returns permanent `*.r2.dev` URLs. |
| `POST /api/ai/*` & `GET /api/ai/quota` | `server/quota-service.js` | `{ storeCode, image, prompt }` | Gemini Vision OCR menu extraction with Firestore `quota/menu_scans` enforcement, `/tmp` fallback, bounded 500-entry TTL cache, and customer BYOK key support. Priority 2 lazy-loads `/api/ai/quota` only on Menu/Settings tabs to save Netlify function credits. |
| `GET/POST /api/subscription/*` | `server/subscription-service.js` | `{ storeCode }` | **Fail-closed in P1 (`139eea2`):** Plan/entitlement checks return explicit error on Firestore `503`/`429` instead of defaulting to `ACTIVE`; backed by Firestore + `/tmp` disk fallback + bounded 500-entry TTL memory cache. |

> **Capacitor APK Client Note (`isSameOriginApiUrl`):** In `js/core.js:112`, `billnawFetch()` only injects auth/tenant/staff headers when requests match `window.location.origin`. Phase 4 patches `isSameOriginApiUrl` + `BILLNAW_API_ORIGIN` alongside explicit CORS allowlisting in `server.js` before shipping bundled `https://localhost` Android APKs.
