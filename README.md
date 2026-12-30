# Billnaw Cafe POS & Culinary Operations Manual

This document provides a technical and operational overview of **Billnaw Cafe POS**, featuring a 6-hub navigation system (POS, Tables, Menu, Reports, Customers/Khata, Culinary Inventory & Settings), offline-first PWA support (`v4.5.14` / `ASSET_VER = '3026'` live on `main` @ `dde885e` via **Cloudflare Pages** `https://billnawpos.pages.dev` + **Google Cloud Run** `billnaw-pos-api-00017-4c7` in `asia-southeast1` with **`ENFORCE_ORIGIN_PROXY_SECRET=true`** origin-proxy lockdown and live R2 Firestore/Storage rules), real-time Cloud Firestore synchronization, 5-role multi-staff RBAC, AI menu scanning, and multi-device staff workflows.

> For deep technical blueprints and current costing/architecture decisions, see [architecture.md](architecture.md), [workflow.md](workflow.md), [memory.md](memory.md), and [docs/ROADMAP.md](docs/ROADMAP.md).

---

## 1. Six-Hub Core Architecture

The user interface is structured around 6 operational hubs (with secondary hubs grouped cleanly under **More** on mobile):

```
┌───────────────────────────────────────────────────────────────────────────────────────────┐
│                                 BILLNAW CAFE POS SHELL                                    │
├──────────────┬──────────────┬──────────────┬──────────────┬──────────────┬────────────────┤
│ 🛒 POS       │ 🪑 TABLES    │ 🍽️ MENU      │ 📊 REPORTS   │ 👥 CRM/KHATA │ 📦 CULINARY /  │
│ (Home/Cart)  │ (Floor/KOT)  │ & AI OCR     │ & Z-Report   │ & Loyalty    │ ⚙️ SETTINGS    │
└──────────────┴──────────────┴──────────────┴──────────────┴──────────────┴────────────────┘
```

1. **📊 Dashboard & Analytics (`#dashboard`)**:
   - High-level KPI summary cards: **Gross Sales**, **Total Expenses**, **Net Operating Profit**, **Orders Count**, and **Average Ticket Size**.
   - Time filters: **Today**, **Yesterday**, **This Week**, **This Month**, and **All Time**.
   - Interactive metric filters to drill down into Cash, UPI, and Card transactions.
   - Top 5 bestsellers breakdown with sold counts and revenue.
   - One-click **📥 Export Sales (CSV)**, **📥 Export Expenses (CSV)**, and **🖨️ Daily Z-Report (Day Close)** generation.

2. **👥 Customer Directory & Loyalty Hub (`#customers`)**:
   - Customer profile registry with phone numbers, visit counters, total lifetime spend, loyalty points, and notes.
   - Automated **Loyalty Tiers**:
     - 🥉 **Bronze**: 0–4 visits
     - 🥈 **Silver**: 5–14 visits
     - 🥇 **Gold**: 15–29 visits
     - 👑 **Platinum**: 30+ visits
   - Live search by Name, Phone, or Notes, plus Tier-based filtering.
   - **📥 Export Customer Directory (CSV)** and instant order initiation for any customer.

3. **🛒 POS Billing & Table Manager (`#pos`) [Default Landing View]**:
   - Dynamic table matrix with occupancy timers, active item count, and running bill totals.
   - Fast category-filtered menu items grid with real-time stock badges.
   - Live Order Cart with quantity controls, discounts, customer phone binding, and payment selector (Cash, UPI with dynamic QR generation, Card).
   - Instant ESC/POS Bluetooth Thermal Receipt Printer and Kitchen Order Ticket (KOT) support.

4. **🍽️ Menu & Dish Catalog (`#menu`)**:
   - Complete item and category management.
   - AI Menu OCR Scanner (via **Google Gemini Flash-Lite Vision Cascade**: `gemini-3.5-flash-lite` -> `gemini-3.1-flash-lite` -> `gemini-flash-latest`) to parse printed or photo menus into catalog items in seconds.
   - AI Dish Image Generator with automatic high-res fallback visuals.
   - Stock inventory tracking with low-stock alerts.

