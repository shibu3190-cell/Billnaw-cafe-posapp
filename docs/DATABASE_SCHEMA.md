# BILLNAW CAFE POS — DATABASE SCHEMA SPECIFICATION

> Target Engine: Google Cloud Firestore (`asia-southeast1`, Named DB `ai-studio-billnawcafepos-3ac17879-08c8-4e15-9a3d-a965f7d92fda`) | Isolation: Multi-Tenant Scoped by Store Code (`storeCode` / `cafe_id`) | Version: 2.5.0 (`v4.5.14` / `ASSET_VER = '3026'`, R2 Rules Live)

> **Live Production vs. Target Spec Note:** Section 1 below reflects the active production Firestore hierarchy (`shops/{code}`, `cafes/{code}`, `clients/{code}` + `clients/_auth/users/{email}`), while Section 2 preserves the normalized TypeScript reference interfaces for each entity domain.

---

## 1. MULTI-TENANCY & LIVE PRODUCTION DATA ARCHITECTURE

Production tenant data supports `shops/{storeCode}` (primary), `cafes/{cafe_id}`, and `clients/{storeCode}` resolved via shared auth helpers, with tenant-scoped subcollections isolating real-time traffic from legacy root metadata:

```text
/shops/{storeCode}  (also mirrored / resolved for cafes/{cafe_id}, clients/{storeCode})
  ├── (root doc)              # Store config, ownerEmail, normalizedOwnerEmail, settings, menu, customers,
  │                           # expenses, categories, loyalty, kots (capped at 50, server-side LWW merged);
  │                           # dual-write legacy tables/history to be phased out after v4.5.4+
  ├── tables/{tableId}        # Individual table states (status, cart, tableSessionId, clearedSessionId, clearedAt, kotPrintedMap, addonAddedAt, updatedAt)
  ├── invoices/{invId}        # Immutable settled billing ledger & item totals
  ├── reports/{date}          # Daily operational aggregates & Z-report summaries
  ├── inventory_stock/levels  # POS stock item levels (atomic per-item merge updates)
  ├── menu_meta/version       # Light version token to trigger menu pull only on menu edits
  ├── staff/{staffId}         # Staff records with salted SHA-256 PIN hashes & RBAC roles
  ├── devices/{deviceId}      # Approved terminals, active/revoked status, lastHeartbeat (Admin SDK write-only under R2 rules)
  ├── sessions/{sessionId}    # Active terminal/staff session records (owner-checked action='end'; Admin SDK write-only)
  ├── staffSessions/{sessId}  # 24-hour shift locks & active presence (Admin SDK write-only under R2 rules)
  ├── private/auth_secrets    # Isolated PIN hashes & salts (client read/write forbidden under R2 rules)
  ├── private/ai_config       # Isolated custom BYOK Gemini API key (client read/write forbidden under R2 rules)
  ├── quota/menu_scans        # Monthly Gemini OCR scan usage counters & reset timestamps (client write forbidden)
  ├── print_queue/{jobId}     # Remote KOT-only print relay queue (jobType == 'KOT'; billing keys forbidden at rules + consumer)
  └── culinary/state          # Durable Culinary Inventory (materials, subRecipes, recipes, POs, wastage,
                              # transfers, culinaryVersion, orderEditVersions; CAS updateTime persisted;
                              # opt-in zero-load mode -> 0 calls/writes for existing 0-recipe shops;

# Auth-internal (strict zero client access under firestore.rules)
/clients/_auth/users/{email}        # Fast owner email -> storeCode reverse index
/clients/_auth/otp/{emailHash}      # Atomic CAS OTP records (3-attempt locked tombstone, generation & purpose binding)
/clients/_auth/otp_tickets/{hash}   # Single-use ticket consumption tombstones (currentDocument.exists=false)
                              # version-stamped ETag/304 lazy sync for Admin/Manager only, 0 Waiter reads)

/clients/_auth/users/{email}  # Reverse index mapping ownerEmail -> storeCode for fast Fix #4 legacy recovery
```

