// scratch/test_rush_hour_hardening_and_logo.cjs
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const indexHtml = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const cloudSyncJs = fs.readFileSync(path.join(ROOT, 'js/cloud-sync.js'), 'utf8');
const settingsJs = fs.readFileSync(path.join(ROOT, 'js/settings.js'), 'utf8');
const swRegisterJs = fs.readFileSync(path.join(ROOT, 'js/sw-register.js'), 'utf8');
const posJs = fs.readFileSync(path.join(ROOT, 'js/pos.js'), 'utf8');
const dashboardJs = fs.readFileSync(path.join(ROOT, 'js/dashboard.js'), 'utf8');
const coreJs = fs.readFileSync(path.join(ROOT, 'js/core.js'), 'utf8');
const responsiveCss = fs.readFileSync(path.join(ROOT, 'css/responsive.css'), 'utf8');

let passed = 0;
let failed = 0;
const asyncQueue = [];

function test(name, fn) {
    try {
        const res = fn();
        if (res && typeof res.then === 'function') {
            asyncQueue.push(
                res.then(
                    () => { console.log(`  PASS: ${name}`); passed++; },
                    (e) => { console.error(`  FAIL: ${name}\n    ${e.message}`); failed++; }
                )
            );
        } else {
            console.log(`  PASS: ${name}`);
            passed++;
        }
    } catch (e) {
        console.error(`  FAIL: ${name}\n    ${e.message}`);
        failed++;
    }
}

console.log('=== Rush-Hour Hardening & Logo Upgrade Regression Suite ===');

// 1. Logo Rollout & Existing Custom Logo Compatibility
test('LOGO-01: Auth modal & cloud overlay in index.html use updated icon-192.png logo', () => {
    const authBrandMatch = indexHtml.match(/<div class="shop-auth-logo-badge"[^>]*>[\s\S]*?<\/div>/);
    assert.ok(authBrandMatch, 'shop-auth-logo-badge must exist');
    assert.ok(authBrandMatch[0].includes('icon-192.png'), 'Auth header badge must render icon-192.png');

    const cloudOverlayMatch = indexHtml.match(/id="cloudSyncOverlay"[\s\S]*?<\/div>\s*<div style=/);
    assert.ok(cloudOverlayMatch, 'cloudSyncOverlay icon block must exist');
    assert.ok(cloudOverlayMatch[0].includes('icon-192.png'), 'cloudSyncOverlay must render icon-192.png');
});

test('LOGO-02: Desktop sidebar shows #sidebarDefaultBrandLogo (icon-192.png) while keeping #sidebarLogo hidden by default', () => {
    const sidebarBrand = indexHtml.match(/<div class="sidebar-brand desktop-only">[\s\S]*?<\/div>/);
    assert.ok(sidebarBrand, 'sidebar-brand must exist');
    assert.ok(sidebarBrand[0].includes('id="sidebarDefaultBrandLogo"'), 'Default brand logo element must exist');
    assert.ok(sidebarBrand[0].includes('icon-192.png'), 'Default brand logo must point to icon-192.png');
    assert.ok(/id="sidebarLogo"[^>]*style="[^"]*display:\s*none/i.test(sidebarBrand[0]), 'Custom sidebarLogo must start hidden for test invariant compatibility');
});

test('LOGO-03: js/cloud-sync.js dynamic fallback overlay uses icon-192.png', () => {
    const overlayFnMatch = cloudSyncJs.match(/function showCloudSyncOverlay[\s\S]*?function hideCloudSyncOverlay/);
    assert.ok(overlayFnMatch, 'showCloudSyncOverlay must exist');
    assert.ok(overlayFnMatch[0].includes('icon-192.png'), 'Dynamic cloud overlay must render icon-192.png');
});

