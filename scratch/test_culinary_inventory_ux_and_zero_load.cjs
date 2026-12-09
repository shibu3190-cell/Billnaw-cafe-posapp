'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');

let passed = 0;
let failed = 0;

async function runTest(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  [PASS] ${name}`);
  } catch (err) {
    failed++;
    console.error(`  [FAIL] ${name}\n    ${err && err.stack ? err.stack : err}`);
  }
}

function sendHttp(port, method, reqPath, bodyObj, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = bodyObj !== undefined ? JSON.stringify(bodyObj) : null;
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: reqPath,
      method,
      headers: {
        ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}),
        ...headers
      }
    }, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let parsed = null;
        try { parsed = JSON.parse(raw); } catch (_) { parsed = raw; }
        resolve({ status: res.statusCode, body: parsed });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function makeFakeJwt(payload) {
  const b64 = obj => Buffer.from(JSON.stringify(obj)).toString('base64url');
  return `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64(payload)}.sig`;
}

function createStorage() {
  const map = new Map();
  return {
    getItem: k => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: k => map.delete(k),
    clear: () => map.clear(),
    get length() { return map.size; },
    key: i => Array.from(map.keys())[i] || null
  };
}

function createEl(id, extra = {}) {
  const attrs = {};
  const classSet = new Set(extra.classes || []);
  return {
    id,
    nodeType: 1,
    value: extra.value ?? '',
    checked: false,
    textContent: '',
    innerHTML: '',
    src: '',
    style: { display: '' },
    readOnly: false,
    classList: {
      add: (...c) => c.forEach(x => classSet.add(x)),
      remove: (...c) => c.forEach(x => classSet.delete(x)),
      toggle: (c, f) => (f === undefined ? (classSet.has(c) ? classSet.delete(c) : classSet.add(c)) : (f ? classSet.add(c) : classSet.delete(c))),
      contains: c => classSet.has(c)
    },
    setAttribute: (k, v) => { attrs[k] = String(v); },
    getAttribute: (k) => attrs[k] ?? null,
    querySelector: () => null,
    querySelectorAll: () => [],
    appendChild: () => {},
    focus: () => {},
    reset: () => {},
    ...extra
  };
}

async function main() {
  console.log('\n============================================================');
  console.log('Culinary Inventory UX Overhaul & Zero-Load Verification Suite');
  console.log('============================================================\n');

  const authService = await import('../server/auth-service.js');
  const invService = await import('../server/inventory-service.js');
  const { app } = await import('../server.js');
  const { handler } = await import('../netlify/functions/api.js');

  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  const SHOP_UX = 'SHOP_UX_ZEROLOAD_01';
  const shopToken = authService.createSignedAuthToken({ storeCode: SHOP_UX, email: 'owner@ux.test', role: 'Owner' });
  const adminStaffTok = authService.createStaffSessionToken({ storeCode: SHOP_UX, staffId: '1', role: 'Admin' });
  const cashierStaffTok = authService.createStaffSessionToken({ storeCode: SHOP_UX, staffId: '2', role: 'Cashier' });
  const adminHeaders = {
    authorization: `Bearer ${shopToken}`,
    'x-store-code': SHOP_UX,
    'x-staff-token': adminStaffTok
  };
  const cashierHeaders = {
    authorization: `Bearer ${shopToken}`,
    'x-store-code': SHOP_UX,
    'x-staff-token': cashierStaffTok
  };

  // Track Firestore REST calls with an in-memory mock so tests are 100% hermetic
  const prevFetch = global.fetch;
  let firestorePatchCount = 0;
  let firestoreDocs = new Map();
  global.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.startsWith('https://firestore.googleapis.com/')) {
      const method = String(init.method || 'GET').toUpperCase();
      const docKey = u.split('?')[0];
      if (method === 'GET') {
        if (firestoreDocs.has(docKey)) {
          return { ok: true, status: 200, json: async () => firestoreDocs.get(docKey) };
        }
        return { ok: false, status: 404, json: async () => ({}) };
      }
      if (method === 'PATCH' || method === 'POST') {
        firestorePatchCount++;
        const doc = { ...JSON.parse(init.body || '{}'), updateTime: new Date().toISOString() };
        firestoreDocs.set(docKey, doc);
        return { ok: true, status: 200, json: async () => doc };
      }
    }
    return prevFetch(url, init);
  };

  try {
    invService.resetAllInventoryMemoryForTest();

    await runTest('BE-01: GET /api/inventory/snapshot returns single bundled payload on both Express and Netlify', async () => {
      const expRes = await sendHttp(port, 'GET', '/api/inventory/snapshot', undefined, adminHeaders);
      assert.strictEqual(expRes.status, 200);
      assert.strictEqual(expRes.body.success, true);
      assert.strictEqual(expRes.body.has_recipes, false);
      assert.strictEqual(expRes.body.has_culinary_data, false);
      assert.ok(Array.isArray(expRes.body.materials));
      assert.ok(Array.isArray(expRes.body.sub_recipes));
      assert.ok(Array.isArray(expRes.body.recipes));

      const netRes = await handler({
        httpMethod: 'GET',
        path: '/api/inventory/snapshot',
        headers: adminHeaders
      }, {});
      assert.strictEqual(netRes.statusCode, 200);
      const netBody = JSON.parse(netRes.body);
      assert.strictEqual(netBody.success, true);
      assert.strictEqual(netBody.has_recipes, false);
    });

    await runTest('BE-02: Zero-load pos-deduct skips completely (0 Firestore writes) when shop has 0 recipes', async () => {
      const beforePatches = firestorePatchCount;
      const res = await sendHttp(port, 'POST', '/api/inventory/pos-deduct', {
        order: { id: 'ORD-EMPTY-1', items: [{ id: 'M1', name: 'Masala Chai', qty: 3 }] }
      }, cashierHeaders);
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.body.skipped, true);
      assert.strictEqual(res.body.has_recipes, false);
      assert.strictEqual(firestorePatchCount, beforePatches, 'Must perform 0 Firestore writes when 0 recipes exist');
    });

    await runTest('BE-03: Raw Material POST -> PUT edit -> 409 dependency guard -> force DELETE (Express + Netlify parity)', async () => {
      const createRes = await sendHttp(port, 'POST', '/api/inventory/raw-materials', {
        id: 'RM-UX-CHICKEN',
        name: 'Fresh Chicken',
        category: 'Meat',
        supplier: 'Kolkata Poultry',
        purchase_unit: 'kg',
        consumption_unit: 'kg',
        current_stock: 10,
        min_threshold: 2,
        cost_per_unit: 260
      }, adminHeaders);
      assert.strictEqual(createRes.status, 200);

      // Edit via PUT on Express
      const editRes = await sendHttp(port, 'PUT', '/api/inventory/raw-materials/RM-UX-CHICKEN', {
        name: 'Boneless Chicken Breast',
        current_stock: 12.5,
        min_threshold: 3,
        cost_per_unit: 300,
        supplier: 'Metro Poultry'
      }, adminHeaders);
      assert.strictEqual(editRes.status, 200);
      assert.strictEqual(editRes.body.material.name, 'Boneless Chicken Breast');
      assert.strictEqual(editRes.body.material.current_stock, 12.5);
      assert.strictEqual(editRes.body.material.cost_per_unit, 300);

      // Edit via PUT on Netlify handler
      const netEdit = await handler({
        httpMethod: 'PUT',
        path: '/api/inventory/raw-materials/RM-UX-CHICKEN',
        headers: { 'content-type': 'application/json', ...adminHeaders },
        body: JSON.stringify({ cost_per_unit: 310 })
      }, {});
      assert.strictEqual(netEdit.statusCode, 200);
      assert.strictEqual(JSON.parse(netEdit.body).material.cost_per_unit, 310);

      // Add second raw material to test Morning Prep creation & production
      const tomatoRes = await sendHttp(port, 'POST', '/api/inventory/raw-materials', {
        id: 'RM-UX-TOMATO',
        name: 'Tomato Puree',
        category: 'Produce',
        purchase_unit: 'kg',
        consumption_unit: 'kg',
        current_stock: 8,
        min_threshold: 1,
        cost_per_unit: 60
      }, adminHeaders);
      assert.strictEqual(tomatoRes.status, 200);
    });

    await runTest('BE-04: Morning Prep POST (with produceNow=true), PUT edit, and Dish Recipe save + strict deduction + clamp at 0', async () => {
      // Create Morning Prep Base with produceNow=true (deducts 2kg tomato -> 6kg left, credits 5L gravy stock!)
      const prepRes = await sendHttp(port, 'POST', '/api/inventory/sub-recipes', {
        id: 'SUB-UX-GRAVY',
        name: 'Makhani Gravy Base',
        category: 'Gravy / Sauce',
        yield_quantity: 5,
        yield_unit: 'Litre',
        min_threshold: 1,
        ingredients: [{ material_id: 'RM-UX-TOMATO', quantity: 2, unit: 'kg' }],
        produceNow: true
      }, adminHeaders);
      assert.strictEqual(prepRes.status, 200);
      assert.strictEqual(prepRes.body.sub_recipe.current_stock, 5, 'produceNow=true must credit 1st batch yield immediately');
      assert.strictEqual(prepRes.body.sub_recipe.unit_production_cost, 24, 'Unit cost = (2 * 60) / 5 = 24');

      // Verify Tomato dropped from 8 -> 6
      const snapAfterPrep = await sendHttp(port, 'GET', '/api/inventory/snapshot', undefined, adminHeaders);
      const tomatoAfter = snapAfterPrep.body.materials.find(m => m.id === 'RM-UX-TOMATO');
      assert.strictEqual(tomatoAfter.current_stock, 6);

      // Edit Morning Prep via PUT on Netlify
      const prepEdit = await handler({
        httpMethod: 'PUT',
        path: '/api/inventory/sub-recipes/SUB-UX-GRAVY',
        headers: { 'content-type': 'application/json', ...adminHeaders },
        body: JSON.stringify({ min_threshold: 1.5, category: 'Gravy / Sauce' })
      }, {});
      assert.strictEqual(prepEdit.statusCode, 200);
      assert.strictEqual(JSON.parse(prepEdit.body).sub_recipe.min_threshold, 1.5);

      // Save Dish Recipe with yield_quantity = 2 and empty component names (backend must hydrate names & units!)
      const saveRec = await sendHttp(port, 'POST', '/api/inventory/save-recipe', {
        dishId: 'DISH-UX-SOUP',
        recipe: {
          id: 'REC-DISH-UX-SOUP',
          menu_item_id: 'DISH-UX-SOUP',
          dish_name: 'Chicken Soup',
          menu_category: 'Soups',
          selling_price: 220,
          yield_quantity: 2,
          components: [
            { id: 'RM-UX-CHICKEN', type: 'raw', exact_quantity: 0.4 },
            { id: 'SUB-UX-GRAVY', type: 'sub_recipe', exact_quantity: 1.0 }
          ]
        }
      }, adminHeaders);
      assert.strictEqual(saveRec.status, 200);
      assert.strictEqual(saveRec.body.recipe.yield_quantity, 2);
      assert.strictEqual(saveRec.body.recipe.components[0].name, 'Boneless Chicken Breast', 'Must auto-hydrate raw component name');
      assert.strictEqual(saveRec.body.recipe.components[1].name, 'Makhani Gravy Base', 'Must auto-hydrate sub-recipe component name');
      // Costing check: (0.4 * 310 + 1.0 * 24) / yield 2 = (124 + 24) / 2 = 74.00
      assert.strictEqual(saveRec.body.costing.cost_per_serving, 74, 'saveDishRecipe must divide batch food cost by yield_quantity');
      const snapCosting = await sendHttp(port, 'GET', '/api/inventory/snapshot', undefined, adminHeaders);
      const soupCostRow = snapCosting.body.costing.find(c => c.dish_id === 'REC-DISH-UX-SOUP');
      assert.strictEqual(soupCostRow.food_cost, 74, 'calculateDishCosting must divide batch food cost by yield_quantity');

      // Zero-load check: order with ONLY unmapped item must skip with 0 Firestore writes!
      const beforeUnmapped = firestorePatchCount;
      const unmappedRes = await sendHttp(port, 'POST', '/api/inventory/pos-deduct', {
        order: { id: 'ORD-UNMAPPED-1', items: [{ id: 'DISH-OTHER', name: 'Cold Coffee', qty: 2 }] }
      }, cashierHeaders);
      assert.strictEqual(unmappedRes.status, 200);
      assert.strictEqual(unmappedRes.body.skipped, true);
      assert.strictEqual(unmappedRes.body.has_recipes, true);
      assert.strictEqual(firestorePatchCount, beforeUnmapped, 'Unmapped dish order must do 0 Firestore writes');

      // Strict recipe deduction: order 1 Chicken Soup (yield 2 -> 0.2kg chicken, 0.5L gravy)
      const deductRes = await sendHttp(port, 'POST', '/api/inventory/pos-deduct', {
        order: { id: 'ORD-SOUP-1', items: [{ id: 'DISH-UX-SOUP', name: 'Chicken Soup', qty: 1 }] }
      }, cashierHeaders);
      assert.strictEqual(deductRes.status, 200);
      assert.strictEqual(deductRes.body.skipped, false);
      const snapAfterOrder = await sendHttp(port, 'GET', '/api/inventory/snapshot', undefined, adminHeaders);
      assert.strictEqual(snapAfterOrder.body.materials.find(m => m.id === 'RM-UX-CHICKEN').current_stock, 12.3);
      assert.strictEqual(snapAfterOrder.body.sub_recipes.find(s => s.id === 'SUB-UX-GRAVY').current_stock, 4.5);

      // Clamping check: ordering 100 Chicken Soups clamps stock at 0 cleanly without blocking billing
      const bigOrder = await sendHttp(port, 'POST', '/api/inventory/pos-deduct', {
        order: { id: 'ORD-SOUP-BIG', items: [{ id: 'DISH-UX-SOUP', name: 'Chicken Soup', qty: 100 }] }
      }, cashierHeaders);
      assert.strictEqual(bigOrder.status, 200);
      const snapClamped = await sendHttp(port, 'GET', '/api/inventory/snapshot', undefined, adminHeaders);
      assert.strictEqual(snapClamped.body.materials.find(m => m.id === 'RM-UX-CHICKEN').current_stock, 0);
      assert.strictEqual(snapClamped.body.sub_recipes.find(s => s.id === 'SUB-UX-GRAVY').current_stock, 0);
    });

    await runTest('BE-05: Dependency 409 guard & DELETE endpoints for Raw Material, Morning Prep, and Dish Recipe', async () => {
      // Deleting RM-UX-CHICKEN while referenced by Dish Recipe must return 409
      const blockedRm = await sendHttp(port, 'DELETE', '/api/inventory/raw-materials/RM-UX-CHICKEN', undefined, adminHeaders);
      assert.strictEqual(blockedRm.status, 409);
      assert.ok(blockedRm.body.referencedBy.recipes.includes('Chicken Soup'));

      // Deleting SUB-UX-GRAVY while referenced by Dish Recipe must return 409
      const blockedSub = await sendHttp(port, 'DELETE', '/api/inventory/sub-recipes/SUB-UX-GRAVY', undefined, adminHeaders);
      assert.strictEqual(blockedSub.status, 409);
      assert.ok(blockedSub.body.referencedBy.recipes.includes('Chicken Soup'));

      // Delete Dish Recipe via Netlify handler -> has_recipes becomes false
      const delRec = await handler({
        httpMethod: 'DELETE',
        path: '/api/inventory/recipes/REC-DISH-UX-SOUP',
        headers: adminHeaders
      }, {});
      assert.strictEqual(delRec.statusCode, 200);
      const delRecBody = JSON.parse(delRec.body);
      assert.strictEqual(delRecBody.success, true);
      assert.strictEqual(delRecBody.has_recipes, false);

      // Now SUB-UX-GRAVY can be deleted cleanly (no longer referenced)
      const delSub = await sendHttp(port, 'DELETE', '/api/inventory/sub-recipes/SUB-UX-GRAVY', undefined, adminHeaders);
      assert.strictEqual(delSub.status, 200);

      // Force delete RM-UX-CHICKEN
      const delRm = await sendHttp(port, 'DELETE', '/api/inventory/raw-materials/RM-UX-CHICKEN?force=true', undefined, adminHeaders);
      assert.strictEqual(delRm.status, 200);
    });

    await runTest('SEC-01: Strict RBAC on snapshot & recipe delete + negative/NaN qty defense + malformed URL encoding', async () => {
      // 1) Cashier must be DENIED (403) on GET /api/inventory/snapshot on Express & Netlify
      const expCashSnap = await sendHttp(port, 'GET', '/api/inventory/snapshot', undefined, cashierHeaders);
      assert.strictEqual(expCashSnap.status, 403, 'Cashier must not access full inventory snapshot on Express');
      const netCashSnap = await handler({
        httpMethod: 'GET',
        path: '/api/inventory/snapshot',
        headers: cashierHeaders
      }, {});
      assert.strictEqual(netCashSnap.statusCode, 403, 'Cashier must not access full inventory snapshot on Netlify');

      // 2) Cashier must be DENIED (403) on DELETE /api/inventory/recipes/:id on Express & Netlify
      const expCashDelRec = await sendHttp(port, 'DELETE', '/api/inventory/recipes/REC-ANY', undefined, cashierHeaders);
      assert.strictEqual(expCashDelRec.status, 403, 'Cashier must not delete dish recipes on Express');
      const netCashDelRec = await handler({
        httpMethod: 'DELETE',
        path: '/api/inventory/recipes/REC-ANY',
        headers: cashierHeaders
      }, {});
      assert.strictEqual(netCashDelRec.statusCode, 403, 'Cashier must not delete dish recipes on Netlify');

      // 3) Malformed percent-encoding on Netlify returns 400 (NOT 500 URIError)
      const badEnc = await handler({
        httpMethod: 'DELETE',
        path: '/api/inventory/raw-materials/%ZZ',
        headers: adminHeaders
      }, {});
      assert.strictEqual(badEnc.statusCode, 400, 'Malformed URI encoding must return 400');

      // 4) Negative / Infinity component quantities rejected with 400 in saveDishRecipe
      const badCompQty = await sendHttp(port, 'POST', '/api/inventory/save-recipe', {
        dishId: 'DISH-BAD-QTY',
        recipe: {
          id: 'REC-BAD-QTY',
          dish_name: 'Bad Recipe',
          components: [{ id: 'RM-UX-TOMATO', type: 'raw', exact_quantity: -5 }]
        }
      }, adminHeaders);
      assert.strictEqual(badCompQty.status, 400, 'Negative component quantity must be rejected with 400');

      // 5) Negative / NaN order quantities in pos-deduct must NEVER inflate or corrupt stock
      await sendHttp(port, 'POST', '/api/inventory/save-recipe', {
        dishId: 'DISH-SAFE-1',
        recipe: {
          id: 'REC-SAFE-1',
          menu_item_id: 'DISH-SAFE-1',
          dish_name: 'Tomato Soup',
          selling_price: 150,
          yield_quantity: 1,
          components: [{ id: 'RM-UX-TOMATO', type: 'raw', exact_quantity: 0.5 }]
        }
      }, adminHeaders);
      const beforeSnap = await sendHttp(port, 'GET', '/api/inventory/snapshot', undefined, adminHeaders);
      const beforeTomato = beforeSnap.body.materials.find(m => m.id === 'RM-UX-TOMATO').current_stock;
      await sendHttp(port, 'POST', '/api/inventory/pos-deduct', {
        order: { id: 'ORD-NEG-1', items: [{ id: 'DISH-SAFE-1', name: 'Tomato Soup', qty: -50 }, { id: 'DISH-SAFE-1', name: 'Tomato Soup', qty: 'abc' }] }
      }, cashierHeaders);
      const afterSnap = await sendHttp(port, 'GET', '/api/inventory/snapshot', undefined, adminHeaders);
      const afterTomato = afterSnap.body.materials.find(m => m.id === 'RM-UX-TOMATO').current_stock;
      assert.strictEqual(afterTomato, beforeTomato, 'Negative or NaN order quantities must never inflate or corrupt stock');
    });

    await runTest('BE-06: Version-stamped 304/not_modified snapshot & POST /api/inventory/pos-deduct-batch (1 write for N orders)', async () => {
      // 1) Read current snapshot version
      const snap1 = await sendHttp(port, 'GET', '/api/inventory/snapshot', undefined, adminHeaders);
      assert.strictEqual(snap1.status, 200);
      assert.ok(Number(snap1.body.culinary_version) > 0, 'Snapshot must carry positive culinary_version after mutations');
      const curVer = snap1.body.culinary_version;

      // 2) Conditional query (?sinceVersion=) returns 200 not_modified=true without full payload
      const condQuery = await sendHttp(port, 'GET', `/api/inventory/snapshot?sinceVersion=${curVer}`, undefined, adminHeaders);
      assert.strictEqual(condQuery.status, 200);
      assert.strictEqual(condQuery.body.not_modified, true);
      assert.strictEqual(condQuery.body.materials, undefined, 'not_modified snapshot must omit heavy arrays');

      // 3) Conditional ETag header (If-None-Match) returns HTTP 304 on BOTH Express and Netlify + tenant-scoped ETag + Cache-Control: no-store
      const exp304 = await sendHttp(port, 'GET', '/api/inventory/snapshot', undefined, {
        ...adminHeaders,
        'if-none-match': `"v-${SHOP_UX}-${curVer}"`
      });
      assert.strictEqual(exp304.status, 304, 'Express must return 304 when tenant-scoped If-None-Match matches culinary_version');

      const wrongTenantEtag = await handler({
        httpMethod: 'GET',
        path: '/api/inventory/snapshot',
        headers: { ...adminHeaders, 'if-none-match': `"v-OTHER_SHOP-${curVer}"` }
      }, {});
      assert.strictEqual(wrongTenantEtag.statusCode, 200, 'Cross-tenant ETag must NOT return 304');
      assert.strictEqual(wrongTenantEtag.headers['Cache-Control'], 'no-store', 'Snapshot must emit Cache-Control: no-store');

      const net304 = await handler({
        httpMethod: 'GET',
        path: '/api/inventory/snapshot',
        headers: { ...adminHeaders, 'if-none-match': `"v-${SHOP_UX}-${curVer}"` }
      }, {});
      assert.strictEqual(net304.statusCode, 304, 'Netlify must return 304 when tenant-scoped If-None-Match matches culinary_version');
      assert.strictEqual(net304.headers['Cache-Control'], 'no-store', 'Netlify 304 must emit Cache-Control: no-store');

      // 3b) Malformed non-string item name & non-plain-object order in batch must NOT crash with 500; >200 items rejected with 400
      const malformedBatch = await sendHttp(port, 'POST', '/api/inventory/pos-deduct-batch', {
        orders: [
          ['not-an-order'],
          { id: 'ORD-MAL-1', items: [{ name: 12345, qty: 1 }, { name: {}, qty: 2 }] }
        ]
      }, cashierHeaders);
      assert.strictEqual(malformedBatch.status, 200, 'Malformed item names / array orders in batch must be safely skipped, not 500');
      const overItemsBatch = await sendHttp(port, 'POST', '/api/inventory/pos-deduct-batch', {
        orders: [{ id: 'ORD-HUGE', items: Array.from({ length: 201 }, () => ({ name: 'Chai', qty: 1 })) }]
      }, cashierHeaders);
      assert.strictEqual(overItemsBatch.status, 400, 'Order with >200 items must be rejected with 400');

      // 4) Batch offline flush: 3 orders (2 mapped Tomato Soup + 1 unmapped) -> EXACTLY 1 Firestore PATCH write!
      const beforeTomato = snap1.body.materials.find(m => m.id === 'RM-UX-TOMATO').current_stock;
      const beforePatches = firestorePatchCount;
      const batchRes = await sendHttp(port, 'POST', '/api/inventory/pos-deduct-batch', {
        orders: [
          { id: 'ORD-BATCH-1', items: [{ id: 'DISH-SAFE-1', name: 'Tomato Soup', qty: 1 }] },
          { id: 'ORD-BATCH-2', items: [{ id: 'DISH-SAFE-1', name: 'Tomato Soup', qty: 2 }] },
          { id: 'ORD-BATCH-3', items: [{ id: 'DISH-NONE', name: 'Plain Water', qty: 4 }] }
        ]
      }, cashierHeaders);
      assert.strictEqual(batchRes.status, 200);
      assert.strictEqual(batchRes.body.processed, 2);
      assert.strictEqual(batchRes.body.skipped_count, 1);
      assert.strictEqual(firestorePatchCount, beforePatches + 1, 'Batch flush of 3 orders must perform EXACTLY 1 Firestore write');

      const afterBatch = await sendHttp(port, 'GET', '/api/inventory/snapshot', undefined, adminHeaders);
      const afterTomato = afterBatch.body.materials.find(m => m.id === 'RM-UX-TOMATO').current_stock;
      assert.strictEqual(afterTomato, Math.max(0, Math.round((beforeTomato - 1.5) * 1000) / 1000), 'Must deduct 0.5 * (1+2) = 1.5kg across batch');
      assert.ok(afterBatch.body.culinary_version > curVer, 'Batch deduction must bump culinary_version');

      // 5) Replaying same batch -> 0 Firestore writes (deduplicated!) + >50 orders rejected with 400
      const patchesBeforeReplay = firestorePatchCount;
      const replayRes = await handler({
        httpMethod: 'POST',
        path: '/api/inventory/pos-deduct-batch',
        headers: { 'content-type': 'application/json', ...cashierHeaders },
        body: JSON.stringify({
          orders: [
            { id: 'ORD-BATCH-1', items: [{ id: 'DISH-SAFE-1', name: 'Tomato Soup', qty: 1 }] },
            { id: 'ORD-BATCH-2', items: [{ id: 'DISH-SAFE-1', name: 'Tomato Soup', qty: 2 }] }
          ]
        })
      }, {});
      assert.strictEqual(replayRes.statusCode, 200);
      const replayBody = JSON.parse(replayRes.body);
      assert.strictEqual(replayBody.skipped, true);
      assert.strictEqual(replayBody.deduplicated_count, 2);
      assert.strictEqual(firestorePatchCount, patchesBeforeReplay, 'Deduplicated batch replay must do 0 Firestore writes');

      const overLimit = await sendHttp(port, 'POST', '/api/inventory/pos-deduct-batch', {
        orders: Array.from({ length: 51 }, (_, i) => ({ id: `OVER-${i}`, items: [] }))
      }, cashierHeaders);
      assert.strictEqual(overLimit.status, 400, 'Batch > 50 orders must be rejected with 400');
    });

    await runTest('FE-01: Client loadAllInventoryData fires 1 snapshot call (not 8) & zero-load deductOrder skips when has_recipes=false', async () => {
      const invSrc = fs.readFileSync(path.join(ROOT, 'js', 'culinary_inventory.js'), 'utf8');
      const ls = createStorage();
      ls.setItem('billnaw_auth_mode', 'authenticated');
      ls.setItem('billnaw_store_code', 'SHOP_FE_01');
      ls.setItem('billnaw_auth_token', makeFakeJwt({ storeCode: 'SHOP_FE_01', role: 'Owner' }));
      ls.setItem('billnaw_staff_token', makeFakeJwt({ storeCode: 'SHOP_FE_01', staffId: '1', role: 'Admin', tokenType: 'staff_session' }));
      ls.setItem('billnaw_active_staff', JSON.stringify({ id: 1, name: 'Owner', role: 'Admin' }));

      const calls = [];
      const domMap = {
        inventory: createEl('inventory', { classes: ['view'] }), // NOT active
        invStatTotalCount: createEl('invStatTotalCount'),
        invStatTotalSub: createEl('invStatTotalSub'),
        invStatRiskCount: createEl('invStatRiskCount'),
        invStatRiskSummary: createEl('invStatRiskSummary'),
        invStatReadyPercent: createEl('invStatReadyPercent'),
        invStatReadySummary: createEl('invStatReadySummary'),
        invStatOutCount: createEl('invStatOutCount'),
        invStatOutSummary: createEl('invStatOutSummary'),
        invKpiLabelTotal: createEl('invKpiLabelTotal'),
        invKpiLabelLow: createEl('invKpiLabelLow'),
        invKpiLabelReady: createEl('invKpiLabelReady'),
        invKpiLabelOut: createEl('invKpiLabelOut'),
        invBadgeRawCount: createEl('invBadgeRawCount'),
        invBadgePrepCount: createEl('invBadgePrepCount'),
        invBadgeRecipeCount: createEl('invBadgeRecipeCount'),
        invTabRawStock: createEl('invTabRawStock'),
        invTabMorningPrep: createEl('invTabMorningPrep'),
        invTabDishCosting: createEl('invTabDishCosting'),
        invDishPickerModal: createEl('invDishPickerModal'),
        invDishPickerSearch: createEl('invDishPickerSearch'),
        invDishPickerList: createEl('invDishPickerList'),
        invRecipeDetailModal: createEl('invRecipeDetailModal'),
        recDetailModalTitle: createEl('recDetailModalTitle'),
        recDetailModalCategory: createEl('recDetailModalCategory'),
        recDetailDishName: createEl('recDetailDishName'),
        recDetailYieldInput: createEl('recDetailYieldInput', { value: '1' }),
        recDetailPrice: createEl('recDetailPrice'),
        recDetailCost: createEl('recDetailCost'),
        recDetailProfit: createEl('recDetailProfit'),
        recDetailMargin: createEl('recDetailMargin'),
        recDetailHeroImg: createEl('recDetailHeroImg'),
        recDetailIngredientsTbody: createEl('recDetailIngredientsTbody'),
        btnDeleteRecipeDetail: createEl('btnDeleteRecipeDetail')
      };

      const sb = {
        console,
        setTimeout,
        clearTimeout,
        localStorage: ls,
        sessionStorage: createStorage(),
        navigator: { onLine: true },
        atob: s => Buffer.from(s, 'base64').toString('binary'),
        escapeHtml: s => String(s ?? ''),
        menuItems: [
          { id: 'M1', name: 'Cold Coffee', category: 'Drinks', price: 150, trackStock: true, stockQty: 12, minStock: 5 },
          { id: 'M2', name: 'Brownie', category: 'Desserts', price: 120, trackStock: true, stockQty: 0, minStock: 3 },
          { id: 'M3', name: 'Paneer Roll', category: 'Snacks', price: 180, trackStock: false },
          { id: 'M4', name: 'Deleted Dish', category: 'Snacks', price: 99, trackStock: true, stockQty: 5, isDeleted: true }
        ],
        document: {
          visibilityState: 'visible',
          addEventListener: () => {},
          getElementById: id => domMap[id] || null,
          querySelectorAll: () => [],
          createElement: () => createEl('tr')
        },
        fetch: async (url) => {
          calls.push(String(url));
          if (String(url) === '/api/inventory/snapshot') {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                success: true,
                materials: [{ id: 'RM-MILK', name: 'Milk', category: 'Dairy', current_stock: 10, min_threshold: 2, cost_per_unit: 60, consumption_unit: 'Litre', purchase_unit: 'Litre' }],
                sub_recipes: [{ id: 'SUB-SYRUP', name: 'Mojito Base', category: 'Mocktail / Bar Base', yield_quantity: 2, yield_unit: 'Litre', current_stock: 1, min_threshold: 1, unit_production_cost: 90, ingredients: [] }],
                recipes: [],
                has_recipes: false
              })
            };
          }
          return { ok: true, status: 200, json: async () => ({ success: true, skipped: true, has_recipes: false }) };
        }
      };
      sb.window = sb;
      vm.runInNewContext(invSrc, sb, { filename: 'js/culinary_inventory.js' });

      // 1) Snapshot load must make EXACTLY 1 network request (/api/inventory/snapshot)
      await sb.culinaryInventory.init();
      assert.deepStrictEqual(calls, ['/api/inventory/snapshot'], `Expected 1 single snapshot call, got: ${JSON.stringify(calls)}`);
      assert.strictEqual(ls.getItem('billnaw_culinary_has_recipes_SHOP_FE_01'), 'false');

      // 2) POS checkout while has_recipes=false must make ZERO network calls!
      calls.length = 0;
      await sb.culinaryInventory.deductOrder({ id: 'ORD-FE-1', items: [{ id: 'M1', name: 'Cold Coffee', qty: 1 }] });
      assert.strictEqual(calls.length, 0, `Expected 0 network calls when has_recipes=false, got: ${JSON.stringify(calls)}`);

      // 3) Context-aware KPI cards across all 3 tabs!
      // Raw Stock tab: 1 raw material (Milk, instock) + 2 menu trackStock (Cold Coffee instock, Brownie out) = 3 Items
      sb.switchInventoryHubTab('raw_stock');
      assert.strictEqual(domMap.invStatTotalCount.textContent, '3 Items');
      assert.strictEqual(domMap.invStatOutCount.textContent, '1 Items');
      assert.strictEqual(domMap.invStatReadyPercent.textContent, '2 Items');

      // Morning Prep tab: 1 sub-recipe (Mojito Base, stock 1 <= min 1 -> Low)
      sb.switchInventoryHubTab('morning_batch');
      assert.strictEqual(domMap.invStatTotalCount.textContent, '1 Base');
      assert.strictEqual(domMap.invStatRiskCount.textContent, '1 Low');

      // Dish Recipes tab: 0 mapped recipes + 2 menu trackStock items (portion optional!) -> Total = 2 Dishes (1 Ready, 1 Out)
      sb.switchInventoryHubTab('dish_costing');
      assert.strictEqual(domMap.invStatTotalCount.textContent, '2 Dishes');
      assert.strictEqual(domMap.invStatReadyPercent.textContent, '1 Dishes');
      assert.strictEqual(domMap.invStatOutCount.textContent, '1 Dishes');

      // 4) Dish Picker popup lists ALL 3 menu items -> clicking M3 opens #invRecipeDetailModal!
      sb.culinaryInventory.openDishPickerModal();
      assert.strictEqual(domMap.invDishPickerModal.style.display, 'flex');
      assert.ok(domMap.invDishPickerList.innerHTML.includes('Cold Coffee'));
      assert.ok(domMap.invDishPickerList.innerHTML.includes('Paneer Roll'));
      assert.ok(domMap.invDishPickerList.innerHTML.includes('Direct Stock'));

      sb.culinaryInventory.selectDishForRecipe('M3');
      assert.strictEqual(domMap.invDishPickerModal.style.display, 'none');
      assert.strictEqual(domMap.invRecipeDetailModal.style.display, 'flex');
      assert.strictEqual(domMap.recDetailDishName.textContent, 'Paneer Roll');

      // 5) registerNewDishRecipe on unmapped dish does NOT create phantom recipe (zero-load preserved!)
      calls.length = 0;
      const autoReg = await sb.culinaryInventory.registerNewDishRecipe({ id: 'M99', name: 'New Item', price: 100 });
      assert.strictEqual(autoReg, null);
      assert.strictEqual(calls.length, 0);

      // 6) resetLocalState clears closure state cleanly for SPA tenant switch
      sb.culinaryInventory.resetLocalState();
      sb.switchInventoryHubTab('morning_batch');
      assert.strictEqual(domMap.invStatTotalCount.textContent, '0 Bases');
    });

    await runTest('FE-02: Existing shop Opt-In Mode (culinaryEnabled=false -> 0 calls) & Version-Stamped Lazy Sync', async () => {
      const invSrc = fs.readFileSync(path.join(ROOT, 'js', 'culinary_inventory.js'), 'utf8');
      const ls = createStorage();
      ls.setItem('billnaw_auth_mode', 'authenticated');
      ls.setItem('billnaw_store_code', 'SHOP_OPT_01');
      ls.setItem('billnaw_auth_token', makeFakeJwt({ storeCode: 'SHOP_OPT_01', role: 'Owner' }));
      ls.setItem('billnaw_staff_token', makeFakeJwt({ storeCode: 'SHOP_OPT_01', staffId: '1', role: 'Admin', tokenType: 'staff_session' }));
      ls.setItem('billnaw_active_staff', JSON.stringify({ id: 1, name: 'Owner', role: 'Admin' }));

      const calls = [];
      const domMap = {
        invStatTotalCount: createEl('invStatTotalCount'),
        invStatTotalSub: createEl('invStatTotalSub'),
        invStatRiskCount: createEl('invStatRiskCount'),
        invStatRiskSummary: createEl('invStatRiskSummary'),
        invStatReadyPercent: createEl('invStatReadyPercent'),
        invStatReadySummary: createEl('invStatReadySummary'),
        invStatOutCount: createEl('invStatOutCount'),
        invStatOutSummary: createEl('invStatOutSummary'),
        invTabRawStock: createEl('invTabRawStock'),
        invTabMorningPrep: createEl('invTabMorningPrep'),
        invTabDishCosting: createEl('invTabDishCosting')
      };
      const dispatchedProfiles = [];
      const sb = {
        console,
        setTimeout,
        clearTimeout,
        localStorage: ls,
        sessionStorage: createStorage(),
        navigator: { onLine: true },
        atob: s => Buffer.from(s, 'base64').toString('binary'),
        escapeHtml: s => String(s ?? ''),
        dispatchBackendStoreSync: (payload) => { dispatchedProfiles.push(payload); },
        shopProfile: { storeCode: 'SHOP_OPT_01', culinaryEnabled: false, culinaryVersion: 0 },
        menuItems: [
          { id: 'M1', name: 'Filter Coffee', category: 'Drinks', price: 80, trackStock: true, stockQty: 20, minStock: 5 }
        ],
        document: {
          visibilityState: 'visible',
          addEventListener: () => {},
          getElementById: id => domMap[id] || null,
          querySelectorAll: () => [],
          createElement: () => createEl('tr')
        },
        fetch: async (url) => {
          calls.push(String(url));
          return {
            ok: true,
            status: 200,
            json: async () => ({
              success: true,
              not_modified: false,
              culinary_version: 2000,
              materials: [{ id: 'RM-1', name: 'Beans', current_stock: 5, min_threshold: 1, cost_per_unit: 500, consumption_unit: 'kg', purchase_unit: 'kg' }],
              sub_recipes: [],
              recipes: [],
              has_recipes: false,
              has_culinary_data: true
            })
          };
        }
      };
      sb.window = sb;
      vm.runInNewContext(invSrc, sb, { filename: 'js/culinary_inventory.js' });

      // 1) Opted-out shop: opening Inventory tab & POS checkout make ZERO network calls while stock cards work!
      sb.culinaryInventory.onInventoryTabOpened();
      await sb.culinaryInventory.deductOrder({ id: 'ORD-OPT-1', items: [{ id: 'M1', name: 'Filter Coffee', qty: 1 }] });
      assert.strictEqual(calls.length, 0, `Opted-out shop must make 0 API calls, got: ${JSON.stringify(calls)}`);
      assert.strictEqual(domMap.invStatTotalCount.textContent, '1 Item', 'Stock cards must still count Menu trackStock item');

      // 2) Manual force Refresh discovers culinary data enabled from another device (version 2000) & syncs profile
      await sb.culinaryInventory.init({ force: true });
      assert.strictEqual(calls.length, 1);
      assert.strictEqual(sb.shopProfile.culinaryEnabled, true);
      assert.strictEqual(sb.shopProfile.culinaryVersion, 2000);
      assert.ok(dispatchedProfiles.some(p => p && p.profile && p.profile.culinaryEnabled === true && p.profile.culinaryVersion === 2000), 'Must persist culinaryEnabled & culinaryVersion via dispatchBackendStoreSync({ profile })');

      // 3) Re-opening Inventory tab when shopProfile.culinaryVersion === localVer (2000) makes 0 network calls!
      calls.length = 0;
      sb.culinaryInventory.onInventoryTabOpened();
      assert.strictEqual(calls.length, 0, 'Unchanged culinaryVersion must skip network fetch');

      // 4) Remote device bumps shopProfile.culinaryVersion to 3000 -> next Inventory open fetches conditional snapshot!
      sb.shopProfile.culinaryVersion = 3000;
      sb.culinaryInventory.onInventoryTabOpened();
      await new Promise(r => setTimeout(r, 20));
      assert.strictEqual(calls.length, 1);
      assert.ok(calls[0].includes('sinceVersion=2000'), `Expected conditional sinceVersion=2000 query, got: ${calls[0]}`);

      // 5) Multi-device recipe activation: Cashier device previously had cached has_recipes='false';
      // when Device 1 syncs shopProfile.culinaryHasRecipes=true via handleRemoteFirestoreUpdate -> deductOrder must fire!
      ls.setItem('billnaw_culinary_has_recipes_SHOP_OPT_01', 'false');
      sb.shopProfile.culinaryHasRecipes = false;
      sb.culinaryInventory.onRemoteProfileMeta({ culinaryEnabled: true, culinaryHasRecipes: true, culinaryVersion: 3500 });
      sb.shopProfile.culinaryHasRecipes = true;
      calls.length = 0;
      await sb.culinaryInventory.deductOrder({ id: 'ORD-MULTI-1', items: [{ id: 'M1', name: 'Filter Coffee', qty: 1 }] });
      assert.strictEqual(calls.length, 1, 'Multi-device remote culinaryHasRecipes=true must re-enable POS recipe deduction immediately');
      assert.ok(calls[0].includes('/api/inventory/pos-deduct'));
    });

    await runTest('FE-03: Low-RAM (2GB) progressive 25-item Dish Picker + Lite No-Image mode + Batched Offline Queue Flush', async () => {
      const invSrc = fs.readFileSync(path.join(ROOT, 'js', 'culinary_inventory.js'), 'utf8');
      const ls = createStorage();
      ls.setItem('billnaw_auth_mode', 'authenticated');
      ls.setItem('billnaw_store_code', 'SHOP_LOWRAM');
      ls.setItem('billnaw_auth_token', makeFakeJwt({ storeCode: 'SHOP_LOWRAM', role: 'Owner' }));
      ls.setItem('billnaw_staff_token', makeFakeJwt({ storeCode: 'SHOP_LOWRAM', staffId: '1', role: 'Admin', tokenType: 'staff_session' }));
      ls.setItem('billnaw_active_staff', JSON.stringify({ id: 1, name: 'Owner', role: 'Admin' }));

      // Queue 3 active-store orders + 1 foreign-store order offline
      ls.setItem('billnaw_pending_pos_deduct_queue', JSON.stringify([
        { _storeCode: 'SHOP_LOWRAM', order: { id: 'OFF-1', items: [{ name: 'Chai', qty: 1 }] } },
        { _storeCode: 'SHOP_LOWRAM', order: { id: 'OFF-2', items: [{ name: 'Samosa', qty: 2 }] } },
        { _storeCode: 'SHOP_LOWRAM', order: { id: 'OFF-3', items: [{ name: 'Roll', qty: 1 }] } },
        { _storeCode: 'OTHER_SHOP', order: { id: 'OFF-OTHER', items: [{ name: 'Latte', qty: 1 }] } }
      ]));

      const fetchLog = [];
      const domMap = {
        invDishPickerModal: createEl('invDishPickerModal'),
        invDishPickerSearch: createEl('invDishPickerSearch'),
        invDishPickerList: createEl('invDishPickerList')
      };
      const manyMenuItems = Array.from({ length: 32 }, (_, i) => ({
        id: `D-${i + 1}`,
        name: `Dish Item ${i + 1}`,
        category: 'Mains',
        price: 100 + i,
        image: 'https://example.com/food.jpg'
      }));
      const sb = {
        console,
        setTimeout,
        clearTimeout,
        localStorage: ls,
        sessionStorage: createStorage(),
        navigator: { onLine: true, deviceMemory: 2, hardwareConcurrency: 4 },
        atob: s => Buffer.from(s, 'base64').toString('binary'),
        escapeHtml: s => String(s ?? ''),
        menuItems: manyMenuItems,
        document: {
          visibilityState: 'visible',
          addEventListener: () => {},
          getElementById: id => domMap[id] || null,
          querySelectorAll: () => [],
          createElement: () => createEl('tr')
        },
        fetch: async (url, init) => {
          fetchLog.push({ url: String(url), body: init?.body ? JSON.parse(init.body) : null });
          return { ok: true, status: 200, json: async () => ({ success: true, processed: 3 }) };
        }
      };
      sb.window = sb;
      vm.runInNewContext(invSrc, sb, { filename: 'js/culinary_inventory.js' });

      // 1) Low-RAM Dish Picker: renders 25 items + Load More (7 remaining), Lite Avatars, ZERO <img> tags!
      sb.culinaryInventory.openDishPickerModal();
      const pickerHtml1 = domMap.invDishPickerList.innerHTML;
      const itemCount1 = (pickerHtml1.match(/class="inv-dish-picker-item"/g) || []).length;
      assert.strictEqual(itemCount1, 25, `Expected 25 progressive items on page 1, got ${itemCount1}`);
      assert.ok(pickerHtml1.includes('Load More Dishes (7 remaining)'));
      assert.ok(pickerHtml1.includes('inv-lite-avatar'), 'Low-RAM device must render lightweight avatar chips');
      assert.ok(!pickerHtml1.includes('<img '), 'Low-RAM device Dish Picker must skip heavy <img> decoding');

      sb.culinaryInventory.loadMoreDishPicker();
      const itemCount2 = (domMap.invDishPickerList.innerHTML.match(/class="inv-dish-picker-item"/g) || []).length;
      assert.strictEqual(itemCount2, 32, `Expected all 32 items after Load More, got ${itemCount2}`);

      // 2) Batched offline flush: 3 active-store orders flushed in 1 single /api/inventory/pos-deduct-batch call!
      await sb.culinaryInventory.flushPendingPosDeductQueue();
      assert.strictEqual(fetchLog.length, 1, `Expected 1 single batch call for 3 queued orders, got ${fetchLog.length}`);
      assert.strictEqual(fetchLog[0].url, '/api/inventory/pos-deduct-batch');
      assert.strictEqual(fetchLog[0].body.orders.length, 3);
      const remainingQueue = JSON.parse(ls.getItem('billnaw_pending_pos_deduct_queue') || '[]');
      assert.strictEqual(remainingQueue.length, 1);
      assert.strictEqual(remainingQueue[0]._storeCode, 'OTHER_SHOP', 'Foreign shop queue must remain untouched');
    });

    await runTest('INV-01: Repository invariants preserved (strictly 26 .modal-close-btn, 0 raw button emojis, no legacy openDishRecipeModal in Dish Recipes tab)', async () => {
      const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
      const modalCloseMatches = html.match(/class="[^"]*\bmodal-close-btn\b[^"]*"/g) || [];
      assert.strictEqual(modalCloseMatches.length, 26, `Expected strictly 26 .modal-close-btn in index.html, found ${modalCloseMatches.length}`);

      const invSrc = fs.readFileSync(path.join(ROOT, 'js', 'culinary_inventory.js'), 'utf8');
      const dishTabStart = invSrc.indexOf('function renderDishCostingTab(');
      const dishTabEnd = invSrc.indexOf('window.renderDishCostingTab = renderDishCostingTab;');
      const dishTabCode = invSrc.slice(dishTabStart, dishTabEnd);
      assert.ok(!dishTabCode.includes('openDishRecipeModal('), 'renderDishCostingTab must NEVER call legacy openDishRecipeModal');
      assert.ok(dishTabCode.includes('openDishPickerModal()'), 'renderDishCostingTab must open Dish Picker popup');
      assert.ok(dishTabCode.includes('deleteDishRecipe('), 'renderDishCostingTab must expose Delete Recipe action');
    });
  } finally {
    global.fetch = prevFetch;
    invService.resetAllInventoryMemoryForTest();
    server.close();
  }

  console.log(`\nSummary: ${passed} passed, ${failed} failed\n`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
