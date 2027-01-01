/**
 * TDD Verification Suite:
 * WhatsApp Bill Share (Reports Total Orders + Invoice Modal + Conditional Checkout Auto-Share)
 * & #billInvoiceModal Popup-Under Z-Index Stacking Fix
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
  return {
    id,
    tagName: tag,
    value: '',
    innerText: '',
    textContent: '',
    innerHTML: '',
    disabled: false,
    scrollTop: 100,
    style: { display: 'none' },
    children: [],
    classList: {
      add: (...c) => c.forEach(x => classes.add(x)),
      remove: (...c) => c.forEach(x => classes.delete(x)),
      contains: (c) => classes.has(c)
    },
    get className() { return Array.from(classes).join(' '); },
    set className(v) { classes.clear(); String(v || '').split(/\s+/).filter(Boolean).forEach(x => classes.add(x)); },
    focus() { this._focused = true; },
    appendChild(child) { this.children.push(child); return child; },
    remove() {},
    addEventListener() {},
    querySelector() { return null; },
    querySelectorAll() { return []; }
  };
}

function loadPosSandbox(overrides = {}) {
  const els = new Map();
  const reg = (id, tag = 'DIV') => { const e = makeEl(id, tag); els.set(id, e); return e; };

  reg('checkoutModal');
  reg('checkoutTotal');
  reg('checkoutTableNoDisplay');
  reg('checkoutTotalItems');
  reg('checkoutOrderType', 'SELECT').value = 'Dine-In';
  reg('selectedPaymentMode', 'INPUT').value = 'Cash';
  reg('checkoutCustomerName', 'INPUT');
  reg('checkoutCustomerId', 'INPUT');
  reg('checkoutCustomerSelect', 'SELECT');
  reg('checkoutCashTenderedInput', 'INPUT');
  reg('checkoutBillerName', 'INPUT').value = 'Ananya';
  reg('checkoutAddonNoticeBanner');
  reg('checkoutAddonNoticeText');
  reg('checkoutDiscountBreakdown');
  reg('checkoutAddDiscountPrompt');
  reg('checkoutTablePickerDropdown');
  reg('checkoutTablePickerGrid');
  reg('checkoutKhataDueDateInput', 'INPUT');
  reg('checkoutKhataNotesInput', 'INPUT');
  reg('billInvoiceModal');
  reg('invModalTitle');
  reg('invModalBillNo');
  reg('invModalDocTypeBadge');
  reg('invModalLogo', 'IMG');
  reg('invModalShopName');
  reg('invModalShopAddress');
  reg('invModalShopPhone');
  reg('invModalShopFssai');
  reg('invModalShopGstin');
  reg('invModalDate');
  reg('invModalTable');
  reg('invModalOrderType');
  reg('invModalPayMode');
  reg('invModalCustomer');
  reg('invModalBiller');
  reg('invModalItemsBody');
  reg('invModalGrossSubtotal');
  reg('invModalDiscountRow');
  reg('invModalTaxableRow');
  reg('invModalTaxRow');
  reg('invModalGstBreakdown');
  reg('invModalGrandTotal');
  reg('invModalQrWrap');
  reg('invModalQrCode');
  reg('invModalQrCaption');
  reg('invModalPrintBtn', 'BUTTON');
  reg('invModalEditBtn', 'BUTTON');
  reg('invModalVoidBtn', 'BUTTON');
  reg('invModalWhatsappBtn', 'BUTTON');
  reg('waBillPhoneModal');
  reg('waBillOrderId', 'INPUT');
  reg('waBillModalSubtitle');
  reg('waBillPhoneInput', 'INPUT');
  reg('toast-container');

  const openedUrls = [];
  const toasts = [];
  const persistedOrders = [];
  const persistedCustomers = [];
  const localStore = new Map();

  let windowOpenReturn = { closed: false };

  const sb = {
    console, Date, Math, JSON, Number, String, Boolean, Array, Object, Map, Set, RegExp, Error,
    parseInt, parseFloat, isNaN, isFinite, encodeURIComponent,
    setTimeout: (fn) => { fn(); return 1; },
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
    requestAnimationFrame: (fn) => { fn(); return 1; },
    navigator: { onLine: true, userAgent: 'node-test' },
    localStorage: {
      getItem: (k) => (localStore.has(k) ? localStore.get(k) : null),
      setItem: (k, v) => localStore.set(k, String(v)),
      removeItem: (k) => localStore.delete(k)
    },
    sessionStorage: { clear: () => {} },
    CustomEvent: function CustomEvent(type, opts) { this.type = type; this.detail = opts?.detail; },
    document: {
      body: makeEl('body', 'BODY'),
      getElementById: (id) => els.get(id) || null,
      createElement: (tag) => { const el = makeEl('', tag.toUpperCase()); return el; },
      querySelector: (sel) => (sel === '#checkoutModal .btn-success' ? makeEl('payBtn', 'BUTTON') : null),
      querySelectorAll: () => [],
      addEventListener: () => {}
    },
    shopProfile: {
      name: 'Billnaw Artisan Cafe',
      address: '12 MG Road, Kolkata',
      phone: '9876543210',
      gstin: '19ABCDE1234F1Z5',
      fssai: '12824001000123',
      upiId: 'billnaw@upi',
      gstMode: 'none',
      tableCount: 5,
      startInvoiceNo: 1001
    },
    tablesInfo: {
      1: {
        items: [
          { id: 'm1', name: 'Cold Coffee', price: 120, qty: 2, qtyKotPrinted: 2 },
          { id: 'm2', name: 'Veg Sandwich', price: 150, qty: 1, qtyKotPrinted: 1 }
        ],
        status: 'kot',
        savedTime: Date.now() - 60000,
        kotPrintedMap: { m1: 2, m2: 1 }
      }
    },
    activeTable: 1,
    menuItems: [
      { id: 'm1', name: 'Cold Coffee', price: 120, gstRate: 0, trackStock: false },
      { id: 'm2', name: 'Veg Sandwich', price: 150, gstRate: 0, trackStock: false }
    ],
    customersList: [
      { id: 'c1', name: 'Alice Sharma', phone: '9830011223', totalVisits: 2, totalSpend: 500, loyaltyPoints: 10, history: [] }
    ],
    orderHistory: [],
    selectedCustomerForOrder: null,
    currentStaff: { id: 1, name: 'Ananya', role: 'Cashier' },
    currentRole: 'Cashier',
    printCharacteristic: null,
    escapeHtml: (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'),
    getTableName: (n) => `Table ${n}`,
    getLocalISODate: () => '2026-11-26',
    getDueDefaultDate: () => '2026-12-03',
    getStoreGstConfig: () => ({ mode: 'none', rate: 0, label: 'GST' }),
    calculateOrderTotals: (items, discount) => {
      const gross = (items || []).reduce((s, it) => s + ((Number(it.price) || 0) * (Number(it.qty) || 1)), 0);
      const disc = discount?.amount ? Number(discount.amount) : 0;
      return { grossSubtotal: gross, discountAmount: disc, subtotal: gross - disc, totalTax: 0, finalTotal: gross - disc, gstMode: 'none' };
    },
    formatWhatsAppPhone: (phone = '') => {
      const digits = String(phone).replace(/\D/g, '');
      if (digits.length === 10) return '91' + digits;
      return digits;
    },
    canAccessStoreData: () => true,
    normalizeRole: (r) => String(r || '').trim(),
    hasPermission: () => true,
    flushDebouncedTablePersist: () => {},
    persistTables: () => {},
    persistMenu: () => {},
    saveToLocal: () => {},
    syncDailyReportSummaryCache: () => {},
    persistHistoryFirebase: (order) => persistedOrders.push(JSON.parse(JSON.stringify(order))),
    persistCustomersFirebase: (cust) => persistedCustomers.push(JSON.parse(JSON.stringify(cust))),
    deductInventoryForOrder: () => {},
    sendEscPosToPrinter: async () => {},
    syncTableUI: () => {},
    updateCartUI: () => {},
    syncMenuUIQuantities: () => {},
    renderDashboard: () => {},
    renderOrdersLogModalCards: () => {},
    showToast: (msg, type) => toasts.push({ msg, type }),
    _setWindowOpenReturn: (v) => { windowOpenReturn = v; },
    _els: els,
    _openedUrls: openedUrls,
    _toasts: toasts,
    _persistedOrders: persistedOrders,
    _persistedCustomers: persistedCustomers,
    ...overrides
  };
  sb.window = sb;
  sb.window.open = (url, target, features) => {
    openedUrls.push({ url, target, features });
    return windowOpenReturn;
  };
  sb.window.dispatchEvent = () => {};
  sb.window.addEventListener = () => {};
  sb.window.removeEventListener = () => {};

  const posCode = fs.readFileSync(path.join(ROOT, 'js', 'pos.js'), 'utf8');
  vm.runInNewContext(posCode, sb, { filename: 'js/pos.js' });
  sb.sendEscPosToPrinter = async () => {};
  return sb;
}

async function run() {
  console.log('====================================================================');
  console.log('TDD SUITE: WHATSAPP BILL SHARE, MODAL Z-INDEX FIX & BACKEND SYNC');
  console.log('====================================================================\n');

  const modalsCss = fs.readFileSync(path.join(ROOT, 'css', 'modals.css'), 'utf8');
  const htmlSrc = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const dashSrc = fs.readFileSync(path.join(ROOT, 'js', 'dashboard.js'), 'utf8');
  const syncService = await import('../server/sync-service.js');

  test('1. Modal Z-Index Ladder prevents #billInvoiceModal / #editOrderModal / #waBillPhoneModal from opening under #ordersLogModal', () => {
    const getZ = (sel) => {
      const m = modalsCss.match(new RegExp(sel.replace('#', '\\#') + '\\s*\\{[^}]*z-index:\\s*(\\d+)'));
      return m ? Number(m[1]) : 0;
    };
    const zOrders = getZ('#ordersLogModal');
    const zInvoice = getZ('#billInvoiceModal');
    const zEdit = getZ('#editOrderModal');
    const zWaPhone = getZ('#waBillPhoneModal');
    assert.ok(zOrders >= 1000015, `#ordersLogModal z-index must be >= 1000015 (got ${zOrders})`);
    assert.ok(zInvoice > zOrders, `#billInvoiceModal (${zInvoice}) MUST sit strictly ABOVE #ordersLogModal (${zOrders})`);
    assert.ok(zEdit > zInvoice, `#editOrderModal (${zEdit}) MUST sit strictly ABOVE #billInvoiceModal (${zInvoice})`);
    assert.ok(zWaPhone > zInvoice, `#waBillPhoneModal (${zWaPhone}) MUST sit strictly ABOVE #billInvoiceModal (${zInvoice})`);
  });

  test('2. Reports / Total Orders card replaces Details button with WhatsApp button while invoice # & card click open invoice modal', () => {
    assert.ok(dashSrc.includes('shareOrderBillWhatsApp('), 'js/dashboard.js card must call shareOrderBillWhatsApp(...)');
    assert.ok(dashSrc.includes('<span>WhatsApp</span>'), 'js/dashboard.js card button must display WhatsApp label');
    assert.ok(!dashSrc.includes('<span>Details</span>'), 'Legacy Details button must be replaced with WhatsApp button');
    assert.ok(dashSrc.includes('order-inv-link'), 'Invoice number on card must be styled with .order-inv-link clickable cue');
    assert.ok(dashSrc.includes('viewOrderInvoiceModal(${orderIdArg})'), 'Clicking invoice # / card must still open viewOrderInvoiceModal with XSS-safe orderIdArg');
  });

  test('3. HTML includes #invModalWhatsappBtn and #waBillPhoneModal while preserving 26 .modal-close-btn SVGs & 0 raw button emojis', () => {
    assert.ok(htmlSrc.includes('id="invModalWhatsappBtn"'), '#billInvoiceModal must include #invModalWhatsappBtn');
    assert.ok(htmlSrc.includes('id="waBillPhoneModal"'), 'index.html must include #waBillPhoneModal');
    assert.ok(htmlSrc.includes('id="waBillPhoneInput"'), '#waBillPhoneModal must include #waBillPhoneInput');
    assert.ok(htmlSrc.includes('wa-bill-close-btn'), '#waBillPhoneModal must use collision-free .wa-bill-close-btn');

    const closeBtns = htmlSrc.match(/<button\b[^>]*class=["'][^"']*modal-close-btn[^"']*["'][^>]*>[\s\S]*?<\/button>/gi) || [];
    assert.strictEqual(closeBtns.length, 26, `Strict 26 .modal-close-btn invariant broken (found ${closeBtns.length})`);
  });

  test('4. formatOrderBillWhatsAppText formats shop metadata, items, discount/GST & grand total cleanly (rawItems & legacy string)', () => {
    const sb = loadPosSandbox();
    assert.strictEqual(typeof sb.formatOrderBillWhatsAppText, 'function', 'formatOrderBillWhatsAppText must be exported');

    const billText = sb.formatOrderBillWhatsAppText({
      id: 1001,
      billNo: 1001,
      date: '26/11/2026, 11:15 AM',
      table: 'Table 1',
      orderType: 'Dine-In',
      paymentMode: 'UPI',
      customer: 'Alice Sharma',
      amount: 390,
      grossSubtotal: 390,
      discountAmount: 0,
      tax: 0,
      items: 'Cold Coffee (x2), Veg Sandwich (x1)',
      rawItems: [
        { name: 'Cold Coffee', qty: 2, price: 120 },
        { name: 'Veg Sandwich', qty: 1, price: 150 }
      ]
    });

    assert.ok(billText.includes('Billnaw Artisan Cafe'), 'Must include shop name');
    assert.ok(billText.includes('#1001'), 'Must include bill number');
    assert.ok(billText.includes('Cold Coffee'), 'Must include dish name');
    assert.ok(billText.includes('390.00'), 'Must include grand total');
    assert.ok(billText.includes('UPI'), 'Must include payment mode');
  });

  await asyncTest('5. Checkout with NO phone number performs normal silent checkout with ZERO WhatsApp popups', async () => {
    const sb = loadPosSandbox();
    sb._els.get('checkoutCustomerName').value = '';
    sb._els.get('checkoutCustomerId').value = '';
    await sb.confirmCheckout();

    assert.strictEqual(sb.orderHistory.length, 1, 'Order must be recorded normally');
    assert.strictEqual(sb.orderHistory[0].customerPhone || '', '', 'customerPhone must be empty for walk-in');
    assert.strictEqual(sb._openedUrls.length, 0, 'Must NOT open WhatsApp when no phone number is selected/entered');
  });

  await asyncTest('6. Checkout with SELECTED customer phone saves customerPhone on order & auto-opens WhatsApp bill', async () => {
    const sb = loadPosSandbox();
    sb._els.get('checkoutCustomerId').value = 'c1';
    sb._els.get('checkoutCustomerName').value = 'Alice Sharma';
    await sb.confirmCheckout();

    assert.strictEqual(sb.orderHistory.length, 1);
    assert.strictEqual(sb.orderHistory[0].customerPhone, '919830011223', 'Normalized phone must be stored on order');
    assert.strictEqual(sb.orderHistory[0].customerId, 'c1', 'customerId must be stored on order');
    assert.strictEqual(sb._persistedOrders[0].customerPhone, '919830011223', 'Backend persist payload must include customerPhone');
    assert.strictEqual(sb._openedUrls.length, 1, 'Must auto-open WhatsApp bill once');
    assert.ok(sb._openedUrls[0].url.startsWith('https://wa.me/919830011223?text='), 'Must target selected customer WhatsApp URL');
  });

  await asyncTest('7. Checkout with TYPED 10-digit phone saves customerPhone & shows 1-tap fallback if popup blocked', async () => {
    const sb = loadPosSandbox();
    sb._setWindowOpenReturn(null); // Simulate browser popup blocker
    sb._els.get('checkoutCustomerName').value = 'Rahul 9876501234';
    await sb.confirmCheckout();

    assert.strictEqual(sb.orderHistory[0].customerPhone, '919876501234', 'Typed 10-digit phone must be saved on order');
    assert.strictEqual(sb._openedUrls.length, 1);
    assert.ok(sb._openedUrls[0].url.startsWith('https://wa.me/919876501234?text='));
    const toastContainer = sb._els.get('toast-container');
    const bodyChildren = sb.document.body.children || [];
    const fallbackHost = bodyChildren.find(el => el && el.id === 'waFallbackToastHost');
    assert.ok((fallbackHost && fallbackHost.children.length > 0) || toastContainer.children.length > 0 || sb._toasts.some(t => /whatsapp/i.test(t.msg)), 'Must provide fallback toast/link when popup is blocked');
  });

  test('8. Reports WhatsApp button on walk-in bill opens #waBillPhoneModal; Save & Send updates order/backend; Pick Contact skips saving', () => {
    const sb = loadPosSandbox();
    sb.orderHistory.push({
      id: 2001,
      billNo: 1005,
      date: '26/11/2026, 12:00 PM',
      table: 'Table 2',
      orderType: 'Dine-In',
      paymentMode: 'Cash',
      customer: '',
      items: 'Cold Coffee (x1)',
      rawItems: [{ name: 'Cold Coffee', qty: 1, price: 120 }],
      amount: 120
    });

    // Click WhatsApp on walk-in bill without phone -> opens #waBillPhoneModal
    sb.shareOrderBillWhatsApp(2001);
    assert.strictEqual(sb._els.get('waBillPhoneModal').style.display, 'flex', '#waBillPhoneModal must open when order has no phone');
    assert.strictEqual(sb._openedUrls.length, 0);

    // Test "Pick Contact in WhatsApp" skip option -> opens wa.me/?text=... without mutating order.customerPhone
    sb.submitWaBillPhoneModal(true);
    assert.strictEqual(sb._els.get('waBillPhoneModal').style.display, 'none');
    assert.strictEqual(sb._openedUrls.length, 1);
    assert.ok(sb._openedUrls[0].url.startsWith('https://wa.me/?text='), 'Skip must open contact picker wa.me/?text=...');
    assert.strictEqual(sb.orderHistory[0].customerPhone || '', '', 'Skip must NOT mutate customerPhone');

    // Now test entering a 10-digit phone -> saves to order & backend, opens wa.me/91...
    sb.shareOrderBillWhatsApp(2001);
    sb._els.get('waBillPhoneInput').value = '9811122233';
    sb.submitWaBillPhoneModal(false);
    assert.strictEqual(sb.orderHistory[0].customerPhone, '919811122233');
    assert.ok(sb.orderHistory[0].whatsappSharedAt > 0, 'whatsappSharedAt must be stamped');
    assert.strictEqual(sb._persistedOrders.length, 1, 'Updated order with customerPhone must persist to backend');
    assert.ok(sb._openedUrls[1].url.startsWith('https://wa.me/919811122233?text='));
  });

  await asyncTest('9. Backend sync-service safely merges Cashier customerPhone/whatsappSharedAt while STILL blocking amount/VOID mutations', async () => {
    let lastPatchedHistory = null;
    const baseOrder = {
      id: 3001,
      billNo: 1010,
      amount: 250,
      paymentMode: 'Cash',
      status: 'COMPLETED',
      editVersion: 0,
      updatedAt: 1000,
      items: 'Cold Coffee (x2)',
      rawItems: [{ id: 'm1', name: 'Cold Coffee', qty: 2, price: 125 }]
    };

    const origFetch = global.fetch;
    let storedInvoice = { ...baseOrder };
    let lastPatchedInvoice = null;
    try {
      global.fetch = async (url, opts = {}) => {
        const u = String(url);
        const method = String(opts.method || 'GET').toUpperCase();
        if (method === 'GET' && u.includes('/invoices/3001')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ fields: syncService.jsonToFirestoreFields(storedInvoice) }),
            text: async () => ''
          };
        }
        if (method === 'GET') {
          return {
            ok: true,
            status: 200,
            json: async () => ({ fields: syncService.jsonToFirestoreFields({ history: [storedInvoice] }) }),
            text: async () => ''
          };
        }
        if (method === 'PATCH' && opts.body) {
          const parsed = JSON.parse(opts.body);
          if (u.includes('/invoices/3001') && parsed.fields) {
            const patchObj = syncService.firestoreValueToJson({ mapValue: { fields: parsed.fields } });
            // Simulate Firestore updateMask merge so financial fields remain untouched when only WA fields are masked
            storedInvoice = { ...storedInvoice, ...patchObj };
            lastPatchedInvoice = { ...storedInvoice };
          } else if (parsed.fields?.history) {
            lastPatchedHistory = syncService.firestoreValueToJson(parsed.fields.history);
          }
        }
        return { ok: true, status: 200, json: async () => ({}), text: async () => '' };
      };

      // Cashier attaches customerPhone & whatsappSharedAt (even if attempting to tamper amount -> amount MUST remain 250!)
      const res = await syncService.syncStoreToFirestoreREST('SHOP_WA_RBAC_TEST', {
        allowVoidAndEdit: false,
        history: [{
          ...baseOrder,
          amount: 1, // Tamper attempt by non-supervisor MUST be ignored
          customerPhone: '919876543210',
          whatsappSharedAt: 5000,
          whatsappShareCount: 1,
          updatedAt: 5000
        }]
      });

      assert.strictEqual(res.success, true, 'Safe WhatsApp metadata attach by Cashier must succeed');
      const targetOrder = lastPatchedInvoice || (Array.isArray(lastPatchedHistory) ? lastPatchedHistory[0] : null);
      assert.ok(targetOrder, 'Updated invoice must be persisted');
      assert.strictEqual(targetOrder.amount, 250, 'Financial amount MUST remain immutable for Cashier');
      assert.strictEqual(targetOrder.customerPhone, '919876543210', 'Validated customerPhone MUST persist for Cashier');
      assert.strictEqual(targetOrder.whatsappSharedAt, 5000, 'whatsappSharedAt MUST persist');
      assert.strictEqual(targetOrder.whatsappShareCount, 1, 'whatsappShareCount MUST persist');

      // Stale phone overwrite attempt by Cashier must NOT overwrite existing customerPhone
      const resOverwrite = await syncService.syncStoreToFirestoreREST('SHOP_WA_RBAC_TEST', {
        allowVoidAndEdit: false,
        history: [{
          ...baseOrder,
          customerPhone: '911111111111',
          whatsappSharedAt: 4000,
          whatsappShareCount: 1,
          updatedAt: 4000
        }]
      });
      assert.strictEqual(resOverwrite.success, true);
      const afterOrder = lastPatchedInvoice || (Array.isArray(lastPatchedHistory) ? lastPatchedHistory[0] : null);
      assert.strictEqual(afterOrder.customerPhone, '919876543210', 'Stale phone MUST NOT overwrite newer customerPhone');
    } finally {
      global.fetch = origFetch;
    }
  });

  test('10. Security: extractNormalizedPhone rejects fabricated prose/parenthesized counts; window.open does not pass noopener feature string', () => {
    const sb = loadPosSandbox();
    assert.strictEqual(sb.extractNormalizedPhone('Flat 12 Block 34 Pin 567890'), '', 'Must not fabricate phone from prose numbers');
    assert.strictEqual(sb.extractNormalizedPhone('Table 12 9876543210'), '919876543210', 'P3: Must ignore unprefixed 2-digit Table number before 10-digit phone');
    assert.strictEqual(sb.extractNormalizedPhone('+1 415-555-2671'), '14155552671', 'International +CC number must normalize cleanly');
    assert.strictEqual(sb.extractNormalizedPhone('91-9876543210'), '919876543210', 'Indian 91-prefixed number must normalize cleanly');
    assert.strictEqual(sb.extractNormalizedPhone('9876543210 (2)'), '919876543210', 'Must not merge parenthesized count into phone');
    assert.strictEqual(sb.extractNormalizedPhone('+91 98765 01234'), '919876501234', 'Formatted +91 number must normalize cleanly');
    assert.strictEqual(sb.extractNormalizedPhone('09830011223'), '919830011223', 'Leading 0 11-digit Indian number must normalize cleanly');

    const openedWin = { opener: 'parent', closed: false };
    sb._setWindowOpenReturn(openedWin);
    const res = sb.openWhatsAppBillLink('9876501234', 'Bill #1001', 1001);
    assert.strictEqual(res.opened, true);
    assert.strictEqual(sb._openedUrls[0].features, undefined, 'Must NOT pass noopener feature string (which forces null return)');
    assert.strictEqual(openedWin.opener, null, 'Must null out openedWin.opener after window.open');
  });

  test('11. Security: renderOrderHistoryCard escapes XSS in billNo/table/id and refuses VOID order WhatsApp sharing', () => {
    const dashCode = fs.readFileSync(path.join(ROOT, 'js', 'dashboard.js'), 'utf8');
    const dashSb = {
      console, Date, Math, JSON, Number, String, Boolean, Array, Object, Set, Map, RegExp,
      window: {},
      document: { getElementById: () => null, addEventListener: () => {} },
      addEventListener: () => {},
      escapeHtml: (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')
    };
    dashSb.window = dashSb;
    vm.runInNewContext(dashCode, dashSb, { filename: 'js/dashboard.js' });

    const xssOrder = {
      id: '1);alert(1);//',
      billNo: '<img src=x onerror=alert(1)>',
      date: '26/11/2026, <script>evil()</script>',
      table: 'Table <b>1</b>',
      paymentMode: 'UPI" onclick="evil()',
      customer: '<svg onload=alert(1)>',
      items: 'Coffee',
      amount: 100
    };
    const htmlCard = dashSb.renderOrderHistoryCard(xssOrder);
    assert.ok(!htmlCard.includes('<img src=x'), 'billNo XSS must be HTML-escaped');
    assert.ok(!htmlCard.includes('<script>evil()'), 'date XSS must be HTML-escaped');
    assert.ok(!htmlCard.includes('viewOrderInvoiceModal(1);alert(1)'), 'Non-numeric order.id must be JSON-quoted & escaped, never raw JS');

    // VOID order cannot be shared on WhatsApp
    const sb = loadPosSandbox({ isOrderVoided: (o) => o && o.status === 'VOID' });
    sb.orderHistory.push({ id: 5001, billNo: 1050, status: 'VOID', customerPhone: '919876543210', amount: 100 });
    sb.shareOrderBillWhatsApp(5001);
    assert.strictEqual(sb._openedUrls.length, 0, 'VOID order must not open WhatsApp');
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
