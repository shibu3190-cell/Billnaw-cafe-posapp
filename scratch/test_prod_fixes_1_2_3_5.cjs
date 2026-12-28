#!/usr/bin/env node
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const http = require('http');

const ROOT = path.resolve(__dirname, '..');

let passed = 0;
let failed = 0;

async function runTest(name, fn) {
  try {
    await fn();
    console.log(`  [PASS] ${name}`);
    passed++;
  } catch (err) {
    console.error(`  [FAIL] ${name}`);
    console.error('        ', err && err.stack ? err.stack.split('\n').slice(0, 4).join('\n         ') : err);
    failed++;
  }
}

function makeFakeJwt(payload) {
  const hdr = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${hdr}.${body}.fakesig`;
}

function createStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(String(k)) ? map.get(String(k)) : null),
    setItem: (k, v) => map.set(String(k), String(v)),
    removeItem: (k) => map.delete(String(k)),
    clear: () => map.clear(),
    _map: map
  };
}

function createBrowserSandbox(overrides = {}) {
  const localStorage = overrides.localStorage || createStorage();
  const sessionStorage = overrides.sessionStorage || createStorage();
  const idbStore = new Map();
  const idbCalls = [];
  const consoleInfos = [];
  const consoleWarns = [];
  const fetchCalls = [];

  const sandbox = {
    console: {
      log: () => {},
      info: (...args) => consoleInfos.push(args.join(' ')),
      warn: (...args) => consoleWarns.push(args.join(' ')),
      error: () => {}
    },
    setTimeout: overrides.setTimeout || ((fn, ms) => setTimeout(fn, Math.min(ms || 0, 5))),
    clearTimeout: overrides.clearTimeout || clearTimeout,
    setInterval: () => 1,
    clearInterval: () => {},
    Date,
    Math,
    JSON,
    Map,
    Set,
    Array,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
    Promise,
    Error,
    TextEncoder,
    AbortController,
    URLSearchParams,
    Headers: typeof Headers !== 'undefined' ? Headers : class SimpleHeaders {
      constructor(init) { this._m = new Map(); if (init && typeof init === 'object') Object.entries(init).forEach(([k, v]) => this.set(k, v)); }
      set(k, v) { this._m.set(String(k).toLowerCase(), String(v)); }
      get(k) { return this._m.get(String(k).toLowerCase()) || null; }
      has(k) { return this._m.has(String(k).toLowerCase()); }
      delete(k) { this._m.delete(String(k).toLowerCase()); }
    },
    addEventListener: () => {},
    removeEventListener: () => {},
    location: { hostname: 'localhost', search: '', pathname: '/', origin: 'http://localhost', href: 'http://localhost/' },
    encodeURIComponent,
    decodeURIComponent,
    atob: (s) => Buffer.from(s, 'base64').toString('binary'),
    btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
    navigator: { onLine: true },
    localStorage,
    sessionStorage,
    document: {
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener: () => {},
      visibilityState: 'visible'
    },
    idb: {
      get: async (k) => idbStore.get(k),
      set: async (k, v) => {
        idbCalls.push({ op: 'set', key: k, len: Array.isArray(v) ? v.length : undefined });
        idbStore.set(k, v);
      }
    },
    fetch: overrides.fetch || (async (url, opts) => {
      fetchCalls.push({ url, opts });
      return { ok: true, status: 200, headers: new Map(), json: async () => ({ success: true }) };
    }),
    _idbStore: idbStore,
    _idbCalls: idbCalls,
    _consoleInfos: consoleInfos,
    _consoleWarns: consoleWarns,
    _fetchCalls: fetchCalls,
    ...overrides
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;
  return sandbox;
}

async function main() {
  console.log('\n=== Production Fixes 1, 2, 3, 5 Verification Suite ===\n');

  process.env.NODE_ENV = 'test';
  process.env.JWT_SECRET = 'test-prod-fixes-secret-key-1234567890';
  process.env.FIREBASE_PROJECT_ID = 'abhi-pro-cafe-pos';
  process.env.FIRESTORE_DATABASE_ID = 'test-db';

  const syncService = await import('../server/sync-service.js');
  const authService = await import('../server/auth-service.js');
  const netlifyApi = await import('../netlify/functions/api.js');

  // -------------------------------------------------------------------------
  // FIX 1: Lightweight masked auth-state read + /api/auth/staff-token timeout/retry
  // -------------------------------------------------------------------------
  console.log('--- Fix #1: /api/auth/staff-token latency & timeout ---');

  await runTest('F1-01: getStoreAuthStateFromFirestoreREST exists and uses mask.fieldPaths (staff/profile only)', async () => {
    assert.strictEqual(typeof syncService.getStoreAuthStateFromFirestoreREST, 'function', 'getStoreAuthStateFromFirestoreREST must be exported');

    const seenUrls = [];
    const origFetch = global.fetch;
    global.fetch = async (url) => {
      seenUrls.push(String(url));
      return {
        ok: true,
        status: 200,
        json: async () => ({
          fields: {
            storeCode: { stringValue: 'SHOP_MASK_01' },
            ownerEmail: { stringValue: 'owner@mask.test' },
            profile: { mapValue: { fields: { name: { stringValue: 'Mask Cafe' } } } },
            staff: {
              arrayValue: {
                values: [
                  {
                    mapValue: {
                      fields: {
                        id: { integerValue: '1' },
                        name: { stringValue: 'Owner' },
                        role: { stringValue: 'Admin' },
                        status: { stringValue: 'Active' },
                        pin: { stringValue: '4321' }
                      }
                    }
                  }
                ]
              }
            }
          }
        })
      };
    };
    try {
      const res = await syncService.getStoreAuthStateFromFirestoreREST('SHOP_MASK_01');
      assert.strictEqual(res.success, true);
      assert.strictEqual(res.staff.length, 1);
      assert.strictEqual(res.profile.name, 'Mask Cafe');
      assert.strictEqual(seenUrls.length, 2, 'Must make exactly 2 lightweight Firestore GETs (masked root + private/auth_secrets, no stock subdoc)');
      const rootUrl = seenUrls.find((u) => u.includes('mask.fieldPaths='));
      const secretsUrl = seenUrls.find((u) => u.includes('/private/auth_secrets'));
      assert.ok(rootUrl, `Missing masked root URL in: ${JSON.stringify(seenUrls)}`);
      assert.ok(secretsUrl, `Missing /private/auth_secrets URL in: ${JSON.stringify(seenUrls)}`);
      assert.ok(rootUrl.includes('mask.fieldPaths=staff'), `URL must mask staff: ${rootUrl}`);
      assert.ok(rootUrl.includes('mask.fieldPaths=profile'), `URL must mask profile: ${rootUrl}`);
      assert.ok(rootUrl.includes('mask.fieldPaths=deletedStaffIds'), `URL must mask deletedStaffIds: ${rootUrl}`);
      assert.ok(seenUrls.every((u) => !u.includes('inventory_stock')), 'Must not fetch inventory_stock');
    } finally {
      global.fetch = origFetch;
    }
  });

  await runTest('F1-02: Netlify POST /api/auth/staff-token uses masked Firestore read and succeeds', async () => {
    const ownerTok = authService.createSignedAuthToken({ storeCode: 'SHOP_FASTPIN_01', email: 'a@b.com', role: 'Owner' });
    const seenUrls = [];
    const origFetch = global.fetch;
    global.fetch = async (url) => {
      seenUrls.push(String(url));
      return {
        ok: true,
        status: 200,
        json: async () => ({
          fields: {
            storeCode: { stringValue: 'SHOP_FASTPIN_01' },
            profile: { mapValue: { fields: { name: { stringValue: 'Fast Pin Cafe' } } } },
            staff: {
              arrayValue: {
                values: [
                  {
                    mapValue: {
                      fields: {
                        id: { integerValue: '2' },
                        name: { stringValue: 'Ravi' },
                        role: { stringValue: 'Cashier' },
                        status: { stringValue: 'Active' },
                        pin: { stringValue: '5678' }
                      }
                    }
                  }
                ]
              }
            }
          }
        })
      };
    };
    try {
      const resp = await netlifyApi.handler({
        httpMethod: 'POST',
        path: '/api/auth/staff-token',
        headers: {
          authorization: `Bearer ${ownerTok}`,
          'x-store-code': 'SHOP_FASTPIN_01',
          'content-type': 'application/json'
        },
        body: JSON.stringify({ storeCode: 'SHOP_FASTPIN_01', pin: '5678', staffId: 2 })
      });
      assert.strictEqual(resp.statusCode, 200, `Expected 200, got ${resp.statusCode}: ${resp.body}`);
      const body = JSON.parse(resp.body);
      assert.strictEqual(body.success, true);
      assert.ok(body.staffToken && body.staffToken.split('.').length === 3);
      assert.strictEqual(body.staff.role, 'Cashier');
      assert.ok(seenUrls.some(u => u.includes('mask.fieldPaths=staff')), `Expected masked read in ${JSON.stringify(seenUrls)}`);
    } finally {
      global.fetch = origFetch;
    }
  });

  await runTest('F1-03: js/staff.js requestSignedStaffToken defaults to >=8000ms timeout, retries once on abort, and clears stale prior staff token', async () => {
    const staffSrc = fs.readFileSync(path.join(ROOT, 'js', 'staff.js'), 'utf8');
    assert.ok(!staffSrc.includes('|| 2500'), 'Default staff-token timeout must no longer be 2500ms');

    const timeoutsObserved = [];
    let attempt = 0;
    const localStorage = createStorage();
    const sessionStorage = createStorage();
    localStorage.setItem('billnaw_auth_token', makeFakeJwt({ storeCode: 'SHOP_RETRY_01', role: 'Owner' }));
    localStorage.setItem('billnaw_store_code', 'SHOP_RETRY_01');
    // Stale lower-role token from a previous staff member
    localStorage.setItem('billnaw_staff_token', makeFakeJwt({ storeCode: 'SHOP_RETRY_01', staffId: '99', role: 'Floor Server' }));

    const issuedTok = makeFakeJwt({ storeCode: 'SHOP_RETRY_01', staffId: '1', role: 'Owner', tokenType: 'staff_session' });
    const sandbox = createBrowserSandbox({
      localStorage,
      sessionStorage,
      setTimeout: (fn, ms) => {
        timeoutsObserved.push(ms);
        return setTimeout(fn, 1);
      },
      fetch: async (url) => {
        attempt++;
        if (attempt === 1) {
          const err = new Error('The operation was aborted');
          err.name = 'AbortError';
          throw err;
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ success: true, staffToken: issuedTok, staff: { id: 1, role: 'Owner' } })
        };
      }
    });
    sandbox.currentStaff = { id: 1, name: 'Admin', role: 'Admin' };
    sandbox.shopProfile = { storeCode: 'SHOP_RETRY_01' };
    sandbox.staffList = [sandbox.currentStaff];
    vm.runInNewContext(staffSrc, sandbox, { filename: 'js/staff.js' });

    const tok = await sandbox.requestSignedStaffToken({ id: 1, name: 'Admin', role: 'Admin' }, '1234');
    assert.strictEqual(attempt, 2, 'Should retry once after AbortError');
    assert.strictEqual(tok, issuedTok, 'Should return token obtained on retry');
    assert.strictEqual(localStorage.getItem('billnaw_staff_token'), issuedTok);
    assert.ok(timeoutsObserved.some(ms => ms >= 8000), `Expected >=8000ms timeout, observed: ${JSON.stringify(timeoutsObserved)}`);
  });

  await runTest('F1-04: js/staff.js clears stale prior staff token immediately when switching to a different staff even if fetch aborts', async () => {
    const staffSrc = fs.readFileSync(path.join(ROOT, 'js', 'staff.js'), 'utf8');
    const localStorage = createStorage();
    const sessionStorage = createStorage();
    localStorage.setItem('billnaw_auth_token', makeFakeJwt({ storeCode: 'SHOP_SWITCH_01', role: 'Owner' }));
    localStorage.setItem('billnaw_store_code', 'SHOP_SWITCH_01');
    const staleWaiterTok = makeFakeJwt({ storeCode: 'SHOP_SWITCH_01', staffId: '5', role: 'Floor Server', tokenType: 'staff_session' });
    localStorage.setItem('billnaw_staff_token', staleWaiterTok);
    sessionStorage.setItem('billnaw_staff_token', staleWaiterTok);

    const sandbox = createBrowserSandbox({
      localStorage,
      sessionStorage,
      fetch: async () => {
        const err = new Error('Aborted');
        err.name = 'AbortError';
        throw err;
      }
    });
    sandbox.currentStaff = { id: 1, name: 'Admin', role: 'Admin' };
    sandbox.shopProfile = { storeCode: 'SHOP_SWITCH_01' };
    vm.runInNewContext(staffSrc, sandbox, { filename: 'js/staff.js' });

    const tok = await sandbox.requestSignedStaffToken({ id: 1, name: 'Admin', role: 'Admin' }, '1234');
    assert.strictEqual(tok, null);
    assert.strictEqual(localStorage.getItem('billnaw_staff_token'), null, 'Stale Floor Server token must be cleared on switch to Admin');
    assert.strictEqual(sessionStorage.getItem('billnaw_staff_token'), null);
  });

  // -------------------------------------------------------------------------
  // FIX 2: Structured 403 reason + boot reconcile & fallback Admin guard + 403 queue breaker
  // -------------------------------------------------------------------------
  console.log('\n--- Fix #2: Structured 403 reason, boot reconcile guard & queue loop breaker ---');

  await runTest('F2-01: Backend returns reason=TENANT_MISMATCH on cross-tenant 403 and reason=PERMISSION_DENIED on role 403', async () => {
    const shopATok = authService.createSignedAuthToken({ storeCode: 'SHOP_A_403', email: 'a@test.com', role: 'Owner' });
    const cashierStaffTok = authService.createStaffSessionToken({ storeCode: 'SHOP_A_403', staffId: '3', role: 'Cashier' });

    // Cross-tenant 403 on POST /api/sync/store-data
    const crossResp = await netlifyApi.handler({
      httpMethod: 'POST',
      path: '/api/sync/store-data',
      headers: { authorization: `Bearer ${shopATok}`, 'x-store-code': 'SHOP_B_403', 'content-type': 'application/json' },
      body: JSON.stringify({ storeCode: 'SHOP_B_403', tables: { '1': { status: 'empty', items: [] } } })
    });
    assert.strictEqual(crossResp.statusCode, 403);
    const crossJson = JSON.parse(crossResp.body);
    assert.strictEqual(crossJson.reason, 'TENANT_MISMATCH', `Expected TENANT_MISMATCH, got ${crossResp.body}`);

    // Permission denied 403 on POST /api/sync/store-data (Cashier trying to write staff)
    const permResp = await netlifyApi.handler({
      httpMethod: 'POST',
      path: '/api/sync/store-data',
      headers: {
        authorization: `Bearer ${shopATok}`,
        'x-store-code': 'SHOP_A_403',
        'x-staff-token': cashierStaffTok,
        'content-type': 'application/json'
      },
      body: JSON.stringify({ storeCode: 'SHOP_A_403', staff: [{ id: 1, name: 'Admin', role: 'Admin' }] })
    });
    assert.strictEqual(permResp.statusCode, 403);
    const permJson = JSON.parse(permResp.body);
    assert.strictEqual(permJson.reason, 'PERMISSION_DENIED', `Expected PERMISSION_DENIED, got ${permResp.body}`);
  });

  await runTest('F2-02: initStaffSystem default Admin fallback defers cloud sync instead of sending unverified staff payload', async () => {
    const coreSrc = fs.readFileSync(path.join(ROOT, 'js', 'core.js'), 'utf8');
    const localStorage = createStorage();
    const sessionStorage = createStorage();
    localStorage.setItem('billnaw_store_code', 'SHOP_FALLBACK_01');
    localStorage.setItem('billnaw_auth_mode', 'authenticated');
    localStorage.setItem('billnaw_auth_token', makeFakeJwt({ storeCode: 'SHOP_FALLBACK_01', role: 'Owner' }));
    localStorage.setItem('billnaw_store_staff', JSON.stringify([{ id: 1, name: 'Admin', role: 'Admin', status: 'Active' }]));
    // No billnaw_active_staff saved!

    const fetchPosts = [];
    const sandbox = createBrowserSandbox({
      localStorage,
      sessionStorage,
      fetch: async (url, opts) => {
        fetchPosts.push({ url, opts });
        return { ok: true, status: 200, headers: new Map(), json: async () => ({ success: true }) };
      }
    });
    sandbox.shopProfile = { storeCode: 'SHOP_FALLBACK_01', name: 'Fallback Cafe' };
    sandbox.staffList = [{ id: 1, name: 'Admin', role: 'Admin', status: 'Active' }];
    sandbox.tablesInfo = { '1': { status: 'empty', items: [] } };
    vm.runInNewContext(coreSrc, sandbox, { filename: 'js/core.js' });

    sandbox.initStaffSystem();
    assert.strictEqual(sandbox._isDefaultBootStaffFallback, true, 'Defaulting to staffList[0] must set _isDefaultBootStaffFallback=true');

    const sent = await sandbox.dispatchBackendStoreSync({
      storeCode: 'SHOP_FALLBACK_01',
      staff: sandbox.staffList,
      tables: sandbox.tablesInfo
    }, true);
    assert.strictEqual(sent, false, 'Must defer sync while on unverified boot default staff fallback');
    assert.strictEqual(fetchPosts.filter(c => String(c.url).includes('/api/sync/store-data')).length, 0);
  });

  await runTest('F2-03: Signed Cashier billnaw_staff_token strips staff/profile even if local currentStaff says Admin (prevents 403)', async () => {
    const coreSrc = fs.readFileSync(path.join(ROOT, 'js', 'core.js'), 'utf8');
    const localStorage = createStorage();
    const sessionStorage = createStorage();
    localStorage.setItem('billnaw_store_code', 'SHOP_CLAMP_01');
    localStorage.setItem('billnaw_auth_mode', 'authenticated');
    localStorage.setItem('billnaw_auth_token', makeFakeJwt({ storeCode: 'SHOP_CLAMP_01', role: 'Owner' }));
    localStorage.setItem('billnaw_staff_token', makeFakeJwt({ storeCode: 'SHOP_CLAMP_01', staffId: '2', role: 'Cashier', tokenType: 'staff_session' }));
    localStorage.setItem('billnaw_active_staff', JSON.stringify({ id: 1, name: 'Admin', role: 'Admin' }));

    const sentBodies = [];
    const sandbox = createBrowserSandbox({
      localStorage,
      sessionStorage,
      fetch: async (url, opts) => {
        if (String(url).includes('/api/sync/store-data')) {
          sentBodies.push(JSON.parse(opts.body));
        }
        return { ok: true, status: 200, headers: new Map(), json: async () => ({ success: true }) };
      }
    });
    sandbox.currentStaff = { id: 1, name: 'Admin', role: 'Admin' };
    sandbox.shopProfile = { storeCode: 'SHOP_CLAMP_01', name: 'Clamp Cafe' };
    vm.runInNewContext(coreSrc, sandbox, { filename: 'js/core.js' });

    const ok = await sandbox.dispatchBackendStoreSync({
      storeCode: 'SHOP_CLAMP_01',
      profile: { name: 'Clamp Cafe' },
      staff: [{ id: 1, name: 'Admin', role: 'Admin' }],
      tables: { '1': { status: 'occupied', items: [{ id: 10, name: 'Tea', qty: 1, price: 20 }] } }
    }, true);
    assert.strictEqual(ok, true);
    assert.strictEqual(sentBodies.length, 1);
    assert.strictEqual(sentBodies[0].staff, undefined, 'staff must be stripped when signed x-staff-token is Cashier');
    assert.strictEqual(sentBodies[0].profile, undefined, 'profile must be stripped when signed x-staff-token is Cashier');
    assert.ok(sentBodies[0].tables && sentBodies[0].tables['1'], 'tables must still sync');
  });

  await runTest('F2-04: 403 TENANT_MISMATCH breaks offline queue retry loop instead of re-queueing forever', async () => {
    const coreSrc = fs.readFileSync(path.join(ROOT, 'js', 'core.js'), 'utf8');
    const localStorage = createStorage();
    const sessionStorage = createStorage();
    localStorage.setItem('billnaw_store_code', 'SHOP_MISMATCH_B');
    localStorage.setItem('billnaw_auth_mode', 'authenticated');
    localStorage.setItem('billnaw_auth_token', makeFakeJwt({ storeCode: 'SHOP_MISMATCH_A', role: 'Owner' }));
    localStorage.setItem('billnaw_active_staff', JSON.stringify({ id: 1, name: 'Admin', role: 'Admin' }));

    const sandbox = createBrowserSandbox({
      localStorage,
      sessionStorage,
      fetch: async () => ({
        ok: false,
        status: 403,
        headers: new Map(),
        json: async () => ({ success: false, reason: 'TENANT_MISMATCH', error: 'Cross-tenant access forbidden' })
      })
    });
    sandbox.currentStaff = { id: 1, name: 'Admin', role: 'Admin' };
    sandbox.shopProfile = { storeCode: 'SHOP_MISMATCH_B', name: 'Mismatch Cafe' };
    vm.runInNewContext(coreSrc, sandbox, { filename: 'js/core.js' });

    const ok = await sandbox.dispatchBackendStoreSync({
      storeCode: 'SHOP_MISMATCH_B',
      tables: { '1': { status: 'occupied', items: [{ id: 1, name: 'Coffee', qty: 1, price: 50 }] } }
    }, true);
    assert.strictEqual(ok, false);
    const remainingQ = JSON.parse(localStorage.getItem('billnaw_offline_sync_queue') || '{}');
    assert.strictEqual(remainingQ['SHOP_MISMATCH_B'], undefined, 'Unrecoverable TENANT_MISMATCH 403 must not remain in infinite retry queue');
  });

  await runTest('F2-05: reconcileExistingShopCloudSync does not repeat unconditional full-store upload once reconciled in session', async () => {
    const coreSrc = fs.readFileSync(path.join(ROOT, 'js', 'core.js'), 'utf8');
    const localStorage = createStorage();
    const sessionStorage = createStorage();
    localStorage.setItem('billnaw_store_code', 'SHOP_RECON_01');
    localStorage.setItem('billnaw_auth_mode', 'authenticated');
    localStorage.setItem('billnaw_auth_token', makeFakeJwt({ storeCode: 'SHOP_RECON_01', role: 'Owner' }));
    localStorage.setItem('billnaw_staff_token', makeFakeJwt({ storeCode: 'SHOP_RECON_01', staffId: '1', role: 'Owner', tokenType: 'staff_session' }));
    localStorage.setItem('billnaw_active_staff', JSON.stringify({ id: 1, name: 'Admin', role: 'Admin' }));

    let postCount = 0;
    const sandbox = createBrowserSandbox({
      localStorage,
      sessionStorage,
      fetch: async (url) => {
        if (String(url).includes('/api/sync/store-data')) postCount++;
        return { ok: true, status: 200, headers: new Map(), json: async () => ({ success: true }) };
      }
    });
    const ctx = vm.createContext(sandbox);
    vm.runInContext(coreSrc, ctx, { filename: 'js/core.js' });
    vm.runInContext(`
      currentStaff = { id: 1, name: 'Admin', role: 'Admin' };
      window.currentStaff = currentStaff;
      shopProfile = { storeCode: 'SHOP_RECON_01', name: 'Recon Cafe' };
      staffList = [{ id: 1, name: 'Admin', role: 'Admin' }];
      tablesInfo = { '1': { status: 'empty', items: [] } };
      menuItems = [];
    `, ctx);

    await sandbox.reconcileExistingShopCloudSync();
    await sandbox.reconcileExistingShopCloudSync();
    assert.strictEqual(postCount, 1, `Second reconcile call in same session must be skipped (got ${postCount} posts)`);
  });

  // -------------------------------------------------------------------------
  // FIX 3: Gate /api/inventory/* & /api/ai/quota on locked/lower-role sessions
  // -------------------------------------------------------------------------
  console.log('\n--- Fix #3: Gate /api/inventory/* and /api/ai/quota calls ---');

  await runTest('F3-01: culinary_inventory skips /api/inventory/pos-deduct & GET storm when locked or Floor Server; Cashier calls pos-deduct only', async () => {
    const invSrc = fs.readFileSync(path.join(ROOT, 'js', 'culinary_inventory.js'), 'utf8');

    // Case A: Terminal locked -> 0 network calls
    const lsLocked = createStorage();
    lsLocked.setItem('billnaw_auth_mode', 'authenticated');
    lsLocked.setItem('billnaw_auth_token', makeFakeJwt({ storeCode: 'SHOP_INV_01', role: 'Owner' }));
    lsLocked.setItem('billnaw_terminal_locked', 'true');
    const callsLocked = [];
    const sbLocked = createBrowserSandbox({
      localStorage: lsLocked,
      fetch: async (url) => {
        callsLocked.push(String(url));
        return { ok: true, status: 200, json: async () => ({ success: true }) };
      }
    });
    sbLocked.isTerminalLocked = true;
    vm.runInNewContext(invSrc, sbLocked, { filename: 'js/culinary_inventory.js' });
    await sbLocked.culinaryInventory.deductOrder({ id: 'ord_locked', items: [] });
    assert.strictEqual(callsLocked.length, 0, `Locked terminal must make 0 inventory API calls, got: ${JSON.stringify(callsLocked)}`);

    // Case B: Cashier unlocked -> calls /api/inventory/pos-deduct ONLY (not the 8 admin GET /api/inventory/* endpoints!)
    const lsCashier = createStorage();
    lsCashier.setItem('billnaw_auth_mode', 'authenticated');
    lsCashier.setItem('billnaw_auth_token', makeFakeJwt({ storeCode: 'SHOP_INV_01', role: 'Owner' }));
    lsCashier.setItem('billnaw_staff_token', makeFakeJwt({ storeCode: 'SHOP_INV_01', staffId: '2', role: 'Cashier', tokenType: 'staff_session' }));
    lsCashier.setItem('billnaw_active_staff', JSON.stringify({ id: 2, name: 'Cashier', role: 'Cashier' }));
    const callsCashier = [];
    const sbCashier = createBrowserSandbox({
      localStorage: lsCashier,
      fetch: async (url) => {
        callsCashier.push(String(url));
        return { ok: true, status: 200, json: async () => ({ success: true }) };
      }
    });
    sbCashier.currentStaff = { id: 2, name: 'Cashier', role: 'Cashier' };
    vm.runInNewContext(invSrc, sbCashier, { filename: 'js/culinary_inventory.js' });
    await sbCashier.culinaryInventory.deductOrder({ id: 'ord_cashier', items: [] });
    assert.deepStrictEqual(callsCashier, ['/api/inventory/pos-deduct'], `Cashier must call only pos-deduct, got: ${JSON.stringify(callsCashier)}`);

    // Case C: Floor Server -> 0 network calls
    const lsWaiter = createStorage();
    lsWaiter.setItem('billnaw_auth_mode', 'authenticated');
    lsWaiter.setItem('billnaw_auth_token', makeFakeJwt({ storeCode: 'SHOP_INV_01', role: 'Owner' }));
    lsWaiter.setItem('billnaw_staff_token', makeFakeJwt({ storeCode: 'SHOP_INV_01', staffId: '3', role: 'Floor Server', tokenType: 'staff_session' }));
    lsWaiter.setItem('billnaw_active_staff', JSON.stringify({ id: 3, name: 'Waiter', role: 'Floor Server' }));
    const callsWaiter = [];
    const sbWaiter = createBrowserSandbox({
      localStorage: lsWaiter,
      fetch: async (url) => {
        callsWaiter.push(String(url));
        return { ok: true, status: 200, json: async () => ({ success: true }) };
      }
    });
    sbWaiter.currentStaff = { id: 3, name: 'Waiter', role: 'Floor Server' };
    vm.runInNewContext(invSrc, sbWaiter, { filename: 'js/culinary_inventory.js' });
    await sbWaiter.culinaryInventory.deductOrder({ id: 'ord_waiter', items: [] });
    assert.strictEqual(callsWaiter.length, 0, `Floor Server must make 0 inventory API calls, got: ${JSON.stringify(callsWaiter)}`);
  });

  await runTest('F3-02: settings.js refreshAiQuotaDisplay skips /api/ai/quota for Floor Server or missing shop authToken', async () => {
    const settingsSrc = fs.readFileSync(path.join(ROOT, 'js', 'settings.js'), 'utf8');

    // Floor Server -> must NOT fetch /api/ai/quota
    const lsWaiter = createStorage();
    lsWaiter.setItem('billnaw_auth_mode', 'authenticated');
    lsWaiter.setItem('billnaw_auth_token', makeFakeJwt({ storeCode: 'SHOP_Q_01', role: 'Owner' }));
    lsWaiter.setItem('billnaw_staff_token', makeFakeJwt({ storeCode: 'SHOP_Q_01', staffId: '3', role: 'Floor Server', tokenType: 'staff_session' }));
    lsWaiter.setItem('billnaw_active_staff', JSON.stringify({ id: 3, name: 'Waiter', role: 'Floor Server' }));
    lsWaiter.setItem('billnaw_store_code', 'SHOP_Q_01');
    const waiterCalls = [];
    const sbWaiter = createBrowserSandbox({
      localStorage: lsWaiter,
      fetch: async (url) => {
        waiterCalls.push(String(url));
        return { ok: true, status: 200, json: async () => ({ remaining: 10, limit: 15, used: 5 }) };
      }
    });
    sbWaiter.currentStaff = { id: 3, name: 'Waiter', role: 'Floor Server' };
    sbWaiter.shopProfile = { storeCode: 'SHOP_Q_01' };
    vm.runInNewContext(settingsSrc, sbWaiter, { filename: 'js/settings.js' });
    await sbWaiter.refreshAiQuotaDisplay();
    assert.strictEqual(waiterCalls.length, 0, `Floor Server must not call /api/ai/quota, got: ${JSON.stringify(waiterCalls)}`);

    // Missing primary billnaw_auth_token (even if stale staffToken exists) -> must NOT fetch
    const lsNoShop = createStorage();
    lsNoShop.setItem('billnaw_staff_token', makeFakeJwt({ storeCode: 'SHOP_Q_01', staffId: '1', role: 'Owner', tokenType: 'staff_session' }));
    const noShopCalls = [];
    const sbNoShop = createBrowserSandbox({
      localStorage: lsNoShop,
      fetch: async (url) => {
        noShopCalls.push(String(url));
        return { ok: true, status: 200, json: async () => ({ remaining: 10, limit: 15, used: 5 }) };
      }
    });
    sbNoShop.currentStaff = { id: 1, name: 'Admin', role: 'Admin' };
    vm.runInNewContext(settingsSrc, sbNoShop, { filename: 'js/settings.js' });
    await sbNoShop.refreshAiQuotaDisplay();
    assert.strictEqual(noShopCalls.length, 0, 'Missing shop auth token must not call /api/ai/quota');

    // Unlocked Cashier with valid tokens -> allowed (Cashier has manage_menu)
    const lsCashier = createStorage();
    lsCashier.setItem('billnaw_auth_mode', 'authenticated');
    lsCashier.setItem('billnaw_auth_token', makeFakeJwt({ storeCode: 'SHOP_Q_01', role: 'Owner' }));
    lsCashier.setItem('billnaw_staff_token', makeFakeJwt({ storeCode: 'SHOP_Q_01', staffId: '2', role: 'Cashier', tokenType: 'staff_session' }));
    lsCashier.setItem('billnaw_active_staff', JSON.stringify({ id: 2, name: 'Cashier', role: 'Cashier' }));
    lsCashier.setItem('billnaw_store_code', 'SHOP_Q_01');
    const cashierCalls = [];
    const sbCashier = createBrowserSandbox({
      localStorage: lsCashier,
      fetch: async (url) => {
        cashierCalls.push(String(url));
        return { ok: true, status: 200, json: async () => ({ remaining: 10, limit: 15, used: 5 }) };
      }
    });
    sbCashier.currentStaff = { id: 2, name: 'Cashier', role: 'Cashier' };
    sbCashier.shopProfile = { storeCode: 'SHOP_Q_01' };
    vm.runInNewContext(settingsSrc, sbCashier, { filename: 'js/settings.js' });
    await sbCashier.refreshAiQuotaDisplay();
    assert.strictEqual(cashierCalls.length, 1, 'Unlocked Cashier must still fetch /api/ai/quota');
  });

  // -------------------------------------------------------------------------
  // FIX 5: No repeated [CacheEviction] writes or logs on live root snapshots
  // -------------------------------------------------------------------------
  console.log('\n--- Fix #5: Stop repeated [CacheEviction] on live snapshots ---');

  await runTest('F5-01: handleRemoteFirestoreUpdate filters >10-day records before hydrating, preserves highest billNo, and logs 0 [CacheEviction] across 3 snapshots', async () => {
    const coreSrc = fs.readFileSync(path.join(ROOT, 'js', 'core.js'), 'utf8');
    const localStorage = createStorage();
    const sessionStorage = createStorage();
    localStorage.setItem('billnaw_store_code', 'SHOP_EVICT_01');
    localStorage.setItem('billnaw_auth_mode', 'authenticated');
    localStorage.setItem('billnaw_auth_token', makeFakeJwt({ storeCode: 'SHOP_EVICT_01', role: 'Owner' }));
    localStorage.setItem('billnaw_device_status', 'AUTHORIZED');

    const sandbox = createBrowserSandbox({ localStorage, sessionStorage });
    const ctx = vm.createContext(sandbox);
    vm.runInContext(coreSrc, ctx, { filename: 'js/core.js' });
    vm.runInContext(`
      shopProfile = { storeCode: 'SHOP_EVICT_01', name: 'Evict Cafe' };
      orderHistory = [];
      dailyExpenses = [];
    `, ctx);

    const now = Date.now();
    const DAY = 24 * 60 * 60 * 1000;
    const recentIso = new Date(now - 2 * DAY).toISOString();
    const oldIso = new Date(now - 15 * DAY).toISOString();

    const snapshot = {
      storeCode: 'SHOP_EVICT_01',
      history: [
        { id: 'ord_r1', billNo: 101, total: 120, created_at: recentIso, filterDate: recentIso.slice(0, 10) },
        { id: 'ord_r2', billNo: 102, total: 150, created_at: recentIso, filterDate: recentIso.slice(0, 10) },
        { id: 'ord_old1', billNo: 999, total: 80, created_at: oldIso, filterDate: oldIso.slice(0, 10) },
        { id: 'ord_old2', billNo: 51, total: 90, created_at: oldIso, filterDate: oldIso.slice(0, 10) },
        { id: 'ord_old3', billNo: 52, total: 70, created_at: oldIso, filterDate: oldIso.slice(0, 10) },
        { id: 'ord_old4', billNo: 53, total: 60, created_at: oldIso, filterDate: oldIso.slice(0, 10) }
      ],
      expenses: [
        { id: 201, amount: 300, date: recentIso.slice(0, 10), filterDate: recentIso.slice(0, 10) },
        { id: 202, amount: 500, date: oldIso.slice(0, 10), filterDate: oldIso.slice(0, 10) }
      ]
    };

    for (let i = 0; i < 3; i++) {
      sandbox.handleRemoteFirestoreUpdate(snapshot, 'SHOP_EVICT_01');
      await new Promise(r => setTimeout(r, 15));
    }

    assert.strictEqual(sandbox.orderHistory.length, 2, `Expected 2 recent orders hydrated, got ${sandbox.orderHistory.length}`);
    assert.strictEqual(sandbox.dailyExpenses.length, 1, `Expected 1 recent expense hydrated, got ${sandbox.dailyExpenses.length}`);
    const evictionLogs = sandbox._consoleInfos.filter(line => line.includes('[CacheEviction]'));
    assert.strictEqual(evictionLogs.length, 0, `Expected 0 [CacheEviction] logs on snapshot hydration, got: ${JSON.stringify(evictionLogs)}`);

    const histIdbSets = sandbox._idbCalls.filter(c => c.key === 'cafe_history');
    assert.ok(histIdbSets.length <= 3, `Expected at most 1 cafe_history IDB write per snapshot (got ${histIdbSets.length})`);

    // Highest bill number from the old order (999) must still be recorded!
    const highestSaved = Number(localStorage.getItem('billnaw_last_bill_no') || 0);
    assert.ok(highestSaved >= 999, `Expected highest billNo >= 999 recorded before filtering, got ${highestSaved}`);
  });

  console.log('\n--- Review Hardening: Tombstones, Quota Fallback, Empty Doc & Gateway Unlock ---');

  await runTest('R-01: getStoreAuthStateFromFirestoreREST enforces deletedStaffIds, _quotaFallbackActive overlay, and fails closed on empty skeleton docs', async () => {
    const origFetch = global.fetch;
    try {
      // 1) Empty skeleton doc -> fails closed (success: false)
      global.fetch = async () => ({
        ok: true,
        status: 200,
        json: async () => ({ fields: { storeCode: { stringValue: 'SHOP_EMPTY_SKEL_01' } } })
      });
      const emptyRes = await syncService.getStoreAuthStateFromFirestoreREST('SHOP_EMPTY_SKEL_01');
      assert.strictEqual(emptyRes.success, false, 'Empty skeleton doc must fail closed');

      // 2) Deleted tombstone in deletedStaffIds strips deleted staff member
      global.fetch = async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          fields: {
            storeCode: { stringValue: 'SHOP_TOMB_AUTH_01' },
            profile: { mapValue: { fields: { name: { stringValue: 'Tomb Cafe' } } } },
            deletedStaffIds: { arrayValue: { values: [{ stringValue: '77' }] } },
            staff: {
              arrayValue: {
                values: [
                  { mapValue: { fields: { id: { integerValue: '1' }, name: { stringValue: 'Owner' }, role: { stringValue: 'Admin' }, status: { stringValue: 'Active' }, pin: { stringValue: '4321' } } } },
                  { mapValue: { fields: { id: { integerValue: '77' }, name: { stringValue: 'Fired' }, role: { stringValue: 'Cashier' }, status: { stringValue: 'Active' }, pin: { stringValue: '8888' } } } }
                ]
              }
            }
          }
        })
      });
      const tombRes = await syncService.getStoreAuthStateFromFirestoreREST('SHOP_TOMB_AUTH_01');
      assert.strictEqual(tombRes.success, true);
      assert.strictEqual(tombRes.staff.some(s => String(s.id) === '77'), false, 'Deleted staff 77 must be stripped');

      // 3) Active _quotaFallbackActive cache overlays stale Firestore 200
      await syncService.saveStoreStateToPersistentCache('SHOP_QF_AUTH_01', {
        storeCode: 'SHOP_QF_AUTH_01',
        profile: { name: 'QF Cafe' },
        staff: [{ id: 1, name: 'Owner', role: 'Admin', status: 'Active', pin: '4321' }],
        deletedStaffIds: ['55'],
        updatedAt: new Date(Date.now() + 5000).toISOString(),
        _quotaFallbackActive: true,
        _hasFullSnapshot: true
      });
      global.fetch = async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          fields: {
            storeCode: { stringValue: 'SHOP_QF_AUTH_01' },
            updatedAt: { stringValue: new Date(Date.now() - 60000).toISOString() },
            profile: { mapValue: { fields: { name: { stringValue: 'QF Cafe' } } } },
            staff: {
              arrayValue: {
                values: [
                  { mapValue: { fields: { id: { integerValue: '55' }, name: { stringValue: 'RevokedPre429' }, role: { stringValue: 'Cashier' }, status: { stringValue: 'Active' }, pin: { stringValue: '9999' } } } }
                ]
              }
            }
          }
        })
      });
      const qfRes = await syncService.getStoreAuthStateFromFirestoreREST('SHOP_QF_AUTH_01');
      assert.strictEqual(qfRes.success, true);
      assert.strictEqual(qfRes.staff.some(s => String(s.id) === '55'), false, 'Pre-429 revoked staff 55 must be overridden by _quotaFallbackActive cache');
    } finally {
      global.fetch = origFetch;
    }
  });

  await runTest('R-02: activateStaffProfileSession and loginAsAdmin clear _isDefaultBootStaffFallback', async () => {
    const cloudSyncSrc = fs.readFileSync(path.join(ROOT, 'js', 'cloud-sync.js'), 'utf8');
    const staffSrc = fs.readFileSync(path.join(ROOT, 'js', 'staff.js'), 'utf8');
    assert.ok(cloudSyncSrc.includes('window._isDefaultBootStaffFallback = false'), 'activateStaffProfileSession must reset _isDefaultBootStaffFallback');
    const loginAdminBlock = staffSrc.slice(staffSrc.indexOf('async function loginAsAdmin()'), staffSrc.indexOf('async function loginAsAdmin()') + 1200);
    assert.ok(loginAdminBlock.includes('window._isDefaultBootStaffFallback = false'), 'loginAsAdmin must reset _isDefaultBootStaffFallback');
  });

  console.log(`\nResults: ${passed} passed, ${failed} failed\n`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