test('LOGO-04: js/settings.js preserves custom shopProfile.logo while toggling #sidebarDefaultBrandLogo', () => {
    const els = {
        sidebarLogo: { src: '', style: { display: 'none' } },
        sidebarDefaultBrandLogo: { style: { display: 'inline-block' } },
        printLogo: { src: '', style: { display: 'none' } },
        invModalLogo: { src: '', style: { display: 'none' } },
        displayShopName: { innerText: 'billnaw' },
        printShopName: { innerText: '' },
        settingsStoreName: { innerText: '' },
        settingsStoreAvatar: { innerText: '', style: {}, replaceChildren: () => {} },
        printAddress: { innerText: '', style: {} },
        printPhone: { innerText: '', style: {} },
        printGst: { innerText: '', style: {} },
        upiQrSection: { style: { display: 'none' } },
        upiIdDisplay: { innerText: '' },
        shopProfileNameInput: { value: '' }
    };
    const sandbox = {
        window: {},
        document: {
            getElementById: (id) => els[id] || null,
            createElement: () => ({ src: '', alt: '', style: {} }),
            querySelectorAll: () => [],
            addEventListener: () => {}
        },
        localStorage: { getItem: () => null, setItem: () => {} },
        shopProfile: { name: 'Blue Tokai Cafe', logo: 'data:image/png;base64,CUSTOM', address: '', phone: '', gst: '', upiId: '', showQr: false },
        console,
        setTimeout,
        clearTimeout,
        CustomEvent: function(n, o) { this.type = n; this.detail = o && o.detail; },
        dispatchEvent: () => {}
    };
    vm.runInNewContext(settingsJs, sandbox);
    sandbox.updateProfileVisuals();
    assert.strictEqual(els.sidebarLogo.style.display, 'block', 'Custom shop logo must display #sidebarLogo');
    assert.strictEqual(els.sidebarDefaultBrandLogo.style.display, 'none', 'Custom shop logo must hide #sidebarDefaultBrandLogo');

    sandbox.shopProfile.logo = '';
    sandbox.updateProfileVisuals();
    assert.strictEqual(els.sidebarLogo.style.display, 'none', 'Empty shop logo must hide #sidebarLogo');
    assert.strictEqual(els.sidebarDefaultBrandLogo.style.display, 'block', 'Empty shop logo must show #sidebarDefaultBrandLogo');
});

// 2. Service Worker Update Safety During Active Checkout / KOT / Sync
test('SW-01: js/sw-register.js defers controllerchange reload across checkout & active backend sync without duplicate timers', () => {
    let reloadCount = 0;
    let intervalSpawns = 0;
    const swListeners = {};
    const winListeners = {};
    const checkoutModalEl = { style: { display: 'flex' } };

    const sandbox = {
        window: {
            _isApplyingAppUpdate: false,
            _isCheckoutInFlight: true,
            _isKotDispatchInFlight: false,
            _inFlightBackendSyncCount: 1,
            location: { reload: () => { reloadCount++; } },
            addEventListener: (ev, cb) => {
                winListeners[ev] = winListeners[ev] || [];
                winListeners[ev].push(cb);
            },
            dispatchEvent: (evObj) => {
                (winListeners[evObj.type] || []).forEach(cb => cb(evObj));
            }
        },
        document: {
            getElementById: (id) => (id === 'checkoutModal' ? checkoutModalEl : null),
            createElement: () => ({ style: {}, setAttribute: () => {}, appendChild: () => {}, innerHTML: '' }),
            body: { appendChild: () => {} }
        },
        navigator: {
            serviceWorker: {
                controller: { scriptURL: '/service-worker.js' },
                register: () => Promise.resolve({}),
                addEventListener: (ev, cb) => { swListeners[ev] = cb; }
            }
        },
        localStorage: { getItem: () => null, setItem: () => {} },
        sessionStorage: { getItem: () => null, setItem: () => {} },
        CustomEvent: function(t, o) { this.type = t; this.detail = o && o.detail; },
        setTimeout,
        clearTimeout,
        setInterval: (fn, ms) => { intervalSpawns++; return setInterval(fn, ms); },
        clearInterval,
        console
    };
    sandbox.location = sandbox.window.location;
    sandbox.addEventListener = sandbox.window.addEventListener;
    sandbox.dispatchEvent = sandbox.window.dispatchEvent;

    vm.runInNewContext(swRegisterJs, sandbox);
    if (winListeners.load) winListeners.load.forEach(cb => cb());

    assert.ok(typeof swListeners.controllerchange === 'function', 'controllerchange listener must be registered');
    swListeners.controllerchange();
    swListeners.controllerchange();
    assert.strictEqual(intervalSpawns, 1, 'Repeated controllerchange events must reuse a single deferred poll timer');
    assert.strictEqual(reloadCount, 0, 'Must NOT reload mid-checkout');

    sandbox.window._isCheckoutInFlight = false;
    checkoutModalEl.style.display = 'none';
    sandbox.window.dispatchEvent(new sandbox.CustomEvent('billnaw:checkout-settled'));
    assert.strictEqual(reloadCount, 0, 'Must still defer reload while backend sync fetch is in-flight');

    sandbox.window._inFlightBackendSyncCount = 0;
    sandbox.window.dispatchEvent(new sandbox.CustomEvent('billnaw:backend-sync-idle'));
    assert.strictEqual(reloadCount, 1, 'Must execute deferred reload once checkout and backend sync settle');
});

