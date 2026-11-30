/**
 * TDD Suite (RED -> GREEN):
 * 1. WhatsApp Invoice Share Return Freeze & UI Recovery (Checkout, Invoice Modal, PWA Resume)
 * 2. Low-Network AbortController Timeout & Sync Recovery
 * 3. Rush-Hour / Low-RAM Menu O(1) Qty Sync, Passive Touch Scroll, & Inventory Lazy Boot
 * 4. Role-Safe Sync Sanitization (Zero Pre-Auth/Role-Boundary 403 Storms)
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`  PASS: ${name}`);
    passed++;
  } catch (err) {
    console.error(`  FAIL: ${name}\n    -> ${err.message}`);
    failed++;
  }
}

async function asyncTest(name, fn) {
  try {
    await fn();
    console.log(`  PASS: ${name}`);
    passed++;
  } catch (err) {
    console.error(`  FAIL: ${name}\n    -> ${err.message}`);
    failed++;
  }
}

function makeEl(id = '', tag = 'DIV') {
  const classes = new Set();
  const attrs = new Map();
  const children = [];
  return {
    id,
    tagName: tag,
    value: '',
    innerText: '',
    textContent: '',
    innerHTML: '',
    disabled: false,
    scrollTop: 0,
    style: { display: 'none' },
    dataset: {},
    children,
    classList: {
      add: (...c) => c.forEach(x => classes.add(x)),
      remove: (...c) => c.forEach(x => classes.delete(x)),
      toggle: (c, force) => {
        if (force === true) { classes.add(c); return true; }
        if (force === false) { classes.delete(c); return false; }
        if (classes.has(c)) { classes.delete(c); return false; }
        classes.add(c); return true;
      },
      contains: (c) => classes.has(c)
    },
    get className() { return Array.from(classes).join(' '); },
    set className(v) { classes.clear(); String(v || '').split(/\s+/).filter(Boolean).forEach(x => classes.add(x)); },
    setAttribute(k, v) { attrs.set(String(k), String(v)); },
    getAttribute(k) { return attrs.has(String(k)) ? attrs.get(String(k)) : null; },
    removeAttribute(k) { attrs.delete(String(k)); },
    focus() { this._focused = true; },
    blur() { this._blurred = true; },
    appendChild(child) { children.push(child); return child; },
    remove() {},
    addEventListener() {},
    removeEventListener() {},
    closest() { return null; },
    querySelector() { return null; },
    querySelectorAll() { return []; }
  };
}

async function run() {
  console.log('====================================================================');
  console.log('TDD SUITE: WHATSAPP RETURN FREEZE, LOW-RAM MENU & LOW-NETWORK SYNC');
  console.log('====================================================================\n');

  const coreSrc = fs.readFileSync(path.join(ROOT, 'js', 'core.js'), 'utf8');
  const posSrc = fs.readFileSync(path.join(ROOT, 'js', 'pos.js'), 'utf8');
  const menuSrc = fs.readFileSync(path.join(ROOT, 'js', 'menu.js'), 'utf8');
  const invSrc = fs.readFileSync(path.join(ROOT, 'js', 'culinary_inventory.js'), 'utf8');
  const swRegSrc = fs.readFileSync(path.join(ROOT, 'js', 'sw-register.js'), 'utf8');
  const modalsCss = fs.readFileSync(path.join(ROOT, 'css', 'modals.css'), 'utf8');

  // ------------------------------------------------------------------
  // 1. WHATSAPP RETURN FREEZE PREVENTION (js/pos.js)
  // ------------------------------------------------------------------
  await asyncTest('1. executeHtmlPrint never hangs if print() throws or doc.open fails, always clears printing-kot and protects hidden-tab focus', async () => {
    const els = new Map();
    const reg = (id, tag = 'DIV') => { const e = makeEl(id, tag); els.set(id, e); return e; };
    reg('print-receipt').innerHTML = '<div>Bill #1001</div>';
    const iframeEl = reg('print-iframe', 'IFRAME');
    let printAttempted = 0;
    let iframeFocused = false;
    let parentFocused = false;
    iframeEl.contentWindow = {
      document: {
        open() {},
        write() {},
        close() {}
      },
      focus() { iframeFocused = true; throw new Error('Simulated background WebView focus block'); },
      print() { printAttempted++; throw new Error('Simulated print failure'); }
    };

    const bodyEl = makeEl('body', 'BODY');
    const docListeners = new Map();
    const sb = {
      console, Date, Math, JSON, Number, String, Boolean, Array, Object, Set, Map, RegExp, Promise,
      setTimeout, clearTimeout, setInterval: () => 0, clearInterval: () => {},
      escapeHtml: (s) => String(s ?? ''),
      shopProfile: { showQr: false, upiId: '' },
      tablesInfo: {},
      orderHistory: [],
      menuItems: [],
      customersList: [],
      activeTable: 1,
      localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      sessionStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      navigator: { onLine: true },
      document: {
        hidden: false,
        visibilityState: 'visible',
        body: bodyEl,
        activeElement: null,
        getElementById: (id) => els.get(id) || null,
        querySelector: () => null,
        querySelectorAll: () => [],
        createElement: (t) => makeEl('dyn', t.toUpperCase()),
        addEventListener: (ev, fn) => {
          if (!docListeners.has(ev)) docListeners.set(ev, []);
          docListeners.get(ev).push(fn);
        },
        removeEventListener: (ev, fn) => {
          const arr = docListeners.get(ev) || [];
          docListeners.set(ev, arr.filter(x => x !== fn));
        }
      },
      focus: () => { parentFocused = true; }
    };
    sb.window = sb;
    sb.window.open = () => null;
    sb.window.dispatchEvent = () => {};
    sb.window.addEventListener = () => {};
    sb.window.removeEventListener = () => {};
    vm.runInNewContext(posSrc, sb, { filename: 'js/pos.js' });

    // Case A: print() throws -> must NOT reject/hang and must clean printing-kot + printing class
    bodyEl.classList.add('printing-kot');
    await Promise.race([
      sb.executeHtmlPrint('print-receipt'),
      new Promise((_, rej) => setTimeout(() => rej(new Error('executeHtmlPrint hung when print() threw!')), 1200))
    ]);
    assert.strictEqual(bodyEl.classList.contains('printing-kot'), false, 'printing-kot class must be cleared even if print() throws');

    // Case B: page is hidden (user switched to WhatsApp) -> executeHtmlPrint must resolve quickly WITHOUT blocking focus/print while hidden!
    printAttempted = 0;
    iframeFocused = false;
    sb.document.hidden = true;
    sb.document.visibilityState = 'hidden';
    await Promise.race([
      sb.executeHtmlPrint('print-receipt'),
      new Promise((_, rej) => setTimeout(() => rej(new Error('executeHtmlPrint hung while tab hidden!')), 1500))
    ]);
    assert.strictEqual(printAttempted, 0, 'Must NOT invoke blocking iframe print() while user is away in WhatsApp (document.hidden === true)');
    assert.strictEqual(iframeFocused, false, 'Must NOT call iframe.contentWindow.focus() while document is hidden');
  });

  await asyncTest('2. confirmCheckout with WhatsApp auto-open closes #checkoutModal cleanly and skips colliding browser print popup when no hardware printer exists', async () => {
    const els = new Map();
    const reg = (id, tag = 'DIV') => { const e = makeEl(id, tag); els.set(id, e); return e; };
    [
      'checkoutModal', 'checkoutTotal', 'checkoutTableNoDisplay', 'checkoutTotalItems',
      'checkoutOrderType', 'selectedPaymentMode', 'checkoutCustomerName', 'checkoutCustomerId',
      'checkoutCustomerSelect', 'checkoutCashTenderedInput', 'checkoutBillerName',
      'checkoutAddonNoticeBanner', 'checkoutAddonNoticeText', 'checkoutDiscountBreakdown',
      'checkoutAddDiscountPrompt', 'checkoutTablePickerDropdown', 'checkoutTablePickerGrid',
      'checkoutKhataDueDateInput', 'checkoutKhataNotesInput', 'toast-container'
    ].forEach(id => reg(id));
    els.get('checkoutModal').style.display = 'flex';
    els.get('checkoutOrderType').value = 'Dine-In';
    els.get('selectedPaymentMode').value = 'Cash';
    els.get('checkoutCustomerName').value = 'Rahul 9876501234';
    els.get('checkoutBillerName').value = 'Admin';

    const bodyEl = makeEl('body', 'BODY');
    const nameInput = els.get('checkoutCustomerName');
    const doc = {
      hidden: false,
      visibilityState: 'visible',
      body: bodyEl,
      activeElement: nameInput,
      getElementById: (id) => els.get(id) || null,
      querySelector: () => null,
      querySelectorAll: () => [],
      createElement: (t) => makeEl('dyn', t.toUpperCase()),
      addEventListener: () => {},
      removeEventListener: () => {}
    };

    let htmlPrintCalled = 0;
    const openedWin = { opener: 'parent', closed: false };
    const sb = {
      console, Date, Math, JSON, Number, String, Boolean, Array, Object, Set, Map, RegExp, Promise,
      setTimeout, clearTimeout, setInterval: () => 0, clearInterval: () => {},
      escapeHtml: (s) => String(s ?? ''),
      shopProfile: { name: 'Test Cafe', whatsappAutoSendOnBill: true },
      currentStaff: { id: 1, name: 'Admin', role: 'Admin' },
      menuItems: [{ id: 1, name: 'Latte', price: 120, category: 'Coffee' }],
      orderHistory: [],
      customersList: [],
      tablesInfo: {
        1: {
          status: 'occupied',
          items: [{ id: 1, name: 'Latte', price: 120, qty: 1 }],
          savedTime: Date.now()
        }
      },
      activeTable: 1,
      selectedCustomerForOrder: null,
      canAccessStoreData: () => true,
      normalizeRole: (r) => String(r || '').trim(),
      hasPermission: () => true,
      calculateOrderTotals: () => ({ grossSubtotal: 120, discountAmount: 0, subtotal: 120, totalTax: 0, finalTotal: 120, gstMode: 'none' }),
      formatWhatsAppPhone: (p = '') => { const d = String(p).replace(/\D/g, ''); return d.length === 10 ? '91' + d : d; },
      flushDebouncedTablePersist: () => {},
      persistTables: () => {},
      persistMenu: () => {},
      saveToLocal: () => {},
      syncDailyReportSummaryCache: () => {},
      persistHistoryFirebase: () => {},
      persistCustomersFirebase: () => {},
      deductInventoryForOrder: () => {},
      syncTableUI: () => {},
      updateCartUI: () => {},
      syncMenuUIQuantities: () => {},
      renderDashboard: () => {},
      showToast: () => {},
      localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      sessionStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      getLocalISODate: () => '2026-11-29',
      getLocalISOMonth: () => '2026-11',
      getTableName: (n) => `Table ${n}`,
      document: doc
    };
    sb.window = sb;
    sb.window.open = () => openedWin;
    sb.window.dispatchEvent = () => {};
    sb.window.addEventListener = () => {};
    sb.window.removeEventListener = () => {};

    vm.runInNewContext(posSrc, sb, { filename: 'js/pos.js' });
    // Intercept browser fallback executeHtmlPrint (no ThermalPrinterBridge active)
    sb.executeHtmlPrint = async () => { htmlPrintCalled++; };

    await sb.confirmCheckout();
    assert.strictEqual(els.get('checkoutModal').style.display, 'none', '#checkoutModal must be closed on checkout completion');
    assert.strictEqual(nameInput._blurred, true, 'Active checkout input must be blurred before opening WhatsApp so mobile keyboard/focus never sticks on return');
    assert.strictEqual(htmlPrintCalled, 0, 'Must NOT trigger colliding hidden-iframe browser print() right after switching out to WhatsApp when no hardware printer is connected');
    assert.strictEqual(Boolean(sb._waExternalSharePendingAt || sb.window._waExternalSharePendingAt), true, 'Must stamp _waExternalSharePendingAt when WhatsApp opens externally');
    await new Promise(r => setTimeout(r, 850));
    assert.strictEqual(sb.window._isCheckoutInFlight, false, '_isCheckoutInFlight must unlock cleanly after checkout settles');
  });

  // ------------------------------------------------------------------
  // 2. RESUME STORM COALESCING & LOW-NETWORK FETCH TIMEOUT (js/core.js)
  // ------------------------------------------------------------------
  test('3. Global setupTouchProtection uses passive: true on window touchstart (non-blocking scroll)', () => {
    const startIdx = coreSrc.indexOf('function setupTouchProtection()');
    const endIdx = coreSrc.indexOf('window.setupTouchProtection = setupTouchProtection;');
    const fnBody = coreSrc.slice(startIdx, endIdx);
    assert.ok(!fnBody.includes('passive: false'), 'setupTouchProtection MUST NOT attach non-passive window touchstart (breaks Android compositor scrolling)');
    assert.ok(fnBody.includes('passive: true'), 'setupTouchProtection should use passive: true for compositor-thread scroll performance');
  });

  await asyncTest('4. Wakeup storm coalescing & AbortController timeout prevent freeze/lock on WhatsApp return + slow network', async () => {
    let fetchCalls = [];
    let sessionEpochRuns = 0;
    const docListeners = new Map();
    const winListeners = new Map();
    const lsStore = new Map([
      ['billnaw_store_code', 'SHOP_TEST_WA'],
      ['billnaw_auth_token', 'tok_test'],
      ['billnaw_auth_mode', 'authenticated'],
      ['billnaw_is_master', 'true'],
      ['billnaw_data_epoch', 'v3_clean_2026']
    ]);

    const bodyEl = makeEl('body', 'BODY');
    bodyEl.classList.add('printing-kot');
    bodyEl.style.overflow = 'hidden';

    const lockedBtn = makeEl('lockedBtn', 'BUTTON');
    lockedBtn.setAttribute('data-action-locked', 'true');
    lockedBtn.disabled = true;

    const fakeIframe = makeEl('print-iframe', 'IFRAME');

    const sb = {
      console, Date, Math, JSON, Number, String, Boolean, Array, Object, Set, Map, RegExp, Promise, Headers,
      Error, TypeError, AbortController, CustomEvent: class CustomEvent { constructor(t, d) { this.type = t; this.detail = d?.detail; } },
      setTimeout, clearTimeout, setInterval: () => 1, clearInterval: () => {},
      escapeHtml: (s) => String(s ?? ''),
      navigator: { onLine: true },
      localStorage: {
        getItem: (k) => (lsStore.has(k) ? lsStore.get(k) : null),
        setItem: (k, v) => lsStore.set(k, String(v)),
        removeItem: (k) => lsStore.delete(k)
      },
      sessionStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      document: {
        hidden: false,
        visibilityState: 'visible',
        body: bodyEl,
        activeElement: fakeIframe,
        getElementById: () => null,
        querySelector: () => null,
        querySelectorAll: (sel) => {
          if (String(sel).includes('data-action-locked')) return [lockedBtn];
          return [];
        },
        addEventListener: (ev, fn) => {
          if (!docListeners.has(ev)) docListeners.set(ev, []);
          docListeners.get(ev).push(fn);
        },
        removeEventListener: () => {}
      },
      fetch: (url, opts = {}) => {
        fetchCalls.push({ url, opts });
        // Simulate hung mobile socket that only terminates when AbortController aborts!
        return new Promise((resolve, reject) => {
          if (opts && opts.signal) {
            opts.signal.addEventListener('abort', () => reject(new Error('Aborted due to network timeout')));
          }
        });
      }
    };
    sb.window = sb;
    sb.window.addEventListener = (ev, fn) => {
      if (!winListeners.has(ev)) winListeners.set(ev, []);
      winListeners.get(ev).push(fn);
    };
    sb.window.removeEventListener = () => {};
    sb.window.dispatchEvent = () => {};
    sb.window._isCheckoutInFlight = true;
    sb.window._checkoutStartedAt = Date.now() - 20000; // stale 20s stuck checkout lock!

    vm.runInNewContext(coreSrc, sb, { filename: 'js/core.js' });

    // Intercept internal session epoch runner to count wake burst
    assert.strictEqual(typeof sb.recoverUiAfterExternalReturn, 'function', 'core.js must export recoverUiAfterExternalReturn()');

    // Run resume recovery explicitly (simulating returning from WhatsApp after stuck iframe focus + locked button + stale checkout flag)
    sb.window._waExternalSharePendingAt = Date.now() - 1000;
    sb.recoverUiAfterExternalReturn({ force: true });

    assert.strictEqual(bodyEl.classList.contains('printing-kot'), false, 'Resume recovery must clear orphaned printing-kot body class');
    assert.strictEqual(fakeIframe._blurred, true, 'Resume recovery must blur stuck #print-iframe focus');
    assert.strictEqual(lockedBtn.getAttribute('data-action-locked'), null, 'Resume recovery must clear orphaned data-action-locked attribute');
    assert.strictEqual(lockedBtn.disabled, false, 'Resume recovery must re-enable orphaned locked button');
    assert.strictEqual(sb.window._isCheckoutInFlight, false, 'Resume recovery must unlock checkout flag stuck > 15s');
    assert.strictEqual(bodyEl.style.overflow, '', 'Resume recovery must clear stuck body overflow:hidden');

    // Verify wakeup listeners are coalesced (global lifecycle wakes go through a coalesced coordinator)
    assert.ok(coreSrc.includes('_scheduleLifecycleResumeRecovery') || coreSrc.includes('_coalesceResumeWake'), 'core.js must coalesce visibilitychange, focus, and pageshow listeners');

    let wakeEpochCalls = 0;
    sb.checkAndApplySessionEpoch = async () => { wakeEpochCalls++; return { migrated: false }; };
    sb.window.checkAndApplySessionEpoch = sb.checkAndApplySessionEpoch;
    sb.document.hidden = false;
    (docListeners.get('visibilitychange') || []).forEach(fn => fn());
    (winListeners.get('focus') || []).forEach(fn => fn());
    (winListeners.get('pageshow') || []).forEach(fn => fn());
    await new Promise(r => setTimeout(r, 250));
    assert.strictEqual(wakeEpochCalls, 1, `Burst of visibilitychange + focus + pageshow must coalesce into 1 wake check (ran ${wakeEpochCalls} times)`);

    // Verify runBackgroundHealthCheck attaches an AbortController signal so stalled mobile sockets cannot lock _isBgSyncRunning forever
    assert.ok(coreSrc.slice(coreSrc.indexOf('async function runBackgroundHealthCheck'), coreSrc.indexOf('function _scheduleNextBgSync')).includes('AbortController'), 'runBackgroundHealthCheck MUST pass AbortController signal to fetch()');
  });

  // ------------------------------------------------------------------
  // 3. NO 8-CALL INVENTORY BOOT STORM & NO 403 FLOOR SERVER SYNC BURST
  // ------------------------------------------------------------------
  test('5. culinary_inventory.js does NOT fire 8 unauthenticated /api/inventory/* calls on DOMContentLoaded', () => {
    const domIdx = invSrc.indexOf("document.addEventListener('DOMContentLoaded'");
    const tailSlice = invSrc.slice(domIdx);
    const invFetchesOnUnauthBoot = !tailSlice.includes('loadAllInventoryData()') || tailSlice.includes('canAccessStoreData') || tailSlice.includes('isStoreAuthenticated');
    // Strictly require NOT eagerly calling loadAllInventoryData() unconditionally on DOMContentLoaded
    assert.ok(
      !invSrc.slice(invSrc.indexOf('// Auto-init on load')).includes("\n        loadAllInventoryData();\n"),
      'DOMContentLoaded must NOT unconditionally invoke loadAllInventoryData() (was firing 8 /api/inventory/* boot calls before login!)'
    );
  });

  await asyncTest('6. dispatchBackendStoreSync strips/defers restricted fields BEFORE POSTing when Floor Server/pre-PIN (zero 403 burst)', async () => {
    let postBodies = [];
    const lsStore = new Map([
      ['billnaw_store_code', 'SHOP_RBAC_403_FIX'],
      ['billnaw_auth_token', 'tok_shop'],
      ['billnaw_auth_mode', 'authenticated'],
      ['billnaw_is_master', 'false']
    ]);
    const sb = {
      console, Date, Math, JSON, Number, String, Boolean, Array, Object, Set, Map, RegExp, Promise, Headers,
      Error, AbortController, CustomEvent: class CustomEvent {},
      setTimeout, clearTimeout, setInterval: () => 1, clearInterval: () => {},
      escapeHtml: (s) => String(s ?? ''),
      navigator: { onLine: true },
      localStorage: {
        getItem: (k) => (lsStore.has(k) ? lsStore.get(k) : null),
        setItem: (k, v) => lsStore.set(k, String(v)),
        removeItem: (k) => lsStore.delete(k)
      },
      sessionStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      document: { hidden: false, visibilityState: 'visible', getElementById: () => null, addEventListener: () => {}, querySelectorAll: () => [] },
      fetch: async (url, opts = {}) => {
        if (String(url).includes('/api/sync/store-data') && opts.method === 'POST') {
          postBodies.push(JSON.parse(opts.body));
        }
        return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ success: true }) };
      }
    };
    sb.window = sb;
    sb.window.addEventListener = () => {};
    sb.window.dispatchEvent = () => {};

    vm.runInNewContext(coreSrc, sb, { filename: 'js/core.js' });

    // Simulate Floor Server station syncing tables alongside leftover local history/expenses/deletedStaffIds
    sb.currentStaff = { id: 's_waiter', name: 'Raju', role: 'Floor Server' };
    sb.window.currentStaff = sb.currentStaff;

    await sb.dispatchBackendStoreSync({
      tables: { 1: { status: 'occupied', items: [{ id: 1, name: 'Tea', qty: 1, price: 20 }] } },
      history: [{ id: 99, amount: 20 }],
      expenses: [{ id: 1, amount: 50 }],
      deletedStaffIds: ['s2'],
      menu: [{ id: 1, name: 'Tea', price: 20 }]
    }, true);

    assert.strictEqual(postBodies.length, 1, 'Tables edit by Floor Server must still sync cleanly');
    assert.strictEqual(postBodies[0].history, undefined, 'Floor Server sync payload MUST strip history (prevents guaranteed backend 403)');
    assert.strictEqual(postBodies[0].expenses, undefined, 'Floor Server sync payload MUST preserve/strip expenses');
    assert.strictEqual(postBodies[0].deletedStaffIds, undefined, 'Floor Server sync payload MUST preserve/strip deletedStaffIds');
    assert.strictEqual(postBodies[0].menu, undefined, 'Floor Server sync payload MUST preserve/strip menu');
    assert.ok(postBodies[0].tables && postBodies[0].tables['1'], 'Tables delta must stay intact');

    // Now test pre-PIN / no active staff (and staff exist in staffList): must defer cleanly instead of firing guaranteed 403!
    postBodies = [];
    sb.currentStaff = null;
    sb.window.currentStaff = null;
    sb.staffList = [{ id: 's1', name: 'Cashier', role: 'Cashier' }];
    sb.window.staffList = sb.staffList;
    const prePinResult = await sb.dispatchBackendStoreSync({ history: [{ id: 100, amount: 50 }] }, true);
    assert.strictEqual(prePinResult, false, 'Pre-PIN terminal with no active staff session must defer write locally');
    assert.strictEqual(postBodies.length, 0, 'Must fire 0 POST /api/sync/store-data calls before staff PIN unlock');

    // Also test unverified missing-token Master OR Admin-only stored staff CANNOT trigger isOwnerSetupSession Admin elevation
    lsStore.set('billnaw_is_master', 'true');
    lsStore.set('billnaw_auth_mode', 'authenticated');
    lsStore.set('billnaw_store_staff', JSON.stringify([{ id: 1, name: 'Admin', role: 'Admin', pinHash: 'custom' }]));
    sb.staffList = [];
    sb.window.staffList = [];
    lsStore.delete('billnaw_auth_token');
    const unverifiedMasterRes = await sb.dispatchBackendStoreSync({ profile: { name: 'Hacked' } }, true);
    assert.strictEqual(unverifiedMasterRes, false, 'Missing token + stored Admin MUST NOT elevate to Admin setup session');
    assert.strictEqual(postBodies.length, 0, 'Must fire 0 POSTs when unverified');

    // Restore Admin staff & verify standalone categories + menuVersion sync is NOT dropped
    lsStore.set('billnaw_auth_token', 'tok_admin');
    sb.currentStaff = { id: 1, name: 'Owner', role: 'Admin' };
    sb.window.currentStaff = sb.currentStaff;
    const catSyncRes = await sb.dispatchBackendStoreSync({ categories: ['All', 'Tea'], menuVersion: 99 }, true);
    assert.strictEqual(catSyncRes, true, 'Admin standalone categories + menuVersion sync must dispatch cleanly');
    assert.strictEqual(postBodies.length, 1);
    assert.deepStrictEqual(postBodies[0].categories, ['All', 'Tea'], 'Categories array must be sent in sync payload');
    assert.strictEqual(postBodies[0].menuVersion, 99, 'menuVersion must be sent in sync payload');
  });

  // ------------------------------------------------------------------
  // 4. RUSH-HOUR O(1) MENU QTY SYNC & SAFE SW RELOAD (js/menu.js, js/sw-register.js)
  // ------------------------------------------------------------------
  test('7. syncMenuUIQuantities supports O(1) single-item patching and scans only rendered cards instead of full menuItems array', () => {
    let getByIdCalls = 0;
    const cardWrap1 = makeEl('menu-action-wrap-m1');
    const sb = {
      console, Date, Math, JSON, Number, String, Boolean, Array, Object, Set, Map, RegExp,
      setTimeout, clearTimeout,
      escapeHtml: (s) => String(s ?? ''),
      menuItems: Array.from({ length: 250 }, (_, i) => ({ id: 'm' + i, name: 'Item ' + i, price: 50 })),
      tablesInfo: { 1: { status: 'occupied', items: [{ id: 'm1', name: 'Item 1', qty: 3, price: 50 }] } },
      activeTable: 1,
      document: {
        getElementById: (id) => {
          getByIdCalls++;
          if (id === 'menu-action-wrap-m1') return cardWrap1;
          if (id === 'menuGridUI') return { querySelectorAll: () => [cardWrap1] };
          return null;
        },
        addEventListener: () => {}
      }
    };
    sb.window = sb;
    vm.runInNewContext(menuSrc, sb, { filename: 'js/menu.js' });

    getByIdCalls = 0;
    sb.syncMenuUIQuantities('m1');
    assert.ok(getByIdCalls <= 3, `Single-item syncMenuUIQuantities('m1') must do O(1) DOM lookups, did ${getByIdCalls} getElementById calls`);
    assert.ok(cardWrap1.innerHTML.includes('<span>3</span>'), 'Single-item patch must update qty display to 3');

    getByIdCalls = 0;
    sb.syncMenuUIQuantities();
    assert.ok(getByIdCalls <= 5, `Full syncMenuUIQuantities() must query rendered #menuGridUI wrappers (~36 max) instead of calling document.getElementById 250 times (called ${getByIdCalls} times)`);
  });

  test('8. css/modals.css ensures hidden modals do not trap touch/pointer and sw-register defers reload while modal/WhatsApp resume active', () => {
    assert.ok(swRegSrc.includes('_waExternalSharePendingAt') || swRegSrc.includes('visibilityState'), 'sw-register.js must avoid jarring forced reload right on WhatsApp external return / busy UI');
    assert.ok(modalsCss.includes('touch-action: pan-y') || modalsCss.includes('.modal-overlay[style*="display: none"]'), 'css/modals.css must allow pan-y on scrollable overlays and force pointer-events: none on hidden modal overlays');
  });

  await asyncTest('9. Review hardening: withActionLock keeps fresh locks on normal focus, heals >15s locks, and _isCheckoutInFlight stays bidirectional', async () => {
    const freshBtn = makeEl('freshBtn', 'BUTTON');
    const staleBtn = makeEl('staleBtn', 'BUTTON');
    staleBtn.setAttribute('data-action-locked', 'true');
    staleBtn.setAttribute('data-action-locked-at', String(Date.now() - 20000));

    const bodyEl = makeEl('body', 'BODY');
    const sb = {
      console, Date, Math, JSON, Number, String, Boolean, Array, Object, Set, Map, RegExp, Promise, Headers, Error, AbortController,
      CustomEvent: class CustomEvent { constructor(t) { this.type = t; } },
      setTimeout, clearTimeout, setInterval: () => 1, clearInterval: () => {},
      escapeHtml: (s) => String(s ?? ''),
      navigator: { onLine: true },
      localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      sessionStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      document: {
        hidden: false,
        visibilityState: 'visible',
        body: bodyEl,
        activeElement: null,
        getElementById: () => null,
        querySelector: () => null,
        querySelectorAll: (sel) => String(sel).includes('data-action-locked') ? [freshBtn, staleBtn] : [],
        addEventListener: () => {},
        removeEventListener: () => {}
      },
      fetch: async () => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => ({}) })
    };
    sb.window = sb;
    sb.window.addEventListener = () => {};
    sb.window.removeEventListener = () => {};
    sb.window.dispatchEvent = () => {};
    vm.runInNewContext(coreSrc, sb, { filename: 'js/core.js' });
    vm.runInNewContext(posSrc, sb, { filename: 'js/pos.js' });

    // Start active withActionLock (0ms old) -> stamps data-action-locked-at
    let releaseAction;
    sb.withActionLock(freshBtn, () => new Promise(r => { releaseAction = r; }), 5000);
    assert.strictEqual(freshBtn.getAttribute('data-action-locked'), 'true');
    assert.ok(Number(freshBtn.getAttribute('data-action-locked-at')) > 0, 'withActionLock must stamp data-action-locked-at');

    // Simulate non-forced return recovery -> must preserve 0ms freshBtn lock, unlock >15s staleBtn lock
    sb.recoverUiAfterExternalReturn({ force: false });
    assert.strictEqual(freshBtn.getAttribute('data-action-locked'), 'true', 'Fresh 0ms action lock MUST NOT be stripped by background focus return');
    assert.strictEqual(staleBtn.getAttribute('data-action-locked'), null, 'Stale >15s action lock MUST be healed on return');
    if (releaseAction) releaseAction();

    // Verify bidirectional _isCheckoutInFlight: setting window._isCheckoutInFlight = false unlocks js/pos.js lexical binding
    sb.window._isCheckoutInFlight = true;
    sb.window._checkoutStartedAt = Date.now() - 20000;
    sb.recoverUiAfterExternalReturn({ force: false });
    assert.strictEqual(sb.window._isCheckoutInFlight, false, 'window._isCheckoutInFlight must unlock after >15s hang');
  });

  console.log('\n====================================================================');
  console.log(`RESULTS: ${passed} passed, ${failed} failed`);
  console.log('====================================================================');
  if (failed > 0) process.exit(1);
}

run().catch((err) => {
  console.error('FATAL:', err);
  process.exit(1);
});
