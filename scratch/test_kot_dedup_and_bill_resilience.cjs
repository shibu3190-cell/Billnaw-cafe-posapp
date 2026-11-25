// scratch/test_kot_dedup_and_bill_resilience.cjs
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const posJs = fs.readFileSync(path.join(ROOT, 'js/pos.js'), 'utf8');
const coreJs = fs.readFileSync(path.join(ROOT, 'js/core.js'), 'utf8');
const kotUiJs = fs.readFileSync(path.join(ROOT, 'src/features/kot/kot.ui.js'), 'utf8');

let passed = 0;
let failed = 0;
const asyncQueue = [];

function test(name, fn) {
    try {
        const r = fn();
        if (r && typeof r.then === 'function') {
            asyncQueue.push(r.then(
                () => { console.log(`  PASS: ${name}`); passed++; },
                (e) => { console.error(`  FAIL: ${name}\n    ${e.message}`); failed++; }
            ));
        } else {
            console.log(`  PASS: ${name}`);
            passed++;
        }
    } catch (e) {
        console.error(`  FAIL: ${name}\n    ${e.message}`);
        failed++;
    }
}

console.log('=== KOT Dedup & Offline Bill Resilience TDD Suite ===');

// KOT-01: Stale queued print job (>15m) & settled-table job auto-rejected in processCloudKotJob
test('KOT-01: processCloudKotJob rejects stale queued KOT (>15m) and already-settled table KOTs without printing', async () => {
    let dispatched = 0;
    let completedStatus = [];
    const oldCreated = new Date(Date.now() - 25 * 60 * 1000).toISOString();
    const recentCreated = new Date(Date.now() - 2 * 60 * 1000).toISOString();
    const settledAfterJob = Date.now() - 30 * 1000;

    const slice = posJs.slice(
        posJs.indexOf('let _kotQueueUnsubscribe = null;'),
        posJs.indexOf('function startCloudKotQueueConsumer(')
    );
    const sandbox = {
        window: {
            posPrinters: { printer2: { status: 'CONNECTED', characteristic: { writeValue: async () => {} } } },
            ThermalPrinterBridge: {
                claimPrintJob: async (_db, _s, jobId) => ({
                    id: jobId,
                    tableNo: 'Table 2',
                    created_at: jobId === 'JOB_STALE' ? oldCreated : recentCreated,
                    items: [{ name: 'Chai', qty: 1 }]
                }),
                completePrintJob: async (_db, _s, jobId, success, err) => {
                    completedStatus.push({ jobId, success, err });
                    return { success, status: success ? 'printed' : 'failed' };
                },
                dispatchToPrinterSlot: async () => { dispatched++; return { success: true, data: { printed: true } }; },
                generateEscPosCommands: () => new Uint8Array([1, 2])
            }
        },
        localStorage: {
            getItem: (k) => k === 'billnaw_active_kots' ? JSON.stringify([]) : null,
            setItem: () => {}
        },
        tablesInfo: {
            2: { status: 'empty', items: [], clearedAt: settledAfterJob }
        },
        getTableName: (n) => `Table ${n}`,
        getActiveStoreIdentifier: () => 'SHOP_KOT',
        isKitchenPrinterConnected: () => true,
        showToast: () => {},
        Date, Set, Map, JSON, Promise, Number, String, Boolean, Array, Object, Math, setTimeout, clearTimeout, console
    };
    sandbox.window.tablesInfo = sandbox.tablesInfo;
    vm.runInNewContext(slice, sandbox);

    const resStale = await sandbox.processCloudKotJob({ id: 'JOB_STALE', tableNo: 'Table 2', created_at: oldCreated }, 'SHOP_KOT');
    assert.strictEqual(resStale.success, false, 'Stale >15m KOT job must NOT print');
    assert.strictEqual(dispatched, 0, 'Printer must NOT fire for stale KOT');

    const resSettled = await sandbox.processCloudKotJob({ id: 'JOB_SETTLED', tableNo: 'Table 2', created_at: recentCreated }, 'SHOP_KOT');
    assert.strictEqual(resSettled.success, false, 'KOT for already-settled table must NOT auto-print');
    assert.strictEqual(dispatched, 0, 'Printer must NOT fire for already-settled table');
    assert.ok(completedStatus.length >= 1, 'Expired/settled jobs should be marked finished so they do not loop');
});

