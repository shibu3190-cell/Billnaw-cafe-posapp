/**
 * TDD Suite: P0 Production Hardening Sprint
 * Covers:
 *   P0-1: Concurrent/offline billNo collision protection (no paid-bill overwrites)
 *   P0-2: Existing legacy shop login compatibility + Express pre-commit ownership check
 *   P0-3: Checkout persistence before WhatsApp, SW 120s grace, localStorage logo & QuotaExceededError safety, reconnect jitter
 *   P0-4: Firestore/Netlify cost burn reduction (heartbeats, RT health check), KOT lock recovery, 429/500 sync status, Firestore REST fetch timeout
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
  console.log('\n=== P0 Production Hardening Sprint TDD Suite ===\n');

  const syncServiceCode = fs.readFileSync(path.join(ROOT, 'server/sync-service.js'), 'utf8');
  const authServiceCode = fs.readFileSync(path.join(ROOT, 'server/auth-service.js'), 'utf8');
  const netlifyApiCode = fs.readFileSync(path.join(ROOT, 'netlify/functions/api.js'), 'utf8');
  const expressServerCode = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  const posCode = fs.readFileSync(path.join(ROOT, 'js/pos.js'), 'utf8');
  const coreCode = fs.readFileSync(path.join(ROOT, 'js/core.js'), 'utf8');
  const swRegCode = fs.readFileSync(path.join(ROOT, 'js/sw-register.js'), 'utf8');
  const cloudSyncCode = fs.readFileSync(path.join(ROOT, 'js/cloud-sync.js'), 'utf8');
  const staffCode = fs.readFileSync(path.join(ROOT, 'js/staff.js'), 'utf8');

  // -------------------------------------------------------------------------
  // P0-1: Prevent Paid-Bill Overwrites on Concurrent / Offline billNo Collisions
  // -------------------------------------------------------------------------
  await test('P0-1a: syncStoreToFirestoreREST preserves BOTH paid bills when two devices collide on the same billNo with distinct IDs', async () => {
    const { syncStoreToFirestoreREST, jsonToFirestoreValue } = await import('file://' + path.join(ROOT, 'server/sync-service.js').replace(/\\/g, '/'));
    const origFetch = global.fetch;
    let patchedHistory = null;

    const existingOrderA = {
      id: '1796000010001_DEV-A',
      billNo: 1042,
      deviceId: 'DEV-A',
      total: 450,
      status: 'PAID',
      updatedAt: 1796000010001,
      created_at: '2026-12-01T10:00:00.000Z'
    };
    const incomingOrderB = {
      id: '1796000090002_DEV-B',
      billNo: 1042,
      deviceId: 'DEV-B',
      total: 1200,
      status: 'PAID',
      updatedAt: 1796000090002,
      created_at: '2026-12-01T10:01:20.000Z'
    };

    try {
      const collisionStore = `SHOP_TEST_P0_COLLISION_${Date.now()}`;
      const patchedInvoiceIds = [];
      const { getStoreStateFromPersistentCache, jsonToFirestoreFields } = await import('file://' + path.join(ROOT, 'server/sync-service.js').replace(/\\/g, '/'));
      global.fetch = async (url, opts = {}) => {
        const u = String(url);
        const m = String(opts.method || 'GET').toUpperCase();
        if (m === 'GET' && u.includes('/invoices/1796000010001_DEV-A')) {
          return { ok: true, status: 200, json: async () => ({ fields: jsonToFirestoreFields(existingOrderA) }) };
        }
        if (m === 'GET' && u.includes('/invoices/1796000090002_DEV-B')) {
          return { ok: false, status: 404, json: async () => ({}) };
        }
        if (m === 'GET' && u.includes(`/shops/${collisionStore}`)) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              fields: {
                history: jsonToFirestoreValue([existingOrderA])
              }
            })
          };
        }
        if (m === 'PATCH' && u.includes(`/shops/${collisionStore}/invoices/`)) {
          patchedInvoiceIds.push(u.split('/invoices/')[1].split('?')[0]);
          return { ok: true, status: 200, json: async () => ({}) };
        }
        if (m === 'PATCH' && u.includes(`/shops/${collisionStore}`) && !u.includes('/invoices/')) {
          const parsed = JSON.parse(opts.body);
          const { firestoreValueToJson } = await import('file://' + path.join(ROOT, 'server/sync-service.js').replace(/\\/g, '/'));
          patchedHistory = firestoreValueToJson(parsed.fields.history);
          return { ok: true, status: 200, json: async () => ({}) };
        }
        return { ok: true, status: 200, json: async () => ({}) };
      };

      // Seed existingOrderA in persistent cache/subcollection and sync incomingOrderB with colliding billNo
      await syncStoreToFirestoreREST(collisionStore, { history: [existingOrderA], allowVoidAndEdit: false });
      const res = await syncStoreToFirestoreREST(collisionStore, {
        history: [incomingOrderB],
        allowVoidAndEdit: false
      });

      assert.strictEqual(res.success, true, 'Sync should succeed');
      const cached = await getStoreStateFromPersistentCache(collisionStore);
      const finalHist = Array.isArray(patchedHistory) ? patchedHistory : (cached?.history || []);
      assert.ok(Array.isArray(finalHist), 'Merged history should be an array');
      assert.strictEqual(finalHist.length, 2, `Expected BOTH colliding bills to be preserved, got ${finalHist.length}`);
      const ids = new Set(finalHist.map(o => String(o.id)));
      assert.ok(ids.has('1796000010001_DEV-A'), 'Existing Counter A bill must be preserved');
      assert.ok(ids.has('1796000090002_DEV-B'), 'Incoming Counter B bill must be preserved');
      assert.ok(patchedInvoiceIds.includes('1796000090002_DEV-B'), 'Incoming Counter B bill must be archived under its own doc ID');
    } finally {
      global.fetch = origFetch;
    }
  });

  await test('P0-1b: js/pos.js scopes generatedOrderId with device suffix so same-ms multi-counter checkouts never share an id', () => {
    const idx = posCode.indexOf('const generatedBillNo =');
    assert.ok(idx > 0, 'generatedBillNo block must exist');
    const slice = posCode.slice(idx, idx + 1400);
    assert.ok(
      slice.includes('deviceTag') && slice.includes('generatedOrderId = deviceTag'),
      'generatedOrderId should incorporate a device suffix/tag to guarantee cross-device uniqueness'
    );
  });

  // -------------------------------------------------------------------------
  // P0-2: Existing-Shop Legacy Login & Ownership Compatibility
  // -------------------------------------------------------------------------
  await test('P0-2a: auth-service exports generateLegacyStoreCodes(shopName, email) producing pre-c89caa5 4/8-char codes', async () => {
    const authMod = await import('file://' + path.join(ROOT, 'server/auth-service.js').replace(/\\/g, '/'));
    assert.strictEqual(typeof authMod.generateLegacyStoreCodes, 'function', 'generateLegacyStoreCodes must be exported');
    const codes = authMod.generateLegacyStoreCodes('Billnaw Cafe', 'legacy@cafe.com');
    assert.ok(Array.isArray(codes) && codes.length >= 2, 'Should return legacy 4-char and 8-char candidate codes');
    assert.ok(codes.some(c => /^SHOP-[A-Z0-9]+-[A-F0-9]{4}$/.test(c)), 'Must include legacy 4-hex slug format');
    assert.ok(codes.some(c => /^SHOP-[A-F0-9]{8}$/.test(c)), 'Must include legacy 8-hex email format');
  });

  await test('P0-2b: netlify/functions/api.js checks legacy storeCode candidates before creating a new 12-hex store on OTP login', () => {
    assert.ok(
      netlifyApiCode.includes('generateLegacyStoreCodes'),
      'netlify/functions/api.js should check generateLegacyStoreCodes() for returning legacy OTP shops'
    );
  });

  await test('P0-2c: rollbackOtpVerification & rebindOtpVerificationStoreCode clean up 403/503 state and rebind legacy sessions cleanly', async () => {
    const authMod = await import('file://' + path.join(ROOT, 'server/auth-service.js').replace(/\\/g, '/'));
    const testEmail = `p0_rollback_${Date.now()}@billnawcafe.com`;
    const sendRes = authMod.sendOtp(testEmail, 'login');
    assert.strictEqual(sendRes.status, 200);
    const otpCode = sendRes.data.debugOtp || sendRes.data.devOtp;
    assert.ok(otpCode, 'Test OTP code must be generated');
    const hadPrior = authMod.hasAuthUser(testEmail);
    assert.strictEqual(hadPrior, false);
    const verRes = authMod.verifyOtp(testEmail, otpCode, 'Rollback Cafe', null, sendRes.data.otpTicket, true);
    assert.strictEqual(verRes.status, 200);
    const sessToken = verRes.data.sessionToken;
    const origCode = verRes.data.storeCode;

    // 1. Test rebind to legacy storeCode updates sessionStore + userStore + tokens
    const legacyCode = 'SHOP-LEGACY-A1B2';
    const rebound = authMod.rebindOtpVerificationStoreCode(testEmail, origCode, legacyCode, sessToken);
    assert.strictEqual(rebound.storeCode, legacyCode);
    const sessCheckAfterRebind = authMod.verifySession(sessToken);
    assert.strictEqual(sessCheckAfterRebind.status, 200);
    assert.strictEqual(sessCheckAfterRebind.data.storeCode, legacyCode, 'sessionStore must reflect rebound legacy storeCode');

    // 2. Test rollback on 403/503 removes sessionStore AND newly created userStore record
    authMod.rollbackOtpVerification(testEmail, legacyCode, sessToken, hadPrior);
    const sessAfterRollback = authMod.verifySession(sessToken);
    assert.strictEqual(sessAfterRollback.status, 401, 'Rolled-back sessionToken must be rejected with 401');
    assert.strictEqual(authMod.hasAuthUser(testEmail), false, 'Rolled-back new user must not remain in userStore');

    // 3. Verify server.js invokes both helpers in /api/auth/verify-otp
    const routeIdx = expressServerCode.indexOf("app.post('/api/auth/verify-otp'");
    const routeBlock = expressServerCode.slice(routeIdx, routeIdx + 4200);
    assert.ok(routeBlock.includes('rollbackOtpVerification('), 'Express /api/auth/verify-otp must call rollbackOtpVerification on 403/503');
    assert.ok(routeBlock.includes('rebindOtpVerificationStoreCode('), 'Express /api/auth/verify-otp must call rebindOtpVerificationStoreCode on legacy match');
  });

  await test('P0-1c: _getOrderSortTimestamp sorts device-tagged string IDs chronologically without NaN', () => {
    const fnMatch = coreCode.match(/function _getOrderSortTimestamp\(o\)\s*\{[\s\S]*?\n\}/);
    assert.ok(fnMatch, '_getOrderSortTimestamp helper must exist in js/core.js');
    const getSortTs = new Function('o', fnMatch[0].replace(/^function _getOrderSortTimestamp\(o\)\s*\{/, '').replace(/\}$/, ''));
    const older = { id: '1796000010001_DEVA', billNo: 1001 };
    const newer = { id: '1796000090002_DEVB', billNo: 1001 };
    const sorted = [older, newer].sort((a, b) => getSortTs(b) - getSortTs(a));
    assert.strictEqual(sorted[0].id, '1796000090002_DEVB', 'Newer device-tagged order must sort first');
    assert.ok(!coreCode.includes('Number(b.id || b.billNo || 0) - Number(a.id || a.billNo || 0)'), 'Legacy NaN-prone numeric id sort must be replaced');
  });

  await test('P0-4g: js/pos.js wires window._isKotDispatchInFlight via Object.defineProperty so external recovery unlocks printKitchenTicket', () => {
    assert.ok(
      posCode.includes("Object.defineProperty(window, '_isKotDispatchInFlight'"),
      'window._isKotDispatchInFlight must be wired via Object.defineProperty to lexical _isKotDispatchInFlight'
    );
  });

  await test('P0-3f: IDB offline queue & unsynced order backups are read back on flush and registered in TENANT_IDB_STORES', () => {
    assert.ok(coreCode.includes("idb.get('billnaw_offline_sync_queue_backup')"), 'flushOfflineSyncQueue must hydrate from billnaw_offline_sync_queue_backup');
    assert.ok(coreCode.includes("idb.get('billnaw_unsynced_orders_backup')"), '_flushUnsyncedOfflineOrders must hydrate from billnaw_unsynced_orders_backup');
    assert.ok(coreCode.includes("'billnaw_offline_sync_queue_backup'") && coreCode.includes("'billnaw_unsynced_orders_backup'"), 'Both backup keys must be in TENANT_IDB_STORES');
  });

  // -------------------------------------------------------------------------
  // P0-3: Checkout Durability, SW 120s Grace, Logo Quota Safety & Reconnect Jitter
  // -------------------------------------------------------------------------
  await test('P0-3a: confirmCheckout() durably persists/tracks order BEFORE calling openWhatsAppBillLink()', () => {
    const fnIdx = posCode.indexOf('async function confirmCheckout');
    assert.ok(fnIdx > 0, 'confirmCheckout must exist');
    const block = posCode.slice(fnIdx, fnIdx + 25000);
    const persistIdx = block.indexOf('persistHistoryFirebase(newOrder)');
    const waIdx = block.indexOf('openWhatsAppBillLink(');
    assert.ok(persistIdx > 0 && waIdx > 0, 'Both persistHistoryFirebase and openWhatsAppBillLink must exist in confirmCheckout');
    assert.ok(
      persistIdx < waIdx,
      `persistHistoryFirebase(newOrder) (${persistIdx}) must run BEFORE openWhatsAppBillLink() (${waIdx}) so Android LMK tab kill during WhatsApp cannot lose the bill`
    );
  });

  await test('P0-3b: js/sw-register.js uses >= 120000ms WhatsApp grace window matching recoverUiAfterExternalReturn', () => {
    const match = swRegCode.match(/waRecent\s*=\s*Boolean\([^;]+<\s*(\d+)\)/);
    assert.ok(match, 'waRecent guard must exist in js/sw-register.js');
    assert.ok(Number(match[1]) >= 120000, `Expected waRecent grace >= 120000ms, got ${match[1]}ms`);
  });

  await test('P0-3c: persistProfile() stops duplicating giant base64 logos into billnaw_shop_session and caps billnaw_shop_logo <= 250KB', () => {
    const fnIdx = coreCode.indexOf('function persistProfile');
    assert.ok(fnIdx > 0);
    const block = coreCode.slice(fnIdx, fnIdx + 3500);
    assert.ok(!block.includes('shopProfile.logo.length < 2000000'), 'Must not allow 2MB logo duplication in localStorage');
    assert.ok(block.includes('250000') || block.includes('250_000'), 'Should cap inline localStorage logo at <= 250KB (full logo stays in idb)');
    assert.ok(!block.includes('if (shopProfile.logo) sess.shop.logo = shopProfile.logo;'), 'Must not duplicate base64 logo inside billnaw_shop_session');
  });

  await test('P0-3d: writeOfflineSyncQueueMap & _trackUnsyncedOfflineOrder recover from QuotaExceededError (evict logo + idb backup)', () => {
    const qIdx = coreCode.indexOf('function writeOfflineSyncQueueMap');
    const qBlock = coreCode.slice(qIdx, qIdx + 2000);
    assert.ok(
      qBlock.includes('billnaw_shop_logo') && qBlock.includes('idb.set'),
      'writeOfflineSyncQueueMap must evict non-critical logo cache and mirror to idb on QuotaExceededError'
    );
    const uIdx = coreCode.indexOf('function _trackUnsyncedOfflineOrder');
    const uBlock = coreCode.slice(uIdx, uIdx + 2000);
    assert.ok(
      uBlock.includes('billnaw_shop_logo') && uBlock.includes('idb.set'),
      '_trackUnsyncedOfflineOrder must evict non-critical logo cache and mirror to idb on QuotaExceededError'
    );
  });

  await test('P0-3e: online reconnect listener & flushOfflineSyncQueue backoff use randomized jitter (anti-thundering-herd)', () => {
    const onlineIdx = coreCode.indexOf("window.addEventListener('online'");
    assert.ok(onlineIdx > 0);
    const onlineBlock = coreCode.slice(onlineIdx, onlineIdx + 700);
    assert.ok(onlineBlock.includes('Math.random()'), 'online event handler must apply randomized jitter before flushing queue');

    const flushIdx = coreCode.indexOf('async function flushOfflineSyncQueue');
    const flushBlock = coreCode.slice(flushIdx, flushIdx + 6500);
    assert.ok(flushBlock.includes('Math.random()'), 'flushOfflineSyncQueue exponential backoff must include randomized jitter');
  });

  // -------------------------------------------------------------------------
  // P0-4: Cost Burn Reduction, KOT Lock Recovery, Error Distinction & Fetch Timeout
  // -------------------------------------------------------------------------
  await test('P0-4a: js/cloud-sync.js skips presence writes when hidden and uses >= 300000ms (5m) interval', () => {
    const hbIdx = cloudSyncCode.indexOf('function _startStaffPresenceHeartbeat');
    assert.ok(hbIdx > 0);
    const hbEnd = cloudSyncCode.indexOf('function stopStaffPresenceHeartbeat', hbIdx);
    const block = hbEnd > hbIdx ? cloudSyncCode.slice(hbIdx, hbEnd) : cloudSyncCode.slice(hbIdx, hbIdx + 2400);
    assert.ok(/if\s*\([^)]*visibilityState\s*===\s*['"]hidden['"][^)]*\)\s*return/.test(block) || /if\s*\(\s*isHidden\s*\)\s*return/.test(block), 'Must skip Firestore write when tab is hidden');
    assert.ok(block.includes('300000'), 'Presence heartbeat interval must be >= 300000ms (5 minutes)');
  });

  await test('P0-4b: js/staff.js session heartbeat interval is >= 300 * 1000 (5m)', () => {
    const hbIdx = staffCode.indexOf('sessionHeartbeatInterval = setInterval');
    assert.ok(hbIdx > 0);
    const block = staffCode.slice(hbIdx, hbIdx + 900);
    assert.ok(block.includes('300 * 1000') || block.includes('300000'), 'Session cloud heartbeat must be >= 5 minutes (300000ms)');
    assert.ok(!block.includes('90 * 1000'), 'Old 90s heartbeat must be removed');
  });

  await test('P0-4c: runBackgroundHealthCheck skips redundant root getDoc when realtime listeners are already active and healthy', () => {
    const fnIdx = coreCode.indexOf('async function runBackgroundHealthCheck');
    assert.ok(fnIdx > 0);
    const block = coreCode.slice(fnIdx, fnIdx + 2800);
    assert.ok(
      block.includes('hasHealthyRealtimeListeners') || block.includes('_isRealtimeHealthy'),
      'runBackgroundHealthCheck should skip redundant root getDoc when realtime listeners are healthy (unless forceFull)'
    );
  });

  await test('P0-4d: recoverUiAfterExternalReturn also heals stalled _isKotDispatchInFlight', () => {
    const fnIdx = coreCode.indexOf('function recoverUiAfterExternalReturn');
    assert.ok(fnIdx > 0);
    const block = coreCode.slice(fnIdx, fnIdx + 3500);
    assert.ok(block.includes('_isKotDispatchInFlight'), 'recoverUiAfterExternalReturn must heal stalled _isKotDispatchInFlight');
  });

  await test('P0-4e: dispatchBackendStoreSync distinguishes HTTP 429/500 server errors from Offline when online', () => {
    const fnIdx = coreCode.indexOf('async function dispatchBackendStoreSync');
    const endIdx = coreCode.indexOf('window.dispatchBackendStoreSync = dispatchBackendStoreSync;', fnIdx);
    assert.ok(fnIdx > 0 && endIdx > fnIdx);
    const block = coreCode.slice(fnIdx, endIdx);
    assert.ok(
      block.includes('Server Busy') || block.includes('Sync Delayed') || block.includes('Server Error'),
      'dispatchBackendStoreSync should distinguish 429/5xx server errors from Offline when navigator.onLine is true'
    );
  });

  await test('P0-4f: server/sync-service.js wraps Firestore REST calls with fetchWithTimeout()', () => {
    assert.ok(syncServiceCode.includes('function fetchWithTimeout'), 'server/sync-service.js must define fetchWithTimeout()');
    assert.ok(syncServiceCode.includes('fetchWithTimeout(rootUrl'), 'Firestore root GET/PATCH must use fetchWithTimeout()');
  });

  console.log(`\n=== Results: ${passed} passed, ${failed} failed ===\n`);
  process.exit(failed > 0 ? 1 : 0);
})();