5. **⚙️ Settings, Staff & Store Profile (`#settings`)**:
   - Streamlined horizontal grid featuring modular detail modals:
     - 🏢 **Store Profile & Branding**: Shop name, address, FSSAI number, GSTIN, and custom logo.
     - 👥 **Staff & Team Management**: Multi-staff authorization across 5 canonical roles (`Admin`, `Manager`, `Cashier`, `Floor Server`, `Kitchen Chef`) and custom salted SHA-256 PIN codes.
     - 💎 **Subscription & Billing**: Fail-closed subscription status (`ACTIVE`, `PAUSED`, `RESUMED`, `REVOKED`) with enterprise cloud sync.
     - 🧾 **GST & Tax Configuration**: Configurable CGST/SGST rates, inclusive/exclusive pricing modes, and start invoice number.
     - 💳 **Payment & UPI QR**: Dynamic QR code generation for payments directly to merchant VPA.
     - 🔄 **Cloud Sync & Terminals**: Firestore bidirectional sync state and custom Shop Store Code (`SHOP-BILLNAW-01`).
     - 📞 **Contact & Support**: Integrated direct helpdesk and concierge support.

---

## 2. Real-Time Cloud Firestore Sync & Multi-Tenant Security

All store data syncs automatically across terminals and devices using Google Cloud Firestore and Cloud Storage with live-deployed hardened tenant & email boundaries (`firestore.rules` == `database/firestore.rules` and `storage.rules` == `database/storage.rules`):

- **Database ID**: `ai-studio-billnawcafepos-3ac17879-08c8-4e15-9a3d-a965f7d92fda` (Region: `asia-southeast1`)
- **Primary Store Scope**: `/shops/{shopId}` (active production), `/cafes/{cafeId}`, and `/clients/{shopId}` plus `/clients/_auth/users/{email}` reverse index

### Data Collections
| Collection Path | Purpose |
| :--- | :--- |
| `/shops/{shopId}` (Root Doc) | Store profile (name, logo, address, phone, FSSAI, GSTIN, UPI ID), `menu`, `categories`, `menuVersion`, `deletedMenuIds`, `customers`, `expenses`, `khata`, tax settings, and subscription status (`ACTIVE`, `PAUSED`, `RESUMED`, `REVOKED`). |
| `/shops/{shopId}/tables/{tableId}` | Real-time dine-in table states (`T1`, `T2`, ...), occupied item lists, session-aware LWW tokens (`tableSessionId`, `clearedSessionId`, `clearedAt`), Delta-KOT print counters (`kotPrintedMap`), and `addonAddedAt` glow telemetry. |
| `/shops/{shopId}/invoices/{invId}` | Immutable settled customer tax invoices (audit-logged `PAID -> VOID` transition; physical deletion forbidden). |
| `/shops/{shopId}/reports/{date}` | Pre-aggregated daily Z-report summaries (`YYYY-MM-DD`) and role-redacted Cashier Today Shift Summaries. |
| `/shops/{shopId}/inventory_stock/levels` | High-frequency POS stock levels updated via Firestore `updateTime` CAS retries without triggering menu re-downloads. |
| `/shops/{shopId}/menu_meta/version` | Lightweight version token triggering multi-device menu refresh only on actual catalog changes. |
| `/shops/{shopId}/culinary/state` | Durable opt-in Culinary Inventory (raw materials, Morning Prep sub-recipes, dish recipes, POs, wastage, transfers, `culinaryVersion`, `orderEditVersions`) persisted in Firestore with CAS (`updateTime`), version-stamped `ETag`/`304` bundled snapshot, 50-order batched offline reconnect flush, and monotonic edit-bill net stock delta (`0` calls/writes for existing 0-recipe shops; `0` Waiter reads). |
| `/shops/{shopId}/staff/{staffId}` | Authorized staff profiles (max 10/shop across 5 canonical roles: `Admin`, `Manager`, `Cashier`, `Floor Server`, `Kitchen Chef`), temporary 4-digit onboarding OTPs, salted SHA-256 PIN hashes (`billnaw_pin_v2`). |
| `/shops/{shopId}/devices/{deviceId}` | Registered terminal audit records (`AUTHORIZED` / `REVOKED`) and last-seen heartbeats for 1-click Admin revocation. |
| `/shops/{shopId}/staffSessions/{id}` & `/sessions/{id}` | Real-time 24h shift locks, active cloud presence (`ONLINE`, `OFFLINE`, `REVOKED`), and remote terminal lock flags. |
| `/shops/{shopId}/print_queue/{jobId}` | Isolated remote KOT-only print queue (`jobType == 'KOT'`, billing keys blocked at rules + consumer) for Floor Server → Cashier relay with `ServiceResult` handling, `SYSTEM_DIALOG` HTML KOT fallback, and server-side LWW `kots` merge. |
| `/shops/{shopId}/quota/menu_scans` | Monthly Gemini AI menu scan quota tracker (15 scans/month/shop with automatic `YYYY-MM` rollover and BYOK key masking). |
| `/clients/_auth/users/{email}` | Fast owner email -> `storeCode` reverse index (legacy OTP-only shops also fall back to `findExistingStoreByOwnerEmailREST`). |

---

## 3. Google Gemini AI Architecture, 15-Scan Monthly Quota & BYOK

