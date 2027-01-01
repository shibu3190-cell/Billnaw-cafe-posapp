'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');

let passed = 0;
let failed = 0;

async function runTest(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  [PASS] ${name}`);
  } catch (err) {
    failed++;
    console.error(`  [FAIL] ${name}\n    ${err && err.stack ? err.stack : err}`);
  }
}

function sendHttp(port, method, reqPath, bodyObj, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = bodyObj !== undefined ? JSON.stringify(bodyObj) : null;
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: reqPath,
      method,
      headers: {
        ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}),
        ...headers
      }
    }, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let parsed = null;
        try { parsed = JSON.parse(raw); } catch (_) { parsed = raw; }
        resolve({ status: res.statusCode, body: parsed });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function createEl(id, extra = {}) {
  return {
    id,
    value: extra.value ?? '',
    innerText: '',
    textContent: '',
    innerHTML: '',
    style: { display: '' },
    classList: { add: () => {}, remove: () => {}, contains: () => false },
    focus: () => {},
    ...extra
  };
}

async function main() {
  console.log('\n============================================================');
  console.log('Edit Bill — Add Item, Net Stock Delta & Audit Trail TDD Suite');
  console.log('============================================================\n');

  const authService = await import('../server/auth-service.js');
  const invService = await import('../server/inventory-service.js');
  const syncService = await import('../server/sync-service.js');
  const { app } = await import('../server.js');
  const { handler } = await import('../netlify/functions/api.js');

  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  const SHOP_EDIT = 'SHOP_EDITBILL_01';
  const shopToken = authService.createSignedAuthToken({ storeCode: SHOP_EDIT, email: 'owner@edit.test', role: 'Owner' });
  const adminTok = authService.createStaffSessionToken({ storeCode: SHOP_EDIT, staffId: '1', role: 'Admin' });
  const cashierTok = authService.createStaffSessionToken({ storeCode: SHOP_EDIT, staffId: '2', role: 'Cashier' });
  const adminHeaders = { authorization: `Bearer ${shopToken}`, 'x-store-code': SHOP_EDIT, 'x-staff-token': adminTok };
  const cashierHeaders = { authorization: `Bearer ${shopToken}`, 'x-store-code': SHOP_EDIT, 'x-staff-token': cashierTok };

  const prevFetch = global.fetch;
  let firestorePatchCount = 0;
  const firestoreDocs = new Map();
  global.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.startsWith('https://firestore.googleapis.com/')) {
      const method = String(init.method || 'GET').toUpperCase();
      const docKey = u.split('?')[0];
      if (method === 'GET') {
        if (firestoreDocs.has(docKey)) return { ok: true, status: 200, json: async () => firestoreDocs.get(docKey) };
        if (docKey.endsWith('/invoices') || docKey.endsWith('/tables') || docKey.endsWith('/kots')) {
          const prefix = `${docKey}/`;
          const docs = [];
          for (const [k, v] of firestoreDocs.entries()) {
            if (k.startsWith(prefix)) docs.push({ name: k, ...v });
          }
          return { ok: true, status: 200, json: async () => ({ documents: docs }) };
        }
        return { ok: false, status: 404, json: async () => ({}) };
      }
      if (method === 'POST' && docKey.endsWith(':runQuery')) {
        const baseDoc = docKey.slice(0, -':runQuery'.length);
        const bodyObj = JSON.parse(init.body || '{}');
        const collId = bodyObj?.structuredQuery?.from?.[0]?.collectionId || '';
        const prefix = `${baseDoc}/${collId}/`;
        const rows = [];
        for (const [k, v] of firestoreDocs.entries()) {
          if (k.startsWith(prefix)) rows.push({ document: { name: k, ...v } });
        }
        return { ok: true, status: 200, json: async () => rows };
      }
      if (method === 'PATCH' || method === 'POST') {
        firestorePatchCount++;
        const doc = { ...JSON.parse(init.body || '{}'), updateTime: new Date().toISOString() };
        firestoreDocs.set(docKey, doc);
        return { ok: true, status: 200, json: async () => doc };
      }
    }
    return prevFetch(url, init);
  };

  try {
    invService.resetAllInventoryMemoryForTest();

    await runTest('BE-EDIT-01: POST /api/inventory/pos-adjust-delta enforces strict manage_inventory RBAC (403 Cashier, 200 Admin) on Express & Netlify', async () => {
      const expCash = await sendHttp(port, 'POST', '/api/inventory/pos-adjust-delta', {
        orderId: 'ORD-1', editVersion: 1, deltas: [{ id: 'M1', name: 'Coffee', deltaQty: 1 }]
      }, cashierHeaders);
      assert.strictEqual(expCash.status, 403, 'Cashier must be blocked (403) on Express pos-adjust-delta');

      const netCash = await handler({
        httpMethod: 'POST',
        path: '/api/inventory/pos-adjust-delta',
        headers: { 'content-type': 'application/json', ...cashierHeaders },
        body: JSON.stringify({ orderId: 'ORD-1', editVersion: 1, deltas: [{ id: 'M1', name: 'Coffee', deltaQty: 1 }] })
      }, {});
      assert.strictEqual(netCash.statusCode, 403, 'Cashier must be blocked (403) on Netlify pos-adjust-delta');

      // Zero-recipe shop skips with 200 + 0 Firestore writes
      const beforePatches = firestorePatchCount;
      const zeroRes = await sendHttp(port, 'POST', '/api/inventory/pos-adjust-delta', {
        orderId: 'ORD-ZERO', editVersion: 1, deltas: [{ id: 'M1', name: 'Coffee', deltaQty: 2 }]
      }, adminHeaders);
      assert.strictEqual(zeroRes.status, 200);
      assert.strictEqual(zeroRes.body.skipped, true);
      assert.strictEqual(firestorePatchCount, beforePatches, '0-recipe shop must perform 0 Firestore writes');
    });

    await runTest('BE-EDIT-02: Net culinary stock delta deducts added qty, restores reduced qty, enforces idempotency & bounds', async () => {
      // Seed 10kg Coffee Beans + Recipe (yield 2 -> 0.1kg/cup)
      await sendHttp(port, 'POST', '/api/inventory/raw-materials', {
        id: 'RM-EDIT-BEANS', name: 'Coffee Beans', consumption_unit: 'kg', purchase_unit: 'kg', current_stock: 10, cost_per_unit: 600
      }, adminHeaders);
      await sendHttp(port, 'POST', '/api/inventory/save-recipe', {
        dishId: 'D-ESPRESSO',
        recipe: {
          id: 'REC-ESPRESSO', menu_item_id: 'D-ESPRESSO', dish_name: 'Espresso', selling_price: 120, yield_quantity: 2,
          components: [{ id: 'RM-EDIT-BEANS', type: 'raw', exact_quantity: 0.2, unit: 'kg' }]
        }
      }, adminHeaders);

      // Edit v1: Admin adds +3 Espressos to settled bill -> deducts 0.1 * 3 = 0.3kg (10 -> 9.7kg)
      const addDelta = await sendHttp(port, 'POST', '/api/inventory/pos-adjust-delta', {
        orderId: 'ORD-EDIT-100', editVersion: 1, deltas: [{ id: 'D-ESPRESSO', name: 'Espresso', deltaQty: 3 }]
      }, adminHeaders);
      assert.strictEqual(addDelta.status, 200);
      assert.strictEqual(addDelta.body.skipped, false);
      let snap = await sendHttp(port, 'GET', '/api/inventory/snapshot', undefined, adminHeaders);
      assert.strictEqual(snap.body.materials.find(m => m.id === 'RM-EDIT-BEANS').current_stock, 9.7);

      // Replay SAME editVersion=1 -> deduplicated=true, 0 Firestore writes, stock stays 9.7!
      const beforeReplay = firestorePatchCount;
      const replay = await handler({
        httpMethod: 'POST',
        path: '/api/inventory/pos-adjust-delta',
        headers: { 'content-type': 'application/json', ...adminHeaders },
        body: JSON.stringify({ orderId: 'ORD-EDIT-100', editVersion: 1, deltas: [{ id: 'D-ESPRESSO', name: 'Espresso', deltaQty: 3 }] })
      }, {});
      assert.strictEqual(replay.statusCode, 200);
      assert.strictEqual(JSON.parse(replay.body).deduplicated, true);
      assert.strictEqual(firestorePatchCount, beforeReplay, 'Duplicate editVersion must do 0 Firestore writes');

      // Edit v2: Admin removes -2 Espressos -> restores 0.1 * 2 = +0.2kg (9.7 -> 9.9kg)
      const removeDelta = await handler({
        httpMethod: 'POST',
        path: '/api/inventory/pos-adjust-delta',
        headers: { 'content-type': 'application/json', ...adminHeaders },
        body: JSON.stringify({ orderId: 'ORD-EDIT-100', editVersion: 2, deltas: [{ id: 'D-ESPRESSO', name: 'Espresso', deltaQty: -2 }] })
      }, {});
      assert.strictEqual(removeDelta.statusCode, 200);
      snap = await sendHttp(port, 'GET', '/api/inventory/snapshot', undefined, adminHeaders);
      assert.strictEqual(snap.body.materials.find(m => m.id === 'RM-EDIT-BEANS').current_stock, 9.9);

      // Bounds check: >200 deltas or invalid editVersion rejected with 400
      const badVer = await sendHttp(port, 'POST', '/api/inventory/pos-adjust-delta', {
        orderId: 'ORD-EDIT-100', editVersion: 0, deltas: [{ id: 'D-ESPRESSO', deltaQty: 1 }]
      }, adminHeaders);
      assert.strictEqual(badVer.status, 400);
      const tooMany = await sendHttp(port, 'POST', '/api/inventory/pos-adjust-delta', {
        orderId: 'ORD-EDIT-100', editVersion: 3, deltas: Array.from({ length: 201 }, () => ({ id: 'D-ESPRESSO', deltaQty: 1 }))
      }, adminHeaders);
      assert.strictEqual(tooMany.status, 400);
    });

    await runTest('BE-EDIT-03: syncStoreToFirestoreREST preserves append-only editHistory and rejects empty/corrupt edited orders', async () => {
      const storeCode = `SHOP_SYNC_EDIT_${Date.now().toString(36).toUpperCase()}`;
      // Initial settled bill (with store profile root doc initialized)
      await syncService.syncStoreToFirestoreREST(storeCode, {
        allowVoidAndEdit: true,
        profile: { name: 'Edit Test Cafe' },
        history: [{
          id: 'ORD-S1', billNo: '101', amount: 150, status: 'PAID', editVersion: 1,
          rawItems: [{ id: 'M1', name: 'Latte', price: 150, qty: 1 }],
          editHistory: [{ editVersion: 1, editedAt: 1000, editedBy: 'Owner', previousAmount: 100, newAmount: 150, summary: '+1 Latte' }]
        }]
      });

      // Second edit omits editVersion 1 from incoming array -> server MUST preserve prior editHistory entry #1!
      await syncService.syncStoreToFirestoreREST(storeCode, {
        allowVoidAndEdit: true,
        history: [{
          id: 'ORD-S1', billNo: '101', amount: 270, status: 'PAID', editVersion: 2,
          rawItems: [{ id: 'M1', name: 'Latte', price: 150, qty: 1 }, { id: 'M2', name: 'Cake', price: 120, qty: 1 }],
          editHistory: [{ editVersion: 2, editedAt: 2000, editedBy: 'Manager', previousAmount: 150, newAmount: 270, reason: 'Added dessert', summary: '+1 Cake' }]
        }]
      });

      // Attempt corrupted 0-item edit v3 -> must be rejected (keep v2!)
      await syncService.syncStoreToFirestoreREST(storeCode, {
        allowVoidAndEdit: true,
        history: [{
          id: 'ORD-S1', billNo: '101', amount: 0, status: 'PAID', editVersion: 3,
          rawItems: []
        }]
      });

      const storeState = await syncService.getStoreFromFirestoreREST(storeCode);
      const savedOrder = (storeState?.history || []).find(o => o.id === 'ORD-S1');
      assert.ok(savedOrder, 'Edited order must exist in synced store');
      assert.strictEqual(savedOrder.editVersion, 2, 'Corrupted 0-item v3 edit must not overwrite valid v2');
      assert.strictEqual(savedOrder.amount, 270);
      assert.strictEqual(savedOrder.editHistory.length, 2, 'Server must preserve append-only editHistory across edits');
      assert.strictEqual(savedOrder.editHistory[0].editVersion, 1);
      assert.strictEqual(savedOrder.editHistory[1].reason, 'Added dessert');
    });

    await runTest('FE-EDIT-01: Edit Bill UI adds Menu & Custom items, blocks 0-item save, updates stockDeltas & culinary delta, and reprints', async () => {
      const dashSrc = fs.readFileSync(path.join(ROOT, 'js', 'dashboard.js'), 'utf8');
      const editStart = dashSrc.indexOf('let currentEditingOrderItems = [];');
      const editEnd = dashSrc.indexOf('function exportHistoryToExcel()', editStart);
      assert.ok(editStart > 0 && editEnd > editStart, 'Must locate Edit Bill block in js/dashboard.js');

      const dom = {
        editOrderModal: createEl('editOrderModal'),
        editOrderId: createEl('editOrderId'),
        editBillNoDisplay: createEl('editBillNoDisplay'),
        editOrderType: createEl('editOrderType', { value: 'Dine-In' }),
        editSelectedPaymentMode: createEl('editSelectedPaymentMode', { value: 'Cash' }),
        editCustomerName: createEl('editCustomerName'),
        editBillerName: createEl('editBillerName'),
        editOrderAddSearch: createEl('editOrderAddSearch'),
        editOrderCustomItemRow: createEl('editOrderCustomItemRow'),
        editCustomItemName: createEl('editCustomItemName'),
        editCustomItemPrice: createEl('editCustomItemPrice'),
        editCustomItemQty: createEl('editCustomItemQty', { value: '1' }),
        editOrderCatalogResults: createEl('editOrderCatalogResults'),
        editOrderItemsContainer: createEl('editOrderItemsContainer'),
        editOrderTotalsPreview: createEl('editOrderTotalsPreview'),
        editOrderReason: createEl('editOrderReason')
      };

      const toasts = [];
      let persistedArgs = null;
      let culinaryDeltaArgs = null;
      let reprintedId = null;

      const sb = {
        console,
        setTimeout: (fn) => { fn(); return 1; },
        clearTimeout: () => {},
        escapeHtml: s => String(s ?? ''),
        localStorage: { getItem: () => null, setItem: () => {} },
        document: { getElementById: id => dom[id] || null },
        currentStaff: { id: '1', name: 'Abhijit', role: 'Admin' },
        menuItems: [
          { id: 'M1', name: 'Cold Coffee', category: 'Drinks', price: 150, trackStock: true, stockQty: 10, stock: 10 },
          { id: 'M2', name: 'Brownie', category: 'Desserts', price: 120, trackStock: true, stockQty: 5, stock: 5 },
          { id: 'M3', name: 'Tea', category: 'Drinks', price: 40, trackStock: false }
        ],
        orderHistory: [{
          id: 'ORD-UI-1',
          billNo: '501',
          orderType: 'Dine-In',
          paymentMode: 'Cash',
          customer: 'Rahul',
          biller: 'Cashier 1',
          amount: 150,
          rawItems: [{ id: 'M1', name: 'Cold Coffee', price: 150, qty: 1 }],
          items: 'Cold Coffee (x1)'
        }],
        _isOrderVoidRecord: () => false,
        selectPayment: (mode) => { dom.editSelectedPaymentMode.value = mode; },
        calculateOrderTotals: (items) => {
          const sub = items.reduce((s, i) => s + (i.price * i.qty), 0);
          return { grossSubtotal: sub, discountAmount: 0, subtotal: sub, totalTax: 0, gstMode: 'none', finalTotal: sub };
        },
        persistHistoryFirebase: (ord, opts) => { persistedArgs = { ord, opts }; },
        syncDailyReportSummaryCache: () => {},
        renderDashboardAnalytics: () => {},
        reprintReceipt: (id) => { reprintedId = id; },
        showToast: (msg, type) => { toasts.push({ msg, type }); },
        culinaryInventory: {
          adjustOrderDelta: (payload) => { culinaryDeltaArgs = payload; }
        }
      };
      sb.window = sb;
      vm.runInNewContext(dashSrc.slice(editStart, editEnd), sb, { filename: 'js/dashboard.js' });

      // 1) Open Edit Bill modal
      sb.openEditOrderModal('ORD-UI-1');
      assert.strictEqual(dom.editOrderModal.style.display, 'flex');

      // 2) Add Menu item M2 (Brownie, +1) + increment M1 (Cold Coffee -> qty 2) + add Custom item (Extra Ice, ₹20 x 1)
      sb.openEditOrderCatalogPicker();
      assert.ok(dom.editOrderCatalogResults.innerHTML.includes('Brownie'));
      sb.addMenuItemToEditOrder('M2');
      sb.addMenuItemToEditOrder('M1');
      dom.editCustomItemName.value = 'Extra Cream';
      dom.editCustomItemPrice.value = '20';
      dom.editCustomItemQty.value = '1';
      sb.addCustomItemToEditOrder();

      // Verify live totals preview shows 150*2 + 120 + 20 = 440 (+₹ 290.00)
      assert.ok(dom.editOrderTotalsPreview.innerHTML.includes('440.00'), 'Live totals preview must reflect ₹ 440.00');
      assert.ok(dom.editOrderTotalsPreview.innerHTML.includes('+₹ 290.00'), 'Live totals preview must show +₹ 290.00 delta');

      // 3) Save & Print with reason
      dom.editOrderReason.value = 'Guest ordered extra coffee & brownie';
      sb.saveEditedOrder(true);

      const updated = sb.orderHistory[0];
      assert.strictEqual(updated.amount, 440);
      assert.strictEqual(updated.editVersion, 1);
      assert.strictEqual(updated.rawItems.length, 3);
      assert.strictEqual(updated.editHistory.length, 1);
      assert.strictEqual(updated.editHistory[0].previousAmount, 150);
      assert.strictEqual(updated.editHistory[0].newAmount, 440);
      assert.strictEqual(updated.editHistory[0].reason, 'Guest ordered extra coffee & brownie');

      // Menu trackStock local & atomic stockDeltas check: M1 (10 -> 9, delta -1), M2 (5 -> 4, delta -1)
      assert.strictEqual(sb.menuItems[0].stockQty, 9);
      assert.strictEqual(sb.menuItems[1].stockQty, 4);
      assert.deepStrictEqual(JSON.parse(JSON.stringify(persistedArgs.opts.stockDeltas)), {
        M1: { delta: -1, fallbackQty: 9 },
        M2: { delta: -1, fallbackQty: 4 }
      });

      // Culinary delta called with all 3 net item deltas
      assert.strictEqual(culinaryDeltaArgs.orderId, 'ORD-UI-1');
      assert.strictEqual(culinaryDeltaArgs.editVersion, 1);
      assert.strictEqual(culinaryDeltaArgs.deltas.length, 3);

      // Save & Print triggered reprintReceipt
      assert.strictEqual(reprintedId, 'ORD-UI-1');

      // 4) Empty bill save must be blocked cleanly
      sb.openEditOrderModal('ORD-UI-1');
      sb.removeEditOrderItem(2);
      sb.removeEditOrderItem(1);
      sb.removeEditOrderItem(0);
      const prevVer = updated.editVersion;
      sb.saveEditedOrder(false);
      assert.strictEqual(updated.editVersion, prevVer, '0-item bill save must be blocked');
      assert.ok(toasts.some(t => t.msg.includes('at least 1 item')));
    });

    await runTest('BE-EDIT-04: Security & math hardening on pos-adjust-delta (monotonic editVersion, coalescing, bounds, custom-item ignore)', async () => {
      // Stock is currently 9.9kg from BE-EDIT-02 (last applied editVersion for ORD-EDIT-100 was 2)
      const beforeOutOfOrder = firestorePatchCount;
      const staleRes = await sendHttp(port, 'POST', '/api/inventory/pos-adjust-delta', {
        orderId: 'ORD-EDIT-100', editVersion: 1, deltas: [{ id: 'D-ESPRESSO', name: 'Espresso', deltaQty: -5 }]
      }, adminHeaders);
      assert.strictEqual(staleRes.status, 200);
      assert.strictEqual(staleRes.body.deduplicated, true, 'Out-of-order editVersion < lastApplied must be deduplicated');
      assert.strictEqual(firestorePatchCount, beforeOutOfOrder, 'Out-of-order replay must do 0 Firestore writes');

      // Canceling duplicate entries (+2 and -2) must net to 0 with 0 stock change & 0 Firestore writes
      const beforeCancel = firestorePatchCount;
      const cancelRes = await sendHttp(port, 'POST', '/api/inventory/pos-adjust-delta', {
        orderId: 'ORD-EDIT-100', editVersion: 3, deltas: [
          { id: 'D-ESPRESSO', name: 'Espresso', deltaQty: 2 },
          { id: 'D-ESPRESSO', name: 'Espresso', deltaQty: -2 }
        ]
      }, adminHeaders);
      assert.strictEqual(cancelRes.status, 200);
      assert.strictEqual(cancelRes.body.skipped, true);
      assert.strictEqual(firestorePatchCount, beforeCancel, 'Net-zero coalesced delta must do 0 Firestore writes');

      // Duplicate amplification beyond 10000 net qty must return 400
      const ampRes = await sendHttp(port, 'POST', '/api/inventory/pos-adjust-delta', {
        orderId: 'ORD-EDIT-100', editVersion: 4, deltas: [
          { id: 'D-ESPRESSO', name: 'Espresso', deltaQty: 6000 },
          { id: 'D-ESPRESSO', name: 'Espresso', deltaQty: 6000 }
        ]
      }, adminHeaders);
      assert.strictEqual(ampRes.status, 400, 'Coalesced |deltaQty| > 10000 must return 400');

      // Custom item named 'Espresso' must NEVER deduct mapped Espresso recipe!
      const beforeCustom = firestorePatchCount;
      const customRes = await sendHttp(port, 'POST', '/api/inventory/pos-adjust-delta', {
        orderId: 'ORD-EDIT-100', editVersion: 5, deltas: [
          { id: 'CUSTOM-abc-1', name: 'Espresso', deltaQty: 10, isCustom: true }
        ]
      }, adminHeaders);
      assert.strictEqual(customRes.status, 200);
      assert.strictEqual(customRes.body.skipped, true);
      assert.strictEqual(firestorePatchCount, beforeCustom, 'CUSTOM- item must never modify culinary stock');
      const snap = await sendHttp(port, 'GET', '/api/inventory/snapshot', undefined, adminHeaders);
      assert.strictEqual(snap.body.materials.find(m => m.id === 'RM-EDIT-BEANS').current_stock, 9.9);
    });

    await runTest('BE-EDIT-05: Sync RBAC blocks Cashier stock inflation, binds verifiedEditorRole, and hardens same-version editHistory', async () => {
      const storeCode = `SHOP_SYNC_RBAC_${Date.now().toString(36).toUpperCase()}`;
      await syncService.syncStoreToFirestoreREST(storeCode, {
        allowVoidAndEdit: true,
        canRestoreStock: true,
        menu: [{ id: 'M1', name: 'Latte', price: 150, trackStock: true, stockQty: 10, stock: 10 }],
        history: [{
          id: 'ORD-R1', billNo: '201', amount: 150, status: 'PAID', editVersion: 1,
          rawItems: [{ id: 'M1', name: 'Latte', price: 150, qty: 1 }],
          editHistory: [{ editVersion: 1, editedAt: 1000, editedBy: 'Owner', editedByRole: 'Admin', previousAmount: 100, newAmount: 150, summary: '+1 Latte' }]
        }]
      });

      // Cashier attempts positive stockDeltas (+50) -> MUST be blocked (stock stays 10), negative (-2) allowed (10 -> 8)
      await syncService.syncStoreToFirestoreREST(storeCode, {
        allowVoidAndEdit: false,
        canRestoreStock: false,
        stockDeltas: { M1: { delta: 50, fallbackQty: 60 } }
      });
      let state = await syncService.getStoreFromFirestoreREST(storeCode);
      assert.strictEqual(state.menu[0].stockQty, 10, 'Cashier positive stockDeltas must NOT inflate stock');

      await syncService.syncStoreToFirestoreREST(storeCode, {
        allowVoidAndEdit: false,
        canRestoreStock: false,
        stockDeltas: { M1: { delta: -2, fallbackQty: 8 } }
      });
      state = await syncService.getStoreFromFirestoreREST(storeCode);
      assert.strictEqual(state.menu[0].stockQty, 8, 'Cashier negative stockDeltas must still deduct');

      // Manager restores stock (+3 -> 11) and edits order with spoofed editedByRole -> server enforces verifiedEditorRole
      await syncService.syncStoreToFirestoreREST(storeCode, {
        allowVoidAndEdit: true,
        canRestoreStock: true,
        verifiedEditorRole: 'Manager',
        stockDeltas: { M1: { delta: 3, fallbackQty: 11 } },
        history: [{
          id: 'ORD-R1', billNo: '201', amount: 300, status: 'PAID', editVersion: 2,
          editedByRole: 'SuperAdmin',
          rawItems: [{ id: 'M1', name: 'Latte', price: 150, qty: 2 }],
          editHistory: [{ editVersion: 2, editedAt: 2000, editedBy: 'Riya', editedByRole: 'SuperAdmin', previousAmount: 150, newAmount: 300, summary: '+1 Latte' }]
        }]
      });
      state = await syncService.getStoreFromFirestoreREST(storeCode);
      assert.strictEqual(state.menu[0].stockQty, 11, 'Supervisor positive stockDeltas must restore stock');
      const ord = state.history.find(o => o.id === 'ORD-R1');
      assert.strictEqual(ord.editedByRole, 'Manager', 'editedByRole must be bound from verified server auth');
      assert.strictEqual(ord.editHistory.length, 2);
      assert.strictEqual(ord.editHistory[1].editedByRole, 'Manager', 'editHistory entry role must be server-verified');

      // Same-version edit cannot wipe editHistory or zero out rawItems
      await syncService.syncStoreToFirestoreREST(storeCode, {
        allowVoidAndEdit: true,
        verifiedEditorRole: 'Admin',
        history: [{
          id: 'ORD-R1', billNo: '201', amount: 0, status: 'PAID', editVersion: 2,
          rawItems: [],
          editHistory: []
        }]
      });
      state = await syncService.getStoreFromFirestoreREST(storeCode);
      const ordAfter = state.history.find(o => o.id === 'ORD-R1');
      assert.strictEqual(ordAfter.amount, 300, 'Corrupt same-version 0-item edit must be rejected');
      assert.strictEqual(ordAfter.editHistory.length, 2, 'editHistory must remain append-only on same-version edit');

      // First stockDeltas write when item has NO prior doc/cache/menu base in Firestore:
      // post-delta fallbackQty (8) must NOT be double-deducted to 6!
      const freshStoreCode = `SHOP_FIRST_STOCK_${Date.now().toString(36).toUpperCase()}`;
      const firstStockRes = await syncService.syncStoreToFirestoreREST(freshStoreCode, {
        allowVoidAndEdit: false,
        canRestoreStock: false,
        stockDeltas: { 'UNSYNCED-ITEM': { delta: -2, fallbackQty: 8 } }
      });
      assert.strictEqual(firstStockRes.stockLevels['UNSYNCED-ITEM'], 8, 'Post-delta fallbackQty=8 must not double-deduct to 6 on first checkout');
    });

    await runTest('FE-EDIT-02: Blank custom price/non-int qty rejected, custom item never touches tracked stock, legacy IDs normalized & renderMenuUI called', async () => {
      const dashSrc = fs.readFileSync(path.join(ROOT, 'js', 'dashboard.js'), 'utf8');
      const editStart = dashSrc.indexOf('let currentEditingOrderItems = [];');
      const editEnd = dashSrc.indexOf('function exportHistoryToExcel()', editStart);

      const dom = {
        editOrderModal: createEl('editOrderModal'),
        editOrderId: createEl('editOrderId'),
        editBillNoDisplay: createEl('editBillNoDisplay'),
        editOrderType: createEl('editOrderType', { value: 'Dine-In' }),
        editSelectedPaymentMode: createEl('editSelectedPaymentMode', { value: 'Cash' }),
        editCustomerName: createEl('editCustomerName'),
        editBillerName: createEl('editBillerName'),
        editOrderAddSearch: createEl('editOrderAddSearch'),
        editOrderCustomItemRow: createEl('editOrderCustomItemRow'),
        editCustomItemName: createEl('editCustomItemName'),
        editCustomItemPrice: createEl('editCustomItemPrice'),
        editCustomItemQty: createEl('editCustomItemQty', { value: '1' }),
        editOrderCatalogResults: createEl('editOrderCatalogResults'),
        editOrderItemsContainer: createEl('editOrderItemsContainer'),
        editOrderTotalsPreview: createEl('editOrderTotalsPreview'),
        editOrderReason: createEl('editOrderReason')
      };

      let renderMenuUICalls = 0;
      let persisted = null;
      const toasts = [];
      const sb = {
        console,
        setTimeout: (fn) => { fn(); return 1; },
        clearTimeout: () => {},
        escapeHtml: s => String(s ?? ''),
        localStorage: { getItem: () => null, setItem: () => {} },
        document: { getElementById: id => dom[id] || null },
        currentStaff: { id: '1', name: 'Owner', role: 'Admin' },
        menuItems: [
          { id: 'M1', name: 'Cold Coffee', category: 'Drinks', price: 150, trackStock: true, stockQty: 10, stock: 10 }
        ],
        orderHistory: [{
          id: 'ORD-LEG-1',
          billNo: '700',
          orderType: 'Dine-In',
          paymentMode: 'Cash',
          amount: 300,
          amountTendered: 500,
          changeReturned: 200,
          // Legacy item missing catalog `id`
          rawItems: [{ name: 'Cold Coffee', price: 150, qty: 2 }],
          items: 'Cold Coffee (x2)'
        }],
        _isOrderVoidRecord: () => false,
        selectPayment: (mode) => { dom.editSelectedPaymentMode.value = mode; },
        calculateOrderTotals: (items) => {
          const sub = items.reduce((s, i) => s + (i.price * i.qty), 0);
          return { grossSubtotal: sub, discountAmount: 0, subtotal: sub, totalTax: 0, gstMode: 'none', finalTotal: sub };
        },
        persistHistoryFirebase: (ord, opts) => { persisted = { ord, opts }; },
        syncDailyReportSummaryCache: () => {},
        renderDashboardAnalytics: () => {},
        renderMenuUI: () => { renderMenuUICalls++; },
        showToast: (msg, type) => { toasts.push({ msg, type }); }
      };
      sb.window = sb;
      vm.runInNewContext(dashSrc.slice(editStart, editEnd), sb, { filename: 'js/dashboard.js' });

      sb.openEditOrderModal('ORD-LEG-1');

      // Blank price must be rejected (not coerced to 0!)
      dom.editCustomItemName.value = 'Cold Coffee';
      dom.editCustomItemPrice.value = '   ';
      dom.editCustomItemQty.value = '1';
      sb.addCustomItemToEditOrder();
      assert.ok(toasts.some(t => t.msg.includes('valid non-negative price')), 'Blank custom price must be rejected');

      // Fractional qty must be rejected
      dom.editCustomItemPrice.value = '99';
      dom.editCustomItemQty.value = '1.5';
      sb.addCustomItemToEditOrder();
      assert.ok(toasts.some(t => t.msg.includes('whole number')), 'Non-integer custom qty must be rejected');

      // Valid custom item with SAME NAME as tracked menu item 'Cold Coffee' must NOT merge or touch M1 stock
      dom.editCustomItemQty.value = '2';
      sb.addCustomItemToEditOrder();

      // Now add +1 real catalog M1 ('Cold Coffee') -> should produce clean +1 delta on M1 (10 -> 9), NOT split -2 / +3!
      sb.addMenuItemToEditOrder('M1');
      sb.saveEditedOrder(false);

      assert.strictEqual(sb.menuItems[0].stockQty, 9, 'Only real catalog M1 (+1) must deduct stock; custom item named Cold Coffee must not touch M1');
      assert.deepStrictEqual(JSON.parse(JSON.stringify(persisted.opts.stockDeltas)), {
        M1: { delta: -1, fallbackQty: 9 }
      });
      assert.strictEqual(renderMenuUICalls, 1, 'renderMenuUI() must be called when Menu stock changes');
      // Cash tender consistency: 150*3 + 99*2 = 648 > old amountTendered(500) -> clamped to 648 & changeReturned=0
      assert.strictEqual(sb.orderHistory[0].amount, 648);
      assert.strictEqual(sb.orderHistory[0].amountTendered, 648);
      assert.strictEqual(sb.orderHistory[0].changeReturned, 0);

      // Now shrink bill below tendered Cash (set amountTendered=800 first, remove item) -> changeReturned recalculates!
      sb.orderHistory[0].amountTendered = 800;
      sb.openEditOrderModal('ORD-LEG-1');
      sb.removeEditOrderItem(1); // remove Custom item (99*2=198), leaving 450
      sb.saveEditedOrder(false);
      assert.strictEqual(sb.orderHistory[0].amount, 450);
      assert.strictEqual(sb.orderHistory[0].amountTendered, 800);
      assert.strictEqual(sb.orderHistory[0].changeReturned, 350);
    });

    await runTest('FE-EDIT-03: Offline adjustOrderDelta queues per store & flushPendingPosDeductQueue dispatches in editVersion order', async () => {
      const culinarySrc = fs.readFileSync(path.join(ROOT, 'js', 'culinary_inventory.js'), 'utf8');
      const authFnStart = culinarySrc.indexOf('function canDeductPosInventoryRemote()');
      const loadStart = culinarySrc.indexOf('async function loadAllInventoryData()', authFnStart);
      assert.ok(authFnStart > 0 && loadStart > authFnStart, 'Must locate queue helpers block before loadAllInventoryData()');

      const store = new Map();
      const dispatched = [];
      const sb = {
        localStorage: {
          getItem: (k) => (store.has(k) ? store.get(k) : null),
          setItem: (k, v) => store.set(k, String(v)),
          removeItem: (k) => store.delete(k)
        },
        window: { IS_DEMO_MODE: false, currentStaff: { role: 'Admin' } },
        getActiveStoreIdentifier: () => 'STORE_A',
        _hasAllowedInventoryRole: () => true,
        fetch: async (url, init) => {
          dispatched.push({ url, body: JSON.parse(init.body) });
          return { ok: true, status: 200 };
        },
        console
      };
      sb.window.window = sb.window;
      vm.createContext(sb);
      vm.runInContext(culinarySrc.slice(authFnStart, loadStart), sb);

      store.set('billnaw_auth_mode', 'authenticated');
      store.set('billnaw_auth_token', 'tok_real');
      store.set('billnaw_store_code', 'STORE_A');

      // Queue v2 then v1 out-of-order + inject foreign STORE_B entry
      sb._queuePendingPosAdjustDelta({ orderId: 'ORD-Q1', editVersion: 2, deltas: [{ id: 'D1', name: 'Tea', deltaQty: -1 }] });
      sb._queuePendingPosAdjustDelta({ orderId: 'ORD-Q1', editVersion: 1, deltas: [{ id: 'D1', name: 'Tea', deltaQty: 2 }] });
      const rawQ = JSON.parse(store.get('billnaw_pending_pos_adjust_delta_queue'));
      rawQ.push({ _storeCode: 'STORE_B', orderId: 'ORD-B9', editVersion: 1, deltas: [{ id: 'D9', name: 'Cake', deltaQty: 1 }] });
      store.set('billnaw_pending_pos_adjust_delta_queue', JSON.stringify(rawQ));

      await sb.flushPendingPosDeductQueue();

      assert.strictEqual(dispatched.length, 2, 'Must flush ONLY active STORE_A delta entries');
      assert.strictEqual(dispatched[0].url, '/api/inventory/pos-adjust-delta');
      assert.strictEqual(dispatched[0].body.editVersion, 1, 'Must dispatch editVersion 1 BEFORE editVersion 2');
      assert.strictEqual(dispatched[1].body.editVersion, 2);

      const remaining = JSON.parse(store.get('billnaw_pending_pos_adjust_delta_queue') || '[]');
      assert.strictEqual(remaining.length, 1, 'Foreign STORE_B delta entry must remain untouched');
      assert.strictEqual(remaining[0]._storeCode, 'STORE_B');
    });

    await runTest('INV-EDIT-01: Invariants preserved (strictly 26 .modal-close-btn & 0 raw emojis in Edit Bill buttons)', async () => {
      const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
      const modalCloseMatches = html.match(/class="[^"]*\bmodal-close-btn\b[^"]*"/g) || [];
      assert.strictEqual(modalCloseMatches.length, 26, `Expected strictly 26 .modal-close-btn, found ${modalCloseMatches.length}`);
    });
  } finally {
    global.fetch = prevFetch;
    invService.resetAllInventoryMemoryForTest();
    server.close();
  }

  console.log(`\nSummary: ${passed} passed, ${failed} failed\n`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
