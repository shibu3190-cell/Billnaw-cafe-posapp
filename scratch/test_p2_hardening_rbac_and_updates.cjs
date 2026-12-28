/**
 * scratch/test_p2_hardening_rbac_and_updates.cjs
 * Comprehensive Priority 2 (P2-A -> P2-E) Regression & Security Verification Suite:
 *   1. P2-A: Fail-closed JWT_SECRET & REQUIRE_SIGNED_STAFF_TOKEN in prod (incl. Cloud Run K_SERVICE),
 *            Express trust proxy & explicit CORS allowlist.
 *   2. P2-B: Manager Full Reports + RBAC parity (src/core/rbac.js, js/staff.js, server/auth-service.js),
 *            switchTabDirect verified override bypass, Cashier VOID signed supervisor override token (elevateVoid).
 *   3. P2-C: Cloud Run timeouts, 12mb JSON limit, /api/* JSON 404, no-store SW/version.json,
 *            ENABLE_LAN_PRINTER_PROXY gating, Netlify isBase64Encoded & RESEND_API_KEY + SMTP timeouts,
 *            revokedTokenHashes & reportTokens persistence, netlify.toml build-ignore, lazy /api/ai/quota.
 *   4. P2-D: Single-source package.json -> static /version.json, SW precache of all 43 src/ JS modules,
 *            SW == public/sw.js byte-identity, silent boot migration preserving shift/login,
 *            expanded idle-only update banner guard, duplicate 12s poll removed.
 *   5. P2-E: firestore.rules == database/firestore.rules ISO-string created_at void window,
 *            storage.rules /clients/{clientId}, non-prod-only bundleStylesheets, async pbkdf2.
 */

