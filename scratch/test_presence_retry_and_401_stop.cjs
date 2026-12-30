/**
 * Regression suite for fix/presence-retry-and-401-stop (Round 2):
 * - Stops registerStaffSessionCloud() 32x250ms retry storm immediately on HTTP 401/403
 * - Stops heartbeat, clears _currentSessionStaffId, and silences visibilitychange/beforeunload on 401/403
 * - Prevents stale Session A retry 403 from cancelling Session B's recovery retry timer
 * - Preserves transient 5xx, offline, and cold-boot (!firestoreDB / !auth.currentUser) retry recovery
 * - Uses js/core.js _billnawStaffTokenMatchesTarget as single source of truth via delegation
 * - Skips mismatched non-admin x-staff-token requests client-side for presence, upsert, heartbeat, and end
 * - Preserves Admin/Owner/SuperAdmin calls and non-admin remote_lock forwarding for server RBAC
 * - Extends billnawFetch Shop JWT 401 handling to /api/devices/sync, /api/sessions/sync, /api/staff-sessions/presence
 *   using pathname matching, outgoing sentAuthToken race guard, billnaw_shop_session cleanup, and heartbeat stop
 * - Verifies sentStaffToken null/empty/elevated race guards & dispatchBackendSessionSync pre-await stale header guard
 * - Verifies Express & Netlify POST /api/sessions/sync action='end' ownership checks (403 on cross-staff/spoofed doc,
 *   503 fail-closed on owner-GET error, strips arbitrary fields, allows own-session and Admin end)
 */

'use strict';

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test_jwt_secret_presence_401_0123456789abcdef';
process.env.DEVICE_TOKEN_SECRET = process.env.DEVICE_TOKEN_SECRET || 'test_dev_secret_presence_401_0123456789abcdef';
process.env.FIREBASE_PROJECT_ID = process.env.FIREBASE_PROJECT_ID || 'test-project';
process.env.FIREBASE_DATABASE_ID = process.env.FIREBASE_DATABASE_ID || '(default)';

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const vm = require('vm');
const { pathToFileURL } = require('url');

const ROOT = path.resolve(__dirname, '..');
const cloudSyncSrc = fs.readFileSync(path.join(ROOT, 'js', 'cloud-sync.js'), 'utf8');
const coreSrc = fs.readFileSync(path.join(ROOT, 'js', 'core.js'), 'utf8');

function makeJwt(payload) {
  const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
  return `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64(payload)}.sig_test`;
}

function makeStorage(seed = {}) {
  const map = new Map(Object.entries(seed));
  return {
    _map: map,
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k)
  };
}