// KOT-02: handleRemoteFirestoreUpdate merges data.kots per kot_id using LWW & preserves local SERVED/CANCELLED
test('KOT-02: core.js LWW KOT merge prevents stale PENDING remote snapshot from resurrecting SERVED/CANCELLED KOTs', () => {
    assert.ok(coreJs.includes('function _mergeActiveKotsList'), '_mergeActiveKotsList helper must exist in core.js');
    const fnStart = coreJs.indexOf('function _mergeActiveKotsList');
    const fnEnd = coreJs.indexOf('window._mergeActiveKotsList = _mergeActiveKotsList');
    const sandbox = { Date, Map, Array, String, Number, Boolean, Object };
    vm.runInNewContext(coreJs.slice(fnStart, fnEnd), sandbox);

    const localKots = [
        { kot_id: 'KOT-1-DEV1', status: 'SERVED', updated_at: '2026-11-25T12:05:00.000Z', items: [{ name: 'Tea', quantity: 1 }] },
        { kot_id: 'KOT-2-DEV1', status: 'CANCELLED', updated_at: '2026-11-25T12:04:00.000Z', items: [{ name: 'Coffee', quantity: 1 }] }
    ];
    const staleRemoteKots = [
        { kot_id: 'KOT-1-DEV1', status: 'PENDING', updated_at: '2026-11-25T12:01:00.000Z', items: [{ name: 'Tea', quantity: 1 }] },
        { kot_id: 'KOT-2-DEV1', status: 'PENDING', updated_at: '2026-11-25T12:09:00.000Z', items: [{ name: 'Coffee', quantity: 1 }] },
        { kot_id: 'KOT-3-DEV2', status: 'PENDING', updated_at: '2026-11-25T12:06:00.000Z', items: [{ name: 'Samosa', quantity: 2 }] }
    ];
    const merged = sandbox._mergeActiveKotsList(localKots, staleRemoteKots);
    const k1 = merged.find(k => k.kot_id === 'KOT-1-DEV1');
    const k2 = merged.find(k => k.kot_id === 'KOT-2-DEV1');
    const k3 = merged.find(k => k.kot_id === 'KOT-3-DEV2');
    assert.strictEqual(k1.status, 'SERVED', 'Stale remote PENDING must not overwrite local SERVED KOT');
    assert.strictEqual(k2.status, 'CANCELLED', 'Cancelled KOT must stay CANCELLED');
    assert.ok(k3 && k3.status === 'PENDING', 'New peer KOT from DEV2 must still merge cleanly');
});

// KOT-03: Unique kot_id per device, targeted persistKots sync in kot.ui.js, and cancelKotRelayFallback rollback
test('KOT-03: printKitchenTicket uses device-scoped kot_id, gates relay prompt before broadcast, and kot.ui.js calls persistKots', () => {
    assert.ok(posJs.includes('KOT-${kotNo}-') || posJs.includes('const kotId = devTag ? `KOT-${kotNo}-${devTag}`'), 'kotId must include device suffix to prevent cross-device collision while keeping numeric kotNumber');
    assert.ok(posJs.includes('_pendingKotRollbackState') && posJs.includes('deferredDispatch') && posJs.includes('cancelKotRelayFallback'), 'printKitchenTicket must defer KDS/mesh dispatch while relay prompt is open and roll back on cancel');
    assert.ok(!kotUiJs.includes('window.persistAllToFirestore()') && kotUiJs.includes('window.persistKots'), 'kot.ui.js must call targeted persistKots() instead of persistAllToFirestore()');
    assert.ok(coreJs.includes('function persistKots()'), 'core.js must export persistKots() to sync billnaw_active_kots to cloud');
});

