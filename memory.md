# 🧠 BILLNAW CAFE POS & CRM — SYSTEM MEMORY & ARCHITECTURE SPECIFICATION

> **Authoritative Project Memory**: This document serves as the persistent, single source of truth for the Billnaw Cafe POS & Integrated CRM web application. It outlines the architectural foundations, strict system invariants, module implementations, UI/UX design standards, and testing verification protocols.

---

## 1. 📌 Project Identity & Overview

- **Project Name**: Billnaw Cafe POS & Culinary Management Suite
- **Repository**: `https://github.com/shibu3190-cell/Billnaw-cafe-posapp.git` (Production `main` LIVE at **`v4.5.15` / `ASSET_VER = '3027'`**, commit `42d3bac` — **Cloudflare Pages** `https://billnawpos.pages.dev` + **Google Cloud Run** `billnaw-pos-api-00019-94g` with **`ENFORCE_ORIGIN_PROXY_SECRET=true`** + Phase 2 `settings/live_meta` Firestore Rules live; **`v4.5.16` / `ASSET_VER = '3028'`** staged on `perf/finops-phase3-read-storm-and-root-retire`)
- **Working Directory**: `c:\Users\abhij\OneDrive\Desktop\Billnaw-cafe-posapp-main`
- **Default Local Port**: `http://localhost:5000` (Network host: `0.0.0.0:5000`)
- **Primary Mission**: Deliver a lightning-fast, low-RAM-friendly, multi-device synced Cafe & Restaurant POS with integrated CRM, dual debt Khata ledger, culinary batching inventory telemetry, and AI-powered WhatsApp marketing.
- **Form Factor**: Mobile-first PWA optimized for low-end/low-RAM smartphones (floor servers & counter staff) with responsive tablet and desktop billing layouts.

---

## 2. 🏗️ Tech Stack & Dependencies

### Frontend
- **Core Languages**: Vanilla HTML5, CSS3 (Modern Flexbox, CSS Grid, CSS Variables, Tabular Nums), JavaScript ES6+ (Module-free static script architecture).
- **Styling Architecture**: 9 modular source stylesheets under `css/` (`tokens.css`, `pos.css`, `checkout.css`, `modals.css`, `responsive.css`, etc.) compiled & minified into `style.css` (`~230 KB`) via `npm run build` (`scripts/bundle-css.cjs`). Always edit `css/*.css` and rebuild `style.css` — never hand-edit `style.css`. Cohesive dark emerald neutral tokens (`#0F3D33`, `#143832`, `#1B4940`, `#F8F6F2`, `#E2E8F0`) with verified WCAG 3:1+ contrast ratios.
- **Iconography**: 100% structured inline vector SVGs matching Lucide guidelines (`24x24` viewBox, `1.8px` - `2.5px` stroke width, zero raw Unicode emojis).
- **Typography**: Single font family `'Poppins', sans-serif` across all components; tabular figures (`tabular-nums`) for currency and totals to eliminate layout shifts.
- **Client Persistence**: IndexedDB & LocalStorage with full cloud Firestore synchronization fallback.

### Backend & Cloud
- **Runtime**: Node.js (v18+) with Express (`express: ^4.21.2`).
- **AI Integrations**: Google Gemini AI (`@google/genai: ^2.23.0`) for OCR menu parsing, smart catalog digitization, and curated dish photo variation generation.
- **Email & Auth Service**: Nodemailer (`nodemailer: ^10.0.10`) for 6-digit Email + OTP delivery via Google SMTP (`smtp.gmail.com`).
- **Cloud Database & Auth**: Firebase Auth and Cloud Firestore (`abhi-pro-cafe-pos` / `ai-studio-billnawcafepos-*`).

---

## 3. 🛡️ Critical System Invariants (DO NOT BREAK)

Any modification to this codebase must strictly preserve the following four system invariants:

### Invariant 1: Exactly 26 SVG Modal Close Buttons in `index.html`
- `index.html` strictly requires **exactly 26 SVG modal close buttons** matching the regex:
  ```regex
  /<button\b[^>]*class=["'][^"']*modal-close-btn[^"']*["'][^>]*><svg[^>]*>.*?<\/svg><\/button>/g
  ```
- **Total occurrences of `modal-close-btn` class**: Must remain **strictly 26**.
- **Zero raw unicode `'✕'` or `'X'` characters** inside any `modal-close-btn`.
- **Close Button Geometry**: All 26 buttons must have a `15x15` SVG child with `viewBox="0 0 24 24"` and `stroke-width="2.5"`.
- **Non-Modal Dialogs**: Any new non-standard overlays, drawers, sheets, or popovers MUST use distinct, collision-free close classes:
  - Khata modals: `.khata-close-btn`
  - Mobile slide navigation drawer: `.slide-menu-close-btn`
  - Customer hub more drawer: `.more-close-btn`
  - Table configuration: `.tbl-close-btn`
  - Session manager: `.session-close-btn`
  - Inventory RTR modals: `.rtr_close_btn`

### Invariant 2: Zero Raw Unicode Emojis in Operational Elements
- No raw emojis (`🍔`, `📊`, `❌`, `✅`, `🔥`, etc.) in operational `<button>`, navigation tabs, pills, or status chips.
- All iconography must use inline Lucide vector SVGs with clean stroke weights.
- State styling: outlined stroke for inactive states, filled accent or increased weight for active states.

### Invariant 3: Zero DOM Duplication for Responsiveness
- Do not duplicate HTML structures for mobile vs desktop.
- Responsive changes across viewport breakpoints (`320px`, `640px`, `900px`, `1080px`, `1200px`) must rely exclusively on CSS Media Queries and toggled classes.

### Invariant 4: 100% Automated Test Suite Pass Rate & Firestore Rules Binary Parity
- `firestore.rules` == `database/firestore.rules` and `storage.rules` == `database/storage.rules` must remain **100% byte-for-byte identical** (`cmd /c fc /b firestore.rules database\firestore.rules` & `cmd /c fc /b storage.rules database\storage.rules`).
- Running `npm test` (CSS bundle + all **72** automated regression suites under `scratch/`) must pass with **0 errors**.
- Running `npm run test:refactor` (`test_phase3_core_backbone.cjs`, `test_phase4_features.cjs`, `test_phase5_packaging.cjs`) must pass with **0 errors**.

---

## 4. 📱 Core Features & Architectural Modules

### 1. Viewport-Locked Shell & Navigation
- **Root Lock**: `html` and `body` enforce `height: 100vh; height: 100dvh; width: 100%; overflow: hidden; overscroll-behavior: none;`.
- **View Isolation**: Container wrapper (`.main-wrapper, .app-layout`) enforces `overflow: hidden;`. Active hub views (`#pos`, `#menu`, `#customers`, `#inventory`, `#dashboard`, `#settings`) control internal scroll with `-webkit-overflow-scrolling: touch; overscroll-behavior: contain;`.
- **Top Bar**:
  - Clickable Billnaw brand logo toggling slide menu drawer (`toggleMobileSlideMenu`).
  - Cashier profile avatar toggling structured account popover (`#accountPopoverCard`).
  - Notification Bell (`#topbarNotificationBellBtn`, $44\times 44\text{px}$) with live unread counter, opening slide-out alert drawer for stock and unpaid bill warnings.
- **Bottom Navigation Dock (Mobile & Sidebar)**:
  - Strictly 5 core destinations in sequence: **POS**, **Menu**, **Reports**, **Tables** (`#nav-tables` -> dedicated `#tables` floor view), and **More** (`#moreHubModal`: Khata, Inventory, Customers, WhatsApp, Settings; `#nav-khata` retained hidden for DOM compatibility).
  - Minimum $44\times 44\text{px}$ touch targets with `padding-bottom: max(16px, env(safe-area-inset-bottom, 24px))`.
  - Dual visual active cues: outline-to-fill SVG transition, bold text, and emerald bottom glow line.

### 2. POS Terminal & Mobile Cart Drawer
- **Table Selector**: Live visual table cards with real-time status badges (Vacant in emerald, Occupied with elapsed minutes in amber, Billed in blue).
- **Search & Voice Bar**: Integrated microphone button with clickable contextual speech chips (`"2 Hot Chai"`, `"2 Samosa"`) for 1-tap reordering.
- **Culinary Item Grid**:
  - **Mobile (< 640px)**: Strictly **2 columns** with appetizing food photos and $44\text{px}$ pseudo-element quantity steppers.
  - **Desktop / Tablet ($\ge 641\text{px}$)**: Strictly **4 columns** (grid container supports 3 rows $\times$ 4 columns for expansion).
  - **Pristine 4-Item Menu Baseline**: Samosa (₹15), Tea (₹10), Chicken Curry (₹140), and Masala Coke (₹40).
- **POS Cart Review**:
  - **Mobile**: Slides up smoothly from bottom (`#cartDrawer`) with grab handle (`.drawer-handle` with `touch-action: pan-y;`), overlay backdrop (`#cartDrawerOverlay`), and floating dock (`#floatingCart`) with live count and checkout action.
  - **Desktop**: Locks cleanly into fixed 360px right-hand sidebar.

### 3. Unified AI Menu Ingestion & Catalog Digitizer
- **Single Ingest Zone**: Consolidated into a single dashed hero card (`.bulk-upload-dashed-card` in `#menuInventorySubView`).
- **Multi-Source Support**:
  1. *Drag & Drop*: Ingests PDFs, spreadsheets, and dish photo files via `ondragover` / `ondrop`.
  2. *Live Camera Snap*: Immediate camera input trigger (`#aiMenuCameraInput`).
  3. *Auto-Detect Menu*: Instant Gemini OCR review modal (`#menuCatalogAutoDetectBtn`).
- **Curated Gourmet Food Photography Engine**:
  - 26 culinary categories mapped to authentic high-resolution gourmet photos.
  - 4-variation photo cycling with `"🎲 Next Photo"` without low-quality overrides or watermarks.

### 4. Consolidated Customer, Khata & AI WhatsApp Hub
The `#customers` view unifies customer management into 3 clean segmented tabs:
1. **Tab 1: Customer Directory & Loyalty**:
   - Desktop: High-contrast data table with avatar initials, phone link, loyalty tier (Platinum, Gold, Silver, Bronze), visits, lifetime spend, and actions.
   - Mobile (< 640px): Responsive CSS Grid customer cards (`grid-template-areas: "avatar-name tier-badge" "phone-link spend" "visits-meta last-visit" "action-bar action-bar"`).
   - Verbose button hidden on mobile (`.cust-btn-manage-text { display: none !important; }`), preserving Quick Bill, WhatsApp, and 3-dot dropdown (`.action-dropdown`).
2. **Tab 2: Khata & Due Ledger**:
   - Dual segmented toggle: **Customer Udhar (To Receive)** and **Supplier Dues (To Pay)**.
   - Status tracking: Pending vs Overdue with due date calculations.
   - 1-Tap **"📲 Send WhatsApp Due Reminder"** with polite personalized pre-filled copy.
   - Modals: `#addKhataDueModal` and `#recordKhataPaymentModal` utilizing `.khata-close-btn` and 48px touch inputs.
3. **Tab 3: AI WhatsApp Marketing Hub**:
   - AI-Powered Banner with two main actions:
     - **⚡ Weekly AI Scan**: Classifies diner frequency (VIPs, Inactive Regulars, Weekend Diners).
     - **🚀 Send Campaign**: Personalized diner name tags (`{customer_name}`), bulk checklist, and 1-tap WhatsApp broadcast.

### 5. Indian Culinary Engineering Inventory & RTR Telemetry
- **Composition Engine**: Nested sub-recipes and Morning Bulk Batching (e.g., 20L Makhani Gravy deducting 9 raw ingredients and crediting sub-recipe stock).
- **Live Order Deduction**: Settlement of POS dishes (e.g., Chicken Curry) deducts exact portions of poultry, gravy base, oil, and spices with zero phantom data.
- **Liquid Telemetry Matrix**: Precise volume deductions for beverages and draft beer with configurable pour froth/foam buffers (5–8%).
- **Live Food Costing**: Dynamic recalculation of unit dish food cost and gross profit margin percentage when raw material supplier prices fluctuate.

### 6. Reports, Analytics, Order Cards View & Full-Screen Invoice Modal
- **Date Range Picker**: Quick filters for Today, Yesterday, This Week, This Month, and Custom Date Range.
- **Interactive Order Cards Grid (`#historyCardsGrid`) & Table Toggle**:
  - Settled bills render by default as responsive, clickable Order Cards (`.order-history-card`) displaying Bill #, Table/Channel badge, Customer, Staff Biller, Payment Mode, Item Summary, and Total Amount (`₹ `).
  - Clicking any Order Card opens the **Full-Screen Invoice Modal (`#billInvoiceModal`)** with Shop Logo (`#invModalLogo`), statutory headers (Address, Phone, FSSAI, GSTIN), itemized table, GST breakdown, dynamic UPI QR preview, and working **Edit Order (`openEditOrderModal`)**, **Void Bill (`voidTransaction`)**, and **Reprint (`sendEscPosToPrinter`)** buttons.
- **Resilient Transaction Editor (`resolveOrderItemsArray`)**: Safely resolves structured item arrays from either `order.rawItems` or legacy string `order.items` (e.g. `"Cold Coffee (x2), Veg Puff (x1)"`), eliminating `TypeError: currentEditingOrderItems.forEach is not a function` and synchronizing both `rawItems` and `items` upon save.
- **Interactive Visualizations**: SVG Donut chart displaying Revenue vs Expenses vs Category distribution with comparative toggles (Cash vs UPI, Dine-In vs Takeaway).

### 7. Multi-Tenant Cloud Sync, Subscription Lifecycle & 4-Role Staff Architecture
- **Dual-Path Firestore Persistence (`/shops/{shopId}` & `/cafes/{cafeId}`)**:
  - Store documents, menus, staff profiles, active sessions, tables, invoices, and print queues sync across `/shops/{shopId}` and `/cafes/{cafeId}` tagged with `shopEmail` and `shopId`.
