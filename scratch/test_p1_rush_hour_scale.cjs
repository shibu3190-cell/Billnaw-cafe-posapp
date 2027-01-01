/**
 * TDD Suite: P1 Rush-Hour Scale, Concurrency & Cost Reduction
 * Covers:
 *   P1-1: Eliminate SDK + REST double-writes on high-churn entities
 *   P1-2: Decouple stock deduction from persistMenu() (kill checkout menu-sync storms)
 *   P1-3: Warm per-table dot-path updateMask + 1 MiB root-doc caps (customers/expenses/khata)
 *   P1-4: Sliding token refresh for Shop 30d JWT & Staff 24h JWT
 *   P1-5: Backend Firestore Service-Account OAuth2 auth provider (getFirestoreAuthHeaders)
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log(`  ✅ PASS: ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ❌ FAIL: ${name}`);
    console.error(`     ${err && err.stack ? err.stack.split('\n').slice(0, 3).join('\n     ') : err}`);
    failed++;
  }
}

(async () => {
  console.log('\n=== P1 Rush-Hour Scale & Cost Reduction TDD Suite ===\n');

  const coreCode = fs.readFileSync(path.join(ROOT, 'js/core.js'), 'utf8');
  const posCode = fs.readFileSync(path.join(ROOT, 'js/pos.js'), 'utf8');
  const serverCode = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  const netlifyCode = fs.readFileSync(path.join(ROOT, 'netlify/functions/api.js'), 'utf8');

  // -------------------------------------------------------------------------
  // P1-1: Eliminate SDK + REST Double-Writes
  // -------------------------------------------------------------------------
  await test('P1-1: js/core.js defines _shouldDirectWriteFirestoreSdk() and gates high-churn SDK double-writes', () => {
    assert.ok(coreCode.includes('function _shouldDirectWriteFirestoreSdk'), '_shouldDirectWriteFirestoreSdk helper must exist in js/core.js');
    const persistTablesBlock = coreCode.slice(coreCode.indexOf('function persistTables('), coreCode.indexOf('window.persistTables = persistTables;'));
    assert.ok(persistTablesBlock.includes('_shouldDirectWriteFirestoreSdk()'), 'persistTables must gate Client SDK double-write via _shouldDirectWriteFirestoreSdk()');
    const persistKotsBlock = coreCode.slice(coreCode.indexOf('function persistKots('), coreCode.indexOf('window.persistKots = persistKots;'));
    assert.ok(persistKotsBlock.includes('_shouldDirectWriteFirestoreSdk()'), 'persistKots must gate Client SDK double-write via _shouldDirectWriteFirestoreSdk()');
    const persistMenuBlock = coreCode.slice(coreCode.indexOf('function persistMenu('), coreCode.indexOf('function persistMenu(') + 3000);
    assert.ok(persistMenuBlock.includes('_shouldDirectWriteFirestoreSdk()'), 'persistMenu must gate Client SDK double-write via _shouldDirectWriteFirestoreSdk()');
  });

  // -------------------------------------------------------------------------
  // P1-2: Decouple Stock Deduction from persistMenu()
  // -------------------------------------------------------------------------
  await test('P1-2a: confirmCheckout() uses persistMenuStockDelta() instead of persistMenu() for trackStock deductions', () => {
    const idx = posCode.indexOf('let stockModified = false;');
    assert.ok(idx > 0, 'stockModified block must exist in js/pos.js');
    const blockEnd = posCode.indexOf('orderHistory.unshift(newOrder);', idx);
    assert.ok(blockEnd > idx, 'stockModified block end marker must exist in js/pos.js');
    const block = posCode.slice(idx, blockEnd);
    assert.ok(block.includes('persistMenuStockDelta'), 'Checkout stock deduction must call persistMenuStockDelta()');
    assert.ok(!block.includes('persistMenu();'), 'Checkout stock deduction must NOT call persistMenu()');
    assert.ok(coreCode.includes('function persistMenuStockDelta'), 'js/core.js must define persistMenuStockDelta()');
  });

  await test('P1-2b: syncStoreToFirestoreREST syncs stockUpdates to inventory_stock/levels without bumping menuVersion and hydrates on read-back', async () => {
    const syncMod = await import('file://' + path.join(ROOT, 'server/sync-service.js').replace(/\\/g, '/'));
    const origFetch = global.fetch;
    const calledUrls = [];
    let persistedLevels = {};
    try {
      global.fetch = async (url, opts = {}) => {
        const u = String(url);
        calledUrls.push({ url: u, method: opts.method || 'GET', body: opts.body });
        if (opts.method === 'PATCH' && u.includes('/inventory_stock/levels')) {
          const parsed = JSON.parse(opts.body);
          persistedLevels = { ...persistedLevels, ...(syncMod.firestoreValueToJson(parsed.fields.levels) || {}) };
          return { ok: true, status: 200, json: async () => ({}) };
        }
        if ((!opts.method || opts.method === 'GET') && u.includes('/inventory_stock/levels')) {
          return { ok: true, status: 200, json: async () => ({ fields: { levels: syncMod.jsonToFirestoreValue(persistedLevels) } }) };
        }
        if ((!opts.method || opts.method === 'GET') && u.includes('/shops/SHOP-P1-STOCK')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              fields: {
                menu: syncMod.jsonToFirestoreValue([{ id: 'item-1', name: 'Latte', trackStock: true, stockQty: 20, stock: 20 }]),
                menuVersion: syncMod.jsonToFirestoreValue(1)
              }
            })
          };
        }
        return { ok: true, status: 200, json: async () => ({ fields: {} }) };
      };
      await syncMod.syncStoreToFirestoreREST('SHOP-P1-STOCK', {
        menu: [{ id: 'item-1', name: 'Latte', trackStock: true, stockQty: 20, stock: 20 }],
        menuVersion: 1
      });
      calledUrls.length = 0;
      const res = await syncMod.syncStoreToFirestoreREST('SHOP-P1-STOCK', {
        stockUpdates: { 'item-1': 14, '__proto__': 99, 'bad-empty': '' }
      });
      assert.strictEqual(res.success, true, 'stockUpdates sync should succeed');
      const stockPatch = calledUrls.find(c => c.method === 'PATCH' && c.url.includes('/inventory_stock/levels'));
      assert.ok(stockPatch, 'Must PATCH /inventory_stock/levels subcollection doc');
      assert.ok(stockPatch.url.includes('updateMask.fieldPaths='), 'Stock PATCH must use per-item updateMask');
      const menuMetaAfterStock = calledUrls.filter(c => c.method === 'PATCH' && c.url.includes('/menu_meta/version'));
      assert.strictEqual(menuMetaAfterStock.length, 0, 'stockUpdates must NOT touch /menu_meta/version');

      // 1. Warm cache read-back must reflect updated stock (14) even after an intervening non-menu table sync
      await syncMod.syncStoreToFirestoreREST('SHOP-P1-STOCK', {
        tables: { '1': { status: 'occupied', items: [{ id: 'item-1', qty: 1 }], updatedAt: Date.now() } }
      });
      const warmRead = await syncMod.getStoreFromFirestoreREST('SHOP-P1-STOCK');
      assert.strictEqual(warmRead.menu[0].stockQty, 14, 'Warm cache read must retain stockQty 14 after intervening table tap');

      // 2. Forced cold Firestore read-back must hydrate stock (14) from /inventory_stock/levels
      const coldRead = await syncMod.getStoreFromFirestoreREST('SHOP-P1-STOCK', { forceRefresh: true });
      assert.strictEqual(coldRead.menu[0].stockQty, 14, 'Cold Firestore read must hydrate stockQty 14 from /inventory_stock/levels');

      // 3. Admin restock via persistMenu() must propagate to /inventory_stock/levels so cold reads never revert restocks
      await syncMod.syncStoreToFirestoreREST('SHOP-P1-STOCK', {
        menu: [{ id: 'item-1', name: 'Latte', trackStock: true, stockQty: 50, stock: 50, updatedAt: Date.now() }],
        menuVersion: 2
      });
      const coldReadAfterRestock = await syncMod.getStoreFromFirestoreREST('SHOP-P1-STOCK', { forceRefresh: true });
      assert.strictEqual(coldReadAfterRestock.menu[0].stockQty, 50, 'Admin restock via persistMenu() must not be reverted to 14 on cold read');
    } finally {
      global.fetch = origFetch;
    }
  });

  // -------------------------------------------------------------------------
  // P1-3: Per-Table Dot-Mask on Warm Containers + 1 MiB Root-Doc Caps
  // -------------------------------------------------------------------------
  await test('P1-3a: syncStoreToFirestoreREST uses per-table updateMask (tables.<tId>) for single-table updates even on warm containers', async () => {
    const syncMod = await import('file://' + path.join(ROOT, 'server/sync-service.js').replace(/\\/g, '/'));
    const origFetch = global.fetch;
    let patchUrl = '';
    try {
      global.fetch = async (url, opts = {}) => {
        const u = String(url);
        if ((!opts.method || opts.method === 'GET') && u.includes('/shops/SHOP-P1-DOTMASK')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              fields: {
                tables: syncMod.jsonToFirestoreValue({
                  '1': { status: 'occupied', items: [{ id: 'a', qty: 1 }], updatedAt: 1000 },
                  '2': { status: 'occupied', items: [{ id: 'b', qty: 2 }], updatedAt: 1000 }
                })
              }
            })
          };
        }
        if (opts.method === 'PATCH' && u.includes('/shops/SHOP-P1-DOTMASK?')) {
          patchUrl = u;
          return { ok: true, status: 200, json: async () => ({}) };
        }
        return { ok: true, status: 200, json: async () => ({}) };
      };
      const prevKeep = process.env.BILLNAW_KEEP_ROOT_DUPLICATION;
      process.env.BILLNAW_KEEP_ROOT_DUPLICATION = 'true';
      try {
        const res = await syncMod.syncStoreToFirestoreREST('SHOP-P1-DOTMASK', {
          tables: { '1': { status: 'occupied', items: [{ id: 'a', qty: 3 }], updatedAt: 2000 } },
          kots: [{ kot_id: 'K_DOT_1', status: 'PENDING', updatedAt: 2000 }]
        });
        assert.strictEqual(res.success, true);
        const expectedEncoded = encodeURIComponent('tables.`1`');
        assert.ok(
          patchUrl.includes(`updateMask.fieldPaths=${expectedEncoded}`),
          `Expected backtick-quoted Firestore DocumentMask updateMask.fieldPaths=${expectedEncoded}, got: ${patchUrl}`
        );
        assert.ok(
          !patchUrl.includes('updateMask.fieldPaths=tables&') && !patchUrl.endsWith('updateMask.fieldPaths=tables'),
          `Must NOT overwrite entire tables map when only Table 1 changed: ${patchUrl}`
        );
      } finally {
        if (prevKeep === undefined) delete process.env.BILLNAW_KEEP_ROOT_DUPLICATION; else process.env.BILLNAW_KEEP_ROOT_DUPLICATION = prevKeep;
      }
    } finally {
      global.fetch = origFetch;
    }
  });

  await test('P1-3b: syncStoreToFirestoreREST caps root customers (<=250, history<=10), expenses (<=100), and khata (<=200) to prevent 1 MiB breach', async () => {
    const syncMod = await import('file://' + path.join(ROOT, 'server/sync-service.js').replace(/\\/g, '/'));
    const origFetch = global.fetch;
    let patchedFields = null;
    try {
      global.fetch = async (url, opts = {}) => {
        const u = String(url);
        if ((!opts.method || opts.method === 'GET') && u.includes('/shops/SHOP-P1-CAPS')) {
          return { ok: true, status: 200, json: async () => ({ fields: {} }) };
        }
        if (opts.method === 'PATCH' && u.includes('/shops/SHOP-P1-CAPS?')) {
          patchedFields = JSON.parse(opts.body).fields;
          return { ok: true, status: 200, json: async () => ({}) };
        }
        return { ok: true, status: 200, json: async () => ({}) };
      };

      const bigCustomers = Array.from({ length: 320 }, (_, i) => ({
        id: `c_${i}`,
        name: `Cust ${i}`,
        updatedAt: 1000 + i,
        history: Array.from({ length: 25 }, (__, j) => ({ billNo: j + 1, total: 100 }))
      }));
      const bigExpenses = Array.from({ length: 150 }, (_, i) => ({ id: `e_${i}`, amount: 50, updatedAt: 1000 + i }));
      const bigKhata = Array.from({ length: 260 }, (_, i) => ({ id: `k_${i}`, balanceDue: 100, updatedAt: 1000 + i }));

      const res = await syncMod.syncStoreToFirestoreREST('SHOP-P1-CAPS', {
        customers: bigCustomers,
        expenses: bigExpenses,
        khata: bigKhata
      });
      assert.strictEqual(res.success, true);
      assert.ok(patchedFields, 'Root PATCH must have occurred');
      const customersOut = syncMod.firestoreValueToJson(patchedFields.customers);
      const expensesOut = syncMod.firestoreValueToJson(patchedFields.expenses);
      const khataOut = syncMod.firestoreValueToJson(patchedFields.khata);
      assert.ok(customersOut.length <= 250, `Expected customers <= 250, got ${customersOut.length}`);
      assert.ok(customersOut[0].history.length <= 10, `Expected per-customer history <= 10, got ${customersOut[0].history.length}`);
      assert.ok(expensesOut.length <= 100, `Expected expenses <= 100, got ${expensesOut.length}`);
      assert.ok(khataOut.length <= 200, `Expected khata <= 200, got ${khataOut.length}`);
    } finally {
      global.fetch = origFetch;
    }
  });

  // -------------------------------------------------------------------------
  // P1-4: Sliding Token Refresh (Shop 30d & Staff 24h)
  // -------------------------------------------------------------------------
  await test('P1-4a: enforceTenantRbac emits refreshedToken (<7d left) and refreshedStaffToken (<6h left) automatically', async () => {
    const authMod = await import('file://' + path.join(ROOT, 'server/auth-service.js').replace(/\\/g, '/'));
    // Shop token expiring in 2 days (< 7 day sliding window)
    const expiringShopToken = authMod.createSignedAuthToken({
      email: 'owner@p1cafe.com',
      storeCode: 'SHOP-P1-REFRESH',
      role: 'Owner',
      ttlSeconds: 2 * 24 * 3600
    });
    // Staff token expiring in 2 hours (< 6 hour sliding window)
    const expiringStaffToken = authMod.createStaffSessionToken({
      storeCode: 'SHOP-P1-REFRESH',
      email: 'owner@p1cafe.com',
      staffId: 'stf_9',
      staffName: 'Ravi',
      role: 'Cashier',
      ttlSeconds: 2 * 3600
    });

    const rbac = authMod.enforceTenantRbac({
      headers: {
        authorization: `Bearer ${expiringShopToken}`,
        'x-staff-token': expiringStaffToken,
        'x-shop-id': 'SHOP-P1-REFRESH'
      }
    }, { requiredPermission: 'take_orders' });

    assert.strictEqual(rbac.authorized, true, 'Expiring valid tokens must be authorized');
    assert.ok(rbac.refreshedToken && rbac.refreshedToken.length > 20, 'Must emit refreshedToken when < 7 days left');
    assert.ok(rbac.refreshedStaffToken && rbac.refreshedStaffToken.length > 20, 'Must emit refreshedStaffToken when < 6 hours left');

    // Fresh tokens should NOT trigger unnecessary re-signing
    const freshShopToken = authMod.createSignedAuthToken({
      email: 'owner@p1cafe.com',
      storeCode: 'SHOP-P1-REFRESH',
      role: 'Owner',
      ttlSeconds: 30 * 24 * 3600
    });
    const freshStaffToken = authMod.createStaffSessionToken({
      storeCode: 'SHOP-P1-REFRESH',
      email: 'owner@p1cafe.com',
      staffId: 'stf_9',
      staffName: 'Ravi',
      role: 'Cashier',
      ttlSeconds: 24 * 3600
    });
    const freshRbac = authMod.enforceTenantRbac({
      headers: {
        authorization: `Bearer ${freshShopToken}`,
        'x-staff-token': freshStaffToken,
        'x-shop-id': 'SHOP-P1-REFRESH'
      }
    }, { requiredPermission: 'take_orders' });
    assert.strictEqual(freshRbac.authorized, true);
    assert.strictEqual(freshRbac.refreshedToken, null, 'Fresh 30d shop token should not emit refreshedToken');
    assert.strictEqual(freshRbac.refreshedStaffToken, null, 'Fresh 24h staff token should not emit refreshedStaffToken');

    // Temporary 30-min elevatedMenu token must NEVER be sliding-refreshed into a 24h token
    const elevatedToken = authMod.createStaffSessionToken({
      storeCode: 'SHOP-P1-REFRESH',
      email: 'owner@p1cafe.com',
      staffId: 'stf_waiter',
      staffName: 'Amit',
      role: 'Floor Server',
      elevatedMenu: true,
      ttlSeconds: 30 * 60
    });
    const elevRbac = authMod.enforceTenantRbac({
      headers: {
        authorization: `Bearer ${freshShopToken}`,
        'x-staff-token': elevatedToken,
        'x-shop-id': 'SHOP-P1-REFRESH'
      }
    }, { requiredPermission: 'manage_menu' });
    assert.strictEqual(elevRbac.authorized, true);
    assert.strictEqual(elevRbac.refreshedStaffToken, null, 'Temporary 30-min elevatedMenu token must NEVER be sliding-refreshed');

    // skipTokenRefresh (used on /logout) must suppress all refreshed tokens
    const logoutRbac = authMod.enforceTenantRbac({
      headers: {
        authorization: `Bearer ${expiringShopToken}`,
        'x-staff-token': expiringStaffToken,
        'x-shop-id': 'SHOP-P1-REFRESH'
      }
    }, { requireStoreCode: false, requiredPermission: null, skipTokenRefresh: true });
    assert.strictEqual(logoutRbac.authorized, true);
    assert.strictEqual(logoutRbac.refreshedToken, null, 'Logout must not emit refreshedToken');
    assert.strictEqual(logoutRbac.refreshedStaffToken, null, 'Logout must not emit refreshedStaffToken');
  });

  await test('P1-4b: server.js, netlify/functions/api.js, and js/core.js propagate & persist x-refreshed-staff-token', () => {
    assert.ok(serverCode.includes("'x-refreshed-staff-token'"), 'server.js guardRoute must emit x-refreshed-staff-token');
    assert.ok(netlifyCode.includes("'x-refreshed-staff-token'") && netlifyCode.includes('x-refreshed-staff-token'), 'netlify/functions/api.js must expose & emit x-refreshed-staff-token');
    assert.ok(coreCode.includes("response.headers.get('x-refreshed-staff-token')"), 'js/core.js billnawFetch must capture x-refreshed-staff-token');
  });

  // -------------------------------------------------------------------------
  // P1-5: Backend Firestore Service-Account OAuth2 Auth
  // -------------------------------------------------------------------------
  await test('P1-5: server/sync-service.js exports getFirestoreAuthHeaders() returning {} when unconfigured', async () => {
    const syncMod = await import('file://' + path.join(ROOT, 'server/sync-service.js').replace(/\\/g, '/'));
    assert.strictEqual(typeof syncMod.getFirestoreAuthHeaders, 'function', 'getFirestoreAuthHeaders must be exported');
    const hdrs = await syncMod.getFirestoreAuthHeaders();
    assert.strictEqual(typeof hdrs, 'object');
  });

  // -------------------------------------------------------------------------
  // P1-6: Production Rollout & Edge-Case Hardening (?v=3008, 429 stock, IDB multi-write, deleted-item guard)
  // -------------------------------------------------------------------------
  await test('P1-6a: PWA cache version bumped (>= ?v=3008 / >= v4.2.0) and synced across index.html, service-worker.js, and public/sw.js', () => {
    const indexHtml = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
    const swJs = fs.readFileSync(path.join(ROOT, 'service-worker.js'), 'utf8');
    const pubSwJs = fs.readFileSync(path.join(ROOT, 'public/sw.js'), 'utf8');
    const assetVerMatch = swJs.match(/ASSET_VER\s*=\s*'(\d+)'/);
    assert.ok(assetVerMatch && Number(assetVerMatch[1]) >= 3008, 'service-worker.js ASSET_VER must be >= 3008');
    const ver = assetVerMatch[1];
    assert.ok(indexHtml.includes(`js/core.js?v=${ver}`) && indexHtml.includes(`js/pos.js?v=${ver}`), `index.html must reference ?v=${ver}`);
    assert.ok(!indexHtml.includes('?v=3007'), 'Stale ?v=3007 references must be removed from index.html');
    assert.ok(/CACHE_VERSION = 'billnaw-pos-shell-v4\.[2-9]\.\d+'/.test(swJs), 'service-worker.js CACHE_VERSION must be >= v4.2.0');
    assert.strictEqual(swJs, pubSwJs, 'public/sw.js must be byte-identical to service-worker.js');
  });

  await test('P1-6b: 429 quota fallback preserves stockUpdates on cached menu and _stockLevels', async () => {
    const syncMod = await import('file://' + path.join(ROOT, 'server/sync-service.js').replace(/\\/g, '/'));
    const origFetch = global.fetch;
    try {
      global.fetch = async (url, opts = {}) => {
        const u = String(url);
        if (opts.method === 'PATCH' && u.includes('/shops/SHOP-P1-429?')) {
          return { ok: false, status: 429, text: async () => 'Quota exceeded' };
        }
        return { ok: true, status: 200, json: async () => ({ fields: {} }) };
      };
      await syncMod.syncStoreToFirestoreREST('SHOP-P1-429', {
        menu: [{ id: 'm1', name: 'Tea', trackStock: true, stockQty: 30, stock: 30 }],
        menuVersion: 1
      });
      const fallbackRes = await syncMod.syncStoreToFirestoreREST('SHOP-P1-429', {
        stockUpdates: { m1: 25 }
      });
      assert.strictEqual(fallbackRes.success, true);
      assert.strictEqual(fallbackRes.quotaFallback, true);
      const cachedRead = await syncMod.getStoreFromFirestoreREST('SHOP-P1-429');
      assert.strictEqual(cachedRead.menu[0].stockQty, 25, '429 quota fallback must retain updated stockQty 25');
    } finally {
      global.fetch = origFetch;
    }
  });

  await test('P1-6c: addToCart() & modifyQty(delta > 0) block deleted/unavailable menu items while allowing decrement', () => {
    const addIdx = posCode.indexOf('function addToCart(');
    const addBlock = posCode.slice(addIdx, addIdx + 900);
    assert.ok(addBlock.includes('menuItem.isDeleted === true || menuItem.isAvailable === false'), 'addToCart must block deleted/unavailable items');
    const modIdx = posCode.indexOf('function modifyQty(');
    const modBlock = posCode.slice(modIdx, modIdx + 1100);
    assert.ok(modBlock.includes('isRemotelyDeleted') && modBlock.includes('menuItem.isDeleted === true || menuItem.isAvailable === false'), 'modifyQty(delta > 0) must block both locally and remotely deleted items while still permitting removal (delta < 0)');
  });

  await test('P1-6d: dispatchBackendStoreSync hydrates qMapBefore & qMapErr via _readOfflineSyncQueueMapWithIdbFallback()', () => {
    assert.ok(coreCode.includes('async function _readOfflineSyncQueueMapWithIdbFallback'), '_readOfflineSyncQueueMapWithIdbFallback must exist');
    assert.ok(coreCode.includes('const qMapBefore = await _readOfflineSyncQueueMapWithIdbFallback()'), 'qMapBefore must hydrate from IDB/memory fallback');
    assert.ok(coreCode.includes('const qMapErr = await _readOfflineSyncQueueMapWithIdbFallback()'), 'qMapErr must hydrate from IDB/memory fallback');
  });

  console.log(`\n=== Results: ${passed} passed, ${failed} failed ===\n`);
  process.exit(failed > 0 ? 1 : 0);
})();
