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

      // Verify root history normalized missing status to 'PAID'
      const patchedHistoryItem = rootPatchA?.body?.fields?.history?.arrayValue?.values?.[0]?.mapValue?.fields;
      assert.strictEqual(patchedHistoryItem?.status?.stringValue, 'PAID', `Expected root history entry status normalized to 'PAID', got ${patchedHistoryItem?.status?.stringValue}`);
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

  console.log('\nALL PRE-P3 AUDIT REMEDIATION TESTS PASSED!');
  process.exit(0);
}

runTests().catch((err) => {
  console.error('\nTEST FAILED:', err && err.stack ? err.stack : err);
  process.exit(1);
});