- **Backend Subscription Lifecycle (`server/subscription-service.js` & `js/core.js`)**:
  - Supports `ACTIVE`, `PAUSED`, `RESUMED`, and `REVOKED` states via `POST /api/subscription/manage` and `GET /api/subscription/status`.
  - Real-time `storeDocRef` snapshot listener immediately disables checkout with a banner when `PAUSED`, locks the terminal with a full-screen overlay when `REVOKED`, and restores billing when `ACTIVE` or `RESUMED`.
- **Staff Onboarding (4-Digit OTP -> Salted SHA-256 PIN), Cloud Presence & Remote Revocation (`js/staff.js`, `src/core/rbac.js`)**:
  - Supports up to **10 staff profiles per shop** across canonical roles (`Admin`, `Manager`, `Cashier`, `Floor Server`, `Kitchen Chef`).
  - Admin creates a profile with an auto-generated 4-digit temporary OTP (`onboardingOtp`). When the staff member logs in on a secondary device, they select their profile, validate the 4-digit OTP, and create their own private salted SHA-256 PIN (`cleanPin:cleanSalt:billnaw_pin_v2`) in `#firstLoginPinModal`.
  - **Cloud Presence Panel**: Displays `Active (Active now)` (emerald dot) for sessions active within 15 minutes, `Offline (Active Xm ago)` (gray dot `#94A3B8`) for stale sessions, and `Inactive (Never Logged In)` for profiles that have not yet completed first login.
  - **Immediate Remote Logout**: Deleting a staff profile deletes `/shops/{shopId}/staff/{id}`, marks their sessions `REVOKED` (`isLocked: true`), and immediately triggers `lockTerminalByRemote()` on their active device.
  - **Floor Server Settings Lock**: `applySettingsRoleRestrictions()` in `js/settings.js` enables the Settings tab for `Floor Server` solely to pair a Bluetooth thermal printer (`#settingTilePrinterConfig`) for KOT printing while shielding all administrative tiles.

### 8. Thermal Printing: Shop Logo, Dynamic UPI QR & Strict KOT Isolation (`src/core/platform-bridge.js`)
- **Customer Tax Invoice (`isKot: false`)**:
  - Automatically hydrates the shop logo (`GS v 0` 1-bit raster bitmap) from `shopProfile.logo` / `localStorage.getItem('billnaw_shop_logo')` and generates a native ESC/POS dynamic UPI QR (`GS ( k`) encoding the exact bill total (`upi://pay?pa={upiId}&pn={storeName}&am={total}&cu=INR`), even when printed by a Cashier.
  - Resolves item names and prices via `resolveStructuredItems()` so historical or string-item orders never print `"Item 1 Rs. 0.00"`.
- **Kitchen Order Ticket (`isKot: true`)**:
  - Strictly isolated from customer billing metadata: never prints shop logo, shop name, address, phone, FSSAI, GSTIN, prices, GST breakdown, or UPI QR code.
  - Supports **ADD-ON KOT** (Delta-KOT) printing only newly added quantities (`qty - qtyKotPrinted`), and KDS (`src/features/kot/kot.ui.js`) renders quantities cleanly via `it.quantity || it.qty || 1`.

### 9. Gemini AI Fast Vision Cascade, 15-Scan Monthly Quota & BYOK (`server/gemini-service.js`, `server/quota-service.js`)
- **Fast Vision Model Cascade**: Prioritizes `gemini-3.5-flash-lite`, `gemini-3.1-flash-lite`, and `gemini-flash-latest` with a 7,000ms per-candidate timeout and `thinkingBudget: 0`, plus a multi-strategy JSON parser (`parseMenuJsonSafely`) that handles markdown fences, currency prefixes (`₹`, `Rs.`), and dietary tags.
- **15-Scan Monthly Quota & BYOK**: Tracks 15 scans per shop per calendar month (`YYYY-MM`) in `/shops/{shopId}/quota/menu_scans`. Rejects the 16th scan with HTTP 429 (`Monthly AI scan quota of 15 scans reached for this shop.`) and supports Bring-Your-Own-Key (`BYOK`) custom Gemini API keys via Settings and `x-gemini-api-key`.

---

## 5. 📁 Key File Map

