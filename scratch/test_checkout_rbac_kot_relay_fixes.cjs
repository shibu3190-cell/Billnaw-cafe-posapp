#!/usr/bin/env node
/**
 * scratch/test_checkout_rbac_kot_relay_fixes.cjs
 * Regression suite for:
 *  1. Checkout print 6s failsafe timeout, stuck "Generating Receipt..." button recovery,
 *     printerSelectModal backdrop resolution, BLE disconnected fast-fail, and idempotent stockDeltas
 *  2. Floor Server "Ready for Billing" vs "CHECKOUT" after update/reload/re-login,
 *     expanded Floor Server role normalization, and server table-reset RBAC guard
 *  3. Floor Server direct 1-tap KOT + comment preservation + Cashier/Admin/Master-Hub priority routing +
 *     top-right red cross (.kot-close-btn) + fail-loud sanitized print_queue enqueue + tab-hidden HTML guard
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { pathToFileURL } = require('url');

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log(`  ✅ PASS: ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ❌ FAIL: ${name}\n     ${err && err.stack ? err.stack : err}`);
    failed++;
  }
}

(async function runSuite() {
  console.log('\n====================================================================');
  console.log('🧪 SUITE: CHECKOUT TIMEOUT + FLOOR SERVER RBAC + KOT RELAY REDESIGN');
  console.log('====================================================================\n');

  const indexHtml = read('index.html');
  const posJs = read('js/pos.js');
  const coreJs = read('js/core.js');
  const staffJs = read('js/staff.js');
  const shopAuthJs = read('js/shop-auth.js');
  const cloudSyncJs = read('js/cloud-sync.js');
  const appJs = read('app.js');
  const serverJs = read('server.js');
  const modalsCss = read('css/modals.css');

  // -------------------------------------------------------------------------
  // 1. UI Invariants & Top-Right Red Cross on KOT Modals
  // -------------------------------------------------------------------------
  await test('INV-KOT-01: index.html preserves exact 26 .modal-close-btn SVGs and adds collision-free red .kot-close-btn on #kotModal & #kotRelayFallbackModal', () => {
    const closeBtnMatches = indexHtml.match(/<button\b[^>]*class=["'][^"']*modal-close-btn[^"']*["'][^>]*><svg[^>]*>.*?<\/svg><\/button>/g) || [];
    assert.strictEqual(closeBtnMatches.length, 26, `Expected exactly 26 modal-close-btn SVGs, got ${closeBtnMatches.length}`);
    const kotCloseMatches = indexHtml.match(/class="kot-close-btn"/g) || [];
    assert.strictEqual(kotCloseMatches.length, 2, 'Both #kotModal and #kotRelayFallbackModal must have top-right .kot-close-btn');
    assert.ok(indexHtml.includes('id="kotPrintRouteBadge"'), '#kotModal must display live printer route badge');
    assert.ok(indexHtml.includes('id="kotRelayPreviewBox"'), '#kotRelayFallbackModal must show table/items/comment preview');
    assert.ok(appJs.includes('.kot-close-btn'), 'app.js dismissTopModal() must wire .kot-close-btn');
    assert.ok(modalsCss.includes('.kot-close-btn') && modalsCss.includes('#DC2626'), 'css/modals.css must style red cross .kot-close-btn');
  });

  // -------------------------------------------------------------------------
  // 2. BUG-1: Checkout Stuck Button, Printer Timeouts & Idempotent stockDeltas
  // -------------------------------------------------------------------------
  await test('BUG1-01: Checkout button resets cleanly on open/finally/external-return, printerSelectModal resolves on backdrop close, and BLE fast-fails when disconnected', async () => {
    assert.ok(posJs.includes('function _resetCheckoutPayButton('), 'js/pos.js must define _resetCheckoutPayButton');
    assert.ok(posJs.includes("await _withPrintTimeout(sendEscPosToPrinter(newOrder), 6000, 'Receipt print')"), 'confirmCheckout must bound sendEscPosToPrinter with 6s timeout');
    assert.ok(posJs.includes('orderId: String(newOrder.id)'), 'stockDeltas must include orderId for idempotent retries');
    assert.ok(coreJs.includes("if (modalId === 'printerSelectModal' && typeof closePrinterSelectModal === 'function')"), 'closeModal must resolve printerSelectModal callback on backdrop tap');
    assert.ok(coreJs.includes('window._resetCheckoutPayButton()'), 'recoverUiAfterExternalReturn must restore checkout pay button');
    assert.ok(coreJs.includes('req.onblocked ='), 'idb.init must handle onblocked and timeout');

    const bridgeMod = await import(pathToFileURL(path.join(ROOT, 'src', 'core', 'platform-bridge.js')).href);
    const { writeBleEscPosChunks } = bridgeMod;
    let fastFailed = false;
    try {
      await writeBleEscPosChunks(
        { service: { device: { gatt: { connected: false } } }, writeValue: async () => {} },
        new Uint8Array([0x1B, 0x40])
      );
    } catch (err) {
      fastFailed = /disconnected/i.test(err.message);
    }
    assert.strictEqual(fastFailed, true, 'writeBleEscPosChunks must fast-fail when GATT is disconnected');
  });

  await test('BUG1-02: syncStoreToFirestoreREST deduplicates retried stockDeltas, survives 409 CAS retry without deleting levels, and ignores oversized/invalid orderId', async () => {
    const { syncStoreToFirestoreREST } = require(path.join(ROOT, 'server', 'sync-service.js'));
    const docs = new Map();
    let inject409Once = false;
    let emptyLevelsMaskSeen = false;
    const origFetch = global.fetch;
    global.fetch = async (url, opts = {}) => {
      const method = (opts.method || 'GET').toUpperCase();
      const key = String(url).split('?')[0];
      if (method === 'GET') {
        if (docs.has(key)) {
          return { ok: true, status: 200, text: async () => JSON.stringify(docs.get(key)), json: async () => docs.get(key) };
        }
        return { ok: false, status: 404, text: async () => '{"error":{"code":404}}', json: async () => ({ error: { code: 404 } }) };
      }
      if (inject409Once && key.includes('/inventory_stock/levels')) {
        inject409Once = false;
        // Simulate concurrent terminal writing 18 while our attempt 0 was in flight
        const prev = docs.get(key) || { fields: {} };
        docs.set(key, {
          name: key,
          fields: {
            ...(prev.fields || {}),
            levels: { mapValue: { fields: { '501': { integerValue: '18' } } } },
            appliedOrderIds: { arrayValue: { values: [{ stringValue: 'ORD-CONCURRENT:501' }] } }
          },
          updateTime: new Date(Date.now() + 5000).toISOString()
        });
        return { ok: false, status: 409, text: async () => '{"error":{"code":409}}', json: async () => ({ error: { code: 409 } }) };
      }
      const parsed = opts.body ? JSON.parse(opts.body) : { fields: {} };
      if (key.includes('/inventory_stock/levels') && String(url).includes('updateMask.fieldPaths=levels.') && Object.keys(parsed.fields?.levels?.mapValue?.fields || {}).length === 0) {
        emptyLevelsMaskSeen = true;
      }
      const existing = docs.get(key) || { fields: {} };
      docs.set(key, { name: key, fields: { ...(existing.fields || {}), ...(parsed.fields || {}) }, updateTime: new Date().toISOString() });
      return { ok: true, status: 200, text: async () => JSON.stringify(docs.get(key)), json: async () => docs.get(key) };
    };
    try {
      const storeCode = 'SHOP_IDEMP_' + Date.now();
      await syncStoreToFirestoreREST(storeCode, {
        menu: [{ id: '501', name: 'Latte', price: 120, trackStock: true, stockQty: 20, stock: 20 }],
        menuVersion: 2
      });
      // First checkout hits 409 CAS collision (cloud moved 20 -> 18) and MUST retry cleanly to 15 (18 - 3)!
      inject409Once = true;
      await syncStoreToFirestoreREST(storeCode, {
        stockDeltas: { '501': { delta: -3, fallbackQty: 17, orderId: 'ORD-IDEMP-1' } }
      });
      assert.strictEqual(emptyLevelsMaskSeen, false, 'CAS retry must NEVER send empty levels:{} with levels.<id> mask');
      const stockKey = Array.from(docs.keys()).find(k => k.includes('/inventory_stock/levels'));
      assert.ok(stockKey, 'inventory_stock/levels doc must be written');
      const getQty = () => Number(docs.get(stockKey).fields.levels?.mapValue?.fields?.['501']?.integerValue ?? docs.get(stockKey).fields.levels?.mapValue?.fields?.['501']?.doubleValue);
      assert.strictEqual(getQty(), 15, `CAS retry after concurrent 20->18 must yield 15 (18 - 3), got ${getQty()}`);

      // Replaying exact same orderId MUST be deduplicated (stays 15, zero double-deduction!)
      await syncStoreToFirestoreREST(storeCode, {
        stockDeltas: { '501': { delta: -3, fallbackQty: 17, orderId: 'ORD-IDEMP-1' } }
      });
      assert.strictEqual(getQty(), 15, `Replayed orderId must NOT double-deduct stock (expected 15, got ${getQty()})`);
    } finally {
      global.fetch = origFetch;
    }
  });

  // -------------------------------------------------------------------------
  // 3. BUG-2: Floor Server "Ready for Billing" After Update/Re-Login & RBAC
  // -------------------------------------------------------------------------
  await test('BUG2-01: Floor Server aliases normalize cleanly across frontend/backend, handleReadyForBilling is top-level, and update/re-login never leaves CHECKOUT', async () => {
    const rbacMod = await import(pathToFileURL(path.join(ROOT, 'src', 'core', 'rbac.js')).href);
    const authMod = await import(pathToFileURL(path.join(ROOT, 'server', 'auth-service.js')).href);
    const variants = ['Floor Server', 'floor-server', 'Floor Staff', 'Steward', 'Runner', 'Staff', 'Waitstaff', 'Server', 'Waiter'];
    for (const v of variants) {
      assert.strictEqual(rbacMod.normalizeRole(v), 'Floor Server', `rbac.normalizeRole('${v}') must return 'Floor Server'`);
      assert.strictEqual(authMod.normalizeBackendRole(v), 'Floor Server', `auth.normalizeBackendRole('${v}') must return 'Floor Server'`);
    }
    assert.ok(coreJs.includes('const handleReadyForBilling = () => {'), 'handleReadyForBilling must be defined unconditionally at top-level');
    assert.ok(coreJs.includes('const onlyDefaultAdminSeeded ='), 'initStaffSystem must preserve saved Floor Server on offline update instead of escalating to default Admin');
    assert.ok(coreJs.includes('if (typeof applyStationProfileRestrictions === \'function\') applyStationProfileRestrictions();'), 'initStaffSystem & handleRemoteFirestoreUpdate must always apply station profile');
    assert.ok(cloudSyncJs.includes('window.applyStationProfileRestrictions()'), 'hideCloudSyncOverlay must re-apply station profile');
    assert.ok(shopAuthJs.includes("localStorage.removeItem('billnaw_staff_access_cache')") && shopAuthJs.includes("localStorage.removeItem('billnaw_station_profile')"), 'shop re-login must clear stale staff access cache and station profile');
    assert.ok(serverJs.includes('canSettleBills: Boolean(settleBillsRbac.allowed)'), 'server.js must pass authoritative canSettleBills into syncStoreToFirestoreREST');
    // Empirical authoritative server-side mergeTableEntry guard: crafted Floor Server reset omitting kotPrintedMap MUST NOT wipe KOT-active table
    const { mergeTableEntry } = require(path.join(ROOT, 'server', 'sync-service.js'));
    const kotActiveTable = {
      status: 'kot', occupied: true, updatedAt: Date.now() - 5000,
      kotPrintedMap: { '10': 2 },
      items: [{ id: '10', name: 'Paneer', qty: 2, qtyKotPrinted: 2, price: 220 }]
    };
    const spoofedEmptyReset = { status: 'empty', occupied: false, items: [], updatedAt: Date.now() + 60000 };
    const afterFloorSpoof = mergeTableEntry(kotActiveTable, spoofedEmptyReset, { canSettleBills: false });
    assert.strictEqual(afterFloorSpoof.items.length, 1, 'Floor Server spoofed empty reset MUST NOT wipe server-side KOT-active table');
    assert.strictEqual(afterFloorSpoof.status, 'kot');
    // Pre-KOT draft undo by Floor Server IS permitted cleanly
    const preKotDraft = { status: 'saved', occupied: true, updatedAt: Date.now() - 5000, kotPrintedMap: {}, items: [{ id: '10', name: 'Paneer', qty: 1, qtyKotPrinted: 0, price: 220 }] };
    const afterDraftUndo = mergeTableEntry(preKotDraft, spoofedEmptyReset, { canSettleBills: false });
    assert.strictEqual(afterDraftUndo.items.length, 0, 'Floor Server pre-KOT draft mis-tap undo must succeed');
    // Cashier (canSettleBills: true) settling/clearing KOT-active table succeeds
    const afterCashierSettle = mergeTableEntry(kotActiveTable, spoofedEmptyReset, { canSettleBills: true });
    assert.strictEqual(afterCashierSettle.items.length, 0, 'Cashier settle_bills must cleanly clear KOT-active table');
  });

  // -------------------------------------------------------------------------
  // 4. BUG-3 & Feature Redesign: KOT Comment + Smart Cashier/Admin Relay
  // -------------------------------------------------------------------------
  await test('BUG3-01: enqueueCloudKotPrintJob fails loud without Firestore, preserves KOT metadata & comments, strips base64 images/prices, and blocks billing keys', async () => {
    const bridgeMod = await import(pathToFileURL(path.join(ROOT, 'src', 'core', 'platform-bridge.js')).href);
    const { enqueueCloudKotPrintJob, ThermalPrinterBridge } = bridgeMod;

    // 1. Fail loud when no Firestore handle is available
    let threwMissingDb = false;
    try {
      await enqueueCloudKotPrintJob({ jobType: 'KOT', tableNo: 'T2', items: [{ name: 'Chai', qty: 1 }] }, { shopId: 'SHOP_T1' });
    } catch (err) {
      threwMissingDb = /not initialized|unavailable/i.test(err.message);
    }
    assert.strictEqual(threwMissingDb, true, 'enqueueCloudKotPrintJob must throw when Firestore write handle is missing (no silent fake success)');

    // 2. Preserves KOT metadata + comments, strips base64 image & price fields
    let capturedDoc = null;
    await enqueueCloudKotPrintJob({
      jobType: 'KOT',
      kotId: 'KOT-42-ABCD',
      kotNo: 42,
      kotDisplayNo: 'KOT #42',
      isAddon: true,
      kotHeader: 'ADD-ON / RUNNING ORDER - TABLE T5 (KOT #42)',
      tableNo: 'T5',
      billerName: 'Ravi',
      billerRole: 'Floor Server',
      targetDeviceId: 'dev_cashier_1',
      targetRoleLabel: 'Cashier Printer',
      notes: 'Less Spicy, No Onion',
      items: [
        { id: '10', name: 'Paneer Tikka', qty: 2, price: 280, rate: 280, gstRate: 5, image: 'data:image/png;base64,AAAA', notes: 'Extra char\nFAKE LINE' }
      ]
    }, {
      shopId: 'SHOP_T1',
      setDoc: async (doc) => { capturedDoc = doc; }
    });
    assert.ok(capturedDoc, 'jobDoc must be written');
    assert.strictEqual(capturedDoc.kotNo, 42);
    assert.strictEqual(capturedDoc.kotDisplayNo, 'KOT #42');
    assert.strictEqual(capturedDoc.isAddon, true);
    assert.strictEqual(capturedDoc.targetDeviceId, 'dev_cashier_1');
    assert.strictEqual(capturedDoc.notes, 'Less Spicy, No Onion');
    assert.strictEqual(capturedDoc.special_instructions, 'Less Spicy, No Onion');
    assert.strictEqual(capturedDoc.items[0].image, undefined, 'Base64 dish image must be stripped from print_queue');
    assert.strictEqual(capturedDoc.items[0].price, undefined, 'Item price must be stripped from print_queue');
    assert.strictEqual(capturedDoc.items[0].notes, 'Extra char FAKE LINE', 'Newline injection in item.notes must be flattened');

    // 3. ESC/POS slip from relayed doc retains KOT #42, ADD-ON header, and NOTE
    const escText = Buffer.from(ThermalPrinterBridge.generateEscPosCommands(capturedDoc, '58mm', { isKot: true })).toString('utf8');
    assert.ok(escText.includes('ADD-ON KOT'), 'Relayed ESC/POS slip must retain ADD-ON header');
    assert.ok(escText.includes('KOT #42'), 'Relayed ESC/POS slip must retain KOT #42 number');
    assert.ok(escText.includes('NOTE: Less Spicy'), 'Relayed ESC/POS slip must print kitchen comment');
    assert.ok(!escText.includes('Extra char\nFAKE LINE'), 'Item note must not inject raw newline');

    // 4. Rejects upiId / qrPayload billing keys
    let blockedUpi = false;
    try {
      await enqueueCloudKotPrintJob({ jobType: 'KOT', tableNo: 'T1', upiId: 'shop@upi', items: [{ name: 'Tea', qty: 1 }] }, { shopId: 'SHOP_T1', setDoc: async () => {} });
    } catch (err) {
      blockedUpi = /Security Violation/i.test(err.message);
    }
    assert.strictEqual(blockedUpi, true, 'upiId must be blocked from print_queue');

    // 5. completePrintJob lease fencing blocks stale Hub A from overwriting Hub B on BOTH success=true and success=false even when attempts is passed
    const { completePrintJob } = bridgeMod;
    let updateCalled = false;
    const mockGetDoc = async () => ({ exists: true, data: () => ({ status: 'processing', leasedBy: 'HUB_B', attempts: 2 }) });
    const mockUpdateDoc = async () => { updateCalled = true; };
    const staleSuccess = await completePrintJob(null, 'SHOP_T1', 'job_fence_1', true, null, {
      workerDeviceId: 'HUB_A', attempts: 1, getDoc: mockGetDoc, updateDoc: mockUpdateDoc, jobRef: { id: 'job_fence_1' }
    });
    assert.strictEqual(staleSuccess.success, false, 'Stale Hub A must NOT overwrite Hub B with printed');
    assert.strictEqual(updateCalled, false, 'updateDoc must NOT run when lease is owned by Hub B');

    const staleFail = await completePrintJob(null, 'SHOP_T1', 'job_fence_1', false, 'BLE timeout', {
      workerDeviceId: 'HUB_A', attempts: 1, getDoc: mockGetDoc, updateDoc: mockUpdateDoc, jobRef: { id: 'job_fence_1' }
    });
    assert.strictEqual(staleFail.success, false);
    assert.strictEqual(updateCalled, false, 'Stale Hub A failure must NOT reset Hub B lease');
  });

  await test('BUG3-02: resolveBestRemoteKotPrinterTarget prioritizes Master Print Hub > Cashier > Admin, requires AUTHORIZED status, and publishDevicePrinterCapability guards pre-auth skeleton docs', () => {
    assert.ok(posJs.includes("if (devStatus !== 'AUTHORIZED') return;"), 'publishDevicePrinterCapability must NOT write skeleton /devices doc before AUTHORIZED');
    const startIdx = posJs.indexOf('function resolveBestRemoteKotPrinterTarget()');
    const endIdx = posJs.indexOf('window.resolveBestRemoteKotPrinterTarget = resolveBestRemoteKotPrinterTarget;') + 'window.resolveBestRemoteKotPrinterTarget = resolveBestRemoteKotPrinterTarget;'.length;
    assert.ok(startIdx > 0 && endIdx > startIdx, 'resolveBestRemoteKotPrinterTarget must exist in js/pos.js');

    const sandbox = {
      window: {},
      getOrCreateDeviceId: () => 'dev_waiter_self',
      normalizeRole: (r) => {
        const c = String(r || '').toLowerCase();
        if (c.includes('admin')) return 'Admin';
        if (c.includes('cashier')) return 'Cashier';
        return 'Floor Server';
      },
      Date,
      String,
      Array,
      Boolean
    };
    sandbox.window = sandbox;
    vm.runInNewContext(posJs.slice(startIdx, endIdx), sandbox);

    const nowIso = new Date().toISOString();
    // Case 1: Admin + Cashier + Revoked Master Hub + PENDING Hub -> picks AUTHORIZED Cashier only
    sandbox.window.authorizedDevices = [
      { deviceId: 'dev_waiter_self', status: 'AUTHORIZED', printerConnected: true, isPrintHub: true, printerStaffRole: 'Floor Server', printerUpdatedAt: nowIso },
      { deviceId: 'dev_revoked_hub', status: 'REVOKED', printerConnected: true, isPrintHub: true, printerStaffRole: 'Admin', printerUpdatedAt: nowIso },
      { deviceId: 'dev_pending_hub', status: 'PENDING', printerConnected: true, isPrintHub: true, printerStaffRole: 'Cashier', printerUpdatedAt: nowIso },
      { deviceId: 'dev_admin_1', deviceName: 'Admin Tab', status: 'AUTHORIZED', printerConnected: true, isPrintHub: false, printerStaffRole: 'Admin', printerUpdatedAt: nowIso },
      { deviceId: 'dev_cashier_1', deviceName: 'Counter POS', status: 'AUTHORIZED', printerConnected: true, isPrintHub: false, printerStaffRole: 'Cashier', printerUpdatedAt: nowIso }
    ];
    let best = sandbox.resolveBestRemoteKotPrinterTarget();
    assert.strictEqual(best.deviceId, 'dev_cashier_1');
    assert.strictEqual(best.roleLabel, 'Cashier Printer');

    // Case 2: Admin marked Master Print Hub -> beats Cashier
    sandbox.window.authorizedDevices[3].isPrintHub = true;
    best = sandbox.resolveBestRemoteKotPrinterTarget();
    assert.strictEqual(best.deviceId, 'dev_admin_1');
    assert.strictEqual(best.roleLabel, 'Master Print Hub');

    // Case 3: Only Admin connected (not hub) -> picks Admin Printer
    sandbox.window.authorizedDevices[3].isPrintHub = false;
    sandbox.window.authorizedDevices[4].printerConnected = false;
    best = sandbox.resolveBestRemoteKotPrinterTarget();
    assert.strictEqual(best.deviceId, 'dev_admin_1');
    assert.strictEqual(best.roleLabel, 'Admin Printer');

    // Case 4: Zero AUTHORIZED remote printers online (even with PENDING hub) -> returns null (clean KDS-only save)
    sandbox.window.authorizedDevices[3].printerConnected = false;
    best = sandbox.resolveBestRemoteKotPrinterTarget();
    assert.strictEqual(best, null);
  });

  console.log('\n====================================================================');
  console.log(`📊 CHECKOUT / RBAC / KOT RELAY SUITE: ${passed} Passed, ${failed} Failed`);
  console.log('====================================================================\n');
  process.exit(failed > 0 ? 1 : 0);
})();
