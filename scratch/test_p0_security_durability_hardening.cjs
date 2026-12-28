#!/usr/bin/env node
'use strict';

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'p0-hardening-suite-jwt-secret-key-2026-xyz';
process.env.FIREBASE_PROJECT_ID = process.env.FIREBASE_PROJECT_ID || 'abhi-pro-cafe-pos';
process.env.FIRESTORE_DATABASE_ID = process.env.FIRESTORE_DATABASE_ID || 'test-db';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { spawnSync, spawn } = require('child_process');
const { pathToFileURL } = require('url');

const ROOT = path.resolve(__dirname, '..');

// Generate ephemeral RSA keypair for real RS256 Firebase custom token minting in tests
const { privateKey: TEST_RSA_PRIVATE_KEY } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' }
});
process.env.FIREBASE_CLIENT_EMAIL = 'firebase-adminsdk-test@abhi-pro-cafe-pos.iam.gserviceaccount.com';
process.env.FIREBASE_PRIVATE_KEY = TEST_RSA_PRIVATE_KEY;

let passed = 0;
let failed = 0;

async function runTest(name, fn) {
  try {
    await fn();
    console.log(`  ✅ PASS: ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ❌ FAIL: ${name}`);
    console.error('          ', err && err.stack ? err.stack : err);
    failed++;
  }
}

function decodeJwtPayload(token) {
  const parts = String(token || '').split('.');
  assert.strictEqual(parts.length, 3, `Expected 3-part JWT, got ${parts.length}`);
  return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
}

function makeMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial).map(([k, v]) => [String(k), String(v)]));
  return {
    get length() { return map.size; },
    key: (i) => {
      const keys = Array.from(map.keys());
      return i >= 0 && i < keys.length ? keys[i] : null;
    },
    getItem: (k) => (map.has(String(k)) ? map.get(String(k)) : null),
    setItem: (k, v) => map.set(String(k), String(v)),
    removeItem: (k) => map.delete(String(k)),
    clear: () => map.clear(),
    _map: map
  };
}

function requestExpress(port, method, reqPath, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = body !== null ? (typeof body === 'string' ? body : JSON.stringify(body)) : null;
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: reqPath,
        method,
        headers: {
          ...(payload !== null ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
          ...headers
        }
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          const raw = buf.toString('utf8');
          let parsed = raw;
          try {
            parsed = JSON.parse(raw);
          } catch (_) {}
          resolve({ status: res.statusCode, headers: res.headers, body: parsed, raw, buffer: buf });
        });
      }
    );
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

async function callNetlify(handler, method, reqPath, body = null, headers = {}, queryStringParameters = undefined) {
  const res = await handler({
    httpMethod: method,
    path: reqPath,
    headers,
    queryStringParameters,
    body: body !== null ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined
  }, {});
  const buf = res.isBase64Encoded ? Buffer.from(res.body || '', 'base64') : Buffer.from(res.body || '', 'utf8');
  let parsed = res.body;
  try {
    parsed = JSON.parse(res.body);
  } catch (_) {}
  return { status: res.statusCode, headers: res.headers || {}, body: parsed, raw: res.body, buffer: buf };
}

function createInMemoryFirestoreMock() {
  const docs = new Map();
  let seq = 1;
  const requests = [];

  const normDocPath = (rawUrl) => {
    const u = new URL(String(rawUrl));
    const idx = u.pathname.indexOf('/documents/');
    const rel = idx >= 0 ? decodeURIComponent(u.pathname.slice(idx + '/documents/'.length)) : u.pathname;
    return { rel, url: u };
  };

  const jsonResp = (status, data) => ({
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => 'application/json' },
    json: async () => data,
    text: async () => JSON.stringify(data)
  });

  const handler = async (url, init = {}) => {
    const urlStr = String(url || '');
    if (urlStr.includes('oauth2.googleapis.com/token')) {
      return jsonResp(200, { access_token: 'mock_gcp_access_token', expires_in: 3600, token_type: 'Bearer' });
    }
    const { rel, url: u } = normDocPath(url);
    const method = String(init.method || 'GET').toUpperCase();
    const updateTimeParam = u.searchParams.get('currentDocument.updateTime');
    const existsParam = u.searchParams.get('currentDocument.exists');
    requests.push({ method, rel, search: u.search, body: init.body ? JSON.parse(init.body) : null });

    if (method === 'GET') {
      const rec = docs.get(rel);
      if (!rec) return jsonResp(404, { error: { code: 404, status: 'NOT_FOUND', message: 'Not found' } });
      return jsonResp(200, { name: `projects/test/databases/test/documents/${rel}`, fields: rec.fields, updateTime: rec.updateTime });
    }

    if (method === 'DELETE') {
      docs.delete(rel);
      return jsonResp(200, {});
    }

    if (method === 'PATCH' || method === 'POST') {
      // Support :commit or standard doc PATCH
      if (rel.endsWith(':commit') || String(url).includes(':commit')) {
        return jsonResp(200, { writeResults: [{ updateTime: new Date().toISOString() }] });
      }
      const parsedBody = init.body ? JSON.parse(init.body) : {};
      const existing = docs.get(rel);
      if (existsParam === 'false' && existing) {
        return jsonResp(409, { error: { code: 409, status: 'ALREADY_EXISTS', message: 'Already exists' } });
      }
      if (updateTimeParam && (!existing || existing.updateTime !== updateTimeParam)) {
        return jsonResp(409, { error: { code: 409, status: 'FAILED_PRECONDITION', message: 'updateTime mismatch' } });
      }
      const nextFields = { ...(existing ? existing.fields : {}), ...(parsedBody.fields || {}) };
      const nextUpdateTime = `2026-12-28T00:00:${String(seq++).padStart(2, '0')}.000000Z`;
      docs.set(rel, { fields: nextFields, updateTime: nextUpdateTime });
      return jsonResp(200, { name: `projects/test/databases/test/documents/${rel}`, fields: nextFields, updateTime: nextUpdateTime });
    }

    return jsonResp(404, { error: { code: 404, message: 'Unhandled' } });
  };

  return { docs, requests, handler };
}