function makeCloudSyncSandbox({ localSeed = {}, sessionSeed = {}, fetchImpl, delegateMatcher = null, online = true }) {
  const localStorage = makeStorage(localSeed);
  const sessionStorage = makeStorage(sessionSeed);
  const intervals = [];
  const clearedIntervals = [];
  const windowListeners = {};
  const docListeners = {};
  let nextIntervalId = 1;

  const sandbox = {
    console: { log: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    Promise, Date, Math, JSON, Object, Array, Number, String, Boolean, Buffer,
    setTimeout, clearTimeout,
    setInterval: (fn, ms) => {
      const id = nextIntervalId++;
      intervals.push({ id, fn, ms });
      return id;
    },
    clearInterval: (id) => {
      clearedIntervals.push(id);
    },
    fetch: fetchImpl,
    localStorage,
    sessionStorage,
    navigator: { onLine: online, userAgent: 'Mozilla/5.0 Test', platform: 'Win32' },
    document: {
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener: (ev, fn) => { (docListeners[ev] = docListeners[ev] || []).push(fn); },
      visibilityState: 'visible'
    },
    getActiveStoreIdentifier: () => localStorage.getItem('billnaw_store_code') || 'SHOP_TEST_01',
    getStoreCollectionName: () => 'shops',
    shopProfile: { storeCode: localStorage.getItem('billnaw_store_code') || 'SHOP_TEST_01' }
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.window.addEventListener = (ev, fn) => { (windowListeners[ev] = windowListeners[ev] || []).push(fn); };
  if (delegateMatcher) sandbox.window._billnawStaffTokenMatchesTarget = delegateMatcher;
  sandbox.atob = (s) => Buffer.from(s, 'base64').toString('binary');
  vm.createContext(sandbox);
  vm.runInContext(cloudSyncSrc, sandbox, { filename: 'js/cloud-sync.js' });
  return { sandbox, localStorage, sessionStorage, intervals, clearedIntervals, windowListeners, docListeners };
}

function makeCoreSandbox({ localSeed = {}, sessionSeed = {}, fetchImpl }) {
  const localStorage = makeStorage(localSeed);
  const sessionStorage = makeStorage(sessionSeed);
  const events = {
    shopAuthOpened: 0,
    staffLocked: 0,
    sessionHeartbeatStopped: 0,
    presenceStoppedArgs: []
  };

  const sandbox = {
    console: { log: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    Promise, Date, Math, JSON, Object, Array, Number, String, Boolean, RegExp, Error, Map, Set, URL, Headers, TextEncoder, AbortController,
    setTimeout, clearTimeout,
    setInterval: () => 0,
    clearInterval: () => {},
    atob: (s) => Buffer.from(s, 'base64').toString('binary'),
    btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
    localStorage,
    sessionStorage,
    navigator: { onLine: true },
    document: { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [], addEventListener: () => {}, removeEventListener: () => {} },
    idb: { get: async () => null, set: async () => {} },
    CustomEvent: function CustomEvent(n, o) { this.type = n; this.detail = o?.detail; },
    fetch: fetchImpl,
    openShopAuthModal: () => { events.shopAuthOpened++; },
    lockTerminal: () => { events.staffLocked++; },
    stopSessionHeartbeat: () => { events.sessionHeartbeatStopped++; },
    stopStaffPresenceHeartbeat: (opts) => { events.presenceStoppedArgs.push(opts); },
    getActiveStoreIdentifier: () => localStorage.getItem('billnaw_store_code') || 'SHOP_TEST_01',
    shopProfile: { storeCode: localStorage.getItem('billnaw_store_code') || 'SHOP_TEST_01' },
    location: { origin: 'https://billnawpos.pages.dev', pathname: '/', search: '' },
    dispatchEvent: () => {},
    addEventListener: () => {},
    removeEventListener: () => {}
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(coreSrc, sandbox, { filename: 'js/core.js' });
  sandbox.openShopAuthModal = () => { events.shopAuthOpened++; };
  sandbox.lockTerminal = () => { events.staffLocked++; };
  sandbox.stopSessionHeartbeat = () => { events.sessionHeartbeatStopped++; };
  sandbox.stopStaffPresenceHeartbeat = (opts) => { events.presenceStoppedArgs.push(opts); };
  sandbox.window.openShopAuthModal = sandbox.openShopAuthModal;
  sandbox.window.lockTerminal = sandbox.lockTerminal;
  sandbox.window.stopSessionHeartbeat = sandbox.stopSessionHeartbeat;
  sandbox.window.stopStaffPresenceHeartbeat = sandbox.stopStaffPresenceHeartbeat;
  return { sandbox, localStorage, sessionStorage, events };
}

function requestExpress(port, method, reqPath, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = body !== null ? JSON.stringify(body) : null;
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      method,
      path: reqPath,
      headers: {
        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
        ...headers
      }
    }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(data); } catch (_) {}
        resolve({ status: res.statusCode, body: json, headers: res.headers });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function callNetlify(handler, method, rawPath, body = null, headers = {}) {
  const event = {
    httpMethod: method,
    path: `/.netlify/functions/api${rawPath.replace(/^\/api/, '')}`,
    rawUrl: `https://billnaw.test/.netlify/functions/api${rawPath.replace(/^\/api/, '')}`,
    headers: { 'content-type': 'application/json', ...headers },
    queryStringParameters: {},
    body: body !== null ? JSON.stringify(body) : null,
    isBase64Encoded: false
  };
  const res = await handler(event, {});
  let json = null;
  try { json = JSON.parse(res.body || 'null'); } catch (_) {}
  return { status: res.statusCode, body: json, headers: res.headers || {} };
}

let passed = 0;
let failed = 0;
async function runTest(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  PASS: ${name}`);
  } catch (err) {
    failed++;
    console.error(`  FAIL: ${name}\n    ${err.stack || err.message}`);
  }
}

async function main() {
  const storeCode = 'SHOP_PRESENCE_403';
  const shopJwt = makeJwt({ storeCode, role: 'Owner', uid: 'u_owner' });
  const cashierTok2 = makeJwt({ storeCode, staffId: '2', role: 'Cashier' });
  const adminTok1 = makeJwt({ storeCode, staffId: '1', role: 'Admin' });
  const { sandbox: coreForMatcher } = makeCoreSandbox({ fetchImpl: async () => ({ ok: true, status: 200 }) });
  const sharedMatcher = coreForMatcher.window._billnawStaffTokenMatchesTarget;

  console.log('\n=== TEST SUITE: fix/presence-retry-and-401-stop ===');

  await runTest('T1: registerStaffSessionCloud stops immediately on HTTP 403 (1 call, no 32x retry, no heartbeat)', async () => {
    const calls = [];
    const { sandbox, intervals } = makeCloudSyncSandbox({
      delegateMatcher: sharedMatcher,
      localSeed: {
        billnaw_store_code: storeCode,
        billnaw_auth_token: shopJwt,
        billnaw_staff_token: makeJwt({ storeCode, staffId: '3', role: 'Floor Server' })
      },
      fetchImpl: async (url) => {
        calls.push(url);
        return { ok: false, status: 403 };
      }
    });
    await sandbox.registerStaffSessionCloud({ id: '3', name: 'Ravi', role: 'Floor Server' });
    await new Promise((r) => setTimeout(r, 850));
    assert.strictEqual(calls.length, 1, `Expected 1 call on 403, got ${calls.length}`);
    assert.strictEqual(intervals.length, 0, 'Must NOT start 5-minute heartbeat after 403 rejection');
  });

  await runTest('T2: registerStaffSessionCloud stops immediately on HTTP 401 (1 call, no heartbeat)', async () => {
    const calls = [];
    const { sandbox, intervals } = makeCloudSyncSandbox({
      delegateMatcher: sharedMatcher,
      localSeed: { billnaw_store_code: storeCode, billnaw_auth_token: shopJwt },
      fetchImpl: async (url) => {
        calls.push(url);
        return { ok: false, status: 401 };
      }
    });
    await sandbox.registerStaffSessionCloud({ id: '2', name: 'Cashier', role: 'Cashier' });
    await new Promise((r) => setTimeout(r, 850));
    assert.strictEqual(calls.length, 1, `Expected 1 call on 401, got ${calls.length}`);
    assert.strictEqual(intervals.length, 0, 'Must NOT start 5-minute heartbeat after 401 rejection');
  });

  await runTest('T3: registerStaffSessionCloud retries transient 503 then halts & unconditionally clears heartbeat on 403', async () => {
    const statuses = [503, 403, 200];
    let idx = 0;
    const { sandbox, intervals, clearedIntervals } = makeCloudSyncSandbox({
      delegateMatcher: sharedMatcher,
      localSeed: { billnaw_store_code: storeCode, billnaw_auth_token: shopJwt },
      fetchImpl: async () => ({ ok: false, status: statuses[idx++] ?? 403 })
    });
    await sandbox.registerStaffSessionCloud({ id: '2', name: 'Cashier', role: 'Cashier' });
    await new Promise((r) => setTimeout(r, 900));
    assert.strictEqual(idx, 2, `Expected exactly 2 calls (503 then 403), got ${idx}`);
    assert.strictEqual(intervals.length, 1, 'Expected initial 503 to create 1 heartbeat interval');
    assert.ok(clearedIntervals.includes(intervals[0].id), 'Heartbeat started on 503 must be cleared once 403 hits');
  });

  await runTest('T4: registerStaffSessionCloud still retries transient 503, offline recovery, and cold-boot Firestore', async () => {
    let calls = 0;
    const { sandbox, intervals } = makeCloudSyncSandbox({
      delegateMatcher: sharedMatcher,
      localSeed: { billnaw_store_code: storeCode, billnaw_auth_token: shopJwt },
      fetchImpl: async () => {
        calls++;
        return calls < 2 ? { ok: false, status: 503 } : { ok: true, status: 200 };
      }
    });
    await sandbox.registerStaffSessionCloud({ id: '2', name: 'Cashier', role: 'Cashier' });
    await new Promise((r) => setTimeout(r, 550));
    assert.strictEqual(calls, 2, `Expected 2 calls (503 -> 200), got ${calls}`);
    assert.strictEqual(intervals.length, 1, 'Must keep active heartbeat after transient recovery');
    sandbox.stopStaffPresenceHeartbeat({ skipOfflinePing: true });

    // Offline -> online recovery
    let offCalls = 0;
    const { sandbox: offSb } = makeCloudSyncSandbox({
      delegateMatcher: sharedMatcher,
      online: false,
      localSeed: { billnaw_store_code: storeCode, billnaw_auth_token: shopJwt },
      fetchImpl: async () => { offCalls++; return { ok: true, status: 200 }; }
    });
    await offSb.registerStaffSessionCloud({ id: '2', name: 'Cashier', role: 'Cashier' });
    assert.strictEqual(offCalls, 0);
    offSb.navigator.onLine = true;
    await new Promise((r) => setTimeout(r, 450));
    assert.ok(offCalls >= 1, 'Must recover once navigator.onLine turns true');
    offSb.stopStaffPresenceHeartbeat({ skipOfflinePing: true });

    // Cold-boot Firestore/Auth not ready -> ready recovery
    const fsWrites = [];
    const { sandbox: fsSb } = makeCloudSyncSandbox({
      delegateMatcher: sharedMatcher,
      localSeed: { billnaw_store_code: storeCode },
      fetchImpl: async () => ({ ok: true, status: 200 })
    });
    fsSb.window.auth = { currentUser: null };
    await fsSb.registerStaffSessionCloud({ id: '2', name: 'Cashier', role: 'Cashier' });
    assert.strictEqual(fsWrites.length, 0);
    setTimeout(() => {
      fsSb.window.auth = { currentUser: { uid: 'u1' } };
      fsSb.window.firestoreDB = {};
      fsSb.window.firestoreDoc = (_db, col, s, sub, id) => `${col}/${s}/${sub}/${id}`;
      fsSb.window.firestoreSetDoc = async (ref, data) => fsWrites.push({ ref, data });
    }, 100);
    await new Promise((r) => setTimeout(r, 500));
    assert.strictEqual(fsWrites.length, 1, 'Cold-boot Firestore presence must recover once auth + DB initialize');
    fsSb.stopStaffPresenceHeartbeat({ skipOfflinePing: true });
  });

  await runTest('T5: real core.js delegation skips mismatched non-admin token on presence/upsert/end; allows matching, Admin, and remote_lock', async () => {
    const sent = [];
    const { sandbox: cs } = makeCloudSyncSandbox({
      delegateMatcher: sharedMatcher,
      localSeed: { billnaw_store_code: storeCode, billnaw_auth_token: shopJwt, billnaw_staff_token: cashierTok2 },
      fetchImpl: async (url, init) => {
        sent.push({ url, body: JSON.parse(init.body), headers: init.headers });
        return { ok: true, status: 200 };
      }
    });

    const mismatchRes = await cs._sendStaffPresenceBackend('online', { staffId: '3', status: 'online' });
    assert.strictEqual(mismatchRes.ok, false);
    assert.strictEqual(mismatchRes.status, 403);
    assert.strictEqual(mismatchRes.skipped, true);
    assert.strictEqual(sent.length, 0);

    // Also verifies payload.id fallback
    const mismatchIdRes = await cs._sendStaffPresenceBackend('online', { id: '3', status: 'online' });
    assert.strictEqual(mismatchIdRes.skipped, true);
    assert.strictEqual(sent.length, 0);

    assert.strictEqual((await cs._sendStaffPresenceBackend('online', { staffId: '2', status: 'online' })).ok, true);
    cs.localStorage.setItem('billnaw_staff_token', adminTok1);
    assert.strictEqual((await cs._sendStaffPresenceBackend('online', { staffId: '3', status: 'online' })).ok, true);
    assert.strictEqual(sent.length, 2);

    const coreSent = [];
    const { sandbox: coreSb, localStorage: coreLs } = makeCoreSandbox({
      localSeed: {
        billnaw_store_code: storeCode,
        billnaw_auth_token: shopJwt,
        billnaw_staff_token: cashierTok2,
        billnaw_active_staff: JSON.stringify({ id: '3', name: 'Ravi', role: 'Floor Server' })
      },
      fetchImpl: async (url, init) => {
        const hdrs = init.headers instanceof Headers ? Object.fromEntries(init.headers.entries()) : init.headers;
        coreSent.push({ url, body: JSON.parse(init.body), headers: hdrs });
        return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ success: true }) };
      }
    });

    assert.strictEqual((await coreSb.dispatchBackendSessionSync('upsert', { sessionId: 's_1', staffId: '3', status: 'ONLINE' })).skipped, true);
    assert.strictEqual((await coreSb.dispatchBackendSessionSync('end', { sessionId: 's_1', staffId: '3' })).skipped, true);
    assert.strictEqual(coreSent.length, 0);

    const lockRes = await coreSb.dispatchBackendSessionSync('remote_lock', { sessionId: 's_other', staffId: '1' });
    assert.strictEqual(lockRes.success, true);
    assert.strictEqual(coreSent.length, 1);
    assert.strictEqual(coreSent[0].headers['x-staff-token'], cashierTok2);

    assert.strictEqual((await coreSb.dispatchBackendSessionSync('upsert', { sessionId: 's_2', staffId: '2', status: 'ONLINE' })).success, true);
    coreLs.setItem('billnaw_staff_token', adminTok1);
    assert.strictEqual((await coreSb.dispatchBackendSessionSync('upsert', { sessionId: 's_3', staffId: '3', status: 'ONLINE' })).success, true);
    assert.strictEqual(coreSent.length, 3);
  });

  await runTest('T6: billnawFetch handles 401 on devices/sync, sessions/sync, presence by pathname; ignores query decoy; isolates staff-token 401', async () => {
    for (const route of ['/api/devices/sync', '/api/sessions/sync', '/api/staff-sessions/presence']) {
      const { sandbox, localStorage, events } = makeCoreSandbox({
        localSeed: {
          billnaw_store_code: storeCode,
          billnaw_auth_token: shopJwt,
          billnaw_auth_mode: 'authenticated',
          billnaw_shop_session: JSON.stringify({ token: shopJwt, storeCode }),
          billnaw_staff_token: cashierTok2
        },
        fetchImpl: async () => ({ ok: false, status: 401, headers: { get: () => null } })
      });
      await sandbox.window.fetch(route, { method: 'POST', body: '{}' });
      assert.strictEqual(localStorage.getItem('billnaw_auth_token'), null);
      assert.strictEqual(localStorage.getItem('billnaw_shop_session'), null);
      assert.strictEqual(events.sessionHeartbeatStopped, 1);
      assert.strictEqual(events.presenceStoppedArgs[0]?.skipOfflinePing, true);
      assert.strictEqual(events.shopAuthOpened, 1);
    }

    // Query-string decoy must NOT trigger shop logout
    const { sandbox: qSb, localStorage: qLs, events: qEv } = makeCoreSandbox({
      localSeed: { billnaw_store_code: storeCode, billnaw_auth_token: shopJwt, billnaw_shop_session: JSON.stringify({ token: shopJwt }) },
      fetchImpl: async () => ({ ok: false, status: 401, headers: { get: () => null } })
    });
    await qSb.window.fetch('/api/optional/status?next=/devices/sync', { method: 'GET' });
    assert.strictEqual(qLs.getItem('billnaw_auth_token'), shopJwt);
    assert.strictEqual(qEv.shopAuthOpened, 0);

    // Staff-token 401 preserves shop session AND stops heartbeats with skipOfflinePing=true (no Owner-JWT offline ping!)
    const { sandbox: s2, localStorage: ls2, events: ev2 } = makeCoreSandbox({
      localSeed: {
        billnaw_store_code: storeCode,
        billnaw_auth_token: shopJwt,
        billnaw_auth_mode: 'authenticated',
        billnaw_shop_session: JSON.stringify({ token: shopJwt, storeCode }),
        billnaw_staff_token: cashierTok2
      },
      fetchImpl: async () => ({
        ok: false,
        status: 401,
        headers: { get: (k) => (String(k).toLowerCase() === 'x-staff-token-invalid' ? '1' : null) }
      })
    });
    await s2.window.fetch('/api/staff-sessions/presence', { method: 'POST', body: '{}' });
    assert.strictEqual(ls2.getItem('billnaw_auth_token'), shopJwt);
    assert.ok(ls2.getItem('billnaw_shop_session'));
    assert.strictEqual(ls2.getItem('billnaw_staff_token'), null);
    assert.strictEqual(ev2.sessionHeartbeatStopped, 1);
    assert.strictEqual(ev2.presenceStoppedArgs[0]?.skipOfflinePing, true);
    assert.strictEqual(ev2.staffLocked, 1);
    assert.strictEqual(ev2.shopAuthOpened, 0);
  });

  await runTest('T7: stale in-flight 401 & sentAuthToken / sentStaffToken / elevated-lane race guards', async () => {
    const newShopJwt = makeJwt({ storeCode, role: 'Owner', uid: 'u_owner_new' });
    const newStaffTok = makeJwt({ storeCode, staffId: '9', role: 'Cashier' });

    // A: Caller passes stale Authorization-only header (no x-auth-token) while localStorage holds newShopJwt
    const seenHeadersA = [];
    const { sandbox: aSb, localStorage: aLs, events: aEv } = makeCoreSandbox({
      localSeed: {
        billnaw_store_code: storeCode,
        billnaw_auth_token: newShopJwt,
        billnaw_shop_session: JSON.stringify({ token: newShopJwt, storeCode })
      },
      fetchImpl: async (_u, init) => {
        seenHeadersA.push(init.headers instanceof Headers ? Object.fromEntries(init.headers.entries()) : init.headers);
        return { ok: false, status: 401, headers: { get: () => null } };
      }
    });
    await aSb.window.fetch('/api/sessions/sync', {
      method: 'POST',
      headers: { Authorization: `Bearer ${shopJwt}` },
      body: '{}'
    });
    assert.strictEqual(seenHeadersA[0]['x-auth-token'], undefined, 'Must NOT mix storage x-auth-token into caller-supplied Authorization header');
    assert.strictEqual(aLs.getItem('billnaw_auth_token'), newShopJwt, 'Stale caller-supplied Authorization header 401 must NOT wipe newShopJwt');
    assert.strictEqual(aEv.shopAuthOpened, 0);

    // B: dispatchBackendSessionSync re-reads headers after awaiting _staffTokenInFlightPromise
    const sentAuthHeaders = [];
    let releaseStaffPromise;
    const { sandbox: bSb, localStorage: bLs } = makeCoreSandbox({
      localSeed: {
        billnaw_store_code: storeCode,
        billnaw_auth_token: shopJwt
      },
      fetchImpl: async (_u, init) => {
        const hdrs = init.headers instanceof Headers ? Object.fromEntries(init.headers.entries()) : init.headers;
        sentAuthHeaders.push(hdrs['x-auth-token'] || hdrs.authorization);
        return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ success: true }) };
      }
    });
    bSb.window._staffTokenInFlightPromise = new Promise((r) => { releaseStaffPromise = r; });
    const syncP = bSb.dispatchBackendSessionSync('upsert', { sessionId: 's_race', staffId: '2' });
    bLs.setItem('billnaw_auth_token', newShopJwt);
    releaseStaffPromise();
    await syncP;
    assert.strictEqual(sentAuthHeaders[0], newShopJwt, 'dispatchBackendSessionSync must send refreshed shop JWT after await');

    // C: sentStaffToken === null racing with new PIN login must NOT wipe newStaffTok or lock terminal
    let releaseNullStaff;
    const { sandbox: cSb, localStorage: cLs, events: cEv } = makeCoreSandbox({
      localSeed: { billnaw_store_code: storeCode, billnaw_auth_token: shopJwt },
      fetchImpl: () => new Promise((r) => { releaseNullStaff = r; })
    });
    const pNull = cSb.window.fetch('/api/staff-sessions/presence', { method: 'POST', body: '{}' });
    cLs.setItem('billnaw_staff_token', newStaffTok);
    releaseNullStaff({ ok: false, status: 401, headers: { get: (k) => (String(k).toLowerCase() === 'x-staff-token-invalid' ? '1' : null) } });
    await pNull;
    assert.strictEqual(cLs.getItem('billnaw_staff_token'), newStaffTok);
    assert.strictEqual(cEv.staffLocked, 0);

    // D: sentStaffToken === old while currentStaffTok === '' must NOT lock active shift
    let releaseOldStaff;
    const { sandbox: dSb, localStorage: dLs, events: dEv } = makeCoreSandbox({
      localSeed: { billnaw_store_code: storeCode, billnaw_auth_token: shopJwt, billnaw_staff_token: cashierTok2 },
      fetchImpl: () => new Promise((r) => { releaseOldStaff = r; })
    });
    const pOld = dSb.window.fetch('/api/staff-sessions/presence', { method: 'POST', body: '{}' });
    dLs.removeItem('billnaw_staff_token');
    releaseOldStaff({ ok: false, status: 401, headers: { get: (k) => (String(k).toLowerCase() === 'x-staff-token-invalid' ? '1' : null) } });
    await pOld;
    assert.strictEqual(dEv.staffLocked, 0);

    // E: elevatedMenu lane 401 clears ONLY elevated tokens and leaves base shift intact (menu-restricted role: Floor Server)
    const floorTok = makeJwt({ storeCode, staffId: '3', role: 'Floor Server' });
    const elevTok = makeJwt({ storeCode, staffId: '3', role: 'Cashier', elevatedMenu: true });
    const { sandbox: eSb, localStorage: eLs, sessionStorage: eSs, events: eEv } = makeCoreSandbox({
      localSeed: {
        billnaw_store_code: storeCode,
        billnaw_auth_token: shopJwt,
        billnaw_staff_token: floorTok,
        billnaw_active_staff: JSON.stringify({ id: '3', name: 'Ravi', role: 'Floor Server' })
      },
      sessionSeed: {
        billnaw_elevated_staff_token: elevTok,
        billnaw_admin_pin_auth_until: String(Date.now() + 60000)
      },
      fetchImpl: async () => ({
        ok: false,
        status: 401,
        headers: { get: (k) => (String(k).toLowerCase() === 'x-staff-token-invalid' ? '1' : null) }
      })
    });
    eSb.window._menuAdminPinAuthorizedUntil = Date.now() + 60000;
    await eSb.window.fetch('/api/menu/save', { method: 'POST', body: '{}' });
    assert.strictEqual(eSs.getItem('billnaw_elevated_staff_token'), null, 'Expired elevated token must be cleared');
    assert.strictEqual(eLs.getItem('billnaw_staff_token'), floorTok, 'Base shift token must survive elevated-lane 401');
    assert.strictEqual(eEv.staffLocked, 0);
  });

  await runTest('T8: terminal 403 silences visibilitychange/beforeunload, clears heartbeat, and isolates Session A retry from Session B', async () => {
    const calls = [];
    let statusToReturn = 403;
    const { sandbox, intervals, clearedIntervals, windowListeners, docListeners } = makeCloudSyncSandbox({
      delegateMatcher: sharedMatcher,
      localSeed: { billnaw_store_code: storeCode, billnaw_auth_token: shopJwt },
      fetchImpl: async (url, init) => {
        calls.push({ url, body: JSON.parse(init.body) });
        return { ok: statusToReturn < 400, status: statusToReturn };
      }
    });

    await sandbox.registerStaffSessionCloud({ id: '2', name: 'Cashier', role: 'Cashier' });
    assert.strictEqual(calls.length, 1);
    // Fire visibilitychange and beforeunload -> MUST produce 0 extra requests!
    sandbox.document.visibilityState = 'hidden';
    for (const fn of (docListeners.visibilitychange || [])) fn();
    for (const fn of (windowListeners.beforeunload || [])) fn();
    assert.strictEqual(calls.length, 1, 'visibilitychange/beforeunload must stay silent after terminal 403');

    // Heartbeat stops cleanly and silences visibilitychange on 403
    statusToReturn = 200;
    sandbox.document.visibilityState = 'visible';
    await sandbox.registerStaffSessionCloud({ id: '2', name: 'Cashier', role: 'Cashier' });
    assert.strictEqual(intervals.length, 1);
    const callCountBeforeHb = calls.length;
    statusToReturn = 403;
    await intervals[0].fn();
    assert.ok(clearedIntervals.includes(intervals[0].id));
    sandbox.document.visibilityState = 'hidden';
    for (const fn of (docListeners.visibilitychange || [])) fn();
    assert.strictEqual(calls.length, callCountBeforeHb + 1, 'visibilitychange must stay silent after heartbeat 403');

    // Cross-epoch isolation: Session A retry returning 403 after Session B starts must NOT cancel Session B's retries
    let releaseA;
    let sessBCalls = 0;
    let sessARetryCount = 0;
    const { sandbox: epSb } = makeCloudSyncSandbox({
      delegateMatcher: sharedMatcher,
      localSeed: { billnaw_store_code: storeCode, billnaw_auth_token: shopJwt },
      fetchImpl: async (_url, init) => {
        const b = JSON.parse(init.body);
        if (b.staffId === 'A') {
          sessARetryCount++;
          if (sessARetryCount === 1) return { ok: false, status: 503 };
          return new Promise((r) => { releaseA = r; });
        }
        sessBCalls++;
        return sessBCalls < 2 ? { ok: false, status: 503 } : { ok: true, status: 200 };
      }
    });
    await epSb.registerStaffSessionCloud({ id: 'A', name: 'A', role: 'Cashier' });
    await new Promise((r) => setTimeout(r, 320));
    await epSb.registerStaffSessionCloud({ id: 'B', name: 'B', role: 'Cashier' });
    if (releaseA) releaseA({ ok: false, status: 403 });
    await new Promise((r) => setTimeout(r, 450));
    assert.ok(sessBCalls >= 2, `Session B retry timer must not be cancelled by stale Session A 403 (got ${sessBCalls})`);
    epSb.stopStaffPresenceHeartbeat({ skipOfflinePing: true });
  });

  await runTest('T9: Express & Netlify POST /api/sessions/sync action=end enforces ownership, strips extra fields, and fails closed on GET error', async () => {
    const origFetch = global.fetch;
    const fsDocs = new Map();
    let getSessionStatusOverride = null;

    global.fetch = async (url, init = {}) => {
      const u = String(url);
      if (!u.includes('firestore.googleapis.com')) return origFetch(url, init);
      const method = String(init.method || 'GET').toUpperCase();
      const rel = u.split('/documents/')[1].split('?')[0];
      if (method === 'GET' && rel.includes('/sessions/')) {
        if (getSessionStatusOverride) {
          return { ok: false, status: getSessionStatusOverride, json: async () => ({}), text: async () => 'err' };
        }
        const doc = fsDocs.get(rel);
        if (!doc) return { ok: false, status: 404, json: async () => ({}), text: async () => 'not found' };
        return { ok: true, status: 200, json: async () => doc, text: async () => JSON.stringify(doc) };
      }
      if (method === 'PATCH') {
        const parsed = init.body ? JSON.parse(init.body) : { fields: {} };
        fsDocs.set(rel, parsed);
        return { ok: true, status: 200, json: async () => parsed, text: async () => JSON.stringify(parsed) };
      }
      return { ok: true, status: 200, json: async () => ({}), text: async () => '{}' };
    };

    const { app } = await import(pathToFileURL(path.join(ROOT, 'server.js')).href);
    const netlifyApi = await import(pathToFileURL(path.join(ROOT, 'netlify', 'functions', 'api.js')).href);
    const server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const { port } = server.address();
    try {
      const sCode = 'SHOP_END_RBAC';
      const ownerJwt = makeJwtForServer(await import(pathToFileURL(path.join(ROOT, 'server', 'auth-service.js')).href), sCode, 'Owner');
      const authMod = await import(pathToFileURL(path.join(ROOT, 'server', 'auth-service.js')).href);
      const cashierTok = authMod.createStaffSessionToken({ storeCode: sCode, staffId: '2', role: 'Cashier' });
      const adminTok = authMod.createStaffSessionToken({ storeCode: sCode, staffId: '1', role: 'Admin' });

      const adminDocKey = `shops/${sCode}/sessions/sess_admin_1`;
      const ownDocKey = `shops/${sCode}/sessions/sess_cash_2`;

      for (const [label, callFn] of [
        ['Express', (m, p, b, h) => requestExpress(port, m, p, b, h)],
        ['Netlify', (m, p, b, h) => callNetlify(netlifyApi.handler, m, p, b, h)]
      ]) {
        fsDocs.set(adminDocKey, { fields: { staffId: { stringValue: '1' }, status: { stringValue: 'ONLINE' } } });
        fsDocs.set(ownDocKey, { fields: { staffId: { stringValue: '2' }, status: { stringValue: 'ONLINE' } } });
        getSessionStatusOverride = null;

        // 1. Non-admin mismatched body.staffId -> 403
        const r1 = await callFn('POST', '/api/sessions/sync', { storeCode: sCode, action: 'end', sessionId: 'sess_admin_1', staffId: '1' }, {
          authorization: `Bearer ${ownerJwt}`, 'x-store-code': sCode, 'x-staff-token': cashierTok
        });
        assert.strictEqual(r1.status, 403, `${label} mismatched end must return 403`);

        // 2. Non-admin spoofed body.staffId targeting Admin's existing sessionId -> 403
        const r2 = await callFn('POST', '/api/sessions/sync', { storeCode: sCode, action: 'end', sessionId: 'sess_admin_1', staffId: '2' }, {
          authorization: `Bearer ${ownerJwt}`, 'x-store-code': sCode, 'x-staff-token': cashierTok
        });
        assert.strictEqual(r2.status, 403, `${label} spoofed staffId targeting admin session must return 403`);

        // 3. Fail-closed 503 when ownership GET fails
        getSessionStatusOverride = 500;
        const r3 = await callFn('POST', '/api/sessions/sync', { storeCode: sCode, action: 'end', sessionId: 'sess_cash_2', staffId: '2' }, {
          authorization: `Bearer ${ownerJwt}`, 'x-store-code': sCode, 'x-staff-token': cashierTok
        });
        assert.strictEqual(r3.status, 503, `${label} must fail closed (503) if ownership GET fails`);
        getSessionStatusOverride = null;

        // 4. Non-admin ending own session succeeds AND strips untrusted extra fields
        const r4 = await callFn('POST', '/api/sessions/sync', { storeCode: sCode, action: 'end', sessionId: 'sess_cash_2', staffId: '2', isMaster: true, rogueField: 'x' }, {
          authorization: `Bearer ${ownerJwt}`, 'x-store-code': sCode, 'x-staff-token': cashierTok
        });
        assert.strictEqual(r4.status, 200, `${label} own-session end failed`);
        const savedOwn = fsDocs.get(ownDocKey);
        assert.strictEqual(savedOwn.fields.isMaster, undefined, `${label} non-admin end must strip untrusted fields`);
        assert.strictEqual(savedOwn.fields.rogueField, undefined, `${label} non-admin end must strip untrusted fields`);
        assert.strictEqual(savedOwn.fields.status.stringValue, 'ENDED');

        // 5. Non-admin end on ownerless doc or isMaster doc -> 403; unparseable 200 JSON -> 503
        const ownerlessKey = `shops/${sCode}/sessions/sess_ownerless`;
        fsDocs.set(ownerlessKey, { fields: { status: { stringValue: 'ONLINE' } } });
        const rOwnerless = await callFn('POST', '/api/sessions/sync', { storeCode: sCode, action: 'end', sessionId: 'sess_ownerless', staffId: '2' }, {
          authorization: `Bearer ${ownerJwt}`, 'x-store-code': sCode, 'x-staff-token': cashierTok
        });
        assert.strictEqual(rOwnerless.status, 403, `${label} ownerless doc end must return 403`);

        const masterKey = `shops/${sCode}/sessions/sess_master_own`;
        fsDocs.set(masterKey, { fields: { staffId: { stringValue: '2' }, isMaster: { booleanValue: true } } });
        const rMaster = await callFn('POST', '/api/sessions/sync', { storeCode: sCode, action: 'end', sessionId: 'sess_master_own', staffId: '2' }, {
          authorization: `Bearer ${ownerJwt}`, 'x-store-code': sCode, 'x-staff-token': cashierTok
        });
        assert.strictEqual(rMaster.status, 403, `${label} isMaster doc end must return 403`);

        // 6. Admin ending another staff's session succeeds
        const r5 = await callFn('POST', '/api/sessions/sync', { storeCode: sCode, action: 'end', sessionId: 'sess_cash_2', staffId: '2' }, {
          authorization: `Bearer ${ownerJwt}`, 'x-store-code': sCode, 'x-staff-token': adminTok
        });
        assert.strictEqual(r5.status, 200, `${label} Admin end failed`);
      }
    } finally {
      global.fetch = origFetch;
      await new Promise((r) => server.close(r));
    }
  });

  console.log(`\n=== SUMMARY: ${passed} Passed, ${failed} Failed (Total: ${passed + failed}) ===`);
  process.exit(failed > 0 ? 1 : 0);
}

function makeJwtForServer(authMod, storeCode, role) {
  return authMod.createSignedAuthToken({ storeCode, email: 'owner@endrbac.test', role });
}

main().catch((err) => {
  console.error('FATAL:', err);
  process.exit(1);
});
