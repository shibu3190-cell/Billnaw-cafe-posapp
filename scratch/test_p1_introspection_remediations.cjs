// scratch/test_p1_introspection_remediations.cjs
// TDD Suite for Priority 1 Introspection Fixes:
//   P1-A: Unified modal backdrop guard, z-index hierarchy, post-CloudSync PIN gate, SW cache race, Chart.js ver, BroadcastChannel isolation
//   P1-B: Fail-closed subscription on Firestore 403/429/503, cafes/clients parity, _hasPendingOfflineQueueForBgSync, billnawFetch elevation scope, SDK write guards
//   P1-C: Local IDB menu photo preservation, cloud reconcile sanitization, savePurchaseOrder export, offline pos-deduct queue
//   P1-D: Culinary Inventory Firestore persistence across cold starts + existing shops/cafes/clients stores

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const vm = require('vm');
const { pathToFileURL } = require('url');

process.env.NODE_ENV = 'test';

const ROOT = path.resolve(__dirname, '..');

function sendHttp(port, method, reqPath, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = body !== null ? JSON.stringify(body) : null;
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: reqPath,
        method,
        headers: {
          'Content-Type': 'application/json',
          ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {}),
          ...headers
        }
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let parsed = raw;
          try { parsed = JSON.parse(raw); } catch (_) {}
          resolve({ status: res.statusCode, headers: res.headers, body: parsed, raw });
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function runTests() {
  let passed = 0;
  let failed = 0;
  const failures = [];

  async function test(name, fn) {
    try {
      await fn();
      console.log(`  PASS: ${name}`);
      passed++;
    } catch (err) {
      console.error(`  FAIL: ${name}\n    -> ${err && err.message ? err.message : err}`);
      failures.push(name);
      failed++;
    }
  }

  const coreJs = fs.readFileSync(path.join(ROOT, 'js', 'core.js'), 'utf8');
  const appJs = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8');
  const stubsJs = fs.readFileSync(path.join(ROOT, 'js', 'defensive-stubs.js'), 'utf8');
  const settingsJs = fs.readFileSync(path.join(ROOT, 'js', 'settings.js'), 'utf8');
  const shopAuthJs = fs.readFileSync(path.join(ROOT, 'js', 'shop-auth.js'), 'utf8');
  const cloudSyncJs = fs.readFileSync(path.join(ROOT, 'js', 'cloud-sync.js'), 'utf8');
  const dashJs = fs.readFileSync(path.join(ROOT, 'js', 'dashboard.js'), 'utf8');
  const customersJs = fs.readFileSync(path.join(ROOT, 'js', 'customers.js'), 'utf8');
  const culinaryJs = fs.readFileSync(path.join(ROOT, 'js', 'culinary_inventory.js'), 'utf8');
  const swJs = fs.readFileSync(path.join(ROOT, 'service-worker.js'), 'utf8');
  const pubSwJs = fs.readFileSync(path.join(ROOT, 'public', 'sw.js'), 'utf8');
  const indexHtml = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const modalsCss = fs.readFileSync(path.join(ROOT, 'css', 'modals.css'), 'utf8');

  console.log('====================================================================');
  console.log('TDD SUITE: PRIORITY 1 INTROSPECTION REMEDIATIONS & CULINARY FIRESTORE');
  console.log('====================================================================\n');

  // -------------------------------------------------------------------------
  // SECTION 1: Modal Lockout, Z-Index, Post-CloudSync PIN Gate & SW Safety
  // -------------------------------------------------------------------------
  await test('P1-A1: Backdrop click cannot dismiss security/auth overlays in app.js or js/core.js', () => {
    const lockedIds = [
      'loginOverlay',
      'terminalLockOverlay',
      'firstLoginPinModal',
      'deviceRevokedOverlay',
      'deviceLockedOverlay',
      'subscriptionRevokedOverlay',
      'activationOverlay',
      'shopAuthModal',
      'cloudSyncOverlay',
      'devicePairingOverlay',
      'spotManagerOverrideModal',
      'staffProfileSelector',
      'adminForgotPinModal',
      'appUpdateInstallOverlay'
    ];
    // Simulate backdrop clicks against DOM listener(s) registered by js/core.js and app.js
    const coreStart = coreJs.indexOf('function openModal(id)');
    const coreEnd = coreJs.indexOf('// 🔒 AUTHORITATIVE API TOKEN', coreStart);
    const appListenerStart = appJs.indexOf('// Modal Backdrop Click Dismissal');
    const appListenerEnd = appJs.indexOf('// Topbar Cloud Auth', appListenerStart);

    const clickHandlers = [];
    const closedIds = [];
    const fakeDocument = {
      addEventListener: (ev, fn) => { if (ev === 'click') clickHandlers.push(fn); },
      getElementById: () => null
    };
    const sandboxCore = {
      document: fakeDocument,
      window: {},
      console
    };
    sandboxCore.window.window = sandboxCore.window;
    vm.createContext(sandboxCore);
    // Inject openModal/closeModal + backdrop listener cleanly
    const listenerOnly = coreJs.slice(coreJs.indexOf('// Global Backdrop Dismissal'), coreEnd);
    vm.runInContext(
      `var window = globalThis;\nvar __closed = [];\nfunction closeModal(id) { __closed.push(id); }\n` + listenerOnly,
      sandboxCore
    );
    if (appListenerStart !== -1 && appListenerEnd > appListenerStart) {
      vm.runInContext(appJs.slice(appListenerStart, appListenerEnd), sandboxCore);
    }

    assert.ok(clickHandlers.length >= 1, 'At least one backdrop click handler must exist');
    for (const lockId of lockedIds) {
      sandboxCore.__closed.length = 0;
      const targetEl = {
        id: lockId,
        style: { display: 'flex' },
        classList: { contains: (c) => c === 'modal-overlay' },
        querySelector: () => ({ click: () => closedIds.push(`btn:${lockId}`) })
      };
      clickHandlers.forEach(fn => fn({ target: targetEl }));
      assert.strictEqual(targetEl.style.display, 'flex', `Backdrop click must NEVER hide ${lockId}`);
      assert.strictEqual(sandboxCore.__closed.length, 0, `Backdrop click must NEVER call closeModal(${lockId})`);
    }

    // Operational modal must still dismiss on backdrop click
    sandboxCore.__closed.length = 0;
    const okModal = {
      id: 'moreHubModal',
      style: { display: 'flex' },
      classList: { contains: (c) => c === 'modal-overlay' },
      querySelector: () => null
    };
    clickHandlers.forEach(fn => fn({ target: okModal }));
    assert.ok(
      sandboxCore.__closed.includes('moreHubModal') || okModal.style.display === 'none',
      'Operational modal must still dismiss on backdrop click'
    );
  });

  await test('P1-A1b: Escape key (dismissTopModal) refuses to close NON_DISMISSIBLE security/auth overlays', () => {
    const coreStart = coreJs.indexOf('function openModal(id)');
    const coreEnd = coreJs.indexOf('// 🔒 AUTHORITATIVE API TOKEN', coreStart);
    const guardSlice = coreJs.slice(coreJs.indexOf('// Global Backdrop Dismissal'), coreEnd);
    const dismissStart = appJs.indexOf('function dismissTopModal()');
    const dismissEnd = appJs.indexOf('// Modal Backdrop Click Dismissal', dismissStart);
    assert.ok(dismissStart > 0 && dismissEnd > dismissStart, 'Must locate dismissTopModal() in app.js');

    let modalsMap = {};
    const closedModals = [];
    const sandbox = {
      window: {},
      document: {
        addEventListener: () => {},
        querySelectorAll: (sel) => (sel.includes('.modal-overlay') ? Object.values(modalsMap) : []),
        getElementById: (id) => modalsMap[id] || null
      },
      getComputedStyle: (el) => ({ display: el.style.display || 'none', visibility: 'visible', opacity: '1', zIndex: String(el._z || 1000) }),
      console
    };
    sandbox.window.window = sandbox.window;
    vm.createContext(sandbox);
    vm.runInContext(
      `var window = globalThis;\nfunction closeModal(id) { __closedList.push(id); if (__modals[id]) __modals[id].style.display = 'none'; }\n` +
      guardSlice + '\n' + appJs.slice(dismissStart, dismissEnd),
      sandbox
    );
    sandbox.__closedList = closedModals;
    sandbox.__modals = modalsMap;

    const lockedEl = { id: 'deviceLockedOverlay', style: { display: 'flex' }, _z: 1000042, classList: { contains: () => false }, querySelector: () => null };
    const authEl = { id: 'shopAuthModal', style: { display: 'flex' }, _z: 1000035, classList: { contains: () => false }, querySelector: () => null };
    modalsMap = { deviceLockedOverlay: lockedEl, shopAuthModal: authEl };
    assert.strictEqual(sandbox.dismissTopModal(), false, 'Escape must NOT dismiss deviceLockedOverlay or shopAuthModal');
    assert.strictEqual(closedModals.length, 0, 'Escape must NOT call closeModal for locked overlays');

    const opEl = { id: 'moreHubModal', style: { display: 'flex' }, _z: 1000, classList: { contains: () => true }, querySelector: () => ({ click: () => sandbox.closeModal('moreHubModal') }) };
    modalsMap = { moreHubModal: opEl };
    assert.strictEqual(sandbox.dismissTopModal(), true, 'Escape should dismiss operational modal');
    assert.deepStrictEqual(closedModals, ['moreHubModal']);
  });

  await test('P1-A2: Overlay z-index hierarchy cleanly ordered (deviceLockedOverlay > shopAuthModal, appUpdatePopup < toast-container)', () => {
    const devLockMatch = coreJs.match(/deviceLockedOverlay:\s*'(\d+)'/);
    const shopAuthMatch = coreJs.match(/shopAuthModal:\s*'(\d+)'/);
    assert.ok(devLockMatch && shopAuthMatch, 'Must find z-index constants in js/core.js');
    assert.ok(
      Number(devLockMatch[1]) > Number(shopAuthMatch[1]),
      `deviceLockedOverlay (${devLockMatch[1]}) must be above shopAuthModal (${shopAuthMatch[1]})`
    );
    assert.ok(!modalsCss.includes('#staffSwitchModal { z-index: 1000030 !important; }'), 'Duplicate conflicting #staffSwitchModal z-index in css/modals.css must be removed');
    const popupZMatch = indexHtml.match(/id="appUpdatePopup"[^>]*z-index:\s*(\d+)/);
    assert.ok(popupZMatch && Number(popupZMatch[1]) < 1000050, `appUpdatePopup z-index must be < 1000050, got ${popupZMatch && popupZMatch[1]}`);
  });

  await test('P1-A3: Boot post-cloudSync PIN gate closes _isDefaultBootStaffFallback & locked/expired reload bypasses', () => {
    assert.ok(coreJs.includes('function enforcePostCloudSyncStaffLock('), 'js/core.js must define enforcePostCloudSyncStaffLock()');
    assert.ok(appJs.includes('enforcePostCloudSyncStaffLock'), 'app.js must invoke enforcePostCloudSyncStaffLock after hiding cloudSyncOverlay');
    const fnStart = coreJs.indexOf('function enforcePostCloudSyncStaffLock()');
    const fnEnd = coreJs.indexOf('function start24hShiftMonitor', fnStart);
    assert.ok(fnStart > 0 && fnEnd > fnStart);
    const fnSrc = coreJs.slice(fnStart, fnEnd);

    const runPostSync = ({ locked, lastPin, currentStaff, fallback }) => {
      const store = new Map([
        ['billnaw_auth_token', 'tok_12345'],
        ['billnaw_auth_mode', 'authenticated']
      ]);
      if (locked) store.set('billnaw_terminal_locked', 'true');
      if (lastPin !== null) store.set('billnaw_pin_verified_at', String(lastPin));
      let shownPicker = false;
      let lockedCall = false;
      const sb = {
        localStorage: { getItem: (k) => (store.has(k) ? store.get(k) : null) },
        window: {
          location: { search: '' },
          currentStaff,
          _isDefaultBootStaffFallback: fallback,
          _justCompletedV3CleanResync: false,
          isTerminalLocked: locked,
          getActiveAuthOverlay: () => null
        },
        shopProfile: { name: 'Test Cafe' },
        showStaffProfileSelector: () => { shownPicker = true; },
        lockTerminal: () => { lockedCall = true; },
        checkDeviceAuthExpiration: () => false,
        Date
      };
      sb.window.localStorage = sb.localStorage;
      sb.window.showStaffProfileSelector = sb.showStaffProfileSelector;
      sb.window.lockTerminal = sb.lockTerminal;
      sb.window.checkDeviceAuthExpiration = sb.checkDeviceAuthExpiration;
      vm.createContext(sb);
      vm.runInContext(fnSrc, sb);
      return { triggered: sb.enforcePostCloudSyncStaffLock(), shownPicker, lockedCall };
    };

    const lockedReload = runPostSync({ locked: true, lastPin: Date.now(), currentStaff: null, fallback: false });
    assert.strictEqual(lockedReload.triggered, true, 'Locked terminal reload must trigger post-CloudSync PIN gate even when _isDefaultBootStaffFallback is false');
    assert.ok(lockedReload.shownPicker || lockedReload.lockedCall);

    const expiredReload = runPostSync({ locked: false, lastPin: Date.now() - (25 * 3600 * 1000), currentStaff: { id: 1, role: 'Cashier' }, fallback: false });
    assert.strictEqual(expiredReload.triggered, true, 'Expired 24h PIN reload must trigger post-CloudSync PIN gate');

    const validReload = runPostSync({ locked: false, lastPin: Date.now() - 1000, currentStaff: { id: 1, role: 'Cashier' }, fallback: false });
    assert.strictEqual(validReload.triggered, false, 'Unlocked valid 24h shift must NOT force PIN gate unnecessarily');

    // Real showStaffProfileSelector / hideStaffProfileSelector must hide & block "Skip" when _isDefaultBootStaffFallback is true even if < 24h PIN exists!
    const selStart = cloudSyncJs.indexOf('function showStaffProfileSelector(');
    const selEnd = cloudSyncJs.indexOf('function _renderStaffProfileCards()', selStart);
    assert.ok(selStart > 0 && selEnd > selStart, 'Must locate showStaffProfileSelector & hideStaffProfileSelector in js/cloud-sync.js');
    const skipBtnEl = { style: { display: '' } };
    const overlayEl = { style: { display: 'none' }, querySelector: () => skipBtnEl };
    const titleEl = { innerText: '' };
    const csSandbox = {
      document: {
        getElementById: (id) => (id === 'staffProfileSelector' ? overlayEl : (id === 'staffSelectorShopName' ? titleEl : null))
      },
      window: {
        _isDefaultBootStaffFallback: true,
        isTerminalLocked: false,
        currentStaff: { id: 1, role: 'Admin' },
        shopProfile: { name: 'Skip Guard Cafe' },
        getActiveAuthOverlay: () => null,
        setActiveAuthOverlay: () => { overlayEl.style.display = 'flex'; }
      },
      localStorage: {
        getItem: (k) => (k === 'billnaw_pin_verified_at' ? String(Date.now() - 1000) : null)
      },
      _cloudSyncHideTimer: null,
      _cancelStaffPinEntry: () => {},
      _renderStaffProfileCards: () => {},
      showToast: () => {},
      Date
    };
    csSandbox.window.window = csSandbox.window;
    vm.createContext(csSandbox);
    vm.runInContext(cloudSyncJs.slice(selStart, selEnd), csSandbox);
    csSandbox.showStaffProfileSelector('Skip Guard Cafe');
    assert.strictEqual(skipBtnEl.style.display, 'none', 'Skip button MUST be hidden when _isDefaultBootStaffFallback is true even with <24h PIN');
    assert.strictEqual(csSandbox.hideStaffProfileSelector(false), false, 'hideStaffProfileSelector MUST refuse skip dismiss when _isDefaultBootStaffFallback is true');
  });

  await test('P1-A4: forceCheckAppUpdate (stubs + settings) & applyAppUpdate preserve offline shell; logout keys include POS deduct queue; Chart.js synced', () => {
    assert.ok(!stubsJs.includes('caches.delete('), 'js/defensive-stubs.js forceCheckAppUpdate must NOT delete caches synchronously before SW reload');
    const settingsForceStart = settingsJs.indexOf('async function forceCheckAppUpdate');
    const settingsForceEnd = settingsJs.indexOf('\nasync function ', settingsForceStart + 10);
    const settingsForceSlice = settingsForceEnd > settingsForceStart ? settingsJs.slice(settingsForceStart, settingsForceEnd) : settingsJs.slice(settingsForceStart, settingsForceStart + 1500);
    assert.ok(!settingsForceSlice.includes('caches.delete('), 'js/settings.js forceCheckAppUpdate must NOT delete CacheStorage synchronously before SW reload');
    assert.ok(coreJs.includes('billnaw_pending_pos_deduct_queue'), 'js/core.js TENANT_CACHE_LOCALSTORAGE_KEYS must include billnaw_pending_pos_deduct_queue');
    assert.ok(shopAuthJs.includes('billnaw_pending_pos_deduct_queue'), 'js/shop-auth.js TENANT_LS_KEYS must include billnaw_pending_pos_deduct_queue');
    assert.ok(settingsJs.includes('billnaw_pending_pos_deduct_queue'), 'js/settings.js clear list must include billnaw_pending_pos_deduct_queue');

    const applyStart = shopAuthJs.indexOf('async function applyAppUpdate');
    const applyEnd = shopAuthJs.indexOf('window.applyAppUpdate = applyAppUpdate', applyStart);
    assert.ok(applyStart > 0 && applyEnd > applyStart);
    const applySlice = shopAuthJs.slice(applyStart, applyEnd);
    assert.ok(!applySlice.includes('caches.delete('), 'applyAppUpdate must NOT call caches.delete before incoming SW finishes precaching (SW activate cleans old caches safely)');
    assert.ok(shopAuthJs.includes('async function purgeDeviceCookiesAndCaches()') && shopAuthJs.includes('caches.delete('), 'Logout cleanup must still delete caches safely');

    assert.strictEqual(swJs, pubSwJs, 'service-worker.js and public/sw.js must remain byte-identical');
    const assetMatch = swJs.match(/ASSET_VER = '(\d+)'/);
    assert.ok(assetMatch, 'Must find ASSET_VER');
    assert.ok(dashJs.includes(`chart.umd.min.js?v=${assetMatch[1]}`), `js/dashboard.js must load chart.umd.min.js?v=${assetMatch[1]} matching SW precache`);
  });

  await test('P1-A5: BroadcastChannel STAFF_UPDATED & KOT_DISPATCHED reject cross-tenant messages', () => {
    const staffStart = coreJs.indexOf("data.type === 'STAFF_UPDATED'");
    const kotStart = coreJs.indexOf("data.type === 'KOT_DISPATCHED'");
    const histStart = coreJs.indexOf("data.type === 'HISTORY_UPDATED'");
    assert.ok(staffStart > 0 && kotStart > staffStart && histStart > kotStart);
    const staffSlice = coreJs.slice(staffStart, kotStart);
    const kotSlice = coreJs.slice(kotStart, histStart);
    assert.ok(staffSlice.includes('getActiveStoreIdentifier') && staffSlice.includes('storeCode'), 'STAFF_UPDATED must filter by active storeCode');
    assert.ok(kotSlice.includes('getActiveStoreIdentifier') && kotSlice.includes('storeCode'), 'KOT_DISPATCHED must filter by active storeCode');
  });

  // -------------------------------------------------------------------------
  // SECTION 2: Subscription Fail-Closed, 8s Polling & BillnawFetch Scopes
  // -------------------------------------------------------------------------
  await test('P1-B1: getShopSubscription fails closed on Firestore 503/429/403 & checks cafes/clients too', async () => {
    const subService = await import(pathToFileURL(path.join(ROOT, 'server', 'subscription-service.js')).href);
    subService.resetSubscriptionMemoryStore();

    const realFetch = global.fetch;
    try {
      // Simulate Firestore REST returning 503 Service Unavailable for an uncached shop
      global.fetch = async () => ({
        ok: false,
        status: 503,
        json: async () => ({ error: { code: 503, message: 'Unavailable' } })
      });
      let threwUnavailable = false;
      let subRes = null;
      try {
        subRes = await subService.getShopSubscription('PROD-REVOKED-001', 'revoked@cafe.test');
      } catch (err) {
        threwUnavailable = err && (err.status === 503 || err.temporaryUnavailable === true);
      }
      assert.ok(
        threwUnavailable || (subRes && subRes.status !== 'ACTIVE'),
        `getShopSubscription MUST fail closed on Firestore 503 (never return ACTIVE! Got status=${subRes?.status})`
      );

      // Mixed 404 + 503 across sibling collections [shops, cafes, clients] MUST still fail closed (503)
      subService.resetSubscriptionMemoryStore();
      global.fetch = async (u) => {
        if (String(u).includes('/cafes/')) return { ok: false, status: 503, json: async () => ({}) };
        return { ok: false, status: 404, json: async () => ({}) };
      };
      let mixedThrew503 = false;
      try {
        await subService.getShopSubscription('CAFE-TRANSIENT-003', 'mixed@cafe.test');
      } catch (err) {
        mixedThrew503 = Boolean(err && (err.status === 503 || err.temporaryUnavailable === true));
      }
      assert.strictEqual(mixedThrew503, true, 'getShopSubscription MUST fail closed even when shops/clients return 404 and cafes returns 503');

      // Genuine 404 on ALL collections on Firestore for brand-new unseeded shop should return default ACTIVE
      subService.resetSubscriptionMemoryStore();
      global.fetch = async () => ({ ok: false, status: 404, json: async () => ({}) });
      const newShopSub = await subService.getShopSubscription('BRAND-NEW-002', 'new@cafe.test');
      assert.strictEqual(newShopSub.status, 'ACTIVE', 'Brand-new 404 store should initialize cleanly as ACTIVE');
    } finally {
      global.fetch = realFetch;
    }

    // Stored REVOKED/PAUSED subscription must NOT reset to ACTIVE if sync event omits data.subscription
    const subSyncStart = coreJs.indexOf('// 💎 Handle Subscription State Transitions');
    const subSyncEnd = coreJs.indexOf('const incomingProfile', subSyncStart);
    assert.ok(subSyncStart > 0 && subSyncEnd > subSyncStart);
    const appliedSubs = [];
    const subSandbox = {
      currentSubscriptionState: null,
      localStorage: {
        getItem: (k) => {
          if (k === 'billnaw_subscription_status') return 'REVOKED';
          if (k === 'billnaw_subscription_record') return JSON.stringify({ status: 'REVOKED', plan: 'Pro', reason: 'Unpaid' });
          return null;
        }
      },
      data: {},
      applySubscriptionStatus: (s) => appliedSubs.push(s)
    };
    vm.createContext(subSandbox);
    vm.runInContext(coreJs.slice(subSyncStart, subSyncEnd), subSandbox);
    assert.strictEqual(appliedSubs[0]?.status, 'REVOKED', 'Missing data.subscription must preserve localStorage REVOKED state');
  });

  await test('P1-B2: Deferred role-restricted queue does NOT lock Floor Server into endless 8s polling + 429 backoff exists', () => {
    const stripStart = coreJs.indexOf('function stripRestrictedSyncPayloadKeys');
    const stripEnd = coreJs.indexOf('if (typeof window !== \'undefined\') window.stripRestrictedSyncPayloadKeys', stripStart);
    const helperStart = coreJs.indexOf('function _hasPendingOfflineQueueForBgSync');
    const helperEnd = coreJs.indexOf('function _getBackgroundSyncInterval', helperStart);
    assert.ok(helperStart > 0 && helperEnd > helperStart && stripStart > 0);
    const fnCode = coreJs.slice(helperStart, helperEnd);
    let mockQueue = {
      SHOP1: { storeCode: 'SHOP1', menu: [{ id: 1, name: 'Chai' }], staff: [{ id: 1 }] }
    };
    const sandbox = {
      localStorage: { getItem: () => null },
      window: { currentStaff: { role: 'Floor Server' }, _isDefaultBootStaffFallback: false, _menuAdminPinAuthorizedUntil: 0 },
      currentStaff: { role: 'Floor Server' },
      _inMemoryUnsyncedOrders: [],
      _resolveEffectiveSyncRole: (r) => r,
      readOfflineSyncQueueMap: () => mockQueue,
      Date
    };
    sandbox.window.window = sandbox.window;
    vm.createContext(sandbox);
    vm.runInContext(coreJs.slice(stripStart, stripEnd) + '\n' + fnCode, sandbox);
    assert.strictEqual(
      sandbox._hasPendingOfflineQueueForBgSync(),
      false,
      'Floor Server holding only deferred Admin/Menu queue must return false so polling stays at 60s instead of 8s'
    );
    mockQueue = { SHOP1: { storeCode: 'SHOP1', tables: { T1: { status: 'occupied' } } } };
    assert.strictEqual(
      sandbox._hasPendingOfflineQueueForBgSync(),
      true,
      'Floor Server with pending tables delta must return true'
    );
    const bgStart = coreJs.indexOf('async function runBackgroundHealthCheck');
    const bgEnd = coreJs.indexOf('const SYNC_ACTIVE_INTERVAL', bgStart);
    const bgSlice = coreJs.slice(bgStart, bgEnd);
    assert.ok(bgSlice.includes('429') && bgSlice.includes('Backoff'), 'runBackgroundHealthCheck must back off cleanly on HTTP 429');
  });

  await test('P1-B3: billnawFetch scopes isPinElevated to menu endpoints & falls back to baseStaffToken when elevatedStaffToken is empty', async () => {
    const iifeStart = coreJs.indexOf('(function initGlobalApiInterceptor() {');
    const iifeEnd = coreJs.indexOf('function getLocalISOMonth', iifeStart);
    const interceptorSrc = coreJs.slice(iifeStart, iifeEnd);

    const store = new Map([
      ['billnaw_auth_token', 'shop_jwt_12345678901234567890'],
      ['billnaw_store_code', 'SHOP_SCOPE1'],
      ['billnaw_staff_token', 'base_waiter_jwt_123456789012345'],
      ['billnaw_active_staff', JSON.stringify({ id: 5, name: 'Waiter', role: 'Floor Server' })],
      ['billnaw_admin_pin_auth_until', String(Date.now() + 300000)]
      // Intentionally NO billnaw_elevated_staff_token
    ]);
    const storageApi = {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k)
    };
    const captured = [];
    const sandbox = {
      window: {
        fetch: async (url, init) => {
          captured.push({ url: String(url), headers: Object.fromEntries(init.headers.entries()) });
          return { ok: true, status: 200, headers: new Headers(), json: async () => ({}) };
        }
      },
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

    // 1) Non-menu route (tables sync) during elevation must NOT escalate role or omit baseStaffToken
    await sandbox.window.fetch('/api/sync/store-data', { method: 'POST', body: JSON.stringify({ tables: { T1: { status: 'occupied' } } }) });
    assert.strictEqual(captured[0].headers['x-staff-role'], 'Floor Server', 'Tables sync must preserve Floor Server base role even while menu PIN elevated');
    assert.strictEqual(captured[0].headers['x-staff-token'], 'base_waiter_jwt_123456789012345', 'Must retain baseStaffToken when elevatedStaffToken missing');

    // 2) Menu route with empty elevatedStaffToken must keep Floor Server role & fall back to baseStaffToken (avoid role/token mismatch)
    await sandbox.window.fetch('/api/food-images/upload', { method: 'POST', body: JSON.stringify({ dishId: '1' }) });
    assert.strictEqual(captured[1].headers['x-staff-role'], 'Floor Server', 'Must NOT escalate x-staff-role to Cashier when elevatedStaffToken is empty');
    assert.strictEqual(captured[1].headers['x-staff-token'], 'base_waiter_jwt_123456789012345', 'Must fall back to baseStaffToken when elevatedStaffToken is empty');

    // 3) Query-string & non-menu JSON string spoofing must NOT elevate role even WITH elevatedStaffToken
    store.set('billnaw_elevated_staff_token', 'elevated_cashier_jwt_99999999');
    await sandbox.window.fetch('/api/orders?next=/menu', { method: 'POST', body: JSON.stringify({ orderId: 'O1' }) });
    assert.strictEqual(captured[2].headers['x-staff-role'], 'Floor Server', 'Query string ?next=/menu must NOT trigger menu elevation');
    assert.strictEqual(captured[2].headers['x-staff-token'], 'base_waiter_jwt_123456789012345');

    await sandbox.window.fetch('/api/sync/store-data', { method: 'POST', body: JSON.stringify({ expenses: [{ note: 'Fix "menu" board' }] }) });
    assert.strictEqual(captured[3].headers['x-staff-role'], 'Floor Server', 'Nested string containing "menu" inside expenses must NOT trigger elevation');
    assert.strictEqual(captured[3].headers['x-staff-token'], 'base_waiter_jwt_123456789012345');

    // 4) Legitimate menu-elevated endpoints WITH elevatedStaffToken elevate cleanly
    await sandbox.window.fetch('/api/menu', { method: 'POST', body: JSON.stringify({ menu: [{ id: 'D1' }] }) });
    assert.strictEqual(captured[4].headers['x-staff-role'], 'Cashier', 'Legitimate /api/menu with elevatedStaffToken must set x-staff-role=Cashier');
    assert.strictEqual(captured[4].headers['x-staff-token'], 'elevated_cashier_jwt_99999999');

    await sandbox.window.fetch('/api/inventory/save-recipe', { method: 'POST', body: JSON.stringify({ dish_name: 'Chai' }) });
    assert.strictEqual(captured[5].headers['x-staff-role'], 'Cashier', '/api/inventory/save-recipe must elevate with elevatedStaffToken');
    assert.strictEqual(captured[5].headers['x-staff-token'], 'elevated_cashier_jwt_99999999');

    await sandbox.window.fetch('/api/generate-image', { method: 'POST', body: JSON.stringify({ prompt: 'Chai' }) });
    assert.strictEqual(captured[6].headers['x-staff-role'], 'Cashier', '/api/generate-image must elevate with elevatedStaffToken');

    await sandbox.window.fetch('/api/extract-menu', { method: 'POST', body: JSON.stringify({ image: 'x' }) });
    assert.strictEqual(captured[7].headers['x-staff-role'], 'Cashier', '/api/extract-menu must elevate with elevatedStaffToken');

    await sandbox.window.fetch('/api/sync/store-data', { method: 'POST', body: JSON.stringify({ replaceMenu: [] }) });
    assert.strictEqual(captured[8].headers['x-staff-role'], 'Cashier', 'replaceMenu sync key must elevate with elevatedStaffToken');

    await sandbox.window.fetch('/api/other/sync/store-data', { method: 'POST', body: JSON.stringify({ menu: [] }) });
    assert.strictEqual(captured[9].headers['x-staff-role'], 'Floor Server', 'Non-canonical /api/other/sync/store-data must NOT elevate');
  });

  await test('P1-B5: _hasPendingOfflineQueueForBgSync ignores foreign-store queue buckets & unsynced orders', () => {
    const stripStart = coreJs.indexOf('function stripRestrictedSyncPayloadKeys');
    const stripEnd = coreJs.indexOf('if (typeof window !== \'undefined\') window.stripRestrictedSyncPayloadKeys', stripStart);
    const helperStart = coreJs.indexOf('function _hasPendingOfflineQueueForBgSync');
    const helperEnd = coreJs.indexOf('function _getBackgroundSyncInterval', helperStart);
    const sb = {
      localStorage: {
        getItem: (k) => {
          if (k === 'billnaw_store_code') return 'SHOP_A';
          if (k === 'billnaw_unsynced_orders') return JSON.stringify([{ id: 'ORD-B', _storeCode: 'SHOP_B' }]);
          return null;
        }
      },
      getActiveStoreIdentifier: () => 'SHOP_A',
      window: { currentStaff: { role: 'Admin' }, _isDefaultBootStaffFallback: false },
      currentStaff: { role: 'Admin' },
      _inMemoryUnsyncedOrders: [],
      _resolveEffectiveSyncRole: (r) => r,
      readOfflineSyncQueueMap: () => ({ SHOP_B: { storeCode: 'SHOP_B', tables: { T1: { status: 'occupied' } } } }),
      Date
    };
    sb.window.window = sb.window;
    vm.createContext(sb);
    vm.runInContext(coreJs.slice(stripStart, stripEnd) + '\n' + coreJs.slice(helperStart, helperEnd), sb);
    assert.strictEqual(sb._hasPendingOfflineQueueForBgSync(), false, 'Stale SHOP_B bucket and foreign unsynced orders must NOT drive SHOP_A polling cadence');
  });

  await test('P1-B4: Direct Firestore SDK writers use _shouldDirectWriteFirestoreSdk() and expenses/staff route via backend Admin SDK', () => {
    const checkBlock = (src, fnSig) => {
      const start = src.indexOf(fnSig);
      assert.ok(start > 0, `Must locate ${fnSig}`);
      const fnName = fnSig.replace('function ', '').trim();
      const endMarker = src.indexOf(`window.${fnName}`, start);
      const slice = endMarker > start ? src.slice(start, endMarker) : src.slice(start, start + 5000);
      assert.ok(slice.includes('_shouldDirectWriteFirestoreSdk()'), `${fnSig} must guard Firestore SDK writes with _shouldDirectWriteFirestoreSdk()`);
    };
    const checkBackendRouted = (src, fnSig) => {
      const start = src.indexOf(fnSig);
      assert.ok(start > 0, `Must locate ${fnSig}`);
      const fnName = fnSig.replace('function ', '').trim();
      const endMarker = src.indexOf(`window.${fnName}`, start);
      const slice = endMarker > start ? src.slice(start, endMarker) : src.slice(start, start + 5000);
      assert.ok(slice.includes('dispatchBackendStoreSync'), `${fnSig} must route via dispatchBackendStoreSync`);
      assert.ok(!slice.includes('firestoreSetDoc('), `${fnSig} must not perform direct Firestore SDK writes`);
    };
    checkBlock(coreJs, 'function broadcastTableDelta');
    checkBlock(coreJs, 'function persistCategories');
    checkBlock(coreJs, 'function persistProfile');
    // R2.2/R2.4: expenses & staff subcollections are locked to Admin SDK; route via dispatchBackendStoreSync
    checkBackendRouted(coreJs, 'function persistExpensesFirebase');
    checkBackendRouted(coreJs, 'function persistStaffToFirestore');
    checkBlock(customersJs, 'function persistKhata');
  });

  // -------------------------------------------------------------------------
  // SECTION 3: Menu Photo IDB Preservation, Cloud Reconcile & PO Fixes
  // -------------------------------------------------------------------------
  await test('P1-C1: persistMenu saves raw menuItems in local IDB & sanitizedMenu in cloud; reconcileExistingShopCloudSync sanitizes menu', () => {
    const persistStart = coreJs.indexOf('function persistMenu(');
    const persistEnd = coreJs.indexOf('window.persistMenu = persistMenu', persistStart);
    const persistSlice = coreJs.slice(persistStart, persistEnd);
    assert.ok(persistSlice.includes("idb.set('cafe_menu', menuItems)"), 'persistMenu must save local custom photos in idb.set("cafe_menu", menuItems)');
    assert.ok(persistSlice.includes('menu: sanitizedMenu'), 'persistMenu must keep sanitizedMenu for Firestore/cloud sync');

    const recStart = coreJs.indexOf('async function reconcileExistingShopCloudSync()');
    const recEnd = coreJs.indexOf('window.reconcileExistingShopCloudSync = reconcileExistingShopCloudSync', recStart);
    const recSlice = coreJs.slice(recStart, recEnd);
    assert.ok(recSlice.includes('sanitizeMenuItemForStorage'), 'reconcileExistingShopCloudSync must sanitize menu items before cloud dispatch');
  });

  await test('P1-C2: window.culinaryInventory.savePurchaseOrder is exported & offline pos-deduct queues instead of dropping', () => {
    const pubApiStart = culinaryJs.indexOf('window.culinaryInventory = {');
    const pubApiEnd = culinaryJs.indexOf('};', pubApiStart);
    assert.ok(culinaryJs.slice(pubApiStart, pubApiEnd).includes('savePurchaseOrder'), 'window.culinaryInventory must export savePurchaseOrder');

    const dedStart = culinaryJs.indexOf('async function deductOrder(');
    const dedEnd = culinaryJs.indexOf('function openAddMaterialModal', dedStart);
    const dedSlice = culinaryJs.slice(dedStart, dedEnd);
    assert.ok(dedSlice.includes('_queuePendingPosDeduct(order)') && dedSlice.includes('429'), 'deductOrder must call tenant-scoped _queuePendingPosDeduct and retry 429');
  });

  await test('P1-C3: Shared _preserveLocalCustomDishImages protects data:image/ custom dish photos across MENU_UPDATED and CASE 2 cloud sync', () => {
    const helperStart = coreJs.indexOf('function _buildLocalMenuItemMap(items)');
    const helperEnd = coreJs.indexOf('function readOfflineSyncQueueMap()', helperStart);
    assert.ok(helperStart > 0 && helperEnd > helperStart, 'Must locate shared menu photo preservation helpers in js/core.js');
    const sb = {};
    vm.createContext(sb);
    vm.runInContext(coreJs.slice(helperStart, helperEnd), sb);

    const largePhoto = 'data:image/png;base64,' + 'A'.repeat(2500);
    const largeNewPhoto = 'data:image/jpeg;base64,' + 'B'.repeat(2500);
    const map = sb._buildLocalMenuItemMap([{
      id: 'D1',
      name: 'Masala Chai',
      image: largePhoto,
      imageMetadata: { url: largePhoto }
    }]);

    const preserved = sb._preserveLocalCustomDishImages({ id: 'D1', name: 'Masala Chai', image: '', updatedAt: 9999999 }, map);
    assert.strictEqual(preserved.image, largePhoto, 'Must preserve local custom data:image/ photo when cloud sync omits it');
    assert.strictEqual(preserved.imageMetadata?.url, largePhoto, 'Must preserve local imageMetadata.url');

    const replaced = sb._preserveLocalCustomDishImages({ id: 'D1', name: 'Masala Chai', image: largeNewPhoto, imageMetadata: { url: largeNewPhoto } }, map);
    assert.strictEqual(replaced.image, largeNewPhoto, 'New remote custom data:image/ photo should override');

    const menuUpdatedStart = coreJs.indexOf("data.type === 'MENU_UPDATED'");
    const menuUpdatedEnd = coreJs.indexOf("data.type === 'CATEGORIES_UPDATED'", menuUpdatedStart);
    assert.ok(coreJs.slice(menuUpdatedStart, menuUpdatedEnd).includes('_preserveLocalCustomDishImages'), 'MENU_UPDATED must call _preserveLocalCustomDishImages');
  });

  await test('P1-C4: Offline POS deduct queue enforces per-store isolation, 429/401 retry, online listener & XSS escaping', async () => {
    const authFnStart = culinaryJs.indexOf('function canDeductPosInventoryRemote()');
    const flushEnd = culinaryJs.indexOf('async function loadAllInventoryData()', authFnStart);
    assert.ok(authFnStart > 0 && flushEnd > authFnStart, 'Must locate offline pos-deduct queue block in js/culinary_inventory.js');

    const store = new Map();
    const sentBodies = [];
    let mockStatus = 429;
    const ls = {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k)
    };
    const sb = {
      localStorage: ls,
      window: {
        currentStaff: { role: 'Cashier' },
        IS_DEMO_MODE: false,
        getActiveStoreIdentifier: () => 'STORE_A'
      },
      fetch: async (_url, init) => {
        sentBodies.push(JSON.parse(init.body));
        return { ok: mockStatus >= 200 && mockStatus < 300, status: mockStatus };
      },
      console
    };
    sb.window.window = sb.window;
    sb._hasAllowedInventoryRole = () => true;
    vm.createContext(sb);
    vm.runInContext(culinaryJs.slice(authFnStart, flushEnd), sb);

    store.set('billnaw_auth_mode', 'authenticated');
    store.set('billnaw_auth_token', 'tok_real');
    store.set('billnaw_store_code', 'STORE_A');

    sb._queuePendingPosDeduct({ id: 'ORD-A1', items: [{ name: 'Chai', qty: 1 }] });
    // Inject foreign store order directly
    const existing = JSON.parse(store.get('billnaw_pending_pos_deduct_queue'));
    existing.push({ _storeCode: 'STORE_B', order: { id: 'ORD-B1', items: [{ name: 'Latte', qty: 1 }] } });
    store.set('billnaw_pending_pos_deduct_queue', JSON.stringify(existing));

    await sb.flushPendingPosDeductQueue();
    assert.strictEqual(sentBodies.length, 1, 'Flush must ONLY send active STORE_A order, skipping STORE_B');
    assert.strictEqual(sentBodies[0].order.id, 'ORD-A1');
    const keptAfter429 = JSON.parse(store.get('billnaw_pending_pos_deduct_queue') || '[]');
    assert.ok(keptAfter429.some(e => e.order?.id === 'ORD-A1' && e._storeCode === 'STORE_A'), 'Must retain queued order on 429');
    assert.ok(keptAfter429.some(e => e.order?.id === 'ORD-B1' && e._storeCode === 'STORE_B'), 'Must keep STORE_B order untouched');

    mockStatus = 200;
    let queuedMidFlush = false;
    sb.fetch = async (_url, init) => {
      sentBodies.push(JSON.parse(init.body));
      if (!queuedMidFlush) {
        queuedMidFlush = true;
        // Concurrent order settles & gets queued while flushPendingPosDeductQueue awaits network!
        sb._queuePendingPosDeduct({ id: 'ORD-A2-CONCURRENT', items: [{ name: 'Bun', qty: 1 }] });
      }
      return { ok: true, status: 200 };
    };
    await sb.flushPendingPosDeductQueue();
    const afterDrain = JSON.parse(store.get('billnaw_pending_pos_deduct_queue') || '[]');
    assert.ok(!afterDrain.some(e => e.order?.id === 'ORD-A1'), 'STORE_A order ORD-A1 must clear after 200 OK');
    assert.ok(afterDrain.some(e => e.order?.id === 'ORD-A2-CONCURRENT'), 'Order queued mid-flush must NOT be lost when flush writes remaining');
    assert.ok(afterDrain.some(e => e.order?.id === 'ORD-B1'), 'Foreign STORE_B order must still wait for STORE_B login');

    assert.ok(culinaryJs.includes('window.addEventListener(\'online\''), 'Must register online reconnect flush listener');
    const pubStart = culinaryJs.indexOf('window.culinaryInventory = {');
    const pubEnd = culinaryJs.indexOf('};', pubStart);
    assert.ok(culinaryJs.slice(pubStart, pubEnd).includes('flushPendingPosDeductQueue'), 'Must export flushPendingPosDeductQueue');

    // Escaping checks across ALL Culinary tabs/modals (Audit, Waste modal, PO supplier modal, Morning Prep shortage, RTR pill, Froth buffer)
    const auditStart = culinaryJs.indexOf('function renderQuickAuditTab');
    const auditEnd = culinaryJs.indexOf('function updateAuditVariance', auditStart);
    assert.ok(!culinaryJs.slice(auditStart, auditEnd).includes('${m.id}'), 'renderQuickAuditTab must escape m.id');
    const wasteStart = culinaryJs.indexOf('function openLogWasteModal');
    const wasteEnd = culinaryJs.indexOf('function closeLogWasteModal', wasteStart);
    assert.ok(!culinaryJs.slice(wasteStart, wasteEnd).includes('${m.consumption_unit}'), 'openLogWasteModal must escape consumption_unit');
    const poModalStart = culinaryJs.indexOf('function renderPoItemsForSupplier');
    const poModalEnd = culinaryJs.indexOf('function recalcPoTotal', poModalStart);
    assert.ok(!culinaryJs.slice(poModalStart, poModalEnd).includes('${item.purchase_unit}'), 'renderPoItemsForSupplier must escape purchase_unit');
    assert.ok(!culinaryJs.includes('${comp.unit ||'), 'renderRtrTrackerTab must escape comp.unit');
    assert.ok(!culinaryJs.includes('${s.default_froth_buffer'), 'renderRawMaterialsTab must escape default_froth_buffer');
    assert.ok(!culinaryJs.includes('${s.name} short by'), 'renderMorningPrepTab shortage banner must escape s.name/unit');
  });

  // -------------------------------------------------------------------------
  // SECTION 4: Culinary Inventory Firestore Persistence (Cold Start + Existing Stores)
  // -------------------------------------------------------------------------
  await test('P1-D1: Culinary Inventory persists to Firestore & hydrates across cold starts for shops/* and legacy cafes/*', async () => {
    const invService = await import(pathToFileURL(path.join(ROOT, 'server', 'inventory-service.js')).href);
    const authService = await import(pathToFileURL(path.join(ROOT, 'server', 'auth-service.js')).href);
    const syncService = await import(pathToFileURL(path.join(ROOT, 'server', 'sync-service.js')).href);
    const { handler } = await import(pathToFileURL(path.join(ROOT, 'netlify', 'functions', 'api.js')).href);
    const { app } = await import(pathToFileURL(path.join(ROOT, 'server.js')).href);

    assert.strictEqual(typeof invService.ensureTenantInventoryHydrated, 'function', 'inventory-service must export ensureTenantInventoryHydrated');
    assert.strictEqual(typeof invService.persistTenantInventory, 'function', 'inventory-service must export persistTenantInventory');

    // Mock Firestore REST in-memory store capturing both shops/* and cafes/* existing stores
    const fakeFirestoreDocs = new Map();
    const realFetch = global.fetch;
    global.fetch = async (url, init = {}) => {
      const u = String(url);
      if (u.startsWith('https://firestore.googleapis.com/')) {
        const docMatch = u.match(/\/documents\/(.+?)(?:\?|$)/);
        const docPath = docMatch ? decodeURIComponent(docMatch[1]) : '';
        const method = String(init.method || 'GET').toUpperCase();
        if (method === 'PATCH' || method === 'POST') {
          const parsedBody = JSON.parse(init.body || '{}');
          fakeFirestoreDocs.set(docPath, parsedBody);
          return { ok: true, status: 200, json: async () => parsedBody };
        }
        if (method === 'GET') {
          if (fakeFirestoreDocs.has(docPath)) {
            return { ok: true, status: 200, json: async () => fakeFirestoreDocs.get(docPath) };
          }
          return { ok: false, status: 404, json: async () => ({}) };
        }
      }
      if (realFetch) return realFetch(url, init);
      return { ok: false, status: 404, json: async () => ({}) };
    };

    const prevAllowInvFs = process.env.BILLNAW_ALLOW_TEST_INVENTORY_FIRESTORE;
    process.env.BILLNAW_ALLOW_TEST_INVENTORY_FIRESTORE = '1';
    try {
      const SHOP_NEW = 'SHOP_CUL_PERSIST_01';
      const CAFE_LEGACY = 'CAFE_LEGACY_02';
      invService.resetAllInventoryMemoryForTest();

      const ownerTokA = authService.createSignedAuthToken({ storeCode: SHOP_NEW, email: 'cul_a@test.com', role: 'Owner' });
      const adminStaffTokA = authService.createStaffSessionToken({ storeCode: SHOP_NEW, staffId: '1', role: 'Admin' });
      const waiterStaffTokA = authService.createStaffSessionToken({ storeCode: SHOP_NEW, staffId: '3', role: 'Floor Server' });
      const cafeOwnerTok = authService.createSignedAuthToken({ storeCode: CAFE_LEGACY, email: 'legacy@cafe.test', role: 'Owner' });
      const cafeAdminStaffTok = authService.createStaffSessionToken({ storeCode: CAFE_LEGACY, staffId: '1', role: 'Admin' });

      // 1) Mutate via Netlify API (Add custom raw material + Purchase Order)
      const addRes = await handler({
        httpMethod: 'POST',
        path: '/api/inventory/raw-materials',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${ownerTokA}`,
          'x-store-code': SHOP_NEW,
          'x-staff-token': adminStaffTokA
        },
        body: JSON.stringify({
          id: 'RM-SAFFRON-01',
          name: 'Kashmiri Saffron',
          category: 'Spices',
          purchase_unit: 'kg',
          consumption_unit: 'gm',
          conversion_factor: 1000,
          current_stock: 2.5,
          cost_per_unit: 180000
        })
      }, {});
      assert.strictEqual(addRes.statusCode, 200, `Add material must succeed, got ${addRes.statusCode}: ${addRes.body}`);

      const poRes = await handler({
        httpMethod: 'POST',
        path: '/api/inventory/purchase-orders',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${ownerTokA}`,
          'x-store-code': SHOP_NEW,
          'x-staff-token': adminStaffTokA
        },
        body: JSON.stringify({
          id: 'PO-DURABLE-77',
          supplier: 'Kashmir Spice House',
          items: [{ material_id: 'RM-SAFFRON-01', name: 'Kashmiri Saffron', quantity: 1, unit: 'kg', cost: 180000 }],
          total_amount: 180000
        })
      }, {});
      assert.strictEqual(poRes.statusCode, 200, `Create PO must succeed, got ${poRes.statusCode}`);

      // Verify Firestore doc written under shops/SHOP_CUL_PERSIST_01/culinary/state
      assert.ok(
        fakeFirestoreDocs.has(`shops/${SHOP_NEW}/culinary/state`),
        `Must persist Culinary state doc to Firestore, keys: ${Array.from(fakeFirestoreDocs.keys()).join(', ')}`
      );

      // 2) Simulate Serverless Cold Start / Cloud Run Scale-to-Zero (wipe all in-memory Maps!)
      if (typeof invService.resetAllInventoryMemoryForTest === 'function') {
        invService.resetAllInventoryMemoryForTest();
      } else {
        invService.clearInventoryStore(SHOP_NEW);
      }

      // 3) Floor Server must still be blocked (403) and trigger ZERO extra writes
      const waiterBlocked = await handler({
        httpMethod: 'GET',
        path: '/api/inventory/raw-materials',
        headers: {
          authorization: `Bearer ${ownerTokA}`,
          'x-store-code': SHOP_NEW,
          'x-staff-token': waiterStaffTokA
        }
      }, {});
      assert.strictEqual(waiterBlocked.statusCode, 403, 'Floor Server must remain blocked from /api/inventory/raw-materials');

      // 4) Admin reads after cold start via Express server.js -> must hydrate RM-SAFFRON-01 & PO-DURABLE-77 from Firestore!
      const server = app.listen(0);
      const port = server.address().port;
      try {
        const matsAfterRestart = await sendHttp(port, 'GET', '/api/inventory/raw-materials', null, {
          authorization: `Bearer ${ownerTokA}`,
          'x-store-code': SHOP_NEW,
          'x-staff-token': adminStaffTokA
        });
        assert.strictEqual(matsAfterRestart.status, 200);
        const foundMat = (matsAfterRestart.body.materials || []).find(m => m.id === 'RM-SAFFRON-01');
        assert.ok(foundMat, 'Must recover custom raw material RM-SAFFRON-01 after cold-start memory wipe');
        assert.strictEqual(Number(foundMat.current_stock), 2.5);

        const posAfterRestart = await sendHttp(port, 'GET', '/api/inventory/purchase-orders', null, {
          authorization: `Bearer ${ownerTokA}`,
          'x-store-code': SHOP_NEW,
          'x-staff-token': adminStaffTokA
        });
        assert.strictEqual(posAfterRestart.status, 200);
        const foundPo = (posAfterRestart.body.purchase_orders || []).find(p => p.id === 'PO-DURABLE-77');
        assert.ok(foundPo, 'Must recover PO-DURABLE-77 after cold-start memory wipe');

        // 5) Legacy existing cafe_* collection routing (cafes/CAFE_LEGACY_02/culinary/state) + cross-tenant isolation
        const cafeAdd = await handler({
          httpMethod: 'POST',
          path: '/api/inventory/raw-materials',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${cafeOwnerTok}`,
            'x-store-code': CAFE_LEGACY,
            'x-staff-token': cafeAdminStaffTok
          },
          body: JSON.stringify({
            id: 'RM-LEGACY-TEA',
            name: 'Darjeeling First Flush',
            category: 'Beverages',
            purchase_unit: 'kg',
            consumption_unit: 'gm',
            conversion_factor: 1000,
            current_stock: 8.5,
            cost_per_unit: 900
          })
        }, {});
        assert.strictEqual(cafeAdd.statusCode, 200);
        assert.ok(fakeFirestoreDocs.has(`cafes/${CAFE_LEGACY}/culinary/state`), 'Legacy cafe_* store must persist under cafes/{code}/culinary/state');
        invService.resetAllInventoryMemoryForTest();
        const cafeMatsAfter = await sendHttp(port, 'GET', '/api/inventory/raw-materials', null, {
          authorization: `Bearer ${cafeOwnerTok}`,
          'x-store-code': CAFE_LEGACY,
          'x-staff-token': cafeAdminStaffTok
        });
        assert.strictEqual(cafeMatsAfter.status, 200);
        assert.ok((cafeMatsAfter.body.materials || []).some(m => m.id === 'RM-LEGACY-TEA'), 'Legacy cafe_* must hydrate after cold start');
        assert.ok(!(cafeMatsAfter.body.materials || []).some(m => m.id === 'RM-SAFFRON-01'), 'Strict cross-tenant isolation');
      } finally {
        server.close();
      }
    } finally {
      if (prevAllowInvFs === undefined) delete process.env.BILLNAW_ALLOW_TEST_INVENTORY_FIRESTORE;
      else process.env.BILLNAW_ALLOW_TEST_INVENTORY_FIRESTORE = prevAllowInvFs;
      global.fetch = realFetch;
    }
  });

  await test('P1-D2: Culinary Inventory fails closed (503) on Firestore outage/persist error without poisoning cache & supports mixed-case legacy IDs + CAS updateTime', async () => {
    const invService = await import(pathToFileURL(path.join(ROOT, 'server', 'inventory-service.js')).href);
    const authService = await import(pathToFileURL(path.join(ROOT, 'server', 'auth-service.js')).href);
    const { handler } = await import(pathToFileURL(path.join(ROOT, 'netlify', 'functions', 'api.js')).href);
    const { app } = await import(pathToFileURL(path.join(ROOT, 'server.js')).href);

    const realFetch = global.fetch;
    const prevAllow = process.env.BILLNAW_ALLOW_TEST_INVENTORY_FIRESTORE;
    process.env.BILLNAW_ALLOW_TEST_INVENTORY_FIRESTORE = '1';

    let mode = 'outage_get';
    const seenUrls = [];
    const seededMixedPayload = JSON.stringify({
      version: 1,
      storeCode: 'LegacyMixed_01',
      rawMaterials: [{ id: 'RM-MIXED', name: 'Cardamom', current_stock: 4, consumption_unit: 'kg', cost_per_unit: 1200 }],
      subRecipes: [],
      recipes: [],
      purchaseOrders: [],
      transfers: [],
      processedOrderIds: []
    });
    const seededOutagePayload = JSON.stringify({
      version: 1,
      storeCode: 'SHOP_OUTAGE_01',
      rawMaterials: [{ id: 'RM-OUTAGE-OK', name: 'Saffron Recovered', current_stock: 9, consumption_unit: 'kg', cost_per_unit: 500 }],
      subRecipes: [],
      recipes: [],
      purchaseOrders: [],
      transfers: [],
      processedOrderIds: []
    });

    global.fetch = async (url, init = {}) => {
      const u = String(url);
      if (u.startsWith('https://firestore.googleapis.com/')) {
        seenUrls.push(`${init.method || 'GET'} ${u}`);
        if (mode === 'outage_get') {
          return { ok: false, status: 503, json: async () => ({ error: 'unavailable' }) };
        }
        if (mode === 'recovered_ok') {
          const m = String(init.method || 'GET').toUpperCase();
          if (m === 'GET' && u.includes('/shops/SHOP_OUTAGE_01/')) {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                updateTime: '2026-12-03T10:00:00Z',
                fields: { payloadJson: { stringValue: seededOutagePayload } }
              })
            };
          }
          if (m === 'GET' && u.includes('/shops/LegacyMixed_01/')) {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                updateTime: '2026-12-03T10:01:00Z',
                fields: { payloadJson: { stringValue: seededMixedPayload } }
              })
            };
          }
          return { ok: false, status: 404, json: async () => ({}) };
        }
        if (mode === 'fail_patch') {
          if (String(init.method || 'GET').toUpperCase() === 'GET') {
            return { ok: false, status: 404, json: async () => ({}) };
          }
          return { ok: false, status: 409, json: async () => ({ error: 'updateTime mismatch' }) };
        }
        if (mode === 'cas_ok') {
          return { ok: true, status: 200, json: async () => ({ updateTime: '2026-12-03T10:05:00Z' }) };
        }
      }
      return realFetch ? realFetch(url, init) : { ok: false, status: 404, json: async () => ({}) };
    };

    const server = app.listen(0);
    const port = server.address().port;
    try {
      invService.resetAllInventoryMemoryForTest();
      const outTok = authService.createSignedAuthToken({ storeCode: 'SHOP_OUTAGE_01', email: 'mix@test.com', role: 'Owner' });
      const outAdminTok = authService.createStaffSessionToken({ storeCode: 'SHOP_OUTAGE_01', staffId: '1', role: 'Admin' });

      // 1) Transient 503 during GET hydration must return 503 in BOTH Express & Netlify and must NOT poison hydratedTenants
      const expressOutage = await sendHttp(port, 'GET', '/api/inventory/raw-materials', null, {
        authorization: `Bearer ${outTok}`,
        'x-store-code': 'SHOP_OUTAGE_01',
        'x-staff-token': outAdminTok
      });
      assert.strictEqual(expressOutage.status, 503, `Express must return 503 during Firestore outage, got ${expressOutage.status}`);
      assert.strictEqual(expressOutage.body.temporaryUnavailable, true);

      const netlifyOutage = await handler({
        httpMethod: 'GET',
        path: '/api/inventory/raw-materials',
        headers: {
          authorization: `Bearer ${outTok}`,
          'x-store-code': 'SHOP_OUTAGE_01',
          'x-staff-token': outAdminTok
        }
      }, {});
      assert.strictEqual(netlifyOutage.statusCode, 503, `Netlify must return 503 during Firestore outage, got ${netlifyOutage.statusCode}`);

      // 2) Recovery after 503 must STILL hydrate SHOP_OUTAGE_01 cleanly from Firestore (not poisoned with empty default!)
      mode = 'recovered_ok';
      const recovered = await sendHttp(port, 'GET', '/api/inventory/raw-materials', null, {
        authorization: `Bearer ${outTok}`,
        'x-store-code': 'SHOP_OUTAGE_01',
        'x-staff-token': outAdminTok
      });
      assert.strictEqual(recovered.status, 200);
      assert.ok((recovered.body.materials || []).some(m => m.id === 'RM-OUTAGE-OK'), 'Recovery after 503 must still hydrate SHOP_OUTAGE_01 from Firestore');

      // 3) Persist SHOP_OUTAGE_01 with updateTime CAS parameter before resetting memory for mixed-case check
      mode = 'cas_ok';
      await invService.persistTenantInventoryOrThrow('SHOP_OUTAGE_01');
      assert.ok(seenUrls.some(u => u.includes('PATCH') && u.includes('currentDocument.updateTime=2026-12-03T10%3A00%3A00Z')), 'PATCH must send currentDocument.updateTime CAS guard');

      // HTTP Express & Netlify mixed-case legacy store doc lookup preserves original x-store-code casing
      invService.resetAllInventoryMemoryForTest();
      mode = 'recovered_ok';
      const mixJwt = authService.createSignedAuthToken({ storeCode: 'LegacyMixed_01', email: 'mix@test.com', role: 'Owner' });
      const mixAdminJwt = authService.createStaffSessionToken({ storeCode: 'LegacyMixed_01', staffId: '1', role: 'Admin' });
      const expressMixed = await sendHttp(port, 'GET', '/api/inventory/raw-materials', null, {
        authorization: `Bearer ${mixJwt}`,
        'x-store-code': 'LegacyMixed_01',
        'x-staff-token': mixAdminJwt
      });
      assert.strictEqual(expressMixed.status, 200);
      assert.ok((expressMixed.body.materials || []).some(m => m.id === 'RM-MIXED'), 'Express HTTP GET must hydrate mixed-case store LegacyMixed_01');

      const netlifyMixed = await handler({
        httpMethod: 'GET',
        path: '/api/inventory/raw-materials',
        headers: {
          authorization: `Bearer ${mixJwt}`,
          'x-store-code': 'LegacyMixed_01',
          'x-staff-token': mixAdminJwt
        }
      }, {});
      assert.strictEqual(netlifyMixed.statusCode, 200);
      const netlifyMixedBody = JSON.parse(netlifyMixed.body);
      assert.ok((netlifyMixedBody.materials || []).some(m => m.id === 'RM-MIXED'), 'Netlify HTTP GET must hydrate mixed-case store LegacyMixed_01');

      // 4) Failed PATCH (409 conflict / 503) MUST roll back in-memory state cleanly (no orphaned processedOrderIds or double deltas!)
      invService.resetAllInventoryMemoryForTest();
      const ROLLBACK_SHOP = 'SHOP_ROLLBACK_01';
      const rbTok = authService.createSignedAuthToken({ storeCode: ROLLBACK_SHOP, email: 'rb@test.com', role: 'Owner' });
      const rbCashierTok = authService.createStaffSessionToken({ storeCode: ROLLBACK_SHOP, staffId: '2', role: 'Cashier' });
      const rbAdminTok = authService.createStaffSessionToken({ storeCode: ROLLBACK_SHOP, staffId: '1', role: 'Admin' });
      let lastPatchedDoc = null;
      const prevFetch = global.fetch;
      let patchShouldFail = true;
      global.fetch = async (url, init = {}) => {
        const u = String(url);
        if (u.startsWith('https://firestore.googleapis.com/')) {
          if (String(init.method || 'GET').toUpperCase() === 'GET') {
            if (lastPatchedDoc && u.includes(`/shops/${ROLLBACK_SHOP}/`)) {
              return { ok: true, status: 200, json: async () => lastPatchedDoc };
            }
            return { ok: false, status: 404, json: async () => ({}) };
          }
          if (patchShouldFail) {
            return { ok: false, status: 503, json: async () => ({ error: 'outage' }) };
          }
          lastPatchedDoc = { ...JSON.parse(init.body || '{}'), updateTime: '2026-12-03T12:00:00Z' };
          return { ok: true, status: 200, json: async () => lastPatchedDoc };
        }
        return prevFetch(url, init);
      };

      // 4a-zero) Zero-load check: on a store with 0 dish recipes, pos-deduct MUST skip cleanly (200, skipped=true, 0 Firestore writes!)
      const zeroSkip = await sendHttp(port, 'POST', '/api/inventory/pos-deduct', {
        order: { id: 'ORD-ZERO-1', items: [{ name: 'Butter Chicken Masala', qty: 2 }] }
      }, {
        authorization: `Bearer ${rbTok}`,
        'x-store-code': ROLLBACK_SHOP,
        'x-staff-token': rbCashierTok
      });
      assert.strictEqual(zeroSkip.status, 200, 'Zero-recipe store must short-circuit with 200 (zero load)');
      assert.strictEqual(zeroSkip.body.skipped, true, 'Zero-recipe store must set skipped=true');
      assert.strictEqual(zeroSkip.body.has_recipes, false, 'Zero-recipe store must set has_recipes=false');

      // Seed 1 raw material + 1 mapped dish recipe on ROLLBACK_SHOP so pos-deduct performs a real deduction
      patchShouldFail = false;
      const seedMatRes = await sendHttp(port, 'POST', '/api/inventory/raw-materials', {
        id: 'RM-RB-CHICKEN', name: 'Chicken', consumption_unit: 'kg', purchase_unit: 'kg', current_stock: 10, cost_per_unit: 250
      }, {
        authorization: `Bearer ${rbTok}`,
        'x-store-code': ROLLBACK_SHOP,
        'x-staff-token': rbAdminTok
      });
      assert.strictEqual(seedMatRes.status, 200);
      const seedRecRes = await sendHttp(port, 'POST', '/api/inventory/save-recipe', {
        dishId: 'DISH-RB-1',
        recipe: {
          id: 'REC-DISH-RB-1',
          menu_item_id: 'DISH-RB-1',
          dish_name: 'Butter Chicken Masala',
          selling_price: 280,
          yield_quantity: 1,
          components: [{ id: 'RM-RB-CHICKEN', name: 'Chicken', type: 'raw', exact_quantity: 0.2, unit: 'kg' }]
        }
      }, {
        authorization: `Bearer ${rbTok}`,
        'x-store-code': ROLLBACK_SHOP,
        'x-staff-token': rbAdminTok
      });
      assert.strictEqual(seedRecRes.status, 200);

      // 4a) When Firestore PATCH fails (503) during a real mapped-recipe pos-deduct, processedOrderIds & stock MUST roll back cleanly!
      patchShouldFail = true;
      const failDeduct = await sendHttp(port, 'POST', '/api/inventory/pos-deduct', {
        order: { id: 'ORD-RB-1', items: [{ name: 'Butter Chicken Masala', qty: 2 }] }
      }, {
        authorization: `Bearer ${rbTok}`,
        'x-store-code': ROLLBACK_SHOP,
        'x-staff-token': rbCashierTok
      });
      assert.strictEqual(failDeduct.status, 503, 'Failed Firestore PATCH on pos-deduct must return 503');

      // Retry SAME order on SAME warm container WITHOUT resetAllInventoryMemoryForTest!
      patchShouldFail = false;
      const retryDeduct = await sendHttp(port, 'POST', '/api/inventory/pos-deduct', {
        order: { id: 'ORD-RB-1', items: [{ name: 'Butter Chicken Masala', qty: 2 }] }
      }, {
        authorization: `Bearer ${rbTok}`,
        'x-store-code': ROLLBACK_SHOP,
        'x-staff-token': rbCashierTok
      });
      assert.strictEqual(retryDeduct.status, 200);
      assert.ok(!retryDeduct.body.deduplicated, 'Rolled-back order ORD-RB-1 must NOT falsely return deduplicated=true on retry!');
      const patchedSnap = JSON.parse(lastPatchedDoc?.fields?.payloadJson?.stringValue || '{}');
      assert.ok((patchedSnap.processedOrderIds || []).includes('ORD-RB-1'), 'Firestore snapshot must persist retried ORD-RB-1 after recovery');

      // 4b) Seed RM-OIL = 50, then simulate 503 PATCH failure on +10 stock delta -> rollback & retry must result in 60 (NEVER 70!)
      const seedOil = await handler({
        httpMethod: 'POST',
        path: '/api/inventory/raw-materials',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${rbTok}`,
          'x-store-code': ROLLBACK_SHOP,
          'x-staff-token': rbAdminTok
        },
        body: JSON.stringify({ id: 'RM-OIL', name: 'Cooking Oil', consumption_unit: 'Litre', purchase_unit: 'Litre', current_stock: 50, cost_per_unit: 120 })
      }, {});
      assert.strictEqual(seedOil.statusCode, 200);

      patchShouldFail = true;
      const failStock = await handler({
        httpMethod: 'POST',
        path: '/api/inventory/raw-materials/stock',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${rbTok}`,
          'x-store-code': ROLLBACK_SHOP,
          'x-staff-token': rbAdminTok
        },
        body: JSON.stringify({ id: 'RM-OIL', adjustment: 10 })
      }, {});
      assert.strictEqual(failStock.statusCode, 503, 'Failed Firestore PATCH on stock add must return 503');

      patchShouldFail = false;
      const retryStock = await handler({
        httpMethod: 'POST',
        path: '/api/inventory/raw-materials/stock',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${rbTok}`,
          'x-store-code': ROLLBACK_SHOP,
          'x-staff-token': rbAdminTok
        },
        body: JSON.stringify({ id: 'RM-OIL', adjustment: 10 })
      }, {});
      assert.strictEqual(retryStock.statusCode, 200);
      const patchedAfterStock = JSON.parse(lastPatchedDoc?.fields?.payloadJson?.stringValue || '{}');
      const oilAfter = (patchedAfterStock.rawMaterials || []).find(m => m.id === 'RM-OIL')?.current_stock;
      assert.strictEqual(Number(oilAfter), 60, `Rolled-back stock increment must apply ONCE (+10 onto 50 -> 60, got ${oilAfter})`);
      global.fetch = prevFetch;
    } finally {
      server.close();
      if (prevAllow === undefined) delete process.env.BILLNAW_ALLOW_TEST_INVENTORY_FIRESTORE;
      else process.env.BILLNAW_ALLOW_TEST_INVENTORY_FIRESTORE = prevAllow;
      global.fetch = realFetch;
    }
  });

  await test('P1-D3: >100 PO retention keeps newest 100, prototype/traversal IDs return 400, invalid PO status normalizes safely', async () => {
    const invService = await import(pathToFileURL(path.join(ROOT, 'server', 'inventory-service.js')).href);
    const realFetch = global.fetch;
    const prevAllow = process.env.BILLNAW_ALLOW_TEST_INVENTORY_FIRESTORE;
    process.env.BILLNAW_ALLOW_TEST_INVENTORY_FIRESTORE = '1';
    invService.resetAllInventoryMemoryForTest();

    let savedJsonStr = '';
    global.fetch = async (url, init = {}) => {
      if (String(url).startsWith('https://firestore.googleapis.com/') && String(init.method || 'GET').toUpperCase() === 'PATCH') {
        const body = JSON.parse(init.body || '{}');
        savedJsonStr = body?.fields?.payloadJson?.stringValue || '';
        return { ok: true, status: 200, json: async () => ({ updateTime: '2026-12-03T11:00:00Z' }) };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    };

    try {
      for (let i = 1; i <= 105; i++) {
        const id = `PO-${String(i).padStart(3, '0')}`;
        const res = invService.createPurchaseOrder({
          id,
          supplier: 'Vendor',
          status: i === 105 ? '<script>alert(1)</script>' : 'Draft / Sent to Supplier',
          items: [{ material_id: 'RM-OIL', quantity: 2, unit_price: 100 }]
        }, 'SHOP_CAP_01');
        assert.strictEqual(res.status, 200);
        if (i === 105) {
          assert.strictEqual(res.data.purchase_order.status, 'Dispatched', 'Invalid PO status must normalize to Dispatched');
        }
      }
      await invService.persistTenantInventory('SHOP_CAP_01');
      const snap = JSON.parse(savedJsonStr);
      assert.strictEqual(snap.purchaseOrders.length, 100, 'Must serialize max 100 POs');
      assert.ok(snap.purchaseOrders.some(p => p.id === 'PO-105'), 'Must retain NEWEST PO-105 (.slice(-100))');
      assert.ok(!snap.purchaseOrders.some(p => p.id === 'PO-001'), 'Must trim OLDEST PO-001');

      // Prototype / path traversal ID checks return 400
      for (const badId of ['__proto__', 'constructor', 'prototype', '..', '.']) {
        assert.strictEqual(invService.addRawMaterial({ id: badId, name: 'Bad' }, 'SHOP_CAP_01').status, 400);
        assert.strictEqual(invService.updateRawMaterialStock(badId, 5, false, 'SHOP_CAP_01').status, 400);
        assert.strictEqual(invService.updatePurchaseOrderStatus(badId, 'Received', 'SHOP_CAP_01').status, 400);
        assert.strictEqual(invService.receiveTransfer(badId, 'SHOP_CAP_01').status, 400);
        assert.strictEqual(invService.updateAlertThreshold(badId, 2, 'SHOP_CAP_01').status, 400);
        assert.strictEqual(invService.recordRestockExpense({ material_id: badId, quantity: 1 }, 'SHOP_CAP_01').status, 400);
      }

      // Non-object line guards
      assert.strictEqual(invService.createPurchaseOrder({ supplier: 'V', items: [null] }, 'SHOP_CAP_01').status, 400);
      assert.strictEqual(invService.createTransfer({ from_outlet: 'A', to_outlet: 'B', items: [null] }, 'SHOP_CAP_01').status, 400);
      assert.strictEqual(invService.saveDishRecipe({ dish_name: 'Chai', components: [null] }, 'SHOP_CAP_01').status, 400);

      // Sanitization against stored XSS in addRawMaterial (default_froth_buffer/name/unit) & saveDishRecipe (comp.unit)
      const xssMat = invService.addRawMaterial({
        id: 'RM-XSS-01',
        name: '<img src=x onerror=alert(1)>Beer',
        unit: 'ml<script>',
        unit_type: 'spirit',
        default_froth_buffer: '12<svg onload=alert(1)>',
        is_beer: true
      }, 'SHOP_CAP_01');
      assert.strictEqual(xssMat.status, 200);
      assert.strictEqual(xssMat.data.material.default_froth_buffer, 6, 'Non-numeric froth buffer must coerce safely to finite default 6');
      assert.strictEqual(xssMat.data.material.unit_type, 'spirit', 'Allowlisted unit_type spirit must be preserved');
      assert.ok(!String(xssMat.data.material.name).includes('<') && !String(xssMat.data.material.unit).includes('<'));

      const badUnitTypeMat = invService.addRawMaterial({
        id: 'RM-XSS-02',
        name: 'Sugar',
        unit_type: '<script>alert(1)</script>'
      }, 'SHOP_CAP_01');
      assert.strictEqual(badUnitTypeMat.data.material.unit_type, 'raw', 'Invalid unit_type must coerce to raw');

      const xssRec = invService.saveDishRecipe({
        id: 'REC-XSS-01',
        dish_name: 'Chai',
        components: [{ id: 'RM-XSS-01', exact_quantity: 1, unit: 'L<img src=x onerror=alert(1)>' }]
      }, 'SHOP_CAP_01');
      assert.strictEqual(xssRec.status, 200);
      assert.ok(!String(xssRec.data.recipe.components[0].unit).includes('<'), 'saveDishRecipe must strip HTML metacharacters from comp.unit');
    } finally {
      if (prevAllow === undefined) delete process.env.BILLNAW_ALLOW_TEST_INVENTORY_FIRESTORE;
      else process.env.BILLNAW_ALLOW_TEST_INVENTORY_FIRESTORE = prevAllow;
      global.fetch = realFetch;
    }
  });

  console.log(`\nSummary: ${passed} passed, ${failed} failed`);
  if (failed > 0) {
    console.log('Failed tests:', failures.join(', '));
    process.exit(1);
  }
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