Security guarantees (enforced identically by `firestore.rules` and `database/firestore.rules`):
1. One store can never read or query another store's documents (`request.auth.token.cafe_id` / `storeCode` scoped).
2. Staff terminals obtain short-lived RS256 Firebase Custom Tokens minted after device validation (`GET /api/auth/firebase-token`).
3. Settled `invoices/{invId}` documents disallow client `DELETE` operations; **deployed live (`2026-12-07`)** `firestore.rules` == `database/firestore.rules` enforces `isWithin30DayEditWindow()` + `isIsoDateStringWithin30Days()` (supporting ISO-8601 `created_at` strings & numeric timestamps) and `isValidInvoiceCreate()` date upper bounds, while **deployed live (`2026-12-07`)** `storage.rules` == `database/storage.rules` covers `/cafes/{cafeId}`, `/shops/{shopId}`, and `/clients/{clientId}` (`id != '_auth'`) with `isReservedFolder()` blocking OR-semantics bypass on `invoices`/`logos`/`reports`.

### 1.1 Media Offload & Multi-App Hub Isolation (Approved Migration Plan `2026-12-02`)
- **Cloudflare R2 (`*.r2.dev`) Public Media Offload (Phase 3):** Currently `/api/food-images/upload` returns inline `data:image/` strings while `sanitizeMenuItemForStorage()` strips >2,048 chars back to Unsplash, and `profile.logo` (`<= 35.8 KB`) still sits inside `/shops/{storeCode}`. Under the migration plan, authenticated server uploads store WebP dish images & logos in R2 under non-guessable UUID keys (`/stores/{storeCode}/menu/{uuid}.webp`) and save only short `https://` URLs in Firestore—keeping private `/invoices` and `/reports` strictly inside Firestore.
- **Multi-App Hub Isolation (Phase 5):** Existing POS database `ai-studio-billnawcafepos-3ac17879-08c8-4e15-9a3d-a965f7d92fda` stays strictly isolated to Billnaw POS (`appId: "pos"`). Each future app under Firebase project `abhi-pro-cafe-pos` gets its own **Named Firestore Database** plus `appId` JWT claim checks in `server/auth-service.js` and `firestore.rules` to prevent cross-app tenant/token replay.

---

## 2. DETAILED DOCUMENT SCHEMAS

### 2.1. Tenant Profile (`/cafes/{cafe_id}`)
```typescript
interface CafeTenantDocument {
  cafe_id: string;              // e.g. "cafe_billnaw_kolkata_01"
  name: string;                 // e.g. "Billnaw Artisan Cafe"
  address: string;
  phone: string;
  email: string;                // Owner account email
  owner_uid: string;            // Firebase Auth UID
  gstin: string;                // e.g. "19AAAAA0000A1Z5"
  fssai: string;                // 14-digit FSSAI license number
  tax_config: {
    gst_mode: "INCLUSIVE" | "EXCLUSIVE";
    default_gst_rate: number;   // 5, 12, or 18 percent
    cgst_rate: number;          // Half of GST rate
    sgst_rate: number;          // Half of GST rate
  };
  table_config: {
    total_tables: number;       // default 5, up to 60
    prefix: string;             // "T" or "Table "
    unpaid_alert_mins: number;  // 15 minutes
  };
  terminal_config: {
    start_invoice_no: number;   // 1001
    invoice_prefix: string;     // "BN"
  };
  // Opt-In Zero-Load Culinary Sync Metadata (v4.5.5+)
  culinaryEnabled?: boolean;    // Auto-detected; false skips all /api/inventory/* calls for existing shops
  culinaryHasRecipes?: boolean; // Enables POS recipe deduction & edit-bill delta only when >=1 recipe exists
  culinaryVersion?: number;     // Monotonic server stamp for ETag/304 & cross-tab BroadcastChannel sync
  created_at: string;           // ISO 8601
  updated_at: string;
}
```

### 2.2. Staff & Cashier RBAC (`/cafes/{cafe_id}/staff/{staff_id}`)
```typescript
interface StaffDocument {
  staff_id: string;             // e.g. "stf_01"
  name: string;                 // "Rahul Sharma"
  role: "ADMIN" | "MANAGER" | "CASHIER" | "WAITER";
  phone: string;
  pin_salt: string;             // 16-byte hex salt
  pin_hash: string;             // SHA-256(PIN + pin_salt) - NEVER plain text
  status: "ACTIVE" | "INACTIVE";
  permissions: {
    can_apply_discount: boolean;
    can_void_invoice: boolean;
    can_manage_menu: boolean;
    can_view_reports: boolean;
  };
  created_at: string;
  updated_at: string;
}
```