// 3. Rush-Hour KOT Partial Decrement Across Add-on KOTs (Runtime Verification)
test('SYNC-01: modifyQty partial decrease decrements add-on KOTs newest-first without inflating sibling items', () => {
    const lsStore = {
        billnaw_active_kots: JSON.stringify([
            { kot_id: 'KOT-2', table_id: 'Table 1', status: 'PENDING', items: [{ name: 'Chai', quantity: 1 }, { name: 'Tea', quantity: 1 }] },
            { kot_id: 'KOT-1', table_id: 'Table 1', status: 'PREPARING', items: [{ name: 'Chai', quantity: 2 }, { name: 'Tea', quantity: 2 }] }
        ])
    };
    const sandbox = {
        window: {},
        document: { getElementById: () => null },
        localStorage: {
            getItem: (k) => lsStore[k] ?? null,
            setItem: (k, v) => { lsStore[k] = String(v); }
        },
        CustomEvent: function(t, o) { this.type = t; this.detail = o && o.detail; },
        activeTable: 1,
        tablesInfo: {
            1: {
                status: 'occupied',
                items: [
                    { id: 'c1', name: 'Chai', qty: 3, price: 20, qtyKotPrinted: 3 },
                    { id: 't1', name: 'Tea', qty: 3, price: 15, qtyKotPrinted: 3 }
                ],
                kotPrintedMap: { c1: 3, Chai: 3, t1: 3, Tea: 3 }
            }
        },
        menuItems: [],
        getTableName: (n) => `Table ${n}`,
        debouncedPersistTables: () => {},
        syncTableUI: () => {},
        updateCartUI: () => {},
        syncMenuUIQuantities: () => {},
        showToast: () => {},
        console
    };
    sandbox.window.dispatchEvent = () => {};
    vm.runInNewContext(
        posJs.slice(posJs.indexOf('function modifyQty'), posJs.indexOf('function clearTable')),
        sandbox
    );
    sandbox.modifyQty('c1', -1); // Chai goes 3 -> 2; total Chai across KOTs must become 2 (not 4), Tea stays 3
    const updatedKots = JSON.parse(lsStore.billnaw_active_kots);
    const totalChai = updatedKots.reduce((s, k) => {
        const it = (k.items || []).find(i => i.name === 'Chai');
        return s + (it ? it.quantity : 0);
    }, 0);
    const totalTea = updatedKots.reduce((s, k) => {
        const it = (k.items || []).find(i => i.name === 'Tea');
        return s + (it ? it.quantity : 0);
    }, 0);
    assert.strictEqual(totalChai, 2, 'Total Chai qty across all active KOTs must drop from 3 to 2 (newest KOT-2 trimmed first)');
    assert.strictEqual(totalTea, 3, 'Untouched sibling item Tea must stay 1 + 2 = 3 across KOTs');
});

// 4. Rush-Hour Order LWW, ISO Timestamp Parsing, Void Tombstone, & Fail-Closed RBAC
test('SYNC-02: confirmCheckout stamps monotonic epoch-ms order ID and resolved deviceId', () => {
    const fnMatch = posJs.match(/async function confirmCheckout[\s\S]*?const newOrder = \{[\s\S]*?\};/);
    assert.ok(fnMatch, 'newOrder object literal in confirmCheckout must exist');
    assert.ok(fnMatch[0].includes('deviceId'), 'newOrder must stamp deviceId');
    assert.ok(fnMatch[0].includes('generatedOrderId') && posJs.includes('_lastGeneratedOrderId'), 'confirmCheckout must use monotonic epoch-ms order ID');
    assert.ok(posJs.includes('getOrCreateDeviceId'), 'confirmCheckout must resolve deviceId via getOrCreateDeviceId');
});