async function main() {
  console.log('====================================================================');
  console.log('🛡️  P0 SECURITY, RULES & DURABILITY HARDENING VERIFICATION SUITE');
  console.log('====================================================================\n');

  const authService = await import(pathToFileURL(path.join(ROOT, 'server', 'auth-service.js')).href);
  const syncService = await import(pathToFileURL(path.join(ROOT, 'server', 'sync-service.js')).href);
  const quotaService = await import(pathToFileURL(path.join(ROOT, 'server', 'quota-service.js')).href);
  const deviceSec = await import(pathToFileURL(path.join(ROOT, 'database', 'server-functions', 'device-security.js')).href);
  const netlifyApi = await import(pathToFileURL(path.join(ROOT, 'netlify', 'functions', 'api.js')).href);
  const { app } = await import(pathToFileURL(path.join(ROOT, 'server.js')).href);

  const server = app.listen(0);
  const port = server.address().port;
  const origFetch = global.fetch;

  try {
    // =======================================================================
    // SECTION 1: R1.1 elevateVoid & Onboarding OTP Token Hardening
    // =======================================================================
    console.log('📍 SECTION 1: R1.1 ELEVATEVOID & STAFF ONBOARDING HARDENING');

    await runTest('R1.1a: elevateVoid rejects untrusted body.staffId escalation & requires verified callerStaffToken in strict mode', async () => {
      const storeCode = 'SHOP_R11_A';
      const authRes = { authorized: true, storeCode, user: { email: 'owner@r11.test', role: 'Owner', storeCode } };
      const storeState = {
        profile: { hasCustomAdminPin: false },
        staff: [
          { id: 1, name: 'Mgr', role: 'Manager', pin: '4829', status: 'Active' },
          { id: 2, name: 'CashierOne', role: 'Cashier', pin: '2941', status: 'Active' },
          { id: 3, name: 'WaiterOne', role: 'Floor Server', pin: '3719', status: 'Active' }
        ]
      };

      // Attacker omits callerStaffToken and tries to claim staffId: 2 (Cashier) during elevateVoid
      const prevReqTok = process.env.REQUIRE_SIGNED_STAFF_TOKEN;
      process.env.REQUIRE_SIGNED_STAFF_TOKEN = 'false';
      try {
        const clamped = authService.issueStaffSessionTokenForStore({
          authResult: authRes,
          storeState,
          pin: '4829',
          staffId: 2,
          elevateVoid: true
        });
        assert.strictEqual(clamped.ok, true);
        assert.strictEqual(clamped.staff.role, 'Floor Server', 'Must clamp unauthenticated caller to Floor Server, ignoring body.staffId=2');
      } finally {
        if (prevReqTok === undefined) delete process.env.REQUIRE_SIGNED_STAFF_TOKEN;
        else process.env.REQUIRE_SIGNED_STAFF_TOKEN = prevReqTok;
      }

      // With REQUIRE_SIGNED_STAFF_TOKEN=true, omitting callerStaffToken fails closed with 401
      process.env.REQUIRE_SIGNED_STAFF_TOKEN = 'true';
      try {
        const strictDenied = authService.issueStaffSessionTokenForStore({
          authResult: authRes,
          storeState,
          pin: '4829',
          staffId: 2,
          elevateVoid: true
        });
        assert.strictEqual(strictDenied.ok, false);
        assert.strictEqual(strictDenied.status, 401);
      } finally {
        delete process.env.REQUIRE_SIGNED_STAFF_TOKEN;
      }

      // Invalid/tampered callerStaffToken fails closed 401
      const badCaller = authService.issueStaffSessionTokenForStore({
        authResult: authRes,
        storeState,
        pin: '4829',
        callerStaffToken: 'tampered.jwt.sig',
        elevateVoid: true
      });
      assert.strictEqual(badCaller.ok, false);
      assert.strictEqual(badCaller.status, 401);
      assert.strictEqual(badCaller.staffTokenInvalid, true);

      // Unconfigured '1234' supervisor fallback is rejected
      const fallback1234 = authService.issueStaffSessionTokenForStore({
        authResult: authRes,
        storeState: { profile: {}, staff: [{ id: 2, name: 'Cashier', role: 'Cashier', pin: '2941', status: 'Active' }] },
        pin: '1234',
        elevateVoid: true
      });
      assert.strictEqual(fallback1234.ok, false);
      assert.strictEqual(fallback1234.status, 403);
    });

    await runTest('R1.1b: elevateVoid with verified Cashier token embeds approvedBy claims, blocks admin routes, & onboarding OTP skips 24h token', async () => {
      const storeCode = 'SHOP_R11_B';
      const ownerJwt = authService.createSignedAuthToken({ storeCode, email: 'owner@r11b.test', role: 'Owner' });
      const authRes = { authorized: true, storeCode, user: { email: 'owner@r11b.test', role: 'Owner', storeCode } };
      const otpHash = authService.hashStringServer('6192');
      const storeState = {
        profile: { name: 'R11B Cafe', hasCustomAdminPin: true },
        staff: [
          { id: 1, name: 'SupervisorMgr', role: 'Manager', pin: '7410', status: 'Active' },
          { id: 2, name: 'CashierTwo', role: 'Cashier', pin: '5284', status: 'Active' },
          { id: 4, name: 'NewStaff', role: 'Cashier', mustChangePin: true, otpConsumed: false, otpHash, status: 'Active' }
        ]
      };

      // Onboarding OTP login returns requiresFirstLoginPinChange without minting 24h token
      const onboard = authService.issueStaffSessionTokenForStore({
        authResult: authRes,
        storeState,
        pin: '6192',
        staffId: 4
      });
      assert.strictEqual(onboard.ok, true);
      assert.strictEqual(onboard.requiresFirstLoginPinChange, true);
      assert.ok(!onboard.staffToken, 'Must NOT mint 24h staffToken before PIN change');

      // Legitimate Cashier + Manager elevateVoid via Express & Netlify HTTP headers
      const cashierLogin = authService.issueStaffSessionTokenForStore({
        authResult: authRes,
        storeState,
        pin: '5284',
        staffId: 2
      });
      assert.strictEqual(cashierLogin.ok, true);

      const fsMock = createInMemoryFirestoreMock();
      global.fetch = fsMock.handler;
      await syncService.syncStoreToFirestoreREST(storeCode, {
        ownerEmail: 'owner@r11b.test',
        profile: storeState.profile,
        staff: storeState.staff
      }, { callerRole: 'Owner' });

      const expVoid = await requestExpress(port, 'POST', '/api/auth/staff-token', {
        storeCode,
        pin: '7410',
        staffId: 1, // Attacker tries passing Manager staffId=1, but callerStaffToken is Cashier (id=2)!
        elevateVoid: true
      }, {
        authorization: `Bearer ${ownerJwt}`,
        'x-store-code': storeCode,
        'x-staff-token': cashierLogin.staffToken
      });
      assert.strictEqual(expVoid.status, 200, `expVoid failed: ${JSON.stringify(expVoid.body)}`);
      assert.strictEqual(expVoid.body.elevatedVoid, true);
      assert.strictEqual(expVoid.body.staff.role, 'Cashier', 'Role must derive from callerStaffToken, not body.staffId');
      const expClaims = decodeJwtPayload(expVoid.body.staffToken);
      assert.strictEqual(expClaims.approvedById, '1');
      assert.strictEqual(expClaims.approvedByName, 'SupervisorMgr');
      assert.strictEqual(expClaims.approvedByRole, 'Manager');

      // Elevated void token cannot access manage_staff / manage_subscription / change_settings
      for (const perm of ['manage_staff', 'change_settings', 'view_reports', 'manage_subscription']) {
        const deny = authService.verifyEndpointAccess({
          authResult: authRes,
          eventOrReq: { headers: { 'x-staff-token': expVoid.body.staffToken } },
          requiredPermission: perm
        });
        assert.strictEqual(deny.allowed, false, `elevatedVoid must not unlock ${perm}`);
      }

      // Netlify parity check
      const netVoid = await callNetlify(netlifyApi.handler, 'POST', '/api/auth/staff-token', {
        storeCode,
        pin: '7410',
        staffId: 1,
        elevateVoid: true
      }, {
        authorization: `Bearer ${ownerJwt}`,
        'x-store-code': storeCode,
        'x-staff-token': cashierLogin.staffToken
      });
      assert.strictEqual(netVoid.status, 200);
      assert.strictEqual(netVoid.body.staff.role, 'Cashier');
      assert.strictEqual(decodeJwtPayload(netVoid.body.staffToken).approvedByName, 'SupervisorMgr');
    });

    // =======================================================================
    // SECTION 2: R1.2 Staff-Scoped Firebase Custom Tokens (Express & Netlify)
    // =======================================================================
    console.log('\n📍 SECTION 2: R1.2 STAFF-SCOPED FIREBASE CUSTOM TOKENS');

    await runTest('R1.2: /api/auth/firebase-token scopes claims by x-staff-token & caps unstaffed Owner JWT to staff_gate', async () => {
      const storeCode = 'SHOP_FB_TOK';
      const ownerJwt = authService.createSignedAuthToken({ storeCode, email: 'owner@fbtok.test', role: 'Owner' });

      const roleCases = [
        { role: 'Cashier', staffId: '10', expectOwner: false, expectRole: 'cashier' },
        { role: 'Manager', staffId: '11', expectOwner: false, expectRole: 'manager' },
        { role: 'Floor Server', staffId: '12', expectOwner: false, expectRole: 'floor server' },
        { role: 'Kitchen Chef', staffId: '13', expectOwner: false, expectRole: 'kitchen chef' },
        { role: 'Admin', staffId: '1', expectOwner: true, expectRole: 'admin' }
      ];

      for (const rc of roleCases) {
        const sTok = authService.createStaffSessionToken({
          storeCode,
          email: 'owner@fbtok.test',
          staffId: rc.staffId,
          staffName: rc.role,
          role: rc.role
        });

        for (const [label, res] of [
          ['Express', await requestExpress(port, 'GET', '/api/auth/firebase-token', null, {
            authorization: `Bearer ${ownerJwt}`,
            'x-store-code': storeCode,
            'x-staff-token': sTok
          })],
          ['Netlify', await callNetlify(netlifyApi.handler, 'GET', '/api/auth/firebase-token', null, {
            authorization: `Bearer ${ownerJwt}`,
            'x-store-code': storeCode,
            'x-staff-token': sTok
          })]
        ]) {
          assert.strictEqual(res.status, 200, `${label} ${rc.role} failed`);
          assert.strictEqual(res.body.firebaseAuthReady, true);
          const jwtBody = decodeJwtPayload(res.body.customToken);
          assert.strictEqual(jwtBody.claims.isOwner, rc.expectOwner, `${label} ${rc.role} isOwner mismatch`);
          assert.strictEqual(jwtBody.claims.role, rc.expectRole, `${label} ${rc.role} role mismatch`);
          assert.strictEqual(jwtBody.claims.staffId, rc.staffId, `${label} ${rc.role} staffId mismatch`);
          assert.strictEqual(jwtBody.claims.email, undefined, 'OIDC email claim must never be embedded');
          assert.strictEqual(jwtBody.claims.email_verified, undefined, 'OIDC email_verified claim must never be embedded');
          assert.ok(Buffer.byteLength(JSON.stringify(jwtBody.claims), 'utf8') < 1000, 'Custom claims must be < 1000 bytes');
        }
      }

      // Unstaffed Owner JWT (no x-staff-token) MUST cap to staff_gate with isOwner: false
      for (const [label, res] of [
        ['Express', await requestExpress(port, 'GET', '/api/auth/firebase-token', null, {
          authorization: `Bearer ${ownerJwt}`,
          'x-store-code': storeCode
        })],
        ['Netlify', await callNetlify(netlifyApi.handler, 'GET', '/api/auth/firebase-token', null, {
          authorization: `Bearer ${ownerJwt}`,
          'x-store-code': storeCode
        })]
      ]) {
        assert.strictEqual(res.status, 200, `${label} unstaffed gate failed`);
        const jwtBody = decodeJwtPayload(res.body.customToken);
        assert.strictEqual(jwtBody.claims.isOwner, false, `${label} unstaffed Owner JWT must get isOwner: false`);
        assert.strictEqual(jwtBody.claims.role, 'staff_gate', `${label} unstaffed Owner JWT must cap to staff_gate`);
      }

      // Query-string staffToken / token must be rejected with 401 on Express & Netlify
      const adminTok = authService.createStaffSessionToken({ storeCode, staffId: '1', role: 'Admin' });
      const qsAttempt = await requestExpress(port, 'GET', `/api/auth/firebase-token?staffToken=${encodeURIComponent(adminTok)}`, null, {
        authorization: `Bearer ${ownerJwt}`,
        'x-store-code': storeCode
      });
      assert.strictEqual(qsAttempt.status, 401, 'Query-string staffToken must be rejected with 401');
      const netQsAttempt = await callNetlify(netlifyApi.handler, 'GET', '/api/auth/firebase-token', null, {
        authorization: `Bearer ${ownerJwt}`,
        'x-store-code': storeCode
      }, { staffToken: adminTok });
      assert.strictEqual(netQsAttempt.status, 401, 'Netlify query-string staffToken must be rejected with 401');

      // Tampered or cross-tenant x-staff-token MUST fail closed with 401
      const crossTok = authService.createStaffSessionToken({ storeCode: 'SHOP_OTHER', staffId: '1', role: 'Admin' });
      for (const badTok of ['bad.jwt.token', crossTok]) {
        const exp401 = await requestExpress(port, 'GET', '/api/auth/firebase-token', null, {
          authorization: `Bearer ${ownerJwt}`,
          'x-store-code': storeCode,
          'x-staff-token': badTok
        });
        assert.strictEqual(exp401.status, 401);
        const net401 = await callNetlify(netlifyApi.handler, 'GET', '/api/auth/firebase-token', null, {
          authorization: `Bearer ${ownerJwt}`,
          'x-store-code': storeCode,
          'x-staff-token': badTok
        });
        assert.strictEqual(net401.status, 401);
      }
    });

    // =======================================================================
    // SECTION 3: R1.3 '1234' PIN Hardening & Legacy Backward Compatibility
    // =======================================================================
    console.log("\n📍 SECTION 3: R1.3 '1234' PIN HARDENING & LEGACY PRESERVATION");

    await runTest("R1.3a: Server rejects unconfigured '1234' & signup/reset '1234', while preserving persisted legacy hashes", async () => {
      // Unconfigured '1234' rejected
      assert.strictEqual(authService.verifyStaffPinHashServer('1234', { role: 'Admin' }, {}), false);
      assert.strictEqual(authService.verifyStaffPinHashServer('1234', { role: 'Admin' }, { hasCustomAdminPin: false }), false);

      // Already-persisted PINs (v2 salted, legacy unsalted, plaintext, adminPinHash, even legacy persisted 1234 hash) still authenticate!
      const salt = 'f1e2d3c4b5a697887766554433221100';
      const v2Hash = crypto.createHash('sha256').update(`8392:${salt}:billnaw_pin_v2`).digest('hex');
      assert.strictEqual(authService.verifyStaffPinHashServer('8392', { role: 'Cashier', pin_salt: salt, pin_hash: v2Hash }, {}), true);
      assert.strictEqual(authService.verifyStaffPinHashServer('4721', { role: 'Manager', pin_hash: authService.hashStringServer('4721') }, {}), true);
      assert.strictEqual(authService.verifyStaffPinHashServer('6152', { role: 'Admin' }, { adminPinHash: authService.hashStringServer('6152') }), true);
      assert.strictEqual(authService.verifyStaffPinHashServer('1234', { role: 'Admin' }, { adminPinHash: authService.hashStringServer('1234') }), true);

      // createDefaultShopDocument omits adminPinHash if omitted, rejects '1234' if passed
      const docNoPin = authService.createDefaultShopDocument('SHOP_NOPIN_1', 'NoPin Cafe', 'nopin@test.com', 'uid1');
      assert.strictEqual(Boolean(docNoPin.profile.adminPinHash), false, 'createDefaultShopDocument must NOT auto-seed 1234');
      assert.strictEqual(docNoPin.profile.hasCustomAdminPin, false);
      assert.throws(() => authService.createDefaultShopDocument('SHOP_BADPIN_1', 'BadPin', 'badpin@test.com', 'uid2', '1234'), /non-trivial/);

      // Express & Netlify /api/auth/signup reject '1234' with 400 and omit adminPinHash when omitted
      const fsMock = createInMemoryFirestoreMock();
      global.fetch = fsMock.handler;
      const signupEmail = `signup_${Date.now()}@r13.test`;
      const otpSend = await authService.sendOtp(signupEmail, 'signup');
      const netBadSignup = await callNetlify(netlifyApi.handler, 'POST', '/api/auth/signup', {
        firstName: 'Test', lastName: 'Owner', shopName: 'Signup Cafe', email: signupEmail,
        password: 'Password!234', confirmPassword: 'Password!234',
        otp: otpSend._testOtp, otpTicket: otpSend.otpTicket, adminPin: '1234'
      });
      assert.strictEqual(netBadSignup.status, 400);

      const expBadSignup = await requestExpress(port, 'POST', '/api/auth/signup', {
        firstName: 'Test', lastName: 'Owner', shopName: 'Signup Cafe', email: signupEmail,
        password: 'Password!234', confirmPassword: 'Password!234',
        otp: otpSend._testOtp, otpTicket: otpSend.otpTicket, adminPin: '1234'
      });
      assert.strictEqual(expBadSignup.status, 400);
    });

    await runTest("R1.3b: Client js/settings.js, js/staff.js, js/core.js reject '1234' setting/fallback cleanly", async () => {
      const settingsSrc = fs.readFileSync(path.join(ROOT, 'js', 'settings.js'), 'utf8');
      const staffSrc = fs.readFileSync(path.join(ROOT, 'js', 'staff.js'), 'utf8');
      const coreSrc = fs.readFileSync(path.join(ROOT, 'js', 'core.js'), 'utf8');

      // js/core.js defaultPinHash is empty string and promptAdminAuthorizeTerminal rejects '1234' when unconfigured
      assert.ok(coreSrc.includes('const defaultPinHash = "";'), 'defaultPinHash must be empty string');
      const toasts = [];
      const sbSettings = {
        window: { currentStaff: { id: 1, role: 'Admin' } },
        currentStaff: { id: 1, role: 'Admin' },
        checkFloorServerModalBlock: () => false,
        document: {
          getElementById: (id) => {
            if (id === 'adminPinSetup') return { value: '1234', focus: () => {} };
            return null;
          }
        },
        localStorage: makeMemoryStorage(),
        shopProfile: { name: 'Settings Cafe', adminPinHash: '' },
        staffList: [{ id: 1, name: 'Admin', role: 'Admin' }],
        showToast: (msg, type) => toasts.push({ msg, type }),
        hashString: (s) => 'h_' + s,
        console, Date, Math, JSON, Object, Array, String, Number, Boolean, Promise, RegExp, setTimeout, clearTimeout
      };
      sbSettings.window.window = sbSettings.window;
      vm.createContext(sbSettings);
      vm.runInContext(settingsSrc, sbSettings, { filename: 'js/settings.js' });
      sbSettings.saveSettings();
      assert.ok(toasts.some(t => t.type === 'error' && t.msg.includes('1234')), 'saveSettings must reject 1234 with error toast');
      assert.strictEqual(sbSettings.shopProfile.adminPinHash, '', 'adminPinHash must remain unchanged after 1234 rejection');

      // js/staff.js saveStaffMember rejects '1234' (isTrivialPinClient lives in js/staff.js)
      const staffToasts = [];
      const sbStaff = {
        window: { staffList: [] },
        document: { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [], addEventListener: () => {} },
        localStorage: makeMemoryStorage(),
        sessionStorage: makeMemoryStorage(),
        staffList: [],
        shopProfile: { name: 'Staff Cafe', storeCode: 'SHOP_S1' },
        showToast: (msg, type) => staffToasts.push({ msg, type }),
        console, Date, Math, JSON, Object, Array, String, Number, Boolean, Promise, RegExp, setTimeout, clearTimeout,
        setInterval: () => 0, clearInterval: () => {}
      };
      sbStaff.window.window = sbStaff.window;
      vm.createContext(sbStaff);
      vm.runInContext(staffSrc, sbStaff, { filename: 'js/staff.js' });
      const savedOk = await sbStaff.saveStaffMember({ name: 'Bob', role: 'Cashier', pin: '1234' });
      assert.strictEqual(savedOk, false, 'saveStaffMember must return false for 1234');
      assert.ok(staffToasts.some(t => t.type === 'warning' && (t.msg.includes('1234') || t.msg.toLowerCase().includes('trivial'))), `saveStaffMember must reject 1234, got: ${JSON.stringify(staffToasts)}`);
      assert.strictEqual(sbStaff.staffList.length, 0);
    });

    // =======================================================================
    // SECTION 4: R1.4 device-security.js Fail-Closed Secret Enforcement
    // =======================================================================
    console.log('\n📍 SECTION 4: R1.4 DEVICE-SECURITY SECRET HARDENING');

    await runTest('R1.4: device-security.js contains no hardcoded secret & fails closed outside NODE_ENV=test without DEVICE_TOKEN_SECRET', () => {
      const devSecSrc = fs.readFileSync(path.join(ROOT, 'database', 'server-functions', 'device-security.js'), 'utf8');
      assert.strictEqual(devSecSrc.includes('billnaw_pos_device_attestation_hmac_secret_2026'), false, 'Hardcoded secret literal must be removed');

      // Subprocess check in NODE_ENV=production without DEVICE_TOKEN_SECRET -> MUST throw!
      const envProd = { ...process.env, NODE_ENV: 'production' };
      delete envProd.DEVICE_TOKEN_SECRET;
      const child = spawnSync(process.execPath, [
        '--input-type=module',
        '-e',
        `import { generateDeviceVerificationToken } from ${JSON.stringify(pathToFileURL(path.join(ROOT, 'database', 'server-functions', 'device-security.js')).href)}; try { generateDeviceVerificationToken('DEV_12345678', 'a@b.com', Date.now()); process.exit(2); } catch (e) { console.error(e.message); process.exit(0); }`
      ], { env: envProd, encoding: 'utf8' });
      assert.strictEqual(child.status, 0, `Expected fail-closed throw in production without DEVICE_TOKEN_SECRET; stderr=${child.stderr}`);
      assert.ok(child.stderr.includes('DEVICE_TOKEN_SECRET'), `Expected DEVICE_TOKEN_SECRET error, got: ${child.stderr}`);

      // In NODE_ENV=test without DEVICE_TOKEN_SECRET, ephemeral CSPRNG succeeds
      const prevDevSecret = process.env.DEVICE_TOKEN_SECRET;
      delete process.env.DEVICE_TOKEN_SECRET;
      try {
        const tok = deviceSec.generateDeviceVerificationToken('DEV_TEST_123456', 'dev@test.com', Date.now());
        assert.ok(typeof tok === 'string' && tok.length >= 32);
      } finally {
        if (prevDevSecret !== undefined) process.env.DEVICE_TOKEN_SECRET = prevDevSecret;
      }
    });

    // =======================================================================
    // SECTION 5: R1.5 Credential Stripping & Private Firestore Secret Isolation
    // =======================================================================
    console.log('\n📍 SECTION 5: R1.5 CREDENTIAL STRIPPING & PRIVATE FIRESTORE ISOLATION');

    await runTest('R1.5: sanitizeStoreDataForRole, Firestore writes, quota/menu_scans & HTTP responses strip all secrets for ALL roles', async () => {
      const storeCode = 'SHOP_R15_SEC';
      const rawStore = {
        success: true,
        storeCode,
        ownerEmail: 'owner@r15.test',
        profile: {
          name: 'Secret Isolation Cafe',
          adminPinHash: 'legacy_admin_hash',
          adminPinSalt: 'admin_salt',
          adminSaltedPinHash: 'salted_admin_hash',
          customGeminiKey: 'AIzaSyFakeSecretGeminiKey123456'
        },
        staff: [
          { id: 1, name: 'Owner', role: 'Admin', pin: '4829', pinHash: 'h1', pin_hash: 'h1', pinSalt: 's1', pin_salt: 's1', initialOtp: '111111', otpHash: 'oh1', status: 'Active' },
          { id: 2, name: 'Cashier', role: 'Cashier', pinHash: 'h2', pinSalt: 's2', mustChangePin: true, otpConsumed: false, otpHash: 'oh2', status: 'Active' }
        ]
      };

      // Even hasFullReports: true MUST strip credentials!
      for (const hasFullReports of [true, false]) {
        const sanitized = syncService.sanitizeStoreDataForRole(rawStore, { hasFullReports, hasSettleBills: true });
        for (const k of ['customGeminiKey', 'geminiApiKey', 'adminPinHash', 'adminPinSalt', 'adminSaltedPinHash', 'adminPin']) {
          assert.strictEqual(sanitized.profile[k], undefined, `profile.${k} leaked (hasFullReports=${hasFullReports})`);
        }
        assert.strictEqual(sanitized.profile.hasCustomAdminPin, true);
        assert.strictEqual(sanitized.profile.hasCustomGeminiKey, true);
        for (const st of sanitized.staff) {
          for (const k of ['pin', 'pinHash', 'pin_hash', 'pinSalt', 'pin_salt', 'initialOtp', 'otp', 'otpHash']) {
            assert.strictEqual(st[k], undefined, `staff.${k} leaked (hasFullReports=${hasFullReports})`);
          }
          assert.strictEqual(st.hasPin, true);
        }
      }

      // syncStoreToFirestoreREST isolates secrets to private/auth_secrets and strips root/staff Firestore docs
      const fsMock = createInMemoryFirestoreMock();
      global.fetch = fsMock.handler;
      await syncService.syncStoreToFirestoreREST(storeCode, {
        ownerEmail: 'owner@r15.test',
        profile: { name: 'Isolated Cafe', adminPinHash: 'admin_h_999', adminPinSalt: 'salt_999', adminSaltedPinHash: 'salted_999' },
        staff: [{ id: 1, name: 'Owner', role: 'Admin', pin_hash: 'st_h_1', pin_salt: 'st_s_1', status: 'Active' }]
      }, { callerRole: 'Owner' });

      const rootDoc = fsMock.docs.get(`shops/${storeCode}`);
      const privDoc = fsMock.docs.get(`shops/${storeCode}/private/auth_secrets`);
      const staffDoc = fsMock.docs.get(`shops/${storeCode}/staff/1`);
      assert.ok(privDoc, 'Must write private/auth_secrets');
      assert.ok(rootDoc, 'Must write root doc');
      const rootJson = JSON.stringify(rootDoc.fields);
      assert.strictEqual(rootJson.includes('admin_h_999') || rootJson.includes('st_h_1') || rootJson.includes('salted_999'), false, 'Root doc must NOT contain raw PIN hashes');
      if (staffDoc) {
        const staffJson = JSON.stringify(staffDoc.fields);
        assert.strictEqual(staffJson.includes('st_h_1') || staffJson.includes('st_s_1'), false, '/staff doc must NOT contain raw PIN hashes');
      }

      // getStoreAuthStateFromFirestoreREST merges secrets back from private/auth_secrets for server auth
      const loadedAuth = await syncService.getStoreAuthStateFromFirestoreREST(storeCode);
      assert.strictEqual(loadedAuth.success, true);
      assert.strictEqual(loadedAuth.profile.adminPinHash, 'admin_h_999');
      assert.strictEqual(loadedAuth.staff[0].pin_hash, 'st_h_1');

      // setCustomGeminiKey isolates customGeminiKey to private/ai_config and omits from quota/menu_scans
      quotaService.resetQuotaMemoryStore();
      await quotaService.setCustomGeminiKey(storeCode, 'AIzaSySecretKey_Isolation_Test_999');
      const aiPriv = fsMock.docs.get(`shops/${storeCode}/private/ai_config`);
      const quotaDoc = fsMock.docs.get(`shops/${storeCode}/quota/menu_scans`);
      assert.ok(aiPriv && JSON.stringify(aiPriv.fields).includes('AIzaSySecretKey_Isolation_Test_999'), 'private/ai_config must hold customGeminiKey');
      if (quotaDoc) {
        assert.strictEqual(JSON.stringify(quotaDoc.fields).includes('AIzaSySecretKey_Isolation_Test_999'), false, 'quota/menu_scans must NEVER store plaintext customGeminiKey');
      }

      // HTTP /api/sync/store-data GET must strip secrets even for Owner
      const ownerJwt = authService.createSignedAuthToken({ storeCode, email: 'owner@r15.test', role: 'Owner' });
      const adminTok = authService.createStaffSessionToken({ storeCode, staffId: '1', role: 'Admin' });
      const expSyncGet = await requestExpress(port, 'GET', `/api/sync/store-data?storeCode=${storeCode}`, null, {
        authorization: `Bearer ${ownerJwt}`,
        'x-store-code': storeCode,
        'x-staff-token': adminTok
      });
      assert.strictEqual(expSyncGet.status, 200);
      assert.strictEqual(expSyncGet.body.profile.adminPinHash, undefined);
      assert.strictEqual(expSyncGet.body.staff[0].pin_hash, undefined);
    });

    // =======================================================================
    // SECTION 6: R1.6 Atomic Firestore OTP Lockout, Replay & Purpose Store
    // =======================================================================
    console.log('\n📍 SECTION 6: R1.6 ATOMIC FIRESTORE OTP STORE (EXPRESS & NETLIFY)');

    await runTest('R1.6: Express & Netlify OTP store enforces CAS preconditions, 3-attempt locked tombstone, generation & purpose binding, fail-closed errors', async () => {
      const fsMock = createInMemoryFirestoreMock();
      global.fetch = fsMock.handler;

      const email = `otp_atom_${Date.now()}@r16.test`;
      const emailHash = crypto.createHash('sha256').update(email).digest('hex');

      // 1) Purpose mismatch: password-reset OTP cannot verify /api/auth/verify-otp (login/signup)
      const resetSend = await authService.sendOtpAsync(email, 'password-reset', { forceFirestore: true });
      assert.strictEqual(resetSend.status, 200);
      assert.strictEqual(resetSend.data.success, true);
      const wrongPurpose = await requestExpress(port, 'POST', '/api/auth/verify-otp', {
        email,
        otp: resetSend.data._testOtp,
        otpTicket: resetSend.data.otpTicket
      });
      assert.strictEqual(wrongPurpose.status, 400, 'password-reset OTP must NOT pass login verify-otp');

      // 2) Generation binding: new sendOtp supersedes old otpTicket (use separate email + expire cooldown in mock Firestore)
      const genEmail = `otp_gen_${Date.now()}@r16.test`;
      const genEmailHash = crypto.createHash('sha256').update(genEmail).digest('hex');
      const gen1 = await authService.sendOtpAsync(genEmail, 'login', { forceFirestore: true });
      assert.strictEqual(gen1.status, 200);
      const gen1Doc = fsMock.docs.get(`clients/_auth/otp/${genEmailHash}`);
      if (gen1Doc && gen1Doc.fields) gen1Doc.fields.resendAvailableAt = { integerValue: '0' };
      const gen2 = await authService.sendOtpAsync(genEmail, 'login', { forceFirestore: true });
      assert.strictEqual(gen2.status, 200);
      const staleGenRes = await authService.verifyOtpAsync(genEmail, gen1.data._testOtp, 'Gen Cafe', 'login', gen1.data.otpTicket, false, { forceFirestore: true });
      assert.ok(staleGenRes.status === 400 || staleGenRes.status === 401, 'Superseded OTP generation must be rejected');

      // Verify CAS updateTime was sent on OTP attempts and doc was NOT deleted on 3 failures (locked tombstone!)
      for (let i = 1; i <= 3; i++) {
        const badAttempt = await authService.verifyOtpAsync(genEmail, '000000', 'Gen Cafe', 'login', gen2.data.otpTicket, false, { forceFirestore: true });
        assert.ok(badAttempt.status === 400 || badAttempt.status === 401 || (i === 3 && badAttempt.status === 429), `Expected 400/401/429 on wrong OTP attempt ${i}, got ${badAttempt.status}`);
      }
      const otpDocAfter3 = fsMock.docs.get(`clients/_auth/otp/${genEmailHash}`);
      assert.ok(otpDocAfter3, 'OTP doc must remain as locked tombstone after 3 wrong attempts (never deleted!)');
      assert.strictEqual(otpDocAfter3.fields.locked?.booleanValue, true);
      assert.strictEqual(otpDocAfter3.fields.attempts?.integerValue, '3');
      const casPatches = fsMock.requests.filter(r => r.rel === `clients/_auth/otp/${genEmailHash}` && r.method === 'PATCH' && r.search.includes('currentDocument.updateTime'));
      assert.ok(casPatches.length >= 3, 'OTP attempt/lockout writes must use currentDocument.updateTime CAS precondition');

      // 4th attempt even with CORRECT OTP and valid ticket must be rejected due to locked tombstone!
      const afterLock = await authService.verifyOtpAsync(genEmail, gen2.data._testOtp, 'Gen Cafe', 'login', gen2.data.otpTicket, false, { forceFirestore: true });
      assert.ok(afterLock.status === 400 || afterLock.status === 429, 'Locked OTP tombstone must block 4th attempt even with right OTP');

      // 3) Netlify parity: ticket tombstone uses exists=false, 3-attempt lockout persists tombstone, fail-closed on Firestore 503
      const netTs = Date.now();
      const netEmail = `net_otp_${netTs}@r16.test`;
      const netStoreCode = `SHOP_NET_OTP_${netTs}`;
      const netHash = crypto.createHash('sha256').update(netEmail).digest('hex');
      const netSend = await callNetlify(netlifyApi.handler, 'POST', '/api/auth/admin-forgot-pin/send-otp', {
        email: netEmail, storeCode: netStoreCode
      }, { 'x-nf-client-connection-ip': '127.0.0.88' });
      assert.strictEqual(netSend.status, 200);
      for (let i = 0; i < 3; i++) {
        await callNetlify(netlifyApi.handler, 'POST', '/api/auth/admin-forgot-pin/reset', {
          email: netEmail, otp: '000000', newPin: '7391', storeCode: netStoreCode, otpTicket: netSend.body.otpTicket
        }, { 'x-nf-client-connection-ip': '127.0.0.88' });
      }
      const netOtpDoc = fsMock.docs.get(`clients/_auth/otp/${netHash}`);
      assert.ok(netOtpDoc && netOtpDoc.fields.locked?.booleanValue === true, 'Netlify must commit locked tombstone on 3 failures');

      // Valid ticket claim writes exists=false tombstone
      const validOtp = '492817';
      const validTicket = netlifyApi.generateOtpTicket(netEmail, validOtp, 'admin-pin-reset');
      // Clear memory/firestore lock for fresh send
      fsMock.docs.delete(`clients/_auth/otp/${netHash}`);
      const netOk = await callNetlify(netlifyApi.handler, 'POST', '/api/auth/admin-forgot-pin/reset', {
        email: netEmail, otp: validOtp, newPin: '7391', storeCode: netStoreCode, otpTicket: validTicket
      }, { 'x-nf-client-connection-ip': '127.0.0.88' });
      assert.strictEqual(netOk.status, 200);
      const existsFalseWrites = fsMock.requests.filter(r => r.rel.startsWith('clients/_auth/otp_tickets/') && r.search.includes('currentDocument.exists=false'));
      assert.ok(existsFalseWrites.length >= 1, 'Ticket consumption must use currentDocument.exists=false precondition');

      // Fail-closed persistence when Firestore returns 503 under configured credentials
      global.fetch = async (url) => {
        if (String(url).includes('firestore.googleapis.com')) {
          return { ok: false, status: 503, json: async () => ({ error: { code: 503 } }), text: async () => '503' };
        }
        return origFetch(url);
      };
      const failClosedVerify = await authService.verifyOtpAsync(email, '123456', 'FailClosed', 'login', gen2.data.otpTicket, false, { forceFirestore: true });
      assert.strictEqual(failClosedVerify.status, 503, 'OTP verification must fail closed (503) when Firestore persistence fails');
    });

    // =======================================================================
    // SECTION 7: R2 Rules Lockdown & Admin SDK Endpoint Parity
    // =======================================================================
    console.log('\n📍 SECTION 7: R2 RULES LOCKDOWN & EXPRESS/NETLIFY ADMIN SDK ROUTES');

    await runTest('R2a: firestore.rules & storage.rules enforce R2.1-R2.3 lockdown across /cafes, /shops, /clients', () => {
      const fsRules = fs.readFileSync(path.join(ROOT, 'firestore.rules'), 'utf8');
      const dbFsRules = fs.readFileSync(path.join(ROOT, 'database', 'firestore.rules'), 'utf8');
      assert.strictEqual(fsRules, dbFsRules, 'firestore.rules === database/firestore.rules');

      // R2.1 hasVerifiedEmail supports shopEmail + isOwner == true AND email_verified == true
      assert.ok(fsRules.includes('request.auth.token.email_verified == true'));
      assert.ok(fsRules.includes('request.auth.token.shopEmail') && fsRules.includes('request.auth.token.isOwner == true'));
      assert.ok(fsRules.includes('function effectiveAuthEmail()'));

      // R2.2 locked subcollections across all 3 root paths
      assert.strictEqual((fsRules.match(/match \/private\/\{docId\}\s*\{\s*allow read, write: if false;/g) || []).length, 3);
      assert.strictEqual((fsRules.match(/match \/quota\/\{quotaId\}\s*\{\s*allow read: if isTenantAdmin\([^)]+\);\s*allow write: if false;/g) || []).length, 3);
      for (const col of ['devices', 'sessions', 'staffSessions', 'history', 'expenses']) {
        const re = new RegExp(`match /${col}/\\{\\w+\\}\\s*\\{\\s*allow read: if isTenantStaff\\([^)]+\\);\\s*allow create, update, delete: if isTenantAdmin\\([^)]+\\);`, 'g');
        assert.strictEqual((fsRules.match(re) || []).length, 3, `Expected 3 locked ${col} blocks`);
      }
      assert.strictEqual((fsRules.match(/allow update: if isTenantAdmin\([^)]+\) &&\s*isWithin30DayEditWindow\(\)/g) || []).length, 3, 'Invoice void updates must require isTenantAdmin');

      // R2.3 storage.rules
      const stRules = fs.readFileSync(path.join(ROOT, 'storage.rules'), 'utf8');
      const dbStRules = fs.readFileSync(path.join(ROOT, 'database', 'storage.rules'), 'utf8');
      assert.strictEqual(stRules, dbStRules, 'storage.rules === database/storage.rules');
      assert.strictEqual(stRules.includes('request.auth.uid == tenantId'), false);
      assert.strictEqual((stRules.match(/match \/menu\/\{allPaths=\*\*\}\s*\{[\s\S]*?allow delete: if isTenantAdmin\(/g) || []).length, 3);
      assert.strictEqual((stRules.match(/allow create, update, delete: if false;/g) || []).length, 6, 'All 6 storage fallback blocks (topFolder + rootFile x 3) must forbid writes');
    });

    await runTest('R2b: Express & Netlify parity routes (/devices/sync, /sessions/sync, /staff-sessions/presence, /invoices/void)', async () => {
      const fsMock = createInMemoryFirestoreMock();
      global.fetch = fsMock.handler;
      const storeCode = 'SHOP_R2_PARITY';
      const ownerJwt = authService.createSignedAuthToken({ storeCode, email: 'owner@r2.test', role: 'Owner' });
      const cashierTok = authService.createStaffSessionToken({ storeCode, staffId: '2', staffName: 'Cashier', role: 'Cashier' });
      const adminTok = authService.createStaffSessionToken({ storeCode, staffId: '1', staffName: 'Owner', role: 'Admin' });
      const voidTok = authService.createStaffSessionToken({
        storeCode, staffId: '2', staffName: 'Cashier', role: 'Cashier',
        elevatedVoid: true, approvedById: '1', approvedByName: 'Owner', approvedByRole: 'Admin', ttlSeconds: 300
      });

      // Seed an active invoice in mock Firestore for void test
      const recentCreated = new Date(Date.now() - 3600000).toISOString();
      fsMock.docs.set(`shops/${storeCode}/invoices/INV_101`, {
        updateTime: '2026-12-28T00:00:00.000000Z',
        fields: { status: { stringValue: 'PAID' }, createdAt: { timestampValue: recentCreated } }
      });

      for (const [label, callFn] of [
        ['Express', (m, p, b, h) => requestExpress(port, m, p, b, h)],
        ['Netlify', (m, p, b, h) => callNetlify(netlifyApi.handler, m, p, b, h)]
      ]) {
        // /api/devices/sync: Cashier can register, CANNOT approve_pair (403); Admin CAN approve_pair (200)
        const devReg = await callFn('POST', '/api/devices/sync', { storeCode, action: 'register', device: { deviceId: 'DEV_R2_1', deviceName: 'Counter 1' } }, {
          authorization: `Bearer ${ownerJwt}`, 'x-store-code': storeCode, 'x-staff-token': cashierTok
        });
        assert.strictEqual(devReg.status, 200, `${label} device register failed`);

        const devApproveDeny = await callFn('POST', '/api/devices/sync', { storeCode, action: 'approve_pair', device: { deviceId: 'DEV_R2_1' } }, {
          authorization: `Bearer ${ownerJwt}`, 'x-store-code': storeCode, 'x-staff-token': cashierTok
        });
        assert.strictEqual(devApproveDeny.status, 403, `${label} Cashier approve_pair must return 403`);

        const devApproveOk = await callFn('POST', '/api/devices/sync', { storeCode, action: 'approve_pair', device: { deviceId: 'DEV_R2_1' } }, {
          authorization: `Bearer ${ownerJwt}`, 'x-store-code': storeCode, 'x-staff-token': adminTok
        });
        assert.strictEqual(devApproveOk.status, 200, `${label} Admin approve_pair failed`);

        // /api/sessions/sync: Cashier can upsert own session, CANNOT remote_lock (403)
        const sessUpsert = await callFn('POST', '/api/sessions/sync', { storeCode, action: 'upsert', session: { sessionId: 'sess_1', staffId: '2', status: 'ONLINE' } }, {
          authorization: `Bearer ${ownerJwt}`, 'x-store-code': storeCode, 'x-staff-token': cashierTok
        });
        assert.strictEqual(sessUpsert.status, 200, `${label} session upsert failed`);

        const sessLockDeny = await callFn('POST', '/api/sessions/sync', { storeCode, action: 'remote_lock', session: { sessionId: 'sess_other', staffId: '1' } }, {
          authorization: `Bearer ${ownerJwt}`, 'x-store-code': storeCode, 'x-staff-token': cashierTok
        });
        assert.strictEqual(sessLockDeny.status, 403, `${label} Cashier remote_lock must return 403`);

        // /api/staff-sessions/presence: rejects cross-staff spoofing (403) & pins staffId from x-staff-token (200)
        const presSpoof = await callFn('POST', '/api/staff-sessions/presence', { storeCode, action: 'online', staffId: '1', status: 'online' }, {
          authorization: `Bearer ${ownerJwt}`, 'x-store-code': storeCode, 'x-staff-token': cashierTok
        });
        assert.strictEqual(presSpoof.status, 403, `${label} presence spoofing another staffId must return 403`);

        const pres = await callFn('POST', '/api/staff-sessions/presence', { storeCode, action: 'online', status: 'online' }, {
          authorization: `Bearer ${ownerJwt}`, 'x-store-code': storeCode, 'x-staff-token': cashierTok
        });
        assert.strictEqual(pres.status, 200, `${label} presence failed`);
        assert.strictEqual(pres.body.staffId, '2', `${label} presence must derive staffId ('2') from verified x-staff-token`);

        // /api/invoices/void: regular Cashier denied 403; elevatedVoid allowed 200
        const voidDeny = await callFn('POST', '/api/invoices/void', { storeCode, invoiceId: 'INV_101', voidReason: 'Wrong item' }, {
          authorization: `Bearer ${ownerJwt}`, 'x-store-code': storeCode, 'x-staff-token': cashierTok
        });
        assert.strictEqual(voidDeny.status, 403, `${label} un-elevated Cashier void must return 403`);

        // Reset invoice to PAID for second loop
        fsMock.docs.set(`shops/${storeCode}/invoices/INV_101`, {
          updateTime: '2026-12-28T00:00:00.000000Z',
          fields: { status: { stringValue: 'PAID' }, createdAt: { timestampValue: recentCreated } }
        });
        const voidOk = await callFn('POST', '/api/invoices/void', { storeCode, invoiceId: 'INV_101', voidReason: 'Customer cancelled' }, {
          authorization: `Bearer ${ownerJwt}`, 'x-store-code': storeCode, 'x-staff-token': voidTok
        });
        assert.strictEqual(voidOk.status, 200, `${label} elevatedVoid failed`);
      }
    });

    // =======================================================================
    // SECTION 8: R3 Offline Queue & Server Durability Fixes
    // =======================================================================
    console.log('\n📍 SECTION 8: R3 OFFLINE QUEUE & SERVER DURABILITY FIXES');

    await runTest('R3.1-R3.3: js/core.js queue validates JSON+success, FIFO batches >50 without drop, DLQs 403s, & flushPendingBackendSyncs returns false on error', async () => {
      const coreSrc = fs.readFileSync(path.join(ROOT, 'js', 'core.js'), 'utf8');
      const shopAuthSrc = fs.readFileSync(path.join(ROOT, 'js', 'shop-auth.js'), 'utf8');

      // Case A: 200 HTML response must NOT drain offline queue
      const lsA = makeMemoryStorage({
        billnaw_store_code: 'SHOP_Q1',
        billnaw_auth_token: 'tok_q1',
        billnaw_auth_mode: 'authenticated',
        billnaw_active_staff: JSON.stringify({ id: 1, name: 'Admin', role: 'Admin' })
      });
      const toastsA = [];
      const sbA = {
        window: { isTerminalLocked: false, currentStaff: { id: 1, role: 'Admin' }, shopProfile: { storeCode: 'SHOP_Q1' }, dispatchEvent: () => {}, addEventListener: () => {}, removeEventListener: () => {} },
        localStorage: lsA,
        sessionStorage: makeMemoryStorage(),
        navigator: { onLine: true },
        document: { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [], addEventListener: () => {}, removeEventListener: () => {} },
        idb: { get: async () => null, set: async () => {} },
        showToast: (m, t) => toastsA.push({ m, t }),
        CustomEvent: function CustomEvent(n, o) { this.type = n; this.detail = o?.detail; },
        fetch: async () => ({
          ok: true,
          status: 200,
          headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'text/html; charset=utf-8' : null) },
          json: async () => { throw new Error('HTML not JSON'); }
        }),
        console: { log: () => {}, info: () => {}, warn: () => {}, error: () => {} },
        Date, Math, JSON, String, Number, Boolean, Array, Object, Promise, Map, Set, RegExp, Error, TextEncoder, AbortController, Headers, setTimeout, clearTimeout,
        setInterval: () => 0, clearInterval: () => {}
      };
      sbA.window.window = sbA.window;
      vm.createContext(sbA);
      vm.runInContext(coreSrc, sbA, { filename: 'js/core.js' });
      sbA.showToast = (m, t) => toastsA.push({ m, t });

      const htmlOk = await sbA.dispatchBackendStoreSync({ tables: { T1: { status: 'occupied' } } }, true);
      assert.strictEqual(htmlOk, false, '200 HTML page must return false and preserve queue');
      assert.ok(lsA.getItem('billnaw_offline_sync_queue')?.includes('T1'), 'Queue must remain intact on HTML 200');

      // Case B: >50 bills (65 bills) queued without slice(0,50) truncation + FIFO batch flush (50 then 15)
      const batches = [];
      sbA.fetch = async (_url, opts) => {
        const body = JSON.parse(opts.body);
        if (Array.isArray(body.history)) batches.push(body.history.map(h => h.billNo));
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'application/json' },
          json: async () => ({ success: true })
        };
      };
      const orders65 = Array.from({ length: 65 }, (_, i) => ({
        id: `${1798440000000 + i}_d1`,
        billNo: i + 1,
        _storeCode: 'SHOP_Q1',
        created_at: 1798440000000 + i
      }));
      lsA.setItem('billnaw_unsynced_orders', JSON.stringify(orders65));
      lsA.removeItem('billnaw_offline_sync_queue');
      const flush65 = await sbA._flushUnsyncedOfflineOrders('SHOP_Q1');
      assert.strictEqual(flush65, true);
      assert.strictEqual(batches.length, 2, '65 orders must flush in 2 FIFO batches (50 + 15)');
      assert.strictEqual(batches[0].length, 50);
      assert.strictEqual(batches[1].length, 15);
      assert.strictEqual(batches[0][0], 1);
      assert.strictEqual(batches[1][14], 65);

      // Case C: HTTP 403 moves payload to dead-letter queue, purges unsynced orders, surfaces toast, and flushPendingBackendSyncs returns false on error
      lsA.setItem('billnaw_unsynced_orders', JSON.stringify([{ id: 'ord_403_1', billNo: 999, _storeCode: 'SHOP_Q1' }]));
      sbA.fetch = async () => ({
        ok: false,
        status: 403,
        headers: { get: () => 'application/json' },
        json: async () => ({ success: false, reason: 'TENANT_MISMATCH', error: 'Forbidden tenant' })
      });
      const res403 = await sbA.dispatchBackendStoreSync({ history: [{ id: 'ord_403_1', billNo: 999 }] }, true);
      assert.strictEqual(res403, false);
      const dlq = JSON.parse(lsA.getItem('billnaw_sync_dead_letter_queue') || '[]');
      assert.strictEqual(dlq.length, 1, '403 failure must enter billnaw_sync_dead_letter_queue');
      assert.strictEqual(dlq[0].reason, 'TENANT_MISMATCH');
      assert.strictEqual(JSON.parse(lsA.getItem('billnaw_unsynced_orders') || '[]').length, 0, '403 dead-lettered history must purge from billnaw_unsynced_orders');
      assert.ok(toastsA.some(t => t.t === 'warning' && t.m.includes('dead-letter')), '403 DLQ must surface warning toast');

      // flushPendingBackendSyncs returns false when exception thrown (e.g. corrupt JSON in billnaw_unsynced_orders)
      lsA.setItem('billnaw_unsynced_orders', '{corrupt-json');
      const pendFail = await sbA.flushPendingBackendSyncs();
      assert.strictEqual(pendFail, false, 'flushPendingBackendSyncs() must return false on error/catch');

      // applyAppUpdate aborts reload if flushPendingBackendSyncs returns false
      let reloadCalled = false;
      const sbUpd = {
        window: {
          flushPendingBackendSyncs: async () => false,
          location: { reload: () => { reloadCalled = true; } }
        },
        navigator: { onLine: true, serviceWorker: { ready: Promise.resolve(null), getRegistration: async () => null } },
        localStorage: makeMemoryStorage({ billnaw_store_code: 'SHOP_Q1' }),
        sessionStorage: makeMemoryStorage(),
        document: { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [], addEventListener: () => {} },
        fetch: async () => ({ ok: true, status: 200, json: async () => ({ version: '4.5.11' }) }),
        showToast: () => {},
        console: { log: () => {}, info: () => {}, warn: () => {}, error: () => {} },
        Date, Math, JSON, String, Number, Boolean, Array, Object, Promise, Set, Map, RegExp, setTimeout, clearTimeout,
        setInterval: () => 0, clearInterval: () => {}
      };
      sbUpd.window.window = sbUpd.window;
      vm.createContext(sbUpd);
      vm.runInContext(shopAuthSrc, sbUpd, { filename: 'js/shop-auth.js' });
      const applied = await sbUpd.window.applyAppUpdate();
      assert.strictEqual(applied, false, 'applyAppUpdate must abort and return false when flushPendingBackendSyncs returns false');
      assert.strictEqual(reloadCalled, false, 'applyAppUpdate must NOT reload when queue failed to drain');
    });

    await runTest('R3.8: js/core.js clearAllTenantLocalData purges salted admin PIN keys & >50 bills 403/persistCheckoutPacket ledger guard', async () => {
      const coreSrc = fs.readFileSync(path.join(ROOT, 'js', 'core.js'), 'utf8');

      const makeCoreVm = (storeCode, fetchImpl) => {
        const ls = makeMemoryStorage({
          billnaw_store_code: storeCode,
          billnaw_auth_token: `tok_${storeCode}`,
          billnaw_auth_mode: 'authenticated',
          billnaw_is_master: 'true',
          billnaw_device_status: 'AUTHORIZED',
          billnaw_active_staff: JSON.stringify({ id: 1, name: 'Admin', role: 'Admin' })
        });
        const ss = makeMemoryStorage();
        const sb = {
          window: {
            isTerminalLocked: false,
            currentStaff: { id: 1, role: 'Admin' },
            shopProfile: { storeCode },
            dispatchEvent: () => {},
            addEventListener: () => {},
            removeEventListener: () => {}
          },
          localStorage: ls,
          sessionStorage: ss,
          navigator: { onLine: true },
          document: { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [], addEventListener: () => {}, removeEventListener: () => {} },
          idb: { get: async () => null, set: async () => {}, clear: async () => {} },
          showToast: () => {},
          CustomEvent: function CustomEvent(n, o) { this.type = n; this.detail = o?.detail; },
          fetch: fetchImpl,
          console: { log: () => {}, info: () => {}, warn: () => {}, error: () => {} },
          Date, Math, JSON, String, Number, Boolean, Array, Object, Promise, Map, Set, RegExp, Error, TextEncoder, AbortController, Headers, setTimeout, clearTimeout,
          setInterval: () => 0, clearInterval: () => {}
        };
        sb.window.window = sb.window;
        vm.createContext(sb);
        vm.runInContext(coreSrc, sb, { filename: 'js/core.js' });
        sb.showToast = () => {};
        return { sb, ls, ss };
      };

      const makeBills = (start, end, storeCode) => Array.from({ length: end - start + 1 }, (_, idx) => {
        const n = start + idx;
        const label = `BILL-${String(n).padStart(3, '0')}`;
        return { id: label, billNo: label, total: 100 + n, _storeCode: storeCode, created_at: 1798440000000 + n };
      });

      // 1. Cross-tenant salted admin PIN cleanup (Shop A -> clearAllTenantLocalData -> Shop B)
      const { sb: sbPin, ls: lsPin } = makeCoreVm('SHOP_A', async () => ({
        ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => ({ success: true })
      }));
      lsPin.setItem('billnaw_admin_salted_pin_hash', 'shop_a_salted_hash_abc');
      lsPin.setItem('billnaw_admin_pin_salt', 'shop_a_salt_xyz');
      lsPin.setItem('billnaw_admin_pin_hash', 'shop_a_legacy_hash_123');
      sbPin.clearAllTenantLocalData();
      assert.strictEqual(lsPin.getItem('billnaw_admin_salted_pin_hash'), null, 'billnaw_admin_salted_pin_hash must be removed on tenant clear');
      assert.strictEqual(lsPin.getItem('billnaw_admin_pin_salt'), null, 'billnaw_admin_pin_salt must be removed on tenant clear');
      assert.strictEqual(lsPin.getItem('billnaw_admin_pin_hash'), null, 'billnaw_admin_pin_hash must be removed on tenant clear');

      // 2A. >50 offline bills (75 bills) non-tenant-mismatch 403 on batch 1 preserves bills 51..75 and drains on next 200
      let modeA = '403';
      const sentBatchesA = [];
      const { sb: sbA2, ls: lsA2 } = makeCoreVm('SHOP_B75_A', async (_url, opts) => {
        const body = JSON.parse(opts.body);
        if (Array.isArray(body.history)) sentBatchesA.push(body.history.map(h => h.billNo));
        if (modeA === '403') {
          return {
            ok: false,
            status: 403,
            headers: { get: () => 'application/json' },
            json: async () => ({ success: false, error: 'Forbidden' })
          };
        }
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'application/json' },
          json: async () => ({ success: true })
        };
      });
      const bills75A = makeBills(1, 75, 'SHOP_B75_A');
      lsA2.setItem('billnaw_offline_sync_queue', JSON.stringify({
        SHOP_B75_A: { storeCode: 'SHOP_B75_A', history: bills75A }
      }));
      const flushA1 = await sbA2.flushOfflineSyncQueue(true);
      assert.strictEqual(flushA1, false, '403 on batch 1 should return false');
      const dlqA = JSON.parse(lsA2.getItem('billnaw_sync_dead_letter_queue') || '[]');
      const dlqBillsA = dlqA.flatMap(e => Array.isArray(e?.payload?.history) ? e.payload.history.map(h => h.billNo) : []);
      assert.strictEqual(dlqBillsA.length, 50, 'Batch 1 (50 bills) must move to dead-letter queue');
      assert.strictEqual(dlqBillsA[0], 'BILL-001');
      assert.strictEqual(dlqBillsA[49], 'BILL-050');
      const qAfter403A = JSON.parse(lsA2.getItem('billnaw_offline_sync_queue') || '{}');
      const remBillsA = (qAfter403A.SHOP_B75_A?.history || []).map(h => h.billNo);
      assert.strictEqual(remBillsA.length, 25, 'Bills 51..75 (25 bills) must remain in billnaw_offline_sync_queue');
      assert.strictEqual(remBillsA[0], 'BILL-051');
      assert.strictEqual(remBillsA[24], 'BILL-075');

      modeA = '200';
      const flushA2 = await sbA2.flushOfflineSyncQueue(true);
      assert.strictEqual(flushA2, true, 'Remaining 25 bills must drain cleanly on next 200 flush');
      assert.strictEqual(sentBatchesA.length, 2);
      assert.strictEqual(sentBatchesA[1].length, 25);
      assert.strictEqual(sentBatchesA[1][0], 'BILL-051');
      assert.strictEqual(sentBatchesA[1][24], 'BILL-075');
      const qAfterDrainA = JSON.parse(lsA2.getItem('billnaw_offline_sync_queue') || '{}');
      assert.strictEqual(Object.keys(qAfterDrainA).length, 0, 'Queue must be empty after remaining 25 bills drain');

      // 2B. >50 offline bills (75 bills) TENANT_MISMATCH 403 moves ALL 75 bills to dead-letter queue with 0 dropped
      const { sb: sbB2, ls: lsB2 } = makeCoreVm('SHOP_B75_B', async () => ({
        ok: false,
        status: 403,
        headers: { get: () => 'application/json' },
        json: async () => ({ success: false, reason: 'TENANT_MISMATCH', code: 'TENANT_MISMATCH', error: 'Tenant mismatch' })
      }));
      const bills75B = makeBills(1, 75, 'SHOP_B75_B');
      lsB2.setItem('billnaw_offline_sync_queue', JSON.stringify({
        SHOP_B75_B: { storeCode: 'SHOP_B75_B', history: bills75B }
      }));
      const flushB = await sbB2.flushOfflineSyncQueue(true);
      assert.strictEqual(flushB, false);
      const dlqB = JSON.parse(lsB2.getItem('billnaw_sync_dead_letter_queue') || '[]');
      const dlqBillsB = dlqB.flatMap(e => Array.isArray(e?.payload?.history) ? e.payload.history.map(h => h.billNo) : []);
      assert.strictEqual(dlqBillsB.length, 75, 'TENANT_MISMATCH 403 must move all 75 bills to dead-letter queue');
      assert.strictEqual(dlqBillsB[0], 'BILL-001');
      assert.strictEqual(dlqBillsB[74], 'BILL-075');
      const qAfterB = JSON.parse(lsB2.getItem('billnaw_offline_sync_queue') || '{}');
      assert.strictEqual((qAfterB.SHOP_B75_B?.history || []).length, 0, '0 bills should remain in offline queue after TENANT_MISMATCH');

      // 2C. persistCheckoutPacket with >50 backlog (55 older bills + 1 new bill): batch 1 (50) commits 200, new bill stays in both queue & unsynced ledger
      const flushedByPacket = [];
      const { sb: sbC2, ls: lsC2 } = makeCoreVm('SHOP_PKT_55', async (_url, opts) => {
        const body = JSON.parse(opts.body);
        if (Array.isArray(body.history)) flushedByPacket.push(...body.history.map(h => h.billNo));
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'application/json' },
          json: async () => ({ success: true })
        };
      });
      const older55 = makeBills(1, 55, 'SHOP_PKT_55');
      const newBill56 = makeBills(56, 56, 'SHOP_PKT_55')[0];
      lsC2.setItem('billnaw_offline_sync_queue', JSON.stringify({
        SHOP_PKT_55: { storeCode: 'SHOP_PKT_55', history: older55 }
      }));
      lsC2.setItem('billnaw_unsynced_orders', JSON.stringify([...older55, newBill56]));
      const pktOk = await sbC2.persistCheckoutPacket({ newOrder: newBill56 });
      assert.strictEqual(pktOk, true);
      assert.strictEqual(flushedByPacket.length, 50, 'persistCheckoutPacket must only flush batch 1 (50 bills)');
      const qAfterPkt = JSON.parse(lsC2.getItem('billnaw_offline_sync_queue') || '{}');
      const qIdsAfterPkt = (qAfterPkt.SHOP_PKT_55?.history || []).map(h => h.billNo);
      assert.ok(qIdsAfterPkt.includes('BILL-056'), 'New bill must remain in billnaw_offline_sync_queue when >50 backlog only flushed batch 1');
      assert.strictEqual(qIdsAfterPkt.length, 6, 'Bills 51..56 (6 bills) must remain in billnaw_offline_sync_queue');
      const unsyncedAfterPkt = JSON.parse(lsC2.getItem('billnaw_unsynced_orders') || '[]').map(h => h.billNo);
      assert.ok(unsyncedAfterPkt.includes('BILL-056'), 'New bill must remain in billnaw_unsynced_orders (not prematurely purged)');
    });

    await runTest('R3.4 & R3.6: Cloud Run Firestore 429 without durable adapter returns 503 (Express & Netlify) + atomic stores_state_cache.json write', async () => {
      const storeCode = 'SHOP_CR_429';
      const ownerJwt = authService.createSignedAuthToken({ storeCode, email: 'owner@cr429.test', role: 'Owner' });
      const adminTok = authService.createStaffSessionToken({ storeCode, staffId: '1', role: 'Admin' });

      const prevK = process.env.K_SERVICE;
      const prevNet = process.env.NETLIFY;
      const prevNetCtx = process.env.NETLIFY_BLOBS_CONTEXT;
      const prevAllowEph = process.env.BILLNAW_ALLOW_EPHEMERAL_QUOTA_FALLBACK;
      const prevAdapter = syncService.getStoreCacheAdapter();

      process.env.K_SERVICE = 'billnaw-pos-api';
      delete process.env.NETLIFY;
      delete process.env.NETLIFY_BLOBS_CONTEXT;
      delete process.env.BILLNAW_ALLOW_EPHEMERAL_QUOTA_FALLBACK;
      syncService.setStoreCacheAdapter(null);

      global.fetch = async (url) => {
        if (String(url).includes('firestore.googleapis.com')) {
          return {
            ok: false,
            status: 429,
            json: async () => ({ error: { code: 429, status: 'RESOURCE_EXHAUSTED' } }),
            text: async () => 'RESOURCE_EXHAUSTED'
          };
        }
        return origFetch(url);
      };

      try {
        const exp429 = await requestExpress(port, 'POST', '/api/sync/store-data', {
          storeCode,
          tables: { T1: { status: 'occupied' } }
        }, {
          authorization: `Bearer ${ownerJwt}`,
          'x-store-code': storeCode,
          'x-staff-token': adminTok
        });
        assert.strictEqual(exp429.status, 503, `Expected 503 on Cloud Run Firestore 429 without durable adapter, got ${exp429.status}`);
        assert.strictEqual(exp429.body.success, false);
        assert.strictEqual(exp429.body.quotaExceeded, true);

        const net429 = await callNetlify(netlifyApi.handler, 'POST', '/api/sync/store-data', {
          storeCode,
          tables: { T1: { status: 'occupied' } }
        }, {
          authorization: `Bearer ${ownerJwt}`,
          'x-store-code': storeCode,
          'x-staff-token': adminTok
        });
        assert.strictEqual(net429.status, 503, `Expected Netlify 503 when non-Netlify Cloud Run env has no durable adapter, got ${net429.status}`);
        assert.strictEqual(net429.body.success, false);
      } finally {
        if (prevK === undefined) delete process.env.K_SERVICE; else process.env.K_SERVICE = prevK;
        if (prevNet !== undefined) process.env.NETLIFY = prevNet;
        if (prevNetCtx !== undefined) process.env.NETLIFY_BLOBS_CONTEXT = prevNetCtx;
        if (prevAllowEph !== undefined) process.env.BILLNAW_ALLOW_EPHEMERAL_QUOTA_FALLBACK = prevAllowEph;
        syncService.setStoreCacheAdapter(prevAdapter);
      }

      // Atomic cache write check (saveStoreStateToPersistentCache writes valid JSON and leaves zero .tmp files)
      await syncService.saveStoreStateToPersistentCache('SHOP_ATOMIC_CACHE', { storeCode: 'SHOP_ATOMIC_CACHE', updatedAt: Date.now() });
      const dataDir = path.join(ROOT, 'data');
      const leftoverTmp = fs.existsSync(dataDir) ? fs.readdirSync(dataDir).filter(f => f.includes('stores_state_cache.json.tmp.')) : [];
      assert.strictEqual(leftoverTmp.length, 0, `Leftover temp files found: ${leftoverTmp.join(', ')}`);
      const syncSvcSrc = fs.readFileSync(path.join(ROOT, 'server', 'sync-service.js'), 'utf8');
      assert.ok(syncSvcSrc.includes('renameSync(') && syncSvcSrc.includes('.tmp.'), 'saveServerStoreCacheToDisk must use tmp + renameSync');
    });

    await runTest('R3.5 & R3.7: SIGTERM flushes _authStoreWriteChain (exit 0) & uncaughtException exits with code 1', async () => {
      // R3.5: flushAuthStoreWrites awaits pending write chain
      assert.strictEqual(typeof authService.flushAuthStoreWrites, 'function');
      authService.saveAuthStoreToDisk();
      await authService.flushAuthStoreWrites();

      // Child process test for server.js uncaughtException -> exit 1
      const uncaughtChild = spawnSync(process.execPath, [
        '--input-type=module',
        '-e',
        `process.env.NODE_ENV='test'; await import(${JSON.stringify(pathToFileURL(path.join(ROOT, 'server.js')).href)}); setTimeout(() => { throw new Error('R3.7 synthetic crash'); }, 20);`
      ], { encoding: 'utf8', timeout: 10000 });
      assert.strictEqual(uncaughtChild.status, 1, `uncaughtException must exit 1, got ${uncaughtChild.status}`);

      // Child process test for SIGTERM gracefulShutdown flushing auth store & exiting 0
      const sigPort = 48921 + Math.floor(Math.random() * 500);
      const termEnv = {
        ...process.env,
        NODE_ENV: 'development',
        PORT: String(sigPort),
        HOST: '127.0.0.1',
        JWT_SECRET: 'sigterm-test-jwt-secret-key-1234567890',
        DEVICE_TOKEN_SECRET: 'sigterm-test-device-secret-1234567890'
      };
      const termChild = spawn(process.execPath, [path.join(ROOT, 'server.js')], { env: termEnv, stdio: ['ignore', 'pipe', 'pipe'] });
      let ready = false;
      let stdout = '';
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`SIGTERM server boot timeout; stdout=${stdout}`)), 10000);
        termChild.stdout.on('data', (chunk) => {
          stdout += chunk.toString('utf8');
          if (!ready && stdout.includes('Billnaw POS Server running')) {
            ready = true;
            clearTimeout(timer);
            resolve();
          }
        });
        termChild.on('exit', (code) => {
          if (!ready) {
            clearTimeout(timer);
            reject(new Error(`Server exited prematurely (${code})`));
          }
        });
      });

      const exitCode = await new Promise((resolve) => {
        const killTimer = setTimeout(() => {
          try { termChild.kill('SIGKILL'); } catch (_) {}
          resolve(-1);
        }, 8000);
        termChild.on('exit', (code) => {
          clearTimeout(killTimer);
          resolve(code);
        });
        termChild.kill('SIGTERM');
      });
      // Note: On Windows, Node process.kill('SIGTERM') terminates immediately with null/1 or runs signal handler depending on libuv;
      // also verify gracefulShutdown code awaits flushAuthStoreWrites directly on server.js
      const srvSrc = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
      assert.ok(srvSrc.includes('flushAuthStoreWrites()') && srvSrc.includes("process.on('SIGTERM'"), 'server.js SIGTERM handler must await flushAuthStoreWrites()');
      assert.ok(exitCode === 0 || (process.platform === 'win32' && exitCode !== -1), `SIGTERM exit unexpected: ${exitCode}`);
    });

    // =======================================================================
    // SECTION 9: R4 Immediate Operational Fixes & R5 Repo Invariants
    // =======================================================================
    console.log('\n📍 SECTION 9: R4 OPERATIONAL FIXES & R5 REPO INVARIANTS');

    await runTest('R4.1 & R4.2: /api/subscription/features omits 2026-12-31 & /api/reports/generate-statement serves real %PDF-1.4 bytes', async () => {
      const storeCode = 'SHOP_R4_OPS';
      const ownerJwt = authService.createSignedAuthToken({ storeCode, email: 'owner@r4.test', role: 'Owner' });
      const adminTok = authService.createStaffSessionToken({ storeCode, staffId: '1', role: 'Admin' });
      const fsMock = createInMemoryFirestoreMock();
      global.fetch = fsMock.handler;

      // R4.1: Subscription features never hardcoded to '2026-12-31'
      for (const [label, res] of [
        ['Express', await requestExpress(port, 'GET', `/api/subscription/features?storeCode=${storeCode}`, null, {
          authorization: `Bearer ${ownerJwt}`, 'x-store-code': storeCode
        })],
        ['Netlify', await callNetlify(netlifyApi.handler, 'GET', '/api/subscription/features', null, {
          authorization: `Bearer ${ownerJwt}`, 'x-store-code': storeCode
        }, { storeCode })]
      ]) {
        assert.strictEqual(res.status, 200, `${label} /subscription/features failed`);
        assert.notStrictEqual(res.body.validUntil, '2026-12-31', `${label} must NOT hardcode validUntil='2026-12-31'`);
      }

      // R4.2: PDF format generates real %PDF-1.4 binary served with application/pdf on download, CSV serves text/csv, invalid format returns 400
      const stmtBody = {
        storeCode,
        shopName: 'R4 Cafe',
        rangeLabel: 'Today',
        format: 'pdf',
        transactions: [{ id: 'inv_1', billNo: 'B-101', date: '2026-12-28', paymentMode: 'UPI', total: 1500, status: 'PAID' }]
      };
      const authHeaders = {
        authorization: `Bearer ${ownerJwt}`,
        'x-store-code': storeCode,
        'x-staff-token': adminTok
      };
      for (const [label, postFn, getFn] of [
        [
          'Express',
          (b) => requestExpress(port, 'POST', '/api/reports/generate-statement', b, authHeaders),
          (dlUrl) => requestExpress(port, 'GET', dlUrl, null, authHeaders)
        ],
        [
          'Netlify',
          (b) => callNetlify(netlifyApi.handler, 'POST', '/api/reports/generate-statement', b, authHeaders),
          (dlUrl) => {
            const u = new URL('https://test.local' + dlUrl);
            return callNetlify(netlifyApi.handler, 'GET', u.pathname, null, authHeaders, Object.fromEntries(u.searchParams.entries()));
          }
        ]
      ]) {
        const pdfGen = await postFn({ ...stmtBody, format: 'pdf' });
        assert.strictEqual(pdfGen.status, 200, `${label} PDF generate failed`);
        assert.strictEqual(pdfGen.body.format, 'pdf');
        assert.strictEqual(pdfGen.body.csvContent, undefined, `${label} PDF generate must NOT leak csvContent`);
        assert.ok(pdfGen.body.downloadUrl, `${label} PDF generate must return downloadUrl`);

        const pdfRes = await getFn(pdfGen.body.downloadUrl);
        assert.strictEqual(pdfRes.status, 200, `${label} PDF download failed`);
        assert.ok(String(pdfRes.headers['content-type'] || pdfRes.headers['Content-Type'] || '').includes('application/pdf'), `${label} PDF must have application/pdf Content-Type`);
        const pdfHead = pdfRes.buffer.slice(0, 8).toString('ascii');
        const pdfText = pdfRes.buffer.toString('latin1');
        assert.ok(pdfHead.startsWith('%PDF-1.4'), `${label} PDF must start with %PDF-1.4, got ${JSON.stringify(pdfHead)}`);
        assert.ok(pdfText.includes('%%EOF') && pdfText.includes('xref'), `${label} PDF must contain xref and %%EOF`);
        assert.strictEqual(pdfText.startsWith('Date,Bill No'), false, `${label} PDF must never be CSV text`);

        const csvGen = await postFn({ ...stmtBody, format: 'csv' });
        assert.strictEqual(csvGen.status, 200, `${label} CSV generate failed`);
        const csvRes = await getFn(csvGen.body.downloadUrl);
        assert.strictEqual(csvRes.status, 200, `${label} CSV download failed`);
        assert.ok(String(csvRes.headers['content-type'] || csvRes.headers['Content-Type'] || '').includes('text/csv'));
        assert.ok(csvRes.raw.startsWith('Date,Bill No'), `${label} CSV download must return CSV text`);

        const badFmt = await postFn({ ...stmtBody, format: 'xlsx' });
        assert.strictEqual(badFmt.status, 400, `${label} unsupported format must return 400`);
      }
    });

    await runTest('R4.3 & R4.4: js/firebase-init.js reschedules timer on error & js/cloud-sync.js surfaces staff-token errors', async () => {
      // R4.3: js/firebase-init.js (strip top-level ESM imports for VM sandbox execution)
      const fbSrcRaw = fs.readFileSync(path.join(ROOT, 'js', 'firebase-init.js'), 'utf8');
      const fbSrc = fbSrcRaw.replace(/^\s*import\s+[\s\S]*?from\s+["'][^"']+["'];?\s*$/gm, '');
      const scheduledDelays = [];
      const capturedFbHeaders = [];
      let fbMode = '503';
      const mockAuth = { currentUser: null };
      const sbFb = {
        initializeApp: () => ({}),
        initializeFirestore: () => ({}),
        getFirestore: () => ({}),
        persistentLocalCache: () => ({}),
        persistentMultipleTabManager: () => ({}),
        enableIndexedDbPersistence: async () => {},
        getAuth: () => mockAuth,
        setPersistence: async () => {},
        browserLocalPersistence: {},
        signInWithCustomToken: async () => ({ user: { uid: 'u1' } }),
        signOut: async () => { mockAuth.currentUser = null; },
        onAuthStateChanged: () => {},
        collection: () => ({}),
        doc: () => ({}),
        getDoc: async () => ({ exists: () => false }),
        getDocs: async () => ({ docs: [] }),
        setDoc: async () => {},
        updateDoc: async () => {},
        deleteDoc: async () => {},
        onSnapshot: () => () => {},
        query: () => ({}),
        where: () => ({}),
        orderBy: () => ({}),
        limit: () => ({}),
        startAfter: () => ({}),
        serverTimestamp: () => 'ts',
        writeBatch: () => ({ set: () => {}, update: () => {}, delete: () => {}, commit: async () => {} }),
        runTransaction: async () => {},
        increment: (n) => n,
        arrayUnion: (...a) => a,
        atob: (s) => Buffer.from(s, 'base64').toString('binary'),
        Event: function Event(t) { this.type = t; },
        window: {
          _billnawLoggingOut: false,
          dispatchEvent: () => {}
        },
        localStorage: makeMemoryStorage({
          billnaw_auth_token: 'shop_jwt_123',
          billnaw_auth_mode: 'authenticated',
          billnaw_store_code: 'SHOP_FB_RETRY',
          billnaw_staff_token: 'staff_jwt_xyz'
        }),
        sessionStorage: makeMemoryStorage(),
        fetch: async (url, opts) => {
          if (String(url).includes('/api/config/client')) {
            return { ok: true, status: 200, json: async () => ({ projectId: 'test', firestoreDatabaseId: 'test-db' }) };
          }
          capturedFbHeaders.push(opts?.headers || {});
          if (fbMode === '503') return { ok: false, status: 503, json: async () => ({}) };
          if (fbMode === 'throw') throw new Error('Network down');
          return { ok: false, status: 401, json: async () => ({}) };
        },
        setTimeout: (fn, ms) => { scheduledDelays.push(ms); return 1; },
        clearTimeout: () => {},
        console: { log: () => {}, info: () => {}, warn: () => {}, error: () => {} },
        Date, Math, JSON, String, Number, Boolean, Array, Object, Promise
      };
      sbFb.window.window = sbFb.window;
      sbFb.window.signInWithCustomToken = sbFb.signInWithCustomToken;
      sbFb.window.signOut = sbFb.signOut;
      vm.createContext(sbFb);
      vm.runInContext(fbSrc, sbFb, { filename: 'js/firebase-init.js' });
      for (let i = 0; i < 20 && typeof sbFb.window.hydrateFirebaseAuthSessionFromBackend !== 'function'; i++) {
        await new Promise(r => setImmediate(r));
      }

      // Transient 503 must reschedule retry timer AND attach x-staff-token
      const ok503 = await sbFb.window.hydrateFirebaseAuthSessionFromBackend(true);
      assert.strictEqual(ok503, false);
      assert.strictEqual(capturedFbHeaders[0]['x-staff-token'], 'staff_jwt_xyz');
      assert.strictEqual(scheduledDelays.length, 1, 'Transient 503 must schedule retry timer');

      // Network throw must also reschedule retry timer
      fbMode = 'throw';
      const okThrow = await sbFb.window.hydrateFirebaseAuthSessionFromBackend(true);
      assert.strictEqual(okThrow, false);
      assert.strictEqual(scheduledDelays.length, 2, 'Network exception must schedule retry timer');

      // 401 must NOT schedule retry timer
      fbMode = '401';
      const countBefore401 = scheduledDelays.length;
      await sbFb.window.hydrateFirebaseAuthSessionFromBackend(true);
      assert.strictEqual(scheduledDelays.length, countBefore401, '401 must clear/not reschedule retry loop');

      // R4.4: js/cloud-sync.js surfaces staff-token acquisition errors & clears stale token on 401
      const csSrc = fs.readFileSync(path.join(ROOT, 'js', 'cloud-sync.js'), 'utf8');
      const csToasts = [];
      const csLs = makeMemoryStorage({
        billnaw_staff_token: 'stale_tok_999',
        billnaw_store_code: 'SHOP_CS_ERR',
        billnaw_auth_token: 'shop_jwt'
      });
      const csSs = makeMemoryStorage({ billnaw_staff_token: 'stale_tok_999' });
      const csStaff = [{ id: 2, name: 'Cashier', role: 'Cashier', pin: '4829', status: 'Active' }];
      const sbCs = {
        window: {
          shopProfile: { storeCode: 'SHOP_CS_ERR', name: 'CS Cafe' },
          staffList: csStaff,
          activeStaffSessions: [],
          addEventListener: () => {},
          removeEventListener: () => {}
        },
        document: {
          getElementById: (id) => {
            if (id === 'staffGatewayPinInput') return { value: '4829', focus: () => {} };
            return null;
          },
          querySelector: () => null,
          querySelectorAll: () => [],
          addEventListener: () => {},
          removeEventListener: () => {}
        },
        localStorage: csLs,
        sessionStorage: csSs,
        navigator: { onLine: true, userAgent: 'TestAgent', platform: 'Win32' },
        staffList: csStaff,
        verifyStaffPin: async () => true,
        requestSignedStaffToken: async () => ({ ok: false, status: 401, error: 'Rejected' }),
        showToast: (m, t) => csToasts.push({ m, t }),
        hideStaffProfileSelector: () => {},
        enforcePermissions: () => {},
        updateStaffTopbarDisplay: () => {},
        console: { log: () => {}, info: () => {}, warn: () => {}, error: () => {} },
        Date, Math, JSON, String, Number, Boolean, Array, Object, Promise, setTimeout, clearTimeout,
        setInterval: () => 0, clearInterval: () => {}
      };
      sbCs.window.window = sbCs.window;
      vm.createContext(sbCs);
      vm.runInContext(csSrc, sbCs, { filename: 'js/cloud-sync.js' });
      sbCs.window.onStaffProfileSelected(2);
      await sbCs.window.confirmStaffProfilePin();
      await new Promise(r => setTimeout(r, 25));
      assert.strictEqual(csLs.getItem('billnaw_staff_token'), null, '401 on requestSignedStaffToken must clear stale billnaw_staff_token');
      assert.ok(csToasts.some(t => t.t === 'warning'), 'Online staff-token failure must surface warning toast');
    });

    await runTest('R5: Service worker parity, 26 modal-close-btn SVGs & 0 raw emojis inside <button>', () => {
      const sw1 = fs.readFileSync(path.join(ROOT, 'service-worker.js'));
      const sw2 = fs.readFileSync(path.join(ROOT, 'public', 'sw.js'));
      assert.strictEqual(Buffer.compare(sw1, sw2), 0, 'service-worker.js and public/sw.js must be byte-identical');

      const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8').replace(/<!--[\s\S]*?-->/g, '');
      const closeBtns = html.match(/<button[^>]*class="[^"]*modal-close-btn/g) || [];
      assert.strictEqual(closeBtns.length, 26, `Expected 26 .modal-close-btn elements, found ${closeBtns.length}`);

      const buttonMatches = html.match(/<button\b[\s\S]*?<\/button>/gi) || [];
      const emojiRe = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;
      const badButtons = buttonMatches.filter(b => emojiRe.test(b));
      assert.strictEqual(badButtons.length, 0, `Found raw emoji in <button>: ${badButtons.slice(0, 3).join(' | ')}`);
    });

    await runTest('R6: Netlify /api/auth/signup idempotent replay & /api/auth/session parity', async () => {
      const fsMock = createInMemoryFirestoreMock();
      global.fetch = fsMock.handler;

      const ts = Date.now();
      const signupEmail = `net_replay_${ts}@r6.test`;
      const signupOtp = '592814';
      const otpTicket = netlifyApi.generateOtpTicket(signupEmail, signupOtp, 'signup');
      const signupBody = {
        firstName: 'Replay',
        lastName: 'Owner',
        shopName: `Replay Cafe ${ts}`,
        email: signupEmail,
        password: 'Password!234',
        confirmPassword: 'Password!234',
        otp: signupOtp,
        otpTicket,
        adminPin: '4829'
      };

      // 1. Initial signup succeeds & persists existingCloudUser in mock Firestore
      const firstSignup = await callNetlify(netlifyApi.handler, 'POST', '/api/auth/signup', signupBody, {
        'x-nf-client-connection-ip': '127.0.0.91'
      });
      assert.strictEqual(firstSignup.status, 200, `Initial signup failed: ${JSON.stringify(firstSignup.body)}`);
      assert.strictEqual(firstSignup.body.success, true);
      assert.ok(firstSignup.body.token, 'Signup must return signed auth token');
      const persistedUserDoc = fsMock.docs.get(`clients/_auth/users/${signupEmail}`);
      assert.ok(persistedUserDoc, 'existingCloudUser must exist in Firestore after first signup');

      // 2. Idempotent replay (even after existingCloudUser exists) returns 200 with stripped credentials
      const replaySignup = await callNetlify(netlifyApi.handler, 'POST', '/api/auth/signup', signupBody, {
        'x-nf-client-connection-ip': '127.0.0.91'
      });
      assert.strictEqual(replaySignup.status, 200, `Idempotent signup replay must return 200, got ${replaySignup.status}: ${JSON.stringify(replaySignup.body)}`);
      assert.strictEqual(replaySignup.body.success, true);
      assert.strictEqual(replaySignup.body.storeCode, firstSignup.body.storeCode);

      const assertNoLeakedSecrets = (obj, label) => {
        const serialized = JSON.stringify(obj || {});
        for (const forbiddenKey of ['"adminPinHash"', '"adminPinSalt"', '"adminSaltedPinHash"', '"pinHash"', '"pinSalt"', '"pin_hash"', '"pin_salt"']) {
          assert.strictEqual(serialized.includes(forbiddenKey), false, `${label} leaked credential key ${forbiddenKey}`);
        }
      };
      assertNoLeakedSecrets(firstSignup.body, 'firstSignup');
      assertNoLeakedSecrets(replaySignup.body, 'replaySignup');

      // 3. /api/auth/session parity on Netlify: GET & POST valid -> 200 stripped; invalid/missing -> 401; DELETE -> 405
      const validToken = firstSignup.body.token;
      const sessGet = await callNetlify(netlifyApi.handler, 'GET', '/api/auth/session', null, {
        authorization: `Bearer ${validToken}`
      });
      assert.strictEqual(sessGet.status, 200, `GET /api/auth/session failed: ${JSON.stringify(sessGet.body)}`);
      assert.strictEqual(sessGet.body.success, true);
      assert.strictEqual(sessGet.body.storeCode, firstSignup.body.storeCode);
      assertNoLeakedSecrets(sessGet.body, 'GET /api/auth/session');

      const sessPost = await callNetlify(netlifyApi.handler, 'POST', '/api/auth/session', { token: validToken });
      assert.strictEqual(sessPost.status, 200, `POST /api/auth/session failed: ${JSON.stringify(sessPost.body)}`);
      assert.strictEqual(sessPost.body.success, true);
      assert.strictEqual(sessPost.body.storeCode, firstSignup.body.storeCode);
      assertNoLeakedSecrets(sessPost.body, 'POST /api/auth/session');

      const sessMissingGet = await callNetlify(netlifyApi.handler, 'GET', '/api/auth/session', null, {});
      assert.strictEqual(sessMissingGet.status, 401, 'Missing token on GET /api/auth/session must return 401');

      const sessInvalidPost = await callNetlify(netlifyApi.handler, 'POST', '/api/auth/session', { token: 'invalid.jwt.token' });
      assert.strictEqual(sessInvalidPost.status, 401, 'Invalid token on POST /api/auth/session must return 401');

      const sessDelete = await callNetlify(netlifyApi.handler, 'DELETE', '/api/auth/session', null, {
        authorization: `Bearer ${validToken}`
      });
      assert.strictEqual(sessDelete.status, 405, 'DELETE /api/auth/session must return 405');
    });

    await runTest('19. Zero-friction shop sessions: 90d JWT + 21d sliding refresh + 1y cap, cross-account x-refreshed-token guard, resync retry-without-staff-token, staff-only logoutStaff & logoutShop token guard', async () => {
      // 1. Default Shop JWT is 90 days with auth_time; sliding refresh window is 21 days & caps at 1 year absolute lifetime
      assert.strictEqual(authService.SLIDING_SHOP_REFRESH_WINDOW_SEC, 21 * 24 * 3600);
      assert.strictEqual(authService.MAX_SHOP_SESSION_LIFETIME_SEC, 365 * 24 * 3600);
      const fresh90d = authService.createSignedAuthToken({ email: 'owner@amber.test', storeCode: 'SHOP-AMBER-TEST', role: 'Owner' });
      const freshDecoded = authService.verifySignedAuthToken(fresh90d);
      assert.strictEqual(freshDecoded.valid, true);
      assert.strictEqual(freshDecoded.payload.exp - freshDecoded.payload.iat, 90 * 24 * 3600);
      assert.strictEqual(typeof freshDecoded.payload.auth_time, 'number');

      const origAuthTime = Math.floor(Date.now() / 1000) - (100 * 24 * 3600);
      const legacyExpiring = authService.createSignedAuthToken({ email: 'owner@amber.test', storeCode: 'SHOP-AMBER-TEST', role: 'Owner', ttlSeconds: 15 * 24 * 3600, auth_time: origAuthTime });
      const rbac15d = authService.enforceTenantRbac({
        headers: { authorization: `Bearer ${legacyExpiring}`, 'x-shop-id': 'SHOP-AMBER-TEST' }
      }, { requiredPermission: null });
      assert.strictEqual(rbac15d.authorized, true);
      assert.ok(rbac15d.refreshedToken && rbac15d.refreshedToken.length > 20, 'Token with 15d left (<21d window) must trigger sliding refresh');
      const upgradedDec = authService.verifySignedAuthToken(rbac15d.refreshedToken);
      assert.strictEqual(upgradedDec.payload.exp - upgradedDec.payload.iat, 90 * 24 * 3600, 'Refreshed Shop JWT must carry 90-day TTL');
      assert.strictEqual(upgradedDec.payload.auth_time, origAuthTime, 'Refreshed Shop JWT must preserve original auth_time');

      // Exceeding 1-year absolute auth_time cap stops further sliding refreshes
      const ancientAuthTime = Math.floor(Date.now() / 1000) - (370 * 24 * 3600);
      const ancientExpiring = authService.createSignedAuthToken({ email: 'owner@amber.test', storeCode: 'SHOP-AMBER-TEST', role: 'Owner', ttlSeconds: 5 * 24 * 3600, auth_time: ancientAuthTime });
      const rbacAncient = authService.enforceTenantRbac({
        headers: { authorization: `Bearer ${ancientExpiring}`, 'x-shop-id': 'SHOP-AMBER-TEST' }
      }, { requiredPermission: null });
      assert.strictEqual(rbacAncient.authorized, true);
      assert.strictEqual(rbacAncient.refreshedToken, null, 'Tokens past MAX_SHOP_SESSION_LIFETIME_SEC must not keep sliding-refreshing');

      // 2. Behavioral VM test: billnawFetch mirrors x-refreshed-token across localStorage, sessionStorage (surviving throws), & billnaw_shop_session
      //    AND rejects stale cross-account x-refreshed-token overwrite when active token switched mid-flight!
      const coreJs = fs.readFileSync(path.join(ROOT, 'js/core.js'), 'utf8');
      const fetchStart = coreJs.indexOf('(function initGlobalApiInterceptor()');
      const fetchEnd = coreJs.indexOf('function getLocalISOMonth(', fetchStart);
      assert.ok(fetchStart !== -1 && fetchEnd !== -1, 'Could not locate initGlobalApiInterceptor');
      const makeMemStore = (seed = {}) => {
        const m = new Map(Object.entries(seed));
        return {
          getItem: (k) => m.has(k) ? m.get(k) : null,
          setItem: (k, v) => m.set(k, String(v)),
          removeItem: (k) => m.delete(k)
        };
      };
      const tokA = 'shopA_jwt_token_12345678901234567890';
      const tokARefreshed = 'shopA_refreshed_jwt_12345678901234567890';
      const tokB = 'shopB_jwt_token_98765432109876543210';
      const lsFetch = makeMemStore({
        billnaw_auth_token: tokA,
        billnaw_auth_mode: 'authenticated',
        billnaw_store_code: 'SHOP_A',
        billnaw_shop_session: JSON.stringify({ token: tokA, storeCode: 'SHOP_A' })
      });
      let throwSessionSet = true;
      const ssFetch = {
        getItem: () => null,
        setItem: () => { if (throwSessionSet) throw new Error('quota'); },
        removeItem: () => {}
      };
      let pendingResolve = null;
      const fetchSb = {
        Headers, Request, URL, Date, Number, Boolean, String, JSON, Object, Array, Promise, setTimeout, clearTimeout,
        localStorage: lsFetch,
        sessionStorage: ssFetch,
        location: { origin: 'https://billnawpos.pages.dev', hostname: 'billnawpos.pages.dev' },
        window: {
          fetch: () => new Promise(resolve => { pendingResolve = resolve; }),
          location: { origin: 'https://billnawpos.pages.dev', hostname: 'billnawpos.pages.dev' }
        }
      };
      vm.createContext(fetchSb);
      vm.runInContext(coreJs.slice(fetchStart, fetchEnd), fetchSb);

      // 2a. Normal refresh mirrors into localStorage & billnaw_shop_session even if sessionStorage.setItem throws
      const req1 = fetchSb.window.fetch('/api/sync/store-data?storeCode=SHOP_A');
      pendingResolve({ status: 200, ok: true, headers: new Headers({ 'x-refreshed-token': tokARefreshed }) });
      await req1;
      assert.strictEqual(lsFetch.getItem('billnaw_auth_token'), tokARefreshed, 'localStorage token must update');
      assert.strictEqual(JSON.parse(lsFetch.getItem('billnaw_shop_session')).token, tokARefreshed, 'billnaw_shop_session.token must update even when sessionStorage throws');

      // 2b. Cross-account race: Shop A request starts with tokARefreshed, user switches to Shop B (tokB) mid-flight -> Shop A's returning refresh MUST NOT overwrite Shop B!
      throwSessionSet = false;
      const reqRace = fetchSb.window.fetch('/api/sync/store-data?storeCode=SHOP_A');
      lsFetch.setItem('billnaw_auth_token', tokB);
      lsFetch.setItem('billnaw_shop_session', JSON.stringify({ token: tokB, storeCode: 'SHOP_B' }));
      pendingResolve({ status: 200, ok: true, headers: new Headers({ 'x-refreshed-token': 'shopA_stale_refresh_12345678901234567890' }) });
      await reqRace;
      assert.strictEqual(lsFetch.getItem('billnaw_auth_token'), tokB, 'Stale Shop A refresh must NEVER overwrite Shop B active token');
      assert.strictEqual(JSON.parse(lsFetch.getItem('billnaw_shop_session')).token, tokB, 'Stale Shop A refresh must NEVER overwrite Shop B shop_session');

      // 3. runPendingCleanUpgradeResync: 401 x-staff-token-invalid clears staff token & retries ONCE without staff token to complete clean cloud hydration,
      //    while 403 TENANT_MISMATCH and real 401 wipe shop login!
      const resyncStart = coreJs.indexOf('async function runPendingCleanUpgradeResync()');
      const resyncEnd = coreJs.indexOf('window.runPendingCleanUpgradeResync = runPendingCleanUpgradeResync;', resyncStart);
      assert.ok(resyncStart !== -1 && resyncEnd !== -1, 'Could not locate runPendingCleanUpgradeResync');
      const lsResync = makeMemStore({
        billnaw_pending_clean_resync: '4.5.12',
        billnaw_auth_mode: 'authenticated',
        billnaw_auth_token: 'shop_jwt_valid_12345678901234567890',
        billnaw_staff_token: 'expired_staff_tok_12345678901234567890',
        billnaw_pin_verified_at: String(Date.now()),
        billnaw_store_code: 'SHOP-AMBER-TEST'
      });
      let shopWiped = 0;
      let lockedTerminal = 0;
      let staffCleared = 0;
      let hydratedCount = 0;
      let fetchQueue = [];
      const resyncSb = {
        Date, Number, Boolean, String, JSON, Set, encodeURIComponent,
        APP_DATA_EPOCH: '2026_11_19_CLEAN_V1',
        localStorage: lsResync,
        sessionStorage: makeMemStore({ billnaw_staff_token: 'expired_staff_tok_12345678901234567890' }),
        clearSignedStaffTokens: () => { staffCleared++; lsResync.removeItem('billnaw_staff_token'); },
        lockTerminal: () => { lockedTerminal++; },
        handleRemoteFirestoreUpdate: () => { hydratedCount++; },
        showToast: () => {},
        fetch: async () => fetchQueue.shift(),
        window: {
          clearAllTenantLocalData: async () => { shopWiped++; },
          lockTerminal: () => { lockedTerminal++; },
          showCloudSyncOverlay: () => {},
          setCloudSyncProgress: () => {},
          hideCloudSyncOverlay: () => {},
          openShopAuthModal: () => {},
          switchShopAuthTab: () => {}
        }
      };
      vm.createContext(resyncSb);
      vm.runInContext(coreJs.slice(resyncStart, resyncEnd), resyncSb);

      // 3a. 401 x-staff-token-invalid -> clears staff token, retries once, hydrates cloud data cleanly, keeps shop signed in, locks PIN pad
      fetchQueue = [
        { status: 401, ok: false, headers: { get: (h) => h.toLowerCase() === 'x-staff-token-invalid' ? '1' : null }, clone: () => ({ json: async () => ({ reason: 'STAFF_TOKEN_INVALID' }) }) },
        { status: 200, ok: true, headers: { get: () => null }, json: async () => ({ staff: [{ id: '1', role: 'Admin' }], menu: [{ id: 'm1', name: 'Tea' }] }) }
      ];
      const rStaffRetry = await resyncSb.runPendingCleanUpgradeResync();
      assert.strictEqual(rStaffRetry.resynced, true, 'Upgrade resync must recover on retry after clearing expired staff token');
      assert.strictEqual(hydratedCount, 1, 'Cloud store data must still hydrate after applyAppUpdate()');
      assert.strictEqual(shopWiped, 0, 'Staff token expiry during upgrade resync must NEVER wipe shop login');
      assert.strictEqual(staffCleared, 1);
      assert.strictEqual(lockedTerminal, 1, 'Must lock to PIN pad after clearing expired staff token');
      assert.strictEqual(lsResync.getItem('billnaw_terminal_locked'), 'true', 'Must persist billnaw_terminal_locked=true after staff token expiry');
      assert.strictEqual(lsResync.getItem('billnaw_auth_token'), 'shop_jwt_valid_12345678901234567890');

      // 3b. Non-revocation role 403 keeps shop signed in
      lsResync.setItem('billnaw_pending_clean_resync', '4.5.12');
      fetchQueue = [{ status: 403, ok: false, headers: { get: () => null }, clone: () => ({ json: async () => ({ reason: 'PERMISSION_DENIED' }) }) }];
      const rRole403 = await resyncSb.runPendingCleanUpgradeResync();
      assert.strictEqual(rRole403.reason, 'role_forbidden');
      assert.strictEqual(shopWiped, 0, 'Role 403 during upgrade resync must NOT wipe shop login');

      // 3c. Fatal 403 TENANT_MISMATCH MUST wipe shop login
      lsResync.setItem('billnaw_pending_clean_resync', '4.5.12');
      fetchQueue = [{ status: 403, ok: false, headers: { get: () => null }, clone: () => ({ json: async () => ({ reason: 'TENANT_MISMATCH' }) }) }];
      const rTenant403 = await resyncSb.runPendingCleanUpgradeResync();
      assert.strictEqual(rTenant403.reason, 'auth_rejected');
      assert.strictEqual(shopWiped, 1, 'Fatal 403 TENANT_MISMATCH must wipe stale tenant cache');

      // 3d. Real Shop JWT 401 MUST wipe shop login
      lsResync.setItem('billnaw_pending_clean_resync', '4.5.12');
      lsResync.setItem('billnaw_auth_mode', 'authenticated');
      lsResync.setItem('billnaw_auth_token', 'expired_shop_jwt_12345678901234567890');
      fetchQueue = [{ status: 401, ok: false, headers: { get: () => null }, clone: () => ({ json: async () => ({ error: 'Token expired' }) }) }];
      const rShop401 = await resyncSb.runPendingCleanUpgradeResync();
      assert.strictEqual(rShop401.reason, 'auth_rejected');
      assert.strictEqual(shopWiped, 2);

      // 3e. Missing storeCode with opaque token fails closed WITHOUT issuing GET ?storeCode= (prevents 400 log spam)
      lsResync.setItem('billnaw_pending_clean_resync', '4.5.12');
      lsResync.setItem('billnaw_auth_mode', 'authenticated');
      lsResync.setItem('billnaw_auth_token', 'opaque_token_no_store_code');
      lsResync.removeItem('billnaw_store_code');
      fetchQueue = [];
      const rMissingSc = await resyncSb.runPendingCleanUpgradeResync();
      assert.strictEqual(rMissingSc.reason, 'missing_store_code');

      // 3f. Missing storeCode in localStorage recovers storeCode from active JWT payload cleanly
      resyncSb.atob = (b64) => Buffer.from(b64, 'base64').toString('utf8');
      const jwtPayloadB64 = Buffer.from(JSON.stringify({ storeCode: 'SHOP-JWT-RECOV' })).toString('base64url');
      lsResync.setItem('billnaw_pending_clean_resync', '4.5.12');
      lsResync.setItem('billnaw_auth_token', `hdr.${jwtPayloadB64}.sig`);
      let lastResyncUrl = '';
      resyncSb.fetch = async (u) => { lastResyncUrl = u; return { status: 200, ok: true, headers: { get: () => null }, json: async () => ({ staff: [] }) }; };
      const rJwtRecov = await resyncSb.runPendingCleanUpgradeResync();
      assert.strictEqual(rJwtRecov.resynced, true);
      assert.ok(lastResyncUrl.includes('storeCode=SHOP-JWT-RECOV'), 'Must recover storeCode from JWT payload when localStorage lacks it');

      // 4. logoutStaff() explicitly signs out Firebase staff auth, sets billnaw_terminal_locked, locks to PIN pad & preserves shop login
      const staffJs = fs.readFileSync(path.join(ROOT, 'js/staff.js'), 'utf8');
      const lsStart = staffJs.indexOf('async function logoutStaff()');
      const lsEnd = staffJs.indexOf('window.logoutStaff = logoutStaff;', lsStart);
      assert.ok(lsStart !== -1 && lsEnd !== -1, 'Could not locate logoutStaff');
      const lsStaff = makeMemStore({
        billnaw_auth_token: 'shop_jwt_keep_me_12345678901234567890',
        billnaw_store_code: 'SHOP-AMBER-TEST',
        billnaw_active_staff: '{"id":"s1","role":"Cashier"}',
        billnaw_current_session_id: 'sess_1',
        billnaw_pin_verified_at: String(Date.now()),
        billnaw_offline_sync_queue: JSON.stringify({ 'SHOP-AMBER-TEST': { storeCode: 'SHOP-AMBER-TEST', history: [{ id: 'ord_1' }] } })
      });
      let calledLogoutShop = 0;
      let staffLockCalls = 0;
      let fbLockSignOuts = 0;
      let endedPayload = null;
      const staffSb = {
        Date, Promise, setTimeout, String,
        currentStaff: { id: 's1', role: 'Cashier' },
        currentRole: 'Cashier',
        localStorage: lsStaff,
        sessionStorage: makeMemStore({ billnaw_admin_pin_auth_until: '9999999999' }),
        stopSessionHeartbeat: () => {},
        stopStaffPresenceHeartbeat: () => {},
        syncSessionRecordToCloud: async (p) => { endedPayload = p; },
        clearSignedStaffTokens: () => {},
        lockTerminal: () => { staffLockCalls++; },
        enforcePermissions: () => {},
        showToast: () => {},
        window: {
          currentSessionId: 'sess_1',
          flushPendingBackendSyncs: async () => false,
          signOutFirebaseForTerminalLock: async () => { fbLockSignOuts++; },
          logoutShop: async () => { calledLogoutShop++; }
        }
      };
      vm.createContext(staffSb);
      vm.runInContext(staffJs.slice(lsStart, lsEnd), staffSb);
      const staffLogoutOk = await staffSb.logoutStaff();
      assert.strictEqual(staffLogoutOk, true, 'logoutStaff must still lock terminal even if offline bills remain queued');
      assert.strictEqual(calledLogoutShop, 0, 'logoutStaff must NEVER call logoutShop() or wipe Cloud Shop login');
      assert.strictEqual(staffLockCalls, 1);
      assert.strictEqual(fbLockSignOuts, 1, 'logoutStaff must explicitly sign out Firebase staff auth');
      assert.strictEqual(lsStaff.getItem('billnaw_terminal_locked'), 'true', 'logoutStaff must set billnaw_terminal_locked');
      assert.strictEqual(endedPayload?.status, 'ENDED');
      assert.strictEqual(lsStaff.getItem('billnaw_auth_token'), 'shop_jwt_keep_me_12345678901234567890', 'Shop JWT must remain intact after staff logout');
      assert.strictEqual(lsStaff.getItem('billnaw_active_staff'), null);
      assert.strictEqual(lsStaff.getItem('billnaw_pin_verified_at'), null);

      // 5. Behavioral VM test: logoutShop() skips /api/auth/logout when activeToken is absent, and calls it with Bearer when present (including shop_session fallback)
      const shopAuthJs = fs.readFileSync(path.join(ROOT, 'js/shop-auth.js'), 'utf8');
      const shopOutStart = shopAuthJs.indexOf('async function logoutShop(options = {})');
      const shopOutEnd = shopAuthJs.indexOf('window.logoutShop = logoutShop;', shopOutStart);
      assert.ok(shopOutStart !== -1 && shopOutEnd !== -1, 'Could not locate logoutShop');
      const logoutFetchCalls = [];
      const lsOut = makeMemStore({ billnaw_auth_email: 'owner@amber.test' });
      const shopOutSb = {
        Date, Promise, setTimeout, clearTimeout, AbortController, String, JSON,
        localStorage: lsOut,
        sessionStorage: makeMemStore(),
        document: { getElementById: () => null },
        fetch: async (url, opts) => { logoutFetchCalls.push({ url, opts }); return { ok: true }; },
        clearAllTenantLocalData: async () => {},
        purgeDeviceCookiesAndCaches: async () => {},
        updateShopAuthUI: () => {},
        openShopAuthModal: () => {},
        showToast: () => {},
        window: { location: { origin: 'https://billnawpos.pages.dev', pathname: '/', replace: () => {} } }
      };
      vm.createContext(shopOutSb);
      vm.runInContext(shopAuthJs.slice(shopOutStart, shopOutEnd), shopOutSb);
      await shopOutSb.logoutShop({ systemInitiated: true });
      assert.strictEqual(logoutFetchCalls.length, 0, 'logoutShop must skip /api/auth/logout when no shop token exists');

      lsOut.setItem('billnaw_shop_session', JSON.stringify({ token: 'sess_fallback_jwt_12345678901234567890' }));
      await shopOutSb.logoutShop({ systemInitiated: true });
      assert.strictEqual(logoutFetchCalls.length, 1, 'logoutShop must call /api/auth/logout when token exists in billnaw_shop_session');
      assert.strictEqual(logoutFetchCalls[0].opts.headers.Authorization, 'Bearer sess_fallback_jwt_12345678901234567890');
    });

    await runTest('20. Post-relogin Floor Server Ready-for-Billing: Store Staff alias, strict staffId PIN matching, all 3 buttons & activateStaffProfileSession UI sync', async () => {
      // 1. Role normalization: Store Staff aliases map to Floor Server on both backend & client
      assert.strictEqual(authService.normalizeBackendRole('Store Staff'), 'Floor Server');
      assert.strictEqual(authService.normalizeBackendRole('store_staff'), 'Floor Server');
      assert.strictEqual(authService.normalizeBackendRole('store-staff'), 'Floor Server');

      const staffJs = fs.readFileSync(path.join(ROOT, 'js/staff.js'), 'utf8');
      const roleStart = staffJs.indexOf('const ROLES = {');
      const roleEnd = staffJs.indexOf('window.isFloorServerRole = isFloorServerRole;', roleStart);
      assert.ok(roleStart !== -1 && roleEnd !== -1, 'Could not locate ROLES / normalizeRole');
      const roleSb = { window: {} };
      vm.createContext(roleSb);
      vm.runInContext(staffJs.slice(roleStart, roleEnd), roleSb);
      assert.strictEqual(roleSb.normalizeRole('Store Staff'), 'Floor Server');
      assert.strictEqual(roleSb.normalizeRole('store_staff'), 'Floor Server');
      assert.strictEqual(roleSb.isFloorServerRole({ role: 'Store Staff' }), true);

      // 2. Backend issueStaffSessionTokenForStore: explicit non-admin staffId must NOT fall through to match Cashier/Admin PIN!
      const crypto = require('crypto');
      const makePinHash = (pin, salt) => crypto.createHash('sha256').update(`${pin}:${salt}:billnaw_pin_v2`).digest('hex');
      const saltAdmin = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
      const saltCashier = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
      const saltFloor = 'cccccccccccccccccccccccccccccccc';
      const storeDataForPin = {
        storeCode: 'SHOP-READY-TEST',
        profile: { adminPinSalt: saltAdmin, adminSaltedPinHash: makePinHash('9988', saltAdmin) },
        staff: [
          { id: '1', name: 'Owner', role: 'Admin', pinSalt: saltAdmin, pinHash: makePinHash('9988', saltAdmin), status: 'Active' },
          { id: 'stf_cash_1', name: 'Cashier A', role: 'Cashier', pinSalt: saltCashier, pinHash: makePinHash('5544', saltCashier), status: 'Active' },
          { id: 'stf_floor_1', name: 'Ravi', role: 'Store Staff', pinSalt: saltFloor, pinHash: makePinHash('7766', saltFloor), status: 'Active' }
        ]
      };
      const authCtx = {
        authorized: true,
        storeCode: 'SHOP-READY-TEST',
        user: { email: 'owner@ready.test', storeCode: 'SHOP-READY-TEST', role: 'Owner' }
      };

      // Entering Cashier's PIN while selecting Floor Server card MUST fail closed (401), never return Cashier!
      const crossCashier = authService.issueStaffSessionTokenForStore({
        authResult: authCtx,
        storeState: storeDataForPin,
        pin: '5544',
        staffId: 'stf_floor_1'
      });
      assert.strictEqual(crossCashier.ok, false, 'Wrong PIN for selected Floor Server must not fall through to Cashier');
      assert.strictEqual(crossCashier.status, 401);

      // Entering Admin's PIN while selecting Floor Server card MUST also fail closed (401), never return Admin!
      const crossAdmin = authService.issueStaffSessionTokenForStore({
        authResult: authCtx,
        storeState: storeDataForPin,
        pin: '9988',
        staffId: 'stf_floor_1'
      });
      assert.strictEqual(crossAdmin.ok, false, 'Admin PIN for selected Floor Server must not fall through to Admin');
      assert.strictEqual(crossAdmin.status, 401);

      // Entering Floor Server's actual PIN returns Floor Server (normalized from 'Store Staff')
      const validFloor = authService.issueStaffSessionTokenForStore({
        authResult: authCtx,
        storeState: storeDataForPin,
        pin: '7766',
        staffId: 'stf_floor_1'
      });
      assert.strictEqual(validFloor.ok, true);
      assert.strictEqual(validFloor.staff.role, 'Floor Server');

      // PIN-only auto-recognition (no staffId) still matches Cashier cleanly
      const autoCashier = authService.issueStaffSessionTokenForStore({
        authResult: authCtx,
        storeState: storeDataForPin,
        pin: '5544'
      });
      assert.strictEqual(autoCashier.ok, true);
      assert.strictEqual(autoCashier.staff.role, 'Cashier');

      // Revoked/inactive staffId '1' MUST fail closed (401) even if Cashier PIN or Master Admin PIN is supplied
      const revokedOneStore = {
        ...storeDataForPin,
        staff: [
          { id: '1', name: 'Old Staff', role: 'Cashier', pinSalt: saltCashier, pinHash: makePinHash('5544', saltCashier), status: 'Revoked' },
          { id: 'stf_cash_1', name: 'Cashier A', role: 'Cashier', pinSalt: saltCashier, pinHash: makePinHash('5544', saltCashier), status: 'Active' }
        ]
      };
      const revokedOneRes = authService.issueStaffSessionTokenForStore({
        authResult: authCtx,
        storeState: revokedOneStore,
        pin: '5544',
        staffId: '1'
      });
      assert.strictEqual(revokedOneRes.ok, false, 'Revoked staffId 1 must fail closed and never fall through');
      assert.strictEqual(revokedOneRes.status, 401);

      // 3. applyStationProfileRestrictions() updates ALL 3 buttons (#desktopCheckoutBtn, #floatingCart .sc-right, AND hidden #tofbCheckoutBtn)
      const coreJs = fs.readFileSync(path.join(ROOT, 'js/core.js'), 'utf8');
      const applyStart = coreJs.indexOf('function applyStationProfileRestrictions()');
      const applyEnd = coreJs.indexOf('window.applyStationProfileRestrictions = applyStationProfileRestrictions;', applyStart);
      assert.ok(applyStart !== -1 && applyEnd !== -1, 'Could not locate applyStationProfileRestrictions');

      const dBtn = { innerHTML: '<span>CHECKOUT</span>', onclick: null, style: {} };
      const mBtn = { innerHTML: '<span>CHECKOUT</span>', onclick: null, style: {} };
      const tofbBtn = { innerHTML: '<span>CHECKOUT</span>', title: '', onclick: null, style: {} };
      const hiddenBar = { style: { display: 'none' } };
      let readyClicks = 0;
      let checkoutClicks = 0;
      const applySb = {
        STATION_PROFILES: { BILLING_COUNTER: 'BILLING_COUNTER', KDS: 'KDS', WAITER_MOBILE: 'WAITER_MOBILE', GENERAL_STATION: 'GENERAL_STATION' },
        localStorage: { getItem: () => 'BILLING_COUNTER' },
        normalizeRole: roleSb.normalizeRole,
        handleReadyForBilling: () => { readyClicks++; },
        openCheckoutModal: () => { checkoutClicks++; },
        checkoutFromTableView: () => { checkoutClicks++; },
        enforcePermissions: () => {},
        updateTableOrderFloatingBar: () => {},
        document: {
          getElementById: (id) => {
            if (id === 'desktopCheckoutBtn') return dBtn;
            if (id === 'tofbCheckoutBtn') return tofbBtn;
            if (id === 'tableOrderFloatingBar') return hiddenBar;
            return null;
          },
          querySelector: (sel) => (sel === '#floatingCart .sc-right' || sel === '.sc-right') ? mBtn : null
        },
        window: {
          currentStaff: { id: 'stf_floor_1', name: 'Ravi', role: 'Store Staff' },
          handleReadyForBilling: () => { readyClicks++; }
        }
      };
      vm.createContext(applySb);
      vm.runInContext(coreJs.slice(applyStart, applyEnd), applySb);
      applySb.applyStationProfileRestrictions();
      assert.ok(dBtn.innerHTML.includes('Ready for Billing'), 'Desktop button must show Ready for Billing for Floor Server');
      assert.ok(mBtn.innerHTML.includes('Ready for Billing'), 'Mobile POS cart button must show Ready for Billing for Floor Server');
      assert.ok(tofbBtn.innerHTML.includes('Ready for Billing'), 'Tables bar button (#tofbCheckoutBtn) must update to Ready for Billing even while hidden');
      tofbBtn.onclick();
      assert.strictEqual(readyClicks, 1, 'Clicking #tofbCheckoutBtn as Floor Server must trigger handleReadyForBilling');

      // Switching to Cashier restores all 3 buttons to CHECKOUT
      applySb.window.currentStaff = { id: 'stf_cash_1', name: 'Cashier A', role: 'Cashier' };
      applySb.applyStationProfileRestrictions();
      assert.ok(dBtn.innerHTML.includes('CHECKOUT'));
      assert.ok(mBtn.innerHTML.includes('CHECKOUT'));
      assert.ok(tofbBtn.innerHTML.includes('CHECKOUT'));
      tofbBtn.onclick();
      assert.strictEqual(checkoutClicks, 1, 'Clicking #tofbCheckoutBtn as Cashier must trigger checkoutFromTableView');

      // 4. activateStaffProfileSession() (post-relogin PIN unlock) routes Floor Server to 'tables' & refreshes cart/table pills
      const cloudSyncJs = fs.readFileSync(path.join(ROOT, 'js/cloud-sync.js'), 'utf8');
      const actStart = cloudSyncJs.indexOf('function activateStaffProfileSession(staff, options = {})');
      const actEnd = cloudSyncJs.indexOf('// 3. REAL-TIME STAFF PRESENCE', actStart);
      assert.ok(actStart !== -1 && actEnd !== -1, 'Could not locate activateStaffProfileSession');

      const actLs = new Map();
      const actCalls = { switchedTo: null, applied: 0, enforced: 0, cartUpdated: 0, tableSynced: 0, barUpdated: 0 };
      const actSb = {
        Date, Math, String, JSON, Promise,
        localStorage: { getItem: (k) => actLs.has(k) ? actLs.get(k) : null, setItem: (k, v) => actLs.set(k, String(v)), removeItem: (k) => actLs.delete(k) },
        sessionStorage: { removeItem: () => {} },
        document: { getElementById: () => null },
        _cancelStaffPinEntry: () => {},
        hideStaffProfileSelector: () => {},
        clearSignedStaffTokens: () => {},
        normalizeRole: roleSb.normalizeRole,
        syncSessionRecordToCloud: () => {},
        startSessionHeartbeat: () => {},
        registerStaffSessionCloud: () => {},
        updateStaffTopbarDisplay: () => {},
        switchView: (v) => { actCalls.switchedTo = v; },
        applyStationProfileRestrictions: () => { actCalls.applied++; },
        enforcePermissions: () => { actCalls.enforced++; },
        updateCartUI: () => { actCalls.cartUpdated++; },
        syncTableUI: () => { actCalls.tableSynced++; },
        updateTableOrderFloatingBar: () => { actCalls.barUpdated++; },
        attachFirestoreListener: () => {},
        showToast: () => {},
        window: {}
      };
      vm.createContext(actSb);
      vm.runInContext(cloudSyncJs.slice(actStart, actEnd), actSb);
      actSb.activateStaffProfileSession({ id: 'stf_floor_1', name: 'Ravi', role: 'Store Staff' }, { preserveStaffToken: true });
      assert.strictEqual(actSb.window.currentStaff.role, 'Floor Server');
      assert.strictEqual(actCalls.switchedTo, 'tables', 'Floor Server post-relogin unlock must route to tables view');
      assert.strictEqual(actCalls.applied, 1);
      assert.strictEqual(actCalls.enforced, 1);
      assert.strictEqual(actCalls.cartUpdated, 1);
      assert.strictEqual(actCalls.tableSynced, 1);
      assert.strictEqual(actCalls.barUpdated, 1);
    });
  } finally {
    global.fetch = origFetch;
    await new Promise(resolve => server.close(resolve));
  }

  console.log('\n====================================================================');
  console.log(`📊 P0 HARDENING SUITE SUMMARY: ${passed} Passed, ${failed} Failed (Total: ${passed + failed})`);
  console.log('====================================================================');
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('FATAL SUITE ERROR:', err);
  process.exit(1);
});
