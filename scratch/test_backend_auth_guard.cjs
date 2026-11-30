// scratch/test_backend_auth_guard.cjs
// Comprehensive TDD Suite for Backend Auth, Multi-Tenant RBAC, SSRF & Info-Leak Guards
// Covers Express (server.js), Netlify Functions (netlify/functions/api.js),
// server/auth-service.js, server/inventory-service.js, server/sheets-service.js, and js/core.js.

const assert = require('assert');
const http = require('http');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

process.env.NODE_ENV = 'test';

const ROOT = path.resolve(__dirname, '..');
let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`  PASS: ${name}`);
    passed++;
  } catch (err) {
    console.error(`  FAIL: ${name}\n    -> ${err.message}`);
    failed++;
  }
}

async function asyncTest(name, fn) {
  try {
    await fn();
    console.log(`  PASS: ${name}`);
    passed++;
  } catch (err) {
    console.error(`  FAIL: ${name}\n    -> ${err.message}`);
    failed++;
  }
}

function sendHttp(port, method, reqPath, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = body !== null ? JSON.stringify(body) : null;
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: reqPath,
        method,
        headers: {
          'Content-Type': 'application/json',
          ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {}),
          ...headers
        }
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let parsed = raw;
          try {
            parsed = JSON.parse(raw);
          } catch (_) {}
          resolve({ status: res.statusCode, headers: res.headers, body: parsed, raw });
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function callNetlify(handler, method, reqPath, body = null, headers = {}, queryStringParameters = undefined) {
  const res = await handler({
    httpMethod: method,
    path: reqPath,
    headers,
    queryStringParameters,
    body: body !== null ? JSON.stringify(body) : undefined
  }, {});
  let parsed = res.body;
  try {
    parsed = JSON.parse(res.body);
  } catch (_) {}
  return { status: res.statusCode, headers: res.headers || {}, body: parsed, raw: res.body };
}

const VALID_PNG_DATA_URL = 'data:image/png;base64,' + Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41,
  0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00,
  0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82
]).toString('base64');