test('SYNC-03: core.js LWW accepts ISO-8601 & numeric updatedAt, honors editVersion over clock skew, and blocks stale un-voiding', () => {
    const fnStart = coreJs.indexOf('function isOrderVoided(o)');
    const fnEnd = coreJs.indexOf('function sanitizeStaffRecordForCloud');
    const sandbox = { Number, String, Boolean, Date };
    vm.runInNewContext(coreJs.slice(fnStart, fnEnd), sandbox);

    // ISO-8601 cloud timestamp vs older numeric epoch ms
    const olderLocal = { id: 1001, updatedAt: 1700000000000, editVersion: 1, status: 'PAID' };
    const newerIsoCloud = { id: 1001, updatedAt: new Date(1700000005000).toISOString(), editVersion: 1, status: 'PAID' };
    assert.strictEqual(sandbox._shouldAcceptIncomingOrder(olderLocal, newerIsoCloud), true, 'ISO-8601 cloud update must beat older epoch-ms order (no NaN)');

    // editVersion must beat lower editVersion even with skewed timestamp
    const higherVerOlderClock = { id: 1002, updatedAt: 1700000001000, editVersion: 2, status: 'PAID' };
    const lowerVerSkewedClock = { id: 1002, updatedAt: 1700009999000, editVersion: 1, status: 'PAID' };
    assert.strictEqual(sandbox._shouldAcceptIncomingOrder(higherVerOlderClock, lowerVerSkewedClock), false, 'Lower editVersion must NOT overwrite higher editVersion');
    assert.strictEqual(sandbox._shouldAcceptIncomingOrder(lowerVerSkewedClock, higherVerOlderClock), true, 'Higher editVersion must beat lower editVersion');

    // Voided order must never be un-voided by stale PAID payload
    const voidedOrder = { id: 1003, status: 'VOID', void_audit: { void_reason: 'Cancelled', voided_by_staff_id: '1', voided_at: '2026-01-01T00:00:00Z' }, updatedAt: 1700000000000 };
    const stalePaid = { id: 1003, status: 'PAID', editVersion: 99, updatedAt: 1900000000000 };
    assert.strictEqual(sandbox._shouldAcceptIncomingOrder(voidedOrder, stalePaid), false, 'VOID bill must never resurrect as PAID');
    assert.strictEqual(sandbox._shouldAcceptIncomingOrder(stalePaid, voidedOrder), true, 'VOID update must override active PAID bill');
});

