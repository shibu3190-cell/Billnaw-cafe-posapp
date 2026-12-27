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

  await test('KOT-SAVE-01: Save button in #kotModal saves items+note with KOT PENDING badge, zero KOT # increment, and Cashier print clears badge cleanly', async () => {
    // 1. UI structure invariants: 2 buttons (Save + Save & Print) + red cross, exact 26 .modal-close-btn SVGs, 0 button emojis
    assert.ok(indexHtml.includes('id="btnKotSaveOnly"') && indexHtml.includes('onclick="saveKotDraftOnly()"'), '#kotModal must have Save button wired to saveKotDraftOnly()');
    assert.ok(indexHtml.includes('id="btnKotPrintSubmit"') && indexHtml.includes('onclick="printKitchenTicket()"'), '#kotModal must have Save & Print button');
    const modalCloseCount = (indexHtml.match(/class="modal-close-btn"/g) || []).length;
    assert.strictEqual(modalCloseCount, 26, `Expected exact 26 .modal-close-btn occurrences, got ${modalCloseCount}`);

    // 2. Runtime sandbox test of saveKotDraftOnly + getTableVisualState + markTableKotItemsPrinted
    const fnVisualStart = posJs.indexOf('function hasUnprintedAddonItems(');
    const fnVisualEnd = posJs.indexOf('window.computeKotDelta = computeKotDelta;') + 'window.computeKotDelta = computeKotDelta;'.length;
    const fnSaveStart = posJs.indexOf('function saveKotDraftOnly()');
    const fnSaveEnd = posJs.indexOf('window.saveKotDraftOnly = saveKotDraftOnly;') + 'window.saveKotDraftOnly = saveKotDraftOnly;'.length;
    assert.ok(fnVisualStart > 0 && fnVisualEnd > fnVisualStart && fnSaveStart > 0 && fnSaveEnd > fnSaveStart);

    let kotNumberCalled = false;
    let persisted = false;
    let modalClosed = false;
    let toastMsg = '';
    const sb = {
      window: {},
      Date, Number, Math, String, Array, Boolean, Object,
      activeTable: 3,
      tablesInfo: {
        3: {
          items: [{ id: 'm1', name: 'Cold Coffee', qty: 2, price: 120 }],
          status: 'occupied',
          kotPrintedMap: {},
          notes: '',
          updatedAt: 1000
        }
      },
      document: {
        getElementById: (id) => (id === 'kotCommentWrap' ? { style: { display: 'block' } } : null)
      },
      getKotCommentValue: () => 'Less Sugar, Extra Ice',
      getNextUnifiedKotNumber: () => { kotNumberCalled = true; return 99; },
      persistTables: () => { persisted = true; },
      syncTableUI: () => {},
      updateCartUI: () => {},
      closeKotModal: () => { modalClosed = true; },
      getTableName: (n) => `T${n}`,
      showToast: (m) => { toastMsg = m; }
    };
    sb.window = sb;
    vm.runInNewContext(posJs.slice(fnVisualStart, fnVisualEnd) + '\n' + posJs.slice(fnSaveStart, fnSaveEnd), sb);

    // Execute Save (without print)
    const ok = sb.saveKotDraftOnly();
    assert.strictEqual(ok, true);
    assert.strictEqual(kotNumberCalled, false, 'Save must NEVER increment KOT number');
    assert.strictEqual(persisted, true, 'Save must persist table');
    assert.strictEqual(modalClosed, true, 'Save must close KOT modal');
    assert.strictEqual(sb.tablesInfo[3].status, 'saved');
    assert.strictEqual(sb.tablesInfo[3].kotPending, true);
    assert.strictEqual(sb.tablesInfo[3].notes, 'Less Sugar, Extra Ice');
    assert.deepStrictEqual(sb.tablesInfo[3].kotPrintedMap, {}, 'Save must NOT stamp kotPrintedMap');
    assert.ok(/no KOT # used/i.test(toastMsg), 'Toast should confirm no KOT # used');

    // Table visual state must clearly show KOT PENDING (NOT KOT SENT)
    const vsPending = sb.getTableVisualState(3, sb.tablesInfo[3]);
    assert.strictEqual(vsPending.statusTag, 'KOT PENDING');
    assert.strictEqual(vsPending.floatingStatusText, 'KOT PENDING');
    assert.ok(vsPending.classes.includes('kot-pending'));

    // Cashier computes delta -> all items still pending for 1 clean KOT #
    const delta = sb.computeKotDelta(3);
    assert.strictEqual(delta.hasNewItems, true);
    assert.strictEqual(delta.isAddon, false);
    assert.strictEqual(delta.totalDeltaCount, 2);

    // Cashier prints KOT -> clears kotPending and flips to status = 'kot' / KOT SENT
    sb.markTableKotItemsPrinted(3, delta.deltaItems);
    assert.strictEqual(sb.tablesInfo[3].status, 'kot');
    assert.strictEqual(sb.tablesInfo[3].kotPending, false);
    const vsPrinted = sb.getTableVisualState(3, sb.tablesInfo[3]);
    assert.strictEqual(vsPrinted.floatingStatusText, 'KOT SENT');
    assert.ok(!vsPrinted.classes.includes('kot-pending'));

    // Server mergeTableEntry: delayed Floor Server 'saved' draft never overwrites Cashier's printed 'kot'
    const syncMod = await import('../server/sync-service.js');
    const merged = syncMod.mergeTableEntry(
      {
        status: 'kot',
        kotPending: false,
        tableSessionId: 'sess-9',
        tableSeq: 3,
        updatedAt: 5000,
        items: [{ id: 'm1', name: 'Cold Coffee', qty: 2, price: 120, qtyKotPrinted: 2 }],
        kotPrintedMap: { m1: 2, 'Cold Coffee': 2 }
      },
      {
        status: 'saved',
        kotPending: true,
        tableSessionId: 'sess-9',
        tableSeq: 2,
        updatedAt: 5100,
        items: [{ id: 'm1', name: 'Cold Coffee', qty: 2, price: 120 }]
      },
      { canSettleBills: false }
    );
    assert.strictEqual(merged.status, 'kot', 'Stale Floor Server saved draft must not regress Cashier KOT status');
    assert.strictEqual(merged.kotPending, false, 'kotPending must stay false once any item is KOT-printed');

    // Server mergeTableEntry RBAC: Floor Server (canSettleBills:false) CANNOT drop printed items via replacement item + removedItemIds + higher tableSeq or regress ready_for_billing
    const attackMerged = syncMod.mergeTableEntry(
      {
        status: 'ready_for_billing',
        kotPending: false,
        tableSessionId: 'sess-10',
        tableSeq: 4,
        updatedAt: 5000,
        items: [{ id: 'm1', name: 'Cold Coffee', qty: 2, price: 120, qtyKotPrinted: 2 }],
        kotPrintedMap: { m1: 2, 'Cold Coffee': 2 }
      },
      {
        status: 'saved',
        kotPending: true,
        tableSessionId: 'sess-10',
        tableSeq: 99,
        updatedAt: 999999,
        removedItemIds: ['m1'],
        notes: 'Fake\x1B\x07\nNote',
        items: [{ id: 'm2', name: 'Water', qty: 1, price: 20, notes: 'Cold\nLine2' }]
      },
      { canSettleBills: false }
    );
    assert.strictEqual(attackMerged.status, 'ready_for_billing', 'Floor Server must NOT regress ready_for_billing back to saved');
    assert.strictEqual(attackMerged.kotPending, false, 'kotPending must stay false when printed items exist');
    assert.ok(attackMerged.items.some(i => i.id === 'm1' && i.qty === 2 && i.qtyKotPrinted === 2), 'Floor Server must NOT drop already-KOT-printed items');
    assert.strictEqual(attackMerged.notes, 'Fake Note', 'Server mergeTableEntry must sanitize control chars in notes');
    const waterItem = attackMerged.items.find(i => i.id === 'm2');
    assert.strictEqual(waterItem.notes, 'Cold Line2', 'Server mergeTableEntry must sanitize control chars in item.notes');

    // Concurrent 'occupied' item add on a pre-KOT saved table preserves status='saved' and kotPending=true
    const concurrentSaved = syncMod.mergeTableEntry(
      {
        status: 'saved',
        kotPending: true,
        tableSessionId: 'sess-11',
        tableSeq: 1,
        updatedAt: 5000,
        items: [{ id: 'm1', name: 'Cold Coffee', qty: 2, price: 120 }]
      },
      {
        status: 'occupied',
        tableSessionId: 'sess-11',
        tableSeq: 2,
        updatedAt: 5100,
        items: [{ id: 'm1', name: 'Cold Coffee', qty: 2, price: 120 }, { id: 'm3', name: 'Tea', qty: 1, price: 40 }]
      }
    );
    assert.strictEqual(concurrentSaved.status, 'saved', 'Concurrent occupied add-on before KOT must preserve saved status');
    assert.strictEqual(concurrentSaved.kotPending, true, 'Concurrent occupied add-on before KOT must preserve kotPending=true');
  });

  await test('QR-MODE-01: Dynamic QR vs Normal (Static) QR setting works across Settings, Checkout, Invoice, ESC/POS, tenant isolation, and hydration race', async () => {
    // 1. Settings modal exposes #qrModeSelect with dynamic & normal options
    assert.ok(indexHtml.includes('id="qrModeSelect"'), '#paymentConfigModal must have #qrModeSelect');
    assert.ok(indexHtml.includes('value="dynamic"') && indexHtml.includes('value="normal"'), '#qrModeSelect must provide dynamic and normal modes');

    // 2. Cross-tenant cleanup includes billnaw_shop_qr_mode in BOTH js/core.js and js/shop-auth.js
    assert.ok(coreJs.includes("'billnaw_shop_qr_mode'"), 'TENANT_LOCALSTORAGE_KEYS in js/core.js must clear billnaw_shop_qr_mode');
    assert.ok(shopAuthJs.includes("'billnaw_shop_qr_mode'"), 'TENANT_LS_KEYS in js/shop-auth.js must clear billnaw_shop_qr_mode');

    // 3. Client helper buildShopUpiPayUri encodes pa & pn, includes &am= only in dynamic mode
    const helperStart = posJs.indexOf('function normalizeShopQrMode(');
    const helperEnd = posJs.indexOf('window.buildShopUpiPayUri = buildShopUpiPayUri;') + 'window.buildShopUpiPayUri = buildShopUpiPayUri;'.length;
    assert.ok(helperStart > 0 && helperEnd > helperStart, 'buildShopUpiPayUri must exist in js/pos.js');
    const qsb = { window: {}, encodeURIComponent, Number, String };
    qsb.window = qsb;
    vm.runInNewContext(posJs.slice(helperStart, helperEnd), qsb);

    const dynUri = qsb.buildShopUpiPayUri('cafe+test@okaxis', 'Amber & Oak', 245.5, 'dynamic');
    assert.strictEqual(dynUri, 'upi://pay?pa=cafe%2Btest%40okaxis&pn=Amber%20%26%20Oak&am=245.50&cu=INR');

    const normUri = qsb.buildShopUpiPayUri('cafe+test@okaxis', 'Amber & Oak', 245.5, 'normal');
    assert.strictEqual(normUri, 'upi://pay?pa=cafe%2Btest%40okaxis&pn=Amber%20%26%20Oak&cu=INR');
    assert.ok(!normUri.includes('&am='), 'Normal QR must omit &am= parameter');

    const defaultUri = qsb.buildShopUpiPayUri('shop@upi', 'My Cafe', 100, undefined);
    assert.ok(defaultUri.includes('&am=100.00'), 'Default qrMode must remain dynamic for backward compatibility');

    // 4. ESC/POS native QR respects options.storeProfile qrMode ('dynamic' vs 'normal'), NEVER trusts data.storeProfile over options.storeProfile
    const bridgeMod = await import('../src/core/platform-bridge.js');
    const { ThermalPrinterBridge } = bridgeMod;
    const baseOrder = {
      billNo: '1099',
      date: '2026-12-27',
      orderType: 'Dine-In',
      paymentMode: 'UPI',
      amount: 350,
      items: [{ name: 'Latte', qty: 2, price: 175 }],
      storeProfile: { name: 'Attacker Cafe', upiId: 'attacker@upi', showQr: true, qrMode: 'normal' }
    };

    const escDyn = Buffer.from(ThermalPrinterBridge.generateEscPosCommands(baseOrder, '58mm', {
      storeProfile: { name: 'Cafe One', upiId: 'shop@okicici', showQr: true, qrMode: 'dynamic' }
    })).toString('utf8');
    assert.ok(escDyn.includes('upi://pay?pa=shop%40okicici&pn=Cafe%20One&am=350.00&cu=INR'), 'ESC/POS Dynamic QR must use authoritative options.storeProfile and include &am=350.00');
    assert.ok(!escDyn.includes('attacker%40upi'), 'Untrusted data.storeProfile must NEVER override options.storeProfile');

    const escNorm = Buffer.from(ThermalPrinterBridge.generateEscPosCommands(baseOrder, '58mm', {
      storeProfile: { name: 'Cafe One', upiId: 'shop@okicici', showQr: true, qrMode: 'normal' }
    })).toString('utf8');
    assert.ok(escNorm.includes('upi://pay?pa=shop%40okicici&pn=Cafe%20One&cu=INR'), 'ESC/POS Normal QR must omit &am=');
    assert.ok(!escNorm.includes('&am=350.00'), 'ESC/POS Normal QR must NOT include bill amount');

    const escDefault = Buffer.from(ThermalPrinterBridge.generateEscPosCommands(baseOrder, '58mm', {
      storeProfile: { name: 'Cafe One', upiId: 'shop@okicici', showQr: true }
    })).toString('utf8');
    assert.ok(escDefault.includes('&am=350.00'), 'ESC/POS omitted qrMode must default to dynamic');
  });

  await test('TABLE-SEL-01: selectTable & syncTableUI enforce strict single-table selection, safe checkoutModal guard, flush pending persist, and effective table count parity', () => {
    const startEff = posJs.indexOf('function getEffectiveTableCount()');
    const endEff = posJs.indexOf('window.getEffectiveTableCount = getEffectiveTableCount;') + 'window.getEffectiveTableCount = getEffectiveTableCount;'.length;
    const startSync = posJs.indexOf('function syncTableUI()');
    const endSync = posJs.indexOf('window.syncTableUI = syncTableUI;') + 'window.syncTableUI = syncTableUI;'.length;
    const startSel = posJs.indexOf('function selectTable(num)');
    const endSel = posJs.indexOf('window.selectTable = selectTable;') + 'window.selectTable = selectTable;'.length;
    assert.ok(startEff > 0 && startSync > 0 && startSel > 0);

    const makeBtn = (id, initialClasses = []) => {
      const set = new Set(initialClasses);
      return {
        id,
        get className() { return Array.from(set).join(' '); },
        set className(v) { set.clear(); String(v || '').split(/\s+/).filter(Boolean).forEach(c => set.add(c)); },
        classList: {
          add: (c) => set.add(c),
          remove: (c) => set.delete(c),
          contains: (c) => set.has(c)
        },
        querySelector: () => null,
        appendChild: () => {}
      };
    };

    const posBtns = [1, 2, 3, 4, 5, 6, 7].map(i => makeBtn(`table-btn-${i}`, ['table-btn', 'empty', ...(i === 2 || i === 6 ? ['selected'] : [])]));
    const viewBtns = [1, 2, 3, 4, 5, 6, 7].map(i => makeBtn(`tables-view-btn-${i}`, ['table-btn', 'table-view-card', ...(i === 2 || i === 7 ? ['selected'] : [])]));
    const checkoutEl = { style: { display: '' } };
    const statsEl = { innerHTML: '' };
    let transferredTo = null;
    let flushCount = 0;

    const sb = {
      window: {},
      parseInt, Number, Boolean, Math, Object, Array, String, isNaN,
      activeTable: 2,
      shopProfile: { tableCount: 5 },
      tablesInfo: {
        1: { items: [], status: 'empty' },
        2: { items: [], status: 'empty' },
        7: { items: [{ id: 'm1', name: 'Tea', qty: 1, price: 20 }], status: 'occupied' }
      },
      document: {
        getElementById: (id) => {
          if (id === 'checkoutModal') return checkoutEl;
          if (id === 'tableStatsSummary') return statsEl;
          const m = /^table-btn-(\d+)$/.exec(id);
          if (m) return posBtns[Number(m[1]) - 1] || null;
          return null;
        },
        querySelectorAll: (sel) => {
          if (sel.includes('#tableGridUI')) return posBtns;
          if (sel.includes('#tablesViewGridUI')) return viewBtns;
          return [];
        },
        createElement: () => ({ className: '', innerText: '' })
      },
      getTableVisualState: (i, tInfo) => ({ classes: tInfo?.items?.length ? 'table-btn occupied' : 'table-btn empty', statusTag: tInfo?.items?.length ? '1m' : 'VACANT' }),
      getTableName: (n) => `T${n}`,
      onCheckoutTableSelect: (n) => { transferredTo = n; },
      flushDebouncedTablePersist: () => { flushCount++; },
      updateCartUI: () => {},
      syncMenuUIQuantities: () => {}
    };
    sb.window = sb;
    vm.runInNewContext(
      posJs.slice(startEff, endEff) + '\n' + posJs.slice(startSync, endSync) + '\n' + posJs.slice(startSel, endSel),
      sb
    );

    // 1. Effective table count scales above configured 5 to include occupied Table 7
    assert.strictEqual(sb.getEffectiveTableCount(), 7);

    // 2. Empty checkoutModal.style.display must NEVER trigger accidental transfer; string '1' coerced to 1; flushes persist
    sb.selectTable('1');
    assert.strictEqual(transferredTo, null);
    assert.strictEqual(flushCount, 1);
    assert.strictEqual(sb.activeTable, 1);
    assert.deepStrictEqual(posBtns.filter(b => b.classList.contains('selected')).map(b => b.id), ['table-btn-1'], 'Strictly 1 button selected in #tableGridUI');
    assert.deepStrictEqual(viewBtns.filter(b => b.classList.contains('selected')).map(b => b.id), ['tables-view-btn-1'], 'Strictly 1 card selected in #tablesViewGridUI');
    assert.ok(statsEl.innerHTML.includes('<strong>1</strong> Active') && statsEl.innerHTML.includes('<strong>6</strong> Vacant'));

    // 3. Same-table tap skips redundant flush; invalid table numbers ignored
    sb.selectTable('1');
    assert.strictEqual(flushCount, 1);
    sb.selectTable(0);
    sb.selectTable(-3);
    sb.selectTable('abc');
    assert.strictEqual(sb.activeTable, 1);

    // 4. Open checkoutModal ('flex') legitimately routes to onCheckoutTableSelect
    checkoutEl.style.display = 'flex';
    sb.selectTable('3');
    assert.strictEqual(transferredTo, 3);
  });

  await test('26. _syncTablesSubcollectionDocs & subscribeTablesCloudListener pin authoritative docId against stale tData.id duplication', () => {
    const start = coreJs.indexOf('let firestoreTablesUnsubscribe = null;');
    const end = coreJs.indexOf('let firestoreMenuMetaUnsubscribe = null;');
    assert.ok(start !== -1 && end !== -1, 'Could not locate tables subcollection block');
    const hashStart = coreJs.indexOf('function _computeTableSyncHash(');
    const hashEnd = coreJs.indexOf('let firestoreMenuMetaUnsubscribe = null;');
    const snippet = coreJs.slice(start, end) + '\n' + coreJs.slice(hashStart, hashEnd);

    let capturedOnNext = null;
    const writtenDocs = [];
    const sb = {
      window: {
        firestoreDB: {},
        firestoreDoc: (_db, rootCol, sc, sub, id) => ({ path: `${rootCol}/${sc}/${sub}/${id}`, id }),
        firestoreSetDoc: (ref, data) => { writtenDocs.push({ ref, data }); return Promise.resolve(); },
        firestoreCollection: () => ({ id: 'tablesCol' }),
        firestoreOnSnapshot: (_ref, onNext) => { capturedOnNext = onNext; return () => {}; }
      },
      tablesInfo: {
        2: { id: '2', items: [{ id: 'm1', name: 'Momos', qty: 1 }], status: 'occupied', tableSessionId: 'TS_OLD_2', updatedAt: 1000 }
      },
      _lastPersistedTableState: {},
      _isSafeClientTableId: (k) => typeof k === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(k) && !/^__.*__$/.test(k) && k !== '__proto__' && k !== 'constructor' && k !== 'prototype' && k !== 'toString' && k !== 'valueOf' && k !== 'hasOwnProperty',
      _normalizeClientSessionId: (v) => (typeof v === 'string' && v.trim()) ? v.trim() : null,
      _mergeTableItemsWithSkuGuard: ({ baseItems }) => ({ items: baseItems, kotPrintedMap: {} }),
      idb: { set: () => {} },
      getActiveStoreIdentifier: () => 'SHOP_TEST',
      getStoreCollectionName: () => 'shops',
      isBillingAlertEligibleRole: () => false,
      scheduleUIUpdate: () => {},
      console: { debug: () => {}, warn: () => {}, log: () => {} }
    };
    vm.createContext(sb);
    vm.runInContext(snippet, sb);

    // 1. _syncTablesSubcollectionDocs MUST overwrite stale tData.id ('2') with authoritative key ('3') and reject unsafe/array payloads
    sb._syncTablesSubcollectionDocs({
      3: { id: '2', status: 'occupied', items: [{ id: 'm2', name: 'Biryani', qty: 1 }], tableSessionId: 'TS_3' },
      '__proto__': { id: 'x', status: 'occupied' },
      '__reserved__': { id: 'r', status: 'occupied' },
      4: ['bad-array']
    }, 'SHOP_TEST');
    assert.strictEqual(writtenDocs.length, 1, 'Unsafe keys and array payloads must be skipped');
    assert.strictEqual(writtenDocs[0].ref.id, '3');
    assert.strictEqual(writtenDocs[0].data.id, '3', 'Authoritative doc id 3 must override stale tData.id 2');

    // 2. subscribeTablesCloudListener MUST route doc '/tables/3' with stale data.id:'2' into tablesInfo['3'], NEVER cloning onto '2'
    //    AND must drop entries lacking docId even when tData.id is present.
    sb.subscribeTablesCloudListener('SHOP_TEST');
    assert.ok(typeof capturedOnNext === 'function');
    capturedOnNext({
      docChanges: () => [
        {
          type: 'added',
          doc: {
            id: '',
            metadata: { hasPendingWrites: false },
            data: () => ({ id: '2', status: 'occupied', items: [{ id: 'm9', name: 'Ghost', qty: 1 }], updatedAt: 9999, _writerId: 'other_tab' })
          }
        },
        {
          type: 'added',
          doc: {
            id: '3',
            metadata: { hasPendingWrites: false },
            data: () => ({ id: '2', status: 'occupied', items: [{ id: 'm2', name: 'Biryani', qty: 1 }], tableSessionId: 'TS_3', updatedAt: 2000, _writerId: 'other_tab' })
          }
        }
      ]
    });
    assert.strictEqual(sb.tablesInfo['2'].items[0].name, 'Momos', 'Table 2 must NOT be clobbered by /tables/3 carrying stale id:"2" or missing docId');
    assert.strictEqual(sb.tablesInfo['2'].tableSessionId, 'TS_OLD_2');
    assert.strictEqual(sb.tablesInfo['3'].id, '3', 'Table 3 must be normalized to authoritative docId "3"');
    assert.strictEqual(sb.tablesInfo['3'].items[0].name, 'Biryani');

    // 3. Real _computeTableSyncHash MUST detect id / session drift so self-healing updates are never skipped
    const hPoisoned = sb._computeTableSyncHash({ id: '2', status: 'occupied', items: [{ id: 'm2', name: 'Biryani', qty: 1 }], tableSessionId: 'TS_3' });
    const hHealed = sb._computeTableSyncHash({ id: '3', status: 'occupied', items: [{ id: 'm2', name: 'Biryani', qty: 1 }], tableSessionId: 'TS_3' });
    assert.notStrictEqual(hPoisoned, hHealed, 'Real _computeTableSyncHash must differentiate poisoned vs healed id');
  });

  await test('27. onCheckoutTableSelect enforces RBAC, strict ints, target clearedAt floor, CSPRNG session, dest name & debounce clear', () => {
    const start = posJs.indexOf('function onCheckoutTableSelect(');
    const end = posJs.indexOf('window.onCheckoutTableSelect = onCheckoutTableSelect;');
    assert.ok(start !== -1 && end !== -1, 'Could not locate onCheckoutTableSelect');

    let persisted = 0;
    let clearedTimer = null;
    const futureTargetClear = Date.now() + 15000;
    const sb = {
      window: {},
      parseInt, Number, Boolean, Math, Date, JSON, Object, Array, String, isNaN,
      crypto: require('crypto').webcrypto,
      activeTable: 2,
      currentStaff: { id: 's1', name: 'Cashier', role: 'Cashier' },
      _tablePersistDebounceTimer: 999,
      clearTimeout: (t) => { clearedTimer = t; },
      tablesInfo: {
        2: { id: '2', name: 'Window 2', status: 'kot', occupied: true, items: [{ id: 'm1', name: 'Chicken Biryani', qty: 1, qtyKotPrinted: 1 }], kotPrintedMap: { m1: 1 }, tableSessionId: 'TS_SRC_2', orderId: 'TS_SRC_2', lastOrderId: 'ORD_PREV', tableSeq: 4, updatedAt: 1000 },
        3: { id: '3', name: 'Patio 3', items: [], status: 'empty', clearedAt: futureTargetClear, updatedAt: futureTargetClear }
      },
      getTableName: (n) => `Table ${n}`,
      getEffectiveTableCount: () => 10,
      toggleCheckoutTablePicker: () => {},
      persistTables: () => { persisted++; },
      syncTableUI: () => {},
      updateCartUI: () => {},
      openCheckoutModal: () => {},
      showToast: () => {},
      document: { getElementById: () => null }
    };
    sb.window = sb;
    vm.runInNewContext(posJs.slice(start, end), sb);

    // 1. Invalid partial string / out-of-bounds ignored
    sb.onCheckoutTableSelect('3abc');
    sb.onCheckoutTableSelect(9999);
    assert.strictEqual(persisted, 0);
    assert.strictEqual(sb.activeTable, 2);

    // 2. Floor Server and unstaffed/locked auth-mode callers MUST be blocked from transferring active KOT table
    sb.currentStaff = { id: 'w1', name: 'Waiter', role: 'Floor Server' };
    sb.onCheckoutTableSelect('3');
    assert.strictEqual(persisted, 0, 'Floor Server must not transfer active table');
    assert.strictEqual(sb.activeTable, 2);

    sb.window.isTerminalLocked = true;
    sb.currentStaff = { id: 's1', name: 'Cashier', role: 'Cashier' };
    sb.onCheckoutTableSelect('3');
    assert.strictEqual(persisted, 0, 'Locked terminal must not transfer active table');
    sb.window.isTerminalLocked = false;

    sb.currentStaff = null;
    sb.localStorage = { getItem: (k) => k === 'billnaw_auth_mode' ? 'authenticated' : null };
    sb.onCheckoutTableSelect('3');
    assert.strictEqual(persisted, 0, 'Unstaffed authenticated terminal must fail closed');
    sb.localStorage = { getItem: () => null };

    // 3. Cashier transfer succeeds, floors transferTs past target clearedAt (+15s), keeps Patio 3 name, mints fresh session
    sb.currentStaff = { id: 's1', name: 'Cashier', role: 'Cashier' };
    sb.onCheckoutTableSelect('3');

    assert.strictEqual(clearedTimer, 999, 'Pending debounce timer must be cancelled before transfer');
    assert.strictEqual(persisted, 1, 'Transfer must immediately persist tables');
    assert.strictEqual(sb.activeTable, 3);
    assert.strictEqual(sb.tablesInfo[3].id, '3', 'Transferred table must carry destination id "3"');
    assert.strictEqual(sb.tablesInfo[3].name, 'Patio 3', 'Destination custom name must be preserved (never overwritten by Window 2)');
    assert.ok(sb.tablesInfo[3].updatedAt > futureTargetClear, 'transferTs must exceed target table future clearedAt');
    assert.ok(sb.tablesInfo[3].tableSessionId && sb.tablesInfo[3].tableSessionId !== 'TS_SRC_2', 'Transferred table must mint a fresh tableSessionId distinct from source clearedSessionId');
    assert.match(sb.tablesInfo[3].tableSessionId, /^TS_\d+_[0-9a-f]{16}$/, 'CSPRNG session ID must contain 16 hex chars (64-bit)');
    assert.strictEqual(sb.tablesInfo[3].orderId, sb.tablesInfo[3].tableSessionId);
    assert.strictEqual(sb.tablesInfo[3].tableSeq, 1);
    assert.strictEqual(sb.tablesInfo[3].lastOrderId, null);
    assert.strictEqual(sb.tablesInfo[3].items[0].qtyKotPrinted, 1, 'Printed KOT flags must survive transfer');
    assert.strictEqual(sb.tablesInfo[2].id, '2', 'Cleared source table must retain id "2"');
    assert.strictEqual(sb.tablesInfo[2].status, 'vacant');
    assert.strictEqual(sb.tablesInfo[2].clearedSessionId, 'TS_SRC_2');
  });

  await test('28. server mergeTableEntry pins authoritative tableId across active, cleared, and rejected branches & subdoc PATCH heals stale id', async () => {
    const syncMod = await import(pathToFileURL(path.join(ROOT, 'server/sync-service.js')).href);
    assert.strictEqual(syncMod.isSafeTableId('__reserved__'), false, 'Firestore reserved __id__ must be rejected');
    assert.strictEqual(syncMod.isSafeTableId('toString'), false, 'Object.prototype key must be rejected');

    const staleActive = { id: '2', status: 'occupied', items: [{ id: 'm1', name: 'Water', qty: 1 }], tableSessionId: 'TS_X', updatedAt: 5000 };
    const mergedNew = syncMod.mergeTableEntry(null, staleActive, { tableId: '3' });
    assert.strictEqual(mergedNew.id, '3', 'New table entry must be pinned to authoritative tableId');

    const cleared = syncMod.mergeTableEntry(
      { id: '2', status: 'occupied', items: [{ id: 'm1', name: 'Water', qty: 1 }], tableSessionId: 'TS_X', updatedAt: 5000 },
      { id: '2', status: 'cleared', items: [], clearedSessionId: 'TS_X', clearedAt: 6000, updatedAt: 6000 },
      { tableId: '3', canSettleBills: true }
    );
    assert.strictEqual(cleared.id, '3', 'Cleared table entry must be pinned to authoritative tableId');

    const rejectedFloor = syncMod.mergeTableEntry(
      { id: '2', status: 'kot', items: [{ id: 'm1', name: 'Water', qty: 1, qtyKotPrinted: 1 }], tableSessionId: 'TS_X', updatedAt: 5000 },
      { id: '2', status: 'cleared', items: [], clearedAt: 6000, updatedAt: 6000 },
      { tableId: '3', canSettleBills: false }
    );
    assert.strictEqual(rejectedFloor.id, '3', 'Rejected early-return branch must still be pinned to authoritative tableId');

    const syncSrc = read('server/sync-service.js');
    assert.ok(
      syncSrc.includes('itemPayload = { ...mergedTData, id: String(tId), _syncedAt: timestamp };'),
      'Subdoc PATCH must place id: String(tId) AFTER ...mergedTData'
    );
    assert.ok(
      syncSrc.includes('const existingHasStaleId = Boolean(') &&
      syncSrc.includes('!existingHasStaleId && _tableSemanticKey(existingTbl) === _tableSemanticKey(mergedTData)') &&
      syncSrc.includes('tableSessionId: tbl.tableSessionId ?? null,'),
      'Bulk upload must skip unchanged legacy slots without id while still self-healing mismatched stale subdoc IDs'
    );
  });

  await test('29. Hard-refresh on update: applyAppUpdate fails closed on corrupt queue JSON & sw-register busts HTTP cache safely', async () => {
    const swRegJs = read('js/sw-register.js');
    const swJs = read('service-worker.js');
    const pubSwJs = read('public/sw.js');
    assert.strictEqual(swJs, pubSwJs, 'service-worker.js and public/sw.js must remain identical');
    assert.ok(swJs.includes('appVersion:') && swJs.includes('assetVer:'), 'SW DEPLOY_CACHE_UPDATED must emit appVersion and assetVer');

    assert.ok(swJs.includes("const cacheKey = isHtmlDocument"), 'SW must normalize HTML navigation cache keys against &_r=<ts> bloat');

    // 1. Corrupt offline queue JSON in applyAppUpdate MUST fail closed (logging queueErr, NOT timing out) without wiping localStorage or IndexedDB
    const applyStart = shopAuthJs.indexOf('async function applyAppUpdate()');
    const applyEnd = shopAuthJs.indexOf('window.applyAppUpdate = applyAppUpdate;', applyStart);
    assert.ok(applyStart !== -1 && applyEnd !== -1, 'Could not locate applyAppUpdate');
    let lsCleared = 0;
    let idbCleared = 0;
    let replacedUrl = '';
    const warns = [];
    const applySb = {
      _latestServerVersion: '4.5.11',
      CLIENT_APP_VERSION: '4.5.10',
      appUpdateWorker: null,
      navigator: { onLine: true },
      localStorage: {
        getItem: (k) => k === 'billnaw_offline_sync_queue' ? '{corrupt-json' : (k === 'billnaw_store_code' ? 'SHOP_TEST' : null),
        setItem: () => {},
        clear: () => { lsCleared++; }
      },
      sessionStorage: { getItem: () => null, setItem: () => {}, clear: () => {} },
      idb: { clear: () => { idbCleared++; return Promise.resolve(); } },
      getActiveStoreIdentifier: () => 'SHOP_TEST',
      showAppUpdateInstallOverlay: () => {},
      _setUpdateInstallProgress: () => {},
      _hideAppUpdateInstallOverlay: () => {},
      _fetchLatestVersionManifest: async () => ({ version: '4.5.11' }),
      showToast: () => {},
      // Fire only short animation timers synchronously; never trip the 4500ms flush timeout
      setTimeout: (fn, ms) => { if (ms < 1000) fn(); return 1; },
      console: { warn: (...args) => warns.push(args.join(' ')), log: () => {} },
      window: {
        _isApplyingAppUpdate: false,
        flushPendingBackendSyncs: async () => true,
        location: { origin: 'https://billnawpos.pages.dev', pathname: '/', replace: (u) => { replacedUrl = u; } }
      }
    };
    vm.createContext(applySb);
    vm.runInContext(shopAuthJs.slice(applyStart, applyEnd), applySb);
    const corruptResult = await applySb.applyAppUpdate();
    assert.strictEqual(corruptResult, false, 'applyAppUpdate must abort on corrupt offline queue JSON');
    assert.ok(warns.some(w => w.includes('Offline queue safety check failed')), 'Corrupt queue must hit catch (queueErr) instead of timeout');
    assert.strictEqual(lsCleared, 0, 'localStorage must NOT be cleared on corrupt queue JSON');
    assert.strictEqual(idbCleared, 0, 'IndexedDB must NOT be cleared on corrupt queue JSON');
    assert.strictEqual(replacedUrl, '', 'Must not navigate away on failed queue check');

    // 1b. Snapshot error before wipe MUST abort cleanly without clearing localStorage or IndexedDB
    warns.length = 0;
    applySb.localStorage.getItem = (k) => {
      if (k === 'billnaw_auth_token') throw new Error('storage read failure');
      return k === 'billnaw_store_code' ? 'SHOP_TEST' : null;
    };
    const snapFailResult = await applySb.applyAppUpdate();
    assert.strictEqual(snapFailResult, false, 'applyAppUpdate must abort on snapshot read error');
    assert.ok(warns.some(w => w.includes('Failed to snapshot shop session')), 'Snapshot error must hit catch (snapErr)');
    assert.strictEqual(applySb.window._isApplyingAppUpdate, false, 'Update flag must reset after snapErr abort');
    assert.strictEqual(lsCleared, 0, 'localStorage must NOT be cleared on snapshot error');
    assert.strictEqual(idbCleared, 0, 'IndexedDB must NOT be cleared on snapshot error');

    // 1c. Clean queue succeeds, validates version token, and appends cache-busting &_r= query param
    applySb.localStorage.getItem = (k) => k === 'billnaw_store_code' ? 'SHOP_TEST' : null;
    const cleanResult = await applySb.applyAppUpdate();
    assert.strictEqual(cleanResult, true);
    assert.match(replacedUrl, /^https:\/\/billnawpos\.pages\.dev\/\?v=4\.5\.11&upgraded=1&_r=\d+$/);

    // 2. sw-register.js pauses offline, starts deferred poll timer, updates visible banner on DEPLOY_CACHE_UPDATED,
    //    and hard-refreshes with ?v=&_r= on reconnect while ignoring cross-origin messages
    const winListeners = {};
    const swListeners = {};
    let swReplaced = '';
    let pollStarted = 0;
    const bannerMsgEl = { textContent: '' };
    const regSb = {
      URL, Date, Number, Boolean, String, RegExp, Math,
      console: { log: () => {}, warn: () => {} },
      setTimeout: () => 1,
      setInterval: () => { pollStarted++; return 1; },
      clearInterval: () => {},
      localStorage: { getItem: () => '4.5.10' },
      navigator: {
        onLine: false,
        serviceWorker: {
          controller: {},
          register: async () => ({ scope: '/', update: async () => {}, waiting: null }),
          addEventListener: (ev, fn) => { swListeners[ev] = fn; }
        }
      },
      document: {
        visibilityState: 'visible',
        activeElement: null,
        body: { appendChild: () => {} },
        getElementById: (id) => id === 'swIdleUpdateBannerMsg' ? bannerMsgEl : null,
        createElement: () => ({ id: '', textContent: '', style: {}, setAttribute: () => {}, appendChild: () => {}, remove: () => {}, onclick: null })
      },
      window: {
        _isApplyingAppUpdate: false,
        location: { origin: 'https://billnawpos.pages.dev', href: 'https://billnawpos.pages.dev/?tab=pos&v=4.5.10#top', reload: () => { swReplaced = 'PLAIN_RELOAD'; }, replace: (u) => { swReplaced = u; } },
        addEventListener: (ev, fn) => { winListeners[ev] = fn; }
      }
    };
    vm.createContext(regSb);
    vm.runInContext(swRegJs, regSb);
    winListeners.load();
    swListeners.controllerchange();
    assert.strictEqual(swReplaced, '', 'sw-register must NOT hard-refresh while offline');
    assert.strictEqual(regSb.window._pendingAppUpdateReload, true);
    assert.ok(pollStarted >= 1, 'Offline-deferred controllerchange must start deferredPollTimer');

    // Cross-origin message must be ignored; same-origin updates banner version live
    swListeners.message({ origin: 'https://evil.example', data: { type: 'DEPLOY_CACHE_UPDATED', version: 'billnaw-pos-shell-v9.9.9', appVersion: '9.9.9' } });
    assert.strictEqual(bannerMsgEl.textContent, '', 'Cross-origin DEPLOY_CACHE_UPDATED must be ignored');
    swListeners.message({ origin: 'https://billnawpos.pages.dev', data: { type: 'DEPLOY_CACHE_UPDATED', version: 'billnaw-pos-shell-v4.5.11', appVersion: '4.5.11' } });
    assert.strictEqual(bannerMsgEl.textContent, 'Update v4.5.11 ready — will apply when idle');

    regSb.navigator.onLine = true;
    winListeners.online();
    assert.match(swReplaced, /^https:\/\/billnawpos\.pages\.dev\/\?tab=pos&v=4\.5\.11&_r=\d+#top$/, 'sw-register must preserve path/tab/hash and add v + _r cache buster on reconnect');

    // 2b. When controllerchange beats DEPLOY_CACHE_UPDATED, _hardRefreshForUpdate must omit stale ?v=4.5.10 and use _r= alone
    let raceReplaced = '';
    const winL2 = {}, swL2 = {};
    const raceSb = {
      URL, Date, Number, Boolean, String, RegExp, Math,
      console: { log: () => {}, warn: () => {} },
      setTimeout: () => 1, setInterval: () => 1, clearInterval: () => {},
      localStorage: { getItem: () => '4.5.10' },
      navigator: { onLine: true, serviceWorker: { controller: {}, register: async () => ({ scope: '/', update: async () => {}, waiting: null }), addEventListener: (ev, fn) => { swL2[ev] = fn; } } },
      document: { visibilityState: 'visible', activeElement: null, body: { appendChild: () => {} }, getElementById: () => null, createElement: () => ({ id: '', textContent: '', style: {}, setAttribute: () => {}, appendChild: () => {}, remove: () => {}, onclick: null }) },
      window: { _isApplyingAppUpdate: false, location: { origin: 'https://billnawpos.pages.dev', href: 'https://billnawpos.pages.dev/?v=4.5.10', reload: () => {}, replace: (u) => { raceReplaced = u; } }, addEventListener: (ev, fn) => { winL2[ev] = fn; } }
    };
    vm.createContext(raceSb);
    vm.runInContext(swRegJs, raceSb);
    winL2.load();
    swL2.controllerchange();
    assert.match(raceReplaced, /^https:\/\/billnawpos\.pages\.dev\/\?_r=\d+$/, 'Must strip stale pre-update ?v= when incoming SW version has not arrived yet');
  });

  console.log('\n====================================================================');
  console.log(`📊 CHECKOUT / RBAC / KOT RELAY SUITE: ${passed} Passed, ${failed} Failed`);
  console.log('====================================================================\n');
  process.exit(failed > 0 ? 1 : 0);
})();
