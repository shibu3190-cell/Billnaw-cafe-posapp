// scratch/test_p1_signed_staff_token_and_debug_hardening.cjs
// TDD Suite for P1 (Zero-Downtime Signed Staff PIN Tokens) + P2/P3 Introspection Fixes
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

async function runTests() {
  console.log('🧪 Running P1 Signed Staff Token & Introspection Debug Hardening Suite...\n');

  const authService = await import('../server/auth-service.js');

  // -------------------------------------------------------------------------
  // 1. Cryptographic Staff Session Token Mint & Verify
  // -------------------------------------------------------------------------
  console.log('📍 TEST 1: createStaffSessionToken & verifyStaffSessionToken');
  assert.strictEqual(typeof authService.createStaffSessionToken, 'function', 'createStaffSessionToken must be exported');
  assert.strictEqual(typeof authService.verifyStaffSessionToken, 'function', 'verifyStaffSessionToken must be exported');
  assert.strictEqual(typeof authService.verifyStaffPinHashServer, 'function', 'verifyStaffPinHashServer must be exported');
  assert.strictEqual(typeof authService.issueStaffSessionTokenForStore, 'function', 'issueStaffSessionTokenForStore must be exported');

  const staffTok = authService.createStaffSessionToken({
    storeCode: 'SHOP-TEST-P1',
    email: 'owner@testcafe.com',
    staffId: 'staff_cashier_1',
    staffName: 'Riya',
    role: 'Cashier'
  });
  const verified = authService.verifyStaffSessionToken(staffTok, 'SHOP-TEST-P1');
  assert.strictEqual(verified.valid, true, 'Valid staff token must verify');
  assert.strictEqual(verified.role, 'Cashier', 'Role must normalize to Cashier');
  assert.strictEqual(verified.payload.tokenType, 'staff_session', 'tokenType must be staff_session');

  // Cross-tenant rejection
  const crossTenant = authService.verifyStaffSessionToken(staffTok, 'SHOP-OTHER-999');
  assert.strictEqual(crossTenant.valid, false, 'Cross-tenant staff token must be rejected');

  // Tampered token rejection
  const parts = staffTok.split('.');
  const fakePayload = Buffer.from(JSON.stringify({
    ...verified.payload,
    role: 'Admin'
  })).toString('base64url');
  const tamperedTok = `${parts[0]}.${fakePayload}.${parts[2]}`;
  const tamperedCheck = authService.verifyStaffSessionToken(tamperedTok, 'SHOP-TEST-P1');
  assert.strictEqual(tamperedCheck.valid, false, 'Tampered staff token must fail signature check');

  // Expired token rejection
  const expiredTok = authService.createStaffSessionToken({
    storeCode: 'SHOP-TEST-P1',
    email: 'owner@testcafe.com',
    staffId: 'staff_cashier_1',
    staffName: 'Riya',
    role: 'Cashier',
    ttlSeconds: -10
  });
  const expiredCheck = authService.verifyStaffSessionToken(expiredTok, 'SHOP-TEST-P1');
  assert.strictEqual(expiredCheck.valid, false, 'Expired staff token must fail');
  assert.strictEqual(expiredCheck.expired, true, 'Expired flag must be true');

  // Regular shop JWT must NOT be accepted as a staff_session token
  const shopJwt = authService.createSignedAuthToken({
    storeCode: 'SHOP-TEST-P1',
    email: 'owner@testcafe.com',
    role: 'Owner'
  });
  const shopAsStaff = authService.verifyStaffSessionToken(shopJwt, 'SHOP-TEST-P1');
  assert.strictEqual(shopAsStaff.valid, false, 'Regular shop JWT must not pass verifyStaffSessionToken');

  // HIGH-1: Reverse token confusion — staff_session JWT MUST NOT be accepted as primary shop auth token
  const staffAsShopAuth = authService.verifyTenantAuthorization({
    token: staffTok,
    targetStoreCode: 'SHOP-TEST-P1',
    allowGracefulMigration: false
  });
  assert.strictEqual(staffAsShopAuth.authorized, false, 'HIGH-1: staff_session JWT must NEVER pass verifyTenantAuthorization');
  assert.strictEqual(staffAsShopAuth.status, 401);
  const staffAsSession = authService.verifySession(staffTok);
  assert.strictEqual(staffAsSession.status, 401, 'HIGH-1: staff_session JWT must NEVER pass verifySession');

  // Empty storeCode in staff token must always fail
  const emptyStoreStaffTok = authService.createStaffSessionToken({ storeCode: '', staffId: '1', role: 'Admin' });
  assert.strictEqual(authService.verifyStaffSessionToken(emptyStoreStaffTok, '').valid, false, 'Empty storeCode staff token must fail');
  console.log('  ✅ PASS: Staff JWT minting, tenant binding, reverse token confusion block, tamper & expiry checks verified.');

  // -------------------------------------------------------------------------
  // 2. Existing-Customer PIN Hash Format Compatibility
  // -------------------------------------------------------------------------
  console.log('\n📍 TEST 2: verifyStaffPinHashServer backward compatibility (v2 salted, legacy hash, plaintext, default admin)');
  const salt = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4';
  const v2Hash = crypto.createHash('sha256').update(`4829:${salt}:billnaw_pin_v2`).digest('hex');
  assert.strictEqual(authService.verifyStaffPinHashServer('4829', { role: 'Cashier', pin_salt: salt, pin_hash: v2Hash }, {}), true, 'v2 salted SHA-256 PIN must match');
  assert.strictEqual(authService.verifyStaffPinHashServer('9999', { role: 'Cashier', pin_salt: salt, pin_hash: v2Hash }, {}), false, 'Wrong PIN must fail v2 check');

  const legacyHash = authService.hashStringServer('5678');
  assert.strictEqual(authService.verifyStaffPinHashServer('5678', { role: 'Manager', pin_hash: legacyHash }, {}), true, 'Legacy unsalted hashString PIN must match');
  assert.strictEqual(authService.verifyStaffPinHashServer('7777', { role: 'Floor Server', pin: '7777' }, {}), true, 'Legacy plaintext PIN must match');
  assert.strictEqual(authService.verifyStaffPinHashServer('2468', { role: 'Admin' }, { adminPinHash: authService.hashStringServer('2468') }), true, 'Admin profile adminPinHash must match');
  assert.strictEqual(authService.verifyStaffPinHashServer('1234', { role: 'Admin' }, {}), false, 'R1.3: Unconfigured 1234 Admin PIN MUST be rejected');
  assert.strictEqual(authService.verifyStaffPinHashServer('1234', { role: 'Admin', pin_hash: authService.hashStringServer('1234') }, {}), true, 'R1.3: Already-persisted legacy 1234 hash in existing shop MUST still verify');
  assert.strictEqual(authService.verifyStaffPinHashServer('1234', { role: 'Admin' }, { adminPinHash: authService.hashStringServer('2468') }), false, 'Default 1234 MUST be rejected once custom Admin PIN is configured');
  console.log('  ✅ PASS: All existing customer PIN storage formats verified.');

  // -------------------------------------------------------------------------
  // 3. Anti-Spoofing RBAC Enforcement in verifyEndpointAccess
  // -------------------------------------------------------------------------
  console.log('\n📍 TEST 3: verifyEndpointAccess blocks x-staff-role spoofing when x-staff-token is present');
  const ownerAuth = {
    authorized: true,
    storeCode: 'SHOP-TEST-P1',
    user: { role: 'Owner', storeCode: 'SHOP-TEST-P1', email: 'owner@testcafe.com' }
  };

  // Attack: Cashier has signed Cashier token, tries to spoof x-staff-role: Admin to void_invoice or manage_staff
  const spoofAttempt = authService.verifyEndpointAccess({
    authResult: ownerAuth,
    eventOrReq: {
      headers: {
        'x-staff-token': staffTok,
        'x-staff-role': 'Admin'
      }
    },
    requiredPermission: 'void_invoice'
  });
  assert.strictEqual(spoofAttempt.allowed, false, 'Cashier with signed token MUST NOT spoof Admin role via x-staff-role');
  assert.strictEqual(spoofAttempt.status, 403, 'Role denial must return 403');

  // Legitimate Cashier action with signed Cashier token
  const cashierAllowed = authService.verifyEndpointAccess({
    authResult: ownerAuth,
    eventOrReq: {
      headers: {
        'x-staff-token': staffTok,
        'x-staff-role': 'Admin'
      }
    },
    requiredPermission: 'settle_bills'
  });
  assert.strictEqual(cashierAllowed.allowed, true, 'Cashier with signed token can settle_bills');
  assert.strictEqual(cashierAllowed.role, 'Cashier', 'Authoritative role MUST be Cashier from signed token, NOT spoofed Admin');

  // Attack: Tampered x-staff-token fails closed with 401 (does NOT fall back to x-staff-role)
  const tamperedReq = authService.verifyEndpointAccess({
    authResult: ownerAuth,
    eventOrReq: {
      headers: {
        'x-staff-token': tamperedTok,
        'x-staff-role': 'Admin'
      }
    },
    requiredPermission: 'settle_bills'
  });
  assert.strictEqual(tamperedReq.allowed, false, 'Tampered x-staff-token must fail closed');
  assert.strictEqual(tamperedReq.status, 401, 'Invalid staff token must return 401');
  assert.strictEqual(tamperedReq.staffTokenInvalid, true, 'Must flag staffTokenInvalid=true so client locks PIN without shop logout');

  // Attack: Cross-tenant x-staff-token fails closed with 401
  const otherTenantTok = authService.createStaffSessionToken({
    storeCode: 'SHOP-OTHER-999',
    email: 'other@cafe.com',
    staffId: '1',
    staffName: 'EvilAdmin',
    role: 'Admin'
  });
  const crossTenantReq = authService.verifyEndpointAccess({
    authResult: ownerAuth,
    eventOrReq: { headers: { 'x-staff-token': otherTenantTok } },
    requiredPermission: 'manage_staff'
  });
  assert.strictEqual(crossTenantReq.allowed, false, 'Cross-tenant staff token must fail closed');
  assert.strictEqual(crossTenantReq.status, 401, 'Cross-tenant staff token must return 401');

  // Existing-customer zero-downtime compatibility: missing x-staff-token gracefully uses x-staff-role ceiling
  const legacyClientReq = authService.verifyEndpointAccess({
    authResult: ownerAuth,
    eventOrReq: { headers: { 'x-staff-role': 'Cashier' } },
    requiredPermission: 'settle_bills'
  });
  assert.strictEqual(legacyClientReq.allowed, true, 'Existing live customer mid-shift without x-staff-token must continue working seamlessly');
  assert.strictEqual(legacyClientReq.role, 'Cashier');

  // Strict opt-in mode: REQUIRE_SIGNED_STAFF_TOKEN=true rejects missing x-staff-token
  const prevStrict = process.env.REQUIRE_SIGNED_STAFF_TOKEN;
  process.env.REQUIRE_SIGNED_STAFF_TOKEN = 'true';
  try {
    const strictMissing = authService.verifyEndpointAccess({
      authResult: ownerAuth,
      eventOrReq: { headers: { 'x-staff-role': 'Admin' } },
      requiredPermission: 'void_invoice'
    });
    assert.strictEqual(strictMissing.allowed, false, 'Strict mode must reject missing x-staff-token');
    assert.strictEqual(strictMissing.status, 401);
    assert.strictEqual(strictMissing.staffTokenInvalid, true);
  } finally {
    if (prevStrict === undefined) delete process.env.REQUIRE_SIGNED_STAFF_TOKEN;
    else process.env.REQUIRE_SIGNED_STAFF_TOKEN = prevStrict;
  }
  console.log('  ✅ PASS: Anti-spoofing RBAC + zero-downtime fallback + strict mode verified.');

  // -------------------------------------------------------------------------
  // 4. issueStaffSessionTokenForStore (Normal PIN + Admin Menu Elevation)
  // -------------------------------------------------------------------------
  console.log('\n📍 TEST 4: issueStaffSessionTokenForStore');
  const mockStore = {
    profile: { adminPinHash: authService.hashStringServer('9090') },
    staff: [
      { id: 1, name: 'Owner', role: 'Admin', pin_salt: salt, pin_hash: crypto.createHash('sha256').update(`9090:${salt}:billnaw_pin_v2`).digest('hex') },
      { id: 2, name: 'Riya', role: 'Cashier', pin_salt: salt, pin_hash: v2Hash },
      { id: 3, name: 'Vikram', role: 'Floor Server', pin: '3344' }
    ]
  };

  // Correct Cashier PIN -> mints Cashier token (even if caller passed nothing about role)
  const mintedCashier = authService.issueStaffSessionTokenForStore({
    authResult: ownerAuth,
    storeState: mockStore,
    pin: '4829',
    staffId: 2
  });
  assert.strictEqual(mintedCashier.ok, true, 'Valid Cashier PIN must mint token');
  assert.strictEqual(mintedCashier.staff.role, 'Cashier');
  const decodedCashier = authService.verifyStaffSessionToken(mintedCashier.staffToken, 'SHOP-TEST-P1');
  assert.strictEqual(decodedCashier.valid, true);
  assert.strictEqual(decodedCashier.role, 'Cashier');

  // Wrong PIN -> 401
  const wrongPin = authService.issueStaffSessionTokenForStore({
    authResult: ownerAuth,
    storeState: mockStore,
    pin: '0000',
    staffId: 1
  });
  assert.strictEqual(wrongPin.ok, false);
  assert.strictEqual(wrongPin.status, 401);

  // Admin PIN menu elevation for Floor Server -> least-privilege: preserves Floor Server role, grants ONLY manage_menu
  const elevated = authService.issueStaffSessionTokenForStore({
    authResult: ownerAuth,
    storeState: mockStore,
    pin: '9090',
    staffId: 3,
    elevateMenu: true
  });
  assert.strictEqual(elevated.ok, true, 'Admin PIN elevation must succeed');
  const decodedElevated = authService.verifyStaffSessionToken(elevated.staffToken, 'SHOP-TEST-P1');
  assert.strictEqual(decodedElevated.valid, true);
  assert.strictEqual(decodedElevated.role, 'Floor Server', 'MEDIUM-1: Menu elevation must preserve Floor Server base role');
  assert.strictEqual(decodedElevated.payload.elevatedMenu, true);

  // Verify elevated menu token allows manage_menu ONLY and DENIES settle_bills & void_invoice
  const elevatedMenuAllowed = authService.verifyEndpointAccess({
    authResult: ownerAuth,
    eventOrReq: { headers: { 'x-staff-token': elevated.staffToken } },
    requiredPermission: 'manage_menu'
  });
  assert.strictEqual(elevatedMenuAllowed.allowed, true, 'Elevated menu token must allow manage_menu');
  const elevatedSettleDenied = authService.verifyEndpointAccess({
    authResult: ownerAuth,
    eventOrReq: { headers: { 'x-staff-token': elevated.staffToken } },
    requiredPermission: 'settle_bills'
  });
  assert.strictEqual(elevatedSettleDenied.allowed, false, 'MEDIUM-1: Elevated menu token must NOT grant settle_bills to Floor Server');
  assert.strictEqual(elevatedSettleDenied.status, 403);

  // CRITICAL-1: Fail closed (503) when storeState is null/unavailable (NEVER accept default 1234!)
  const missingStoreAttempt = authService.issueStaffSessionTokenForStore({
    authResult: ownerAuth,
    storeState: null,
    pin: '1234'
  });
  assert.strictEqual(missingStoreAttempt.ok, false, 'CRITICAL-1: Missing storeState must fail closed');
  assert.strictEqual(missingStoreAttempt.status, 503);

  // CRITICAL-1: adminSaltedPinHash + store-wide custom Admin PIN check prevents 1234 bypass on second Admin record
  const adminSaltedHash = crypto.createHash('sha256').update(`7412:${salt}:billnaw_pin_v2`).digest('hex');
  const saltedProfileStore = {
    profile: { adminPinSalt: salt, adminSaltedPinHash: adminSaltedHash },
    staff: [{ id: 1, name: 'Admin1', role: 'Admin' }, { id: 2, name: 'Admin2', role: 'Admin' }]
  };
  assert.strictEqual(authService.issueStaffSessionTokenForStore({ authResult: ownerAuth, storeState: saltedProfileStore, pin: '7412' }).ok, true, 'adminSaltedPinHash must verify');
  assert.strictEqual(authService.issueStaffSessionTokenForStore({ authResult: ownerAuth, storeState: saltedProfileStore, pin: '1234' }).ok, false, 'Default 1234 must be rejected when adminSaltedPinHash is configured');

  // MEDIUM-2: Inactive / Suspended staff PINs must be rejected
  const inactiveStore = {
    profile: { adminPinHash: authService.hashStringServer('9090') },
    staff: [{ id: 9, name: 'FiredStaff', role: 'Manager', pin: '6161', status: 'Inactive' }]
  };
  const inactiveAttempt = authService.issueStaffSessionTokenForStore({
    authResult: ownerAuth,
    storeState: inactiveStore,
    pin: '6161',
    staffId: 9
  });
  assert.strictEqual(inactiveAttempt.ok, false, 'Inactive staff must not mint signed tokens');
  assert.strictEqual(inactiveAttempt.status, 401);

  // Non-admin PIN cannot elevate menu
  const badElevate = authService.issueStaffSessionTokenForStore({
    authResult: ownerAuth,
    storeState: mockStore,
    pin: '3344',
    staffId: 3,
    elevateMenu: true
  });
  assert.strictEqual(badElevate.ok, false, 'Floor Server PIN must not authorize menu elevation');
  assert.strictEqual(badElevate.status, 403);
  console.log('  ✅ PASS: Store staff token issuance, fail-closed storeState, inactive check & least-privilege menu elevation verified.');

  // -------------------------------------------------------------------------
  // 5. Endpoint Parity in server.js & netlify/functions/api.js
  // -------------------------------------------------------------------------
  console.log('\n📍 TEST 5: Express & Netlify endpoint + CORS parity');
  const serverSrc = fs.readFileSync(path.resolve(__dirname, '../server.js'), 'utf8');
  const netlifySrc = fs.readFileSync(path.resolve(__dirname, '../netlify/functions/api.js'), 'utf8');

  assert.ok(serverSrc.includes("'/api/auth/staff-token'"), 'server.js must mount POST /api/auth/staff-token');
  assert.ok(netlifySrc.includes("'/auth/staff-token'"), 'netlify/functions/api.js must mount POST /auth/staff-token');
  assert.ok(netlifySrc.includes('x-staff-token'), 'netlify/functions/api.js CORS must allow x-staff-token');
  assert.ok(netlifySrc.includes('x-staff-token-invalid'), 'netlify/functions/api.js must expose x-staff-token-invalid');
  assert.ok(serverSrc.includes('x-staff-token-invalid'), 'server.js must set x-staff-token-invalid on staff token 401');
  console.log('  ✅ PASS: Express and Netlify /api/auth/staff-token + CORS parity verified.');

  // -------------------------------------------------------------------------
  // 6. Client P1 Wiring + P2/P3 Introspection Fixes
  // -------------------------------------------------------------------------
  console.log('\n📍 TEST 6: Client P1 token wiring + P2/P3 fixes');
  const staffSrc = fs.readFileSync(path.resolve(__dirname, '../js/staff.js'), 'utf8');
  const coreSrc = fs.readFileSync(path.resolve(__dirname, '../js/core.js'), 'utf8');
  const cloudSyncSrc = fs.readFileSync(path.resolve(__dirname, '../js/cloud-sync.js'), 'utf8');
  const shopAuthSrc = fs.readFileSync(path.resolve(__dirname, '../js/shop-auth.js'), 'utf8');
  const dashSrc = fs.readFileSync(path.resolve(__dirname, '../js/dashboard.js'), 'utf8');

  // P1 client wiring + race/lifecycle hardening
  assert.ok(staffSrc.includes('function requestSignedStaffToken'), 'js/staff.js must define requestSignedStaffToken');
  assert.ok(staffSrc.includes('_staffTokenEpoch'), 'HIGH-2: js/staff.js must guard async staff token writes with epoch counters');
  assert.ok(staffSrc.includes("localStorage.removeItem('billnaw_staff_token')"), 'js/staff.js must clear billnaw_staff_token on lock/switch/logout');
  assert.ok(coreSrc.includes("headers.set('x-staff-token'"), 'js/core.js fetch interceptor must attach x-staff-token');
  assert.ok(coreSrc.includes('Staff PIN Required (Saved Locally)'), 'HIGH-2: dispatchBackendStoreSync must NOT force shop logout on x-staff-token-invalid 401');
  assert.ok(coreSrc.includes('preserveStaffToken: true'), 'HIGH-3: initStaffSystem must preserve valid signed staff token across 24h shift reload');
  assert.ok(cloudSyncSrc.includes('requestSignedStaffToken'), 'HIGH-3: js/cloud-sync.js confirmStaffProfilePin must mint signed staff token');
  assert.ok(cloudSyncSrc.includes('clearSignedStaffTokens'), 'HIGH-3: js/cloud-sync.js activateStaffProfileSession must clear prior staff tokens');
  assert.ok(shopAuthSrc.includes("'billnaw_staff_token'"), 'js/shop-auth.js clearAllTenantLocalData must wipe billnaw_staff_token');

  // P2: lockTerminal hides open operational modals while preserving security lockout overlays
  const lockFnStart = staffSrc.indexOf('function lockTerminal(');
  const lockFnEnd = staffSrc.indexOf('window.lockTerminal = lockTerminal;', lockFnStart);
  const lockFnBody = staffSrc.slice(lockFnStart, lockFnEnd);
  assert.ok(lockFnBody.includes('.modal-overlay'), 'P2: lockTerminal() must hide open non-auth .modal-overlay elements');
  assert.ok(lockFnBody.includes('deviceRevokedOverlay') && lockFnBody.includes('subscriptionRevokedOverlay'), 'LOW-1: lockTerminal() must preserve security lockout overlays');

  // P2: subscribeInvoicesCloudListener merges peer WhatsApp metadata
  const subInvStart = coreSrc.indexOf('function subscribeInvoicesCloudListener');
  const subInvEnd = coreSrc.indexOf('window.subscribeInvoicesCloudListener', subInvStart);
  const subInvBody = coreSrc.slice(subInvStart, subInvEnd);
  assert.ok(subInvBody.includes('_mergePeerOrderWhatsappMeta'), 'P2: subscribeInvoicesCloudListener must preserve peer WhatsApp metadata');

  // P3: openEditOrderModal uses String(o.id) === String(id)
  const editModalStart = dashSrc.indexOf('function openEditOrderModal(');
  const editModalBlock = dashSrc.slice(editModalStart, editModalStart + 450);
  assert.ok(editModalBlock.includes('String(o.id) === String(id)'), 'P3: openEditOrderModal must compare String(o.id) === String(id)');

  console.log('  ✅ PASS: Client P1 wiring & P2/P3 introspection fixes verified.');
  console.log('\n🎉 ALL P1 + P2 + P3 HARDENING TESTS PASSED!');
}

runTests().catch(err => {
  console.error('❌ TEST FAILED:', err);
  process.exit(1);
});