test('SEC-01: voidTransaction & saveEditedOrder fail closed without supervisor auth & preserve VOID tombstone in orderHistory', async () => {
    const lsStore = {};
    const persisted = [];
    const elements = {
        editOrderModal: { style: { display: 'none' } },
        editOrderId: { value: '5001' },
        editOrderType: { value: 'Dine-In' },
        editSelectedPaymentMode: { value: 'Cash' },
        editCustomerName: { value: 'Test' },
        editBillerName: { value: 'Cashier' }
    };
    let staff = { id: 2, name: 'Cashier 1', role: 'Cashier' };
    const sandbox = {
        window: {},
        document: { getElementById: (id) => elements[id] || null },
        localStorage: {
            getItem: (k) => lsStore[k] ?? null,
            setItem: (k, v) => { lsStore[k] = String(v); }
        },
        get currentStaff() { return staff; },
        get orderHistory() { return sandbox._oh; },
        set orderHistory(v) { sandbox._oh = v; },
        _oh: [{ id: 5001, billNo: 101, amount: 250, status: 'PAID', paymentMode: 'Cash', filterDate: '2026-11-25' }],
        getOrderFilterDate: (o) => o.filterDate,
        getLocalISODate: () => '2026-11-25',
        getActiveStoreIdentifier: () => 'SHOP_A',
        normalizeRole: (r) => r,
        canAccessStoreData: () => true,
        saveToLocal: () => {},
        persistHistoryFirebase: (o) => persisted.push(JSON.parse(JSON.stringify(o))),
        persistAllToFirestore: () => {},
        renderDashboardAnalytics: () => {},
        closeTransactionActionSheet: () => {},
        updateAllUI: () => {},
        showToast: () => {},
        confirm: () => true,
        Date, Number, String, Boolean, Array, Set, JSON, Math, Object
    };
    sandbox.window = sandbox;
    const summarySlice = dashboardJs.slice(
        dashboardJs.indexOf('let _dailySummaryCacheMem = null;'),
        dashboardJs.indexOf('async function renderDashboardAnalytics()')
    );
    const editAndVoidSlice = dashboardJs.slice(
        dashboardJs.indexOf('function _hasSupervisorAccess()'),
        dashboardJs.indexOf('// --- ACTION DROPDOWN')
    );
    vm.runInNewContext(summarySlice + '\n' + editAndVoidSlice, sandbox);

    // 1. Cashier cannot invoke saveEditedOrder or voidTransaction(5001, true)
    sandbox.saveEditedOrder();
    assert.strictEqual(sandbox._oh[0].editVersion || 0, 0, 'Cashier must not mutate settled order via saveEditedOrder');
    await sandbox.voidTransaction(5001, true);
    assert.strictEqual(sandbox._oh[0].status, 'PAID', 'Cashier passing bypass arg must NOT void bill when requestManagerOverride absent');

    // 2. Manager voids bill -> stays in orderHistory as VOID tombstone matching firestore.rules, excluded from getFastDailySummary
    staff = { id: 9, name: 'Manager Ana', role: 'Manager' };
    await sandbox.voidTransaction(5001);
    assert.strictEqual(sandbox._oh.length, 1, 'Voided bill tombstone must remain in orderHistory for cloud sync propagation');
    assert.strictEqual(sandbox._oh[0].status, 'VOID', 'Order status must be VOID');
    assert.ok(sandbox._oh[0].void_audit && sandbox._oh[0].void_audit.void_reason && sandbox._oh[0].void_audit.voided_by_staff_id, 'void_audit must satisfy firestore.rules schema');
    assert.strictEqual(sandbox._oh[0].isVoided, undefined, 'Must not attach disallowed isVoided key violating firestore.rules');
    assert.strictEqual(persisted.length, 1, 'persistHistoryFirebase must receive the VOID record');
    assert.strictEqual(sandbox.getFastDailySummary('2026-11-25').totalSales, 0, 'Voided bill must be excluded from daily summary');

    // 2b. Server 403 rejection rolls back VOID state honestly (zero split-brain)
    sandbox._oh.push({ id: 5004, billNo: 104, amount: 180, status: 'PAID', paymentMode: 'Cash', filterDate: '2026-11-25' });
    sandbox.persistHistoryFirebase = async () => { sandbox.window._lastBackendSyncStatus = 403; return false; };
    await sandbox.voidTransaction(5004);
    assert.strictEqual(sandbox._oh[1].status, 'PAID', 'Server 403 rejection must roll back local VOID mutation cleanly');
    assert.strictEqual(sandbox.getFastDailySummary('2026-11-25').totalSales, 180, 'Daily summary must restore bill total on 403 rollback');
    sandbox.persistHistoryFirebase = (o) => persisted.push(JSON.parse(JSON.stringify(o)));

    // 3. Store switch resets cached summary cleanly
    sandbox._oh.push({ id: 5002, billNo: 102, amount: 400, status: 'PAID', paymentMode: 'Cash', filterDate: '2026-11-25' });
    sandbox.syncDailyReportSummaryCache();
    assert.strictEqual(sandbox.getFastDailySummary('2026-11-25').totalSales, 580);
    sandbox.getActiveStoreIdentifier = () => 'SHOP_B';
    sandbox._oh = [];
    assert.strictEqual(sandbox.getFastDailySummary('2026-11-25').totalSales, 0, 'Store B must NOT read Store A daily summary cache');
    sandbox.getActiveStoreIdentifier = () => '';
    assert.strictEqual(sandbox.getFastDailySummary('2026-11-25').totalSales, 0, 'Empty store identifier must NOT read Store B summary cache');

    // 4. Locked terminal blocks _hasSupervisorAccess & voidTransaction
    sandbox.getActiveStoreIdentifier = () => 'SHOP_A';
    sandbox._oh = [{ id: 5003, billNo: 103, amount: 300, status: 'PAID', paymentMode: 'Cash', filterDate: '2026-11-25' }];
    sandbox.window.isTerminalLocked = true;
    assert.strictEqual(sandbox._hasSupervisorAccess(), false, 'Locked terminal must fail closed on _hasSupervisorAccess');
    await sandbox.voidTransaction(5003);
    assert.strictEqual(sandbox._oh[0].status, 'PAID', 'Locked terminal must NOT allow voidTransaction even with Admin staff loaded');
    sandbox.window.isTerminalLocked = false;
});

