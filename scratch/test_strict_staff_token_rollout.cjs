'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { pathToFileURL } = require('url');

const ROOT = path.resolve(__dirname, '..');

async function run() {
  const results = [];
  async function test(name, fn) {
    try {
      await fn();
      console.log(`✅ PASS: ${name}`);
      results.push({ name, pass: true });
    } catch (err) {
      console.error(`❌ FAIL: ${name}\n   ${err && err.stack ? err.stack : err}`);
      results.push({ name, pass: false, err });
    }
  }

  const authService = await import(pathToFileURL(path.join(ROOT, 'server', 'auth-service.js')).href);

  await test('ST-1a: completeStaffFirstLoginPinForStore validates first-login OTP, updates only target staff, and mints signed staffToken', () => {
    assert.strictEqual(typeof authService.completeStaffFirstLoginPinForStore, 'function', 'completeStaffFirstLoginPinForStore must be exported');

    const shopToken = authService.createSignedAuthToken({
      uid: 'owner_1',
      email: 'owner@cafe.test',
      storeCode: 'SHOP_STRICT01',
      role: 'Owner'
    });
    const authResult = authService.verifyTenantAuthorization({
      token: shopToken,
      targetStoreCode: 'SHOP_STRICT01',
      allowGracefulMigration: false
    });
    assert.strictEqual(authResult.authorized, true);

    const otherSalt = 'abcdef1234567890';
    const otherHash = crypto.createHash('sha256').update(`5678:${otherSalt}:billnaw_pin_v2`).digest('hex');
    const storeState = {
      profile: { name: 'Strict Cafe', storeCode: 'SHOP_STRICT01' },
      staff: [
        { id: 1, name: 'Owner', role: 'Admin', status: 'Active', pin_salt: otherSalt, pin_hash: otherHash, mustChangePin: false, otpConsumed: true },
        { id: 2, name: 'Ravi Cashier', role: 'Cashier', status: 'Active', initialOtp: '9482', mustChangePin: true, otpConsumed: false },
        { id: 3, name: 'Revoked Staff', role: 'Floor Server', status: 'Revoked', initialOtp: '7777', mustChangePin: true, otpConsumed: false }
      ]
    };

    // 1) Reject already-configured staff (cannot overwrite existing staff PIN)
    const alreadyConfigured = authService.completeStaffFirstLoginPinForStore({
      authResult,
      storeState,
      staffId: 1,
      currentOtp: '5678',
      newPin: '8392'
    });
    assert.strictEqual(alreadyConfigured.ok, false);
    assert.strictEqual(alreadyConfigured.status, 403);

    // 2) Reject revoked staff
    const revokedRes = authService.completeStaffFirstLoginPinForStore({
      authResult,
      storeState,
      staffId: 3,
      currentOtp: '7777',
      newPin: '8392'
    });
    assert.strictEqual(revokedRes.ok, false);
    assert.strictEqual(revokedRes.status, 403);

    // 3) Reject wrong OTP
    const wrongOtp = authService.completeStaffFirstLoginPinForStore({
      authResult,
      storeState,
      staffId: 2,
      currentOtp: '0000',
      newPin: '8392'
    });
    assert.strictEqual(wrongOtp.ok, false);
    assert.strictEqual(wrongOtp.status, 401);

    // 4) Reject trivial newPin
    const weakPin = authService.completeStaffFirstLoginPinForStore({
      authResult,
      storeState,
      staffId: 2,
      currentOtp: '9482',
      newPin: '1234'
    });
    assert.strictEqual(weakPin.ok, false);
    assert.strictEqual(weakPin.status, 400);

    // 5) Reject duplicate PIN already used by Admin
    const dupPin = authService.completeStaffFirstLoginPinForStore({
      authResult,
      storeState,
      staffId: 2,
      currentOtp: '9482',
      newPin: '5678'
    });
    assert.strictEqual(dupPin.ok, false);
    assert.strictEqual(dupPin.status, 409);

    // 6) Succeed on valid first-login OTP + unique non-trivial PIN
    const okRes = authService.completeStaffFirstLoginPinForStore({
      authResult,
      storeState,
      staffId: 2,
      currentOtp: '9482',
      newPin: '8392'
    });
    assert.strictEqual(okRes.ok, true, `Expected ok, got: ${JSON.stringify(okRes)}`);
    assert.ok(okRes.staffToken && okRes.staffToken.length > 20, 'Must mint signed staffToken');
    assert.ok(okRes.pinSalt && okRes.pinHash, 'Must return pinSalt and pinHash');
    assert.strictEqual(okRes.updatedStaff.mustChangePin, false);
    assert.strictEqual(okRes.updatedStaff.otpConsumed, true);
    assert.strictEqual(okRes.updatedStaff.initialOtp, undefined);
    assert.strictEqual(okRes.updatedStaff.pin, undefined);
    assert.strictEqual(okRes.updatedStaff.role, 'Cashier');

    // Verify minted staffToken cryptographically under REQUIRE_SIGNED_STAFF_TOKEN=true
    const prevStrict = process.env.REQUIRE_SIGNED_STAFF_TOKEN;
    process.env.REQUIRE_SIGNED_STAFF_TOKEN = 'true';
    try {
      const check = authService.verifyEndpointAccess({
        authResult,
        eventOrReq: { headers: { 'x-staff-token': okRes.staffToken } },
        requiredPermission: 'settle_bills'
      });
      assert.strictEqual(check.allowed, true, 'Cashier token must allow settle_bills under strict mode');
      assert.strictEqual(check.role, 'Cashier');

      const denied = authService.verifyEndpointAccess({
        authResult,
        eventOrReq: { headers: { 'x-staff-token': okRes.staffToken } },
        requiredPermission: 'manage_staff'
      });
      assert.strictEqual(denied.allowed, false, 'Cashier token must NOT allow manage_staff');
      assert.strictEqual(denied.status, 403);
    } finally {
      if (prevStrict === undefined) delete process.env.REQUIRE_SIGNED_STAFF_TOKEN;
      else process.env.REQUIRE_SIGNED_STAFF_TOKEN = prevStrict;
    }

    // Immutability check: original storeState staff record must not be mutated
    assert.strictEqual(storeState.staff[1].initialOtp, '9482');
    assert.strictEqual(storeState.staff[1].mustChangePin, true);
  });

  await test('ST-1b: Hardened first-login OTP checks (salted otpHash, no Admin/1234 bypass, no secondary Admin Master overwrite, 5-attempt lockout, profile PIN uniqueness)', () => {
    const shopToken = authService.createSignedAuthToken({
      uid: 'owner_1',
      email: 'owner@cafe.test',
      storeCode: 'SHOP_STRICT02',
      role: 'Owner'
    });
    const authResult = authService.verifyTenantAuthorization({
      token: shopToken,
      targetStoreCode: 'SHOP_STRICT02',
      allowGracefulMigration: false
    });

    const masterSalt = 'master_salt_1234';
    const masterHash = crypto.createHash('sha256').update(`7410:${masterSalt}:billnaw_pin_v2`).digest('hex');
    const secSalt = 'sec_admin_salt_99';
    const secOtpHash = crypto.createHash('sha256').update(`6194:${secSalt}:billnaw_pin_v2`).digest('hex');

    const storeState = {
      profile: { name: 'Strict Cafe 2', storeCode: 'SHOP_STRICT02', adminPinSalt: masterSalt, adminSaltedPinHash: masterHash },
      staff: [
        { id: 1, name: 'Store Owner', role: 'Admin', status: 'Active', pin_salt: masterSalt, pin_hash: masterHash, mustChangePin: false, otpConsumed: true },
        { id: 99, name: 'Second Admin', role: 'Admin', status: 'Active', pin_salt: secSalt, pin_hash: secOtpHash, otpHash: secOtpHash, mustChangePin: true, otpConsumed: false },
        { id: 100, name: 'Locked Cashier', role: 'Cashier', status: 'Active', initialOtp: '4921', mustChangePin: true, otpConsumed: false, otpFailedAttempts: 5 }
      ]
    };

    // 1) Secondary Admin CANNOT bypass own salted otpHash using Store Owner's Master Admin PIN or '1234'
    const bypassMaster = authService.completeStaffFirstLoginPinForStore({
      authResult,
      storeState,
      staffId: 99,
      currentOtp: '7410',
      newPin: '8529'
    });
    assert.strictEqual(bypassMaster.ok, false);
    assert.strictEqual(bypassMaster.status, 401);
    assert.ok(Array.isArray(bypassMaster.failedAttemptStaffList), 'Failed OTP must emit incremented attempt record');
    assert.strictEqual(bypassMaster.failedAttemptStaffList[1].otpFailedAttempts, 1);

    const bypass1234 = authService.completeStaffFirstLoginPinForStore({
      authResult,
      storeState,
      staffId: 99,
      currentOtp: '1234',
      newPin: '8529'
    });
    assert.strictEqual(bypass1234.ok, false);
    assert.strictEqual(bypass1234.status, 401);

    // 2) Secondary Admin CANNOT pick the Store Owner's profile Master Admin PIN (7410)
    const dupMaster = authService.completeStaffFirstLoginPinForStore({
      authResult,
      storeState,
      staffId: 99,
      currentOtp: '6194',
      newPin: '7410'
    });
    assert.strictEqual(dupMaster.ok, false);
    assert.strictEqual(dupMaster.status, 409);

    // 3) Secondary Admin succeeds with own salted otpHash, and MUST NOT overwrite global store profile adminPin*
    const secOk = authService.completeStaffFirstLoginPinForStore({
      authResult,
      storeState,
      staffId: 99,
      currentOtp: '6194',
      newPin: '8529'
    });
    assert.strictEqual(secOk.ok, true, `Expected secondary Admin salted otpHash to succeed: ${JSON.stringify(secOk)}`);
    assert.strictEqual(secOk.updatedProfile, null, 'Secondary Admin first-login must NOT overwrite Store Owner profile adminPin*');
    assert.strictEqual(secOk.adminPinHash, null);

    // 4) Per-staff 5-attempt OTP lockout rejects with 429 even with correct OTP
    const lockedRes = authService.completeStaffFirstLoginPinForStore({
      authResult,
      storeState,
      staffId: 100,
      currentOtp: '4921',
      newPin: '3748'
    });
    assert.strictEqual(lockedRes.ok, false);
    assert.strictEqual(lockedRes.status, 429);
  });

  await test('ST-2: /api/auth/staff-first-login-pin route exists in both netlify/functions/api.js and server.js and fails closed unauth', async () => {
    const netlifySrc = fs.readFileSync(path.join(ROOT, 'netlify', 'functions', 'api.js'), 'utf8');
    const serverSrc = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
    assert.ok(netlifySrc.includes('/auth/staff-first-login-pin'), 'netlify/functions/api.js must wire /auth/staff-first-login-pin');
    assert.ok(serverSrc.includes('/api/auth/staff-first-login-pin'), 'server.js must wire /api/auth/staff-first-login-pin');

    const { handler } = await import(pathToFileURL(path.join(ROOT, 'netlify', 'functions', 'api.js')).href);
    const unauthRes = await handler({
      httpMethod: 'POST',
      path: '/api/auth/staff-first-login-pin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ storeCode: 'SHOP_STRICT01', staffId: 2, currentOtp: '9482', newPin: '8392' })
    }, {});
    assert.strictEqual(unauthRes.statusCode, 401, 'Unauthenticated /api/auth/staff-first-login-pin must return 401');
  });

  await test('ST-3: In-flight staff-token barrier prevents post-unlock 401 race in js/staff.js and js/core.js', () => {
    const staffSrc = fs.readFileSync(path.join(ROOT, 'js', 'staff.js'), 'utf8');
    const coreSrc = fs.readFileSync(path.join(ROOT, 'js', 'core.js'), 'utf8');

    assert.ok(staffSrc.includes('_staffTokenInFlightPromise'), 'js/staff.js must track window._staffTokenInFlightPromise');
    assert.ok(coreSrc.includes('_staffTokenInFlightPromise'), 'js/core.js fetch wrapper must await window._staffTokenInFlightPromise');
    assert.ok(coreSrc.includes('/api/auth/staff-token') || coreSrc.includes('/auth/staff-token'), 'js/core.js must skip awaiting on /auth/staff-token to prevent deadlock');
  });

  await test('ST-3b: Runtime behavioral verification — fetch interceptor awaits in-flight staff token before firing /api/sync/store-data', async () => {
    const vm = require('vm');
    const coreSrc = fs.readFileSync(path.join(ROOT, 'js', 'core.js'), 'utf8');
    // Extract the fetch interceptor IIFE at the top of js/core.js
    const iifeStart = coreSrc.indexOf('(function initGlobalApiInterceptor() {');
    const iifeEnd = coreSrc.indexOf('function getLocalISOMonth');
    assert.ok(iifeStart >= 0 && iifeEnd > iifeStart, 'Must locate fetch interceptor IIFE in js/core.js');
    const interceptorSrc = coreSrc.slice(iifeStart, iifeEnd);

    const store = new Map([
      ['billnaw_auth_token', 'shop_jwt_12345678901234567890'],
      ['billnaw_store_code', 'SHOP_STRICT01'],
      ['billnaw_active_staff', JSON.stringify({ id: 2, name: 'Ravi', role: 'Cashier' })]
    ]);
    const storageApi = {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k)
    };
    const capturedCalls = [];
    const mockOriginalFetch = async (url, init) => {
      const h = init && init.headers ? Object.fromEntries(init.headers.entries()) : {};
      capturedCalls.push({ url: String(url), headers: h });
      return { ok: true, status: 200, headers: new Headers(), json: async () => ({ success: true }) };
    };

    const sandbox = {
      window: { fetch: mockOriginalFetch },
      localStorage: storageApi,
      sessionStorage: storageApi,
      Headers,
      Request,
      Date,
      Promise,
      setTimeout,
      clearTimeout,
      console
    };
    sandbox.window.window = sandbox.window;
    vm.createContext(sandbox);
    vm.runInContext(interceptorSrc, sandbox);

    // Simulate in-flight staff token minting (takes 80ms)
    sandbox.window._staffTokenInFlightPromise = new Promise((resolve) => {
      setTimeout(() => {
        store.set('billnaw_staff_token', 'signed_staff_jwt_fresh_1234567890');
        sandbox.window._staffTokenInFlightPromise = null;
        resolve('signed_staff_jwt_fresh_1234567890');
      }, 80);
    });

    // Fire /api/sync/store-data immediately while staff token mint is in flight
    await sandbox.window.fetch('/api/sync/store-data', { method: 'POST', body: '{}' });
    assert.strictEqual(capturedCalls.length, 1);
    assert.strictEqual(
      capturedCalls[0].headers['x-staff-token'],
      'signed_staff_jwt_fresh_1234567890',
      'Fetch interceptor must await in-flight staff token and attach x-staff-token before sending'
    );

    // Bootstrap routes (/api/auth/staff-first-login-pin, /api/auth/staff-token) must NOT attach stale x-staff-token
    await sandbox.window.fetch('/api/auth/staff-first-login-pin', { method: 'POST', body: '{}' });
    assert.strictEqual(capturedCalls.length, 2);
    assert.strictEqual(
      capturedCalls[1].headers['x-staff-token'],
      undefined,
      'Bootstrap routes must NOT attach stale x-staff-token from storage'
    );
  });

  await test('ST-4: submitAdminForgotPinReset mints signed staff token BEFORE any REST staff/profile sync', () => {
    const staffSrc = fs.readFileSync(path.join(ROOT, 'js', 'staff.js'), 'utf8');
    const fnStart = staffSrc.indexOf('async function submitAdminForgotPinReset');
    const fnEnd = staffSrc.indexOf('window.submitAdminForgotPinReset = submitAdminForgotPinReset;', fnStart);
    assert.ok(fnStart > 0 && fnEnd > fnStart, 'Must locate submitAdminForgotPinReset');
    const fnSlice = staffSrc.slice(fnStart, fnEnd);
    const unlockIdx = fnSlice.indexOf('unlockTerminal(targetStaff)');
    const mintIdx = fnSlice.indexOf('requestSignedStaffToken(targetStaff, newPin)');
    const syncIdx = fnSlice.indexOf('syncStaffRecordToCloud(targetStaff)');
    const persistStaffIdx = fnSlice.indexOf('persistStaffToFirestore(targetStaff)');
    const persistProfileIdx = fnSlice.indexOf('persistProfile()');
    assert.ok(unlockIdx > 0 && mintIdx > 0, 'Must call unlockTerminal and requestSignedStaffToken');
    assert.strictEqual(persistStaffIdx, -1, 'submitAdminForgotPinReset must not call premature persistStaffToFirestore');
    if (persistProfileIdx !== -1) {
      assert.ok(mintIdx < persistProfileIdx, 'persistProfile must run AFTER requestSignedStaffToken in submitAdminForgotPinReset');
    }
    if (syncIdx !== -1) {
      assert.ok(mintIdx < syncIdx, 'requestSignedStaffToken must run BEFORE syncStaffRecordToCloud in submitAdminForgotPinReset');
    }
  });

  await test('ST-5: submitFirstLoginPin uses /api/auth/staff-first-login-pin and all 3 callers pass enteredPin', () => {
    const staffSrc = fs.readFileSync(path.join(ROOT, 'js', 'staff.js'), 'utf8');
    const cloudSyncSrc = fs.readFileSync(path.join(ROOT, 'js', 'cloud-sync.js'), 'utf8');
    assert.ok(staffSrc.includes('/api/auth/staff-first-login-pin'), 'submitFirstLoginPin must call /api/auth/staff-first-login-pin');
    assert.ok(staffSrc.includes('openFirstLoginPinModal(staffToLogin, enteredPin)'), 'confirmStaffLogin must pass enteredPin');
    assert.ok(staffSrc.includes('openFirstLoginPinModal(matchedStaff, enteredPin)'), 'confirmQuickStaffSwitch must pass enteredPin');
    assert.ok(cloudSyncSrc.includes('openFirstLoginPinModal(targetStaff, enteredPin)'), 'confirmStaffProfilePin must pass enteredPin');
  });

  await test('ST-6: PWA cache version bumped cleanly (>= v4.5.0 / >= ?v=3012) with sw parity', () => {
    const sw = fs.readFileSync(path.join(ROOT, 'service-worker.js'), 'utf8');
    const pubSw = fs.readFileSync(path.join(ROOT, 'public', 'sw.js'), 'utf8');
    const idx = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
    assert.strictEqual(sw, pubSw, 'service-worker.js and public/sw.js must remain byte-identical');
    const cacheMatch = sw.match(/billnaw-pos-shell-v(\d+)\.(\d+)\.(\d+)/);
    assert.ok(cacheMatch, 'CACHE_VERSION must match billnaw-pos-shell-vX.Y.Z');
    const [, maj, min, pat] = cacheMatch.map(Number);
    assert.ok(maj > 4 || (maj === 4 && (min > 5 || (min === 5 && pat >= 0))), `CACHE_VERSION must be >= v4.5.0, got ${cacheMatch[0]}`);
    const assetMatch = sw.match(/ASSET_VER = '(\d+)'/);
    assert.ok(assetMatch && Number(assetMatch[1]) >= 3012, `ASSET_VER must be >= 3012, got ${assetMatch && assetMatch[1]}`);
    assert.ok(idx.includes(`?v=${assetMatch[1]}`), `index.html must reference ?v=${assetMatch[1]}`);
    assert.ok(!idx.includes('?v=3011'), 'index.html must not leave stale ?v=3011 refs');
  });

  const failed = results.filter(r => !r.pass);
  console.log(`\nSummary: ${results.length - failed.length}/${results.length} passed`);
  if (failed.length > 0) process.exit(1);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
