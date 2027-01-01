'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { pathToFileURL } = require('url');

const ROOT = path.resolve(__dirname, '..');

function makeMemoryStorage(initial = {}) {
  const store = new Map(Object.entries(initial).map(([k, v]) => [String(k), String(v)]));
  return {
    getItem(k) { return store.has(String(k)) ? store.get(String(k)) : null; },
    setItem(k, v) { store.set(String(k), String(v)); },
    removeItem(k) { store.delete(String(k)); },
    clear() { store.clear(); },
    key(i) { return Array.from(store.keys())[i] ?? null; },
    get length() { return store.size; },
    _dump() { return Object.fromEntries(store.entries()); }
  };
}

function loadCoreSandbox(overrides = {}) {
  const ls = overrides.localStorage || makeMemoryStorage({});
  const ss = overrides.sessionStorage || makeMemoryStorage({});
  const fetchCalls = [];
  const mockFetch = overrides.fetch || (async (url, opts) => {
    fetchCalls.push({ url, opts, body: opts?.body ? JSON.parse(opts.body) : null });
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => ({ success: true, menuVersion: 1795339807096 })
    };
  });

  const windowObj = {
    location: { origin: 'https://billnawcafepos.netlify.app', pathname: '/index.html', search: '' },
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => {},
    fetch: mockFetch,
    localStorage: ls,
    sessionStorage: ss,
    firestoreDB: overrides.firestoreDB !== undefined ? overrides.firestoreDB : {},
    firestoreDoc: () => ({}),
    firestoreSetDoc: async () => {},
    isTerminalLocked: Boolean(overrides.isTerminalLocked),
    ...(overrides.windowExtra || {})
  };
  const sandbox = {
    window: windowObj,
    self: windowObj,
    globalThis: windowObj,
    document: {
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener: () => {},
      body: { classList: { contains: () => false, remove: () => {} }, style: {} },
      hidden: false,
      visibilityState: 'visible'
    },
    localStorage: ls,
    sessionStorage: ss,
    navigator: { onLine: true, userAgent: 'TestAgent' },
    fetch: mockFetch,
    Headers: global.Headers,
    AbortController: global.AbortController,
    CustomEvent: class CustomEvent { constructor(t, o) { this.type = t; this.detail = o?.detail; } },
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    clearInterval: () => {},
    console: { log: () => {}, info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    URL,
    Date,
    Math,
    JSON,
    Object,
    Array,
    Number,
    String,
    Boolean,
    Promise,
    Set,
    Map,
    RegExp,
    Error
  };
  sandbox.window.window = sandbox.window;
  const code = fs.readFileSync(path.join(ROOT, 'js/core.js'), 'utf8');
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, { filename: 'js/core.js' });
  return { sandbox, ls, ss, fetchCalls };
}

let passed = 0;
let failed = 0;

async function runTest(name, fn) {
  try {
    await fn();
    console.log(`  PASS: ${name}`);
    passed++;
  } catch (err) {
    console.error(`  FAIL: ${name}\n    ${err && err.stack ? err.stack : err}`);
    failed++;
  }
}