test('SEC-02: server sync-service enforces cold-container history root read, void updateMask, and blocks delegated Cashier VOID/edit bypass', async () => {
    const syncSvc = fs.readFileSync(path.join(ROOT, 'server/sync-service.js'), 'utf8');
    const serverJsSrc = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
    const apiJsSrc = fs.readFileSync(path.join(ROOT, 'netlify/functions/api.js'), 'utf8');
    assert.ok(syncSvc.includes('needsHistoryMerge') && syncSvc.includes('|| needsHistoryMerge'), 'needsRootRead must include history payloads on cold containers');
    assert.ok(syncSvc.includes('unauthorizedOrderMutationAttempted') && syncSvc.includes('status: 403'), 'sync-service must return 403 on unauthorized bill edit or VOID attempt');
    assert.ok(syncSvc.includes('updateMask.fieldPaths='), 'VOID invoice archive PATCH must use updateMask.fieldPaths to preserve existing amount/items');
    assert.ok(syncSvc.includes('currentDocument.exists=false') && syncSvc.includes('allowPersistIncomingHistory'), 'Cold-container Cashier archive must guard existing invoices and cache');
    assert.ok(coreJs.includes('isOrderVoided(newOrder) && typeof dispatchBackendStoreSync') && coreJs.includes('if (syncOk !== true)'), 'persistHistoryFirebase must require strict syncOk === true backend clearance before Firestore/mesh VOID propagation');
    assert.ok(!apiJsSrc.includes("callerRoleNorm === 'manager'") && apiJsSrc.includes('supervisorEditRbac') && apiJsSrc.includes('allowVoidAndEdit'), 'api.js must enforce verifyEndpointAccess without token-role bypass');
    assert.ok(!serverJsSrc.includes("callerRoleNorm === 'manager'") && serverJsSrc.includes('settle_bills') && serverJsSrc.includes('supervisorEditRbac') && serverJsSrc.includes('allowVoidAndEdit'), 'server.js must enforce settle_bills and verifyEndpointAccess without token-role bypass');
});

// 5. Low-Network Polling Backoff, Exponential Queue Retry & flushPendingBackendSyncs
test('NET-01: startBackgroundSync throttles polling to >=15000ms when Firestore listeners are active & queue empty', () => {
    const bgSyncMatch = coreJs.match(/const SYNC_ACTIVE_INTERVAL[\s\S]*?function stopBackgroundSync/);
    assert.ok(bgSyncMatch, '_getBackgroundSyncInterval & startBackgroundSync must exist');
    assert.ok(bgSyncMatch[0].includes('firestoreInvoicesUnsubscribe') && bgSyncMatch[0].includes('SYNC_REALTIME_FALLBACK_INTERVAL'), 'Background sync interval helper must throttle polling when realtime listeners are active');
    assert.ok(bgSyncMatch[0].includes('document.hidden'), 'Background sync must pause while tab is hidden');
    const fnMatch = bgSyncMatch[0].match(/const SYNC_ACTIVE_INTERVAL[\s\S]*?function _getBackgroundSyncInterval\(\)\s*\{[\s\S]*?\}/);
    assert.ok(fnMatch, '_getBackgroundSyncInterval must be extractable');
    const sandbox = {
        firestoreInvoicesUnsubscribe: () => {},
        firestoreTablesUnsubscribe: null,
        firestoreUnsubscribe: null,
        readOfflineSyncQueueMap: () => ({}),
        localStorage: { getItem: () => null },
        Object, Array, JSON, Boolean
    };
    vm.runInNewContext(fnMatch[0], sandbox);
    assert.ok(sandbox._getBackgroundSyncInterval() >= 15000, 'Interval with active listener and empty queue must be >= 15000ms');
});