process.env.NODE_ENV = 'test';
process.env.DISABLE_AUTH_SELFTEST = 'true';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ✅ PASS: ${name}`);
  } catch (err) {
    failed++;
    console.error(`  ❌ FAIL: ${name}\n     ${err.message}`);
  }
}

async function run() {
  console.log('\n=====================================================================');
  console.log('🛡️  PRIORITY 2 (P2-A -> P2-E) HARDENING, RBAC & UPDATES VERIFICATION');
  console.log('=====================================================================\n');

  const authSvc = await import('../server/auth-service.js');
  const sheetsSvc = await import('../server/sheets-service.js');
  const rbacMod = await import('../src/core/rbac.js');
  const netlifyApi = await import('../netlify/functions/api.js');
  const pkg = JSON.parse(read('package.json'));

  // -------------------------------------------------------------------------
  // SUITE 1: P2-A Auth & Production Runtime Safety
  // -------------------------------------------------------------------------
  await test('P2A-01: isProductionRuntime detects Cloud Run (K_SERVICE), Netlify, and NODE_ENV=production', () => {
    const origNodeEnv = process.env.NODE_ENV;
    const origKService = process.env.K_SERVICE;
    const origNetlify = process.env.NETLIFY;
    try {
      process.env.NODE_ENV = 'test';
      process.env.K_SERVICE = 'billnaw-pos-api';
      assert.strictEqual(authSvc.isProductionRuntime(), false, 'NODE_ENV=test must stay non-production');

      process.env.NODE_ENV = 'development';
      process.env.K_SERVICE = 'billnaw-pos-api';
      assert.strictEqual(authSvc.isProductionRuntime(), true, 'K_SERVICE must trigger production runtime');

      delete process.env.K_SERVICE;
      process.env.NETLIFY = 'true';
      assert.strictEqual(authSvc.isProductionRuntime(), true, 'NETLIFY must trigger production runtime');

      delete process.env.NETLIFY;
      process.env.NODE_ENV = 'production';
      assert.strictEqual(authSvc.isProductionRuntime(), true, 'NODE_ENV=production must trigger production runtime');
    } finally {
      process.env.NODE_ENV = origNodeEnv;
      if (origKService === undefined) delete process.env.K_SERVICE; else process.env.K_SERVICE = origKService;
      if (origNetlify === undefined) delete process.env.NETLIFY; else process.env.NETLIFY = origNetlify;
    }
  });

  await test('P2A-02: getAuthTokenSecret fails closed in production when JWT_SECRET is missing', () => {
    const origNodeEnv = process.env.NODE_ENV;
    const origKService = process.env.K_SERVICE;
    const origJwt = process.env.JWT_SECRET;
    const origSess = process.env.SESSION_SECRET;
    const origOtp = process.env.OTP_TICKET_SECRET;
    const origAuth = process.env.AUTH_TOKEN_SECRET;
    try {
      process.env.NODE_ENV = 'production';
      process.env.K_SERVICE = 'billnaw-cloud-run';
      delete process.env.JWT_SECRET;
      delete process.env.SESSION_SECRET;
      delete process.env.OTP_TICKET_SECRET;
      delete process.env.AUTH_TOKEN_SECRET;

      assert.throws(() => authSvc.getAuthTokenSecret(), /JWT_SECRET/i, 'Must throw when JWT_SECRET missing in prod');

      process.env.JWT_SECRET = 'super-strong-prod-secret-key-2026';
      assert.strictEqual(authSvc.getAuthTokenSecret(), 'super-strong-prod-secret-key-2026');
    } finally {
      process.env.NODE_ENV = origNodeEnv;
      if (origKService === undefined) delete process.env.K_SERVICE; else process.env.K_SERVICE = origKService;
      if (origJwt === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = origJwt;
      if (origSess === undefined) delete process.env.SESSION_SECRET; else process.env.SESSION_SECRET = origSess;
      if (origOtp === undefined) delete process.env.OTP_TICKET_SECRET; else process.env.OTP_TICKET_SECRET = origOtp;
      if (origAuth === undefined) delete process.env.AUTH_TOKEN_SECRET; else process.env.AUTH_TOKEN_SECRET = origAuth;
    }
  });

  await test('P2A-03: REQUIRE_SIGNED_STAFF_TOKEN defaults fail-closed in production (401 without x-staff-token)', () => {
    const origNodeEnv = process.env.NODE_ENV;
    const origJwt = process.env.JWT_SECRET;
    const origReq = process.env.REQUIRE_SIGNED_STAFF_TOKEN;
    try {
      process.env.NODE_ENV = 'production';
      process.env.JWT_SECRET = 'prod-jwt-secret-minimum-16-chars-ok';
      delete process.env.REQUIRE_SIGNED_STAFF_TOKEN;

      assert.strictEqual(authSvc.isSignedStaffTokenRequired(), true);
      const shopTok = authSvc.createSignedAuthToken({ storeCode: 'SHOP_P2A', email: 'owner@p2a.test', role: 'Owner' });
      const resNoStaffTok = authSvc.enforceTenantRbac(
        { headers: { authorization: `Bearer ${shopTok}`, 'x-staff-role': 'Admin' }, query: {} },
        { targetStoreCode: 'SHOP_P2A', requiredPermission: 'settle_bills' }
      );
      assert.strictEqual(resNoStaffTok.authorized, false);
      assert.strictEqual(resNoStaffTok.status, 401);
      assert.strictEqual(resNoStaffTok.staffTokenInvalid, true);

      // Cold-boot GET /api/sync/store-data (requiredPermission: null) still succeeds so device fetches staff list
      const resBootGet = authSvc.enforceTenantRbac(
        { headers: { authorization: `Bearer ${shopTok}` }, query: {} },
        { targetStoreCode: 'SHOP_P2A', requiredPermission: null }
      );
      assert.strictEqual(resBootGet.authorized, true);
    } finally {
      process.env.NODE_ENV = origNodeEnv;
      if (origJwt === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = origJwt;
      if (origReq === undefined) delete process.env.REQUIRE_SIGNED_STAFF_TOKEN; else process.env.REQUIRE_SIGNED_STAFF_TOKEN = origReq;
    }
  });

  await test('P2A-04: server.js sets trust proxy and explicit CORS allowlist', () => {
    const serverSrc = read('server.js');
    assert.ok(serverSrc.includes("app.set('trust proxy', 1)"), 'Express must enable trust proxy');
    assert.ok(serverSrc.includes('function isAllowedCorsOrigin('), 'Express must define explicit CORS allowlist');
    assert.ok(!serverSrc.includes("res.setHeader('Access-Control-Allow-Origin', '*')"), 'Express must not wildcard CORS');
  });

  // -------------------------------------------------------------------------
  // SUITE 2: P2-B Multi-Role Workflow & Override Fixes
  // -------------------------------------------------------------------------
  await test('P2B-01: Manager gets Full Reports + KOT + Tables across rbac.js, staff.js, and auth-service.js', () => {
    assert.strictEqual(rbacMod.hasPermission('Manager', rbacMod.PERMISSIONS.VIEW_REPORTS), true);
    assert.strictEqual(rbacMod.hasPermission('Manager', rbacMod.PERMISSIONS.VIEW_EXPENSES), true);
    assert.strictEqual(rbacMod.hasPermission('Manager', rbacMod.PERMISSIONS.VIEW_TABLES), true);
    assert.strictEqual(rbacMod.hasPermission('Manager', rbacMod.PERMISSIONS.DISPATCH_KOT), true);
    assert.strictEqual(rbacMod.hasPermission('Cashier', rbacMod.PERMISSIONS.DISPATCH_KOT), true);
    assert.strictEqual(authSvc.hasRolePermission('Manager', 'view_reports'), true);
    assert.strictEqual(authSvc.hasRolePermission('Manager', 'view_expenses'), true);
    assert.strictEqual(authSvc.hasRolePermission('Cashier', 'dispatch_kot'), true);

    const staffJs = read('js/staff.js');
    assert.ok(
      staffJs.includes("['pos', 'tables', 'kds', 'menu', 'inventory', 'khata', 'customers', 'dashboard', 'settings']"),
      'Manager defaultAllowedTabs must include dashboard'
    );
    assert.ok(
      staffJs.includes("return ['pos', 'tables', 'kds', 'menu', 'inventory', 'khata', 'customers', 'dashboard'].includes(tabId);"),
      'canStaffAccessTab must allow Manager to access dashboard'
    );
    assert.ok(
      staffJs.includes("} else if (normRole === ROLES.MANAGER) {\n        if (navReports) navReports.classList.remove('locked');") ||
      staffJs.includes("} else if (normRole === ROLES.MANAGER) {\r\n        if (navReports) navReports.classList.remove('locked');"),
      'enforcePermissions must unlock navReports for Manager'
    );
  });

  await test('P2B-02: switchTabDirect honors explicit bypassTabRbac from verified Spot Manager Override', () => {
    const settingsJs = read('js/settings.js');
    assert.ok(settingsJs.includes('switchTabDirect(tabId, { bypassTabRbac: true });'), 'Override callback must pass bypassTabRbac');
    assert.ok(settingsJs.includes('function switchTabDirect(tabId, options = {})'), 'switchTabDirect must accept options');
    assert.ok(settingsJs.includes('if (!bypassTabRbac && _activeStaffNav'), 'switchTabDirect must check !bypassTabRbac');
  });

  await test('P2B-03: Cashier spot-override VOID mints least-privilege 5-min elevatedVoid token (grants void_invoice ONLY)', () => {
    const shopTok = authSvc.createSignedAuthToken({ storeCode: 'SHOP_VOID', email: 'owner@void.test', role: 'Owner' });
    const authRes = { authorized: true, storeCode: 'SHOP_VOID', user: { email: 'owner@void.test', role: 'Owner', storeCode: 'SHOP_VOID' } };
    const storeState = {
      profile: {},
      staff: [
        { id: 1, name: 'Boss', role: 'Manager', pin: '4321', status: 'Active' },
        { id: 2, name: 'Cashier1', role: 'Cashier', pin: '2222', status: 'Active' }
      ]
    };

    // Cashier PIN cannot authorize elevateVoid
    const denied = authSvc.issueStaffSessionTokenForStore({
      authResult: authRes,
      storeState,
      pin: '2222',
      staffId: 2,
      elevateVoid: true
    });
    assert.strictEqual(denied.ok, false);
    assert.strictEqual(denied.status, 403);

    // Unauthenticated caller (no callerStaffToken) CANNOT escalate to Cashier via untrusted staffId: 2 (clamps to Floor Server)
    const unauthEscalation = authSvc.issueStaffSessionTokenForStore({
      authResult: authRes,
      storeState,
      pin: '4321',
      staffId: 2,
      elevateVoid: true
    });
    assert.strictEqual(unauthEscalation.ok, true);
    assert.strictEqual(unauthEscalation.staff.role, 'Floor Server', 'R1.1: Missing callerStaffToken must clamp unauthenticated caller to Floor Server');

    // Legitimate verified Cashier callerStaffToken + Manager PIN authorizes short-lived 5-min elevatedVoid token preserving Cashier base role
    const cashierSess = authSvc.issueStaffSessionTokenForStore({
      authResult: authRes,
      storeState,
      pin: '2222',
      staffId: 2
    });
    assert.strictEqual(cashierSess.ok, true);
    const issued = authSvc.issueStaffSessionTokenForStore({
      authResult: authRes,
      storeState,
      pin: '4321',
      staffId: 2,
      callerStaffToken: cashierSess.staffToken,
      elevateVoid: true
    });
    assert.strictEqual(issued.ok, true);
    assert.strictEqual(issued.elevatedVoid, true);
    assert.strictEqual(issued.expiresIn, 300);
    assert.strictEqual(issued.staff.role, 'Cashier');
    assert.strictEqual(String(issued.approvedBy?.id), '1');

    // Grants void_invoice
    const voidCheck = authSvc.verifyEndpointAccess({
      authResult: authRes,
      eventOrReq: { headers: { 'x-staff-token': issued.staffToken } },
      requiredPermission: 'void_invoice'
    });
    assert.strictEqual(voidCheck.allowed, true);
    assert.strictEqual(voidCheck.elevatedVoid, true);

    // Does NOT grant change_settings or manage_staff
    const settingsCheck = authSvc.verifyEndpointAccess({
      authResult: authRes,
      eventOrReq: { headers: { 'x-staff-token': issued.staffToken } },
      requiredPermission: 'change_settings'
    });
    assert.strictEqual(settingsCheck.allowed, false);
    assert.strictEqual(settingsCheck.status, 403);

    // Client wiring verified
    const dashJs = read('js/dashboard.js');
    const coreJs = read('js/core.js');
    assert.ok(dashJs.includes('grantVoidSession: true'), 'voidTransaction must request grantVoidSession');
    assert.ok(coreJs.includes('billnaw_void_override_token') && coreJs.includes('isVoidSyncPayload'), 'billnawFetch must attach elevatedVoid token only for VOID payloads');
  });

  // -------------------------------------------------------------------------
  // SUITE 3: P2-C Cloud Run Readiness, Netlify Parity & Credit Reduction
  // -------------------------------------------------------------------------
  await test('P2C-01: Express server has 12mb limit, /api/* JSON 404, no-store SW/version.json, keepAliveTimeout, and LAN proxy gate', () => {
    const serverSrc = read('server.js');
    assert.ok(serverSrc.includes("express.json({ limit: '12mb' })"), 'JSON body limit must be 12mb');
    assert.ok(serverSrc.includes("app.all('/api/*'"), 'Unknown /api/* routes must return JSON 404');
    assert.ok(serverSrc.includes("cleanP === '/sw.js' || cleanP === '/service-worker.js' || cleanP === '/version.json'"), 'SW & version.json must set no-store');
    assert.ok(serverSrc.includes('serverInstance.keepAliveTimeout = 65000'), 'keepAliveTimeout must be 65000 for Cloud Run');
    assert.ok(serverSrc.includes('serverInstance.headersTimeout = 70000'), 'headersTimeout must be 70000');
    assert.ok(serverSrc.includes("ENABLE_LAN_PRINTER_PROXY !== 'true'"), '/api/print/network must be gated in production');
  });

  await test('P2C-02: Netlify handler decodes isBase64Encoded bodies, validates sheets action, wires RESEND_API_KEY + SMTP timeouts', async () => {
    const apiSrc = read('netlify/functions/api.js');
    assert.ok(apiSrc.includes('event.isBase64Encoded'), 'Netlify handler must decode isBase64Encoded bodies');
    assert.ok(apiSrc.includes('RESEND_API_KEY'), 'Netlify OTP sender must support RESEND_API_KEY');
    assert.ok(apiSrc.includes('connectionTimeout: 8000') && apiSrc.includes('socketTimeout: 10000'), 'Netlify SMTP transport must set explicit timeouts');

    // Verify base64-encoded JSON body actually decodes on a real Netlify handler call
    const shopTok = authSvc.createSignedAuthToken({ storeCode: 'SHOP_B64', email: 'b64@test.com', role: 'Owner' });
    const staffTok = authSvc.createStaffSessionToken({ storeCode: 'SHOP_B64', email: 'b64@test.com', staffId: '1', role: 'Admin' });
    const encodedPayload = Buffer.from(JSON.stringify({ action: 'bad action!!' }), 'utf8').toString('base64');
    const b64Res = await netlifyApi.handler({
      httpMethod: 'POST',
      path: '/api/sync-sheets',
      isBase64Encoded: true,
      body: encodedPayload,
      headers: { authorization: `Bearer ${shopTok}`, 'x-staff-token': staffTok, 'x-shop-id': 'SHOP_B64' }
    }, {});
    assert.strictEqual(b64Res.statusCode, 400, 'Invalid sheets action from base64 body must return 400');

    // Direct relayGoogleSheetsAction invalid action test
    await assert.rejects(
      () => sheetsSvc.relayGoogleSheetsAction({ action: '', clientId: 'SHOP_B64', data: {} }),
      /Invalid or missing Google Sheets relay action/
    );
  });

  await test('P2C-03: netlify.toml skips docs/test-only builds and /api/ai/quota is lazy-loaded', () => {
    const toml = read('netlify.toml');
    assert.ok(toml.includes('ignore = "git diff --quiet'), 'netlify.toml must have build ignore rule for docs/tests');
    assert.ok(toml.includes('for = "/version.json"'), 'netlify.toml must set no-store headers on /version.json');
    const settingsJs = read('js/settings.js');
    const menuJs = read('js/menu.js');
    assert.ok(settingsJs.includes('isSettingsVisible') && settingsJs.includes('300000'), 'Settings AI quota fetch must be lazy + 5-min throttled');
    assert.ok(menuJs.includes('isMenuVisible') && menuJs.includes('300000'), 'Menu AI quota pill must be lazy + 5-min throttled');
  });

  // -------------------------------------------------------------------------
  // SUITE 4: P2-D Auto-Version & Zero-"Clear Data" Smooth PWA Updates
  // -------------------------------------------------------------------------
  await test('P2D-01: Single-source package.json version matches version.json, SW, public/sw.js, index.html, dashboard.js, shop-auth.js, and /api/version', async () => {
    const verJson = JSON.parse(read('version.json'));
    const rootSw = read('service-worker.js');
    const pubSw = read('public/sw.js');
    const html = read('index.html');
    const dashJs = read('js/dashboard.js');
    const shopAuthJs = read('js/shop-auth.js');

    assert.strictEqual(verJson.version, pkg.version, 'version.json must match package.json version');
    assert.strictEqual(verJson.assetVer, pkg.assetVer, 'version.json assetVer must match package.json assetVer');
    assert.ok(fs.readFileSync(path.join(ROOT, 'service-worker.js')).equals(fs.readFileSync(path.join(ROOT, 'public/sw.js'))), 'service-worker.js and public/sw.js must be byte-identical');
    assert.ok(rootSw.includes(`CACHE_VERSION = 'billnaw-pos-shell-v${pkg.version}'`));
    assert.ok(rootSw.includes(`ASSET_VER = '${pkg.assetVer}'`));
    assert.ok(html.includes(`id="settingsAppVersionBadge" class="settings-pill-badge is-slate">v${pkg.version}</span>`));
    assert.ok(html.includes(`id="supportAppVersion">v${pkg.version} (Latest)</strong>`));
    assert.ok(dashJs.includes(`chart.umd.min.js?v=${pkg.assetVer}`));
    assert.ok(shopAuthJs.includes(`const CLIENT_APP_VERSION = '${pkg.version}';`));

    const apiVerRes = await netlifyApi.handler({ httpMethod: 'GET', path: '/api/version', headers: {} }, {});
    assert.strictEqual(apiVerRes.statusCode, 200);
    assert.strictEqual(JSON.parse(apiVerRes.body).version, pkg.version);
  });

  await test('P2D-02: All /src/**/*.js modules are precached in service-worker.js and /version.json bypasses SW cache', () => {
    const rootSw = read('service-worker.js');
    assert.ok(rootSw.includes("url.pathname === '/version.json'"), 'SW must bypass /version.json');

    const srcFiles = [];
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith('.js')) {
          srcFiles.push('./' + path.relative(ROOT, full).replace(/\\/g, '/'));
        }
      }
    };
    walk(path.join(ROOT, 'src'));
    assert.ok(srcFiles.length >= 43, `Expected >= 43 /src/**/*.js files, found ${srcFiles.length}`);
    const missing = srcFiles.filter((f) => !rootSw.includes(`'${f}'`));
    assert.deepStrictEqual(missing, [], `Missing /src/**/*.js modules in SW precache: ${missing.join(', ')}`);
  });

  await test('P2D-03: Silent boot migration, static /version.json primary, no duplicate 12s poll, and expanded idle update banner', () => {
    const shopAuthJs = read('js/shop-auth.js');
    const swRegJs = read('js/sw-register.js');
    assert.ok(shopAuthJs.includes('function runSilentBootSchemaMigration()'), 'Silent boot migration missing');
    assert.ok(shopAuthJs.includes("fetch('/version.json?t='"), 'Update checker must prefer static /version.json');
    assert.ok(!shopAuthJs.includes('setTimeout(() => { checkForAppUpdates(false); }, 12000)'), 'Duplicate 12s poll must be removed');
    assert.ok(shopAuthJs.includes("'billnaw_active_staff', 'billnaw_staff_token', 'billnaw_pin_verified_at'"), 'applyAppUpdate must preserve 24h staff shift');
    assert.ok(swRegJs.includes('_hasFocusedEditableInput') && swRegJs.includes('swIdleUpdateBanner'), 'sw-register.js must guard focused inputs and show idle banner');
    assert.ok(swRegJs.includes("_isModalVisible('menuModal')") && swRegJs.includes("_isModalVisible('staffModal')"), 'sw-register.js must guard admin/form modals');
  });

  // -------------------------------------------------------------------------
  // SUITE 5: P2-E Firebase Rules & Async Hygiene (Git Only)
  // -------------------------------------------------------------------------
  await test('P2E-01: firestore.rules == database/firestore.rules supports ISO-8601 string created_at and storage.rules covers /clients/{clientId}', () => {
    const fsRoot = fs.readFileSync(path.join(ROOT, 'firestore.rules'));
    const fsDb = fs.readFileSync(path.join(ROOT, 'database', 'firestore.rules'));
    assert.ok(fsRoot.equals(fsDb), 'firestore.rules and database/firestore.rules must be byte-identical');
    const fsText = fsRoot.toString('utf8');
    assert.ok(fsText.includes('function isIsoDateStringWithin30Days(val)'), 'Firestore rules must support ISO-8601 string created_at');
    assert.ok(fsText.includes('timestamp.date(int(val[0:4]), int(val[5:7]), int(val[8:10]))'), 'Firestore rules must parse ISO date with timestamp.date');

    const stRoot = fs.readFileSync(path.join(ROOT, 'storage.rules'));
    const stDb = fs.readFileSync(path.join(ROOT, 'database', 'storage.rules'));
    assert.ok(stRoot.equals(stDb), 'storage.rules and database/storage.rules must be byte-identical');
    const stText = stRoot.toString('utf8');
    assert.ok(stText.includes('match /clients/{clientId}'), 'storage.rules must cover /clients/{clientId}');
    assert.ok(stText.includes("id != '_auth'"), 'storage.rules must protect _auth');
  });

  await test('P2E-02: server.js skips sync bundleStylesheets in prod & auth-service exposes hashPasswordAsync', async () => {
    const serverSrc = read('server.js');
    assert.ok(serverSrc.includes('if (!isProductionRuntime()) {\n  try {\n    const cssDir') || serverSrc.includes('if (!isProductionRuntime()) {\r\n  try {\r\n    const cssDir'), 'server.js must guard bundleStylesheets with !isProductionRuntime()');
    const syncH = authSvc.hashPassword('Pass123!', 'abcdef0123456789');
    const asyncH = await authSvc.hashPasswordAsync('Pass123!', 'abcdef0123456789');
    assert.strictEqual(asyncH, syncH, 'hashPasswordAsync must match hashPassword output exactly');
  });

  // -------------------------------------------------------------------------
  // SUITE 6: P2 Review Remediation Hardening (Security + Code Review Fixes)
  // -------------------------------------------------------------------------
  await test('P2R-01: elevatedVoid is NEVER sliding-refreshed & defaults missing staffId to Floor Server', () => {
    const authRes = { authorized: true, storeCode: 'SHOP_VOID2', user: { email: 'owner@void2.test', role: 'Owner', storeCode: 'SHOP_VOID2' } };
    const shopTok = authSvc.createSignedAuthToken({ storeCode: 'SHOP_VOID2', email: 'owner@void2.test', role: 'Owner' });
    const storeState = {
      profile: {},
      staff: [{ id: 1, name: 'Boss', role: 'Manager', pin: '4321', status: 'Active' }]
    };

    // Missing staffId defaults to least-privilege Floor Server (NOT Cashier)
    const noStaffIssued = authSvc.issueStaffSessionTokenForStore({
      authResult: authRes,
      storeState,
      pin: '4321',
      elevateVoid: true
    });
    assert.strictEqual(noStaffIssued.ok, true);
    assert.strictEqual(noStaffIssued.staff.role, 'Floor Server');

    // computeSlidingTokenRefreshes MUST NOT refresh elevatedVoid into a 24h staff token
    const refreshes = authSvc.computeSlidingTokenRefreshes(
      { headers: { authorization: `Bearer ${shopTok}`, 'x-staff-token': noStaffIssued.staffToken }, query: {} },
      authRes
    );
    assert.strictEqual(refreshes.refreshedStaffToken, null, 'elevatedVoid token must never be sliding-refreshed');

    // sync-service separates allowVoidOnly from allowVoidAndEdit
    const syncSrc = read('server/sync-service.js');
    assert.ok(syncSrc.includes('const canVoidOnly = payload.allowVoidOnly === true;'), 'sync-service must enforce allowVoidOnly without allowing financial edits');
  });

  await test('P2R-02: Resend sender uses valid RFC 5322 address & prod never logs plaintext OTP', () => {
    const apiSrc = read('netlify/functions/api.js');
    const authSrc = read('server/auth-service.js');
    assert.ok(apiSrc.includes("rawCfgFrom.includes('@')"), 'Netlify Resend must validate @ in CONFIG.email.from');
    assert.ok(apiSrc.includes('resendFailureDetail'), 'Netlify Resend must report real Resend error when SMTP absent');
    assert.ok(authSrc.includes("rawCfgFrom.includes('@')"), 'auth-service Resend must validate @ in CONFIG.email.from');
    assert.ok(authSrc.includes('if (!isProductionRuntime()) {\n    console.log(`[AUTH OTP]') || authSrc.includes('if (!isProductionRuntime()) {\r\n    console.log(`[AUTH OTP]'), 'Plaintext OTP console.log must be disabled in production');
  });

  await test('P2R-03: Manager can open Daily Z-Report statements & Cashier spot-override VOID rolls back on offline/failure', () => {
    const settingsJs = read('js/settings.js');
    const stubsJs = read('js/defensive-stubs.js');
    const staffJs = read('js/staff.js');
    const dashJs = read('js/dashboard.js');
    assert.ok(settingsJs.includes("if (normRole !== 'Admin' && normRole !== 'Manager')"), 'openStatementModal in settings.js must allow Manager');
    assert.ok(stubsJs.includes("if (norm !== 'Admin' && norm !== 'Manager')"), 'openStatementModal stub must allow Manager');
    assert.ok(staffJs.includes('if (!mintedVoidTok && !callerIsSupervisor)'), 'Cashier spot-override VOID must fail closed when server approval token fails');
    assert.ok(dashJs.includes('if (syncResult === false && (lastSyncStatus === 403 || isSpotOverrideVoid))'), 'Cashier spot-override VOID must roll back on non-403 sync failures too');
  });

  await test('P2R-04: runPendingCleanUpgradeResync preserves valid <24h shift, sw-register guards PIN overlays, and firestore.rules bounds create dates', () => {
    const coreJs = read('js/core.js');
    const swRegJs = read('js/sw-register.js');
    const rulesTxt = read('firestore.rules');
    assert.ok(coreJs.includes('hasValidPreservedShift'), 'runPendingCleanUpgradeResync must preserve valid <24h shift');
    assert.ok(swRegJs.includes("_isModalVisible('loginOverlay')") && swRegJs.includes("_isModalVisible('spotManagerOverrideModal')"), 'sw-register.js must guard PIN/auth overlays');
    assert.ok(rulesTxt.includes('function isValidIsoCreateDate(val)') && rulesTxt.includes('request.time.toMillis() + 300000'), 'isValidInvoiceCreate must bound ISO string and int timestamp');
  });

  console.log('\n---------------------------------------------------------------------');
  console.log(`📊 PRIORITY 2 TEST SUMMARY: ${passed} Passed, ${failed} Failed`);
  console.log('---------------------------------------------------------------------\n');
  if (failed > 0) process.exit(1);
}

run().catch((err) => {
  console.error('Fatal P2 test runner error:', err);
  process.exit(1);
});