(async () => {
  console.log('\n=== Live Sync, Checkout Clear & Menu Edit Regression Suite ===\n');

  // ------------------------------------------------------------------
  // TEST 1: Cashier/Manager menu/price/qty sync MUST NOT 403 when ownerEmail is present
  // ------------------------------------------------------------------
  await runTest('1a. Netlify POST /api/sync/store-data allows Cashier menu/price/qty sync with ownerEmail attached (no 403)', async () => {
    const authMod = await import(pathToFileURL(path.join(ROOT, 'server/auth-service.js')).href);
    const apiMod = await import(pathToFileURL(path.join(ROOT, 'netlify/functions/api.js')).href);

    const storeCode = `SHOP_CASHIER_MENU_${Date.now()}`;
    const shopToken = authMod.createSignedAuthToken({ storeCode, email: 'owner@cafe.test', role: 'Owner' });
    const cashierToken = authMod.createStaffSessionToken({
      storeCode,
      email: 'owner@cafe.test',
      staffId: 'cashier_1',
      staffName: 'Abhi',
      role: 'Cashier'
    });

    const origFetch = global.fetch;
    const patchedUrls = [];
    global.fetch = async (url, init = {}) => {
      const u = String(url);
      if (init.method === 'PATCH') patchedUrls.push({ url: u, body: init.body ? JSON.parse(init.body) : null });
      if (!init.method || init.method === 'GET') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            fields: {
              menuVersion: { integerValue: '10' },
              menu: { arrayValue: { values: [] } },
              ownerEmail: { stringValue: 'owner@cafe.test' }
            }
          }),
          text: async () => ''
        };
      }
      return { ok: true, status: 200, json: async () => ({}), text: async () => '' };
    };

    try {
      const resp = await apiMod.handler({
        httpMethod: 'POST',
        path: '/api/sync/store-data',
        headers: {
          authorization: `Bearer ${shopToken}`,
          'x-shop-id': storeCode,
          'x-store-code': storeCode,
          'x-staff-token': cashierToken,
          'x-staff-role': 'Cashier',
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          storeCode,
          ownerEmail: 'owner@cafe.test',
          menu: [{ id: 101, name: 'Cold Coffee', price: 120, stockQty: 15, stock: 15, trackStock: true, updatedAt: Date.now() }],
          menuVersion: 11,
          categories: ['All', 'Beverages'],
          deletedMenuIds: [],
          deletedMenuNames: []
        })
      });

      assert.strictEqual(resp.statusCode, 200, `Expected 200 for Cashier menu sync, got ${resp.statusCode}: ${resp.body}`);
      const body = JSON.parse(resp.body);
      assert.strictEqual(body.success, true);
      assert.strictEqual(body.menuVersion, 11);
      assert.ok(patchedUrls.some(p => p.url.includes('/menu_meta/version')), 'Expected /menu_meta/version subdoc to be patched');
      // Cashier MUST NOT mutate ownerEmail on root doc
      const rootPatch = patchedUrls.find(p => p.url.includes(`/shops/${storeCode}?`));
      assert.ok(rootPatch, 'Expected root doc PATCH');
      assert.strictEqual(rootPatch.body.fields.ownerEmail, undefined, 'Cashier must not overwrite ownerEmail');
    } finally {
      global.fetch = origFetch;
    }
  });

  await runTest('1b. Netlify POST /api/sync/store-data STILL blocks Cashier pure settings/profile write with 403', async () => {
    const authMod = await import(pathToFileURL(path.join(ROOT, 'server/auth-service.js')).href);
    const apiMod = await import(pathToFileURL(path.join(ROOT, 'netlify/functions/api.js')).href);

    const storeCode = 'SHOP_CASHIER_SETTINGS_BLOCK';
    const shopToken = authMod.createSignedAuthToken({ storeCode, email: 'owner@cafe.test', role: 'Owner' });
    const cashierToken = authMod.createStaffSessionToken({
      storeCode,
      email: 'owner@cafe.test',
      staffId: 'cashier_1',
      staffName: 'Abhi',
      role: 'Cashier'
    });

    const resp = await apiMod.handler({
      httpMethod: 'POST',
      path: '/api/sync/store-data',
      headers: {
        authorization: `Bearer ${shopToken}`,
        'x-shop-id': storeCode,
        'x-store-code': storeCode,
        'x-staff-token': cashierToken,
        'x-staff-role': 'Cashier',
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        storeCode,
        ownerEmail: 'attacker@evil.test',
        profile: { name: 'Hacked Cafe' }
      })
    });
    assert.strictEqual(resp.statusCode, 403, `Expected 403 for Cashier settings-only write, got ${resp.statusCode}`);
  });

  await runTest('1c. Express server.js POST /api/sync/store-data includes menu fields in hasOperationalPayload', () => {
    const serverSrc = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
    const postIdx = serverSrc.indexOf("app.post('/api/sync/store-data'");
    assert.ok(postIdx > -1, 'Expected POST /api/sync/store-data in server.js');
    const slice = serverSrc.slice(postIdx, postIdx + 6500);
    const hasOpMatch = slice.match(/const hasOperationalPayload = \(([\s\S]*?)\);/);
    assert.ok(hasOpMatch, 'Expected hasOperationalPayload block in server.js');
    assert.ok(hasOpMatch[1].includes('menu !== undefined'), 'server.js hasOperationalPayload must include menu');
    assert.ok(hasOpMatch[1].includes('categories !== undefined'), 'server.js hasOperationalPayload must include categories');
    assert.ok(hasOpMatch[1].includes('menuVersion !== undefined'), 'server.js hasOperationalPayload must include menuVersion');
  });

  // ------------------------------------------------------------------
  // TEST 2: loginAsAdmin clears billnaw_terminal_locked & dispatchBackendStoreSync recovers active staff
  // ------------------------------------------------------------------
  await runTest('2a. loginAsAdmin() removes billnaw_terminal_locked and sets billnaw_pin_verified_at so sync is never silently silenced', async () => {
    const ls = makeMemoryStorage({
      billnaw_terminal_locked: 'true',
      billnaw_store_code: 'SHOP_ADMIN_UNLOCK',
      billnaw_auth_token: 'tok_shop',
      billnaw_auth_mode: 'authenticated'
    });
    let attachedListener = false;
    let flushedOffline = false;
    const loginOverlay = { style: { display: 'flex' } };
    const adminPinInput = { value: '4829' };
    const sandbox = {
      window: {
        isTerminalLocked: true,
        currentStaff: null,
        shopProfile: { storeCode: 'SHOP_ADMIN_UNLOCK', ownerName: 'Admin', adminPinHash: 'h_4829' },
        activeStaffSessions: []
      },
      document: {
        getElementById: (id) => {
          if (id === 'loginOverlay') return loginOverlay;
          if (id === 'adminPinInput') return adminPinInput;
          return null;
        },
        querySelector: () => null,
        querySelectorAll: () => [],
        addEventListener: () => {}
      },
      localStorage: ls,
      sessionStorage: makeMemoryStorage({}),
      staffList: [{ id: 1, name: 'Admin', role: 'Admin', status: 'Active', pin_hash: 'h_4829' }],
      shopProfile: { storeCode: 'SHOP_ADMIN_UNLOCK', ownerName: 'Admin', adminPinHash: 'h_4829' },
      currentStaff: null,
      currentRole: null,
      hashString: (s) => 'h_' + String(s),
      verifyAdminPin: async (pin) => pin === '4829',
      clearSignedStaffTokens: () => {},
      enforcePermissions: () => {},
      updateStaffTopbarDisplay: () => {},
      requestSignedStaffToken: async () => 'signed_admin_tok',
      attachFirestoreListener: () => { attachedListener = true; },
      flushOfflineSyncQueue: async () => { flushedOffline = true; return true; },
      showToast: () => {},
      console: { log: () => {}, info: () => {}, warn: () => {}, error: () => {} },
      Date, Math, JSON, String, Number, Boolean, Array, Object, Promise, setTimeout, clearTimeout,
      setInterval: () => 0,
      clearInterval: () => {}
    };
    sandbox.window.window = sandbox.window;
    const staffSrc = fs.readFileSync(path.join(ROOT, 'js/staff.js'), 'utf8');
    vm.createContext(sandbox);
    vm.runInContext(staffSrc, sandbox, { filename: 'js/staff.js' });

    await sandbox.window.loginAsAdmin();
    await new Promise(r => setTimeout(r, 20));

    assert.strictEqual(ls.getItem('billnaw_terminal_locked'), null, 'loginAsAdmin() MUST remove billnaw_terminal_locked from localStorage');
    assert.ok(Number(ls.getItem('billnaw_pin_verified_at')) > 0, 'loginAsAdmin() MUST record billnaw_pin_verified_at');
    assert.strictEqual(attachedListener, true, 'loginAsAdmin() MUST re-attach Firestore listener');
    assert.strictEqual(flushedOffline, true, 'loginAsAdmin() MUST flush offline sync queue after unlocking');
  });

  await runTest('2b. dispatchBackendStoreSync falls back to localStorage billnaw_active_staff when window.currentStaff is null (unlocked)', async () => {
    const ls = makeMemoryStorage({
      billnaw_store_code: 'SHOP_FALLBACK_STAFF',
      billnaw_auth_token: 'tok_shop',
      billnaw_auth_mode: 'authenticated',
      billnaw_active_staff: JSON.stringify({ id: 1, name: 'Admin', role: 'Admin' })
    });
    const { sandbox, fetchCalls } = loadCoreSandbox({ localStorage: ls, isTerminalLocked: false });
    sandbox.window.currentStaff = null;

    const ok = await sandbox.window.dispatchBackendStoreSync({
      tables: { '4': { items: [], status: 'empty', clearedAt: Date.now(), updatedAt: Date.now() } }
    }, true);

    assert.strictEqual(ok, true, 'Expected dispatchBackendStoreSync to succeed using billnaw_active_staff fallback');
    assert.strictEqual(fetchCalls.length, 1, 'Expected POST /api/sync/store-data to fire');
    assert.strictEqual(fetchCalls[0].url, '/api/sync/store-data');
  });

  await runTest('2c. activateStaffProfileSession() in js/cloud-sync.js re-attaches Firestore listener on role switch', () => {
    const cloudSyncSrc = fs.readFileSync(path.join(ROOT, 'js/cloud-sync.js'), 'utf8');
    const fnStart = cloudSyncSrc.indexOf('function activateStaffProfileSession(');
    assert.ok(fnStart > -1);
    const fnSlice = cloudSyncSrc.slice(fnStart, fnStart + 6000);
    assert.ok(fnSlice.includes('attachFirestoreListener'), 'activateStaffProfileSession must call attachFirestoreListener() so Admin/Cashier gets root listener after Floor Server');
  });

  // ------------------------------------------------------------------
  // TEST 3: Server preserves client updatedAt/clearedAt on /tables/{tId} subdocs & skips untouched tables
  // ------------------------------------------------------------------
  await runTest('3a. syncStoreToFirestoreREST preserves client updatedAt/clearedAt on /tables/{tId} (never clobbers with future server ISO clock)', async () => {
    const syncMod = await import(pathToFileURL(path.join(ROOT, 'server/sync-service.js')).href);
    const storeCode = `SHOP_TABLE_CLOCK_${Date.now()}`;
    const clientClearTs = Date.now() - 5000; // Simulate client clock 5s behind server UTC!

    const origFetch = global.fetch;
    const subdocPatches = [];
    global.fetch = async (url, init = {}) => {
      const u = String(url);
      if (!init.method || init.method === 'GET') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            fields: {
              tables: {
                mapValue: {
                  fields: {
                    '4': {
                      mapValue: {
                        fields: {
                          status: { stringValue: 'occupied' },
                          updatedAt: { integerValue: String(clientClearTs - 10000) },
                          items: { arrayValue: { values: [{ mapValue: { fields: { id: { integerValue: '1' }, name: { stringValue: 'Tea' }, qty: { integerValue: '1' }, price: { integerValue: '20' } } } }] } }
                        }
                      }
                    }
                  }
                }
              }
            }
          }),
          text: async () => ''
        };
      }
      if (init.method === 'PATCH' && u.includes('/tables/')) {
        subdocPatches.push({ url: u, body: JSON.parse(init.body) });
      }
      return { ok: true, status: 200, json: async () => ({}), text: async () => '' };
    };

    try {
      const res = await syncMod.syncStoreToFirestoreREST(storeCode, {
        tables: {
          '4': {
            items: [],
            status: 'empty',
            savedTime: null,
            clearedAt: clientClearTs,
            updatedAt: clientClearTs
          }
        }
      });
      assert.strictEqual(res.success, true);
      const t4Patch = subdocPatches.find(p => p.url.endsWith('/tables/4'));
      assert.ok(t4Patch, 'Expected /tables/4 subdoc PATCH');
      const patchedUpdatedAt = t4Patch.body.fields.updatedAt;
      assert.ok(patchedUpdatedAt && Number(patchedUpdatedAt.integerValue || patchedUpdatedAt.doubleValue) === clientClearTs,
        `Expected /tables/4 updatedAt to preserve clientClearTs (${clientClearTs}), got ${JSON.stringify(patchedUpdatedAt)}`);
      assert.ok(t4Patch.body.fields._syncedAt, 'Expected server _syncedAt metadata on /tables/4 subdoc');
    } finally {
      global.fetch = origFetch;
    }
  });

  await runTest('3b. Stale multi-table upload does NOT re-stamp unchanged/cleared /tables/{tId} subdocs', async () => {
    const syncMod = await import(pathToFileURL(path.join(ROOT, 'server/sync-service.js')).href);
    const storeCode = `SHOP_STALE_25TBL_${Date.now()}`;
    const clearedTs = Date.now() - 2000;
    const staleOldTs = clearedTs - 30000;

    const origFetch = global.fetch;
    const subdocPatches = [];
    global.fetch = async (url, init = {}) => {
      const u = String(url);
      if (!init.method || init.method === 'GET') {
        if (u.includes('/tables?') || u.endsWith('/tables')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              documents: [
                { name: `projects/p/databases/d/documents/shops/${storeCode}/tables/1`, fields: { status: { stringValue: 'empty' }, items: { arrayValue: {} } } },
                {
                  name: `projects/p/databases/d/documents/shops/${storeCode}/tables/4`,
                  fields: {
                    status: { stringValue: 'empty' },
                    clearedAt: { integerValue: String(clearedTs) },
                    updatedAt: { integerValue: String(clearedTs) },
                    items: { arrayValue: {} }
                  }
                }
              ]
            }),
            text: async () => ''
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            fields: {
              tables: {
                mapValue: {
                  fields: {
                    '1': { mapValue: { fields: { status: { stringValue: 'empty' }, items: { arrayValue: {} } } } },
                    '4': {
                      mapValue: {
                        fields: {
                          status: { stringValue: 'empty' },
                          clearedAt: { integerValue: String(clearedTs) },
                          updatedAt: { integerValue: String(clearedTs) },
                          items: { arrayValue: {} }
                        }
                      }
                    }
                  }
                }
              }
            }
          }),
          text: async () => ''
        };
      }
      if (init.method === 'PATCH' && u.includes('/tables/')) {
        subdocPatches.push({ url: u, body: JSON.parse(init.body) });
      }
      return { ok: true, status: 200, json: async () => ({}), text: async () => '' };
    };

    try {
      // Simulate another device uploading 6 tables including stale Table 4 (old items) + fresh Table 2 edit
      const staleTablesPayload = {
        '1': { status: 'empty', items: [] },
        '2': { status: 'occupied', updatedAt: Date.now(), items: [{ id: 5, name: 'Coffee', qty: 1, price: 60 }] },
        '3': { status: 'empty', items: [] },
        '4': { status: 'occupied', updatedAt: staleOldTs, items: [{ id: 1, name: 'Tea', qty: 1, price: 20 }] },
        '5': { status: 'empty', items: [] },
        '6': { status: 'empty', items: [] }
      };
      const res = await syncMod.syncStoreToFirestoreREST(storeCode, { tables: staleTablesPayload });
      assert.strictEqual(res.success, true);

      // Table 2 changed -> MUST patch /tables/2
      assert.ok(subdocPatches.some(p => p.url.endsWith('/tables/2')), 'Expected /tables/2 to be patched');
      // Table 1 (unchanged empty slot with alphabetical Firestore keys) -> MUST NOT re-patch /tables/1!
      assert.ok(!subdocPatches.some(p => p.url.endsWith('/tables/1')), 'Unchanged empty Table 1 must NOT be re-patched by bulk upload');
      // Table 4 was rejected by mergeTableEntry (unchanged cleared state) -> MUST NOT re-patch /tables/4!
      assert.ok(!subdocPatches.some(p => p.url.endsWith('/tables/4')), 'Unchanged cleared Table 4 must NOT be re-patched or re-stamped by stale multi-table upload');
      // Untimestamped boot slots (Table 3, 5, 6) must NEVER get stamped with server updatedAt
      for (const patch of subdocPatches) {
        if (patch.url.endsWith('/tables/3') || patch.url.endsWith('/tables/5') || patch.url.endsWith('/tables/6')) {
          assert.strictEqual(patch.body.fields.updatedAt, undefined, `Untimestamped boot slot ${patch.url} must NOT be stamped with server updatedAt`);
        }
      }
    } finally {
      global.fetch = origFetch;
    }
  });

  await runTest('3d. mergeTableEntry preserves clearedAt/updatedAt when untimestamped empty boot slot arrives over cleared table', async () => {
    const syncMod = await import(pathToFileURL(path.join(ROOT, 'server/sync-service.js')).href);
    const clearedTs = Date.now() - 1000;
    const existingCleared = { items: [], status: 'empty', clearedAt: clearedTs, updatedAt: clearedTs };
    const untimestampedBoot = { items: [], status: 'empty', savedTime: null, lastReminder: null };
    const merged = syncMod.mergeTableEntry(existingCleared, untimestampedBoot);
    assert.strictEqual(merged.clearedAt, clearedTs, 'Untimestamped empty boot slot must NOT erase existing clearedAt');
    assert.strictEqual(merged.updatedAt, clearedTs, 'Untimestamped empty boot slot must NOT erase existing updatedAt');

    // Subsequent stale active snapshot from offline device must still be rejected!
    const staleActive = { items: [{ id: 1, name: 'Tea', qty: 1, price: 20 }], status: 'occupied', updatedAt: clearedTs - 5000 };
    const afterStale = syncMod.mergeTableEntry(merged, staleActive);
    assert.strictEqual(afterStale.items.length, 0, 'Cleared table must NOT resurrect after boot slot + stale active sync');
  });

  await runTest('3c. confirmCheckout cancels pending _tablePersistDebounceTimer before clearing activeTable', () => {
    const posSrc = fs.readFileSync(path.join(ROOT, 'js/pos.js'), 'utf8');
    const fnIdx = posSrc.indexOf('async function confirmCheckout(');
    assert.ok(fnIdx > -1, 'Expected confirmCheckout in js/pos.js');
    const clearLineIdx = posSrc.indexOf("tablesInfo[activeTable] = { items: [], status: 'empty'", fnIdx);
    assert.ok(clearLineIdx > -1, 'Expected checkout table reset in confirmCheckout');
    const beforeSlice = posSrc.slice(clearLineIdx - 450, clearLineIdx);
    assert.ok(beforeSlice.includes('_tablePersistDebounceTimer'), 'confirmCheckout must clear any pending _tablePersistDebounceTimer before clearing activeTable');
  });

  // ------------------------------------------------------------------
  // TEST 4: Cashier/Admin table edits sync immediately to Floor Staff (no 1200ms double-delay)
  // ------------------------------------------------------------------
  await runTest('4a. persistTables dispatches immediately on occupied table item/qty edit when REST is primary writer', async () => {
    const ls = makeMemoryStorage({
      billnaw_store_code: 'SHOP_IMMEDIATE_TABLE_SYNC',
      billnaw_auth_token: 'tok_shop',
      billnaw_auth_mode: 'authenticated'
    });
    const { sandbox, fetchCalls } = loadCoreSandbox({ localStorage: ls, isTerminalLocked: false, firestoreDB: {} });
    sandbox.window.currentStaff = { id: 2, name: 'Cashier', role: 'Cashier' };

    // Seed table 1 as already occupied
    sandbox.window.tablesInfo['1'] = {
      items: [{ id: 1, name: 'Tea', price: 20, qty: 1 }],
      status: 'occupied',
      savedTime: Date.now() - 5000,
      updatedAt: Date.now() - 5000
    };
    sandbox.window.persistTables();
    await new Promise(r => setTimeout(r, 30));
    const countAfterInitial = fetchCalls.length;

    // Now Cashier adds a 2nd item on ALREADY-OCCUPIED table 1 (status stays 'occupied')
    sandbox.window.tablesInfo['1'].items.push({ id: 2, name: 'Samosa', price: 30, qty: 2 });
    sandbox.window.persistTables();
    // Wait only 60ms (far below 1200ms!) -> MUST have already sent POST /api/sync/store-data!
    await new Promise(r => setTimeout(r, 60));

    assert.ok(fetchCalls.length > countAfterInitial,
      'Expected occupied table item/qty edit to dispatch immediately to Backend REST (not wait 1200ms!)');
    const lastBody = fetchCalls[fetchCalls.length - 1].body;
    assert.ok(lastBody && lastBody.tables && lastBody.tables['1'] && lastBody.tables['1'].items.length === 2,
      'Expected Table 1 delta with 2 items to be sent immediately');
  });

  // ------------------------------------------------------------------
  // TEST 5: menuVersion epoch mismatch & menu edit reflection
  // ------------------------------------------------------------------
  await runTest('5a. persistMenu() and persistCategories() use Math.max across localStorage & shopProfile.menuVersion (epoch-safe)', async () => {
    const ls = makeMemoryStorage({
      billnaw_store_code: 'SHOP_EPOCH_MENU',
      billnaw_auth_token: 'tok_shop',
      billnaw_auth_mode: 'authenticated',
      billnaw_menu_version: '5' // Stale low version vs live epoch 1795339807095!
    });
    const { sandbox, fetchCalls } = loadCoreSandbox({ localStorage: ls, isTerminalLocked: false });
    sandbox.window.currentStaff = { id: 1, name: 'Admin', role: 'Admin' };
    vm.runInContext(`shopProfile.menuVersion = 1795339807095; menuItems = [{ id: 1, name: 'Oooo', price: 99, stockQty: 10, stock: 10, trackStock: true }];`, sandbox);

    sandbox.window.persistMenu();
    await new Promise(r => setTimeout(r, 40));

    const persistedVer = Number(ls.getItem('billnaw_menu_version'));
    assert.strictEqual(persistedVer, 1795339807096, `Expected epoch-safe menuVersion 1795339807096, got ${persistedVer}`);
    assert.ok(fetchCalls.length >= 1, 'Expected persistMenu to fire POST /api/sync/store-data');
    assert.strictEqual(fetchCalls[fetchCalls.length - 1].body.menuVersion, 1795339807096);
  });

  await runTest('5b. js/menu.js keeps stock synchronized alongside stockQty and refreshes Menu Catalog UI on quick stock adjust', () => {
    const menuSrc = fs.readFileSync(path.join(ROOT, 'js/menu.js'), 'utf8');
    const quickAdjStart = menuSrc.indexOf('function saveQuickStockAdjustment()');
    const quickAdjEnd = menuSrc.indexOf('window.saveQuickStockAdjustment = saveQuickStockAdjustment;', quickAdjStart);
    const quickAdjSlice = menuSrc.slice(quickAdjStart, quickAdjEnd);
    assert.ok(quickAdjSlice.includes('renderMenuCatalogUI'), 'saveQuickStockAdjustment must refresh renderMenuCatalogUI()');

    const addStart = menuSrc.indexOf('function addMenuItem(');
    const addEnd = menuSrc.indexOf('window.addMenuItem = addMenuItem;', addStart);
    const addSlice = menuSrc.slice(addStart, addEnd);
    assert.ok(addSlice.includes('stock: stockQty'), 'addMenuItem must keep stock: stockQty synchronized with stockQty');
  });

  // ------------------------------------------------------------------
  // TEST 6: PWA Cache Bump (?v=3009 / v4.3.0) & SW byte-parity
  // ------------------------------------------------------------------
  await runTest('6a. PWA cache version bumped (>= ?v=3009 / >= v4.3.0) with service-worker.js === public/sw.js', () => {
    const indexHtml = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
    const rootSw = fs.readFileSync(path.join(ROOT, 'service-worker.js'), 'utf8');
    const pubSw = fs.readFileSync(path.join(ROOT, 'public/sw.js'), 'utf8');
    assert.strictEqual(rootSw, pubSw, 'service-worker.js and public/sw.js must be byte-identical');
    const assetMatch = rootSw.match(/ASSET_VER\s*=\s*'(\d+)'/);
    assert.ok(assetMatch && Number(assetMatch[1]) >= 3009, 'Expected ASSET_VER >= 3009');
    const ver = assetMatch[1];
    assert.ok(/CACHE_VERSION = 'billnaw-pos-shell-v4\.[3-9]\.\d+'/.test(rootSw), 'Expected CACHE_VERSION >= billnaw-pos-shell-v4.3.0');
    assert.ok(indexHtml.includes(`js/core.js?v=${ver}`), `Expected js/core.js?v=${ver} in index.html`);
    assert.ok(!indexHtml.includes('?v=3008'), 'No stale ?v=3008 query strings should remain in index.html');
  });

  console.log(`\n=== Results: ${passed} passed, ${failed} failed ===\n`);
  if (failed > 0) process.exit(1);
})();