### 2.3. Granular Table Concurrency (`/cafes/{cafe_id}/tables/{table_id}`)
*Replaces monolithic `tablesInfo` blob with independent row-level table documents.*
```typescript
interface TableDocument {
  table_id: string;             // "T1", "T2", ... "T60"
  table_number: number;         // 1..60
  floor_id: string;             // "Ground Floor", "Mezzanine"
  capacity: number;             // Seats
  status: "AVAILABLE" | "OCCUPIED_DRAFT" | "KOT_SENT" | "SERVED" | "BILLED" | "PAID_CLOSED";
  active_bill_id: string | null;// Links to current in-flight invoice or null
  active_cart: {
    items: Array<{
      item_id: string;
      name: string;
      qty: number;
      price_paise: number;     // Integer paise
      kot_sent: boolean;
    }>;
    subtotal_paise: number;
    discount_paise: number;
    note?: string;
  };
  occupied_at: string | null;
  last_activity_at: string;
  version: number;              // Optimistic concurrency counter
}
```

### 2.4. Settled Invoice Ledger (`/cafes/{cafe_id}/invoices/{invoice_id}`)
*Strict Anti-Tampering Invariant: DELETE is forbidden. Transitions only to VOID.*
```typescript
interface InvoiceDocument {
  invoice_id: string;           // UUIDv4 (client_invoice_id)
  bill_no: string;              // Deterministic format: "BN-T1-261027-0042"
  cafe_id: string;
  terminal_id: string;          // e.g. "T1"
  table_id: string | "TAKEAWAY";
  customer_id: string | null;
  customer_name: string;
  customer_phone: string;
  cashier_id: string;
  cashier_name: string;
  
  // Financials in Integer Paise (Zero Floating-Point Error)
  items: Array<{
    item_id: string;
    name: string;
    category: string;
    hsn_code: string;
    qty: number;
    unit_price_paise: number;
    item_subtotal_paise: number;
    gst_rate: number;           // e.g. 5
    cgst_paise: number;
    sgst_paise: number;
  }>;
  gross_subtotal_paise: number;
  discount_paise: number;
  discount_type: "NONE" | "PERCENT" | "FIXED";
  discount_rate: number;
  taxable_subtotal_paise: number;
  cgst_paise: number;
  sgst_paise: number;
  roundoff_paise: number;
  final_total_paise: number;    // Exactly equals taxable + cgst + sgst + roundoff
  
  // Payment settlement
  payment_mode: "CASH" | "UPI" | "CARD" | "KHATA" | "SPLIT";
  tendered_paise: number;
  change_paise: number;
  khata_recorded: boolean;
  
  // Audit Trail & Status Lifecycle
  status: "PAID" | "VOID";
  editVersion?: number;         // Monotonic settled-bill revision counter (incremented on Manager/Admin edits)
  editHistory?: Array<{         // Server-validated append-only audit trail (capped at 20 entries)
    editVersion: number;
    editedAt: number;
    editedBy: string;
    editedByRole: string;       // Bound from verified server staff/owner JWT role
    previousAmount: number;
    newAmount: number;
    reason?: string;
    summary: string;
  }>;
  void_audit?: {
    void_reason: string;        // Mandatory
    voided_by_staff_id: string; // Must have can_void_invoice permission
    voided_by_name: string;
    voided_at: string;
  };
  
  printed: boolean;             // True if successfully sent to thermal printer
  synced_to_sheets: boolean;
  created_at: string;
  updated_at: string;
}
```

### 2.5. Kitchen Order Ticket (`/cafes/{cafe_id}/kot/{kot_id}` — Reference Interface)
> **Live Production Storage Note:** Active KDS KOTs are currently persisted in `localStorage.billnaw_active_kots` and root `/shops/{storeCode}.kots` (capped at 50, server-side LWW merged by `kot_id` in `server/sync-service.js`), while remote waiter-to-cashier print jobs use `/shops/{storeCode}/print_queue/{jobId}`. Dedicated `/kots` subcollection listeners are tracked in Priority 4.
```typescript
interface KotDocument {
  kot_id: string;               // UUIDv4
  kot_number: number;           // Daily incrementing counter
  table_id: string;
  biller_name: string;
  items: Array<{
    item_id: string;
    name: string;
    qty: number;
    notes?: string;
  }>;
  status: "ACTIVE" | "CANCELLED";
  cancellation_reason?: string;
  cancelled_by?: string;
  created_at: string;
}
```