| File Path | Description |
|---|---|
| [`index.html`](file:///c:/Users/abhij/OneDrive/Desktop/Billnaw-cafe-posapp-main/index.html) | Single-page application DOM shell containing all 6 hub views and exactly 26 SVG `modal-close-btn` modals |
| [`style.css`](file:///c:/Users/abhij/OneDrive/Desktop/Billnaw-cafe-posapp-main/style.css) | Compiled CSS bundle generated by `npm run build` (`scripts/bundle-css.cjs`) from 9 source modules in `css/` (`pos.css`, `responsive.css`, `tokens.css`, etc.) |
| [`js/shop-auth.js`](file:///c:/Users/abhij/OneDrive/Desktop/Billnaw-cafe-posapp-main/js/shop-auth.js) | Shop login/signup, auto-authorize device flow, active `window.clearAllTenantLocalData` (shadows `js/core.js`'s copy and calls `window.clearAlertDedupeCaches()`) |
| [`server/sync-service.js`](file:///c:/Users/abhij/OneDrive/Desktop/Billnaw-cafe-posapp-main/server/sync-service.js) | Firestore REST sync, `mergeTableEntry` LWW table reconciliation, `isSafeTableId` path-traversal/prototype-pollution guards, 429 quota cache fallback, VOID tombstone protection |
| [`server.js`](file:///c:/Users/abhij/OneDrive/Desktop/Billnaw-cafe-posapp-main/server.js) | Express HTTP server, Gemini AI proxy, auth session management, and Firestore data reset endpoints |
| [`js/core.js`](file:///c:/Users/abhij/OneDrive/Desktop/Billnaw-cafe-posapp-main/js/core.js) | Global state, default dishes (Samosa, Tea, Chicken Curry, Masala Coke), curated food photo registry |
| [`js/pos.js`](file:///c:/Users/abhij/OneDrive/Desktop/Billnaw-cafe-posapp-main/js/pos.js) | POS terminal logic, table management, cart calculations, mobile cart drawer triggers, checkout |
| [`js/menu.js`](file:///c:/Users/abhij/OneDrive/Desktop/Billnaw-cafe-posapp-main/js/menu.js) | Catalog rendering, AI menu dropzone handling, Gemini OCR parsing, dish photo variation cycling |
| [`js/customers.js`](file:///c:/Users/abhij/OneDrive/Desktop/Billnaw-cafe-posapp-main/js/customers.js) | Customer directory rendering, loyalty tier calculations, Khata dual ledger, WhatsApp broadcast composer |
| [`js/culinary_inventory.js`](file:///c:/Users/abhij/OneDrive/Desktop/Billnaw-cafe-posapp-main/js/culinary_inventory.js) | Raw materials telemetry, morning batching composition engine, recipe costing, live order deductions |
| [`js/dashboard.js`](file:///c:/Users/abhij/OneDrive/Desktop/Billnaw-cafe-posapp-main/js/dashboard.js) | Sales ledger, interactive donut chart analytics, date picker filtering, transaction editor |
| [`js/settings.js`](file:///c:/Users/abhij/OneDrive/Desktop/Billnaw-cafe-posapp-main/js/settings.js) | Store profile, subscription tiers, cashier PIN management, cloud sync status, store reset |
| [`server/auth-service.js`](file:///c:/Users/abhij/OneDrive/Desktop/Billnaw-cafe-posapp-main/server/auth-service.js) | Email + OTP generation, verification, password hashing, session tokens, Demo POS mode |
| [`server/gemini-service.js`](file:///c:/Users/abhij/OneDrive/Desktop/Billnaw-cafe-posapp-main/server/gemini-service.js) | Gemini API interface for menu OCR digitization and gourmet food photography prompt expansion |
| [`src/core/platform-bridge.js`](file:///c:/Users/abhij/OneDrive/Desktop/Billnaw-cafe-posapp-main/src/core/platform-bridge.js) | Dual thermal printer bridge (BLE/USB/Serial/Network/System Dialog), ESC/POS generator, Cloud KOT `print_queue` producer/leasing/completion (`ServiceResult` envelope) |
| [`src/features/kot/kot.service.js`](file:///c:/Users/abhij/OneDrive/Desktop/Billnaw-cafe-posapp-main/src/features/kot/kot.service.js) | KDS active KOT reconciliation, unique sequential `KOT-TBL-*` numbering, and status transitions |
| [`scripts/sync-version.cjs`](file:///c:/Users/abhij/OneDrive/Desktop/Billnaw-cafe-posapp-main/scripts/sync-version.cjs) | Single-source version & `ASSET_VER` sync (`package.json` → `version.json`, `service-worker.js`, `public/sw.js`, `index.html`, `js/dashboard.js`, `js/shop-auth.js`) |
| [`version.json`](file:///c:/Users/abhij/OneDrive/Desktop/Billnaw-cafe-posapp-main/version.json) | Static CDN version manifest (`0` serverless invocations; `no-store` cache header) |
| [`architecture.md`](file:///c:/Users/abhij/OneDrive/Desktop/Billnaw-cafe-posapp-main/architecture.md) | Authoritative system architecture, sync/LWW rules, RBAC matrix, modal z-index ladder, device performance budget & feature-adjustment guide |
| [`workflow.md`](file:///c:/Users/abhij/OneDrive/Desktop/Billnaw-cafe-posapp-main/workflow.md) | End-to-end single-device & 10-device workflows, full Login-to-Invoice CRUD matrix, device/network stress playbook & release QA checklist |

---

## 6. 🧪 Verification & Audit Commands

Run these commands from PowerShell in `c:\Users\abhij\OneDrive\Desktop\Billnaw-cafe-posapp-main`:

### 1. Canonical Full Test Suite (CSS Bundle + 64 Suites)
```powershell
npm test
```
*Expected Result*: Exits with code 0; CSS bundle + all 64 regression suites pass with 0 failures.

### 2. Consolidated Hub E2E Suite (100 Tests)
```powershell
node scratch/test_consolidated_hub_suite.cjs
```
*Expected Result*: `TOTAL SUITE RESULT: 100 / 100 PASSED (0 FAILED)`.

### 3. Challenger Empirical Suite (28 Tests)
```powershell
node scratch/challenger_m4_empirical_suite.cjs
```
*Expected Result*: `VERDICT: APPROVE (28 PASSED, 0 FAILED)`.

### 4. Forensic Modal Invariant Inspector
```powershell
node scratch/forensic_modal_inspector.cjs
```
*Expected Result*: `Found 26 modal close buttons: ...` (exactly 26).

### 5. Duplicate ID Detection
```powershell
node scratch/check_duplicate_ids.cjs
```
*Expected Result*: `Total unique IDs: 621, Duplicate IDs count: 0`.

### 6. Headless Browser Visual Tab Verification
```powershell
node scratch/test_all_tabs_visual.cjs
```
*Expected Result*: Verifies all 6 tabs (`#pos`, `#menu`, `#dashboard`, `#inventory`, `#customers`, `#settings`) render with `display: flex`, `opacity: 1`, non-zero dimensions, and 0 console exceptions.

---

## 7. 💡 Operational Guidelines for Developers & Subagents

1. **Server Lifecycle & Port 5000**: The Express backend (`server.js`) must be running on port 5000 (`npm start` or daemonized `node server.js`). If the server process is down, the Service Worker will serve offline cached files but backend APIs (`/api/config/client`, `/api/inventory/*`, `/api/version`) will throw `ERR_CONNECTION_REFUSED`.
2. **Google Firebase Custom Token Validation**: Client-side Firebase SDK's `signInWithCustomToken(auth, token)` strictly requires RS256 JWT tokens minted with a Google Service Account private key. Internal HMAC-SHA256 session tokens must be validated with `isGoogleFirebaseCustomToken(token)` before being passed to Firebase Auth to prevent `400 (Bad Request)` network errors.
3. **PowerShell Statement Separators**: Never run chained commands like `cmd1 && cmd2` or `cmd1; cmd2; cmd3` in PowerShell subagent environments. Always run commands individually or create dedicated script files.
4. **Preserve the Modal Invariant**: Never add a `.modal-close-btn` SVG button to any new modal without accounting for the exact 26 test invariant. Use a feature-specific class (e.g. `feature-close-btn`).
5. **No Raw Unicode Emojis**: Always use inline SVGs with standard 24x24 viewBox.
6. **CSS Breakpoint Integrity**: Maintain clean boundaries between mobile (< 640px), tablet (641px - 1080px), and desktop (> 1080px). Always check that `.menu-grid` remains strictly 2 columns on mobile and 4 columns on desktop.
7. **No Cheating or Dummy Facades**: All implementations must be genuine, working, and validated through real headless/browser or unit assertions.
8. **CSS Build Discipline (Token Saver)**: Never hand-edit `style.css`; edit source files in `css/` (`css/pos.css`, `css/responsive.css`, etc.) and run `npm run build` + verify balanced `{` / `}` braces.
9. **Tenant Cleanup Hook**: `js/shop-auth.js` loads after `js/core.js` and overrides `window.clearAllTenantLocalData`. Any new in-memory cache added to `js/core.js` must be cleared via an exported helper called from `js/shop-auth.js` (e.g., `window.clearAlertDedupeCaches()`).
10. **Keep `memory.md` Current**: Append concise, factual summaries here after major feature/architecture commits so future AI sessions avoid redundant codebase scans.

---

## 8. 🍽️ Menu Catalog: 3-Dot Action Dropdown & Mobile Readability

### Problem Solved
On mobile screens ($\le 640\text{px}$), `.clean-item-card` previously rendered 3 inline buttons (`Adjust Stock`, Edit pencil, Delete trash) inside `.clean-item-right`, taking $\approx 175\text{px}$ of horizontal space. This compressed the dish title row (`.clean-item-name`) to $< 60\text{px}$, forcing dish names to truncate awkwardly into 4-letter prefixes with ellipses (e.g., "Samo...", "Tea", "Chick...", "Masa...").

### Architecture Implementation
1. **3-Dot Action Trigger (`.clean-item-more-btn`)**:
   - Replaced the 3 inline buttons on `.clean-item-card` with an accessible 3-dot trigger button (`.action-dropdown-btn.clean-item-more-btn`) with vector SVG ellipsis.
   - Sized for mobile ergonomics ($36\times 36\text{px}$, $\ge 44\times 44\text{px}$ touch envelope).
2. **Elevated Floating Dropdown (`.action-dropdown-menu`)**:
   - Positioned absolutely (`top: calc(100% + 4px); right: 0; z-index: 1050; min-width: 155px;`).
   - `.clean-item-card.dropdown-open` receives elevated `z-index: 60` to ensure no overlap by subsequent cards.
   - Contains strictly 3 functional options with inline Lucide vector SVGs:
     - 📦 **Adjust Stock** (`openQuickAdjustStockModal(item.id)`)
     - ✏️ **Edit Item** (`editMenuItem(item.id)`)
     - 🗑️ **Delete Item** (`deleteMenuItem(item.id)` with `.danger` styling)
3. **Event Management**:
   - `toggleMenuItemDropdown(event, itemId)` cleanly toggles individual item dropdowns while closing any other open menus.
   - `closeAllMenuActionDropdowns()` closes all open menu dropdowns and strips `.dropdown-open` from parent cards.
   - Global document click listener dismisses dropdowns when tapping outside.
4. **Empirical Verification (`scratch/test_menu_3dot_dropdown.cjs`)**:
   - Verified in headless Chrome at 375×667 viewport: all dish names render with full width ("Chicken Curry" at $104.9\text{px}$, "Masala Coke" at $93.8\text{px}$, "Samosa" at $59.5\text{px}$) with zero truncation.
   - Verified 3-dot click opens dropdown, click outside dismisses, and clicking "Adjust Stock" launches `#quickAdjustStockModal`.
   - Verified 100% test pass rate across all suites and exact 26 SVG modal close buttons invariant.
5. **Quick Stock Adjustment Null Safety Fix (`js/menu.js`)**:
   - `saveQuickStockAdjustment` and `toggleStockUnlimited` previously invoked `closeQuickAdjustStockModal()` before calling `showToast()`. Because `closeQuickAdjustStockModal()` sets `activeAdjustingItem = null`, accessing `activeAdjustingItem.name` in `showToast` caused `Uncaught TypeError: Cannot read properties of null (reading 'name')`.
   - Resolution: Stored `itemName` and `finalQty` into local variables before closing the modal, and added fallback item lookup from `#quickAdjustItemId` if `activeAdjustingItem` was unreferenced. Validated via `scratch/test_quick_stock_adjustment_fix.cjs` (100% pass).

---

## 9. 📱 Modern Multi-Device Architecture: Auto-Authorize on Store Login + Passive Audit (Option 1)

### Problem Solved
Previously, secondary terminals/tablets were blocked by a legacy 6-digit `#devicePairingOverlay` ("Device Pairing Required") popup, which required an admin on the master counter to manually enter a 6-digit code. In a modern cafe setting where staff login with store email/OTP followed by profile selection, temporary onboarding OTP, and salted private 4-digit PINs, this blocking hardware popup caused unnecessary friction and blocked secondary devices.

### Architecture Implementation (Option 1)
1. **Auto-Authorize on Store Login (`js/shop-auth.js` & `js/core.js`)**:
   - Secondary devices logging in via store email/OTP or password directly set `localStorage.setItem('billnaw_device_status', 'AUTHORIZED')`.
   - `verifyDeviceAuthorizationOnLogin` and `initDevicePairingFlow` suppress `#devicePairingOverlay` for authenticated devices.
   - Secondary devices register passively in Firestore under `/shops/{storeCode}/devices/{deviceId}` with a default name (`Counter Terminal XXXX` or `Mobile Terminal XXXX`).
2. **Immediate Profile Picker Routing**:
   - Device displays smooth loading/sync overlay and immediately proceeds to `#loginStaffPicker` (Staff Profile Selector).
   - Staff member enters temporary onboarding 4-digit OTP or their salted personal PIN to unlock the POS according to their assigned role.
3. **Passive Audit & Instant Remote Revocation**:
   - Admin can view all registered devices under **Authorized Terminals Hub** in Settings.
   - Admin can rename terminals or click **"Revoke"** at any time.
   - When an Admin revokes a terminal (`status: 'REVOKED'`), the terminal's real-time snapshot listener detects this immediately, invokes `handleDeviceRevocation()`, purges all local tenant data, and locks the terminal behind `#deviceRevokedOverlay`.
4. **Verification**:
   - Validated via `scratch/test_device_pairing_elimination_option1.cjs` (11/11 tests pass).
   - Validated in full-stack simulation `scratch/test_new_shopowner_4staff_e2e_simulation.cjs` (20/20 stages pass).

---

## 10. 🔐 24-Hour Shift Sessions, Salted PINs & Active Sessions Telemetry

### Architecture Implementation
1. **24-Hour Shift Boundary (`js/core.js` & `js/staff.js`)**:
   - Entering a verified 4-digit PIN records `billnaw_pin_verified_at = Date.now()`.
   - Reopening or refreshing the POS retains the session without prompting for PIN again until exactly 24 hours (86,400,000 ms) pass.
   - `start24hShiftMonitor()` periodically checks the elapsed time and locks the terminal when 24 hours expire.
2. **Backend-Safe Salted Admin PIN**:
   - Forgot PIN reset via email OTP generates a cryptographically secure 16-byte hex salt on the backend (`server/auth-service.js`).
   - Hashes with `${cleanPin}:${cleanSalt}:billnaw_pin_v2` and syncs both `pin_hash` and `pin_salt` to `/shops/{shopId}/staff/{adminId}` and `/shops/{shopId}.adminPinHash`.
3. **Active Sessions Purge & Telemetry (`js/staff.js`)**:
   - Sessions marked as `REVOKED`, `DELETED`, or `ENDED` are permanently filtered out from the active sessions list (`renderLiveSessionCards`).
   - Only live, active sessions are displayed, with real-time inactivity telemetry:
     - `🟢 Active now` (within 2 minutes)
     - `⚪ Inactive for Xm` (2 to 59 minutes)
     - `⚪ Inactive for Xh` (60+ minutes)
4. **Verification**:
   - Validated via `scratch/test_staff_pin_sessions_24h_lifecycle.cjs` (15/15 tests pass).

---

## 11. 📊 Sales & Billing Transactions Strictly Card View & Total Orders Modal

### Problem Solved
Previously, the reports section offered a confusing toggle between cards and table ledger views. When clicking the "Total Orders" KPI card, the interface did not display a focused transaction view synchronized with the active date range filter or provide seamless access to customer invoices.

### Architecture Implementation
1. **Strictly Card View in Reports Section (`index.html` & `js/dashboard.js`)**:
   - The view mode toggle (`dashFilterPill-group`) in the reports section is hidden (`display: none;`), enforcing strictly modern, responsive card views (`#historyCardsGrid`).
   - `setDashboardViewMode()` defaults and locks to `'cards'`, hiding table view containers.
2. **Total Orders KPI Card Navigation (`filterDashboardByMetric('orders')`)**:
   - Clicking `#kpiCard-orders` calls `filterDashboardByMetric('orders')`, which opens `#ordersLogModal`.
   - `#ordersLogModal` uses collision-free close button `.orders-log-close-btn` (preserving the strict 26 `.modal-close-btn` invariant).
3. **Top Date Range Synchronization (`currentDashboardRange`)**:
   - `#ordersLogModal` dynamically filters transactions matching the top selection (`today`, `yesterday`, `week`, `month`, `custom`, `all`).
   - Dynamic subtitle `#ordersModalFilterSubtitle` states: `Showing X completed orders for <Range> (Filtered by top selection)`.
   - Live telemetry badges display total orders count (`#ordersModalCountBadge`) and gross settled sum (`#ordersModalAmountBadge`).
   - Quick search input (`#ordersModalSearchInput`) allows instant filtering by bill #, customer name, items, or payment method with page reset.
4. **WhatsApp Bill Share & Invoice Details Action (`shareOrderBillWhatsApp` / `viewOrderInvoiceModal`)**:
   - Card primary button is **WhatsApp** (`<span>WhatsApp</span>`, green vector SVG), replacing the legacy `Details` button.
   - Tapping the underlined invoice number (`.order-inv-link`) or card body opens `#billInvoiceModal` cleanly on top of `#ordersLogModal` (`z-index: 1000022 > 1000015`).
5. **Verification**:
   - Validated via `scratch/test_report_total_orders_card_view.cjs` and `scratch/test_whatsapp_bill_share_and_modal_stack.cjs` (100% pass).
   - All 26 `.modal-close-btn` SVGs, 0 button emojis, and Firestore rules parity preserved.

---

## 12. ⚡ Low-RAM 200+ Menu Performance, Rush-Hour Sync & PWA Hardening (`ddbe054`–`38752c9`)

- **Windowed Catalog Rendering (`js/pos.js`, `js/menu.js`)**: Large catalogs (200–260+ items) render in windowed slices on low-RAM devices (max 36 initial DOM cards on mobile) with in-place quantity patching and zero empty-preview object-URL leaks.
- **PWA Icon & Logo Rollout (`index.html`, `js/cloud-sync.js`, `js/settings.js`)**: Standardized auth modal, cloud sync overlay, and `#sidebarDefaultBrandLogo` on `icon-192.png` while preserving custom `shopProfile.logo` uploads.
- **Deferred Service Worker Reload (`js/sw-register.js`)**: Defers `controllerchange` page reloads while `#checkoutModal` or KOT/backend sync is active so rush-hour billing is never interrupted mid-transaction.
- **Low-RAM Mobile CSS (`css/responsive.css`)**: Disables heavy `backdrop-filter` blur on $\le 640\text{px}$ overlays and respects `@media (prefers-reduced-motion: reduce)`.
- **LWW History & VOID Tombstone Protection (`js/core.js`, `server/sync-service.js`)**: Accepts ISO-8601 & numeric `updatedAt`, prefers `editVersion` over clock skew, enforces supervisor auth on VOID/edit, and blocks stale un-voiding.
- **Verification**: `scratch/test_rush_hour_hardening_and_logo.cjs` (13/13), `scratch/test_slow_device_browser_cdp.cjs` (4x CPU + Slow 3G CDP).

---

## 13. 🖨️ Duplicate/Extra KOT Prevention & Offline Bill Durability (`15ee413`)

- **Accurate Delta-KOT Decrementing (`js/pos.js`)**: `modifyQty()` partial decreases decrement active add-on KOT tickets newest-first without inflating sibling items; `markTableKotItemsPrinted()` & `computeKotDelta()` stay synchronized via `qtyKotPrinted` and pruned `kotPrintedMap`.
- **Offline Bill Durability & Monotonic IDs (`js/pos.js`, `js/core.js`)**: `confirmCheckout()` stamps monotonic epoch-ms order IDs and resolved `deviceId`; `flushPendingBackendSyncs()` bypasses backoff on reconnect while background retries use exponential backoff + single-flight locking; `startBackgroundSync()` throttles polling to $\ge 15\text{s}$ when Firestore listeners are active and queue is empty.

---

## 14. 🟡 Synced `ITEM ADDED` Yellow Glow, Cashier Toasts & Sync Security Hardening (`cd03d66`)

- **Single-Source Table Visual State (`js/pos.js`)**:
  - `hasUnprintedAddonItems(tInfo)` and `getTableVisualState(tableId, tInfo)` drive `#tableGridUI` (POS strip), `#tablesViewGridUI` (dedicated Tables page), `syncTableUI()`, and `#tableOrderFloatingBar` identically.
  - Adding a new dish or `+qty` after a prior KOT print switches the table to `.item-added` (glowing yellow border `#EAB308`, halo, `"ITEM ADDED"` tag) on both selected and unselected cards (`css/pos.css` & `css/responsive.css`; on $\le 640\text{px}$ mobile screens uses a crisp static golden glow with `animation: none` for zero continuous GPU repaint cost on old phones).
  - Adding an add-on to a `BILL READY` (`ready_for_billing`) table automatically clears `ready_for_billing` (`status -> 'kot'`, `readyForBillingTime/By -> null`) and switches to `ITEM ADDED`. Un-KOTed `BILL READY`/`BILLED` tables remain unaffected.
  - Deducting add-on items back to printed qty OR printing the add-on KOT (`markTableKotItemsPrinted`) auto-reverts to normal `.kot` and clears `addonAddedAt` / `addonAddedBy` / `lastAddonItemName`.
- **Role-Gated Cashier Toasts (`js/core.js`)**:
  - `triggerItemAddedAlert()` shows an 8s-debounced, 90s-freshness-guarded Toast (`"Table X: <item> added by <staff>"`) on Cashier/Admin/Manager devices only (reserving the audio bell strictly for `Ready for Billing`).
  - `isBillingAlertEligibleRole()` fails closed when locked/unauthenticated and blocks Floor Server / Kitchen roles before `isBluetoothPrinterConnected()`.
  - `window.clearAlertDedupeCaches()` clears `_recentBillingAlerts` & `_recentAddonAlerts` on tenant logout via `js/shop-auth.js`.
- **Immediate Checkout with Live Refresh (`index.html`, `js/pos.js`)**:
  - `#checkoutModal` allows immediate checkout of base + unprinted add-on items, shows `#checkoutAddonNoticeBanner` (`"Includes unprinted add-on items (N qty)"`), and live-refreshes total/banner/tender preview if remote add-ons arrive while the modal is open.
- **Sync Security Hardening (`server/sync-service.js`, `js/core.js`)**:
  - `isSafeTableId()` enforces `/^[A-Za-z0-9_-]{1,64}$/` (blocking `..`, `.`, slashes, `__proto__`, `constructor`, `prototype`) before root merges and Firestore `/tables/{tId}` `PATCH` URLs.
  - `Object.create(null)` lookup maps, pruned `kotPrintedMap`, `storeCode`-scoped `posMeshChannel`, boot stale-toast suppression (`hadPriorTableState`), and post-LWW alert ordering.
- **Verification**: `scratch/test_addon_item_notification_and_sync.cjs` (14/14), `scratch/test_billing_sound_and_back_nav.cjs` (15/15), `scratch/test_fullscreen_table_view.cjs` (22/22), `scratch/test_realtime_lww_multidevice_pos.cjs` (10/10), plus live Headless Chrome CDP desktop (`1280x820`) & mobile (`390x844`) visual checks (0 uncaught exceptions).

---

## 15. 💬 WhatsApp Bill Share, Modal Z-Index Fix & Conditional Checkout Share

- **Modal Stacking Ladder (`css/modals.css` -> `style.css`)**:
  - Fixed `#billInvoiceModal` popping up behind `#ordersLogModal` with deterministic stacking: `#ordersLogModal (1000015)` < `#billInvoiceModal (1000022)` < `#editOrderModal (1000026)` < `#waBillPhoneModal (1000028)` < `#spotManagerOverrideModal (1000035)` < `#toast-container (1000060)` < `#waFallbackToastHost (1000065)`.
  - Removed unconditional `closeOrdersLogModal()` from `js/dashboard.js`'s `Escape` listener so `app.js`'s `dismissTopModal()` dismisses stacked modals strictly top-down.
- **Reports / Total Orders & Invoice Modal (`js/dashboard.js`, `index.html`, `js/pos.js`)**:
  - Replaced legacy `Details` button on order cards with a green **WhatsApp** button (`shareOrderBillWhatsApp`); added `#invModalWhatsappBtn` inside `#billInvoiceModal` and a `"Send on WhatsApp"` entry in the ledger dropdown.
  - Clicking the underlined invoice `#` (`.order-inv-link`) or card body opens `#billInvoiceModal` on top. All interpolated card/ledger fields and `order.id` inline arguments are HTML-escaped / JSON-quoted against Stored XSS.
  - Walk-in bills without a saved phone open `#waBillPhoneModal` (collision-free `.wa-bill-close-btn`, 44×44px target, `maxlength="24"`) with **"Save & Send on WhatsApp"** and **"Pick Contact in WhatsApp"** skip options.
- **Conditional Checkout Auto-Share (`js/pos.js`)**:
  - `confirmCheckout()` resolves `customerPhone` (`extractNormalizedPhone`, rejecting prose/parenthesized counts) from selected customer or entered phone; saves `customerPhone` & `customerId` onto `newOrder` and syncs to backend.
  - When **no phone** is selected/entered: standard silent checkout (zero WhatsApp popups).
  - When a **phone IS selected/entered**: auto-opens `https://wa.me/{phone}?text=...` before `await sendEscPosToPrinter()` (nulling `opened.opener = null` without passing `'noopener'` in `windowFeatures` so popup blockers are accurately detected) and renders a persistent 1-tap `#waFallbackToastHost` link if blocked.
- **RBAC-Safe Backend & Peer Sync (`server/sync-service.js`, `js/core.js`)**:
  - `_extractSafeWhatsappMetadata` (`allowOverwrite: false`) lets Cashiers (`allowVoidAndEdit: false`) backfill missing `customerPhone` & monotonic `whatsappSharedAt` / `whatsappShareCount` (including `/invoices/{invId}` `updateMask` patches) while keeping financial/status fields immutable and rejecting VOID mutations or stale phone overwrites.
  - `js/core.js` shares `_mergePeerOrderWhatsappMeta` across `handleRemoteFirestoreUpdate` (with `storeCode` tenant check) and `posMeshChannel` `HISTORY_UPDATED`.
- **Verification**: `scratch/test_whatsapp_bill_share_and_modal_stack.cjs` (11/11), `scratch/test_report_total_orders_card_view.cjs` (PASS), `scratch/test_m5_adversarial_challenge.cjs` (22/22), `scratch/test_billing_sound_and_back_nav.cjs` (15/15), plus live Headless Chrome CDP `elementFromPoint` stacking verification (0 uncaught exceptions).

---

## 16. 🛡️ P1 Zero-Downtime Signed Staff PIN Tokens & Introspection Hardening

- **Cryptographic Staff Session JWTs (`server/auth-service.js`, `server.js`, `netlify/functions/api.js`)**:
  - Added `POST /api/auth/staff-token` (Express + Netlify parity, per-IP `20/5m` + per-store `30/5m` rate limits, `CORS_HEADERS` allowing `x-staff-token` & exposing `x-staff-token-invalid`).
  - `verifyStaffPinHashServer()` verifies all existing customer PIN formats (`v2` salted SHA-256, non-WebCrypto salted hash, unsalted `hashString`, `profile.adminSaltedPinHash` + `profile.adminPinSalt`, legacy plaintext, and default `'1234'` ONLY when no custom Admin PIN exists anywhere in the store).
  - `issueStaffSessionTokenForStore()` fails closed (`503`) if `storeState` is unavailable, rejects `Inactive`/`Suspended` staff, bounds `staffId`, and mints 24h `staff_session` HS256 JWTs bound to `storeCode` and server-resolved role. Temporary Admin-PIN menu elevation (`elevateMenu: true`) preserves the caller's actual base role (`Floor Server`/`Kitchen Chef`) and grants **ONLY `manage_menu`** (blocking `settle_bills`/`void_invoice` with `403`).
  - `verifyEndpointAccess()` enforces `x-staff-token` cryptographically (ignoring spoofed `x-staff-role`, failing closed `401` + `x-staff-token-invalid: 1` on tampered/expired/cross-tenant tokens) while preserving zero-downtime `x-staff-role` fallback for existing live customer tabs mid-shift or offline unless `REQUIRE_SIGNED_STAFF_TOKEN=true`.
  - Reverse token confusion blocked: `verifyTenantAuthorization()` and `verifySession()` explicitly reject `tokenType === 'staff_session'` (`401`). Added `kots` RBAC check (`take_orders` OR `update_prep_status`) and `sendRbacDenied`/`rbacDeniedResponse` on `/api/auth/sessions/revoke`.
- **Client Token Lifecycle & P2/P3 Fixes (`js/staff.js`, `js/core.js`, `js/cloud-sync.js`, `js/shop-auth.js`, `js/dashboard.js`)**:
  - `requestSignedStaffToken()` & `clearSignedStaffTokens()` use per-lane (`base`/`elevated`) monotonic `_staffTokenEpoch` counters + `AbortController` + post-await lock/store/staffId validation; wired across `confirmStaffLogin`, `confirmQuickStaffSwitch`, `confirmStaffProfilePin`/`activateStaffProfileSession`, `loginAsAdmin`, `submitFirstLoginPin`, `submitAdminForgotPinReset`, `confirmSpotManagerOverride`, and `js/shop-auth.js` login resets.
  - `initStaffSystem()` preserves `billnaw_staff_token` across 24h reload (`{ preserveStaffToken: true }`). Both `billnawFetch` and `dispatchBackendStoreSync` treat `401` + `x-staff-token-invalid: 1` as PIN-pad lock ONLY (keeping `billnaw_auth_token` intact so shops are never logged out).
  - **P2**: `lockTerminal()` dismisses open operational `.modal-overlay` elements while preserving auth/revocation overlays; `subscribeInvoicesCloudListener()` merges peer WhatsApp metadata via `_mergePeerOrderWhatsappMeta()`.
  - **P3**: `openEditOrderModal()` compares `String(o.id) === String(id)`, and `extractNormalizedPhone()` (`js/pos.js`) ignores unprefixed 2-digit table/flat prefixes (`"Table 12 9876543210"` → `919876543210`).
  - **Production-Safe Test Suite (`package.json`, `scratch/test_otp_concurrency_and_tenant_staff_isolation.cjs`, `scratch/test_subcollection_staff_isolation.cjs`)**: Eliminated brittle live staff-count hardcoding and mocked Firestore REST in TEST 7 so `npm test` executes **0 live customer writes**; registered addon, WhatsApp, and P1 suites in `npm test` (**47/47 PASS**).
- **Verification**: Full `npm test` (**47/47 PASS**, 0 failures), live Express `:5000` + Netlify handler E2E, live Headless Chrome CDP (unlock, 24h reload token preservation, 401 shop-safe lock, mobile `390x844`, 0 uncaught exceptions), plus parallel `code-reviewer` + `security-reviewer` double `APPROVE`.

---

## 17. 💰 Stage 1 Firestore Cost Optimization & Cloudflare-Ready Cache Adapter

- **Root Cause Identified**: `server/auth-service.js` minted HS256 custom tokens rejected by Firebase Web Auth (`RS256`), leaving `onSnapshot` unauthenticated (`permission-denied`) so clients fell back to 4s/20s/30s REST polling that downloaded full 288 KB monolithic shop docs unconditionally (blowing past Firestore's 10 GiB/mo free egress at ₹180/mo for 3 live shops), amplified by cold-start 50-invoice archive rewrites, an 18-op per-sync quarantine loop on `SHOP_ABHIJITMODAK`, uncached double-404 AI quota reads, and duplicate checkout/void/boot sync cascades.
- **Backend Cache-First Sync & Write-Storm Elimination (`server/sync-service.js`, `server/quota-service.js`, `server/auth-service.js`, `server.js`, `netlify/functions/api.js`)**:
  - **Cloudflare-Ready Cache Adapter**: Added pluggable `getStoreCacheAdapter()` / `setStoreCacheAdapter()` in `server/sync-service.js`, upgraded Netlify Blobs to `consistency: 'strong'`, and enforced a 25s warm TTL (`STORE_CACHE_TTL_MS = 25000`) with `_hasFullSnapshot` tracking so cold partial writes never poison cache or bypass Admin PIN checks.
  - **Tiny `?since=` Short-Circuit**: `getStoreFromFirestoreREST(storeCode, { since, forceRefresh })` returns `~110 B` `{ success: true, storeCode, notModified: true, updatedAt }` with **0 Firestore reads** when unchanged; wired `?since=`, rate-limited `?force=1` (`10/60s` per uppercase store key), and `Cache-Control: no-store` identically on Express and Netlify.
  - **Authoritative Auth & Fail-Closed Fallbacks**: `POST /api/auth/staff-token` always verifies against `getStoreFromFirestoreREST(storeCode, { forceRefresh: true })`, rejects partial cached fallbacks (`!_fromCache || _hasFullSnapshot === true`), and excludes `_isLoginPlaceholder` stubs tagged by `createDefaultShopDocument(..., { isExistingLogin: true })`.
  - **Cold-Start & Quarantine Write-Storm Fixes**: `syncStoreToFirestoreREST()` seeds `mergedTablesState` from `hydratedRootSnapshot.tables` first, diffs invoice archives against both `existingRootFields.history` and `cachedStore.history` (capping unknown-baseline cold fallback to 5 recent orders `<= 10m`), and executes Firestore `DELETE /staff/*` + `PATCH /staffSessions/*` only for explicitly requested deletions or quarantined IDs actually present in store state.
  - **Bounded Quota Caching (`server/quota-service.js`)**: Added `500`-entry LRU bounds (`setBoundedMapEntry`), 10-minute TTL with dual-404 confirmation, `{ forceRefresh: true }` on actual AI scans (`checkAiQuotaAndKey` & `recordSuccessfulAiUsage`), prototype-pollution key guards, and `quotaReadCacheMeta.clear()` in `resetQuotaMemoryStore()`.
- **Client Polling & Duplicate Write Deduplication (`js/core.js`, `js/pos.js`, `js/dashboard.js`, `js/shop-auth.js`)**:
  - `js/core.js`: Tracks `_lastCloudStoreUpdatedAtByStore` (`Object.create(null)`) for `?since=` polling with post-`await` active-tenant guard; hoisted `_scheduleNextBgSync()` to module scope; tuned `SYNC_ACTIVE_INTERVAL = 8000` and `SYNC_REALTIME_FALLBACK_INTERVAL = 60000`; **pauses background polling completely when `document.hidden === true`** with 15s resume debounce; removed unconditional boot upload unless `billnaw_offline_sync_queue` has pending entries; resets `?since=` cache on logout (`resetCloudSyncSinceCache()`).
  - `js/pos.js` & `js/dashboard.js`: Increased `renderTablesView()` throttle `2s -> 15s`; `confirmCheckout()` commits local/table state and opens WhatsApp before dispatching **1 single** `persistHistoryFirebase(newOrder)`; removed redundant `persistAllToFirestore()` after `persistHistoryFirebase(order)` in `voidTransaction()`.
- **PWA Rollout Cache Bust & Docs (`service-worker.js`, `public/sw.js`, `index.html`, `architecture.md`, `workflow.md`)**: Bumped `ASSET_VER` `'3003' -> '3004'` across `index.html` and SW shell assets + added stale `?v=` entry pruning in SW `activate` so existing installed PWAs fetch Stage 1 client polling updates on next deferred safe reload; synchronized `architecture.md` and `workflow.md` with `main` and Stage 1.
- **Verification**: New TDD suite `scratch/test_stage1_firestore_cost_optimization.cjs` registered in `package.json`, full **48-script `npm test` PASS**, `npm run test:refactor` PASS, `test_rush_hour_hardening_and_logo.cjs`, `test_phase2_sync_performance.cjs`, `test_m2_gemini_quota_byok.cjs`, `test_report_total_orders_card_view.cjs`, `test_m5_adversarial_challenge.cjs`, `test_slow_device_browser_cdp.cjs` ALL PASS, Netlify handler `?since=` E2E (`110B`, `Cache-Control: no-store`, 0 Firestore reads on warm poll), live Headless Chrome CDP desktop (`1280x820`) & mobile (`390x844`) smoke checks (0 uncaught exceptions, 26/26 `.modal-close-btn` SVGs), byte-identical `firestore.rules` & SW files, and parallel `code-reviewer` + `security-reviewer` double **`APPROVE`**.

---

## 18. 🔄 Phase 1 & 2 Multi-Device Sync, CAS Stock & Cashier Today Summary (`b992ea9`)

- **Auth-First Real-Time Listeners (`app.js`, `js/firebase-init.js`, `js/core.js`)**: Awaits `restoreShopSession()` before `initFirestoreSync()`, adds RS256 `/api/auth/firebase-token` hydration with exponential backoff, cleans up table/meta listeners unconditionally, applies 60s skew-safe `mergeTableEntry()` + `removedItemIds` tracking, removes bounce `POST`s on remote clears, queues atomic checkout packets before WhatsApp/print, and defers KOT baseline stamps until print succeeds.
- **CAS Relative Stock & Same-Version Menu Merge (`server/sync-service.js`, `js/menu.js`)**: Separates high-frequency `stockDeltas` (`/inventory_stock/levels` with Firestore `updateTime` CAS retries + `stockUpdatedAt`) from `menuVersion`, preserves tombstones on same-version concurrent catalog edits, and exposes role-redacted Today Shift Summary (`resolveReportsForRole`, `sanitizeStoreDataForRole`, `filterInvoicesForRole`).
- **Verification**: `scratch/test_phase1_2_multidevice_sync.cjs` (**15/15 PASS**), Chrome CDP `npm run test:browser:tables` (**6/6 PASS**).

---

## 19. 🛡️ Production Hardening Fixes #1–#5 & Architecture Decisions (`c1c20be`, `2026-12-02`)

- **Fix #1 — Masked `/api/auth/staff-token` & Timeout Hardening (`server/sync-service.js`, `server/auth-service.js`, `server.js`, `netlify/functions/api.js`, `js/staff.js`)**: Added `getStoreAuthStateFromFirestoreREST()` (`mask.fieldPaths` on `staff`, `profile`, `deletedStaffIds`, `ownerEmail`, `storeCode`, `updatedAt` + `_quotaFallbackActive` precedence + skeleton doc fail-closed + tombstone stripping), aligned Express `/api/auth/staff-token` to `guardRoute`, bumped client timeout `2500ms -> 8000ms` (1 retry on base unlock), and cleared stale prior staff tokens immediately on staff switches.
- **Fix #2 — Boot Reconcile & 403 Queue Loop Breaker (`js/core.js`, `js/cloud-sync.js`, `js/staff.js`, `server/auth-service.js`, `netlify/functions/api.js`, `server.js`)**: Emits structured `403` `reason` (`TENANT_MISMATCH` / `PERMISSION_DENIED`), flags unverified `initStaffSystem()` boot default `staffList[0]` (`window._isDefaultBootStaffFallback`), clears the flag in `unlockTerminal()`, `activateStaffProfileSession()`, and `loginAsAdmin()`, clamps client reconcile roles downward to match signed token claims, deduplicates `reconcileExistingShopCloudSync()` per session, and breaks infinite `403` queue retries while preserving concurrently queued newer work.
- **Fix #3 — Locked & Waiter API Gating (`js/culinary_inventory.js`, `js/settings.js`)**: Prevents locked terminals and Floor Servers from firing `/api/inventory/*` or `/api/ai/quota` requests; restricts Cashiers to `/api/inventory/pos-deduct` without triggering the 8 admin inventory `GET`s.
- **Fix #4 — Legacy Custom-Prefix OTP Shop Discovery (`server/sync-service.js`, `server/auth-service.js`, `netlify/functions/api.js`, `server.js`)**: Added `findExistingStoreByOwnerEmailREST()` across `shops`/`cafes`/`clients` (plus `SHOP_<LOCALPART>` candidates) enforcing collection routing parity, authoritative `ownerEmail` immutability, oldest-`createTime` precedence, and fail-closed `503` on transient lookup failures (`PRO-CAFESK-0441`, `SHOP_ABHIJITMODAK`).
- **Fix #5 — Pre-Hydration 10-Day Snapshot Filtering (`js/core.js`)**: Extracts `_isRecordWithinRetentionDays()`, records `billnaw_last_bill_no` before filtering >10-day root history/expenses during `handleRemoteFirestoreUpdate()`, eliminating repeated `[CacheEviction]` log spam and redundant IDB writes.
- **Verification**: `scratch/test_prod_fixes_1_2_3_5.cjs` (**14/14 PASS**), `scratch/test_fix4_legacy_otp_discovery.cjs` (**6/6 PASS**), full **57-suite `npm test` PASS** (`0` failures), live Netlify deploy `6b101f0592e70341a6bf6eab` verified with `0` `403`/`401`/`5xx` post-deploy.

---

## 20. ☁️ Cloud Run + Cloudflare Pages / R2 Migration & Multi-App Hub Plan (`2026-12-02`)

- **Superseding Architecture Decision (4-Agent Audit + `/grill-me`)**:
  - **Client Reality Verified**: No `android/` folder or `@capacitor/*` packages exist in this repository yet (`capacitor.config.json` uses `webDir: "."`); active customers currently use Chrome PWA only (zero live distributed APKs).
  - **Target Split Stack**: Move Web/PWA static shell to **Cloudflare Pages** (`*.pages.dev`, clean `dist/` output, root `_headers`), run existing Node 22 Express [server.js](server.js) unchanged on **Google Cloud Run** (preserves `nodemailer` SMTP 587, `@google/genai`, RS256/HS256 crypto, and avoids Cloudflare Workers `10ms` CPU / `@netlify/blobs` breakage) behind a same-origin Cloudflare Pages proxy (`functions/api/[[path]].js`), offload APK installers + dish photos + shop logos to **Cloudflare R2** (`*.r2.dev`, `$0.00` egress) via authenticated UUID uploads, keep Firebase Blaze Auth/Firestore untouched, and isolate future apps in a **Multi-App Hub** via **1 Pages project per app + 1 Named Firestore Database per app + `appId` JWT claims**.
  - **Critical Codebase Catches Recorded Before Coding**:
    1. `js/core.js:112` (`isSameOriginApiUrl`) strips auth/tenant/staff headers on cross-origin `/api/*` — must patch + configure `BILLNAW_API_ORIGIN` before shipping `webDir: "dist"` Capacitor APKs.
    2. `netlify/functions/api.js:1742` echoes `data:image/;base64` while `js/core.js:5290` (`sanitizeMenuItemForStorage`) strips `> 2,048` chars back to Unsplash (wiping uploaded dish photos on reload), and `shopProfile.logo` (`<= 35.8 KB`) + SVG fallbacks still bloat root `/shops/{code}` — fixed by Phase 3 R2 uploads.
    3. `server/inventory-service.js` (`Map`) must persist Culinary Inventory lazily to Firestore `/shops/{code}/culinary/*` (Admin/Manager only) alongside Cloud Run deployment (`server.js` also needs an explicit CORS allowlist).
    4. `service-worker.js:263` only caches `type === 'basic'` (update to cache R2 `cors` images); `js/dashboard.js:1250` requests `chart.umd.min.js?v=3012` instead of `3013`; runtime Firebase Storage SDK and FCM (`firebase-messaging`) are not currently wired in JS.
    5. Netlify cutover puts `GET /* -> 301` (`*.pages.dev`) **below** `/api/* -> Cloud Run 200` in `netlify.toml` and locks auto-builds (`0` credits) so cached Chrome PWA tabs finish in-flight `POST` requests while shops log in once via Email+OTP on `*.pages.dev`.

---

## 21. 🛡️ Priority 1 Completed (`139eea2`) & Locked Priority 2 Plan (`2026-12-03`)

- **Priority 1 — Live Security, Lockout, Polling, Photo Loss & Culinary Firestore (`fix/p1-live-security-lockout-culinary`, commit `139eea2`, `v4.5.2` / `ASSET_VER = '3014'`)**:
  - **Non-Dismissible Security Overlays (`app.js`, `js/shop-auth.js`, `js/staff.js`, `index.html`)**: Blocked backdrop clicks, `Escape`/Back key dismissal, and onboarding "Skip" buttons on `#terminalLockOverlay`, `#loginOverlay`, `#staffProfileSelector`, `#deviceRevokedOverlay`, `#subscriptionRevokedOverlay`, and `#firstLoginPinModal`.
  - **Fail-Closed Subscription Checks (`server/subscription-service.js`, `js/shop-auth.js`)**: Subscription verification fails closed on Firestore `503`/`429` or malformed responses instead of silently granting `ACTIVE`; blocks operational tabs while revoked/paused.
  - **Polling & Chart.js Cache Parity (`js/core.js`, `js/dashboard.js`, `service-worker.js`, `public/sw.js`, `index.html`)**: Aligned `chart.umd.min.js?v=3014`, bumped `SW` to `v4.5.2` / `ASSET_VER = '3014'`, and preserved uploaded menu photos safely without silent Unsplash clobbering.
  - **Durable Culinary Inventory Firestore Persistence (`server/inventory-service.js`, `server.js`, `netlify/functions/api.js`, `js/culinary_inventory.js`, `js/pos.js`)**: Migrated volatile in-memory `tenantInventoryStores` `Map` to tenant-scoped Firestore `/shops|cafes|clients/{code}/culinary/state` via `executeTenantInventoryRead()` and CAS (`updateTime`) `executeTenantInventoryMutation()`, with offline-queued `/api/inventory/pos-deduct` flushes on reconnect.
  - **Verification**: `npm run build` (`style.css` `231.7 KB`), `scratch/test_p1_introspection_remediations.cjs` (**18/18 PASS**), full **58-script `npm test` PASS**, `npm run test:refactor` PASS, `449` JS files `node --check` PASS, `SW_PARITY: MATCH`, `RULES_PARITY: MATCH`, `CLOSE_BTN_COUNT: 26`, and dual `code-reviewer` + `security-reviewer` `APPROVE`.
- **Live Infrastructure Audit Findings (`2026-12-03`, Read-Only)**:
  - **Production Database (`abhi-pro-cafe-pos`)**: Named Firestore DB `ai-studio-billnawcafepos-3ac17879-08c8-4e15-9a3d-a965f7d92fda` in `asia-southeast1` with **5 active real stores** in `shops/*` (`SHOP-AMBEROAK-9AE7`, `SHOP_ABHIJITMODAK`, `SHOP_BAPI92HALDER`, `SHOP-B89E1EFC`, `PRO-CAFESK-0441`; `cafes` empty). `SHOP-B89E1EFC` and `PRO-CAFESK-0441` are NOT in `clients/_auth/users`, confirming legacy `findExistingStoreByOwnerEmailREST` discovery MUST stay intact.
  - **Real Subcollections**: `devices`, `inventory_stock`, `invoices`, `menu_meta`, `print_queue` (not `print_jobs`/`printQueue`), `quota`, `sessions`, `staff`, `staffSessions`, `tables`, plus `culinary/state` (P1).
  - **Live Bugs & Cost Drivers Identified**: (1) Live invoices store `created_at` as an ISO-8601 string, breaking `isWithinVoidWindow()` (`created_at is timestamp`) in deployed `firestore.rules`; (2) `storage.rules` covers `/shops/*` & `/cafes/*` but omits `/clients/*`; (3) App version is hardcoded to `3.0.0` / `2.4.0` in 6 files; (4) Netlify 24h metrics showed `1,885` `api` invocations (`p50=1.1s`, `p75=3.17s` due to `us-east-1` <-> `asia-southeast1`), `179` calls to `/api/version`, `92` calls to `/api/ai/quota`, and `54` commits to `main` in 14 days with no `netlify.toml` `ignore` rule.
- **Locked Priority 2 Plan (`fix/p2-backend-hardening`, 4 `/grill-me` Decisions Confirmed)**:
  1. **Auth Safety (Q1)**: Fail-closed **both** `JWT_SECRET` and `REQUIRE_SIGNED_STAFF_TOKEN` immediately in production (active devices re-enter 4-digit staff PIN once after deploy; verify `JWT_SECRET` is set in Netlify site env vars before merging to `main`).
  2. **Auto-Version & Zero-"Clear Data" Updates (Q2)**: Single-source `package.json` version -> build-generated static `/version.json` (`0` function invocations) + auto-sync UI badges/SW; Network-First `index.html` in SW + precache 18 missing `/src/**/*.js` files; silent boot cache/schema migration + non-intrusive "Update Ready" banner that auto-applies only when idle (never interrupts checkout/KOT; keeps shop login & 24h shift intact).
  3. **Branching & Netlify Credit Reduction (Q3)**: Implement & commit all P2 changes on `fix/p2-backend-hardening` (keeping `main` untouched for ONE combined deploy); add `netlify.toml` `ignore` rule for docs/tests; lazy-load `/api/ai/quota` only on Menu/Settings; remove duplicate 12s `/api/version` polling.
  4. **Cloud Run Readiness & Firebase Rules (Q4)**: Fix `isProductionRuntime()` for Cloud Run (`K_SERVICE`), `trust proxy`, explicit CORS allowlist, `keepAliveTimeout`/`headersTimeout`, `12mb` JSON limit, `/api/*` 404 JSON, `no-store` on `/sw.js`, `api.js` `isBase64Encoded`, gate `/api/print/network` behind `ENABLE_LAN_PRINTER_PROXY=true`, validate `handleSheetsRelay`, wire `RESEND_API_KEY` + SMTP timeouts, persist `revokedTokenHashes`/`reportTokens`, async `pbkdf2`/disk writes, remove sync `bundleStylesheets()` from prod boot. Update `firestore.rules` (ISO-string `created_at` void window), `database/firestore.rules`, and `storage.rules` (`/clients/*`) in Git only (deploy later; leave live Firestore test docs untouched).
  5. **Multi-Role Workflow & Smoothness Additions (Confirmed `2026-12-03`)**:
     - **Manager = Full Reports**: Unlock `dashboard` tab and full Reports/Analytics/Expenses for `Manager` across `src/core/rbac.js`, `js/staff.js`, and `js/dashboard.js` (matching backend `view_reports`), and align missing `can_view_tables` / `can_dispatch_kot` permissions.
     - **Spot Manager Override Tab Bypass (`js/settings.js`)**: Pass explicit verified override bypass into `switchTabDirect()` so approved Admin/Manager PIN overrides actually open restricted tabs instead of bouncing with `"Access restricted"`.
     - **Cashier Spot-Override VOID Token (`js/dashboard.js`, `js/staff.js`, `server/auth-service.js`)**: Mint a short-lived signed supervisor override token on Manager/Admin PIN approval so Cashier spot-override VOID syncs cleanly to Firestore without HTTP `403` split-brain.
     - **Expanded Update Idle Guard (`js/sw-register.js`)**: Guard open Menu/Customer/Staff/Expense/Settings modals, PIN/auth overlays, and focused inputs in `_isPosTransactionActive()` so background updates never interrupt active data entry.
- **Priority 2 Completion & Production Merge (`6783719` → `19878d4` on `main`, `2026-12-06` / `2026-12-07`)**:
  - **Implemented & Merged All P2-A → P2-F Deliverables**: Fail-closed `JWT_SECRET` & `REQUIRE_SIGNED_STAFF_TOKEN` in production (including Cloud Run `K_SERVICE`), `trust proxy` + explicit CORS allowlist (`server.js`), Manager Full Reports + Daily Z-Report statements + RBAC parity, `switchTabDirect` verified override bypass, least-privilege 5-min `elevateVoid` supervisor token with `allowVoidOnly` financial immutability & non-refreshable guard, Cloud Run keep-alive timeouts + `12mb` JSON limit + `/api/*` JSON 404 + `no-store` SW/`/version.json` + gated `/api/print/network` + `relayGoogleSheetsAction` validation + `isBase64Encoded` + RFC 5322 `RESEND_API_KEY`/SMTP timeouts + atomic tmp+rename disk persistence (`auth_store.json`, `report_tokens`), `netlify.toml` docs/tests build-ignore + lazy `/api/ai/quota`, single-source `package.json` → `scripts/sync-version.cjs` → static `/version.json`, all 43 `/src/**/*.js` precached in byte-identical `service-worker.js` == `public/sw.js`, silent boot migration + `<24h` shift preservation + idle-only update banner, non-prod `bundleStylesheets`, async `hashPasswordAsync`, and `npm audit fix` (`0` vulnerabilities).
  - **Firebase Rules Deployed Live (`2026-12-07`, Project `abhi-pro-cafe-pos`)**:
    - **`firestore.rules` == `database/firestore.rules` DEPLOYED LIVE** (`Job ID: 1796584635988`, `Status: success`, `100%`) to named DB `ai-studio-billnawcafepos-3ac17879-08c8-4e15-9a3d-a965f7d92fda` — enforces ISO-8601 `created_at` & int `timestamp` 30-day void window (`isWithin30DayEditWindow`, `isIsoDateStringWithin30Days`), create date upper bounds (`isValidInvoiceCreate`), KOT-only `print_queue` (`hasNoBillingFields`), and `_auth` block.
    - **`storage.rules` == `database/storage.rules` DEPLOYED LIVE** (`Job ID: 1796584859604`, `Status: success`, `100%`) to bucket `abhi-pro-cafe-pos.firebasestorage.app` — covers `/cafes/{cafeId}`, `/shops/{shopId}`, and `/clients/{clientId}` (`id != '_auth'`), AND adds `isReservedFolder(segment)` excluding `['menu', 'logos', 'invoices', 'reports']` from general tenant fallback to close the Firebase Rules OR-semantics bypass.

---

## 22. 🖨️ `v4.5.4` (`ASSET_VER = '3016'`, Commit `19878d4`) — Cashier Cloud KOT Print Relay & LWW Sync Fix (`2026-12-07`)

- **Root Cause (Observed Live on `SHOP_ABHIJITMODAK/print_queue`)**: `ThermalPrinterBridge.dispatchToPrinterSlot()` returns `ServiceResult` (`{ data: { printed: true, method, slot }, error: null }`, **no `.success` field**), causing `processCloudKotJob()` (`js/pos.js`) to always fail with `"Dispatch returned failure"` and re-queue/loop KOTs; `SYSTEM_DIALOG` Cashier stations also skipped `executeHtmlPrint('print-kot')`, `clearTable()` did not sync cancelled `kots` to Firestore, and synthetic `KOT-TBL-*` entries duplicated `KOT #73`.
- **Fixes Merged Live to `main` (`19878d4`)**:
  - **`js/pos.js`**: Fixed `ServiceResult` checks (`!res.error && res.success !== false && res.data?.printed === true`) across `processCloudKotJob()`, `pairPrinterSlot()` (USB), `testPrinterSlot()`, and `sendKotToPrinter()`; extracted shared XSS-safe `populateKotPrintDom()` (`.textContent` + `safeEsc` + `Number()` qty coercion) and triggered `executeHtmlPrint('print-kot')` for `SYSTEM_DIALOG` / `BROWSER_DIALOG` relayed KOTs; honored `singlePrinterMode`, `bridge.isPrinterReady()`, hardware `skipBrowserFallback`, `slot1.serialPort`, and consumer-side non-KOT/billing payload rejection; updated `clearTable()` with case-insensitive `table_id`/`tableNo` matching and immediate 50-capped `persistKots()` sync.
  - **`server/sync-service.js`**: Replaced blind `fieldsToPatch.kots = payload.kots` overwrite with server-side LWW `kots` merge by `kot_id`/`id`/`kotId` (terminal `SERVED`/`CANCELLED` priority + recency LWW, capped at 50).
  - **`src/features/kot/kot.service.js` & `index.html`**: Fixed `getActiveKOTs()` sequential `kotDisplayNo` numbering across successive calls and removed `?v=` from `./src/core/platform-bridge.js` in `index.html` for a single shared ESM singleton.
  - **Verification**: `scratch/test_cashier_kot_print_relay_fix.cjs` (**9/9 PASS**), `scratch/test_adversarial_m3_iter2_stress.cjs` (**21/21 PASS**), full **60-script `npm test` PASS**, `npm run test:refactor` (**62/62 PASS**), live production probe (`https://billnawcafepos.netlify.app/version.json` → `4.5.4`, `/api/health` → `ok`), and dual `code-reviewer` + `security-reviewer` **`APPROVE`**.

---

## 23. 🍛 `v4.5.5` (`ASSET_VER = '3017'`, Branch `feat/culinary-inventory-ux-zero-load`) — Culinary Inventory UX Overhaul, Opt-In Zero-Load, Low-RAM & Edit Bill Add-Item (`2026-12-09`)

- **Strict Branch Isolation**: All `v4.5.5` work is committed and pushed exclusively on `feat/culinary-inventory-ux-zero-load` (branched off clean `main` at `03da3af`); `main` and live production shops remain 100% untouched until merge approval.
- **Part 1 — Culinary Inventory UX Overhaul & Full CRUD (`d09914c`)**:
  - Replaced 8 parallel boot/tab `GET` calls with a single bundled `GET /api/inventory/snapshot` (`server/inventory-service.js`, `server.js`, `netlify/functions/api.js`), enforcing strict recipe-only deduction (`0` Firestore writes for 0-recipe shops).
  - Added full CRUD: `PUT`/`DELETE /api/inventory/raw-materials/:id` (`409` dependency guard + `?force=true`), `POST`/`PUT`/`DELETE /api/inventory/sub-recipes` (`produceNow=true` Morning Prep), and `DELETE /api/inventory/recipes/:id`.
  - Upgraded Inventory UI: Dish Picker (`#invDishPickerModal`) → Portion Yield modal (`#invRecipeDetailModal`), Morning Prep `+` modal (`#invSubRecipeModal`), Raw Stock Edit/Delete + Direct Menu `trackStock` section, and context-aware 4 KPI cards.
- **Part 2 — Opt-In Zero-Load, Version-Stamped Lazy Sync, Low-RAM & Batched Offline Flush (`73b4a5e`)**:
  - Auto-detected `culinaryEnabled` opt-in (`shopProfile.culinaryEnabled` / `culinaryHasRecipes` / `culinaryVersion`): existing shops with 0 recipes incur **0 API calls & 0 Firestore reads/writes**.
  - Version-stamped lazy sync (`culinaryVersion` + tenant-scoped `ETag` / HTTP `304` + `Cache-Control: no-store` + `BroadcastChannel`, `0` new Firestore listeners).
  - Low-RAM (`<=2GB` / Slow 3G) optimization: 25-item progressive Load More, 200ms debounced search, and Lite No-Image Dish Picker.
  - Rush-hour reconnect protection: `POST /api/inventory/pos-deduct-batch` flushes up to 50 offline-queued orders in **1 API call & 1 Firestore write**.
- **Part 3 — Edit Settled Bill: Add Menu / Custom Items, Net Stock Delta & Audit Trail**:
  - Upgraded `#editOrderModal` (`index.html`, `js/dashboard.js`, `css/inventory.css`): Searchable Menu Picker (200ms debounce, 25-item Load More) + `+ Custom Item` (strict non-blank price, whole-number qty, unique `CUSTOM-*` IDs) + 1-tap remove + live Subtotal/Discount/GST/Grand Total & delta preview + Edit Reason + **Save Changes** / **Save & Print** (`reprintReceipt`); blocks 0-item bill saves.
  - Automatic Net Stock Delta: updates tracked Menu items atomically via `persistHistoryFirebase(order, { stockDeltas })` (guarded by `canRestoreStock: allowVoidAndEdit` blocking Cashier stock inflation) and mapped Dish Recipes via `POST /api/inventory/pos-adjust-delta` (`manage_inventory` RBAC, per-order monotonic `orderEditVersions`, coalesced component deltas before clamping at `0`, custom-item ignore, store-scoped offline queue `billnaw_pending_pos_adjust_delta_queue`).
  - Hardened `server/sync-service.js` to enforce non-empty edited items, server-verified `editedByRole`, and append-only `editHistory` across create, incremented, and same-version edit paths.
  - **Verification**: `scratch/test_culinary_inventory_ux_and_zero_load.cjs` (**11/11 PASS**), `scratch/test_edit_bill_add_item_and_delta.cjs` (**9/9 PASS**), `scratch/test_p1_introspection_remediations.cjs` (**18/18 PASS**), `scratch/test_branch_full_e2e_browser.cjs` (real Express + Chrome E2E across existing 0-recipe shop, culinary workflow & 390x844 mobile), `scratch/test_slow_device_browser_cdp.cjs` (4x CPU + Slow 3G Chrome CDP), full **62-script `npm test`**, `npm run test:refactor` (**62/62 PASS**), `26` `.modal-close-btn` invariant, and parallel `/team-builder` (`code-reviewer` + `security-reviewer`) audits remediated.
- **Part 4 — `/agent-introspection-debugging` Full-Stack Browser Fixes**:
  - **`server/sync-service.js` (`_applyStockDeltasAgainstDoc`)**: Fixed post-delta `fallbackQty` double-deduction (`8 + (-2) = 6`) on first checkout of un-synced `trackStock` items when `knownBase === null` (`docBase/cacheBase/menuBase` absent); bounded `!canRestoreStock` fallback limit to `10000` while still blocking Cashier positive restorations.
  - **`js/culinary_inventory.js` (`saveSubRecipeModal`, `_isCulinaryHasRecipesFalse`, `onRemoteProfileMeta`) & `js/core.js`**: Saved `persistLocalSnapshot()` BEFORE `loadAllInventoryData({ force: true })` when `produceNow: true` so new Morning Prep bases are never wiped on fallback; wired remote `shopProfile.culinaryHasRecipes`/`culinaryEnabled`/`culinaryVersion` updates in `handleRemoteFirestoreUpdate()` so peer devices immediately activate recipe deductions created elsewhere.
  - **`js/dashboard.js` (`saveEditedOrder`)**: Recomputed Cash `changeReturned` / clamped `amountTendered` when settled Cash bills are edited up/down or switched to non-Cash before **Save & Print**.
- **Part 5 — Pre-P3 Backend Log Audit Hardening (`8880308`)**:
  - Added per-store single-flight coalescing for `POST /api/sync/store-data` (`js/core.js`), 3-attempt OCC CAS retry on HTTP `409`/`412` in `server/inventory-service.js`, subcollection no-op write guards (`staff/*`, `menu_meta/version`, `inventory_stock/levels`), `profile.menuVersion` & root `history.status` convergence, and reload staff presence recovery (`js/staff.js`, `js/cloud-sync.js`). Verified with `scratch/test_pre_p3_log_audit_fixes.cjs` (**8/8 PASS**).
- **Part 6 — `SHOP-AMBEROAK-9AE7` Checkout Resurrection & Post-KOT Auto-Clear Fixes (`2026-12-11`)**:
  - **Session-Aware Table LWW (`server/sync-service.js`, `js/core.js`, `js/pos.js`)**: `addToCart()` stamps a fresh `tableSessionId`/`orderId` and clears stale `lastOrderId`/`clearedSessionId`; `confirmCheckout()` cancels any pending debounce timer instead of flushing occupied items before clearing, captures `clearedSessionId`, and bumps `settledAtTs` strictly above `tInfo.updatedAt`. `mergeTableEntry()` and client sync receivers (`handleRemoteFirestoreUpdate`, `subscribeTablesCloudListener`, `posMeshChannel`) unconditionally block same-session post-checkout resurrection regardless of clock skew, block delayed prior-diner clears from wiping brand-new KOT sessions, allow brand-new distinct KOT sessions up to 10 min behind a forward-skewed prior `clearedAt` (nudging `updatedAt` monotonically past `clearedAt`), and reject ancient >10m stale sessions (e.g., 14h yesterday orders).
  - **Multi-Container Netlify Blobs & Cold-Container Safety (`server/sync-service.js`)**: `saveStoreStateToPersistentCache()` now reads latest Blobs state before writing and merges `tables` per key via `mergeTableEntry()`, while non-table writes (`{ kots }`) omit stale cached `tables` so Container B never poisons Container A's checkout clear. Cold-container failed root GET now reads targeted `/tables/{tId}` subdocs (`<=5` keys), runs `mergeTableEntry()` (normalizing `status: 'cleared'`), and retries transient subdoc PATCH failures once.
  - **Client Queue, Rollover, KOT Role Guard & Quota Fallback (`js/core.js`, `js/pos.js`)**: `_mergePendingPayloads()` & `persistCheckoutPacket()` reconcile `pendingBackendSyncByStore` using `_mergePendingTableEntry()`, fixing same-ms checkout overwrite; `_subtractCommittedFromQueue()` parses ISO timestamps and preserves equal-ms/distinct-session clears; `checkAndRolloverStaleTables()` uses `Math.max(savedTime, updatedAt)` with a 4h prior-date idle floor to preserve midnight-crossing KOTs; `getNextUnifiedKotNumber()` restricts `persistProfile()` to Admin/`change_settings` roles; `updateTableStatus('empty')` clears items/session metadata; and `_cloudQuotaFallbackActive` bypasses stale Firestore SDK listeners during HTTP `429` quota fallback.
  - **Verification**: `scratch/test_amberoak_checkout_kot_lww_fixes.cjs` (**12/12 PASS**) + full **64-script `npm test`**.








## Part 7: Async Offline Queue TOCTOU, Cross-Tenant/RBAC Hardening & Multi-Device E2E Verification (`feat/culinary-inventory-ux-zero-load`)
- **Capture & Root-Cause Diagnosis (`/agent-introspection-debugging`):**
  1. **Offline Queue Async/Await TOCTOU Race (`js/core.js`):** During `await _readOfflineSyncQueueMapWithIdbFallback()` and `catch (err)` in `_executeSingleSync()`, `localStorage` and IndexedDB fallback could drift relative to concurrent synchronous `persistCheckoutPacket()` / `_inMemoryOfflineQueueMap` writes (including under `QuotaExceededError`), risking overwritten checkouts, double-summed `stockDeltas`, or false-positive `true` from `followUpBackendSyncByStore` when an absorbed `arrivedDuringAwait` payload failed.
  2. **Cross-Tenant & Prototype-Safety Hardening (`js/core.js`, `js/menu.js`):** Added module-scoped `_isSafeSyncKey(k)`, `_sanitizeSyncQueueMap(rawMap)`, `_offlineQueueWriteSeq`, `_isSyncContextValid(mySyncEpoch)` (before/after `idb.get()`, `fetch()`, `res.json()`, and `catch`), non-clobbering `{ ...preservedRestrictedFields, ...concurrentBucket }` merge order, `replaceMenu`/`stockModifiedIds` menu-permission stripping, `khata` preservation on `403`, single-count `stockDeltas` on Kitchen Chef defer, and signed-role clamping inside `canCurrentStaffManageMenu()`.
  3. **E2E Relay WebSocket Handshake (`scratch/e2e_cdp_harness.cjs`):** Fixed RFC 6455 `Sec-WebSocket-Accept` GUID (`258EAFA5-E914-47DA-95CA-C5AB0DC85B11`) so real-time Firestore `onSnapshot` listeners operate cleanly in headless Chrome harness runs.
- **Verification (Post-Final-Edit):**
  - `npm test` (65 commands: CSS bundle + 64 scripts including `TEST 9` & `TEST 10` in `test_pre_p3_log_audit_fixes.cjs`, `test_p1_rush_hour_scale.cjs`, `test_amberoak_checkout_kot_lww_fixes.cjs`): passed (`EXIT 0`).
  - `npm run test:refactor` (3 suites: Phase 3/4/5): passed (`EXIT 0`).
  - Full-stack Chrome CDP (`test_branch_full_e2e_browser.cjs`, `test_slow_device_browser_cdp.cjs`): passed (`EXIT 0`).
  - `verify_rules_parity.cjs` + `test_strict_staff_token_rollout.cjs` + `test_print_formatting_and_reports_sync.cjs` + `test_pin_otp_verification.cjs` + syntax checks (`js/*.js`, `server/*.js`, `server.js`, `netlify/functions/api.js`): passed (`EXIT 0`).
  - Dual review gate (`code-reviewer` + `security-reviewer`): both returned `VERDICT: APPROVE`.

---

## 24. ☁️ Priority 3 LIVE ON `main` (`79679ab`) — Cloud Run (`asia-southeast1`) + Cloudflare Pages (`billnawpos.pages.dev`) + Zero-Downtime Netlify Cutover (`2026-12-27`)
- **Locked `/grill-me` Decisions:** (1) Stage zero-downtime `301` cutover in `deploy/netlify.cutover.toml` + `scripts/apply-netlify-cutover.cjs` with rollback backups; (2) Cloud Run in `asia-southeast1` (`https://billnaw-pos-api-323985422709.asia-southeast1.run.app`, co-located with live Firestore DB) + Cloudflare Pages (`https://billnawpos.pages.dev`); (3) Single-container warm scale (`min=0`, `max=1`, `concurrency=80`, `512Mi` RAM, `1 vCPU`, ₹0/mo GCP free tier, zero cross-container cache drift).
- **Live Cloud Verification & Zero-Downtime Cutover (`2026-12-27`):** All 8 GCP Secret Manager secrets verified live (including 100% Netlify `JWT_SECRET` parity `HTTP 200`, `ADMIN_SECRET`, OAuth2+Firestore SA, Gemini API `200`, Gmail SMTP Auth). Fast-forward merged to `main` (`307e806`), Cloudflare Pages `https://billnawpos.pages.dev` switched to `main` (test login verified), and Step 5 zero-downtime Netlify cutover pushed (`79679ab`) & verified live (`netlify.toml` `/api/*` → `200` Cloud Run proxy, `/sw.js`, `/service-worker.js`, and `/version.json` `200` `no-store`, `/*` → `301` `https://billnawpos.pages.dev/:splat`; rollback backups in `deploy/netlify.rollback.toml` & `deploy/redirects.rollback`). **Pending Final Operator Lockdown:** confirm **Stop Builds** clicked in Netlify UI and enable `ENFORCE_ORIGIN_PROXY_SECRET=true` on Cloud Run after 48–72h observation (intentionally kept `false` during transition).
- **Cloud Run Backend & Container Hardening (`server.js`, `server/sync-service.js`, `server/auth-service.js`, `server/quota-service.js`, `server/subscription-service.js`, `server/gemini-service.js`, `database/server-functions/device-security.js`, `Dockerfile`, `.dockerignore`):**
  - Added `K_SERVICE`/`K_REVISION` serverless detection + `DATA_DIR=/tmp/billnaw`, gated `@netlify/blobs` strictly to `Boolean(process.env.NETLIFY)`, added `API_ONLY=true` JSON 404 mode, `SIGTERM`/`SIGINT` graceful drain (`8.5s` timeout), fail-closed `validateProductionStartupConfig()` (`JWT_SECRET`, `DEVICE_TOKEN_SECRET`, `ORIGIN_PROXY_SECRET`, `ENABLE_DEMO_ACCOUNT`, `REQUIRE_SIGNED_STAFF_TOKEN`), `sendSafe500()` prod error sanitization, `res.vary('Origin')` fix on `/api/inventory/snapshot`, CORS parity (`PATCH`, `If-None-Match`, `x-client-id`, `ETag`, `Retry-After`), `X-Proxy-Secret` constant-time verified 2-hop client IP resolution (`resolveTrustedClientIp`) across all rate-limited routes, admin-secret-gated `/api/health` details, Cloud Run data-URL parity on `/api/food-images/{save,upload}`, Gemini Cloud Run cascade tier (`18s`/`42s`), and non-root `node:22-slim` `Dockerfile` (minimal explicit `COPY` allowlist).
- **Cloudflare Pages Build & Same-Origin Proxy (`scripts/build-pages.cjs`, `functions/api/[[path]].js`, `package.json`):**
  - Added `npm run build:pages` generating allowlisted `dist/` (`77` files, `0` backend/secret/doc/test files) + `dist/_headers` + `dist/_routes.json` (`include: ['/api/*']`) with post-build SW shell asset & secret-marker security gate.
  - Added repo-root `functions/api/[[path]].js` with strict `CLOUD_RUN_API_ORIGIN` (`https://*.run.app` / `CLOUD_RUN_ALLOWED_ORIGINS`) validation, path traversal/encoding-smuggling guard, incremental streaming `12 MB` body cap (`readBodyWithLimit`), `CF-Connecting-IP` `X-Forwarded-For` overwrite + `X-Proxy-Secret`, default `x-admin-secret` strip, `redirect: 'manual'` 3xx fail-closed, `204`/`304` null-body handling, unconditional `Cache-Control: no-store`, and sanitized `502`/`504` errors.
- **Staged Cutover & Runbook (`deploy/netlify.cutover.toml`, `scripts/apply-netlify-cutover.cjs`, `deploy/cloudrun-deploy.{ps1,sh}`, `docs/PRIORITY3_CLOUDRUN_PAGES_RUNBOOK.md`):**
  - Dedicated least-privilege `--service-account=billnaw-pos-run-sa@...`, BOM-free UTF-8 YAML `--env-vars-file` for PowerShell 5.1, dry-run/apply/rollback cutover tool preserving `/api/* -> 200` and SW scripts `200` above `/* -> 301`.
- **Verification & Dual Reviews:** `scratch/test_p3_cloudrun_cloudflare_pages.cjs` (`9/9 PASS`), full `npm test` (CSS bundle + `65` scripts), `npm run test:refactor` (`62/62 PASS`), live Express + Chrome E2E (`test_branch_full_e2e_browser.cjs`), `verify_rules_parity.cjs`, plus mandatory parallel `code-reviewer` + `security-reviewer` both returning **`VERDICT: APPROVE`**.

---

## 25. 🔒 `v4.5.6` → `v4.5.14` (`ASSET_VER = '3026'`, `main` @ `dde885e`) — Security Lockdown, Session Stability, Awaited OTP & Listener Auth Guards (`2026-12-27` – `2026-12-30`)

- **`v4.5.6–v4.5.11` (Features, KOT Relay, Table IDs & Custom Tokens):** Added KOT comment print, full-page Selling Items screen with Executive Overview filter sync & CSV download, scrollable inventory categories, menu long-press multi-select, KOT Save vs Save & Print + `KOT Pending` badge, Dynamic/Normal QR toggle, checkout/print hang fixes, PWA manifest scope fix, strict single-table selection, pinned authoritative table IDs, bill-safe hard refresh on update (`0fe7159`), and removed reserved OIDC claims (`email`, `email_verified`) from RS256 Firebase custom tokens (`dffdad3`, fixing `400 INVALID_CUSTOM_TOKEN`).
- **`v4.5.12` (P0 Security Hardening, 90d Sessions & Ready-for-Billing — `a2575ce` → `7a93717`):** Secret isolation (`private/auth_secrets`, `private/ai_config`), atomic Firestore OTP CAS + 3-attempt locked tombstone, R2 `firestore.rules` & `storage.rules` lockdown + Admin SDK parity routes (`/devices/sync`, `/sessions/sync`, `/staff-sessions/presence`, `/invoices/void`), `90d` Shop JWT with `21d` sliding refresh & `1y` `auth_time` cap, staff-only `logoutStaff()` / PIN lock, post-relogin Floor Server Ready-for-Billing preservation (`'Store Staff'` → `'Floor Server'`), `Cache-Control: no-store` on `/api/health`, and `test_p0_security_durability_hardening.cjs` (`20/20 PASS`).
- **`v4.5.13` (Presence `403` Storm, `401` Guards, `action: 'end'` RBAC & Awaited OTP SMTP — `54c0238`, `65567fc`, `0e4ba39`):**
  - `_sendStaffPresenceBackend()` returns `{ ok, status, skipped?, reason? }`; `registerStaffSessionCloud()` stops retrying immediately on `401`/`403` (fixes 32×250ms retry storm) and calls `stopStaffPresenceHeartbeat({ skipOfflinePing: true })` to silence `visibilitychange`/`beforeunload`/heartbeats; shared `window._billnawStaffTokenMatchesTarget` in `js/core.js` skips mismatched non-admin requests without dropping `x-staff-token`.
  - `billnawFetch` enforces `401` cleanup on `/api/devices/sync`, `/api/sessions/sync`, and `/api/staff-sessions/presence` by parsed pathname, extracts `sentAuthToken` preferring `Authorization` (`callerProvidedAuth` prevents token mixing), fixes `sentStaffToken` race guard, clears elevated-only lane on override `401`, and stops heartbeats inside `wipeClientAuthTokens()`.
  - Fixed Express & Netlify `POST /api/sessions/sync` `action: 'end'` cross-staff termination bypass: verifies payload `staffId` + existing Firestore doc owner in `upsertTenantSessionDoc()` (fails closed `503` on GET/JSON error, `403` on ownerless/`isMaster`/mismatch, strips untrusted extra fields). Verified by `scratch/test_presence_retry_and_401_stop.cjs` (`9/9 PASS`).
  - `sendOtpAsync()` now **awaits** `sendActualOtpEmail()` (preventing Cloud Run post-`200` CPU throttling from causing `TLS handshake timed out` on `smtp.gmail.com:587`), enforces a `12s` overall wall-clock deadline (under Cloudflare's `28s` proxy timeout), closes `transporter` in `finally`, returns HTTP `502` (no `otpTicket`/`devOtp`) on failure, and CAS-guards the `5s` retry cooldown via `currentDocument.updateTime`. Verified by `scratch/test_otp_sync_delivery.cjs` (`3/3 PASS`) + live Cloud Run `3/3` Gmail SMTP deliveries (`09:30:41Z`, `09:32:08Z`, `09:39:36Z`).
- **`v4.5.14` & Final Production Security Lockdown (`d414be2`, `9db6ba2`, `dde885e`, `2026-12-30`):**
  - **Firestore & Storage R2 rules** compiled and released live to `abhi-pro-cafe-pos`.
  - Guarded `attachFirestoreListener()` (showing `PIN Locked` when locked) and `subscribe{Devices,Sessions,Staff}CloudListener()` on `_isFirebaseAuthReadyForListeners()` so zero unauthenticated listeners attach during boot/lock/staff-switch; wrapped `window.detachFirestoreListener()` in `try/catch` before token awaits & `signOut(auth)`; added `sessions`/`staff` to `roleStateUnchanged` (gated on `canStoreData` for `PENDING` devices). Verified by `scratch/test_firestore_listener_auth_guard.cjs` (`5/5 PASS`), `test_phase1_2_multidevice_sync.cjs` (`15/15 PASS`), full `npm test` (`68` scratch suites), and dual `APPROVE`.
  - Enabled **`ENFORCE_ORIGIN_PROXY_SECRET=true`** on Cloud Run **`billnaw-pos-api-00017-4c7`** after fresh Cloudflare Pages deploy `dde885e` (`Pages proxy: 200` / `Direct origin: 403` / `Health check: 200`).
  - Also added CC-BY-4.0 skill adapter `.agents/skills/system-design-primer/` (`7da2d86`).
- **Remaining Optional Backlog:** Add `ORIGIN_PROXY_SECRET` to Cloudflare **Preview** env vars if testing `/api/*` on preview branch URLs; P1 structured JSON `401`/`403` logging, shared rate-limiter/revocation store (before scaling `max-instances > 1`), CSP headers, and PBKDF2 `10k → 210k+`.

---

## 26. 🔥 Firestore Enterprise FinOps Audit & Phased Cost-Elimination Plan (`2026-12-30` – `2026-12-31`)

- **Live Cloud Monitoring Proof (`abhi-pro-cafe-pos`, 30 days, 1 active cafe — Amber & Oak):**
  - Database `ai-studio-billnawcafepos-3ac17879-08c8-4e15-9a3d-a965f7d92fda` has `FREE_TIER: True`, `5.18 MB` storage, `0` Backups, `POINT_IN_TIME_RECOVERY_DISABLED`, `54` deletes, `151.99 MB` Artifact Registry (18 revisions, latest `billnaw-pos-api-00018-dbc`), and `8` Secret Manager secrets.
  - **Root Cause of ~₹400/mo Bill:** Firestore Enterprise Edition bills by **data-size units** (`4 KiB` read/realtime units, `1 KiB` write units). Measured 30-day totals:
    - Direct reads: `35,575` docs → **`1,074,670` read units** (`30.2×`/read ≈ `121 KiB` avg; peak `59,673/d` vs `50k` free).
    - Realtime `onSnapshot`: **`2,656,385` realtime read units** (peak **`240,620/d`** vs `50k` free — **4.8× over**).
    - Writes: `68,422` docs → **`3,025,620` write units** (`44.2×`/write ≈ `44 KiB` avg; peak **`214,006/d`** vs `40k` free — **5.4× over**).
    - Secondary SKU watchpoint: `generativelanguage.googleapis.com` logged **`3,626` Gemini API calls/30d**.
- **6 Code-Level Amplifiers Confirmed (3-Specialist System Design Primer Audit):**
  1. Monolithic `~121 KiB` root doc (`shops/{storeCode}`) storing inline `profile.logo` base64, `history[50]`, `customers[250×10]`, `expenses[100]`, `khata[200]`, `kots[50]`, `menu`, `tables`, `staff`.
  2. Bare `ownerEmail` attached to every sync (`js/core.js:6583`, `server.js:2888`, `api.js:1988`) triggered `needsProfileMerge` + `needsRootRead` (unmasked `GET rootUrl`) + `GET/PATCH private/auth_secrets` on **every** Owner/Admin/Manager table tap.
  3. `firestoreUnsubscribe` attached to the full `121 KiB` root doc for Master/Admin/Manager/Cashier/KDS **and locked Master terminals** (`js/core.js:5835-5836`), fanning out `~30` realtime units/tab on every write.
  4. Unbounded 10-day `subscribeInvoicesCloudListener` (`js/core.js:4872`, no `.limit()`).
  5. `culinary/state` (`server/inventory-service.js:346, 626, 741`) 15s serverless TTL, multi-collection 404 probing, and up to `900 KB` full-blob rewrites.
  6. `server/gemini-service.js` uncached `liveProbe=true` (up to `9` calls), `scan-menu` (up to `12` calls), and `generateDishImage` (up to `6` calls/click).
- **3-Phase Execution Roadmap (Target: `−95%` to `−98%` unit burn → ₹0/mo Free Tier for 1–10 cafes, zero downtime):**
  - **Phase 1 (`perf/finops-phase1-bleed-stop` — COMPLETED, COMMITTED LOCALLY & DUAL-APPROVED, Zero Schema Break, 100% `v4.5.14` Compatible):** Eliminated `ownerEmail` trap + deep-diffed `auth_secrets` with `authSecretsReadOk` fail-closed guard + legacy `profile.ownerEmail` fail-closed `503` guard + revoked staff hash non-resurrection (`_authSecretsAuthoritative`) + explicit `needsKotMerge`; added dynamic `mask.fieldPaths` on `needsRootRead` (preserving `_hasFullSnapshot` safety, `deletedMenuIds` in `needsMenuVersionCheck`, and inline `_runStockDocPatchWithCas()` for stock-only `429 -> 503` fail-closed durability); strengthened bulk (`>5`) `_tableSemanticKey` dedup while keeping 1–5 table writes self-healing; detached all heavy operational listeners (`root`/`invoices`/`tables`/`menu_meta`/`inventory_stock`/`staff`) on locked terminals (including locked Master) & gated `persistAllToFirestore` SDK write; bounded `subscribeInvoicesCloudListener` (`orderBy created_at desc, limit 50` + hardened `recordHighestBillNumber`); raised `TABLE_PERSIST_DEBOUNCE_MS` to `1000ms` (keeping direct `persistTables()` immediate); `inventory-service` 2m TTL + 5m 404 cache with `currentDocument.exists=false` CAS + `<= 200` in-memory `deductionHistory` cap; `gemini-service` 60s `liveProbe` cache + in-flight dedup + 2-model cap + consecutive-`429` break + hashed `clientsCache` keys + protected default-key slots + 1h `FREE_TIER_NO_IMAGE_QUOTA` cache. Verified with `scratch/test_finops_phase1_bleed_stop.cjs` (`6/6 PASS`), full `npm test` (68 suites), `npm run build:pages`, and dual `code-reviewer` + `security-reviewer` **`VERDICT: APPROVE`**.
  - **Phase 2 (`perf/finops-phase2-decouple-root` — COMPLETED, COMMITTED LOCALLY & DUAL-APPROVED, Dual-Write + Client Cutover):** Added `/kots/{kotId}` subcollection dual-write (safeId-keyed dedup, `+60s` clamp) + tiny ~200B `settings/live_meta` version pointer (`profile`/`sub`/`customers`/`khata`/`expenses`/`void` versions; ZERO PII; transition-only `voidVersion` & non-empty guards; locked `write: if false` + `settingId != 'live_meta'` in byte-identical `firestore.rules` === `database/firestore.rules`; bumped in `voidInvoiceWithAuditInFirestore` & `persistSubscriptionToFirestore` with immediate cache sync); upgraded `getInvoicesFromFirestoreREST` to `:runQuery` `created_at DESC` with `rq:` cursor pagination & page-1 legacy fallback; updated `getStoreFromFirestoreREST` (`/tables`, `/kots` `:runQuery`, `?hydrateInvoices=1` `VOID` overlay, `subcollectionHydrationOk` cache guard) & Express/Netlify `generate-statement` (paginated up to 500 + cross-source `voidedIds` exclusion); shipped strict table-only fast path (`0` root ops, `BILLNAW_DISABLE_TABLE_FAST_PATH=true` rollback, `400` primitive-table guard, fail-closed `503` on any non-404 GET failure or Cloud Run `429`, raw timestamp clamp); shipped client `subscribeKotsCloudListener` (`playKdsAudioChime()`), `subscribeLiveMetaListener` (zero-baseline `!snap.exists()`, watched-key role isolation, queued refresh, `REVOKED` full teardown, 10-min subscription backstop), bounded `subscribeSessionsCloudListener` (`orderBy lastActiveAt DESC limit(30)` + server-forced `lastActiveAt: nowIso`), and dropped heavy root `firestoreUnsubscribe` for ALL unlocked stations. Verified with `scratch/test_finops_phase2_decouple_root.cjs` (`6/6 PASS`), all 75 suites + `npm run build:pages`, and dual `APPROVE`. *(Run `firebase deploy --only firestore:rules` alongside rollout to lock `settings/live_meta` writes.)*
  - **Phase 3 (`perf/finops-phase3-read-storm-and-root-retire` — COMPLETED, DUAL-APPROVED, `v4.5.16` / `ASSET_VER = '3028'`):**
    - *Live 48h `v4.5.15` Telemetry Proof (`2026-12-30` – `2027-01-01`, 2 active cafes — `SHOP-AMBEROAK-9AE7` & `SHOP-7PMCAFER-D41C2EB5F1AF`):* Realtime read units dropped **−75% to −83%** (`40k–240k/d → 10k–14k/d`, ₹0 Free Tier), write units dropped **−35% to −53%** (`92k–115k/d → 53k–75k/d`), while direct read units spiked to `77,017/d` (`21,829` read ops) from 3-device simultaneous `&force=1` storms triggered by `getNextUnifiedKotNumber() -> persistProfile()` + `subscribeLiveMetaListener({ forceFull: true })`.
    - *Hotfix A (Read-Storm & KOT Profile Write Elimination):* Removed `persistProfile()` from `getNextUnifiedKotNumber()` (`js/pos.js`) & coalesced duplicate Khata `persistCustomersFirebase()`; replaced `forceFull: true` (`&force=1`) in `subscribeLiveMetaListener` (`js/core.js`) with `{ bypassRealtimeSkip: true, preferRest: true, metaVersion }` + `300–800ms` jitter + exact-match self-echo suppression (`_selfBumpedLiveMetaVersions` on both `dispatchBackendStoreSync` & `/api/invoices/void`, NEVER suppressing `subVersion`); added `{ promise, startedAt, requiredMetaTs }` single-flight `_storeReadInFlight` coalescing + concurrent write-through race guard + `STORE_CACHE_TTL_MS = 60000` + true 100-entry LRU `_setBoundedStoreMemoryCache` (`server/sync-service.js`); added DoS-clamped `?metaVersion=` + isolated per-caller `sync_force_` / `sync_meta_` rate limits (`server.js`, `netlify/functions/api.js`) and outside-top-50 void cache guard (`voidInvoiceWithAuditInFirestore`, `persistSubscriptionToFirestore`).
    - *Phase 3A (Retire Root `tables`/`history`/`kots` Duplication):* Dynamic rollback flag `BILLNAW_KEEP_ROOT_DUPLICATION !== 'true'` (default retired): removed `tables`/`history`/`kots` from BOTH `rootMaskSet` AND `needsRootRead` (`0` root GET/PATCH ops on checkouts & KOTs!); parallel pre-write subcollection baseline reads (`tablesPreReadPromise`, `invoicesPreReadPromise`, `kotsPreReadPromise`) with strict `sanitizeSafeInvoiceId()` (blocking `.`/`..` traversal), fail-closed `503` on transient GET failures, chunked out-of-top-50 sensitive invoice checks, `currentDocument.exists=false` on unverified bulk creates + `409/412` conflict stripping from cache, `CANCELLED` parity in `_isServerOrderVoid`, and cold-container 10-min KOT cutoff; awaited `criticalSubdocTasks` contract (ZERO fake `200`, Cloud Run `429 -> 503` fail-closed, explicit `_pendingQuota{Table,Invoice,Kot}Ids` durable recovery flushing, partial-success cache preservation without bumping `live_meta`); forced `/kots` & `/invoices` subcollection hydration over stale Phase-2 root arrays (`VOID`/`CANCELLED`/edit/WA-meta + terminal `SERVED`/`CANCELLED` KOT priority + `latestSubdocUpdatedMs` across all 3 subcollections); trimmed `inventory_stock/levels` `appliedOrderIds` from `200 → 60`.
    - *Phase 3B (Cloud Run Disk Bypass):* Skipped synchronous `/tmp/stores_state_cache.json` `writeFileSync` on Cloud Run (`K_SERVICE`/`K_REVISION`) for normal writes while preserving disk writes during `_quotaFallbackActive` and recovery (`hadQuotaFallback`).
    - *Verification:* `scratch/test_finops_phase3_retire_duplication.cjs` (`8/8 PASS`), full **72-suite `npm test`**, `npm run build:pages`, rules/SW byte parity, and dual `code-reviewer` + `security-reviewer` **`VERDICT: APPROVE`** (`0` CRITICAL/HIGH/MEDIUM). *(Phase 3C backlog: post-soak legacy root field cleanup script, R2 `profile.logo` offload, and `culinary/state` audit split.)*
- **Other Active/Locked Workstreams:**
  - `fix/pos-restock-badge-patch` (`5f9e650`, committed locally & ancestor of `perf/finops-phase1-bleed-stop`, dual-approved): fixes POS in-place restock `.stock-indicator` / `.stock-badge` / `.stock-pill`, `stockQty ?? stock` consistency, stale bulk flags, and server/client `stockUpdatedAt` LWW + `canDeleteStockLevels` RBAC.
  - Indian Legal Compliance & Subscription Plans (deferred, `/grill-me` locked): Abhijit Modak trading as Billnaw (Sole Proprietorship, Gopalnagar Palla Road, North 24 Parganas, WB 743262, Bongaon jurisdiction, `abhijitmodakbusiness@gmail.com`, non-GST Sec. 22 Bill of Supply), `Starter ₹899/yr` (1 device + cloud backup + 1 trial AI scan), `Pro ₹1,499/yr` (2 devices + live sync + 2 AI scans/mo + `₹499/device` co-terminating add-on), 14-day Pro trial, `Legacy / Complimentary` grandfathering for existing shops, manual QR + UTR activation, 1-click Cancel Anytime + 7-day first-time refund + 30-day Read-Only export window (2 PRs: legal pages/DPDP first, plan UI second).