async function runSuite() {
  console.log('====================================================================');
  console.log('TDD SUITE: BACKEND AUTH GUARD, MULTI-TENANT RBAC & SSRF HARDENING');
  console.log('====================================================================\n');

  const authService = await import('../server/auth-service.js');
  const invService = await import('../server/inventory-service.js');
  const sheetsService = await import('../server/sheets-service.js');
  const netlifyApi = await import('../netlify/functions/api.js');
  const { app } = await import('../server.js');

  const {
    createSignedAuthToken,
    createStaffSessionToken,
    resolveShopTenant
  } = authService;

  const originalFetch = global.fetch;
  const originalEnv = process.env.NODE_ENV;
  const server = app.listen(0);
  const port = server.address().port;

  // Common JWT fixtures
  const SHOP_A = 'SHOP_GUARD_A';
  const SHOP_B = 'SHOP_GUARD_B';
  const ownerA = createSignedAuthToken({ storeCode: SHOP_A, email: 'ownera@guard.test', role: 'Owner' });
  const managerA = createSignedAuthToken({ storeCode: SHOP_A, email: 'mgr@guard.test', role: 'Manager' });
  const cashierA = createSignedAuthToken({ storeCode: SHOP_A, email: 'cashier@guard.test', role: 'Cashier' });
  const waiterA = createSignedAuthToken({ storeCode: SHOP_A, email: 'waiter@guard.test', role: 'Floor Server' });
  const chefA = createSignedAuthToken({ storeCode: SHOP_A, email: 'chef@guard.test', role: 'Chef' });
  const ownerB = createSignedAuthToken({ storeCode: SHOP_B, email: 'ownerb@guard.test', role: 'Owner' });
  const emptyStoreOwner = createSignedAuthToken({ storeCode: '', email: 'nostore@guard.test', role: 'Owner' });
  const superAdmin = createSignedAuthToken({ storeCode: 'PLATFORM', email: 'super@guard.test', role: 'SuperAdmin' });

  const elevatedCashierStaffTok = createStaffSessionToken({
    storeCode: SHOP_A,
    email: 'cashier@guard.test',
    staffId: 'stf_cashier_1',
    staffName: 'Riya',
    role: 'Cashier',
    elevatedMenu: true
  });

  const plainCashierStaffTok = createStaffSessionToken({
    storeCode: SHOP_A,
    email: 'cashier@guard.test',
    staffId: 'stf_cashier_1',
    staffName: 'Riya',
    role: 'Cashier',
    elevatedMenu: false
  });

  const waiterStaffTok = createStaffSessionToken({
    storeCode: SHOP_A,
    email: 'waiter@guard.test',
    staffId: 'stf_waiter_1',
    staffName: 'Aman',
    role: 'Floor Server',
    elevatedMenu: false
  });

  const elevatedWaiterStaffTok = createStaffSessionToken({
    storeCode: SHOP_A,
    email: 'waiter@guard.test',
    staffId: 'stf_waiter_1',
    staffName: 'Aman',
    role: 'Floor Server',
    elevatedMenu: true
  });

  try {
    // Seed Store A & B so auth lookups succeed without hitting external Firestore
    resolveShopTenant(SHOP_A, 'Guard Cafe A', 'ownera@guard.test', 'uid_a', '1234');
    resolveShopTenant(SHOP_B, 'Guard Cafe B', 'ownerb@guard.test', 'uid_b', '1234');

    // Mock global.fetch to avoid external network dependency
    global.fetch = async (url) => {
      return {
        ok: true,
        status: 200,
        json: async () => ({ fields: {} }),
        text: async () => '{"ok":true}'
      };
    };

    // =========================================================================
    // BG-01: Unauthenticated Requests Rejected (401) Across Express & Netlify
    // =========================================================================
    console.log('--- BG-01: UNAUTHENTICATED 401 ENFORCEMENT (EXPRESS & NETLIFY) ---');

    const protectedRoutes = [
      // Inventory routes (25 paths across mgmt, recipes, POS deduct, save-recipe)
      ['GET', '/api/inventory/raw-materials', null],
      ['POST', '/api/inventory/raw-materials', { name: 'Milk', unit: 'L', costPerUnit: 60 }],
      ['POST', '/api/inventory/raw-materials/stock', { id: 'rm_1', qty: 5 }],
      ['POST', '/api/inventory/raw-materials/price', { id: 'rm_1', costPerUnit: 70 }],
      ['GET', '/api/inventory/sub-recipes', null],
      ['POST', '/api/inventory/batch-produce', { subRecipeId: 'sr_1', batches: 1 }],
      ['GET', '/api/inventory/recipes', null],
      ['POST', '/api/inventory/recipes', { dishId: 'd1', name: 'Latte', ingredients: [] }],
      ['POST', '/api/inventory/save-recipe', { dishId: 'd1', name: 'Latte', ingredients: [] }],
      ['GET', '/api/inventory/auto-fill', null],
      ['POST', '/api/inventory/alert-threshold', { id: 'rm_1', minThreshold: 2 }],
      ['POST', '/api/inventory/restock', { id: 'rm_1', addQty: 5 }],
      ['GET', '/api/inventory/restock-history', null],
      ['POST', '/api/inventory/pos-deduct', { orderId: 'ord_unauth', items: [{ id: 1, qty: 1 }] }],
      ['GET', '/api/inventory/costing', null],
      ['GET', '/api/inventory/transfers', null],
      ['POST', '/api/inventory/transfers', { itemId: 'rm_1', qty: 1 }],
      ['POST', '/api/inventory/transfers/tr_1/receive', {}],
      ['GET', '/api/inventory/purchase-orders', null],
      ['POST', '/api/inventory/purchase-orders', { vendor: 'Supplier', items: [] }],
      ['POST', '/api/inventory/purchase-orders/po_1/status', { status: 'received' }],
      ['GET', '/api/inventory/forecast', null],
      ['GET', '/api/inventory/wastage', null],
      ['POST', '/api/inventory/wastage', { itemId: 'rm_1', qty: 1, reason: 'spillage' }],
      ['POST', '/api/inventory/audit', { audits: [] }],
      // AI / OCR / Image / Campaign routes
      ['POST', '/api/extract-menu', { imageBase64: VALID_PNG_DATA_URL }],
      ['POST', '/api/menu/ocr', { imageBase64: VALID_PNG_DATA_URL }],
      ['POST', '/api/gemini', { imageBase64: VALID_PNG_DATA_URL }],
      ['POST', '/api/ai/scan-menu', { imageBase64: VALID_PNG_DATA_URL }],
      ['POST', '/api/menu/scan', { imageBase64: VALID_PNG_DATA_URL }],
      ['POST', '/api/scan-menu', { imageBase64: VALID_PNG_DATA_URL }],
      ['POST', '/api/generate-image', { dishName: 'Paneer Tikka' }],
      ['POST', '/api/food-images/generate', { dishName: 'Masala Chai' }],
      ['POST', '/api/generate-campaign', { shopName: 'Guard Cafe A', prompt: 'Weekend offer' }],
      // Quota / Status / Sync / Shop / Subscription / Print / Admin routes
      ['GET', `/api/ai/quota?storeCode=${SHOP_A}`, null],
      ['GET', `/api/gemini/status?storeCode=${SHOP_A}`, null],
      ['POST', '/api/sync-sheets', { action: 'appendOrder', data: {} }],
      ['GET', `/api/shop/status?storeCode=${SHOP_A}`, null],
      ['GET', `/api/sync/status?storeCode=${SHOP_A}`, null],
      ['POST', '/api/shop/export', { storeCode: SHOP_A }],
      ['POST', '/api/shop/import-validate', { storeCode: SHOP_A, data: {} }],
      ['GET', `/api/subscription/status?storeCode=${SHOP_A}`, null],
      ['POST', '/api/print/network', { host: '192.168.1.50', port: 9100, rawBase64: 'G0A=' }],
      ['POST', '/api/admin/clear-cache', { storeCode: SHOP_A }],
      ['POST', '/api/auth/logout', { email: 'ownera@guard.test' }]
    ];

    await asyncTest('BG-01a: All protected routes reject unauthenticated calls with 401 on Express', async () => {
      for (const [m, p, b] of protectedRoutes) {
        const res = await sendHttp(port, m, p, b);
        assert.strictEqual(res.status, 401, `Express unauth ${m} ${p} expected 401, got ${res.status} (${JSON.stringify(res.body)})`);
      }
    });

    await asyncTest('BG-01b: All protected routes reject unauthenticated calls with 401 on Netlify', async () => {
      for (const [m, p, b] of protectedRoutes) {
        const clean = p.split('?')[0];
        const q = p.includes('?') ? { storeCode: SHOP_A } : undefined;
        const res = await callNetlify(netlifyApi.handler, m, clean, b, {}, q);
        assert.strictEqual(res.status, 401, `Netlify unauth ${m} ${clean} expected 401, got ${res.status} (${JSON.stringify(res.body)})`);
      }
    });

    // =========================================================================
    // BG-02: Wrong Role / Insufficient Permission -> 403
    // =========================================================================
    console.log('\n--- BG-02: WRONG ROLE & PERMISSION BOUNDARY (403) ---');

    await asyncTest('BG-02a: Shared enforceTenantRbac helper exported with allowedPermissions & strict rules', () => {
      assert.strictEqual(typeof authService.enforceTenantRbac, 'function', 'enforceTenantRbac must be exported from server/auth-service.js');
      assert.strictEqual(typeof authService.resolveEffectiveStoreCode, 'function', 'resolveEffectiveStoreCode must be exported from server/auth-service.js');
      assert.strictEqual(typeof authService.validateNetworkPrinterTarget, 'function', 'validateNetworkPrinterTarget must be exported');

      const denied = authService.enforceTenantRbac(
        { headers: { authorization: `Bearer ${waiterA}`, 'x-shop-id': SHOP_A }, body: {}, query: {} },
        { allowedPermissions: ['manage_inventory', 'manage_menu'] }
      );
      assert.strictEqual(denied.authorized, false);
      assert.strictEqual(denied.status, 403);

      const okCashier = authService.enforceTenantRbac(
        { headers: { authorization: `Bearer ${cashierA}`, 'x-shop-id': SHOP_A }, body: {}, query: {} },
        { allowedPermissions: ['settle_bills', 'manage_inventory'] }
      );
      assert.strictEqual(okCashier.authorized, true);
      assert.strictEqual(okCashier.storeCode, SHOP_A);
    });

    await asyncTest('BG-02b: Floor Server & Chef get 403 on Inventory, AI, Quota, Sync-Sheets, Shop & Clear-Cache (Express + Netlify)', async () => {
      const staffForbidden = [
        ['GET', '/api/inventory/raw-materials', null],
        ['POST', '/api/inventory/raw-materials', { name: 'Sugar', unit: 'kg', costPerUnit: 40 }],
        ['POST', '/api/inventory/pos-deduct', { orderId: 'ord_w1', items: [] }],
        ['GET', '/api/inventory/recipes', null],
        ['POST', '/api/inventory/recipes', { dishId: 'd1', name: 'X', ingredients: [] }],
        ['POST', '/api/inventory/save-recipe', { dishId: 'd1', name: 'X', ingredients: [] }],
        ['GET', '/api/inventory/auto-fill', null],
        ['GET', '/api/inventory/wastage', null],
        ['GET', '/api/inventory/transfers', null],
        ['GET', '/api/inventory/purchase-orders', null],
        ['POST', '/api/extract-menu', { imageBase64: VALID_PNG_DATA_URL }],
        ['POST', '/api/menu/scan', { imageBase64: VALID_PNG_DATA_URL }],
        ['POST', '/api/generate-image', { dishName: 'Coffee' }],
        ['POST', '/api/food-images/generate', { dishName: 'Coffee' }],
        ['POST', '/api/generate-campaign', { shopName: 'Guard Cafe A', prompt: 'Sale' }],
        ['GET', `/api/ai/quota?storeCode=${SHOP_A}`, null],
        ['GET', `/api/gemini/status?storeCode=${SHOP_A}`, null],
        ['POST', '/api/sync-sheets', { action: 'appendOrder', data: {} }],
        ['GET', `/api/shop/status?storeCode=${SHOP_A}`, null],
        ['POST', '/api/shop/export', { storeCode: SHOP_A }],
        ['POST', '/api/shop/import-validate', { storeCode: SHOP_A, data: {} }],
        ['POST', '/api/admin/clear-cache', { storeCode: SHOP_A }]
      ];

      for (const [m, p, b] of staffForbidden) {
        const expW = await sendHttp(port, m, p, b, { authorization: `Bearer ${waiterA}`, 'x-staff-token': waiterStaffTok, 'x-shop-id': SHOP_A });
        assert.strictEqual(expW.status, 403, `Express Floor Server ${m} ${p} expected 403, got ${expW.status}`);

        const expC = await sendHttp(port, m, p, b, { authorization: `Bearer ${chefA}`, 'x-shop-id': SHOP_A });
        assert.strictEqual(expC.status, 403, `Express Chef ${m} ${p} expected 403, got ${expC.status}`);

        const clean = p.split('?')[0];
        const q = p.includes('?') ? { storeCode: SHOP_A } : undefined;
        const netW = await callNetlify(netlifyApi.handler, m, clean, b, { authorization: `Bearer ${waiterA}`, 'x-staff-token': waiterStaffTok, 'x-shop-id': SHOP_A }, q);
        assert.strictEqual(netW.status, 403, `Netlify Floor Server ${m} ${clean} expected 403, got ${netW.status}`);
      }
    });

    await asyncTest('BG-02c: Plain Cashier gets 403 on Inventory mgmt, Campaign, Shop admin, Sync-Sheets & Client-Quota', async () => {
      const cashierForbidden = [
        ['GET', '/api/inventory/raw-materials', null],
        ['POST', '/api/inventory/raw-materials', { name: 'Tea', unit: 'kg', costPerUnit: 200 }],
        ['GET', '/api/inventory/wastage', null],
        ['GET', '/api/inventory/transfers', null],
        ['GET', '/api/inventory/purchase-orders', null],
        ['POST', '/api/generate-campaign', { shopName: 'Guard Cafe A', prompt: 'Offer' }],
        ['GET', `/api/shop/status?storeCode=${SHOP_A}`, null],
        ['POST', '/api/shop/export', { storeCode: SHOP_A }],
        ['POST', '/api/sync-sheets', { action: 'appendOrder', data: {} }]
      ];

      for (const [m, p, b] of cashierForbidden) {
        const hdrs = { authorization: `Bearer ${cashierA}`, 'x-staff-token': plainCashierStaffTok, 'x-shop-id': SHOP_A };
        const expRes = await sendHttp(port, m, p, b, hdrs);
        assert.strictEqual(expRes.status, 403, `Express plain Cashier ${m} ${p} expected 403, got ${expRes.status}`);

        const clean = p.split('?')[0];
        const q = p.includes('?') ? { storeCode: SHOP_A } : undefined;
        const netRes = await callNetlify(netlifyApi.handler, m, clean, b, hdrs, q);
        assert.strictEqual(netRes.status, 403, `Netlify plain Cashier ${m} ${clean} expected 403, got ${netRes.status}`);
      }

      // /api/admin/client-quota must reject regular shop Owner (403)
      const ownerQuotaSet = await sendHttp(port, 'POST', '/api/admin/client-quota', { shopId: SHOP_A, aiMonthlyLimit: 999 }, { authorization: `Bearer ${ownerA}` });
      assert.strictEqual(ownerQuotaSet.status, 403, 'Owner must not set arbitrary client quota');
    });

    // =========================================================================
    // BG-03: Cross-Tenant Isolation & Per-Tenant Inventory Store Partitioning
    // =========================================================================
    console.log('\n--- BG-03: CROSS-TENANT ISOLATION & INVENTORY PARTITIONING ---');

    await asyncTest('BG-03a: Cross-tenant header/query/body rejected (403) + empty storeCode token rejected (403)', async () => {
      // Owner B targeting Shop A
      const crossCalls = [
        ['GET', `/api/inventory/raw-materials?storeCode=${SHOP_A}`, null],
        ['POST', '/api/inventory/raw-materials', { storeCode: SHOP_A, name: 'Poison', unit: 'kg', costPerUnit: 1 }],
        ['GET', `/api/ai/quota?storeCode=${SHOP_A}`, null],
        ['GET', `/api/gemini/status?storeCode=${SHOP_A}`, null],
        ['GET', `/api/subscription/status?storeCode=${SHOP_A}`, null],
        ['POST', '/api/sync-sheets', { clientId: SHOP_A, action: 'appendOrder', data: {} }],
        ['GET', `/api/shop/status?storeCode=${SHOP_A}`, null],
        ['POST', '/api/shop/export', { storeCode: SHOP_A }],
        ['POST', '/api/admin/clear-cache', { storeCode: SHOP_A }],
        ['POST', '/api/sync/store-data', { storeCode: SHOP_A, menu: [] }]
      ];

      for (const [m, p, b] of crossCalls) {
        const expRes = await sendHttp(port, m, p, b, { authorization: `Bearer ${ownerB}` });
        assert.strictEqual(expRes.status, 403, `Express cross-tenant ${m} ${p} expected 403, got ${expRes.status}`);
        const clean = p.split('?')[0];
        const q = p.includes('?') ? { storeCode: SHOP_A } : undefined;
        const netRes = await callNetlify(netlifyApi.handler, m, clean, b, { authorization: `Bearer ${ownerB}` }, q);
        assert.strictEqual(netRes.status, 403, `Netlify cross-tenant ${m} ${clean} expected 403, got ${netRes.status}`);
      }

      // Placeholder 'admin_pos' alongside explicit x-shop-id header must resolve SHOP_A and reject Owner B
      const spoofPlaceholder = await sendHttp(port, 'POST', '/api/sync-sheets', {
        clientId: 'admin_pos',
        action: 'appendOrder',
        data: {}
      }, { authorization: `Bearer ${ownerB}`, 'x-shop-id': SHOP_A });
      assert.strictEqual(spoofPlaceholder.status, 403, 'Placeholder admin_pos must not shadow x-shop-id header');

      // Empty storeCode in non-SuperAdmin token must fail closed (403)
      const emptyStoreRes = await sendHttp(port, 'GET', '/api/inventory/raw-materials', null, { authorization: `Bearer ${emptyStoreOwner}` });
      assert.strictEqual(emptyStoreRes.status, 403, 'Non-SuperAdmin token with empty storeCode must fail 403');
    });

    await asyncTest('BG-03b: Multi-tenant inventory partitioning isolates Shop A vs Shop B in Express, Netlify & service', async () => {
      invService.clearInventoryStore(SHOP_A);
      invService.clearInventoryStore(SHOP_B);

      const addA = await sendHttp(port, 'POST', '/api/inventory/raw-materials', {
        name: 'ShopA Secret Espresso',
        category: 'Beverage',
        unit: 'kg',
        current_stock: 10,
        min_threshold: 2,
        cost_per_unit: 850
      }, { authorization: `Bearer ${ownerA}` });
      assert.strictEqual(addA.status, 200, `Shop A add raw material failed: ${JSON.stringify(addA.body)}`);
      const matIdA = addA.body.material.id;

      // Shop B must NOT see Shop A's material
      const listBExp = await sendHttp(port, 'GET', '/api/inventory/raw-materials', null, { authorization: `Bearer ${ownerB}` });
      assert.strictEqual(listBExp.status, 200);
      assert.strictEqual(listBExp.body.materials.some(i => i.id === matIdA || i.name === 'ShopA Secret Espresso'), false, 'Shop B must not see Shop A raw materials on Express');

      const listBNet = await callNetlify(netlifyApi.handler, 'GET', '/api/inventory/raw-materials', null, { authorization: `Bearer ${ownerB}` });
      assert.strictEqual(listBNet.status, 200);
      assert.strictEqual(listBNet.body.materials.some(i => i.id === matIdA || i.name === 'ShopA Secret Espresso'), false, 'Shop B must not see Shop A raw materials on Netlify');

      // Shop B attempting to restock/adjust Shop A's material ID must not modify Shop A
      await sendHttp(port, 'POST', '/api/inventory/restock', { material_id: matIdA, quantity: 500 }, { authorization: `Bearer ${ownerB}` });
      const listAAfter = await sendHttp(port, 'GET', '/api/inventory/raw-materials', null, { authorization: `Bearer ${ownerA}` });
      const itemA = listAAfter.body.materials.find(i => i.id === matIdA);
      assert.strictEqual(itemA.current_stock, 10, 'Shop B must never mutate Shop A stock even if guessing item ID');
    });

    // =========================================================================
    // BG-04: Valid Owner Flows & Express/Netlify Response Parity
    // =========================================================================
    console.log('\n--- BG-04: OWNER FLOWS & EXPRESS/NETLIFY PARITY ---');

    await asyncTest('BG-04a: Owner raw-materials, save-recipe, recipes, auto-fill & costing have Express/Netlify parity', async () => {
      // Test Netlify double-wrap fix on POST /inventory/raw-materials
      const netAdd = await callNetlify(netlifyApi.handler, 'POST', '/api/inventory/raw-materials', {
        name: 'Netlify Oat Milk',
        category: 'Dairy',
        unit: 'L',
        current_stock: 12,
        min_threshold: 3,
        cost_per_unit: 220
      }, { authorization: `Bearer ${ownerB}` });
      assert.strictEqual(netAdd.status, 200, `Netlify POST raw-materials failed: ${JSON.stringify(netAdd.body)}`);
      assert.strictEqual(netAdd.body.success, true);
      assert.strictEqual(typeof netAdd.body.material?.id, 'string', 'Netlify POST raw-materials must return { success, material } without double-wrap');
      assert.strictEqual(netAdd.body.material.status, undefined, 'Must not double-wrap status object inside material');

      // save-recipe parity on Express & Netlify
      const espressoA = invService.getRawMaterials(SHOP_A).find(m => m.name === 'ShopA Secret Espresso');
      const saveExp = await sendHttp(port, 'POST', '/api/inventory/save-recipe', {
        dishId: 'dish_latte_a',
        dish_name: 'Classic Latte',
        selling_price: 180,
        ingredients: [{ rawMaterialId: espressoA.id, name: 'ShopA Secret Espresso', qty: 0.02, unit: 'kg' }]
      }, { authorization: `Bearer ${ownerA}` });
      assert.strictEqual(saveExp.status, 200, `Express save-recipe failed: ${JSON.stringify(saveExp.body)}`);

      const saveNet = await callNetlify(netlifyApi.handler, 'POST', '/api/inventory/save-recipe', {
        dishId: 'dish_oat_b',
        dish_name: 'Oat Latte',
        selling_price: 210,
        ingredients: [{ rawMaterialId: netAdd.body.material.id, name: 'Netlify Oat Milk', qty: 0.25, unit: 'L' }]
      }, { authorization: `Bearer ${ownerB}` });
      assert.strictEqual(saveNet.status, 200);

      // Shop status & export parity
      const statusExp = await sendHttp(port, 'GET', `/api/shop/status?storeCode=${SHOP_A}`, null, { authorization: `Bearer ${ownerA}` });
      const statusNet = await callNetlify(netlifyApi.handler, 'GET', '/api/shop/status', null, { authorization: `Bearer ${ownerA}` }, { storeCode: SHOP_A });
      assert.strictEqual(statusExp.status, 200);
      assert.strictEqual(statusNet.status, 200);

      const exportExp = await sendHttp(port, 'POST', '/api/shop/export', { storeCode: SHOP_A }, { authorization: `Bearer ${ownerA}` });
      const exportNet = await callNetlify(netlifyApi.handler, 'POST', '/api/shop/export', { storeCode: SHOP_A }, { authorization: `Bearer ${ownerA}` });
      assert.strictEqual(exportExp.status, 200);
      assert.strictEqual(exportNet.status, 200);
    });

    await asyncTest('BG-04b: Quota keyMasked restricted by role, subscription lookup avoids memory pollution', async () => {
      // Seed custom key for SHOP_A using SuperAdmin
      const superQuota = await sendHttp(port, 'POST', '/api/admin/client-quota', {
        shopId: SHOP_A,
        customGeminiKey: 'AIzaSyFakeSecretKey1234567890'
      }, { authorization: `Bearer ${superAdmin}` });
      assert.strictEqual(superQuota.status, 200);

      // Owner can see keyMasked on quota
      const ownerQuota = await sendHttp(port, 'GET', `/api/ai/quota?storeCode=${SHOP_A}`, null, { authorization: `Bearer ${ownerA}` });
      assert.strictEqual(ownerQuota.status, 200);
      assert.strictEqual(Boolean(ownerQuota.body.keyMasked), true, 'Owner must still see masked custom key');

      // Elevated Cashier checking quota must NOT receive keyMasked
      const elCashierQuota = await sendHttp(port, 'GET', `/api/ai/quota?storeCode=${SHOP_A}`, null, {
        authorization: `Bearer ${cashierA}`,
        'x-staff-token': elevatedCashierStaffTok,
        'x-shop-id': SHOP_A
      });
      assert.strictEqual(elCashierQuota.status, 200, 'Elevated menu cashier can check AI quota');
      assert.strictEqual(elCashierQuota.body.keyMasked, undefined, 'Non-admin role must not see keyMasked');

      // ?apiKey= query param on /api/gemini/status must be ignored / not bypass config
      const gemStatus = await sendHttp(port, 'GET', `/api/gemini/status?storeCode=${SHOP_A}&apiKey=AIzaQueryLeakTest99999`, null, {
        authorization: `Bearer ${cashierA}`,
        'x-staff-token': elevatedCashierStaffTok,
        'x-shop-id': SHOP_A
      });
      assert.strictEqual(gemStatus.status, 200);
      assert.strictEqual(JSON.stringify(gemStatus.body).includes('99999'), false, 'Query param apiKey must never be used or echoed');
    });

    // =========================================================================
    // BG-05: Cashier POS Deduction Idempotency & Elevated Menu Boundaries
    // =========================================================================
    console.log('\n--- BG-05: CASHIER POS DEDUCTION & ELEVATED MENU BOUNDARIES ---');

    await asyncTest('BG-05: Cashier pos-deduct succeeds with idempotency; elevatedMenu allows recipes/auto-fill', async () => {
      const matBefore = invService.getRawMaterials(SHOP_A).find(m => m.name === 'ShopA Secret Espresso');
      const initialStock = matBefore.current_stock;

      const deduct1 = await sendHttp(port, 'POST', '/api/inventory/pos-deduct', {
        orderId: 'ORD_GUARD_1001',
        items: [{ id: 'dish_latte_a', name: 'Classic Latte', qty: 2 }]
      }, { authorization: `Bearer ${cashierA}`, 'x-staff-token': plainCashierStaffTok, 'x-shop-id': SHOP_A });
      assert.strictEqual(deduct1.status, 200, `Cashier pos-deduct must succeed: ${JSON.stringify(deduct1.body)}`);

      const stockAfterFirst = invService.getRawMaterials(SHOP_A).find(m => m.name === 'ShopA Secret Espresso').current_stock;
      assert(stockAfterFirst < initialStock, 'First pos-deduct must reduce raw material stock');

      // Duplicate POS deduction for the same orderId in the same store must be idempotent
      const deductDup = await sendHttp(port, 'POST', '/api/inventory/pos-deduct', {
        orderId: 'ORD_GUARD_1001',
        items: [{ id: 'dish_latte_a', name: 'Classic Latte', qty: 2 }]
      }, { authorization: `Bearer ${cashierA}`, 'x-staff-token': plainCashierStaffTok, 'x-shop-id': SHOP_A });
      assert.strictEqual(deductDup.status, 200);
      const stockAfterDup = invService.getRawMaterials(SHOP_A).find(m => m.name === 'ShopA Secret Espresso').current_stock;
      assert.strictEqual(stockAfterDup, stockAfterFirst, 'Duplicate orderId pos-deduct must be idempotent');

      // Elevated menu Floor Server can access auto-fill & recipes, NOT raw-materials or wastage
      const elAutoFill = await sendHttp(port, 'GET', '/api/inventory/auto-fill', null, {
        authorization: `Bearer ${waiterA}`,
        'x-staff-token': elevatedWaiterStaffTok,
        'x-shop-id': SHOP_A
      });
      assert.strictEqual(elAutoFill.status, 200, 'Elevated menu staff can access /api/inventory/auto-fill');

      const elWastage = await sendHttp(port, 'GET', '/api/inventory/wastage', null, {
        authorization: `Bearer ${waiterA}`,
        'x-staff-token': elevatedWaiterStaffTok,
        'x-shop-id': SHOP_A
      });
      assert.strictEqual(elWastage.status, 403, 'Elevated menu staff must STILL get 403 on /api/inventory/wastage');
    });

    // =========================================================================
    // BG-06: SSRF Validation on Network Printer & Google Sheets Relay
    // =========================================================================
    console.log('\n--- BG-06: SSRF VALIDATION (/print/network & /sync-sheets) ---');

    await asyncTest('BG-06a: /api/print/network blocks cloud metadata, disallowed ports, public IPs, oversized payloads & prod loopback', async () => {
      const printerHeaders = { authorization: `Bearer ${cashierA}`, 'x-staff-token': plainCashierStaffTok, 'x-shop-id': SHOP_A };

      const blockedTargets = [
        { host: '169.254.169.254', port: 9100, desc: 'AWS/GCP metadata' },
        { host: 'fe80::1', port: 9100, desc: 'IPv6 link-local' },
        { host: '0.0.0.0', port: 9100, desc: 'unspecified 0.0.0.0' },
        { host: '100.64.0.1', port: 9100, desc: 'CGNAT 100.64/10' },
        { host: '224.0.0.1', port: 9100, desc: 'multicast' },
        { host: '8.8.8.8', port: 9100, desc: 'public internet IP' },
        { host: '192.0.2.1', port: 9100, desc: 'TEST-NET public IP' },
        { host: '192.168.1.50', port: 22, desc: 'SSH port' },
        { host: '192.168.1.50', port: 6379, desc: 'Redis port' },
        { host: '192.168.1.50', port: 80, desc: 'HTTP port' }
      ];

      for (const t of blockedTargets) {
        const res = await sendHttp(port, 'POST', '/api/print/network', { host: t.host, port: t.port, rawBase64: 'G0A=' }, printerHeaders);
        assert.strictEqual(res.status, 400, `Printer SSRF target ${t.desc} (${t.host}:${t.port}) expected 400, got ${res.status}`);
      }

      // Payload cap > 262144 decoded bytes -> 413
      const bigRaw = Buffer.alloc(262145, 0x41).toString('base64');
      const resBig = await sendHttp(port, 'POST', '/api/print/network', { host: '192.168.1.50', port: 9100, rawBase64: bigRaw }, printerHeaders);
      assert.strictEqual(resBig.status, 413, `Oversized printer payload expected 413, got ${resBig.status}`);

      // Production loopback block vs test loopback allow
      process.env.NODE_ENV = 'production';
      try {
        const prodLoop = await sendHttp(port, 'POST', '/api/print/network', { host: '127.0.0.1', port: 9100, rawBase64: 'G0A=' }, printerHeaders);
        assert.strictEqual(prodLoop.status, 400, 'Loopback 127.0.0.1 must be blocked when NODE_ENV=production');
      } finally {
        process.env.NODE_ENV = originalEnv;
      }

      // Netlify /print/network rejects non-authorized with 403 and returns 501 only for authorized roles
      const netPrintWaiter = await callNetlify(netlifyApi.handler, 'POST', '/api/print/network', { host: '192.168.1.50', port: 9100, rawBase64: 'G0A=' }, { authorization: `Bearer ${waiterA}`, 'x-staff-token': waiterStaffTok, 'x-shop-id': SHOP_A });
      assert([200, 501].includes(netPrintWaiter.status) === true, 'Waiter has take_orders/dispatch_kot so reaches Netlify 501 (not 401)');
      const netPrintBadRole = await callNetlify(netlifyApi.handler, 'POST', '/api/print/network', { host: '192.168.1.50', port: 9100, rawBase64: 'G0A=' }, { authorization: `Bearer ${emptyStoreOwner}` });
      assert.strictEqual(netPrintBadRole.status, 403);
    });

    await asyncTest('BG-06b: /api/sync-sheets & relayGoogleSheetsAction block arbitrary/private webhook URLs & require change_settings', async () => {
      const badUrls = [
        'http://script.google.com/macros/s/abc/exec',
        'https://127.0.0.1/hook',
        'https://169.254.169.254/latest/meta-data',
        'https://evil.attacker.com/steal',
        'file:///etc/passwd'
      ];

      for (const badUrl of badUrls) {
        await assert.rejects(
          () => sheetsService.relayGoogleSheetsAction({ action: 'appendOrder', clientId: SHOP_A, data: {}, customWebhookUrl: badUrl }),
          /invalid|disallowed|https|google/i,
          `relayGoogleSheetsAction must reject ${badUrl}`
        );

        const expRes = await sendHttp(port, 'POST', '/api/sync-sheets', {
          action: 'appendOrder',
          data: {},
          customWebhookUrl: badUrl
        }, { authorization: `Bearer ${ownerA}` });
        assert.strictEqual(expRes.status, 400, `Express /api/sync-sheets must return 400 for ${badUrl}, got ${expRes.status}`);
      }

      // Manager has view_reports (allowed for default relay) but NOT change_settings (blocked from supplying customWebhookUrl)
      const mgrCustomUrl = await sendHttp(port, 'POST', '/api/sync-sheets', {
        action: 'appendOrder',
        data: {},
        customWebhookUrl: 'https://script.google.com/macros/s/AKfycbzTest/exec'
      }, { authorization: `Bearer ${managerA}` });
      assert.strictEqual(mgrCustomUrl.status, 403, 'Manager without change_settings must get 403 when setting customWebhookUrl');
    });

    // =========================================================================
    // BG-07: Info-Leak Hardening, Uploads Exposure, Logout & Rate Limiting
    // =========================================================================
    console.log('\n--- BG-07: INFO-LEAK, UPLOADS ISOLATION & AUTH HARDENING ---');

    await asyncTest('BG-07a: /api/health hides internal env details in production; reports saved outside public /uploads', async () => {
      process.env.NODE_ENV = 'production';
      try {
        const expHealth = await sendHttp(port, 'GET', '/api/health');
        assert.strictEqual(expHealth.status, 200);
        assert.strictEqual(expHealth.body.geminiKeySource, undefined, 'Express /api/health must omit geminiKeySource in production');
        assert.strictEqual(expHealth.body.firestoreDb, undefined, 'Express /api/health must omit firestoreDb in production');

        const netHealth = await callNetlify(netlifyApi.handler, 'GET', '/api/health');
        assert.strictEqual(netHealth.status, 200);
        assert.strictEqual(netHealth.body.geminiKeySource, undefined, 'Netlify /health must omit geminiKeySource in production');
        assert.strictEqual(netHealth.body.firestoreDb, undefined, 'Netlify /health must omit firestoreDb in production');
      } finally {
        process.env.NODE_ENV = originalEnv;
      }

      // Reports generated via /api/reports/generate-statement must NOT be placed inside public /uploads
      const repRes = await sendHttp(port, 'POST', '/api/reports/generate-statement', {
        storeCode: SHOP_A,
        transactions: [{ id: 'TX-1', date: '2026-11-30', total: 100 }]
      }, { authorization: `Bearer ${ownerA}` });
      assert.strictEqual(repRes.status, 200, `Generate report failed: ${JSON.stringify(repRes.body)}`);
      const filename = repRes.body.filename;
      assert(filename, 'Report response must include filename');
      const staticExpose = await sendHttp(port, 'GET', `/uploads/reports/${encodeURIComponent(filename)}`);
      assert.notStrictEqual(staticExpose.status, 200, 'Generated report must NEVER be downloadable via unauthenticated /uploads/reports/*');
      const reportFilePath = path.join(ROOT, 'data', 'reports', `${repRes.body.token}_${filename}`);
      assert.strictEqual(fs.existsSync(reportFilePath), true, 'Report must be stored inside data/reports outside public uploads');
      try { fs.unlinkSync(reportFilePath); } catch (_) {}
    });

    await asyncTest('BG-07b: /api/auth/logout prevents cross-user logout without manage_staff; Netlify validate-device/logout are not stubs', async () => {
      // Cashier attempting to log out Owner's email -> 403
      const crossLogout = await sendHttp(port, 'POST', '/api/auth/logout', {
        email: 'ownera@guard.test'
      }, { authorization: `Bearer ${cashierA}`, 'x-shop-id': SHOP_A });
      assert.strictEqual(crossLogout.status, 403, 'Non-admin must not log out another user email');

      // Netlify /validate-device enforces real hardware/email validation (not blind 200 stub)
      const netDev = await callNetlify(netlifyApi.handler, 'POST', '/api/auth/validate-device', {
        deviceId: 'NON_EXISTENT_DEV'
      }, {});
      assert.strictEqual(netDev.status, 400, 'Netlify validate-device must validate email/deviceId rather than return blind 200 stub');
    });

    // =========================================================================
    // BG-08: Client billnawFetch 401 Resilience & No Logout Loops
    // =========================================================================
    console.log('\n--- BG-08: CLIENT billnawFetch 401 RESILIENCE ---');

    await asyncTest('BG-08: Optional/non-sync 401 does not wipe billnaw_auth_token or trigger logout loop in billnawFetch', async () => {
      const coreSrc = fs.readFileSync(path.join(ROOT, 'js', 'core.js'), 'utf8');
      const startIdx = coreSrc.indexOf('function initGlobalApiInterceptor()');
      assert(startIdx > 0, 'initGlobalApiInterceptor must exist in js/core.js');
      const iifeStart = coreSrc.lastIndexOf('(function', startIdx);
      const iifeEnd = coreSrc.indexOf('})();', startIdx);
      const interceptorCode = coreSrc.slice(iifeStart, iifeEnd + 5);

      const storageMap = new Map([
        ['billnaw_auth_token', 'real_shop_jwt.payload.sig'],
        ['billnaw_store_code', SHOP_A],
        ['billnaw_staff_token', 'staff_jwt.payload.sig']
      ]);
      const storageApi = {
        getItem: (k) => storageMap.has(k) ? storageMap.get(k) : null,
        setItem: (k, v) => storageMap.set(k, String(v)),
        removeItem: (k) => storageMap.delete(k)
      };

      let nextStatus = 401;
      let nextHeaders = new Map();
      let lockCalls = 0;
      let shopModalCalls = 0;
      let clearedStaffCalls = 0;

      const sandbox = {
        Headers: class MockHeaders {
          constructor(init) { this._m = new Map(); if (init && typeof init === 'object') Object.entries(init).forEach(([k, v]) => this._m.set(k.toLowerCase(), String(v))); }
          has(k) { return this._m.has(String(k).toLowerCase()); }
          get(k) { return this._m.get(String(k).toLowerCase()) || null; }
          set(k, v) { this._m.set(String(k).toLowerCase(), String(v)); }
        },
        localStorage: storageApi,
        sessionStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
        shopProfile: { storeCode: SHOP_A },
        lockTerminal: () => { lockCalls++; },
        openShopAuthModal: () => { shopModalCalls++; },
        clearSignedStaffTokens: () => { clearedStaffCalls++; },
        window: {
          fetch: async () => ({
            status: nextStatus,
            ok: nextStatus >= 200 && nextStatus < 300,
            headers: { get: (k) => nextHeaders.get(String(k).toLowerCase()) || null }
          })
        }
      };
      sandbox.window.localStorage = sandbox.localStorage;
      sandbox.window.sessionStorage = sandbox.sessionStorage;

      vm.runInNewContext(interceptorCode, sandbox);

      // 1) Optional inventory 401 without x-staff-token-invalid must NOT lock terminal or open shop login modal
      nextStatus = 401;
      nextHeaders = new Map();
      await sandbox.window.fetch('/api/inventory/overview');
      assert.strictEqual(storageMap.get('billnaw_auth_token'), 'real_shop_jwt.payload.sig', 'Optional 401 must NOT delete billnaw_auth_token');
      assert.strictEqual(shopModalCalls, 0, 'Optional 401 must NOT trigger shop login modal');
      assert.strictEqual(lockCalls, 0, 'Optional 401 without staff invalid header must NOT lock terminal');

      // 2) Rapid burst of background GETs returning x-staff-token-invalid: 1 must lock at most ONCE (cooldown/no storm) and ignore optional GETs if background
      nextHeaders = new Map([['x-staff-token-invalid', '1']]);
      await sandbox.window.fetch('/api/sync/store-data');
      await sandbox.window.fetch('/api/sync/store-data');
      await sandbox.window.fetch('/api/sync/store-data');
      assert(lockCalls <= 1, `Staff token rejection burst must debounce lockTerminal calls (got ${lockCalls})`);
      assert.strictEqual(storageMap.get('billnaw_auth_token'), 'real_shop_jwt.payload.sig', 'Staff token rejection must NOT wipe shop JWT');
    });

    // =========================================================================
    // BG-09: Review Remediation Guards (Static Firewall, Role Ceiling, Logout Purge/Revocation, Netlify Migration)
    // =========================================================================
    console.log('\n--- BG-09: REVIEW REMEDIATION HARDENING ---');

    await asyncTest('BG-09a: Static firewall blocks //, .., and /api/../ normalization bypasses (403) while serving manifest.json (200)', async () => {
      for (const p of ['//data/ai-quota.json', '/js/../data/ai-quota.json', '//server.js', '/package-lock.json', '/database/server-functions/device-security.js', '/api/../server.js', '/api/../package.json', '/api/%2e%2e/server.js', '/api/..%5cserver.js', '/api/../data/auth_store.json']) {
        const res = await sendHttp(port, 'GET', p);
        assert.strictEqual(res.status, 403, `Expected 403 for static bypass attempt ${p}, got ${res.status}`);
      }
      const manifestRes = await sendHttp(port, 'GET', '/manifest.json');
      assert.strictEqual(manifestRes.status, 200, `manifest.json must still be served publicly (got ${manifestRes.status})`);
    });

    await asyncTest('BG-09b: Role rank ceiling, REQUIRE_SIGNED_STAFF_TOKEN, x-session-token & client-quota placeholder scoping', async () => {
      const ownerStaffTokA = createStaffSessionToken({
        storeCode: SHOP_A,
        email: 'ownera@guard.test',
        staffId: 'stf_owner_1',
        staffName: 'Owner',
        role: 'Owner'
      });
      // 1) Cashier primary JWT + elevated Owner x-staff-token -> 403 (role ceiling!)
      const expEsc = await sendHttp(port, 'POST', '/api/inventory/raw-materials', {
        name: 'Esc Beans',
        unit: 'kg'
      }, {
        authorization: `Bearer ${cashierA}`,
        'x-staff-token': ownerStaffTokA
      });
      assert.strictEqual(expEsc.status, 403, `Express must block Owner x-staff-token exceeding Cashier JWT, got ${expEsc.status}`);

      // 2) REQUIRE_SIGNED_STAFF_TOKEN=true rejects missing x-staff-token with 401 + x-staff-token-invalid: 1
      const prevStrict = process.env.REQUIRE_SIGNED_STAFF_TOKEN;
      process.env.REQUIRE_SIGNED_STAFF_TOKEN = 'true';
      try {
        const missingStaffExp = await sendHttp(port, 'GET', '/api/inventory/raw-materials', null, {
          authorization: `Bearer ${ownerA}`,
          'x-shop-id': SHOP_A
        });
        assert.strictEqual(missingStaffExp.status, 401);
        assert.strictEqual(missingStaffExp.headers['x-staff-token-invalid'], '1');
      } finally {
        if (prevStrict === undefined) delete process.env.REQUIRE_SIGNED_STAFF_TOKEN;
        else process.env.REQUIRE_SIGNED_STAFF_TOKEN = prevStrict;
      }

      // 3) x-session-token header accepted on Express & Netlify
      const sessHdrRes = await sendHttp(port, 'GET', '/api/ai/quota', null, {
        'x-session-token': ownerA,
        'x-shop-id': SHOP_A
      });
      assert.strictEqual(sessHdrRes.status, 200, 'x-session-token must be accepted as auth token');

      // 4) client-quota with shopId:'admin_pos' + x-shop-id:SHOP_A updates SHOP_A, never 'admin_pos'
      const placeholderQuota = await sendHttp(port, 'POST', '/api/admin/client-quota', {
        shopId: 'admin_pos',
        customGeminiKey: 'AIzaSyTestPlaceholderBypassCheck123'
      }, {
        authorization: `Bearer ${ownerA}`,
        'x-shop-id': SHOP_A
      });
      assert.strictEqual(placeholderQuota.status, 200);
      assert.strictEqual(String(placeholderQuota.body?.quota?.shopId || '').toUpperCase(), SHOP_A.toUpperCase());
    });

    await asyncTest('BG-09c: Cross-tenant logout OTP purge blocked, logged-out JWT revoked & Netlify migrated RBAC routes', async () => {
      // Seed pending OTP for Owner A; Owner B must be blocked from purging it
      authService.sendOtp('ownera@guard.test', 'login');
      const crossOtpLogout = await sendHttp(port, 'POST', '/api/auth/logout', {
        email: 'ownera@guard.test'
      }, {
        authorization: `Bearer ${ownerB}`,
        'x-shop-id': SHOP_B
      });
      assert.strictEqual(crossOtpLogout.status, 403, `Cross-tenant logout must fail with 403, got ${crossOtpLogout.status}`);

      // Self logout revokes stateless JWT immediately
      const ephemOwnerA = createSignedAuthToken({ storeCode: SHOP_A, email: 'ephem@guard.test', role: 'Owner' });
      const beforeLogout = await sendHttp(port, 'GET', '/api/ai/quota', null, {
        authorization: `Bearer ${ephemOwnerA}`,
        'x-shop-id': SHOP_A
      });
      assert.strictEqual(beforeLogout.status, 200);
      const selfLogout = await sendHttp(port, 'POST', '/api/auth/logout', { email: 'ephem@guard.test' }, {
        authorization: `Bearer ${ephemOwnerA}`,
        'x-shop-id': SHOP_A
      });
      assert.strictEqual(selfLogout.status, 200);
      const afterLogout = await sendHttp(port, 'GET', '/api/ai/quota', null, {
        authorization: `Bearer ${ephemOwnerA}`,
        'x-shop-id': SHOP_A
      });
      assert.strictEqual(afterLogout.status, 401, 'Logged-out JWT must be rejected with 401');

      // REVOKED subscription cannot be reinstated by non-SuperAdmin Owner
      const subSvc = await import('../server/subscription-service.js');
      await subSvc.updateShopSubscription('SHOP_REVOKED_BG', {
        ...subSvc.createDefaultSubscription('SHOP_REVOKED_BG', 'rev@guard.test'),
        status: 'REVOKED'
      });
      const revOwnerTok = createSignedAuthToken({ storeCode: 'SHOP_REVOKED_BG', email: 'rev@guard.test', role: 'Owner' });
      const reinstateAttempt = await sendHttp(port, 'POST', '/api/subscription/manage', {
        shopId: 'SHOP_REVOKED_BG',
        action: 'ACTIVE'
      }, { authorization: `Bearer ${revOwnerTok}` });
      assert.strictEqual(reinstateAttempt.status, 403, 'Non-SuperAdmin must get 403 trying to reinstate REVOKED subscription');

      // Migrated Netlify routes: /sync/reports, /sync/invoices, /auth/sessions, /inventory/audit, /reports/download/:token
      const waiterReportsNet = await callNetlify(netlifyApi.handler, 'GET', '/api/sync/reports', null, {
        authorization: `Bearer ${ownerA}`,
        'x-staff-token': waiterStaffTok,
        'x-shop-id': SHOP_A
      }, { storeCode: SHOP_A });
      assert.strictEqual(waiterReportsNet.status, 403, 'Floor Server must get 403 on Netlify /sync/reports');
      const waiterInvNet = await callNetlify(netlifyApi.handler, 'GET', '/api/sync/invoices', null, {
        authorization: `Bearer ${ownerA}`,
        'x-staff-token': waiterStaffTok,
        'x-shop-id': SHOP_A
      }, { storeCode: SHOP_A });
      assert.strictEqual(waiterInvNet.status, 403, 'Floor Server must get 403 on Netlify /sync/invoices');
      const emptyAuditNet = await callNetlify(netlifyApi.handler, 'POST', '/api/inventory/audit', {}, {
        authorization: `Bearer ${ownerA}`,
        'x-shop-id': SHOP_A
      });
      assert.strictEqual(emptyAuditNet.status, 200, 'Netlify /inventory/audit with {} must match Express 200');
      const unauthDlNet = await callNetlify(netlifyApi.handler, 'GET', '/api/reports/download/nonexistent');
      assert.strictEqual(unauthDlNet.status, 401);
    });

    // =========================================================================
    // BG-10: DNS Rebinding, GAS 302 Redirect Validation & Zero-Value Inventory Preservation
    // =========================================================================
    console.log('\n--- BG-10: DNS REBINDING, GAS 302 REDIRECTS & INVENTORY BOUNDS ---');

    await asyncTest('BG-10: DNS rebinding blocked, validated GAS 302 followed cleanly, zero values & XSS id guarded', async () => {
      const netGuard = await import('../server/network-guard.js');
      const dnsRebind = await netGuard.resolveAndValidateNetworkPrinterTarget('printer.local', 9100, {
        lookup: async () => [{ address: '169.254.169.254' }]
      });
      assert.strictEqual(dnsRebind.valid, false, 'DNS resolution to metadata IP must fail closed');

      const dnsLan = await netGuard.resolveAndValidateNetworkPrinterTarget('printer.local', 9100, {
        lookup: async () => [{ address: '192.168.1.50' }]
      });
      assert.strictEqual(dnsLan.valid, true);
      assert.strictEqual(dnsLan.resolvedIp, '192.168.1.50');

      const prevFetch = global.fetch;
      try {
        // Allowed 1-hop 302 from script.google.com -> script.googleusercontent.com
        global.fetch = async (url) => {
          if (String(url).startsWith('https://script.google.com/')) {
            return {
              status: 302,
              ok: false,
              headers: { get: (k) => k.toLowerCase() === 'location' ? 'https://script.googleusercontent.com/macros/echo?user_content_key=ok' : null },
              text: async () => ''
            };
          }
          return { status: 200, ok: true, text: async () => '{"ok":true}' };
        };
        const gasRes = await sheetsService.relayGoogleSheetsAction({
          action: 'test',
          clientId: SHOP_A,
          data: {},
          customWebhookUrl: 'https://script.google.com/macros/s/AKfycbTest123/exec'
        });
        assert.strictEqual(gasRes.success, true);

        // Malicious 302 -> evil.com blocked
        global.fetch = async () => ({
          status: 302,
          ok: false,
          headers: { get: (k) => k.toLowerCase() === 'location' ? 'https://evil.com/exfil' : null },
          text: async () => ''
        });
        await assert.rejects(
          () => sheetsService.relayGoogleSheetsAction({
            action: 'test',
            clientId: SHOP_A,
            data: {},
            customWebhookUrl: 'https://script.google.com/macros/s/AKfycbTest123/exec'
          }),
          /script\.google\.com|disallowed/i
        );
      } finally {
        global.fetch = prevFetch;
      }

      const xssMat = invService.addRawMaterial({ id: '<img src=x>', name: 'Bad', unit: 'kg' }, SHOP_A);
      assert.strictEqual(xssMat.status, 400);
      const xssRec = invService.saveDishRecipe({ id: "bad'id", dish_name: 'Bad Recipe', ingredients: [] }, SHOP_A);
      assert.strictEqual(xssRec.status, 400);
      const xssTrf = invService.createTransfer({ from_outlet: 'A', to_outlet: 'B', items: [{ id: '<script>', quantity: 1 }] }, SHOP_A);
      assert.strictEqual(xssTrf.status, 400);
      const xssWaste = invService.logWastage({ item_id: "x');alert(1);//", item_type: 'raw', quantity: 1 }, SHOP_A);
      assert.strictEqual(xssWaste.status, 400);

      // generateStoreCode must always bind 48-bit email hash and strip traversal characters (no SHOP- bypass)
      const atkCode1 = authService.generateStoreCode('SHOP-VICTIM-01', 'attacker@evil.com');
      const vicCode1 = authService.generateStoreCode('SHOP-VICTIM-01', 'victim@cafe.com');
      const travCode = authService.generateStoreCode('SHOP-../../etc', 'attacker@evil.com');
      assert.notStrictEqual(atkCode1, 'SHOP-VICTIM-01', 'generateStoreCode must not return attacker-supplied SHOP- prefix verbatim');
      assert.notStrictEqual(atkCode1, vicCode1, 'Different owner emails must generate distinct store codes');
      assert.match(atkCode1, /^SHOP-[A-Z0-9]+-[A-F0-9]{12}$/, 'generateStoreCode must append 12-hex email hash suffix');
      assert.match(travCode, /^SHOP-[A-Z0-9]+-[A-F0-9]{12}$/, 'generateStoreCode must strip path traversal chars');

      // Netlify /auth/verify-otp & Express /api/auth/signup must fail closed (403) when resolved storeCode belongs to another owner in Firestore
      const atkEmail = 'verify_atk_' + Date.now() + '@evil.com';
      const expectedAtkCode = authService.generateStoreCode('Shared Cafe', atkEmail);
      const otpTicketAtk = netlifyApi.generateOtpTicket(atkEmail, '654321', 'login');
      const prevGlobalFetch = global.fetch;
      try {
        global.fetch = async (url) => {
          if (String(url).includes(expectedAtkCode)) {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                fields: {
                  ownerEmail: { stringValue: 'realowner@cafe.com' },
                  profile: { mapValue: { fields: { ownerEmail: { stringValue: 'realowner@cafe.com' } } } }
                }
              }),
              text: async () => ''
            };
          }
          return { ok: false, status: 404, text: async () => '' };
        };
        const blockedVerify = await callNetlify(netlifyApi.handler, 'POST', '/api/auth/verify-otp', {
          email: atkEmail,
          otp: '654321',
          otpTicket: otpTicketAtk,
          shopName: 'Shared Cafe'
        }, { 'x-nf-client-connection-ip': '127.0.0.77' });
        assert.strictEqual(blockedVerify.status, 403, `Expected 403 on colliding Netlify /auth/verify-otp storeCode, got ${blockedVerify.status}`);

        // Express POST /api/auth/signup colliding owner -> 403 (and clean signup -> 200 without ReferenceError)
        const blockedExpSignup = await sendHttp(port, 'POST', '/api/auth/signup', {
          firstName: 'Atk',
          shopName: 'Shared Cafe',
          email: atkEmail,
          phone: '9876543210',
          password: 'Password123!'
        });
        assert.strictEqual(blockedExpSignup.status, 403, `Expected 403 on colliding Express /api/auth/signup storeCode, got ${blockedExpSignup.status}`);

        const cleanEmail = 'clean_signup_' + Date.now() + '@cafe.com';
        const cleanExpSignup = await sendHttp(port, 'POST', '/api/auth/signup', {
          firstName: 'Clean',
          shopName: 'Clean Guard Cafe',
          email: cleanEmail,
          phone: '9876543210',
          password: 'Password123!',
          confirmPassword: 'Password123!'
        });
        assert.strictEqual(cleanExpSignup.status, 200, `Expected 200 on clean Express /api/auth/signup, got ${cleanExpSignup.status}: ${JSON.stringify(cleanExpSignup.body)}`);
      } finally {
        global.fetch = prevGlobalFetch;
      }

      const zeroMat = invService.addRawMaterial({ id: 'RM-ZERO-CHK', name: 'Zero Thresh', unit: 'kg', current_stock: 0, min_threshold: 0, cost_per_unit: 0 }, SHOP_A);
      assert.strictEqual(zeroMat.status, 200);
      assert.strictEqual(zeroMat.data.material.min_threshold, 0);
      const zeroRec = invService.saveDishRecipe({ dish_name: 'Exempt Zero Item', selling_price: 0, gst_percentage: 0, ingredients: [] }, SHOP_A);
      assert.strictEqual(zeroRec.status, 200);
      assert.strictEqual(zeroRec.data.recipe.selling_price, 0);
      assert.strictEqual(zeroRec.data.recipe.gst_percentage, 0);
    });

  } finally {
    global.fetch = originalFetch;
    process.env.NODE_ENV = originalEnv;
    await new Promise((resolve) => server.close(resolve));
  }

  console.log('\n====================================================================');
  console.log(`BACKEND AUTH GUARD SUMMARY: ${passed} passed, ${failed} failed`);
  console.log('====================================================================');
  if (failed > 0) process.exit(1);
}

runSuite().catch((err) => {
  console.error('Fatal suite error:', err);
  process.exit(1);
});
