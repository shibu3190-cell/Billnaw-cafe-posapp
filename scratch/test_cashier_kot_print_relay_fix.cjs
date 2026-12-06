'use strict';

/**
 * scratch/test_cashier_kot_print_relay_fix.cjs
 * Regression tests for the SHOP_ABHIJITMODAK Cashier Cloud KOT Print & Sync bug:
 *  - KOT-FIX-01: processCloudKotJob accepts ServiceResult ({ data: { printed: true }, error: null }) without false "Dispatch returned failure"
 *  - KOT-FIX-02: processCloudKotJob routes to connected printer1 (singlePrinterMode or fallback) via isPrinterReady without browser fallback misfire
 *  - KOT-FIX-03: processCloudKotJob populates #print-kot (XSS-escaped) and calls executeHtmlPrint('print-kot') on BROWSER_DIALOG / SYSTEM_DIALOG
 *  - KOT-FIX-04: processCloudKotJob propagates real errorResult('WRITE_FAILED', ...) messages to completePrintJob
 *  - KOT-FIX-05: pairPrinterSlot (USB) and testPrinterSlot handle ServiceResult ({ data, error: null }) cleanly
 *  - KOT-FIX-06: clearTable() cancels matching KOTs case-insensitively and syncs updated kots to backend
 *  - KOT-FIX-07: KotService.getActiveKots() never stamps multiple synthetic KOT-TBL-* entries with duplicate kotDisplayNo
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { pathToFileURL } = require('url');

const ROOT = path.resolve(__dirname, '..');
const posCode = fs.readFileSync(path.join(ROOT, 'js', 'pos.js'), 'utf8');

function createPosSandbox(overrides = {}) {
  const storage = new Map();
  const elements = new Map();
  const toasts = [];
  const dispatchedSyncs = [];
  const htmlPrintCalls = [];

  const getEl = (id) => {
    if (!elements.has(id)) {
      elements.set(id, {
        id,
        value: '',
        textContent: '',
        innerText: '',
        innerHTML: '',
        checked: false,
        disabled: false,
        style: { display: '' },
        classList: { add() {}, remove() {}, contains: () => false },
        querySelector: () => null,
        querySelectorAll: () => []
      });
    }
    return elements.get(id);
  };

  const sandbox = {
    console: { log() {}, info() {}, warn() {}, error() {}, debug() {} },
    setTimeout: (fn) => { return 0; },
    clearTimeout() {},
    setInterval: () => 0,
    clearInterval() {},
    TextEncoder,
    Uint8Array,
    Date,
    Math,
    JSON,
    Map,
    Set,
    Array,
    Object,
    String,
    Number,
    Boolean,
    Promise,
    CustomEvent: function CustomEvent(type, init) { this.type = type; this.detail = init?.detail; },
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k)
    },
    document: {
      readyState: 'complete',
      body: { classList: { add() {}, remove() {}, contains: () => false } },
      getElementById: getEl,
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener() {}
    },
    addEventListener() {},
    dispatchEvent() {},
    confirm: () => true,
    alert() {},
    showToast: (msg, type) => toasts.push({ msg: String(msg), type: type || 'info' }),
    escapeHtml: (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;' }[c])),
    executeHtmlPrint: async (divId) => { htmlPrintCalls.push(divId); },
    getActiveStoreIdentifier: () => 'SHOP_ABHIJITMODAK',
    getOrCreateDeviceId: () => 'DEV_CASHIER_01',
    getTableName: (id) => `T-${id}`,
    persistTables: () => {},
    syncTableUI: () => {},
    updateCartUI: () => {},
    syncMenuUIQuantities: () => {},
    dispatchBackendStoreSync: async (payload, immediate) => { dispatchedSyncs.push({ payload, immediate: Boolean(immediate) }); return true; },
    tablesInfo: {},
    activeTable: 11,
    shopProfile: { id: 'SHOP_ABHIJITMODAK', name: 'Billnaw' },
    currentStaff: { id: 2, name: 'Gourab', role: 'Cashier' },
    posPrinters: {},
    printCharacteristic: null,
    ...overrides
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;

  vm.createContext(sandbox);
  vm.runInContext(posCode, sandbox, { filename: 'js/pos.js' });
  // Re-attach test spies after js/pos.js defines top-level functions
  sandbox.executeHtmlPrint = async (divId) => { htmlPrintCalls.push(divId); };
  sandbox.window.executeHtmlPrint = sandbox.executeHtmlPrint;
  sandbox.syncTableUI = () => {};
  sandbox.updateCartUI = () => {};
  sandbox.persistTables = () => {};
  sandbox.syncMenuUIQuantities = () => {};
  return { sandbox, storage, elements, getEl, toasts, dispatchedSyncs, htmlPrintCalls };
}

async function run() {
  let passed = 0;
  let failed = 0;

  async function test(name, fn) {
    try {
      await fn();
      console.log(`  ✅ PASS: ${name}`);
      passed++;
    } catch (err) {
      console.error(`  ❌ FAIL: ${name}\n     ${err && err.message ? err.message : err}`);
      failed++;
    }
  }

  console.log('========================================================================');
  console.log('🧪 REGRESSION SUITE: CASHIER CLOUD KOT PRINT RELAY & SYNC FIXES');
  console.log('========================================================================');

  await test('KOT-FIX-01: processCloudKotJob succeeds on real ServiceResult ({ data: { printed: true }, error: null }) without false failure', async () => {
    const dispatchCalls = [];
    const completeCalls = [];
    const { sandbox, toasts } = createPosSandbox({
      ThermalPrinterBridge: {
        routing: { defaultKotPrinter: 'printer2', defaultReceiptPrinter: 'printer1', singlePrinterMode: false },
        printers: {
          printer1: { transport: 'BLUETOOTH', status: 'CONNECTED', characteristic: { writeValue: async () => {} }, paperWidth: '80mm' },
          printer2: { transport: 'BLUETOOTH', status: 'CONNECTED', characteristic: { writeValue: async () => {} }, paperWidth: '58mm' }
        },
        isPrinterReady: (slot) => slot === 'printer2' || slot === 'printer1',
        generateEscPosCommands: () => new Uint8Array([0x1B, 0x40]),
        dispatchToPrinterSlot: async (slot, bytes, opts) => {
          dispatchCalls.push({ slot, opts });
          // Real ServiceResult shape from src/core/error-handler.js (NO .success property!)
          return { data: { printed: true, method: 'BLUETOOTH_ESC_POS', slot }, error: null, offlineQueued: false };
        },
        claimPrintJob: async () => ({
          id: 'job_kot_76',
          kotId: 'KOT-76-9EEA',
          kotDisplayNo: 'KOT #76',
          tableNo: 'T-11',
          billerName: 'Am',
          billerRole: 'Floor Server',
          items: [{ name: 'Black Coffee', qty: 1 }],
          createdAt: new Date().toISOString()
        }),
        completePrintJob: async (db, shopId, jobId, success, error) => {
          completeCalls.push({ jobId, success, error });
          return { status: success ? 'printed' : 'queued' };
        }
      }
    });

    const res = await sandbox.processCloudKotJob({ id: 'job_kot_76', tableNo: 'T-11', createdAt: new Date().toISOString() }, 'SHOP_ABHIJITMODAK');
    assert.strictEqual(res.success, true, `Expected success: true, got ${JSON.stringify(res)}`);
    assert.strictEqual(res.status, 'printed', `Expected status: printed, got ${res.status}`);
    assert.strictEqual(res.error, null, `Expected error: null, got ${res.error}`);
    assert.strictEqual(dispatchCalls.length, 1, `Must dispatch ONCE (no double-print to fallback slot), got ${dispatchCalls.length}`);
    assert.strictEqual(dispatchCalls[0].slot, 'printer2');
    assert.strictEqual(completeCalls.length, 1);
    assert.strictEqual(completeCalls[0].success, true);
    assert.strictEqual(completeCalls[0].error, null);
    assert.ok(!toasts.some(t => t.msg.includes('Dispatch returned failure')), 'Must never toast Dispatch returned failure on successful print');
  });

  await test('KOT-FIX-02: processCloudKotJob routes to connected printer1 when printer2 is disconnected (and honors singlePrinterMode)', async () => {
    const dispatchCalls = [];
    const { sandbox } = createPosSandbox({
      ThermalPrinterBridge: {
        routing: { defaultKotPrinter: 'printer2', defaultReceiptPrinter: 'printer1', singlePrinterMode: false },
        printers: {
          printer1: { transport: 'BLUETOOTH', status: 'DISCONNECTED', characteristic: { writeValue: async () => {} }, paperWidth: '80mm' },
          printer2: { transport: 'BLUETOOTH', status: 'DISCONNECTED', characteristic: null, paperWidth: '58mm' }
        },
        isPrinterReady: (slot) => slot === 'printer1',
        generateEscPosCommands: () => new Uint8Array([0x1B, 0x40]),
        dispatchToPrinterSlot: async (slot, bytes, opts) => {
          dispatchCalls.push({ slot, opts });
          if (slot === 'printer1') {
            return { data: { printed: true, method: 'BLUETOOTH_ESC_POS', slot: 'printer1' }, error: null, offlineQueued: false };
          }
          return { data: null, error: { code: 'PRINTER_UNAVAILABLE', message: 'printer2 offline' }, offlineQueued: false };
        },
        claimPrintJob: async () => ({
          id: 'job_kot_fallback',
          tableNo: 'T2',
          items: [{ name: 'Green Tea', qty: 1 }],
          createdAt: new Date().toISOString()
        }),
        completePrintJob: async (db, shopId, jobId, success, error) => ({ status: success ? 'printed' : 'queued', error })
      }
    });

    const res = await sandbox.processCloudKotJob({ id: 'job_kot_fallback', tableNo: 'T2', createdAt: new Date().toISOString() }, 'SHOP_ABHIJITMODAK');
    assert.strictEqual(res.success, true, `Fallback to ready printer1 must succeed, got ${JSON.stringify(res)}`);
    assert.strictEqual(dispatchCalls.length, 1, 'Should route directly to ready printer1 without wasting a call on disconnected printer2');
    assert.strictEqual(dispatchCalls[0].slot, 'printer1');
    assert.strictEqual(dispatchCalls[0].opts?.skipBrowserFallback, true, 'Hardware printer slot must pass skipBrowserFallback: true');
  });

  await test('KOT-FIX-03: processCloudKotJob populates #print-kot (XSS-escaped) and triggers executeHtmlPrint on BROWSER_DIALOG', async () => {
    const completeCalls = [];
    const { sandbox, getEl, htmlPrintCalls } = createPosSandbox({
      ThermalPrinterBridge: {
        routing: { defaultKotPrinter: 'printer2', defaultReceiptPrinter: 'printer1', singlePrinterMode: true },
        printers: {
          printer1: { transport: 'SYSTEM_DIALOG', status: 'CONNECTED', paperWidth: '80mm' },
          printer2: { transport: 'BLUETOOTH', status: 'DISCONNECTED', paperWidth: '58mm' }
        },
        isPrinterReady: (slot) => slot === 'printer1',
        generateEscPosCommands: () => new Uint8Array([0x1B, 0x40]),
        dispatchToPrinterSlot: async (slot) => ({
          data: { printed: true, method: 'BROWSER_DIALOG', slot },
          error: null,
          offlineQueued: false
        }),
        claimPrintJob: async () => ({
          id: 'job_kot_sysdialog',
          kotId: 'KOT-77-9EEA',
          kotDisplayNo: 'KOT #77',
          tableNo: 'T-11',
          billerName: 'Am',
          billerRole: 'Floor Server',
          isAddon: true,
          items: [{ name: 'Tea <img src=x onerror=alert(1)>', qty: 2 }],
          createdAt: new Date().toISOString()
        }),
        completePrintJob: async (db, shopId, jobId, success, error) => {
          completeCalls.push({ jobId, success, error });
          return { status: success ? 'printed' : 'queued' };
        }
      }
    });

    const res = await sandbox.processCloudKotJob({ id: 'job_kot_sysdialog', tableNo: 'T-11', createdAt: new Date().toISOString() }, 'SHOP_ABHIJITMODAK');
    assert.strictEqual(res.success, true, `SYSTEM_DIALOG cloud KOT must succeed, got ${JSON.stringify(res)}`);
    assert.deepStrictEqual(htmlPrintCalls, ['print-kot'], 'Must invoke executeHtmlPrint("print-kot") for BROWSER_DIALOG');
    assert.strictEqual(getEl('printKotTableNo').innerText, 'T-11');
    assert.strictEqual(getEl('printKotDisplayNo').innerText, 'KOT #77');
    assert.ok(getEl('printKotItems').innerHTML.includes('&lt;img'), 'Item HTML must be escaped against XSS');
    assert.ok(!getEl('printKotItems').innerHTML.includes('<img'), 'Raw script/img tag must never appear in #printKotItems');
    assert.strictEqual(completeCalls[0].success, true);
  });

  await test('KOT-FIX-04: processCloudKotJob propagates real errorResult message when hardware print fails', async () => {
    const completeCalls = [];
    const { sandbox } = createPosSandbox({
      ThermalPrinterBridge: {
        routing: { defaultKotPrinter: 'printer2', defaultReceiptPrinter: 'printer1', singlePrinterMode: false },
        printers: {
          printer1: { transport: 'BLUETOOTH', status: 'DISCONNECTED', paperWidth: '80mm' },
          printer2: { transport: 'BLUETOOTH', status: 'CONNECTED', characteristic: { writeValue: async () => {} }, paperWidth: '58mm' }
        },
        isPrinterReady: (slot) => slot === 'printer2',
        generateEscPosCommands: () => new Uint8Array([0x1B, 0x40]),
        dispatchToPrinterSlot: async () => ({
          data: null,
          error: { code: 'WRITE_FAILED', message: 'GATT server disconnected' },
          offlineQueued: false
        }),
        claimPrintJob: async () => ({
          id: 'job_kot_err',
          tableNo: 'T2',
          items: [{ name: 'Espresso', qty: 1 }],
          createdAt: new Date().toISOString()
        }),
        completePrintJob: async (db, shopId, jobId, success, error) => {
          completeCalls.push({ jobId, success, error });
          return { status: 'queued' };
        }
      }
    });

    const res = await sandbox.processCloudKotJob({ id: 'job_kot_err', tableNo: 'T2', createdAt: new Date().toISOString() }, 'SHOP_ABHIJITMODAK');
    assert.strictEqual(res.success, false);
    assert.strictEqual(res.error, 'GATT server disconnected');
    assert.strictEqual(completeCalls[0].success, false);
    assert.strictEqual(completeCalls[0].error, 'GATT server disconnected');
  });

  await test('KOT-FIX-05: pairPrinterSlot (USB) and testPrinterSlot treat real ServiceResult ({ data, error: null }) as success', async () => {
    const { sandbox, getEl, toasts } = createPosSandbox({
      ThermalPrinterBridge: {
        printers: {
          printer1: { transport: 'USB', status: 'CONNECTED', paperWidth: '80mm', device: {} },
          printer2: { transport: 'BLUETOOTH', status: 'DISCONNECTED', paperWidth: '58mm' }
        },
        routing: { defaultReceiptPrinter: 'printer1', defaultKotPrinter: 'printer2' },
        isPrinterReady: (slot) => slot === 'printer1',
        connectUsbPrinter: async () => ({ data: { connected: true, slot: 'printer1' }, error: null, offlineQueued: false }),
        generateEscPosCommands: () => new Uint8Array([0x1B, 0x40]),
        dispatchToPrinterSlot: async (slot) => ({ data: { printed: true, method: 'WEBUSB_ESC_POS', slot }, error: null, offlineQueued: false })
      }
    });

    getEl('printer1Transport').value = 'USB';
    await sandbox.pairPrinterSlot('printer1');
    assert.ok(toasts.some(t => t.msg.includes('USB Printer connected') && t.type === 'success'), `Expected USB success toast, got ${JSON.stringify(toasts)}`);

    toasts.length = 0;
    await sandbox.testPrinterSlot('printer1');
    assert.ok(toasts.some(t => t.msg.includes('Test print dispatched') && t.type === 'success'), `Expected Test Print success toast, got ${JSON.stringify(toasts)}`);
  });

  await test('KOT-FIX-06: clearTable() cancels matching KOTs case-insensitively and syncs kots to backend', async () => {
    const { sandbox, storage, dispatchedSyncs } = createPosSandbox({
      activeTable: 11,
      tablesInfo: { 11: { items: [{ id: 1, name: 'Coffee', qty: 1 }], status: 'kot' } }
    });
    storage.set('billnaw_active_kots', JSON.stringify([
      { kot_id: 'KOT-76-9EEA', table_id: 't-11', status: 'PENDING', items: [{ name: 'Coffee', quantity: 1 }] },
      { kot_id: 'KOT-99-9EEA', table_id: 'T-4', status: 'PENDING', items: [{ name: 'Tea', quantity: 1 }] }
    ]));

    sandbox.clearTable();
    const updated = JSON.parse(storage.get('billnaw_active_kots'));
    const kot11 = updated.find(k => k.kot_id === 'KOT-76-9EEA');
    const kot4 = updated.find(k => k.kot_id === 'KOT-99-9EEA');
    assert.strictEqual(kot11.status, 'CANCELLED', 'Cleared table KOT must transition to CANCELLED even with lowercase table_id');
    assert.strictEqual(kot4.status, 'PENDING', 'Unrelated table KOT must stay PENDING');
    assert.ok(dispatchedSyncs.some(d => d.immediate === true && Array.isArray(d.payload.kots) && d.payload.kots.length <= 50 && d.payload.kots.some(k => k.kot_id === 'KOT-76-9EEA' && k.status === 'CANCELLED')),
      `clearTable() must sync cancelled kots immediately & capped at 50! Got: ${JSON.stringify(dispatchedSyncs)}`);
  });

  await test('KOT-FIX-07: getActiveKOTs() assigns unique sequential display numbers across successive calls', async () => {
    const store = new Map();
    global.localStorage = {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k)
    };
    global.window = {
      tablesInfo: {
        7: { status: 'kot', items: [{ name: 'Pulao', qty: 1, qtyKotPrinted: 0 }], savedTime: Date.now() },
        9: { status: 'kot', items: [{ name: 'Biryani', qty: 2, qtyKotPrinted: 0 }], savedTime: Date.now() }
      },
      getTableName: (k) => `T-${k}`,
      peekNextKotNumber: () => 73
    };
    const kotMod = await import(pathToFileURL(path.join(ROOT, 'src', 'features', 'kot', 'kot.service.js')).href);
    const res1 = await kotMod.getActiveKOTs();
    assert.strictEqual((res1.data || []).length, 2);

    // Second call with a brand-new occupied table (peekNextKotNumber still returns 73)
    global.window.tablesInfo[15] = { status: 'kot', items: [{ name: 'Kadai Chicken', qty: 1, qtyKotPrinted: 0 }], savedTime: Date.now() };
    const res2 = await kotMod.getActiveKOTs();
    const kots = res2.data || [];
    assert.strictEqual(kots.length, 3, `Expected 3 synthetic KOTs, got ${kots.length}`);
    const displayNos = kots.map(k => k.kotDisplayNo);
    const uniqueNos = new Set(displayNos);
    assert.strictEqual(uniqueNos.size, 3, `Synthetic KOT display numbers must be unique across successive calls, got: ${JSON.stringify(displayNos)}`);
  });

  await test('KOT-FIX-08: testPrinterSlot passes skipBrowserFallback for hardware and populates #print-kot for SYSTEM_DIALOG', async () => {
    const dispatchCalls = [];
    const { sandbox, getEl, htmlPrintCalls, toasts } = createPosSandbox({
      ThermalPrinterBridge: {
        printers: {
          printer1: { transport: 'BLUETOOTH', status: 'DISCONNECTED', paperWidth: '80mm' },
          printer2: { transport: 'SYSTEM_DIALOG', status: 'CONNECTED', paperWidth: '58mm' }
        },
        routing: { defaultReceiptPrinter: 'printer1', defaultKotPrinter: 'printer2' },
        isPrinterReady: (slot) => slot === 'printer2',
        generateEscPosCommands: () => new Uint8Array([0x1B, 0x40]),
        dispatchToPrinterSlot: async (slot, bytes, opts) => {
          dispatchCalls.push({ slot, opts });
          if (slot === 'printer1') return { data: null, error: { code: 'PRINTER_UNAVAILABLE', message: 'Bluetooth offline' }, offlineQueued: false };
          return { data: { printed: true, method: 'BROWSER_DIALOG', slot }, error: null, offlineQueued: false };
        }
      }
    });

    await sandbox.testPrinterSlot('printer1');
    assert.strictEqual(dispatchCalls[0].opts?.skipBrowserFallback, true, 'Hardware test print must pass skipBrowserFallback: true');
    assert.ok(toasts.some(t => t.msg.includes('failed: Bluetooth offline')), 'Disconnected hardware test must report failure');

    await sandbox.testPrinterSlot('printer2');
    assert.strictEqual(dispatchCalls[1].opts?.skipBrowserFallback, false, 'SYSTEM_DIALOG test print allows browser dialog');
    assert.deepStrictEqual(htmlPrintCalls, ['print-kot'], 'SYSTEM_DIALOG KOT test must call executeHtmlPrint("print-kot")');
    assert.strictEqual(getEl('printKotDisplayNo').textContent, 'TEST-KOT', 'Must populate #print-kot test payload before printing');
  });

  await test('KOT-FIX-09: processCloudKotJob rejects billing/non-KOT payloads and pins printer1 in singlePrinterMode', async () => {
    const dispatchCalls = [];
    const { sandbox } = createPosSandbox({
      ThermalPrinterBridge: {
        routing: { defaultKotPrinter: 'printer2', defaultReceiptPrinter: 'printer1', singlePrinterMode: true },
        printers: {
          printer1: { transport: 'BLUETOOTH', status: 'CONNECTED', characteristic: { writeValue: async () => {} }, paperWidth: '80mm' },
          printer2: { transport: 'SYSTEM_DIALOG', status: 'CONNECTED', paperWidth: '58mm' }
        },
        isPrinterReady: (slot) => slot === 'printer1' || slot === 'printer2',
        generateEscPosCommands: () => new Uint8Array([0x1B, 0x40]),
        dispatchToPrinterSlot: async (slot) => {
          dispatchCalls.push(slot);
          return { data: null, error: { code: 'WRITE_FAILED', message: 'BLE drop' }, offlineQueued: false };
        },
        claimPrintJob: async () => ({ id: 'job_sp', tableNo: 'T1', items: [{ name: 'Tea', qty: 1 }], createdAt: new Date().toISOString() }),
        completePrintJob: async () => ({ status: 'queued' })
      }
    });

    // Consumer-side KOT-only guard rejects billing payload immediately
    const badRes = await sandbox.processCloudKotJob({ id: 'job_bill', jobType: 'RECEIPT', billNo: 1080, amount: 500 }, 'SHOP_ABHIJITMODAK');
    assert.strictEqual(badRes.success, false);
    assert.strictEqual(badRes.error, 'Forbidden non-KOT payload');
    assert.strictEqual(dispatchCalls.length, 0, 'Must never dispatch non-KOT/billing job');

    // Single Printer Mode failure on printer1 MUST NOT leak fallback to printer2
    const spRes = await sandbox.processCloudKotJob({ id: 'job_sp', jobType: 'KOT', tableNo: 'T1', createdAt: new Date().toISOString() }, 'SHOP_ABHIJITMODAK');
    assert.strictEqual(spRes.success, false);
    assert.deepStrictEqual(dispatchCalls, ['printer1'], `singlePrinterMode must NEVER fall back to printer2, got: ${JSON.stringify(dispatchCalls)}`);
  });

  console.log('\n========================================================================');
  console.log(`📊 CASHIER KOT FIX SUMMARY: ${passed} Passed, ${failed} Failed`);
  console.log('========================================================================');
  if (failed > 0) process.exit(1);
}

run().catch(err => {
  console.error('Fatal test error:', err);
  process.exit(1);
});
