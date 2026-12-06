const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { pathToFileURL } = require('url');

const ROOT = path.resolve(__dirname, '..');

function read(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

let passed = 0;
let failed = 0;
const failures = [];

async function test(name, fn) {
  try {
    await fn();
    console.log(`  PASS: ${name}`);
    passed++;
  } catch (err) {
    console.error(`  FAIL: ${name}\n    ${err.stack || err.message}`);
    failures.push({ name, error: err.message });
    failed++;
  }
}

async function main() {
  console.log('\n=== Phase 1 & Phase 2 Multi-Device Sync, Stock, Checkout, KOT & Cashier Summary Tests ===\n');

  const syncServiceUrl = pathToFileURL(path.join(ROOT, 'server', 'sync-service.js')).href;
  const syncService = await import(syncServiceUrl);
  const authServiceUrl = pathToFileURL(path.join(ROOT, 'server', 'auth-service.js')).href;
  const authService = await import(authServiceUrl);
  const netlifyApiUrl = pathToFileURL(path.join(ROOT, 'netlify', 'functions', 'api.js')).href;
  const netlifyApi = await import(netlifyApiUrl);

  const appJs = read('app.js');
  const fbInitJs = read('js/firebase-init.js');
  const coreJs = read('js/core.js');
  const posJs = read('js/pos.js');
  const menuJs = read('js/menu.js');
  const shopAuthJs = read('js/shop-auth.js');
  const staffJs = read('js/staff.js');
  const dashboardJs = read('js/dashboard.js');
  const cloudSyncJs = read('js/cloud-sync.js');
  const dbClientJs = read('src/core/db-client.js');
  const tablesServiceJs = read('src/features/tables/tables.service.js');
  const kotServiceJs = read('src/features/kot/kot.service.js');
  const platformBridgeJs = read('src/core/platform-bridge.js');
  const syncServiceSrc = read('server/sync-service.js');
  const serverSrc = read('server.js');
  const apiSrc = read('netlify/functions/api.js');
  const swSrc = read('service-worker.js');
  const publicSwSrc = read('public/sw.js');
  const indexHtml = read('index.html');

  // -------------------------------------------------------------------------
  // PHASE 1 TESTS
  // -------------------------------------------------------------------------

  await test('P1-01: Auth-first listener ordering in app.js, refresh + backoff in firebase-init.js, Floor Server roleStateUnchanged & error cleanup in core.js', async () => {
    // app.js restores session before/while attaching Firestore listeners
    const restoreIdx = appJs.indexOf('restoreShopSession()');
    const initFsIdx = appJs.indexOf('initFirestoreSync()');
    assert.ok(restoreIdx !== -1 && initFsIdx !== -1, 'app.js must reference both restoreShopSession and initFirestoreSync');
    assert.ok(restoreIdx < initFsIdx, 'restoreShopSession() must execute before initFirestoreSync()');

    // firebase-init.js does not permanently brick _firebaseTokenBackendReady on transient error & refreshes token proactively
    assert.ok(!fbInitJs.includes('_firebaseTokenBackendReady = false'), 'firebase-init.js must NOT permanently disable backend custom token hydration');
    assert.ok(fbInitJs.includes('scheduleFirebaseTokenRefresh') || fbInitJs.includes('50 * 60 * 1000'), 'firebase-init.js must schedule proactive custom token refresh before 60m expiry');

    // core.js checks firestoreTablesUnsubscribe in roleStateUnchanged and does not attach unauthenticated on firebaseLoaded
    assert.ok(
      coreJs.includes('firestoreTablesUnsubscribe') && /roleStateUnchanged[\s\S]{0,400}firestoreTablesUnsubscribe/.test(coreJs),
      'roleStateUnchanged must verify firestoreTablesUnsubscribe so Floor Server can recover dropped table listener'
    );
    assert.ok(
      !/firebaseLoaded['"]\s*,\s*\(\)\s*=>\s*\{\s*attachFirestoreListener\(\)/.test(coreJs),
      'firebaseLoaded must guard against attaching Firestore listeners before Firebase Auth session exists'
    );

    // Every error handler in core.js must clear its unsub variable so health check can reattach
    ['firestoreDevicesUnsubscribe', 'firestoreSessionsUnsubscribe', 'firestoreStaffUnsubscribe', 'firestoreInvoicesUnsubscribe', 'firestoreMenuMetaUnsubscribe'].forEach(varName => {
      const re = new RegExp(`subscribe[A-Za-z]+\\([\\s\\S]{0,4500}${varName}\\s*=\\s*null`);
      assert.ok(re.test(coreJs), `${varName} must be nulled inside its listener error callback`);
    });
  });

  await test('P1-02A: server/sync-service mergeTableEntry preserves concurrent items from Floor Server + Cashier and respects checkout clear under clock skew', async () => {
    assert.strictEqual(typeof syncService.mergeTableEntry, 'function', 'syncService must export mergeTableEntry');

    // Case 1: Concurrent additions within clock skew window -> item-level union keeps both items
    const existingOpen = {
      status: 'occupied',
      updatedAt: 2000000,
      savedTime: 2000000,
      items: [{ id: '101', name: 'Espresso', price: 120, qty: 1, kotPrinted: true, kotQty: 1, addedAt: 1995000 }]
    };
    const incomingConcurrent = {
      status: 'occupied',
      updatedAt: 1998000, // 2s earlier timestamp (minor clock skew!)
      savedTime: 1998000,
      items: [
        { id: '101', name: 'Espresso', price: 120, qty: 1, kotPrinted: true, kotQty: 1, addedAt: 1995000 },
        { id: '202', name: 'Brownie', price: 160, qty: 1, kotPrinted: false, kotQty: 0, addedAt: 1998000 }
      ]
    };
    const mergedConcurrent = syncService.mergeTableEntry(existingOpen, incomingConcurrent);
    assert.strictEqual(mergedConcurrent.items.length, 2, 'Concurrent items across devices under minor clock skew must NOT be dropped');
    assert.ok(mergedConcurrent.items.some(i => String(i.id) === '202'), 'Added item 202 from slower clock must be preserved');

    // Case 2: Checkout clear wins over stale occupied cart within 60s skew when checkout orderId/clearedAt is present
    const incomingClearSkewed = {
      status: 'cleared',
      updatedAt: 1995000, // 5s earlier clock on Cashier tablet!
      clearedAt: 1995000,
      lastOrderId: 'ORD-CHECKOUT-99',
      items: []
    };
    const mergedCleared = syncService.mergeTableEntry(existingOpen, incomingClearSkewed);
    assert.strictEqual(mergedCleared.status, 'empty', 'Explicit checkout clear must win and normalize table status to empty');
    assert.deepStrictEqual(mergedCleared.items, [], 'Cleared table must have empty items array');
  });

  await test('P1-02B: client table listeners handle cleared/available/removed docs, eliminate bounce POST, and include clearedAt in timestamps', async () => {
    assert.ok(
      coreJs.includes("newStatus === 'cleared'") && coreJs.includes("newStatus === 'available'"),
      'core.js table merge must explicitly treat cleared and available statuses as table clear'
    );
    assert.ok(
      coreJs.includes('clearedAt') && coreJs.includes("_parseTableTs(tData.clearedAt)"),
      'core.js must include clearedAt in remote table timestamp computation'
    );
    assert.ok(
      !coreJs.includes('localTableCountBefore > Object.keys(data.tables).length'),
      'handleRemoteFirestoreUpdate must NOT bounce-POST local tables back to backend after remote clear'
    );
    assert.ok(
      /subscribeTablesCloudListener[\s\S]*ch\.type\s*===\s*['"]removed['"]/.test(coreJs),
      'subscribeTablesCloudListener must handle ch.type === removed'
    );
  });

  await test('P1-02C: server syncStoreToFirestoreREST cache fallback never resurrects old occupied table after clear', async () => {
    const oldCachedTable = {
      status: 'occupied',
      updatedAt: 5000000,
      items: [{ id: '1', name: 'Tea', price: 30, qty: 1 }]
    };
    const fresherClear = {
      status: 'empty',
      updatedAt: 4990000,
      clearedAt: 4990000,
      lastOrderId: 'ORD-CLEAR-1',
      items: []
    };
    const merged = syncService.mergeTableEntry(oldCachedTable, fresherClear);
    assert.strictEqual(merged.status, 'empty', 'mergeTableEntry must not resurrect occupied table over checkout clear');
    assert.ok(
      !syncServiceSrc.includes('Object.assign({}, cached.tables || {}, resolvedTables)'),
      'GET /api/sync/store-data cache overlay must use safe table merge rather than naive Object.assign resurrection'
    );
  });

  await test('P1-03: Atomic checkout packet queued before WhatsApp/print, single-order persistHistoryFirebase, 403 queue strips only restricted keys, modal auto-close', async () => {
    assert.ok(typeof posJs === 'string');
    const persistHistoryMatch = coreJs.match(/function persistHistoryFirebase\([\s\S]*?\n\}/);
    assert.ok(persistHistoryMatch, 'persistHistoryFirebase must exist in js/core.js');
    assert.ok(
      !persistHistoryMatch[0].includes('orderHistory.slice(0, 50)') && persistHistoryMatch[0].includes('deltaHistoryPayload'),
      'persistHistoryFirebase must send single delta order(s) rather than 50-item bulk array'
    );
    assert.ok(
      !coreJs.includes('pollCloudSync('),
      'core.js must replace non-existent pollCloudSync() with runBackgroundHealthCheck()'
    );
    assert.ok(
      coreJs.includes('preservedRestrictedFields') && coreJs.includes('stripRestrictedSyncPayloadKeys'),
      '403 retry handler in dispatchBackendStoreSync must strip only restricted keys instead of deleting queued sales/tables'
    );
    assert.ok(
      posJs.includes('persistCheckoutPacket') || coreJs.includes('persistCheckoutPacket'),
      'Atomic single-packet checkout helper persistCheckoutPacket must exist for table+order+stock+kot checkout sync'
    );
    // Remote table clear closes checkout modal
    assert.ok(
      /syncTableUI[\s\S]{0,1200}checkoutModal/.test(posJs),
      'syncTableUI must close #checkoutModal if active table was cleared remotely'
    );
  });

  await test('P1-04: KOT baseline integrity (no pre-print kotPrintedMap stamp), relay cancel safety, Ready-for-Billing single POST, updateAllUI POS badges', async () => {
    // bookTable must not stamp kotPrintedMap before print succeeds
    const bookFnMatch = posJs.match(/function bookTable\([\s\S]*?\n\}/);
    assert.ok(bookFnMatch, 'bookTable must exist in js/pos.js');
    assert.ok(
      !bookFnMatch[0].includes('kotPrintedMap'),
      'bookTable must NOT pre-populate kotPrintedMap before KOT is actually printed'
    );

    // sendToKitchen must not mark items printed or flip table status before print confirmation
    const sendFnMatch = posJs.match(/(?:async\s+)?function sendToKitchen\([\s\S]*?\n\}/);
    assert.ok(sendFnMatch, 'sendToKitchen must exist in js/pos.js');
    assert.ok(
      !sendFnMatch[0].includes('markTableKotItemsPrinted'),
      'sendToKitchen must only mark items printed after confirmed thermal/relay KOT completion'
    );

    // handleReadyForBilling should avoid double POST (uses persistTables({ skipSync: true }) + single dispatchBackendStoreSync)
    const readyMatch = coreJs.match(/const handleReadyForBilling\s*=\s*\(\)\s*=>\s*\{[\s\S]*?window\.handleReadyForBilling\s*=\s*handleReadyForBilling;/);
    assert.ok(readyMatch, 'handleReadyForBilling must exist in js/core.js');
    assert.ok(
      readyMatch[0].includes('persistTables({ skipSync: true })') && readyMatch[0].includes('dispatchBackendStoreSync('),
      'handleReadyForBilling must use single sync path (persistTables({ skipSync: true }) + dispatchBackendStoreSync) rather than double-POSTing'
    );

    // updateAllUI refreshes POS +/- badges
    assert.ok(
      /updateAllUI[\s\S]{0,2000}syncMenuUIQuantities/.test(coreJs),
      'updateAllUI must refresh POS item qty badges via syncMenuUIQuantities()'
    );
  });

  await test('P1-05: Tenant collection resolver parity across core.js, db-client.js, sync-service.js, netlify api.js, server.js & cloud-sync.js', async () => {
    const { resolveTenantRoot } = await import(pathToFileURL(path.join(ROOT, 'src', 'core', 'db-client.js')).href);
    // Parity cases (excluding empty string backwards compatibility)
    assert.strictEqual(resolveTenantRoot('SHOP_01'), 'shops');
    assert.strictEqual(resolveTenantRoot('Shop-01'), 'shops');
    assert.strictEqual(resolveTenantRoot('CAFE_01'), 'cafes');
    assert.strictEqual(resolveTenantRoot('Cafe-01'), 'cafes');
    assert.strictEqual(resolveTenantRoot('CLIENT-01'), 'clients');
    assert.strictEqual(resolveTenantRoot('BONGBHOJ-TERMINAL'), 'clients');
    assert.strictEqual(syncService.getStoreCollectionName('CAFE_01'), 'cafes');
    assert.strictEqual(syncService.getStoreCollectionName('SHOP_01'), 'shops');
    assert.strictEqual(syncService.getStoreCollectionName('BONGBHOJ-TERMINAL'), 'clients');

    // No hardcoded /cafes/ on device revoke/resume or src services
    assert.ok(!/cafes\/\$\{.*\}\/devices/.test(apiSrc), 'netlify/functions/api.js must not hardcode /cafes/ in device revoke/resume');
    assert.ok(!/cafes\/\$\{.*\}\/devices/.test(serverSrc), 'server.js must not hardcode /cafes/ in device revoke/resume');
    assert.ok(!cloudSyncJs.includes("firebase.firestore().collection('shops').doc(storeCode).collection('staffSessions')"), 'js/cloud-sync.js must use getStoreCollectionName for staffSessions');
    assert.ok(!tablesServiceJs.includes("return 'cafes'"), 'tables.service.js must resolve dynamic tenant collection instead of hardcoded cafes');
    assert.ok(!kotServiceJs.includes("return 'cafes'"), 'kot.service.js must resolve dynamic tenant collection instead of hardcoded cafes');
    assert.ok(!platformBridgeJs.includes("'/cafes/'"), 'platform-bridge.js must not hardcode /cafes/ collection');
  });

  // -------------------------------------------------------------------------
  // PHASE 2 TESTS
  // -------------------------------------------------------------------------

  await test('P2-01A: Relative stockDeltas & per-item itemTimestamps in server/sync-service.js', async () => {
    assert.ok(
      syncServiceSrc.includes('stockDeltas') && syncServiceSrc.includes('itemTimestamps'),
      'server/sync-service.js must support atomic stockDeltas decrements and per-item itemTimestamps on inventory_stock/levels'
    );
  });

  await test('P2-01B: Real-time inventory_stock listener, String(m.id) stock match, 0-stock modal display & non-clobbering price edits', async () => {
    assert.ok(
      coreJs.includes('subscribeInventoryStockListener'),
      'js/core.js must subscribe to real-time inventory_stock/levels listener'
    );
    assert.ok(
      posJs.includes('String(m.id) === String(cartItem.id)'),
      'confirmCheckout must match cart item IDs cleanly with String(m.id) === String(cartItem.id)'
    );
    assert.ok(
      menuJs.includes('stockQty !== undefined && item.stockQty !== null') || menuJs.includes('_editingInitialStockSnapshot'),
      'js/menu.js must render 0 stock properly and preserve unmodified stock on price/name edits'
    );
    assert.ok(
      !shopAuthJs.includes('&fresh='),
      'js/shop-auth.js must use &force=1 (not dead &fresh= param)'
    );
  });

  await test('P2-01C: Same-menuVersion concurrent item-level merge in server/sync-service.js', async () => {
    assert.ok(
      typeof syncService.mergeMenuItems === 'function',
      'server/sync-service.js must export mergeMenuItems helper for concurrent same-menuVersion item merges'
    );
    const serverMenu = [
      { id: 1, name: 'Chai', price: 25, category: 'Tea', updatedAt: 1000 },
      { id: 2, name: 'Samosa', price: 20, category: 'Snacks', updatedAt: 1000 }
    ];
    const clientMenu = [
      { id: 1, name: 'Chai', price: 30, category: 'Tea', updatedAt: 2000 },
      { id: 3, name: 'Roll', price: 80, category: 'Snacks', updatedAt: 2000 }
    ];
    const merged = syncService.mergeMenuItems(serverMenu, clientMenu);
    assert.strictEqual(merged.find(i => i.id === 1).price, 30, 'Newer price update on item 1 wins');
    assert.ok(merged.some(i => i.id === 2), 'Concurrent existing item 2 preserved');
    assert.ok(merged.some(i => i.id === 3), 'Newly added item 3 preserved');
  });

  await test('P2-02A: Multi-shop tenant isolation, posMeshChannel storeCode check, logout resets billno/culinary, no plaintext SHOP_ABHIJITMODAK in client JS', async () => {
    assert.ok(
      /MENU_UPDATED[\s\S]{0,300}storeCode/.test(coreJs),
      'posMeshChannel MENU_UPDATED/CATEGORIES_UPDATED must validate storeCode'
    );
    assert.ok(
      coreJs.includes('billnaw_last_bill_no') && shopAuthJs.includes('billnaw_last_bill_no'),
      'clearAllTenantLocalData must reset billnaw_last_bill_no cleanly'
    );
    ['js/core.js', 'js/cloud-sync.js', 'js/shop-auth.js'].forEach(f => {
      const content = read(f);
      assert.ok(!content.includes('SHOP_ABHIJITMODAK') && !content.includes('abhijitmodak'), `${f} must NOT contain plaintext customer shopCode or email`);
    });
  });

  await test('P2-02B: /api/ai/quota skipped until staff token ready (no startup 401)', async () => {
    assert.ok(
      /refreshAiMenuQuotaPill[\s\S]{0,1500}billnaw_staff_token/.test(menuJs),
      'refreshAiMenuQuotaPill must guard against firing before billnaw_staff_token is present'
    );
  });

  await test('P2-02C: Cashier Read-Only Today Shift Summary (UI + Netlify + Express)', async () => {
    // 1. UI canStaffAccessTab lets Cashier open dashboard (Today Shift Summary only)
    const sandbox = {
      window: {},
      ROLES: { ADMIN: 'Admin', MANAGER: 'Manager', CASHIER: 'Cashier', SERVER: 'Floor Server', CHEF: 'Kitchen Chef' },
      normalizeRole: (r) => r,
      isMenuPinSessionActive: () => false
    };
    const cStart = staffJs.indexOf('function canStaffAccessTab(');
    const cEnd = staffJs.indexOf('window.canStaffAccessTab = canStaffAccessTab;') + 'window.canStaffAccessTab = canStaffAccessTab;'.length;
    vm.runInNewContext(staffJs.slice(cStart, cEnd), sandbox);
    assert.strictEqual(sandbox.canStaffAccessTab({ role: 'Cashier' }, 'dashboard'), true, 'Cashier must have read-only Today Shift Summary access in #dashboard');
    assert.strictEqual(sandbox.canStaffAccessTab({ role: 'Manager' }, 'dashboard'), true, 'Manager has Full Reports access in #dashboard (P2-B)');
    assert.strictEqual(sandbox.canStaffAccessTab({ role: 'Floor Server' }, 'dashboard'), false, 'Floor Server remains restricted from #dashboard');
    assert.strictEqual(sandbox.canStaffAccessTab({ role: 'Kitchen Chef' }, 'dashboard'), false, 'Kitchen Chef remains restricted from #dashboard');

    // 2. dashboard.js enforces Today-only & hides sensitive Margin/Expense/Export controls for Cashier
    assert.ok(
      dashboardJs.includes('applyDashboardRoleRestrictions') && dashboardJs.includes('isCashierTodayOnlyMode'),
      'js/dashboard.js must enforce Cashier Today-only read-only shift summary mode'
    );

    // 3. Backend GET /api/sync/reports allows Cashier for TODAY ONLY (summaryScope=today / today ISO date), rejects historical dates with 403
    const origFetch = global.fetch;
    global.fetch = async (url) => {
      const u = String(url);
      if (u.includes('/staff/') || u.includes('dailyReports/')) {
        return { ok: true, status: 200, json: async () => ({ fields: {} }), text: async () => '{}' };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          fields: {
            storeCode: { stringValue: 'SHOP_TEST_CASHIER_RPT' },
            orderHistory: { stringValue: JSON.stringify([{ id: 'O1', billNo: '101', amount: 250, paymentMode: 'UPI', date: new Date().toLocaleDateString('en-US') }]) },
            expenses: { stringValue: JSON.stringify([{ id: 'E1', cost: 100 }]) }
          }
        }),
        text: async () => '{}'
      };
    };
    try {
      const todayIso = new Date(Date.now() + (330 * 60000)).toISOString().split('T')[0];
      const shopOwnerToken = authService.createSignedAuthToken({
        storeCode: 'SHOP_TEST_CASHIER_RPT',
        email: 'owner@test.local',
        role: 'Owner'
      });
      const cashierToken = authService.createSignedAuthToken({
        tokenType: 'staff_session',
        storeCode: 'SHOP_TEST_CASHIER_RPT',
        email: 'owner@test.local',
        staffId: 'cashier-1',
        staffName: 'Test Cashier',
        role: 'Cashier'
      });
      const serverToken = authService.createSignedAuthToken({
        tokenType: 'staff_session',
        storeCode: 'SHOP_TEST_CASHIER_RPT',
        email: 'owner@test.local',
        staffId: 'server-1',
        staffName: 'Test Server',
        role: 'Floor Server'
      });

      const netlifyTodayRes = await netlifyApi.handler({
        httpMethod: 'GET',
        path: '/api/sync/reports',
        queryStringParameters: { storeCode: 'SHOP_TEST_CASHIER_RPT', date: todayIso },
        headers: {
          authorization: `Bearer ${shopOwnerToken}`,
          'x-staff-token': cashierToken
        }
      });
      assert.strictEqual(netlifyTodayRes.statusCode, 200, `Cashier must get 200 on today's report, got ${netlifyTodayRes.statusCode}: ${netlifyTodayRes.body}`);
      const todayBody = JSON.parse(netlifyTodayRes.body);
      assert.strictEqual(todayBody.todaySummaryOnly, true, 'Response for Cashier must indicate todaySummaryOnly: true');
      assert.strictEqual(todayBody.report?.netCashInDrawer, undefined, 'Cashier report must redact netCashInDrawer to prevent expense leakage');

      const netlifyHistRes = await netlifyApi.handler({
        httpMethod: 'GET',
        path: '/api/sync/reports',
        queryStringParameters: { storeCode: 'SHOP_TEST_CASHIER_RPT', date: '2024-01-01' },
        headers: {
          authorization: `Bearer ${shopOwnerToken}`,
          'x-staff-token': cashierToken
        }
      });
      assert.strictEqual(netlifyHistRes.statusCode, 403, 'Cashier MUST get 403 on historical reports');

      const serverExpensesPostRes = await netlifyApi.handler({
        httpMethod: 'POST',
        path: '/api/sync/store-data',
        headers: {
          authorization: `Bearer ${shopOwnerToken}`,
          'x-staff-token': cashierToken,
          'content-type': 'application/json'
        },
        body: JSON.stringify({ storeCode: 'SHOP_TEST_CASHIER_RPT', expenses: [{ id: 'E-HACK', cost: 999 }] })
      });
      assert.strictEqual(serverExpensesPostRes.statusCode, 403, 'Cashier MUST get 403 when attempting to write expenses');

      const serverStoreReadRes = await netlifyApi.handler({
        httpMethod: 'GET',
        path: '/api/sync/store-data',
        queryStringParameters: { storeCode: 'SHOP_TEST_CASHIER_RPT', force: '1' },
        headers: {
          authorization: `Bearer ${shopOwnerToken}`,
          'x-staff-token': serverToken
        }
      });
      assert.strictEqual(serverStoreReadRes.statusCode, 200);
      const serverStoreBody = JSON.parse(serverStoreReadRes.body);
      assert.strictEqual(serverStoreBody.expenses, undefined, 'Floor Server GET /api/sync/store-data must redact expenses');
      assert.deepStrictEqual(serverStoreBody.history, [], 'Floor Server GET /api/sync/store-data must redact customer order history');

      const cashierInvoicesCursorRes = await netlifyApi.handler({
        httpMethod: 'GET',
        path: '/api/sync/invoices',
        queryStringParameters: { storeCode: 'SHOP_TEST_CASHIER_RPT', pageToken: 'cursor-page-2' },
        headers: {
          authorization: `Bearer ${shopOwnerToken}`,
          'x-staff-token': cashierToken
        }
      });
      assert.strictEqual(cashierInvoicesCursorRes.statusCode, 403, 'Cashier MUST get 403 on historical invoice archive cursors');
      assert.ok(serverSrc.includes('resolveReportsForRole') && serverSrc.includes('hasFullReports'), 'Express server.js must also mirror Cashier Today-only report policy via resolveReportsForRole');
    } finally {
      global.fetch = origFetch;
    }
  });

  await test('SYNC-REM-01: Top-level helpers in core.js are global (not trapped in posMeshChannel), checkout omits stockUpdates over stockDeltas, and removedItemIds tracks deletions', async () => {
    const fnvIdx = coreJs.indexOf('function _fnv1aHex(');
    const meshIdx = coreJs.indexOf('if (posMeshChannel) {');
    assert.ok(fnvIdx !== -1 && meshIdx !== -1 && fnvIdx < meshIdx, '_fnv1aHex and sibling helpers MUST be declared at top-level before if (posMeshChannel)');

    // Checkout packet omits stockUpdates so atomic stockDeltas executes on server
    const checkoutBlock = posJs.slice(posJs.indexOf('checkoutSyncPromise = persistCheckoutPacket('), posJs.indexOf('checkoutSyncPromise = persistCheckoutPacket(') + 320);
    assert.ok(checkoutBlock.includes('stockDeltas') && !checkoutBlock.includes('stockUpdates:'), 'confirmCheckout packet must send stockDeltas without overwriting via stockUpdates');

    // modifyQty tracks removedItemIds and addToCart clears them
    const modStart = posJs.indexOf('function modifyQty(');
    const modEnd = posJs.indexOf('window.modifyQty = modifyQty;', modStart);
    const modBlock = posJs.slice(modStart, modEnd > modStart ? modEnd : modStart + 4000);
    assert.ok(modBlock.includes('removedItemIds'), 'modifyQty must record deleted item IDs into removedItemIds');

    // Same-version concurrent mergeMenuItems preserves existing cloud tombstones (no zombie resurrection)
    const mergedWithTombstones = syncService.mergeMenuItems(
      [{ id: 'A', name: 'Tea', price: 20, updatedAt: 1000 }],
      [{ id: 'A', name: 'Tea', price: 25, updatedAt: 2000 }, { id: 'B', name: 'Bun', price: 15, updatedAt: 1000 }],
      ['B'],
      ['bun']
    );
    assert.strictEqual(mergedWithTombstones.some(i => i.id === 'B'), false, 'mergeMenuItems must not resurrect tombstoned deleted items on concurrent same-version save');
    assert.strictEqual(mergedWithTombstones.find(i => i.id === 'A')?.price, 25, 'mergeMenuItems must still keep newer item A edits');
  });

  // -------------------------------------------------------------------------
  // SERVICE WORKER CACHE CLEAR / BUMP TESTS
  // -------------------------------------------------------------------------

  await test('SW-01: Service Worker bumped (>= v4.5.0 / >= ASSET_VER 3012), public/sw.js parity, /src/* network-first, index.html parity', async () => {
    assert.strictEqual(swSrc, publicSwSrc, 'service-worker.js and public/sw.js MUST be byte-identical');
    const cacheMatch = swSrc.match(/billnaw-pos-shell-v(\d+)\.(\d+)\.(\d+)/);
    assert.ok(cacheMatch, 'CACHE_VERSION must match billnaw-pos-shell-vX.Y.Z');
    const [, maj, min, pat] = cacheMatch.map(Number);
    assert.ok(maj > 4 || (maj === 4 && (min > 5 || (min === 5 && pat >= 0))), `CACHE_VERSION must be >= billnaw-pos-shell-v4.5.0, got ${cacheMatch[0]}`);
    const assetMatch = swSrc.match(/ASSET_VER = '(\d+)'/);
    assert.ok(assetMatch && Number(assetMatch[1]) >= 3012, `ASSET_VER must be >= '3012', got ${assetMatch && assetMatch[1]}`);
    assert.ok(!indexHtml.includes('?v=3011'), 'index.html must not contain stale ?v=3011 references');
    assert.ok(indexHtml.includes(`?v=${assetMatch[1]}`), `index.html must reference ?v=${assetMatch[1]}`);
    assert.ok(
      swSrc.includes("url.pathname.startsWith('/src/')") &&
      /isUnversionedSrcModule\s*=\s*url\.pathname\.startsWith\('\/src\/'\)[\s\S]{0,400}isHtmlDocument\s*\|\|\s*isUnversionedSrcModule[\s\S]{0,800}Promise\.race\(\[fetchPromise,\s*timeoutFallback\]\)/.test(swSrc),
      'service-worker must serve /src/* with network-first (with timeout/fallback) instead of serving unversioned stale ES module cache first'
    );
  });

  console.log(`\nSummary: ${passed} passed, ${failed} failed.\n`);
  if (failed > 0) {
    console.error('Failed tests:', failures.map(f => f.name).join(', '));
    process.exit(1);
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