### 2.6. Commissary Raw Materials & Recipes
```typescript
interface RawMaterialDocument {
  material_id: string;
  name: string;                 // "Full Cream Milk", "Basmati Rice"
  category: "Dairy" | "Spices" | "Produce" | "Poultry" | "Grain";
  unit: "KG" | "LITER" | "UNIT" | "GRAM" | "ML";
  current_stock: number;        // Float for volume/weight
  min_threshold: number;
  unit_cost_paise: number;      // Cost per standard unit
  supplier_name?: string;
  last_restocked_at: string;
}

interface RecipeDocument {
  recipe_id: string;
  menu_item_id: string;
  yield_qty: number;
  ingredients: Array<{
    material_id: string;
    material_name: string;
    portion_qty: number;
    unit: string;
  }>;
  computed_food_cost_paise: number;
  selling_price_paise: number;
  margin_percent: number;
}
```

---

## 3. FIRESTORE & STORAGE SECURITY RULES ARCHITECTURE (LIVE DEPLOYED `2026-12-07`)

> **Authoritative Deployed Files:** [firestore.rules](../firestore.rules) (`== database/firestore.rules`, deployed to named DB `ai-studio-billnawcafepos-3ac17879-08c8-4e15-9a3d-a965f7d92fda`) and [storage.rules](../storage.rules) (`== database/storage.rules`, deployed to `abhi-pro-cafe-pos.firebasestorage.app`). Both cover `/shops/{storeId}`, `/cafes/{cafeId}`, and `/clients/{clientId}` while blocking `_auth`, enforcing `preservesOwnerEmailOnUpdate()`, `isValidInvoiceCreate()`, `isWithin30DayEditWindow()` (`isIsoDateStringWithin30Days()`), KOT-only `print_queue` (`hasNoBillingFields()`), and Storage `isReservedFolder()` anti-OR-bypass rules. The snippet below is the simplified conceptual baseline:

```javascript
rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    
    // Multi-tenant barrier function
    function isTenantStaff(cafeId) {
      return request.auth != null && 
        (request.auth.token.cafe_id == cafeId || request.auth.uid == get(/databases/$(database)/documents/cafes/$(cafeId)).data.owner_uid);
    }
    
    function isTenantAdmin(cafeId) {
      return request.auth != null && 
        (request.auth.token.role == 'ADMIN' && request.auth.token.cafe_id == cafeId);
    }

    match /cafes/{cafeId} {
      allow read: if isTenantStaff(cafeId);
      allow write: if isTenantAdmin(cafeId);

      // Invoices: STRICT ANTI-TAMPERING
      match /invoices/{invoiceId} {
        allow read: if isTenantStaff(cafeId);
        allow create: if isTenantStaff(cafeId);
        
        // FORBID PERMANENT DELETION
        allow delete: if false;
        
        // UPDATE only allowed for transitioning status to VOID with mandatory audit fields
        allow update: if isTenantStaff(cafeId) &&
          resource.data.status == 'PAID' &&
          request.resource.data.status == 'VOID' &&
          request.resource.data.void_audit.void_reason is string &&
          request.resource.data.void_audit.voided_by_staff_id is string &&
          request.resource.data.void_audit.voided_at is string;
      }

      // Individual Tables (Row-level concurrency)
      match /tables/{tableId} {
        allow read, write: if isTenantStaff(cafeId);
      }

      // KOT Tickets
      match /kot/{kotId} {
        allow read, create: if isTenantStaff(cafeId);
        allow delete: if false; // KOT cancellations are status updates
        allow update: if isTenantStaff(cafeId);
      }

      // Menu, Inventory, Customers
      match /{allChildren=**} {
        allow read: if isTenantStaff(cafeId);
        allow write: if isTenantStaff(cafeId);
      }
    }
  }
}
```
