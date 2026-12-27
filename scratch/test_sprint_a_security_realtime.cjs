'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');

const ROOT = path.resolve(__dirname, '..');

let passed = 0;
let failed = 0;

async function test(name, fn) {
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
  console.log('\n=== Sprint A: RS256 Auth, Backend SA Wiring, Security Hardening & Offline Assets ===\n');

  const authMod = await import(pathToFileURL(path.join(ROOT, 'server/auth-service.js')).href);
  const syncMod = await import(pathToFileURL(path.join(ROOT, 'server/sync-service.js')).href);
  const quotaMod = await import(pathToFileURL(path.join(ROOT, 'server/quota-service.js')).href);
  const subMod = await import(pathToFileURL(path.join(ROOT, 'server/subscription-service.js')).href);
  const apiMod = await import(pathToFileURL(path.join(ROOT, 'netlify/functions/api.js')).href);
  const devSecMod = await import(pathToFileURL(path.join(ROOT, 'database/server-functions/device-security.js')).href);

  // Generate an ephemeral RSA-2048 keypair purely for local cryptographic RS256 verification
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  });
  const testSaEmail = 'firebase-adminsdk-test@abhi-pro-cafe-pos.iam.gserviceaccount.com';

  // ------------------------------------------------------------------
  // ITEM #1: Firebase RS256 Custom Auth Tokens + /api/auth/firebase-token
  // ------------------------------------------------------------------
  await test('SA-1a: createFirebaseCustomToken mints valid RS256 Firebase Auth JWT verifiable with RSA public key', () => {
    assert.strictEqual(typeof authMod.createFirebaseCustomToken, 'function', 'createFirebaseCustomToken must be exported');
    const prevJson = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
    process.env.FIREBASE_SERVICE_ACCOUNT_JSON = JSON.stringify({
      client_email: testSaEmail,
      private_key: privateKey
    });
    try {
      const token = authMod.createFirebaseCustomToken({
        uid: 'usr_abc123',
        email: 'Owner@Cafe.Test',
        storeCode: 'shop_rs256_01',
        role: 'Owner'
      });
      assert.ok(typeof token === 'string' && token.split('.').length === 3, 'Must return 3-part RS256 JWT');
      const [hB64, pB64, sB64] = token.split('.');
      const header = JSON.parse(Buffer.from(hB64, 'base64url').toString('utf8'));
      const payload = JSON.parse(Buffer.from(pB64, 'base64url').toString('utf8'));

      assert.strictEqual(header.alg, 'RS256', 'Header alg must be RS256');
      assert.strictEqual(header.typ, 'JWT', 'Header typ must be JWT');
      assert.strictEqual(payload.iss, testSaEmail, 'iss must match service account email');
      assert.strictEqual(payload.sub, testSaEmail, 'sub must match service account email');
      assert.strictEqual(
        payload.aud,
        'https://identitytoolkit.googleapis.com/google.identity.identitytoolkit.v1.IdentityToolkit',
        'aud must be official Google IdentityToolkit URL'
      );
      assert.strictEqual(payload.uid, 'usr_abc123');
      assert.ok(payload.exp - payload.iat <= 3600 && payload.exp - payload.iat > 0, 'Firebase custom token TTL must be <= 3600s');
      assert.strictEqual(payload.claims.storeCode, 'SHOP_RS256_01');
      assert.strictEqual(payload.claims.tenantId, 'SHOP_RS256_01');
      assert.strictEqual(payload.claims.shopId, 'SHOP_RS256_01');
      assert.strictEqual(payload.claims.role, 'owner');
      assert.strictEqual(payload.claims.isOwner, true);
      assert.strictEqual(payload.claims.shopEmail, 'owner@cafe.test');
      assert.strictEqual(payload.claims.email, undefined, 'Reserved OIDC claim `email` must NOT be in custom token claims (causes HTTP 400)');
      assert.strictEqual(payload.claims.email_verified, undefined, 'Reserved OIDC claim `email_verified` must NOT be in custom token claims (causes HTTP 400)');
      assert.ok(Buffer.byteLength(JSON.stringify(payload.claims), 'utf8') < 1000, 'Firebase custom claims must stay under 1000 bytes');

      const verified = crypto.createVerify('RSA-SHA256').update(`${hB64}.${pB64}`).verify(publicKey, sB64, 'base64url');
      assert.strictEqual(verified, true, 'RS256 signature must cryptographically verify with matching RSA public key');
    } finally {
      if (prevJson === undefined) delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
      else process.env.FIREBASE_SERVICE_ACCOUNT_JSON = prevJson;
    }
  });

  await test('SA-1b: createCustomAuthToken uses RS256 when SA key is set and gracefully falls back to HS256 when unset', () => {
    const prevJson = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
    const prevEmail = process.env.FIREBASE_CLIENT_EMAIL;
    const prevKey = process.env.FIREBASE_PRIVATE_KEY;
    try {
      delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
      delete process.env.FIREBASE_CLIENT_EMAIL;
      delete process.env.FIREBASE_PRIVATE_KEY;
      const fallbackTok = authMod.createCustomAuthToken({ storeCode: 'SHOP_FALLBACK', email: 'a@b.com', role: 'Owner' });
      const fallbackHdr = JSON.parse(Buffer.from(fallbackTok.split('.')[0], 'base64url').toString('utf8'));
      assert.strictEqual(fallbackHdr.alg, 'HS256', 'Must gracefully fall back to HS256 when SA key is unset');

      process.env.FIREBASE_SERVICE_ACCOUNT_JSON = JSON.stringify({ client_email: testSaEmail, private_key: privateKey });
      const rsTok = authMod.createCustomAuthToken({ storeCode: 'SHOP_RS', email: 'a@b.com', role: 'Owner' });
      const rsHdr = JSON.parse(Buffer.from(rsTok.split('.')[0], 'base64url').toString('utf8'));
      assert.strictEqual(rsHdr.alg, 'RS256', 'Must mint RS256 custom token when SA key is configured');
    } finally {
      if (prevJson === undefined) delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON; else process.env.FIREBASE_SERVICE_ACCOUNT_JSON = prevJson;
      if (prevEmail === undefined) delete process.env.FIREBASE_CLIENT_EMAIL; else process.env.FIREBASE_CLIENT_EMAIL = prevEmail;
      if (prevKey === undefined) delete process.env.FIREBASE_PRIVATE_KEY; else process.env.FIREBASE_PRIVATE_KEY = prevKey;
    }
  });

  await test('SA-1c: Netlify GET /api/auth/firebase-token preserves caller uid/email/role (no Cashier->Owner escalation) & rejects query-string tokens', async () => {
    const prevJson = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
    process.env.FIREBASE_SERVICE_ACCOUNT_JSON = JSON.stringify({ client_email: testSaEmail, private_key: privateKey });
    try {
      const storeCode = 'SHOP_FB_REFRESH_01';
      const cashierJwt = authMod.createSignedAuthToken({
        uid: 'usr_cashier_99',
        storeCode,
        email: 'cashier@refresh.test',
        role: 'Cashier'
      });
      const res = await apiMod.handler({
        httpMethod: 'GET',
        path: '/api/auth/firebase-token',
        headers: {
          authorization: `Bearer ${cashierJwt}`,
          'x-store-code': storeCode
        }
      });
      assert.strictEqual(res.statusCode, 200, `Expected 200 from /api/auth/firebase-token, got ${res.statusCode}: ${res.body}`);
      const data = JSON.parse(res.body);
      assert.strictEqual(data.success, true);
      assert.strictEqual(data.firebaseAuthReady, true);
      assert.ok(data.customToken && data.customToken.split('.').length === 3);
      const [hB64, pB64] = data.customToken.split('.');
      const hdr = JSON.parse(Buffer.from(hB64, 'base64url').toString('utf8'));
      const payload = JSON.parse(Buffer.from(pB64, 'base64url').toString('utf8'));
      assert.strictEqual(hdr.alg, 'RS256', 'Must return RS256 Firebase custom token');
      assert.strictEqual(payload.uid, 'usr_cashier_99', 'Must preserve authenticated user UID');
      assert.strictEqual(payload.claims.shopEmail, 'cashier@refresh.test', 'Must preserve authenticated shopEmail claim');
      assert.strictEqual(payload.claims.email, undefined, 'Must NOT include reserved OIDC email claim');
      assert.strictEqual(payload.claims.role, 'cashier', 'Cashier JWT must NOT escalate to owner in Firebase custom token');
      assert.strictEqual(payload.claims.isOwner, false, 'Cashier JWT must have isOwner === false');

      // Query-string bearer token must be rejected
      const qsRes = await apiMod.handler({
        httpMethod: 'GET',
        path: '/api/auth/firebase-token',
        queryStringParameters: { token: cashierJwt },
        headers: { 'x-store-code': storeCode }
      });
      assert.strictEqual(qsRes.statusCode, 401, 'Query-string bearer token must be rejected on /api/auth/firebase-token');
    } finally {
      if (prevJson === undefined) delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
      else process.env.FIREBASE_SERVICE_ACCOUNT_JSON = prevJson;
    }
  });

  await test('SA-1d: Netlify auth routes (verify-otp/login/signup) use createCustomAuthToken (not raw HS256 token) & js/firebase-init.js auto-hydrates via /api/auth/firebase-token', () => {
    const apiSrc = fs.readFileSync(path.join(ROOT, 'netlify/functions/api.js'), 'utf8');
    assert.ok(!apiSrc.includes('customToken: token,'), 'netlify/functions/api.js must not hardcode customToken: token');
    const fbInitSrc = fs.readFileSync(path.join(ROOT, 'js/firebase-init.js'), 'utf8');
    assert.ok(fbInitSrc.includes('/api/auth/firebase-token'), 'js/firebase-init.js must auto-hydrate RS256 Firebase custom token for existing logged-in shops');
    const serverSrc = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
    assert.ok(serverSrc.includes('/api/auth/firebase-token'), 'server.js must also expose /api/auth/firebase-token');
  });

  // ------------------------------------------------------------------
  // ITEM #2: Wire Service-Account Auth to All Backend Firestore Callers + Rules & Env Docs
  // ------------------------------------------------------------------
  await test('SA-2a: quota-service, subscription-service, netlify/functions/api.js, and server.js attach getFirestoreAuthHeaders()', async () => {
    const quotaSrc = fs.readFileSync(path.join(ROOT, 'server/quota-service.js'), 'utf8');
    const subSrc = fs.readFileSync(path.join(ROOT, 'server/subscription-service.js'), 'utf8');
    const apiSrc = fs.readFileSync(path.join(ROOT, 'netlify/functions/api.js'), 'utf8');
    const serverSrc = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');

    assert.ok(quotaSrc.includes('getFirestoreAuthHeaders'), 'server/quota-service.js must wire getFirestoreAuthHeaders()');
    assert.ok(subSrc.includes('getFirestoreAuthHeaders'), 'server/subscription-service.js must wire getFirestoreAuthHeaders()');
    assert.ok(apiSrc.includes('getFirestoreAuthHeaders'), 'netlify/functions/api.js must wire getFirestoreAuthHeaders()');
    assert.ok(serverSrc.includes('getFirestoreAuthHeaders'), 'server.js must wire getFirestoreAuthHeaders()');

    // Runtime check: quota-service GET passes Authorization Bearer header when SA creds are configured
    const prevJson = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
    const origFetch = global.fetch;
    process.env.FIREBASE_SERVICE_ACCOUNT_JSON = JSON.stringify({ client_email: testSaEmail, private_key: privateKey });
    const capturedHeaders = [];
    global.fetch = async (url, init = {}) => {
      const u = String(url);
      if (u === 'https://oauth2.googleapis.com/token') {
        return { ok: true, status: 200, json: async () => ({ access_token: 'sa_tok_sprint_a', expires_in: 3600 }) };
      }
      if (u.includes('firestore.googleapis.com')) {
        capturedHeaders.push({ url: u, headers: init.headers || {} });
        return { ok: true, status: 200, json: async () => ({ fields: { aiMenuScansUsed: { integerValue: '2' } } }) };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    };
    try {
      await quotaMod.getClientProfileData(`SHOP_SA_QUOTA_${Date.now()}`, { forceRefresh: true });
      assert.ok(capturedHeaders.length >= 1, 'Expected Firestore REST call from quota-service');
      assert.ok(
        capturedHeaders.some(c => c.headers && String(c.headers.Authorization || '').startsWith('Bearer ')),
        'quota-service Firestore call must include Authorization: Bearer header'
      );
    } finally {
      global.fetch = origFetch;
      if (prevJson === undefined) delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
      else process.env.FIREBASE_SERVICE_ACCOUNT_JSON = prevJson;
    }
  });

  await test('SA-2b: storage.rules & database/storage.rules fix cross-tenant read leak & email-based admin escalation (byte-identical)', () => {
    const rootStorage = fs.readFileSync(path.join(ROOT, 'storage.rules'), 'utf8');
    const dbStorage = fs.readFileSync(path.join(ROOT, 'database/storage.rules'), 'utf8');
    assert.strictEqual(rootStorage, dbStorage, 'storage.rules and database/storage.rules must be byte-identical');
    assert.ok(!rootStorage.includes("email.matches('.*@.*')"), 'storage.rules must NOT grant isTenantAdmin via arbitrary email regex');
    assert.ok(!rootStorage.includes('allow read: if isAuthenticated();'), 'storage.rules must NOT allow cross-tenant read via bare isAuthenticated()');
    assert.ok(rootStorage.includes("'tenantId' in request.auth.token"), 'storage.rules matchesTenantId must support tenantId claim');
  });

  await test('SA-2c: firestore.rules & database/firestore.rules include inventory_stock rule, tenantId claim, and case-insensitive role claim (byte-identical)', () => {
    const rootFs = fs.readFileSync(path.join(ROOT, 'firestore.rules'), 'utf8');
    const dbFs = fs.readFileSync(path.join(ROOT, 'database/firestore.rules'), 'utf8');
    assert.strictEqual(rootFs, dbFs, 'firestore.rules and database/firestore.rules must be byte-identical');
    const invStockMatches = rootFs.match(/match \/inventory_stock\/\{docId\}/g) || [];
    assert.strictEqual(invStockMatches.length, 3, `Expected 3 inventory_stock rules (/cafes, /shops, /clients), found ${invStockMatches.length}`);
    assert.ok(rootFs.includes("'tenantId' in request.auth.token"), 'firestore.rules matchesTenantId must support tenantId claim');
    assert.ok(rootFs.includes('request.auth.token.role.lower()'), 'firestore.rules hasAdminOrOwnerClaim must match role case-insensitively');
  });

  await test('SA-2d: .env.example documents Firebase Service Account, REQUIRE_SIGNED_STAFF_TOKEN, and DEVICE_TOKEN_SECRET', () => {
    const envEx = fs.readFileSync(path.join(ROOT, '.env.example'), 'utf8');
    assert.ok(envEx.includes('FIREBASE_SERVICE_ACCOUNT_JSON'), '.env.example must document FIREBASE_SERVICE_ACCOUNT_JSON');
    assert.ok(envEx.includes('REQUIRE_SIGNED_STAFF_TOKEN'), '.env.example must document REQUIRE_SIGNED_STAFF_TOKEN');
    assert.ok(envEx.includes('DEVICE_TOKEN_SECRET'), '.env.example must document DEVICE_TOKEN_SECRET');
  });

  // ------------------------------------------------------------------
  // ITEM #3: Strip Production Test Bypasses, Tighten Secrets & Android Cleartext Flag
  // ------------------------------------------------------------------
  await test('SA-3a: Production runtime (NETLIFY=true / NODE_ENV=production) NEVER exposes devOtp for @billnawcafe.com or selftest emails', async () => {
    const prevNetlify = process.env.NETLIFY;
    const prevNodeEnv = process.env.NODE_ENV;
    const prevSmtpUser = process.env.SMTP_USER;
    const prevSmtpPass = process.env.SMTP_PASS;
    const prevEmailUser = process.env.EMAIL_USER;
    const prevEmailPass = process.env.EMAIL_PASS;
    const prevResend = process.env.RESEND_API_KEY;
    process.env.NETLIFY = 'true';
    process.env.NODE_ENV = 'production';
    delete process.env.SMTP_USER;
    delete process.env.SMTP_PASS;
    delete process.env.EMAIL_USER;
    delete process.env.EMAIL_PASS;
    delete process.env.RESEND_API_KEY;
    try {
      const res = authMod.sendOtp(`prod_probe_${Date.now()}@billnawcafe.com`, 'login');
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.data.devOtp, undefined, 'Production runtime must NEVER leak devOtp even for @billnawcafe.com');
    } finally {
      if (prevNetlify === undefined) delete process.env.NETLIFY; else process.env.NETLIFY = prevNetlify;
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = prevNodeEnv;
      if (prevSmtpUser !== undefined) process.env.SMTP_USER = prevSmtpUser;
      if (prevSmtpPass !== undefined) process.env.SMTP_PASS = prevSmtpPass;
      if (prevEmailUser !== undefined) process.env.EMAIL_USER = prevEmailUser;
      if (prevEmailPass !== undefined) process.env.EMAIL_PASS = prevEmailPass;
      if (prevResend !== undefined) process.env.RESEND_API_KEY = prevResend;
    }
  });

  await test('SA-3b: capacitor.config.json disables cleartext HTTP and allowMixedContent', () => {
    const capCfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'capacitor.config.json'), 'utf8'));
    assert.strictEqual(capCfg.server.cleartext, false, 'capacitor.config.json server.cleartext must be false');
    assert.strictEqual(capCfg.android.allowMixedContent, false, 'capacitor.config.json android.allowMixedContent must be false');
  });

  await test('SA-3c: device-security.js refuses hardcoded fallback secret in production when DEVICE_TOKEN_SECRET is unset', () => {
    const prevSecret = process.env.DEVICE_TOKEN_SECRET;
    const prevNodeEnv = process.env.NODE_ENV;
    const prevNetlify = process.env.NETLIFY;
    delete process.env.DEVICE_TOKEN_SECRET;
    process.env.NODE_ENV = 'production';
    process.env.NETLIFY = 'true';
    try {
      assert.throws(
        () => devSecMod.generateDeviceVerificationToken('device_1234567890abcdef', 'owner@cafe.test', Date.now()),
        /DEVICE_TOKEN_SECRET/i,
        'Production runtime must refuse hardcoded HMAC fallback when DEVICE_TOKEN_SECRET is unset'
      );
    } finally {
      if (prevSecret === undefined) delete process.env.DEVICE_TOKEN_SECRET; else process.env.DEVICE_TOKEN_SECRET = prevSecret;
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = prevNodeEnv;
      if (prevNetlify === undefined) delete process.env.NETLIFY; else process.env.NETLIFY = prevNetlify;
    }
  });

  await test('SA-3d: Production boot probe (NODE_ENV=production NETLIFY=true) imports auth-service and netlify api cleanly with exit code 0', () => {
    const { spawnSync } = require('child_process');
    const authUrl = pathToFileURL(path.join(ROOT, 'server/auth-service.js')).href;
    const apiUrl = pathToFileURL(path.join(ROOT, 'netlify/functions/api.js')).href;
    const proc = spawnSync(
      process.execPath,
      ['-e', `Promise.all([import(${JSON.stringify(authUrl)}), import(${JSON.stringify(apiUrl)})]).then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1); });`],
      {
        cwd: ROOT,
        env: { ...process.env, NODE_ENV: 'production', NETLIFY: 'true' },
        encoding: 'utf8',
        timeout: 15000
      }
    );
    assert.strictEqual(proc.status, 0, `Production boot crashed (exit ${proc.status}): ${proc.stderr || proc.stdout}`);
  });

  // ------------------------------------------------------------------
  // ITEM #8: Offline-Bundled QRCode & Chart.js + PWA Cache Bump (?v=3010 / v4.4.0)
  // ------------------------------------------------------------------
  await test('SA-8a: Local offline vendor bundles exist and index.html / js/dashboard.js load them locally first (both charts)', () => {
    assert.ok(fs.existsSync(path.join(ROOT, 'js/vendor/qrcode.min.js')), 'js/vendor/qrcode.min.js must exist');
    assert.ok(fs.existsSync(path.join(ROOT, 'js/vendor/chart.umd.min.js')), 'js/vendor/chart.umd.min.js must exist');
    const indexHtml = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
    const qrMatch = indexHtml.match(/js\/vendor\/qrcode\.min\.js\?v=(\d+)/);
    assert.ok(qrMatch && Number(qrMatch[1]) >= 3010, 'index.html must load local js/vendor/qrcode.min.js?v>=3010');
    assert.ok(!indexHtml.includes('cdnjs.cloudflare.com/ajax/libs/qrcodejs'), 'index.html must not depend on external qrcodejs CDN');
    const dashSrc = fs.readFileSync(path.join(ROOT, 'js/dashboard.js'), 'utf8');
    assert.ok(dashSrc.includes('js/vendor/chart.umd.min.js'), 'js/dashboard.js must load local js/vendor/chart.umd.min.js first');
    const cdnMatches = dashSrc.match(/cdn\.jsdelivr\.net\/npm\/chart\.js/g) || [];
    assert.strictEqual(cdnMatches.length, 1, 'Only shared ensureChartJsLoaded fallback may reference Chart.js CDN (both charts must load local vendor first)');
  });

  await test('SA-8b: service-worker.js & public/sw.js precache offline vendor libs and bump to >= ?v=3010 / v4.4.0 (byte-identical)', () => {
    const sw = fs.readFileSync(path.join(ROOT, 'service-worker.js'), 'utf8');
    const pubSw = fs.readFileSync(path.join(ROOT, 'public/sw.js'), 'utf8');
    assert.strictEqual(sw, pubSw, 'service-worker.js and public/sw.js must be byte-identical');
    const verMatch = sw.match(/CACHE_VERSION\s*=\s*'billnaw-pos-shell-v4\.(\d+)\.(\d+)'/);
    assert.ok(verMatch && Number(verMatch[1]) >= 4, 'CACHE_VERSION must be >= v4.4.0');
    const assetMatch = sw.match(/ASSET_VER\s*=\s*'(\d+)'/);
    assert.ok(assetMatch && Number(assetMatch[1]) >= 3010, 'ASSET_VER must be >= 3010');
    assert.ok(sw.includes('js/vendor/qrcode.min.js'), 'SW must precache js/vendor/qrcode.min.js');
    assert.ok(sw.includes('js/vendor/chart.umd.min.js'), 'SW must precache js/vendor/chart.umd.min.js');
  });

  console.log(`\n=== Sprint A Results: ${passed} passed, ${failed} failed ===\n`);
  if (failed > 0) process.exit(1);
})();