### 3.1 Data Flow & Fast Vision Cascade Pipeline
The application uses a fast **Google Gemini Flash-Lite Vision Cascade** (`gemini-3.5-flash-lite` -> `gemini-3.1-flash-lite` -> `gemini-flash-latest`) with a **7,000ms per-candidate timeout** and `thinkingBudget: 0` to parse printed, handwritten, or digital cafe menus from uploaded images and PDF documents without false "no clear image" timeouts.

```
┌─────────────────────────────────────────────────────────────────────────────┐
│                           GEMINI MULTIMODAL PIPELINE                        │
└─────────────────────────────────────────────────────────────────────────────┘
  [ Client Browser (js/menu.js) ]
         │ 1. User uploads menu image/PDF (JPEG, PNG, WebP, PDF)
         │ 2. File converted to standard Base64 string + MIME type
         ▼
  [ POST /api/ai/scan-menu ] ──► Express Backend (server.js)
         │
         │ 3. Checks 15-scan monthly quota & custom BYOK key (server/quota-service.js)
         │ 4. Invokes fast vision cascade (server/gemini-service.js, 7s timeout, thinkingBudget: 0)
         ▼
  [ Gemini Vision Cascade (gemini-3.5-flash-lite / gemini-3.1-flash-lite) ]
         │ 5. Vision transformer reads layout, categories, items, ₹/Rs. prices & dietary tags
         │ 6. Multi-strategy JSON parser (parseMenuJsonSafely) extracts structured catalog
         ▼
  [ Backend Normalizer & Quota Recorder ]
         │ 7. Sanitizes item prices, GST rates, and curated food photography
         │ 8. Atomically increments monthly scan usage (1..15) in Firestore
         ▼
  [ Client Review Modal ] ──► Interactive correction & 1-click catalog import (syncs to all terminals)
```

### 3.2 Monthly 15-Scan Quota & Bring-Your-Own-Key (BYOK)
1. **Default Monthly Allowance**: Every shop receives **15 AI menu scans per calendar month (`YYYY-MM`)**, tracked atomically in `/shops/{shopId}/quota/menu_scans`.
2. **Quota Exhaustion (`HTTP 429`)**: On the 16th scan attempt within the same calendar month, `/api/ai/scan-menu` returns `HTTP 429` (`Monthly AI scan quota of 15 scans reached for this shop.`). Usage automatically resets to `0` at the start of the next calendar month.
3. **Custom Gemini API Key (`BYOK`)**: Shop owners can configure their own dedicated Gemini API key (`AIzaSy...`) under **Settings ➔ AI Menu Scanner Quota & Key**, which is masked in the UI (`AIzaSyB...1234`) and sent via `x-gemini-api-key`.

---

## 4. How to Update the Global GEMINI_API_KEY Step-by-Step

The global `GEMINI_API_KEY` powers AI Menu OCR scanning and image synthesis.

### Option A: Via AI Studio Settings (Recommended)
1. Open your project in **Google AI Studio Build** (`ai.studio/build`).
2. Click the **Gear / Settings icon** in the top navigation bar.
3. Select **Secrets** or **Environment Variables**.
4. Locate `GEMINI_API_KEY`.
5. Paste your Gemini API key (starts with `AIzaSy...`).
6. Save. The application restarts automatically with the new key in active memory.