test('NET-02: flushPendingBackendSyncs bypasses retry backoff while periodic flush respects exponential backoff & single-flight lock', async () => {
    let syncCalls = 0;
    const lsStore = {
        billnaw_store_code: 'SHOP_NET',
        billnaw_offline_sync_queue: JSON.stringify({ SHOP_NET: { storeCode: 'SHOP_NET', tables: { 1: { status: 'occupied' } } } })
    };
    let shouldFail = true;
    const sandbox = {
        window: {},
        localStorage: {
            getItem: (k) => lsStore[k] ?? null,
            setItem: (k, v) => { lsStore[k] = String(v); },
            removeItem: (k) => { delete lsStore[k]; }
        },
        sessionStorage: { getItem: () => null, removeItem: () => {} },
        pendingBackendSyncByStore: {},
        backendSyncTimers: {},
        shopProfile: { storeCode: 'SHOP_NET' },
        canAccessStoreData: () => true,
        getActiveStoreIdentifier: () => 'SHOP_NET',
        readOfflineSyncQueueMap: () => JSON.parse(lsStore.billnaw_offline_sync_queue || '{}'),
        dispatchBackendStoreSync: async () => { syncCalls++; return !shouldFail; },
        setCloudSyncStatus: () => {},
        Date, Math, Object, Array, String, Number, Boolean, Promise, JSON, console
    };
    sandbox.window.addEventListener = () => {};
    const slice = coreJs.slice(
        coreJs.indexOf('async function flushPendingBackendSyncs()'),
        coreJs.indexOf('// Proactively reconcile and sync forward')
    );
    vm.runInNewContext(slice, sandbox);

    // First auto flush fails -> sets backoff window
    await sandbox.flushOfflineSyncQueue(false);
    assert.strictEqual(syncCalls, 1);
    // Second immediate auto flush must be skipped due to exponential backoff
    await sandbox.flushOfflineSyncQueue(false);
    assert.strictEqual(syncCalls, 1, 'Periodic flush within backoff window must be skipped');

    // Explicit flushPendingBackendSyncs (logout / upgrade) MUST bypass backoff (forceImmediate=true)
    shouldFail = false;
    await sandbox.flushPendingBackendSyncs();
    assert.strictEqual(syncCalls, 2, 'flushPendingBackendSyncs must force immediate flush even during backoff');
});

// 6. Low-RAM Mobile CSS Backdrop & Reduced Motion
test('PERF-02: css/responsive.css disables heavy backdrop-filter blur on <=640px mobile overlays and respects prefers-reduced-motion', () => {
    const mobileBlock = responsiveCss.slice(responsiveCss.indexOf('@media screen and (max-width: 640px)'));
    const checkoutRule = mobileBlock.match(/#checkoutModal\s*\{[\s\S]*?\}/);
    const drawerRule = mobileBlock.match(/\.drawer-overlay\s*\{[^}]*\}/);
    assert.ok(drawerRule && !/backdrop-filter:\s*blur/i.test(drawerRule[0]), 'Mobile .drawer-overlay must not use expensive blur()');
    assert.ok(checkoutRule && !/backdrop-filter:\s*blur/i.test(checkoutRule[0]), 'Mobile #checkoutModal must not use expensive blur()');
    assert.ok(responsiveCss.includes('#checkoutModal'), 'css/responsive.css must disable backdrop-filter on #checkoutModal');
    assert.ok(responsiveCss.includes('prefers-reduced-motion'), 'css/responsive.css must support prefers-reduced-motion for low-end devices');
});

Promise.all(asyncQueue).then(() => {
    console.log(`\nSummary: ${passed} passed, ${failed} failed`);
    process.exit(failed > 0 ? 1 : 0);
});
