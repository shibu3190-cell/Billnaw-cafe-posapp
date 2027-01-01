const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { pathToFileURL } = require('url');

const ROOT = path.resolve(__dirname, '..');

function makeFirestoreVal(val) {
  if (val === null || val === undefined) return { nullValue: null };
  if (typeof val === 'boolean') return { booleanValue: val };
  if (typeof val === 'number') {
    return Number.isInteger(val) ? { integerValue: String(val) } : { doubleValue: val };
  }
  if (typeof val === 'string') return { stringValue: val };
  if (Array.isArray(val)) return { arrayValue: { values: val.map(makeFirestoreVal) } };
  if (typeof val === 'object') {
    const fields = {};
    for (const [k, v] of Object.entries(val)) {
      if (v !== undefined) fields[k] = makeFirestoreVal(v);
    }
    return { mapValue: { fields } };
  }
  return { stringValue: String(val) };
}

function makeFirestoreFields(obj) {
  const fields = {};
  for (const [k, v] of Object.entries(obj || {})) {
    if (v !== undefined) fields[k] = makeFirestoreVal(v);
  }
  return fields;
}

async function runTests() {
  console.log('=== Pre-P3 Audit Remediation TDD Suite ===\n');

  // ---------------------------------------------------------------------------
  // TEST 1: Single-Flight Coalescing in js/core.js (No Concurrent Store POSTs)
  // ---------------------------------------------------------------------------
  console.log('[TEST 1] Client dispatchBackendStoreSync single-flight coalescing...');
  {
    const coreSrc = fs.readFileSync(path.join(ROOT, 'js', 'core.js'), 'utf8');
    const storageMap = new Map([
      ['billnaw_store_code', 'SHOP_TEST_COALESCE'],
      ['billnaw_auth_token', 'tok_test_123'],
      ['billnaw_auth_mode', 'authenticated'],
      ['billnaw_active_staff', JSON.stringify({ id: 1, name: 'Admin', role: 'Admin' })],
      ['billnaw_store_staff', JSON.stringify([{ id: 1, name: 'Admin', role: 'Admin' }])]
    ]);
    const localStorageMock = {
      getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
      setItem: (k, v) => storageMap.set(k, String(v)),
      removeItem: (k) => storageMap.delete(k)
    };
    const sessionStorageMock = {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {}
    };

    let activeFetches = 0;
    let maxConcurrentFetches = 0;
    const dispatchedBodies = [];
    const fetchResolvers = [];

    const mockFetch = (url, opts) => {
      if (String(url).includes('/api/sync/store-data') && opts && opts.method === 'POST') {
        activeFetches++;
        if (activeFetches > maxConcurrentFetches) maxConcurrentFetches = activeFetches;
        dispatchedBodies.push(JSON.parse(opts.body));
        return new Promise((resolve) => {
          fetchResolvers.push(() => {
            activeFetches--;
            resolve({
              ok: true,
              status: 200,
              json: async () => ({ success: true, storeCode: 'SHOP_TEST_COALESCE' })
            });
          });
        });
      }
      return Promise.resolve({ ok: true, status: 200, json: async () => ({}) });
    };

    const sandbox = {
      console,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      Promise,
      Date,
      Math,
      JSON,
      Object,
      Array,
      Number,
      String,
      Boolean,
      Set,
      Map,
      Error,
      TextEncoder,
      AbortController,
      Headers,
      URL,
      URLSearchParams,
      CustomEvent: class CustomEvent { constructor(n, d) { this.type = n; this.detail = d?.detail; } },
      localStorage: localStorageMock,
      sessionStorage: sessionStorageMock,
      navigator: { onLine: true, userAgent: 'TestBrowser' },
      document: {
        getElementById: () => null,
        querySelector: () => null,
        querySelectorAll: () => [],
        addEventListener: () => {},
        visibilityState: 'visible',
        createElement: () => ({ style: {}, classList: { add() {}, remove() {} }, appendChild() {} })
      },
      fetch: mockFetch
    };
    sandbox.window = sandbox;
    sandbox.self = sandbox;
    sandbox.globalThis = sandbox;
    sandbox.window.addEventListener = () => {};
    sandbox.window.dispatchEvent = () => {};
    sandbox.window.currentStaff = { id: 1, name: 'Admin', role: 'Admin' };
    sandbox.shopProfile = { storeCode: 'SHOP_TEST_COALESCE', id: 'SHOP_TEST_COALESCE', ownerEmail: 'owner@test.com' };

    vm.createContext(sandbox);
    vm.runInContext(coreSrc, sandbox, { filename: 'js/core.js' });

    // Fire 3 rapid immediate pushes while the 1st request is still in-flight
    const p1 = sandbox.window.dispatchBackendStoreSync({ tables: { '1': { id: '1', status: 'saved', updatedAt: 1001, items: [{ id: 1, name: 'Tea', qty: 1, price: 20 }] } } }, true);
    await new Promise(r => setTimeout(r, 20));
    const p2 = sandbox.window.dispatchBackendStoreSync({ tables: { '2': { id: '2', status: 'saved', updatedAt: 1002, items: [{ id: 2, name: 'Coffee', qty: 1, price: 40 }] } } }, true);
    const p3 = sandbox.window.dispatchBackendStoreSync({ tables: { '3': { id: '3', status: 'saved', updatedAt: 1003, items: [{ id: 3, name: 'Soup', qty: 1, price: 90 }] } } }, true);
    await new Promise(r => setTimeout(r, 20));

    assert.strictEqual(maxConcurrentFetches, 1, `Expected max 1 concurrent POST /api/sync/store-data, got ${maxConcurrentFetches}`);
    assert.strictEqual(dispatchedBodies.length, 1, `Expected only 1 POST while 1st is in-flight, got ${dispatchedBodies.length}`);

    // Complete 1st POST -> should coalesce p2 + p3 into ONE follow-up POST
    fetchResolvers.shift()();
    await new Promise(r => setTimeout(r, 40));

    assert.strictEqual(dispatchedBodies.length, 2, `Expected p2+p3 coalesced into 1 follow-up POST (total 2), got ${dispatchedBodies.length}`);
    assert.strictEqual(maxConcurrentFetches, 1, `Max concurrent POSTs must stay 1, got ${maxConcurrentFetches}`);
    assert.ok(dispatchedBodies[1].tables && dispatchedBodies[1].tables['2'] && dispatchedBodies[1].tables['3'], 'Coalesced 2nd POST must contain both table 2 and table 3 deltas');

    // Complete 2nd POST -> all 3 promises must resolve true
    fetchResolvers.shift()();
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    assert.strictEqual(r1, true);
    assert.strictEqual(r2, true);
    assert.strictEqual(r3, true);
    console.log('  PASS: Rapid immediate pushes serialized (max concurrency 1) and coalesced into 1 follow-up POST.');
  }

  // ---------------------------------------------------------------------------
  // TEST 2 & 3: Inventory CAS Retry on 412/409/400-FAILED_PRECONDITION & Fail-Closed
  // ---------------------------------------------------------------------------
  console.log('\n[TEST 2] Inventory executeTenantInventoryMutation OCC retry on CAS 412 conflict...');
  {
    const prevNodeEnv = process.env.NODE_ENV;
    const prevAllow = process.env.BILLNAW_ALLOW_TEST_INVENTORY_FIRESTORE;
    process.env.NODE_ENV = 'test';
    process.env.BILLNAW_ALLOW_TEST_INVENTORY_FIRESTORE = '1';

    const invUrl = pathToFileURL(path.join(ROOT, 'server', 'inventory-service.js')).href;
    const invSvc = await import(invUrl);
    const origFetch = global.fetch;

    try {
      const storeCode = 'SHOP_CAS_RETRY_TEST';
      invSvc.resetAllInventoryMemoryForTest();

      // Simulate cloud Firestore document that advances between hydration and PATCH #1 (another warm container wrote concurrently)
      let cloudUpdateTime = '2026-12-09T15:33:50.000Z';
      let cloudState = {
        version: 1,
        culinaryVersion: 100,
        storeCode,
        updatedAt: cloudUpdateTime,
        rawMaterials: [
          { id: 'RM-TOMATO', name: 'Tomato', unit: 'kg', current_stock: 10.0, min_threshold: 2, cost_per_unit: 90 }
        ],
        subRecipes: [],
        recipes: [
          {
            id: 'REC-101',
            menu_item_id: '101',
            dish_name: 'Chicken Soup',
            components: [{ type: 'raw', id: 'RM-TOMATO', name: 'Tomato', exact_quantity: 0.05, unit: 'kg' }]
          }
        ],
        batchHistory: [],
        deductionHistory: [],
        purchaseOrders: [],
        transfers: [],
        wastageHistory: [],
        restockExpensesHistory: [],
        processedOrderIds: [],
        orderEditVersions: {}
      };

      let getCount = 0;
      let patchCount = 0;

      global.fetch = async (url, opts = {}) => {
        const u = String(url);
        if (u.includes('oauth2.googleapis.com') || u.includes('metadata.google')) {
          return { ok: true, status: 200, json: async () => ({ access_token: 'mock_tok', expires_in: 3600 }) };
        }
        if (u.includes('/culinary/state')) {
          if (!opts.method || opts.method === 'GET') {
            getCount++;
            return {
              ok: true,
              status: 200,
              json: async () => ({
                updateTime: cloudUpdateTime,
                fields: {
                  storeCode: { stringValue: storeCode },
                  updatedAt: { stringValue: cloudUpdateTime },
                  payloadJson: { stringValue: JSON.stringify(cloudState) }
                }
              })
            };
          }
          if (opts.method === 'PATCH') {
            patchCount++;
            if (patchCount === 1) {
              // Simulate another container committing Order-A (-0.10 kg) just before our PATCH #1 arrives
              cloudUpdateTime = '2026-12-09T15:33:51.000Z';
              cloudState = {
                ...cloudState,
                culinaryVersion: 101,
                updatedAt: cloudUpdateTime,
                rawMaterials: [{ ...cloudState.rawMaterials[0], current_stock: 9.90 }],
                processedOrderIds: ['ORD-CONCURRENT-A']
              };
              return {
                ok: false,
                status: 412,
                text: async () => JSON.stringify({ error: { code: 400, status: 'FAILED_PRECONDITION', message: 'updateTime mismatch' } }),
                json: async () => ({ error: { code: 400, status: 'FAILED_PRECONDITION' } })
              };
            }
            // Attempt 2 must send the freshly hydrated updateTime and deduct 0.05 from 9.90 -> 9.85
            assert.ok(u.includes(encodeURIComponent('2026-12-09T15:33:51.000Z')), `Retry PATCH must use fresh updateTime, got URL: ${u}`);
            const parsedBody = JSON.parse(opts.body);
            const persistedPayload = JSON.parse(parsedBody.fields.payloadJson.stringValue);
            cloudUpdateTime = '2026-12-09T15:33:52.000Z';
            cloudState = persistedPayload;
            return {
              ok: true,
              status: 200,
              json: async () => ({ updateTime: cloudUpdateTime })
            };
          }
        }
        return { ok: false, status: 404, text: async () => '' };
      };

      const res = await invSvc.executeTenantInventoryMutation(storeCode, (sc) =>
        invSvc.deductOrderInventory({ id: 'ORD-B', items: [{ id: '101', name: 'Chicken Soup', qty: 1 }] }, sc)
      );

      assert.strictEqual(res.status, 200, 'Expected 200 OK after CAS retry');
      assert.strictEqual(patchCount, 2, `Expected 2 PATCH attempts (1 conflict + 1 retry), got ${patchCount}`);
      assert.ok(getCount >= 2, `Expected re-hydration GET on CAS retry, got ${getCount}`);
      const remaining = cloudState.rawMaterials[0].current_stock;
      assert.strictEqual(remaining, 9.85, `Expected combined stock 10.0 - 0.10 (other container) - 0.05 (this order) = 9.85, got ${remaining}`);
      assert.ok(cloudState.processedOrderIds.includes('ORD-CONCURRENT-A'), 'Must preserve concurrent container order ID');
      assert.ok(cloudState.processedOrderIds.includes('ORD-B'), 'Must include retried order ID');
      console.log('  PASS: CAS 412 conflict auto-rehydrated fresh state and committed 9.85 kg with 0 lost deductions.');

      // TEST 3: Non-CAS 500 error must NOT retry endlessly and must still fail closed with 503
      console.log('\n[TEST 3] Inventory non-CAS 500 error still fails closed with 503 without blind retry...');
      patchCount = 0;
      global.fetch = async (url, opts = {}) => {
        const u = String(url);
        if (u.includes('/culinary/state') && (!opts.method || opts.method === 'GET')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              updateTime: cloudUpdateTime,
              fields: { payloadJson: { stringValue: JSON.stringify(cloudState) } }
            })
          };
        }
        if (u.includes('/culinary/state') && opts.method === 'PATCH') {
          patchCount++;
          return { ok: false, status: 500, text: async () => 'Internal Server Error' };
        }
        return { ok: false, status: 404, text: async () => '' };
      };

      let threw503 = false;
      try {
        await invSvc.executeTenantInventoryMutation(storeCode, (sc) =>
          invSvc.deductOrderInventory({ id: 'ORD-OUTAGE', items: [{ id: '101', name: 'Chicken Soup', qty: 1 }] }, sc)
        );
      } catch (e) {
        threw503 = e && e.status === 503;
      }
      assert.strictEqual(threw503, true, 'Non-CAS Firestore 500 must fail closed with status 503');
      assert.strictEqual(patchCount, 1, `Non-CAS 500 should not retry as CAS conflict; expected 1 PATCH, got ${patchCount}`);
      console.log('  PASS: Non-CAS 500 fails closed with 503 on attempt 1.');
    } finally {
      global.fetch = origFetch;
      if (prevAllow === undefined) delete process.env.BILLNAW_ALLOW_TEST_INVENTORY_FIRESTORE;
      else process.env.BILLNAW_ALLOW_TEST_INVENTORY_FIRESTORE = prevAllow;
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevNodeEnv;
    }
  }

  // ---------------------------------------------------------------------------
  // TEST 4, 5, 6: Sync Subcollection Write Guards & Metadata Parity (server/sync-service.js)
  // ---------------------------------------------------------------------------
  console.log('\n[TEST 4-6] Server sync-service redundant write guards, profile.menuVersion, and history status...');
  {
    const syncUrl = pathToFileURL(path.join(ROOT, 'server', 'sync-service.js')).href;
    const syncSvc = await import(syncUrl);
    const origFetch = global.fetch;

    const storeCode = 'SHOP_GUARD_AUDIT_' + Date.now();
    const existingStaff = [
      { id: 1, name: 'Admin', role: 'Admin', pinHash: 'aaa' },
      { id: 2, name: 'Cashier1', role: 'Cashier', pinHash: 'bbb' },
      { id: 3, name: 'Waiter1', role: 'Floor Server', pinHash: 'ccc' }
    ];
    const existingMenu = [
      { id: 101, name: 'Tea', price: 20, trackStock: true, stock: 5, stockQty: 5 },
      { id: 102, name: 'Soup', price: 120, trackStock: false }
    ];
    const existingRootDoc = {
      name: `projects/test/databases/test/documents/shops/${storeCode}`,
      updateTime: '2026-12-09T17:00:00.000Z',
      fields: makeFirestoreFields({
        storeCode,
        menuVersion: 1795339807140,
        profile: { name: 'Billnaw', storeCode, menuVersion: 1795339807135 },
        staff: existingStaff,
        menu: existingMenu,
        history: []
      })
    };
    const existingStockDoc = {
      name: `projects/test/databases/test/documents/shops/${storeCode}/inventory_stock/levels`,
      updateTime: '2026-12-09T17:00:00.000Z',
      fields: makeFirestoreFields({
        storeCode,
        levels: { '101': 5 },
        itemTimestamps: { '101': 1796830000000 }
      })
    };

    const patches = [];
    global.fetch = async (url, opts = {}) => {
      const u = String(url);
      const method = (opts.method || 'GET').toUpperCase();
      if (method === 'GET') {
        if (u.includes('/inventory_stock/levels')) {
          return { ok: true, status: 200, json: async () => existingStockDoc };
        }
        if (u.includes(`/shops/${storeCode}`)) {
          return { ok: true, status: 200, json: async () => existingRootDoc };
        }
        return { ok: false, status: 404, text: async () => '' };
      }
      if (method === 'PATCH') {
        patches.push({ url: u, body: opts.body ? JSON.parse(opts.body) : null });
        return { ok: true, status: 200, json: async () => ({ updateTime: new Date().toISOString() }) };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    };

    try {
      // Case A: Reload sync with identical staff, identical menu+menuVersion, identical tracked stock,
      // stale profile.menuVersion (1795339807135), and an order missing explicit `status`
      const resA = await syncSvc.syncStoreToFirestoreREST(storeCode, {
        storeCode,
        profile: { name: 'Billnaw', storeCode, menuVersion: 1795339807135 },
        staff: existingStaff.map(s => ({ ...s })),
        menu: existingMenu.map(m => ({ ...m })),
        menuVersion: 1795339807140,
        history: [
          { id: 'ORD_1079', billNo: 1079, amount: 120, items: 'Soup (x1)', created_at: '2026-12-09T15:33:49.662Z' }
        ]
      });
      assert.strictEqual(resA.success, true);

      const staffPatchesA = patches.filter(p => p.url.includes('/staff/'));
      const metaPatchesA = patches.filter(p => p.url.includes('/menu_meta/version'));
      const stockPatchesA = patches.filter(p => p.url.includes('/inventory_stock/levels'));
      const rootPatchA = patches.find(p => p.url.includes(`/shops/${storeCode}?`));

      assert.strictEqual(staffPatchesA.length, 0, `Unchanged staff must trigger 0 /staff/* PATCHes, got ${staffPatchesA.length}`);
      assert.strictEqual(metaPatchesA.length, 0, `Unchanged menuVersion/count must trigger 0 /menu_meta/version PATCHes, got ${metaPatchesA.length}`);
      assert.strictEqual(stockPatchesA.length, 0, `Unchanged tracked stock must trigger 0 /inventory_stock/levels PATCHes, got ${stockPatchesA.length}`);

      // Verify profile.menuVersion converged to >= 1795339807140
      const patchedProfileVer = Number(rootPatchA?.body?.fields?.profile?.mapValue?.fields?.menuVersion?.integerValue || 0);
      assert.ok(patchedProfileVer >= 1795339807140, `Expected profile.menuVersion converged to >= 1795339807140, got ${patchedProfileVer}`);

      // Verify invoice subdoc normalized missing status to 'PAID' (and Phase 3A keeps root doc free of history duplication)
      const invPatchA = patches.find(p => p.url.includes('/invoices/ORD_1079'));
      const patchedHistoryItem = invPatchA?.body?.fields || rootPatchA?.body?.fields?.history?.arrayValue?.values?.[0]?.mapValue?.fields;
      assert.strictEqual(patchedHistoryItem?.status?.stringValue, 'PAID', `Expected invoice history entry status normalized to 'PAID', got ${patchedHistoryItem?.status?.stringValue}`);
      console.log('  PASS (Case A): 0 redundant staff/menu_meta/inventory_stock writes; profile.menuVersion & history.status converged.');

      // Case B: Actual delta — change ONLY 1 staff name, add 1 menu item (version bump), change stock 5 -> 8
      patches.length = 0;
      const modifiedStaff = existingStaff.map(s => (s.id === 2 ? { ...s, name: 'Cashier1-Updated' } : { ...s }));
      const modifiedMenu = [
        { id: 101, name: 'Tea', price: 20, trackStock: true, stock: 8, stockQty: 8 },
        { id: 102, name: 'Soup', price: 120, trackStock: false },
        { id: 103, name: 'Coffee', price: 50, trackStock: false }
      ];
      const resB = await syncSvc.syncStoreToFirestoreREST(storeCode, {
        storeCode,
        staff: modifiedStaff,
        menu: modifiedMenu,
        menuVersion: 1795339807141,
        stockModifiedIds: ['101']
      });
      assert.strictEqual(resB.success, true);

      const staffPatchesB = patches.filter(p => p.url.includes('/staff/'));
      const metaPatchesB = patches.filter(p => p.url.includes('/menu_meta/version'));
      const stockPatchesB = patches.filter(p => p.url.includes('/inventory_stock/levels'));
      assert.strictEqual(staffPatchesB.length, 1, `Modifying 1 of 3 staff must PATCH only 1 staff subdoc, got ${staffPatchesB.length}`);
      assert.ok(staffPatchesB[0].url.includes('/staff/2'), `Expected /staff/2 patch, got ${staffPatchesB[0].url}`);
      assert.strictEqual(metaPatchesB.length, 1, `Bumped menuVersion must PATCH /menu_meta/version once, got ${metaPatchesB.length}`);
      assert.strictEqual(stockPatchesB.length, 1, `Changed stock (5 -> 8) must PATCH /inventory_stock/levels once, got ${stockPatchesB.length}`);
      console.log('  PASS (Case B): Real deltas PATCH only changed staff/2, menu_meta/version, and inventory_stock/levels.');

      // Case C: Cold container without stockModifiedIds — newer client itemTs MUST update cloud stock (not dropped by server nowStockMs)
      patches.length = 0;
      const coldStoreCode = 'SHOP_GUARD_COLD_' + Date.now();
      const coldExistingRoot = {
        name: `projects/test/databases/test/documents/shops/${coldStoreCode}`,
        updateTime: '2026-12-09T17:00:00.000Z',
        fields: makeFirestoreFields({
          storeCode: coldStoreCode,
          menuVersion: 100,
          menu: [{ id: 201, name: 'ColdTea', price: 25, trackStock: true, stock: 14, stockQty: 14 }]
        })
      };
      const coldExistingStock = {
        name: `projects/test/databases/test/documents/shops/${coldStoreCode}/inventory_stock/levels`,
        updateTime: '2026-12-09T17:00:00.000Z',
        fields: makeFirestoreFields({
          storeCode: coldStoreCode,
          levels: { '201': 14 },
          itemTimestamps: { '201': 1700000000000 }
        })
      };
      const prevGlobalFetch = global.fetch;
      global.fetch = async (url, opts = {}) => {
        const u = String(url);
        const method = (opts.method || 'GET').toUpperCase();
        if (method === 'GET') {
          if (u.includes('/inventory_stock/levels')) return { ok: true, status: 200, json: async () => coldExistingStock };
          if (u.includes(`/shops/${coldStoreCode}`)) return { ok: true, status: 200, json: async () => coldExistingRoot };
          return { ok: false, status: 404, text: async () => '' };
        }
        if (method === 'PATCH') {
          patches.push({ url: u, body: opts.body ? JSON.parse(opts.body) : null });
          return { ok: true, status: 200, json: async () => ({ updateTime: new Date().toISOString() }) };
        }
        return { ok: true, status: 200, json: async () => ({}) };
      };
      try {
        const clientEditTs = Date.now() - 1000; // Strictly older than server Date.now(), strictly newer than cloudDocTs (1700000000000)
        const resC = await syncSvc.syncStoreToFirestoreREST(coldStoreCode, {
          storeCode: coldStoreCode,
          menuVersion: 101,
          menu: [{ id: 201, name: 'ColdTea', price: 25, trackStock: true, stock: 50, stockQty: 50, updatedAt: clientEditTs }]
        });
        assert.strictEqual(resC.success, true);
        const stockPatchesC = patches.filter(p => p.url.includes('/inventory_stock/levels'));
        assert.strictEqual(stockPatchesC.length, 1, `Cold-container stock update without stockModifiedIds must PATCH /inventory_stock/levels, got ${stockPatchesC.length}`);
        assert.strictEqual(resC.stockLevels['201'], 50, `Expected stockLevels['201'] = 50, got ${JSON.stringify(resC.stockLevels)}`);
        console.log('  PASS (Case C): Cold-container menu stock edit (without stockModifiedIds) updates /inventory_stock/levels cleanly.');
      } finally {
        global.fetch = prevGlobalFetch;
      }
    } finally {
      global.fetch = origFetch;
    }
  }

  // ---------------------------------------------------------------------------
  // TEST 7: Reload Staff Presence Recovery (js/staff.js + js/cloud-sync.js)
  // ---------------------------------------------------------------------------
  console.log('\n[TEST 7] Staff presence recovers to online after page reload (even when Firestore initializes late)...');
  {
    const staffSrc = fs.readFileSync(path.join(ROOT, 'js', 'staff.js'), 'utf8');
    const cloudSyncSrc = fs.readFileSync(path.join(ROOT, 'js', 'cloud-sync.js'), 'utf8');

    // Static + Behavioral verification
    assert.ok(
      staffSrc.includes('registerStaffSessionCloud(') &&
      staffSrc.slice(staffSrc.indexOf('function unlockTerminal('), staffSrc.indexOf('function unlockTerminal(') + 3200).includes('registerStaffSessionCloud'),
      'unlockTerminal() must invoke registerStaffSessionCloud(staff) so reload shift restore marks staff online'
    );

    const writtenSessions = [];
    const storageMap = new Map([
      ['billnaw_store_code', 'SHOP_PRESENCE_TEST'],
      ['billnaw_device_id', 'DEV_TEST_RELOAD']
    ]);
    const sandbox = {
      console,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      Promise,
      Date,
      Math,
      JSON,
      Object,
      Array,
      Number,
      String,
      Boolean,
      localStorage: {
        getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
        setItem: (k, v) => storageMap.set(k, String(v)),
        removeItem: (k) => storageMap.delete(k)
      },
      sessionStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      navigator: { userAgent: 'Mozilla/5.0 Test', platform: 'Win32' },
      document: {
        getElementById: () => null,
        querySelector: () => null,
        querySelectorAll: () => [],
        addEventListener: () => {},
        visibilityState: 'visible'
      },
      getActiveStoreIdentifier: () => 'SHOP_PRESENCE_TEST',
      getStoreCollectionName: () => 'shops'
    };
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;
    sandbox.window.addEventListener = () => {};

    vm.createContext(sandbox);
    vm.runInContext(cloudSyncSrc, sandbox, { filename: 'js/cloud-sync.js' });

    // Firestore is NOT ready yet when reload invokes registerStaffSessionCloud!
    await sandbox.window.registerStaffSessionCloud({ id: 1, name: 'Admin', role: 'Admin' });
    assert.strictEqual(writtenSessions.length, 0, 'Before Firestore initializes, 0 writes should occur');

    // Simulate Firebase SDK finishing initialization 120ms after page boot
    setTimeout(() => {
      sandbox.window.firestoreDB = { _mock: true };
      sandbox.window.firestoreDoc = (_db, col, shopId, sub, docId) => ({ path: `${col}/${shopId}/${sub}/${docId}` });
      sandbox.window.firestoreSetDoc = async (ref, data) => {
        writtenSessions.push({ path: ref.path, data });
      };
    }, 120);

    await new Promise(r => setTimeout(r, 700));
    sandbox.window.stopStaffPresenceHeartbeat();

    const onlineWrites = writtenSessions.filter(w => w.path === 'shops/SHOP_PRESENCE_TEST/staffSessions/1' && w.data.status === 'online');
    assert.ok(onlineWrites.length >= 1, `Expected deferred online presence write once Firestore became ready, got ${JSON.stringify(writtenSessions)}`);

    // Verify lockTerminal, lockTerminalByRemote, and logoutStaff all stop staff presence heartbeat
    const lockSlice = staffSrc.slice(staffSrc.indexOf('function lockTerminal('), staffSrc.indexOf('function lockTerminal(') + 2000);
    const remoteLockSlice = staffSrc.slice(staffSrc.indexOf('function lockTerminalByRemote('), staffSrc.indexOf('function lockTerminalByRemote(') + 2000);
    const logoutSlice = staffSrc.slice(staffSrc.indexOf('async function logoutStaff('), staffSrc.indexOf('async function logoutStaff(') + 2500);
    assert.ok(lockSlice.includes('stopStaffPresenceHeartbeat'), 'lockTerminal must call stopStaffPresenceHeartbeat()');
    assert.ok(remoteLockSlice.includes('stopStaffPresenceHeartbeat'), 'lockTerminalByRemote must call stopStaffPresenceHeartbeat()');
    assert.ok(logoutSlice.includes('stopStaffPresenceHeartbeat'), 'logoutStaff must call stopStaffPresenceHeartbeat()');

    // Verify late-Firestore retry survives a transient pre-auth permission error and stops cleanly on logout/lock
    writtenSessions.length = 0;
    let authReady = false;
    sandbox.window.auth = { get currentUser() { return authReady ? { uid: 'u1' } : null; } };
    await sandbox.window.registerStaffSessionCloud({ id: 2, name: 'Cashier', role: 'Cashier' });
    await new Promise(r => setTimeout(r, 150));
    assert.strictEqual(writtenSessions.length, 0, 'Must wait for window.auth.currentUser before writing online presence');
    authReady = true;
    await new Promise(r => setTimeout(r, 400));
    sandbox.window.stopStaffPresenceHeartbeat();
    const cashierOnline = writtenSessions.filter(w => w.path === 'shops/SHOP_PRESENCE_TEST/staffSessions/2' && w.data.status === 'online');
    assert.ok(cashierOnline.length >= 1, 'Retry chain must succeed once Firebase Auth hydrates');
    console.log('  PASS: unlockTerminal recovers presence, waits for Firebase Auth, and lock/logout stops heartbeats.');
  }

  // ---------------------------------------------------------------------------
  // TEST 8: Reviewer-Caught Edge Cases in js/core.js (Debounced During In-Flight,
  //         Rapid persistCheckoutPacket, No Double stockDeltas, Tenant Switch Isolation)
  // ---------------------------------------------------------------------------
  console.log('\n[TEST 8] Single-flight edge cases: debounced drain, rapid checkouts, no double stockDeltas, store-switch epoch...');
  {
    const coreSrc = fs.readFileSync(path.join(ROOT, 'js', 'core.js'), 'utf8');
    const storageMap = new Map([
      ['billnaw_store_code', 'SHOP_EDGE_A'],
      ['billnaw_auth_token', 'tok_edge_a'],
      ['billnaw_auth_mode', 'authenticated'],
      ['billnaw_active_staff', JSON.stringify({ id: 1, name: 'Admin', role: 'Admin' })],
      ['billnaw_store_staff', JSON.stringify([{ id: 1, name: 'Admin', role: 'Admin' }])]
    ]);
    const localStorageMock = {
      getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
      setItem: (k, v) => storageMap.set(k, String(v)),
      removeItem: (k) => storageMap.delete(k)
    };
    const dispatchedBodies = [];
    const fetchResolvers = [];
    const mockFetch = (url, opts) => {
      if (String(url).includes('/api/sync/store-data') && opts && opts.method === 'POST') {
        dispatchedBodies.push(JSON.parse(opts.body));
        return new Promise((resolve) => {
          fetchResolvers.push((respBody = { success: true, storeCode: 'SHOP_EDGE_A' }) => {
            resolve({ ok: true, status: 200, json: async () => respBody });
          });
        });
      }
      return Promise.resolve({ ok: true, status: 200, json: async () => ({}) });
    };

    const sandbox = {
      console, setTimeout, clearTimeout, setInterval, clearInterval,
      Promise, Date, Math, JSON, Object, Array, Number, String, Boolean, Set, Map, Error,
      TextEncoder, AbortController, Headers, URL, URLSearchParams,
      CustomEvent: class CustomEvent { constructor(n, d) { this.type = n; this.detail = d?.detail; } },
      localStorage: localStorageMock,
      sessionStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      navigator: { onLine: true, userAgent: 'TestBrowser' },
      document: {
        getElementById: () => null, querySelector: () => null, querySelectorAll: () => [],
        addEventListener: () => {}, visibilityState: 'visible',
        createElement: () => ({ style: {}, classList: { add() {}, remove() {} }, appendChild() {} })
      },
      fetch: mockFetch
    };
    sandbox.window = sandbox;
    sandbox.self = sandbox;
    sandbox.globalThis = sandbox;
    sandbox.window.addEventListener = () => {};
    sandbox.window.dispatchEvent = () => {};
    sandbox.window.currentStaff = { id: 1, name: 'Admin', role: 'Admin' };
    sandbox.shopProfile = { storeCode: 'SHOP_EDGE_A', id: 'SHOP_EDGE_A', ownerEmail: 'owner@test.com' };
    vm.createContext(sandbox);
    vm.runInContext(coreSrc, sandbox, { filename: 'js/core.js' });

    // (8a) Debounced update firing at 250ms while Sync #1 is still in-flight MUST still flush after Sync #1 settles
    const pA = sandbox.window.dispatchBackendStoreSync({ tables: { '1': { id: '1', status: 'saved', updatedAt: 2001 } } }, true);
    await new Promise(r => setTimeout(r, 15));
    sandbox.window.dispatchBackendStoreSync({ tables: { '9': { id: '9', status: 'saved', updatedAt: 2009 } } }, false);
    await new Promise(r => setTimeout(r, 320)); // debounce timer fires while pA is still in-flight!
    assert.strictEqual(dispatchedBodies.length, 1, 'Debounced update must wait while Sync #1 is in-flight');
    fetchResolvers.shift()();
    await pA;
    await new Promise(r => setTimeout(r, 340)); // follow-up debounce must now execute (not orphaned by stale timer id!)
    assert.strictEqual(dispatchedBodies.length, 2, 'Debounced update must dispatch after Sync #1 settles');
    assert.ok(dispatchedBodies[1].tables && dispatchedBodies[1].tables['9'], 'Follow-up POST must carry table 9');
    fetchResolvers.shift()();
    await new Promise(r => setTimeout(r, 30));

    // (8b) Rapid persistCheckoutPacket during in-flight sync preserves BOTH checkout packets & never double-deducts stockDeltas
    dispatchedBodies.length = 0;
    const pSync1 = sandbox.window.dispatchBackendStoreSync({ tables: { '1': { id: '1', status: 'saved', updatedAt: 3001 } } }, true);
    await new Promise(r => setTimeout(r, 20));
    const pChk1 = sandbox.window.persistCheckoutPacket({
      newOrder: { id: 'ORD_C1', billNo: 101, amount: 50, status: 'PAID' },
      stockDeltas: { '101': -1 }
    });
    const pChk2 = sandbox.window.persistCheckoutPacket({
      newOrder: { id: 'ORD_C2', billNo: 102, amount: 75, status: 'PAID' },
      stockDeltas: { '101': -2 }
    });
    await new Promise(r => setTimeout(r, 20));
    assert.strictEqual(dispatchedBodies.length, 1);
    fetchResolvers.shift()(); // Resolve Sync #1 -> must NOT wipe ORD_C1 / ORD_C2 from queue!
    await pSync1;
    await new Promise(r => setTimeout(r, 40));
    assert.strictEqual(dispatchedBodies.length, 2, 'Checkout packets must flush in ONE follow-up POST');
    const chkIds = (dispatchedBodies[1].history || []).map(h => h.id);
    assert.ok(chkIds.includes('ORD_C1') && chkIds.includes('ORD_C2'), `Both checkout orders must be present, got ${JSON.stringify(chkIds)}`);
    assert.strictEqual(dispatchedBodies[1].stockDeltas['101'], -3, `Expected combined stockDelta -3, got ${JSON.stringify(dispatchedBodies[1].stockDeltas)}`);
    fetchResolvers.shift()();
    await Promise.all([pChk1, pChk2]);
    await new Promise(r => setTimeout(r, 40));
    assert.strictEqual(dispatchedBodies.length, 2, 'No extra 3rd replay POST may occur after queue drained');

    // (8c) Store switch resets epoch and prevents in-flight Store A response from mutating Store B's menuVersion
    dispatchedBodies.length = 0;
    const pOldStore = sandbox.window.dispatchBackendStoreSync({ tables: { '1': { id: '1', status: 'saved', updatedAt: 4001 } } }, true);
    await new Promise(r => setTimeout(r, 20));
    // Switch active store to SHOP_EDGE_B and purge tenant sync queues
    storageMap.set('billnaw_store_code', 'SHOP_EDGE_B');
    storageMap.set('billnaw_menu_version', '999');
    sandbox.shopProfile = { storeCode: 'SHOP_EDGE_B', id: 'SHOP_EDGE_B', menuVersion: 999 };
    sandbox.window.resetBackendSyncQueues();
    // Old Store A response settles with menuVersion 777777 -> MUST be discarded!
    fetchResolvers.shift()({ success: true, storeCode: 'SHOP_EDGE_A', menuVersion: 777777 });
    const oldRes = await pOldStore;
    assert.strictEqual(oldRes, false, 'Stale Store A response settling after store switch must return false');
    assert.strictEqual(storageMap.get('billnaw_menu_version'), '999', 'Store A response must NEVER overwrite Store B menuVersion');
    console.log('  PASS: Debounced follow-up, rapid checkout coalescing (no loss/double-deduct), and store-switch epoch isolation verified.');
  }

  // ---------------------------------------------------------------------------
  // TEST 9: Async _readOfflineSyncQueueMapWithIdbFallback() TOCTOU recovery:
  //         Concurrent persistCheckoutPacket() during await must NEVER be wiped
  //         and stockDeltas must NEVER be double-deducted.
  // ---------------------------------------------------------------------------
  console.log('\n[TEST 9] _executeSingleSync async-await TOCTOU queue preservation & exact stockDeltas...');
  {
    const coreSrc = fs.readFileSync(path.join(ROOT, 'js', 'core.js'), 'utf8');
    const storageMap = new Map([
      ['billnaw_store_code', 'SHOP_TOCTOU_A'],
      ['billnaw_auth_token', 'tok_toctou_a'],
      ['billnaw_auth_mode', 'authenticated'],
      ['billnaw_is_master', 'true'],
      ['billnaw_device_status', 'AUTHORIZED'],
      ['billnaw_active_staff', JSON.stringify({ id: 1, name: 'Admin', role: 'Admin' })],
      ['billnaw_store_staff', JSON.stringify([{ id: 1, name: 'Admin', role: 'Admin' }])]
    ]);
    const localStorageMock = {
      getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
      setItem: (k, v) => storageMap.set(k, String(v)),
      removeItem: (k) => storageMap.delete(k)
    };
    let idbQueueBackup = null;
    let holdIdbGet = false;
    let idbGetResolvers = [];
    const idbMock = {
      get: async (k) => {
        const capturedAtCall = (k === 'billnaw_offline_sync_queue_backup' && idbQueueBackup)
          ? JSON.parse(JSON.stringify(idbQueueBackup))
          : null;
        if (k === 'billnaw_offline_sync_queue_backup' && holdIdbGet) {
          return await new Promise((resolve) => idbGetResolvers.push(() => resolve(capturedAtCall)));
        }
        return capturedAtCall;
      },
      set: async (k, v) => {
        if (k === 'billnaw_offline_sync_queue_backup') idbQueueBackup = JSON.parse(JSON.stringify(v));
        return true;
      }
    };
    const sentPayloads = [];
    let failFetchOnce = false;
    const mockFetch = async (url, opts) => {
      if (String(url).includes('/api/sync/store-data') && opts && opts.method === 'POST') {
        if (failFetchOnce) {
          failFetchOnce = false;
          throw new Error('Simulated offline network failure');
        }
        sentPayloads.push(JSON.parse(opts.body));
        return { ok: true, status: 200, json: async () => ({ success: true, storeCode: 'SHOP_TOCTOU_A' }) };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    };

    const sandbox = {
      console, setTimeout, clearTimeout, setInterval, clearInterval,
      Promise, Date, Math, JSON, Object, Array, Number, String, Boolean, Set, Map, Error,
      TextEncoder, AbortController, Headers, URL, URLSearchParams,
      CustomEvent: class CustomEvent { constructor(n, d) { this.type = n; this.detail = d?.detail; } },
      localStorage: localStorageMock,
      sessionStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      idb: idbMock,
      navigator: { onLine: true, userAgent: 'TestBrowser' },
      document: {
        getElementById: () => null, querySelector: () => null, querySelectorAll: () => [],
        addEventListener: () => {}, visibilityState: 'visible',
        createElement: () => ({ style: {}, classList: { add() {}, remove() {} }, appendChild() {} })
      },
      fetch: mockFetch
    };
    sandbox.window = sandbox;
    sandbox.self = sandbox;
    sandbox.globalThis = sandbox;
    sandbox.window.addEventListener = () => {};
    sandbox.window.dispatchEvent = () => {};
    sandbox.window.currentStaff = { id: 1, name: 'Admin', role: 'Admin' };
    sandbox.shopProfile = { storeCode: 'SHOP_TOCTOU_A', id: 'SHOP_TOCTOU_A', ownerEmail: 'owner@test.com' };
    sandbox.__idbMockHook = idbMock;
    vm.createContext(sandbox);
    vm.runInContext(coreSrc, sandbox, { filename: 'js/core.js' });
    // Hook the top-level `const idb` instance created inside js/core.js
    vm.runInContext('idb.get = __idbMockHook.get; idb.set = __idbMockHook.set;', sandbox);

    // (9a) Pre-existing localStorage bucket while persistCheckoutPacket() fires during the immediate microtask await at line 6200
    storageMap.set('billnaw_offline_sync_queue', JSON.stringify({
      SHOP_TOCTOU_A: {
        storeCode: 'SHOP_TOCTOU_A',
        tables: { '1': { id: '1', status: 'saved', items: [{ id: 101, qty: 1 }], updatedAt: 5000 } }
      }
    }));
    const pOpenCheckoutFlush = sandbox.window.dispatchBackendStoreSync({
      profile: { name: 'Cafe TOCTOU' },
      tables: { '1': { id: '1', status: 'saved', items: [{ id: 101, qty: 1 }], updatedAt: 5000 } }
    }, true);
    // Fire IMMEDIATELY (0ms) so this executes while pOpenCheckoutFlush is paused inside `await _readOfflineSyncQueueMapWithIdbFallback()`
    const pCheckout = sandbox.window.persistCheckoutPacket({
      tableId: '1',
      tableData: { id: '1', status: 'cleared', occupied: false, items: [], clearedAt: 5001, updatedAt: 5001, lastOrderId: 'ORD_TOCTOU_9A' },
      newOrder: { id: 'ORD_TOCTOU_9A', billNo: 901, amount: 120, status: 'PAID' },
      stockDeltas: { '101': { delta: -1, fallbackQty: 19 } }
    });
    await Promise.all([pOpenCheckoutFlush, pCheckout]);
    await new Promise(r => setTimeout(r, 40));

    const allOrders9a = sentPayloads.flatMap(b => Array.isArray(b.history) ? b.history : []);
    assert.ok(allOrders9a.some(o => o.id === 'ORD_TOCTOU_9A'), 'Checkout order ORD_TOCTOU_9A must survive mid-await flush');
    const netDelta9a = sentPayloads.reduce((sum, b) => sum + Number(b?.stockDeltas?.['101']?.delta ?? b?.stockDeltas?.['101'] ?? 0), 0);
    assert.strictEqual(netDelta9a, -1, `Expected exact stockDeltas -1 (no wipe, no double-deduct), got ${netDelta9a}`);

    // (9b) Empty localStorage/memory + IDB fallback bucket + concurrent persistCheckoutPacket() during async idb.get await
    sentPayloads.length = 0;
    sandbox.window.resetBackendSyncQueues();
    idbQueueBackup = {
      SHOP_TOCTOU_A: {
        storeCode: 'SHOP_TOCTOU_A',
        stockDeltas: { '102': { delta: -1, fallbackQty: 9 } },
        tables: { '2': { id: '2', status: 'saved', updatedAt: 6000 } }
      }
    };
    holdIdbGet = true;
    const pFlush9b = sandbox.window.dispatchBackendStoreSync({ profile: { name: 'Cafe TOCTOU' } }, true);
    await new Promise(r => setTimeout(r, 15));
    assert.strictEqual(idbGetResolvers.length, 1, 'idb.get must actively pause _executeSingleSync mid-await');
    const pChk9b = sandbox.window.persistCheckoutPacket({
      tableId: '3',
      tableData: { id: '3', status: 'cleared', occupied: false, items: [], clearedAt: 6001, updatedAt: 6001, lastOrderId: 'ORD_TOCTOU_9B' },
      newOrder: { id: 'ORD_TOCTOU_9B', billNo: 902, amount: 200, status: 'PAID' },
      stockDeltas: { '102': { delta: -2, fallbackQty: 7 } }
    });
    await new Promise(r => setTimeout(r, 10));
    holdIdbGet = false;
    while (idbGetResolvers.length > 0) idbGetResolvers.shift()();
    await Promise.all([pFlush9b, pChk9b]);
    await new Promise(r => setTimeout(r, 40));

    const allOrders9b = sentPayloads.flatMap(b => Array.isArray(b.history) ? b.history : []);
    assert.ok(allOrders9b.some(o => o.id === 'ORD_TOCTOU_9B'), 'Checkout order ORD_TOCTOU_9B must be preserved alongside IDB fallback');
    const netDelta9b = sentPayloads.reduce((sum, b) => sum + Number(b?.stockDeltas?.['102']?.delta ?? b?.stockDeltas?.['102'] ?? 0), 0);
    assert.strictEqual(netDelta9b, -3, `Expected exact combined stockDeltas -3 (-1 IDB + -2 checkout), got ${netDelta9b}`);
    assert.ok(sentPayloads.some(b => b.tables?.['2'] && b.tables?.['3']), 'Both IDB table 2 and checkout table 3 must flush');

    // (9c) Network error catch handler uses _resolvePostAwaitQueueMap cleanly & preserves exact queue on retry
    sentPayloads.length = 0;
    sandbox.window.resetBackendSyncQueues();
    idbQueueBackup = null;
    failFetchOnce = true;
    const resFail9c = await sandbox.window.persistCheckoutPacket({
      tableId: '4',
      tableData: { id: '4', status: 'cleared', occupied: false, items: [], clearedAt: 7001, updatedAt: 7001, lastOrderId: 'ORD_TOCTOU_9C' },
      newOrder: { id: 'ORD_TOCTOU_9C', billNo: 903, amount: 95, status: 'PAID' },
      stockDeltas: { '103': { delta: -1, fallbackQty: 14 } }
    });
    assert.strictEqual(resFail9c, false, 'Simulated network failure should return false');
    assert.strictEqual(sentPayloads.length, 0);
    const queuedAfterErr9c = JSON.parse(storageMap.get('billnaw_offline_sync_queue') || '{}');
    assert.strictEqual(queuedAfterErr9c?.SHOP_TOCTOU_A?.stockDeltas?.['103']?.delta, -1, 'Offline queue must retain exact -1 delta after catch recovery');
    const replayOk9c = await sandbox.window.flushOfflineSyncQueue(true);
    assert.strictEqual(replayOk9c, true, 'Offline retry flush must succeed');
    assert.strictEqual(sentPayloads.length, 1);
    assert.strictEqual(sentPayloads[0]?.stockDeltas?.['103']?.delta, -1, 'Replay after catch recovery must not double-deduct');
    assert.ok((sentPayloads[0]?.history || []).some(h => h.id === 'ORD_TOCTOU_9C'), 'ORD_TOCTOU_9C must flush cleanly on retry');
    console.log('  PASS: Async _readOfflineSyncQueueMapWithIdbFallback() TOCTOU race & catch recovery prevented cleanly with zero loss and zero double-deduction.');
  }

  // ---------------------------------------------------------------------------
  // TEST 10: Security S1-S4 & Code Review HIGH fixes:
  //          - S1: Cross-tenant epoch/store guard during idb.get & catch/403 awaits
  //          - S2: Cross-store storeCode non-contamination in _resolvePostAwaitQueueMap
  //          - S3: Prototype-pollution key sanitization + QuotaExceededError in-memory TOCTOU
  //          - S4: replaceMenu/stockModifiedIds stripping, 2x stockDeltas defer prevention,
  //                403 khata retention, non-clobber of concurrent checkout clears,
  //                and followUpBackendSyncByStore false-positive propagation on absorbed failure.
  // ---------------------------------------------------------------------------
  console.log('\n[TEST 10] Security S1-S4 & Code Review HIGH queue/RBAC invariants...');
  {
    const coreSrc = fs.readFileSync(path.join(ROOT, 'js', 'core.js'), 'utf8');
    const menuSrc = fs.readFileSync(path.join(ROOT, 'js', 'menu.js'), 'utf8');

    const makeJwt = (payloadObj) => {
      const h = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
      const p = Buffer.from(JSON.stringify(payloadObj)).toString('base64url');
      return `${h}.${p}.sig`;
    };

    const storageMap = new Map();
    let throwLsQuota = false;
    let idbQueueBackup = null;
    let holdIdbGet = null;
    let fetchBehavior = async (url, opts) => ({ ok: true, status: 200, headers: new Headers(), json: async () => ({ success: true }) });

    const lsStub = {
      getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
      setItem: (k, v) => {
        if (k === 'billnaw_offline_sync_queue' && throwLsQuota) {
          const err = new Error('QuotaExceededError');
          err.name = 'QuotaExceededError';
          throw err;
        }
        storageMap.set(k, String(v));
      },
      removeItem: (k) => storageMap.delete(k)
    };
    const ssStub = new Map();
    const ssStubApi = {
      getItem: (k) => (ssStub.has(k) ? ssStub.get(k) : null),
      setItem: (k, v) => ssStub.set(k, String(v)),
      removeItem: (k) => ssStub.delete(k)
    };
    const idbMock = {
      get: async (k) => {
        const snapAtCall = (k === 'billnaw_offline_sync_queue_backup' && idbQueueBackup)
          ? JSON.parse(JSON.stringify(idbQueueBackup))
          : null;
        if (k === 'billnaw_offline_sync_queue_backup' && typeof holdIdbGet === 'function') {
          return await holdIdbGet(snapAtCall);
        }
        return snapAtCall;
      },
      set: async (k, v) => {
        if (k === 'billnaw_offline_sync_queue_backup') {
          idbQueueBackup = (v && typeof v === 'object' && Object.keys(v).length > 0) ? JSON.parse(JSON.stringify(v)) : null;
        }
        return true;
      }
    };

    const sandbox = {
      console, setTimeout, clearTimeout, setInterval, clearInterval,
      Promise, Date, Math, JSON, Object, Array, Number, String, Boolean, Set, Map, Error,
      TextEncoder, AbortController, Headers, URL, URLSearchParams, atob, btoa,
      CustomEvent: class CustomEvent { constructor(n, d) { this.type = n; this.detail = d?.detail; } },
      localStorage: lsStub,
      sessionStorage: ssStubApi,
      idb: idbMock,
      navigator: { onLine: true, userAgent: 'TestBrowser' },
      document: {
        getElementById: () => null, querySelector: () => null, querySelectorAll: () => [],
        addEventListener: () => {}, hidden: false, visibilityState: 'visible',
        createElement: () => ({ style: {}, classList: { add() {}, remove() {} }, appendChild() {} })
      },
      fetch: async (url, opts) => {
        if (String(url).includes('/api/sync/store-data') && opts && opts.method === 'POST') {
          return await fetchBehavior(url, opts);
        }
        return { ok: true, status: 200, headers: new Headers(), json: async () => ({}) };
      }
    };
    sandbox.window = sandbox;
    sandbox.self = sandbox;
    sandbox.globalThis = sandbox;
    sandbox.location = { origin: 'http://localhost:3000', protocol: 'http:' };
    sandbox.addEventListener = () => {};
    sandbox.dispatchEvent = () => true;
    sandbox._inFlightBackendSyncCount = 0;
    sandbox._isDefaultBootStaffFallback = false;
    sandbox._menuAdminPinAuthorizedUntil = 0;
    sandbox.sanitizeStaffRecordForCloud = (s) => s;
    sandbox.setCloudSyncStatus = () => {};
    sandbox.showToast = () => {};
    sandbox.hasPermission = (staff) => {
      const r = String(staff?.role || '').toLowerCase();
      return r === 'admin' || r === 'owner' || r === 'manager' || r === 'cashier';
    };
    sandbox.escapeHtml = (s) => String(s ?? '');
    sandbox.__idbMockHook = idbMock;

    const canMenuStart = menuSrc.indexOf('function canCurrentStaffManageMenu(');
    const canMenuEnd = menuSrc.indexOf('function _requireMenuPermission(', canMenuStart);
    assert.ok(canMenuStart > 0 && canMenuEnd > canMenuStart, 'canCurrentStaffManageMenu slice must exist in js/menu.js');
    vm.createContext(sandbox);
    vm.runInContext(coreSrc, sandbox, { filename: 'js/core.js' });
    vm.runInContext(
      menuSrc.slice(canMenuStart, canMenuEnd) +
      '\nidb.get = __idbMockHook.get; idb.set = __idbMockHook.set;' +
      '\nwindow._testReadQ = readOfflineSyncQueueMap;\nwindow._testIdbReadQ = _readOfflineSyncQueueMapWithIdbFallback;\nwindow._testWriteQ = writeOfflineSyncQueueMap;',
      sandbox
    );
    // Keep custom permission/auth stubs after coreSrc loads
    sandbox.getActiveStoreIdentifier = () => sandbox.shopProfile?.storeCode || storageMap.get('billnaw_store_code') || null;
    sandbox.canAccessStoreData = () => true;
    sandbox.isStoreAuthenticated = () => true;
    sandbox.sanitizeStaffRecordForCloud = (s) => s;
    sandbox.setCloudSyncStatus = () => {};
    sandbox.showToast = () => {};

    const setTenant = (code, staffObj, signedRole = null) => {
      storageMap.set('billnaw_store_code', code);
      storageMap.set('billnaw_auth_token', makeJwt({ storeCode: code, role: 'Admin' }));
      storageMap.set('billnaw_auth_mode', 'authenticated');
      storageMap.set('billnaw_is_master', 'true');
      storageMap.set('billnaw_device_status', 'AUTHORIZED');
      sandbox.window.shopProfile = { storeCode: code, id: code, name: code };
      sandbox.shopProfile = sandbox.window.shopProfile;
      sandbox.window.currentStaff = staffObj;
      sandbox.currentStaff = staffObj;
      if (staffObj) storageMap.set('billnaw_active_staff', JSON.stringify(staffObj));
      else storageMap.delete('billnaw_active_staff');
      if (signedRole) {
        const st = makeJwt({ storeCode: code, role: signedRole });
        storageMap.set('billnaw_staff_token', st);
        ssStub.set('billnaw_staff_token', st);
      } else {
        storageMap.delete('billnaw_staff_token');
        ssStub.delete('billnaw_staff_token');
      }
    };

    // (10a) S1: _readOfflineSyncQueueMapWithIdbFallback & catch must NEVER resurrect Store A queue after reset/store switch
    setTenant('SHOP_S_A', { id: 1, name: 'AdminA', role: 'Admin' });
    let releaseIdb10a = null;
    const stalePayload10a = { SHOP_S_A: { storeCode: 'SHOP_S_A', tables: { '1': { status: 'occupied', items: [{ id: 1, qty: 1 }], updatedAt: 100 } }, staff: [{ id: 9, name: 'SecretA' }] } };
    idbQueueBackup = stalePayload10a;
    // Let pre-fetch resolve immediately, then simulate empty local/mem in fetch error so catch awaits idb.get
    let idbCallCount10a = 0;
    holdIdbGet = () => {
      idbCallCount10a++;
      if (idbCallCount10a === 1) return Promise.resolve(JSON.parse(JSON.stringify(stalePayload10a)));
      return new Promise(r => { releaseIdb10a = r; });
    };
    fetchBehavior = async () => {
      storageMap.delete('billnaw_offline_sync_queue');
      sandbox.window.resetOfflineQueueMemoryCaches();
      throw new Error('Network down');
    };
    const pCatch10a = sandbox.window.dispatchBackendStoreSync({ tables: { '2': { status: 'occupied', items: [{ id: 2, qty: 1 }], updatedAt: 200 } } }, true);
    for (let i = 0; i < 6 && !releaseIdb10a; i++) {
      await new Promise(r => setImmediate(r));
    }
    assert.ok(releaseIdb10a, 'Catch phase must invoke _readOfflineSyncQueueMapWithIdbFallback');
    // Simulate logout/switch tenant B mid-await in catch
    idbQueueBackup = null;
    storageMap.delete('billnaw_offline_sync_queue');
    sandbox.window.resetOfflineQueueMemoryCaches();
    sandbox.window.resetBackendSyncQueues();
    setTenant('SHOP_S_B', { id: 2, name: 'AdminB', role: 'Admin' });
    releaseIdb10a(JSON.parse(JSON.stringify(stalePayload10a)));
    const res10a = await pCatch10a;
    assert.strictEqual(res10a, false);
    assert.strictEqual(storageMap.get('billnaw_offline_sync_queue'), undefined, 'S1: Switched tenant must not receive wiped Store A queue in localStorage');
    assert.strictEqual(Object.keys(sandbox.window._testReadQ()).length, 0, 'S1: _inMemoryOfflineQueueMap must stay empty after cross-tenant reset');
    holdIdbGet = null;

    // (10b) S2 + (10c) S3 QuotaExceededError + Prototype pollution keys
    sandbox.window.resetOfflineQueueMemoryCaches();
    sandbox.window.resetBackendSyncQueues();
    setTenant('SHOP_S_A', { id: 1, name: 'AdminA', role: 'Admin' });
    // Poisoned JSON with __proto__ and Store B lacking .storeCode
    const poisonedRaw = '{"__proto__":{"polluted":true},"constructor":{"bad":true},"toString":{"bad":true},"SHOP_S_B":{"tables":{"8":{"status":"occupied","items":[{"id":8}],"updatedAt":100}}},"SHOP_S_A":{"tables":{"2":{"status":"occupied","items":[{"id":2,"qty":1}],"updatedAt":1000}},"stockDeltas":{"101":{"delta":-1,"fallbackQty":19}}}}';
    storageMap.set('billnaw_offline_sync_queue', poisonedRaw);
    const cleanRead10c = sandbox.window._testReadQ();
    assert.strictEqual(({}).polluted, undefined, 'S3: Object.prototype must remain unpolluted');
    assert.strictEqual(Object.hasOwn(cleanRead10c, '__proto__'), false, 'S3: __proto__ key must be stripped');
    assert.strictEqual(Object.hasOwn(cleanRead10c, 'constructor'), false, 'S3: constructor key must be stripped');
    assert.strictEqual(Object.hasOwn(cleanRead10c, 'toString'), false, 'S3: toString key must be stripped');
    assert.ok(cleanRead10c.SHOP_S_B, 'Legitimate Shop B bucket must remain');

    // Now test QuotaExceededError fallback + S2 Shop B non-contamination during pre-fetch await
    storageMap.delete('billnaw_offline_sync_queue');
    sandbox.window.resetOfflineQueueMemoryCaches();
    throwLsQuota = true;
    const sent10bc = [];
    let releaseIdb10b = null;
    idbQueueBackup = {
      SHOP_S_B: { tables: { '8': { status: 'occupied', items: [{ id: 8 }], updatedAt: 100 } } },
      SHOP_S_A: { storeCode: 'SHOP_S_A', tables: { '2': { status: 'occupied', items: [{ id: 2, qty: 1 }], updatedAt: 1000 } }, stockDeltas: { '101': { delta: -1, fallbackQty: 19 } } }
    };
    holdIdbGet = (snapAtCall) => new Promise(r => { releaseIdb10b = () => r(snapAtCall); });
    fetchBehavior = async (url, opts) => {
      sent10bc.push(JSON.parse(opts.body));
      return { ok: true, status: 200, headers: new Headers(), json: async () => ({ success: true }) };
    };
    const pSync10b = sandbox.window.dispatchBackendStoreSync({}, true, { fromQueue: true });
    await Promise.resolve();
    // During await under QuotaExceededError (localStorage stays ''), concurrent checkout arrives for SHOP_S_A!
    const pChk10b = sandbox.window.persistCheckoutPacket({
      tableId: '3',
      tableData: { id: '3', status: 'cleared', occupied: false, items: [], clearedAt: 5000, updatedAt: 5000, lastOrderId: 'ORD_QUOTA_10B' },
      newOrder: { id: 'ORD_QUOTA_10B', billNo: 1010, amount: 80, status: 'PAID' },
      stockDeltas: { '101': { delta: -2, fallbackQty: 17 } }
    });
    // Also place SHOP_S_B in _inMemoryOfflineQueueMap backup without .storeCode
    const memMapNow = sandbox.window._testReadQ();
    memMapNow.SHOP_S_B = { tables: { '8': { status: 'occupied', items: [{ id: 8 }, { id: 9 }], updatedAt: 200 } } };
    sandbox.window._testWriteQ(memMapNow);
    releaseIdb10b();
    await pSync10b;
    await pChk10b;
    holdIdbGet = null;
    throwLsQuota = false;

    const net10bDelta = sent10bc.reduce((acc, b) => acc + Number(b?.stockDeltas?.['101']?.delta || 0), 0);
    assert.strictEqual(net10bDelta, -3, `S3 Quota TOCTOU must flush exact -3 (-1 + -2) without losing in-memory checkout, got ${net10bDelta}`);
    assert.ok(sent10bc.some(b => (b.history || []).some(h => h.id === 'ORD_QUOTA_10B')), 'ORD_QUOTA_10B must not be wiped on quota fallback');
    const postRead10b = sandbox.window._testReadQ();
    assert.ok(postRead10b.SHOP_S_B, 'S2: Store B bucket without .storeCode must NOT be deleted by Store A sync');
    assert.notStrictEqual(postRead10b.SHOP_S_B.storeCode, 'SHOP_S_A', 'S2: Store B bucket must NEVER receive SHOP_S_A storeCode');

    // (10d) S4: Role escalation / replaceMenu & stockModifiedIds / Kitchen Chef 2x stockDeltas / non-clobber / followUp false propagation
    sandbox.window.resetOfflineQueueMemoryCaches();
    sandbox.window.resetBackendSyncQueues();
    storageMap.clear();
    idbQueueBackup = null;
    sent10bc.length = 0;

    // 10d-1: Tampered window.currentStaff.role='Manager' with signed Floor Server token must strip replaceMenu/stockModifiedIds and return false from canCurrentStaffManageMenu()
    setTenant('SHOP_S_A', { id: 5, name: 'Waiter', role: 'Manager' }, 'Floor Server');
    assert.strictEqual(sandbox.window.canCurrentStaffManageMenu(), false, 'S4: canCurrentStaffManageMenu must clamp spoofed currentStaff against signed Floor Server token');
    const floorOk = await sandbox.window.dispatchBackendStoreSync({
      tables: { '4': { status: 'occupied', items: [{ id: 1, qty: 1 }], updatedAt: 6000 } },
      replaceMenu: true,
      stockModifiedIds: ['1']
    }, true);
    assert.strictEqual(floorOk, true);
    assert.strictEqual(sent10bc[sent10bc.length - 1]?.replaceMenu, undefined, 'S4: replaceMenu must be stripped when Floor Server syncs');
    assert.strictEqual(sent10bc[sent10bc.length - 1]?.stockModifiedIds, undefined, 'S4: stockModifiedIds must be stripped when Floor Server syncs');

    // 10d-2: Kitchen Chef defer with stockDeltas must NOT double to -2 on disk
    sandbox.window.resetOfflineQueueMemoryCaches();
    sandbox.window.resetBackendSyncQueues();
    storageMap.delete('billnaw_offline_sync_queue');
    idbQueueBackup = null;
    setTenant('SHOP_S_A', { id: 6, name: 'Chef', role: 'Kitchen Chef' }, 'Kitchen Chef');
    const chefDeferOk = await sandbox.window.dispatchBackendStoreSync({ stockDeltas: { '505': { delta: -1, fallbackQty: 10 } } }, true);
    assert.strictEqual(chefDeferOk, false);
    const chefQ = sandbox.window._testReadQ();
    assert.strictEqual(chefQ?.SHOP_S_A?.stockDeltas?.['505']?.delta, -1, 'S4: Kitchen Chef deferred stockDeltas must stay -1 (no 2x double-sum)');

    // 10d-3: Kitchen Chef sync failure must NOT clobber concurrent Cashier checkout clear via preservedRestrictedFields
    sandbox.window.resetOfflineQueueMemoryCaches();
    sandbox.window.resetBackendSyncQueues();
    storageMap.delete('billnaw_offline_sync_queue');
    idbQueueBackup = null;
    setTenant('SHOP_S_A', { id: 6, name: 'Chef', role: 'Kitchen Chef' }, 'Kitchen Chef');
    // Seed queue with stale Table 7 occupied + KOT K7
    sandbox.window._testWriteQ({
      SHOP_S_A: {
        storeCode: 'SHOP_S_A',
        kots: [{ id: 'K7', tableId: '7' }],
        tables: { '7': { id: '7', status: 'occupied', items: [{ id: 1, qty: 1 }], tableSessionId: 'SESS_7', updatedAt: 7000 } },
        stockDeltas: { '505': { delta: -1, fallbackQty: 9 } }
      }
    });
    let releaseChefFetch = null;
    fetchBehavior = async () => {
      if (!releaseChefFetch) {
        return new Promise(r => { releaseChefFetch = r; });
      }
      return { ok: false, status: 401, headers: new Headers(), json: async () => ({ error: 'expired' }) };
    };
    const pChefSync = sandbox.window.dispatchBackendStoreSync({}, true, { fromQueue: true });
    for (let i = 0; i < 6 && !releaseChefFetch; i++) {
      await new Promise(r => setImmediate(r));
    }
    assert.ok(releaseChefFetch, 'Chef fetch must start before concurrent checkout');
    // While Chef's KOT fetch is in-flight, Cashier/Checkout writes cleared Table 7 + -1 stockDelta
    const pChefFail = sandbox.window.persistCheckoutPacket({
      tableId: '7',
      tableData: { id: '7', status: 'cleared', occupied: false, items: [], clearedAt: 7500, updatedAt: 7500, clearedSessionId: 'SESS_7', lastOrderId: 'ORD_7' },
      newOrder: { id: 'ORD_7', billNo: 107, amount: 120, status: 'PAID' },
      stockDeltas: { '505': { delta: -1, fallbackQty: 8 } }
    });
    // Subsequent follow-up fetch also returns 401
    fetchBehavior = async () => ({ ok: false, status: 401, headers: new Headers(), json: async () => ({ error: 'expired' }) });
    // Chef's fetch rejects with 401
    releaseChefFetch({ ok: false, status: 401, headers: new Headers(), json: async () => ({ error: 'expired' }) });
    await pChefSync;
    await pChefFail;
    const postClobberCheck = sandbox.window._testReadQ();
    assert.strictEqual(postClobberCheck?.SHOP_S_A?.tables?.['7']?.status, 'cleared', 'S4: preservedRestrictedFields must NOT overwrite concurrent cleared Table 7');
    assert.strictEqual(postClobberCheck?.SHOP_S_A?.stockDeltas?.['505']?.delta, -2, 'S4: stockDeltas must preserve concurrent -2 instead of clobbering back to -1');

    // 10d-4: 403 mixed payload preserves khata + 403 res.json() await epoch/tenant guard
    sandbox.window.resetOfflineQueueMemoryCaches();
    sandbox.window.resetBackendSyncQueues();
    storageMap.delete('billnaw_offline_sync_queue');
    idbQueueBackup = null;
    setTenant('SHOP_S_A', { id: 1, name: 'AdminA', role: 'Admin' });
    fetchBehavior = async () => ({
      ok: false,
      status: 403,
      headers: new Headers(),
      json: async () => ({ reason: 'PERMISSION_DENIED', error: 'Denied' })
    });
    const res403 = await sandbox.window.dispatchBackendStoreSync({ menu: [{ id: 1 }], khata: [{ id: 'KH1', amount: 50 }] }, true);
    assert.strictEqual(res403, false);
    const qAfter403 = sandbox.window._testReadQ();
    assert.ok(Array.isArray(qAfter403?.SHOP_S_A?.khata) && qAfter403.SHOP_S_A.khata[0]?.id === 'KH1', 'S4: 403 mixed recovery must retain khata');

    // 10d-4b: 403 res.json() awaits while tenant switches -> must NOT overwrite switched tenant storage
    let release403Json = null;
    fetchBehavior = async () => ({
      ok: false,
      status: 403,
      headers: new Headers(),
      json: () => new Promise(r => { release403Json = r; })
    });
    const p403Race = sandbox.window.dispatchBackendStoreSync({ tables: { '12': { status: 'occupied', items: [{ id: 1 }], updatedAt: 12000 } } }, true);
    for (let i = 0; i < 6 && !release403Json; i++) {
      await new Promise(r => setImmediate(r));
    }
    assert.ok(release403Json, '403 path must await res.json()');
    storageMap.delete('billnaw_offline_sync_queue');
    idbQueueBackup = null;
    sandbox.window.resetOfflineQueueMemoryCaches();
    sandbox.window.resetBackendSyncQueues();
    setTenant('SHOP_S_B', { id: 2, name: 'AdminB', role: 'Admin' });
    release403Json({ reason: 'PERMISSION_DENIED', error: 'Denied' });
    const res403Race = await p403Race;
    assert.strictEqual(res403Race, false);
    assert.strictEqual(storageMap.get('billnaw_offline_sync_queue'), undefined, 'S4: 403 post-res.json() await must not write Store A queue into Store B');
    assert.strictEqual(Object.keys(sandbox.window._testReadQ()).length, 0);

    // 10d-5: Absorbed arrivedDuringAwait VOID must return false if in-flight sync fails
    sandbox.window.resetOfflineQueueMemoryCaches();
    sandbox.window.resetBackendSyncQueues();
    storageMap.delete('billnaw_offline_sync_queue');
    idbQueueBackup = null;
    holdIdbGet = () => new Promise(r => { releaseIdb10a = r; });
    fetchBehavior = async () => ({ ok: false, status: 500, headers: new Headers(), json: async () => ({ error: 'Server down' }) });
    const pFirst = sandbox.window.dispatchBackendStoreSync({ tables: { '9': { status: 'occupied', items: [{ id: 1, qty: 1 }], updatedAt: 9000 } } }, true);
    await Promise.resolve();
    const pSecondVoid = sandbox.window.dispatchBackendStoreSync({ history: [{ id: 'ORD_VOID_10D', status: 'VOID', amount: 100 }] }, true);
    releaseIdb10a(null);
    holdIdbGet = null;
    const [ok1, ok2] = await Promise.all([pFirst, pSecondVoid]);
    assert.strictEqual(ok1, false, 'In-flight 500 sync must return false');
    assert.strictEqual(ok2, false, 'CODE-HIGH: Absorbed VOID caller waiting on followUpBackendSyncByStore must get false (never false-positive true)');

    console.log('  PASS: Security S1-S4 & Code Review HIGH edge cases verified cleanly.');
  }

  console.log('\nALL PRE-P3 AUDIT REMEDIATION TESTS PASSED!');
  process.exit(0);
}

runTests().catch((err) => {
  console.error('\nTEST FAILED:', err && err.stack ? err.stack : err);
  process.exit(1);
});