### Option B: Via Google Cloud Run Console
1. Go to the [Google Cloud Console](https://console.cloud.google.com/run).
2. Select your Google Cloud project (`abhi-pro-cafe-pos`).
3. Click your Cloud Run service name.
4. Click **Edit & Deploy New Revision**.
5. Go to **Variables & Secrets** ➔ update `GEMINI_API_KEY`.
6. Click **Deploy**.

---

## 5. Operational Workflows & Day Close

### Daily Close (Z-Report)
1. At the end of the shift or trading day, navigate to **📊 Dashboard**.
2. Click **🖨️ Daily Z-Report**.
3. The system compiles:
   - Total Gross Revenue and GST Collected
   - Dine-In vs. Takeaway breakdowns
   - Cash vs. UPI vs. Card settlements
   - Total Operational Expenses deducted
   - Calculated Net Cash in Drawer for physical register reconciliation.
4. An automated thermal or PDF print preview is triggered.

### Staff Onboarding (4-Digit OTP -> Salted PIN) & Role-Based Access
- **Up to 10 Staff Profiles per Shop**: Admin creates staff profiles across 5 canonical roles (`Admin`, `Manager`, `Cashier`, `Floor Server`, `Kitchen Chef`) with an auto-generated 4-digit temporary OTP.
- **Secondary Terminal Login**: Staff log into a secondary device using the shop email, select their profile from the picker, validate their 4-digit temporary OTP, and create their own private salted SHA-256 PIN (`#firstLoginPinModal`).
- **Active Cloud Presence & Remote Revocation**: Admin views live staff status (`Active (Active now)`, `Offline (Active Xm ago)`, or `Inactive (Never Logged In)`). Removing a staff member immediately revokes their cloud session and locks their active POS terminal.
- **Floor Server Bluetooth KOT Lock**: Floor Servers can access Settings solely to pair a Bluetooth thermal printer for KOT printing; all administrative settings tiles are shielded.

---

## 6. Summary of Backend API Endpoints (Express `server.js` — Target Cloud Run + Cloudflare Pages Proxy / Legacy Netlify Functions)

- `GET /version.json` (static CDN, `0` serverless calls), `GET /api/version`, & `GET /api/health` — Single-source `package.json` version manifest (`v4.5.14` / `3026`), build timestamp, and server health (public `/api/health` stays open with `Cache-Control: no-store`; all other direct `*.run.app/api/*` requests without `x-proxy-secret` return `403`).
- `POST /api/auth/send-otp`, `POST /api/auth/admin-forgot-pin/send-otp`, `POST /api/auth/forgot-password/send-otp` — Awaited OTP email dispatch (12s overall wall-clock cap under Cloudflare's 28s proxy timeout; returns `502` without `otpTicket`/`devOtp` and CAS-guarded `5s` retry cooldown on live delivery failure).
- `POST /api/auth/verify-otp`, `POST /api/auth/login`, `POST /api/auth/signup` — Shop Email/OTP + Password authentication (`90d` Shop JWT with `21d` sliding refresh & `1y` `auth_time` cap), legacy custom-prefix store discovery (`PRO-*`, `SHOP_*`), and `clients/_auth/users/{email}` persistence.
- `POST /api/auth/staff-token` & `POST /api/auth/staff-first-login-pin` — Fail-closed `JWT_SECRET` / `REQUIRE_SIGNED_STAFF_TOKEN` Firestore staff PIN/OTP verification minting 24h signed HS256 `staff_session` JWTs (strict `staffId` matching, `'Store Staff'` → `'Floor Server'` normalization), plus 5-min least-privilege `elevateVoid` (`allowVoidOnly`) and `elevateMenu` supervisor override tokens.
- `GET /api/auth/firebase-token` — Mints 1-hour RS256 Firebase Custom Tokens (non-reserved `shopEmail` claim, role/staff scoped) for authenticated multi-device `onSnapshot` listeners.
- `POST /api/devices/sync`, `POST /api/sessions/sync`, `POST /api/staff-sessions/presence`, `POST /api/invoices/void` — Admin SDK parity endpoints backing R2 locked-down Firestore rules (`action: 'end'` verifies payload + existing doc owner with fail-closed `503`, strips extra fields; `remote_lock` / `approve_pair` / `revoke` require Admin/Owner).
- `GET/POST /api/sync/store-data`, `GET /api/sync/invoices`, `GET /api/sync/reports` — Tenant-isolated LWW sync with `?since=` `notModified` cache short-circuit, per-table dot masks, supervisor-guarded CAS `stockDeltas` (`canRestoreStock`), server-validated append-only `editHistory`, role-filtered reports/invoices, and `403` `reason` codes (`TENANT_MISMATCH` / `PERMISSION_DENIED`).
- `GET /api/subscription/status` & `POST /api/subscription/manage` — Inspect/transition shop subscription (`ACTIVE`, `PAUSED`, `RESUMED`, `REVOKED`).
- `GET /api/ai/quota` & `POST /api/admin/client-quota` — Monthly 15-scan AI OCR quota & custom BYOK Gemini API key management.
- `POST /api/ai/scan-menu` (and `/api/extract-menu`) — Fast vision cascade AI extraction for menu images and PDFs.
- `POST /api/generate-image` — AI dish image generator with curated gourmet fallback.
- `GET /api/inventory/snapshot`, `POST/PUT/DELETE /api/inventory/raw-materials|sub-recipes|recipes`, `POST /api/inventory/pos-deduct`, `/pos-deduct-batch`, & `/pos-adjust-delta` — Opt-in zero-load Culinary Inventory bundled snapshot (`ETag`/`304`), full CRUD with `409` dependency guards, 50-order batched offline reconnect deduction, and monotonic settled-bill edit net stock deltas.
- `POST /api/print/network` (cloud-gated behind `ENABLE_LAN_PRINTER_PROXY=true`), `POST /api/sync-sheets`, & `POST /api/shop/export` — Thermal TCP 9100 relay, Google Sheets bridge, and full JSON store backup.