// BILL-01: confirmCheckout keeps modal & table intact if pre-save fails, writes local orderHistory synchronously before clearing table
test('BILL-01: confirmCheckout persists newOrder locally BEFORE clearing table & closing modal', () => {
    const checkoutSlice = posJs.slice(
        posJs.indexOf('async function confirmCheckout()'),
        posJs.indexOf('window.confirmCheckout = confirmCheckout;')
    );
    const unshiftIdx = checkoutSlice.indexOf('orderHistory.unshift(newOrder)');
    const hideModalIdx = checkoutSlice.indexOf("cModal.style.display = 'none'");
    const clearTableIdx = checkoutSlice.indexOf("status: 'empty'");
    assert.ok(unshiftIdx > 0 && hideModalIdx > unshiftIdx, 'confirmCheckout must NOT hide #checkoutModal before newOrder is appended to orderHistory');
    assert.ok(clearTableIdx > unshiftIdx, 'Table must NOT be cleared before orderHistory.unshift(newOrder)');
    assert.ok(checkoutSlice.includes('saveToLocal'), 'confirmCheckout must explicitly persist localStorage snapshot before clearing table');
});

// BILL-02: Unsynced offline orders beyond 50-order cap are preserved atomically across concurrent checkouts & update gate
test('BILL-02: core.js flushes billnaw_unsynced_orders atomically per batch without wiping concurrent new orders', async () => {
    const lsStore = {
        billnaw_store_code: 'SHOP_OFF',
        billnaw_unsynced_orders: JSON.stringify([
            { id: 1001, billNo: 101, _storeCode: 'SHOP_OFF' },
            { id: 1002, billNo: 102, _storeCode: 'SHOP_OTHER' }
        ])
    };
    const sandbox = {
        localStorage: {
            getItem: (k) => lsStore[k] ?? null,
            setItem: (k, v) => { lsStore[k] = String(v); },
            removeItem: (k) => { delete lsStore[k]; }
        },
        getActiveStoreIdentifier: () => 'SHOP_OFF',
        isOrderVoided: () => false,
        dispatchBackendStoreSync: async () => {
            // Simulate a concurrent checkout saving order 1003 while batch 1 is in-flight
            sandbox._trackUnsyncedOfflineOrder({ id: 1003, billNo: 103, status: 'PAID' });
            return true;
        },
        JSON, Array, Set, String, Promise
    };
    const trackSlice = coreJs.slice(
        coreJs.indexOf('function _trackUnsyncedOfflineOrder('),
        coreJs.indexOf('async function persistHistoryFirebase(')
    );
    const flushSlice = coreJs.slice(
        coreJs.indexOf('async function _flushUnsyncedOfflineOrders('),
        coreJs.indexOf('async function _executeOfflineSyncQueueFlush(')
    );
    vm.runInNewContext(trackSlice + '\n' + flushSlice, sandbox);
    const ok = await sandbox._flushUnsyncedOfflineOrders('SHOP_OFF');
    assert.strictEqual(ok, true);
    const remaining = JSON.parse(lsStore.billnaw_unsynced_orders || '[]');
    assert.ok(remaining.some(o => o.id === 1002), 'Other store unsynced orders must stay untouched');
    assert.ok(remaining.some(o => o.id === 1003), 'Concurrent checkout 1003 written mid-flush must NOT be overwritten');
    assert.ok(!remaining.some(o => o.id === 1001), 'Synced order 1001 must be removed cleanly');
});

// BILL-03: sendEscPosToPrinter archives failed thermal print and emits failure recovery event
test('BILL-03: sendEscPosToPrinter records failed receipt to pos_failed_print_jobs and dispatches reprint event', () => {
    const escPosSlice = posJs.slice(
        posJs.indexOf('async function sendEscPosToPrinter('),
        posJs.indexOf('window.sendEscPosToPrinter = sendEscPosToPrinter;')
    );
    assert.ok(escPosSlice.includes('pos_failed_print_jobs'), 'Failed direct ESC/POS receipt print must archive to pos_failed_print_jobs');
    assert.ok(escPosSlice.includes('billnaw:receipt-print-failed'), 'Failed print must emit billnaw:receipt-print-failed for UI reprint action');
});

Promise.all(asyncQueue).then(() => {
    console.log(`\nSummary: ${passed} passed, ${failed} failed`);
    process.exit(failed > 0 ? 1 : 0);
});
