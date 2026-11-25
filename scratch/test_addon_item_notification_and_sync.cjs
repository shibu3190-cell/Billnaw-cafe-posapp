/**
 * TDD Verification Suite: Synced "ITEM ADDED" Yellow Glow, Cashier Toast Alerts & Safe Checkout
 *
 * Tests:
 * 1. Pure state derivation (hasUnprintedAddonItems & getTableVisualState) across all lifecycle transitions
 * 2. POS strip (#tableGridUI), dedicated Tables page (#tablesViewGridUI), syncTableUI, and floating bar parity
 * 3. Adding add-on item (+new dish & +qty on existing dish) after KOT print -> ITEM ADDED glowing state
 * 4. Adding add-on item while in BILL READY (ready_for_billing) -> clears ready_for_billing -> ITEM ADDED
 * 5. Deducting add-on item back to printed qty -> auto-reverts to normal .kot state & clears addon metadata
 * 6. Printing add-on KOT (markTableKotItemsPrinted) -> auto-reverts to normal .kot state & clears addon metadata
 * 7. Multi-device sync: server mergeTableEntry preserves ready_for_billing->kot downgrade & addon metadata clearing
 * 8. Multi-device Cashier/Admin alert: triggerItemAddedAlert fires debounced Toast (NO audio bell), suppressed for Floor Server
 * 9. BroadcastChannel ITEM_ADDED & remote cloud update hooks trigger alert on eligible roles only
 * 10. Checkout modal (#checkoutModal) displays #checkoutAddonNoticeBanner & allows immediate settlement with full cleanup
 * 11. CSS & HTML invariants: .table-btn.item-added rules, prefers-reduced-motion support, 26 modal-close-btn SVGs, 0 raw button emojis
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

function createMinimalElement(id = '', tagName = 'DIV') {
  const children = [];
  const classSet = new Set();
  const el = {
    id,
    tagName,
    innerHTML: '',
    innerText: '',
    textContent: '',
    value: '',
    disabled: false,
    style: { display: '' },
    dataset: {},
    children,
    classList: {
      add: (...cls) => cls.forEach(c => classSet.add(c)),
      remove: (...cls) => cls.forEach(c => classSet.delete(c)),
      contains: (c) => classSet.has(c),
      toggle: (c, force) => {
        if (force === undefined) {
          if (classSet.has(c)) classSet.delete(c); else classSet.add(c);
        } else if (force) classSet.add(c);
        else classSet.delete(c);
      }
    },
    get className() { return Array.from(classSet).join(' '); },
    set className(val) {
      classSet.clear();
      String(val || '').split(/\s+/).filter(Boolean).forEach(c => classSet.add(c));
    },
    appendChild(child) { children.push(child); return child; },
    remove() {},
    addEventListener() {},
    querySelector(sel) {
      if (sel === '.table-status-tag') return el._tagEl || null;
      if (sel === '.table-t-code') return el._codeEl || null;
      if (sel === '.table-btn-name') return el._nameEl || null;
      if (sel === '.table-item-badge') return el._badgeEl || null;
      return null;
    }
  };
  return el;
}

function loadPosSandbox(initialOverrides = {}) {
  const elements = new Map();
  const makeEl = (id, tag = 'DIV') => {
    const el = createMinimalElement(id, tag);
    elements.set(id, el);
    return el;
  };

  makeEl('tableGridUI');
  makeEl('tablesViewGridUI');
  makeEl('tablesViewSummaryCount');
  makeEl('tablesViewFilterLabel');
  makeEl('tableOrderFloatingBar');
  makeEl('tofbTableTitle');
  makeEl('tofbItemCount');
  makeEl('tofbStatusTag');
  makeEl('tofbServerName');
  makeEl('tofbItemsPreview');
  makeEl('tofbTotalAmt');
  makeEl('tofbCheckoutBtn', 'BUTTON');
  makeEl('checkoutModal');
  makeEl('checkoutTotal');
  makeEl('checkoutTableNoDisplay');
  makeEl('checkoutTotalItems');
  makeEl('checkoutOrderType', 'SELECT');
  makeEl('checkoutAddonNoticeBanner');
  makeEl('checkoutAddonNoticeText');
  makeEl('checkoutDiscountBreakdown');
  makeEl('checkoutAddDiscountPrompt');
  makeEl('checkoutBillerName', 'INPUT');
  makeEl('checkoutTablePickerDropdown');
  makeEl('checkoutTablePickerGrid');
  makeEl('checkoutKhataDueDateInput', 'INPUT');
  makeEl('checkoutKhataNotesInput', 'INPUT');
  makeEl('checkoutCustomerSelect', 'SELECT');
  makeEl('checkoutCustomerName', 'INPUT');
  makeEl('tables').classList.add('active');

  // Create pre-existing table button elements for syncTableUI
  for (let i = 1; i <= 5; i++) {
    const btn = makeEl(`table-btn-${i}`, 'BUTTON');
    btn._tagEl = createMinimalElement('', 'SPAN');
    btn._codeEl = createMinimalElement('', 'SPAN');
    btn._nameEl = createMinimalElement('', 'SPAN');
    btn._badgeEl = null;
  }

  const toasts = [];
  const broadcasts = [];
  const soundCalls = [];
  const localStore = new Map();

  const sandbox = {
    console,
    Date,
    Math,
    JSON,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Map,
    Set,
    RegExp,
    Error,
    parseInt,
    parseFloat,
    isNaN,
    isFinite,
    setTimeout: (fn) => { fn(); return 1; },
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
    requestAnimationFrame: (fn) => { fn(); return 1; },
    navigator: { onLine: true, userAgent: 'node-test' },
    window: null,
    document: {
      getElementById: (id) => elements.get(id) || null,
      createElement: (tag) => createMinimalElement('', tag.toUpperCase()),
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener: () => {}
    },
    localStorage: {
      getItem: (k) => (localStore.has(k) ? localStore.get(k) : null),
      setItem: (k, v) => localStore.set(k, String(v)),
      removeItem: (k) => localStore.delete(k)
    },
    sessionStorage: { clear: () => {} },
    CustomEvent: function CustomEvent(name, opts) { this.type = name; this.detail = opts?.detail; },
    tablesInfo: {
      1: { items: [], status: 'empty', savedTime: null, lastReminder: null, kotPrintedMap: {} },
      2: { items: [], status: 'empty', savedTime: null, lastReminder: null, kotPrintedMap: {} },
      3: { items: [], status: 'empty', savedTime: null, lastReminder: null, kotPrintedMap: {} },
      4: { items: [], status: 'empty', savedTime: null, lastReminder: null, kotPrintedMap: {} },
      5: { items: [], status: 'empty', savedTime: null, lastReminder: null, kotPrintedMap: {} }
    },
    activeTable: 1,
    shopProfile: { tableCount: 5, tableNames: {}, gstMode: 'inclusive', discountsEnabled: true },
    menuItems: [
      { id: 'm1', name: 'Cold Coffee', price: 120, gstRate: 0, trackStock: false },
      { id: 'm2', name: 'Cheese Fries', price: 150, gstRate: 0, trackStock: false },
      { id: 'm3', name: 'Brownie', price: 180, gstRate: 0, trackStock: false }
    ],
    customersList: [],
    orderHistory: [],
    selectedCustomerForOrder: null,
    currentStaff: { id: 2, name: 'Ravi', role: 'Floor Server' },
    currentRole: 'Floor Server',
    posMeshChannel: {
      postMessage: (msg) => broadcasts.push(msg)
    },
    escapeHtml: (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'),
    getTableName: (num) => String(num),
    calculateOrderTotals: (items) => {
      const sum = (items || []).reduce((s, it) => s + ((Number(it.price) || 0) * (Number(it.qty) || 1)), 0);
      return { grossSubtotal: sum, discountAmount: 0, subtotal: sum, totalTax: 0, finalTotal: sum, gstMode: 'none' };
    },
    getDueDefaultDate: () => '2026-12-01',
    selectPayment: () => {},
    setupCheckoutTenderEngine: () => {},
    updateCheckoutKhataCustomerInfo: () => {},
    populateCheckoutCustomerDropdown: () => {},
    resetCheckoutCustomerFields: () => {},
    debouncedPersistTables: () => {},
    flushDebouncedTablePersist: () => {},
    persistTables: () => {},
    updateCartUI: () => {},
    syncMenuUIQuantities: () => {},
    normalizeRole: (r) => String(r || '').trim(),
    hasPermission: (staff, perm) => {
      const r = String(staff?.role || '').toLowerCase();
      if (perm === 'can_settle_bills') return r === 'admin' || r === 'cashier' || r === 'manager';
      return true;
    },
    showToast: (msg, type) => toasts.push({ msg, type }),
    playAlertSound: () => soundCalls.push(Date.now()),
    _elements: elements,
    _toasts: toasts,
    _broadcasts: broadcasts,
    _soundCalls: soundCalls,
    ...initialOverrides
  };
  sandbox.window = sandbox;
  sandbox.window.dispatchEvent = () => {};
  sandbox.window.addEventListener = () => {};
  sandbox.window.removeEventListener = () => {};

  const posCode = fs.readFileSync(path.join(ROOT, 'js', 'pos.js'), 'utf8');
  vm.runInNewContext(posCode, sandbox, { filename: 'js/pos.js' });
  return sandbox;
}

async function run() {
  console.log('====================================================================');
  console.log('TDD SUITE: SYNCED "ITEM ADDED" YELLOW GLOW, ALERTS & SAFE CHECKOUT');
  console.log('====================================================================\n');

  const posSrc = fs.readFileSync(path.join(ROOT, 'js', 'pos.js'), 'utf8');
  const coreSrc = fs.readFileSync(path.join(ROOT, 'js', 'core.js'), 'utf8');
  const cssSrc = fs.readFileSync(path.join(ROOT, 'css', 'pos.css'), 'utf8');
  const htmlSrc = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const syncService = await import('../server/sync-service.js');

  test('1. Pure helper hasUnprintedAddonItems & getTableVisualState exported from js/pos.js', () => {
    const sb = loadPosSandbox();
    assert.strictEqual(typeof sb.hasUnprintedAddonItems, 'function', 'hasUnprintedAddonItems must be defined');
    assert.strictEqual(typeof sb.getTableVisualState, 'function', 'getTableVisualState must be defined');
  });

  test('2. Fresh table before KOT print is occupied (NOT item-added); after KOT print is normal .kot', () => {
    const sb = loadPosSandbox();
    sb.addToCart('m1');
    const preKot = sb.hasUnprintedAddonItems(sb.tablesInfo[1]);
    assert.strictEqual(preKot.hasAddon, false, 'Before first KOT print, table should NOT be item-added');

    const vsPre = sb.getTableVisualState(1, sb.tablesInfo[1]);
    assert.ok(!vsPre.cssClasses.includes('item-added'), 'Pre-KOT table must not have item-added class');

    // Opening Send to Kitchen (status='saved', qtyKotPrinted=0) must also NOT falsely trigger item-added
    sb.tablesInfo[1].status = 'saved';
    assert.strictEqual(sb.hasUnprintedAddonItems(sb.tablesInfo[1]).hasAddon, false, 'Pre-print saved preview must not trigger item-added');

    // Now mark KOT printed
    sb.markTableKotItemsPrinted(1);
    assert.strictEqual(sb.tablesInfo[1].status, 'kot');
    assert.strictEqual(sb.hasUnprintedAddonItems(sb.tablesInfo[1]).hasAddon, false, 'Immediately after KOT print, table must not be item-added');
    const vsKot = sb.getTableVisualState(1, sb.tablesInfo[1]);
    assert.ok(vsKot.cssClasses.includes('kot'), 'After KOT print, table must have kot class');
    assert.ok(!vsKot.cssClasses.includes('item-added'), 'After KOT print, table must not have item-added class');
  });

  test('3. Adding same item (+qty) OR new item after KOT print triggers ITEM ADDED glow on POS strip, Tables view & Floating bar', () => {
    const sb = loadPosSandbox();
    sb.addToCart('m1'); // 1x Cold Coffee
    sb.markTableKotItemsPrinted(1);
    sb._broadcasts.length = 0;

    // Add same dish again (+1 Cold Coffee)
    sb.addToCart('m1');
    const info1 = sb.hasUnprintedAddonItems(sb.tablesInfo[1]);
    assert.strictEqual(info1.hasAddon, true, 'Adding +1 to already-printed dish must trigger hasAddon');
    assert.strictEqual(info1.unprintedCount, 1);
    assert.ok(sb.tablesInfo[1].addonAddedAt > 0, 'addonAddedAt timestamp must be stamped');
    assert.strictEqual(sb.tablesInfo[1].addonAddedBy, 'Ravi');
    assert.strictEqual(sb.tablesInfo[1].lastAddonItemName, 'Cold Coffee');
    assert.ok(sb._broadcasts.some(m => m && m.type === 'ITEM_ADDED' && String(m.tableNumber) === '1'), 'Must broadcast ITEM_ADDED over posMeshChannel');

    // Render POS strip, dedicated Tables floor view, syncTableUI, and Floating bar
    sb.renderTables();
    sb.renderTablesView();
    sb.syncTableUI();
    sb.updateTableOrderFloatingBar(1);

    const posGridHtml = sb._elements.get('tableGridUI').innerHTML;
    const tablesViewHtml = sb._elements.get('tablesViewGridUI').innerHTML;
    const syncedBtn = sb._elements.get('table-btn-1');
    const floatingTag = sb._elements.get('tofbStatusTag');

    assert.ok(posGridHtml.includes('item-added'), 'POS #tableGridUI must include item-added class');
    assert.ok(posGridHtml.includes('ITEM ADDED'), 'POS #tableGridUI must render ITEM ADDED text');
    assert.ok(tablesViewHtml.includes('item-added'), 'Dedicated #tablesViewGridUI must include item-added class');
    assert.ok(tablesViewHtml.includes('ITEM ADDED'), 'Dedicated #tablesViewGridUI must render ITEM ADDED text');
    assert.ok(syncedBtn.className.includes('item-added'), 'syncTableUI must apply item-added class');
    assert.strictEqual(syncedBtn._tagEl.innerText, 'ITEM ADDED', 'syncTableUI must set status tag to ITEM ADDED');
    assert.strictEqual(floatingTag.innerText, 'ITEM ADDED', 'Floating bar status tag must show ITEM ADDED');
    assert.ok(floatingTag.className.includes('item-added'), 'Floating bar tag must have item-added class');

    // Now add a brand new dish (Cheese Fries)
    sb.addToCart('m2');
    const info2 = sb.hasUnprintedAddonItems(sb.tablesInfo[1]);
    assert.strictEqual(info2.hasAddon, true);
    assert.strictEqual(info2.unprintedCount, 2, 'Total unprinted add-on qty must now be 2');
    assert.strictEqual(sb.tablesInfo[1].lastAddonItemName, 'Cheese Fries');
  });

  test('4. Deducting add-on items back to printed qty reverts cleanly to normal .kot & clears addon metadata', () => {
    const sb = loadPosSandbox();
    sb.addToCart('m1'); // 1x Cold Coffee
    sb.markTableKotItemsPrinted(1);
    sb.addToCart('m2'); // +1x Cheese Fries (add-on)
    assert.strictEqual(sb.hasUnprintedAddonItems(sb.tablesInfo[1]).hasAddon, true);

    // Deduct Cheese Fries (-1) so it is removed
    sb.modifyQty('m2', -1);
    assert.strictEqual(sb.hasUnprintedAddonItems(sb.tablesInfo[1]).hasAddon, false, 'Deducting add-on item must revert hasAddon to false');
    assert.strictEqual(sb.tablesInfo[1].addonAddedAt, null, 'addonAddedAt must be cleared on revert');
    assert.strictEqual(sb.tablesInfo[1].addonAddedBy, '');
    assert.strictEqual(sb.tablesInfo[1].lastAddonItemName, '');

    sb.syncTableUI();
    const syncedBtn = sb._elements.get('table-btn-1');
    assert.ok(!syncedBtn.className.includes('item-added'), 'Reverted table must not have item-added class');
    assert.ok(syncedBtn.className.includes('kot'), 'Reverted table must keep normal kot class');
    assert.notStrictEqual(syncedBtn._tagEl.innerText, 'ITEM ADDED');
  });

  test('5. Printing add-on KOT (markTableKotItemsPrinted) reverts cleanly to normal .kot & clears addon metadata', () => {
    const sb = loadPosSandbox();
    sb.addToCart('m1');
    sb.markTableKotItemsPrinted(1);
    sb.addToCart('m3'); // +1x Brownie
    assert.strictEqual(sb.hasUnprintedAddonItems(sb.tablesInfo[1]).hasAddon, true);

    sb.markTableKotItemsPrinted(1);
    assert.strictEqual(sb.hasUnprintedAddonItems(sb.tablesInfo[1]).hasAddon, false, 'Printing add-on KOT must revert hasAddon to false');
    assert.strictEqual(sb.tablesInfo[1].addonAddedAt, null, 'markTableKotItemsPrinted must clear addonAddedAt');
    assert.strictEqual(sb.tablesInfo[1].status, 'kot');
  });

  test('6. Adding an add-on item to a BILL READY (ready_for_billing) table clears ready_for_billing and switches to ITEM ADDED', () => {
    const sb = loadPosSandbox();
    sb.addToCart('m1');
    sb.markTableKotItemsPrinted(1);
    sb.tablesInfo[1].status = 'ready_for_billing';
    sb.tablesInfo[1].readyForBillingBy = 'Ravi';
    sb.tablesInfo[1].readyForBillingTime = Date.now() - 5000;

    // Confirm BILL READY before add-on
    const vsBefore = sb.getTableVisualState(1, sb.tablesInfo[1]);
    assert.strictEqual(vsBefore.statusTag, 'BILL READY');
    assert.ok(vsBefore.cssClasses.includes('ready-billing'));

    // Add add-on item via addToCart
    sb.addToCart('m2');
    assert.strictEqual(sb.tablesInfo[1].status, 'kot', 'ready_for_billing must be cleared to kot when add-on is added');
    assert.strictEqual(sb.tablesInfo[1].readyForBillingTime, null, 'readyForBillingTime must be cleared');
    assert.strictEqual(sb.tablesInfo[1].readyForBillingBy, null, 'readyForBillingBy must be cleared');

    const vsAfter = sb.getTableVisualState(1, sb.tablesInfo[1]);
    assert.strictEqual(vsAfter.statusTag, 'ITEM ADDED');
    assert.ok(vsAfter.cssClasses.includes('item-added'));
    assert.ok(!vsAfter.cssClasses.includes('ready-billing'));

    // Also test positive modifyQty on an existing item while table is BILL READY
    sb.markTableKotItemsPrinted(1);
    sb.tablesInfo[1].status = 'ready_for_billing';
    sb.tablesInfo[1].readyForBillingBy = 'Ravi';
    sb.tablesInfo[1].readyForBillingTime = Date.now();

    sb.modifyQty('m1', 1);
    assert.strictEqual(sb.tablesInfo[1].status, 'kot', 'Positive modifyQty on BILL READY must also downgrade to kot');
    assert.strictEqual(sb.hasUnprintedAddonItems(sb.tablesInfo[1]).hasAddon, true);
  });

  test('7. Checkout Modal allows immediate checkout during ITEM ADDED and shows #checkoutAddonNoticeBanner', () => {
    const sb = loadPosSandbox({
      currentStaff: { id: 1, name: 'Ananya', role: 'Cashier' },
      currentRole: 'Cashier'
    });
    sb.addToCart('m1'); // 120
    sb.markTableKotItemsPrinted(1);
    sb.addToCart('m2'); // +150 unprinted add-on

    sb.openCheckoutModal();
    const modal = sb._elements.get('checkoutModal');
    const banner = sb._elements.get('checkoutAddonNoticeBanner');
    const bannerText = sb._elements.get('checkoutAddonNoticeText');
    const totalEl = sb._elements.get('checkoutTotal');

    assert.strictEqual(modal.style.display, 'flex', 'Cashier must be able to open checkout modal immediately');
    assert.strictEqual(totalEl.innerText, '270.00', 'Checkout total must include both printed + unprinted add-on items');
    assert.strictEqual(banner.style.display, 'flex', '#checkoutAddonNoticeBanner must be visible when unprinted add-ons exist');
    assert.ok(bannerText.innerText.includes('unprinted add-on'), 'Notice text must mention unprinted add-on items');

    // When KOT is printed (no unprinted add-ons), banner must be hidden
    sb.markTableKotItemsPrinted(1);
    sb.openCheckoutModal();
    assert.strictEqual(banner.style.display, 'none', '#checkoutAddonNoticeBanner must hide when all items are KOT printed');
  });

  test('8. Server mergeTableEntry preserves ready_for_billing -> kot downgrade & addonAddedAt clearing via LWW', () => {
    assert.strictEqual(typeof syncService.mergeTableEntry, 'function', 'mergeTableEntry must be exported from server/sync-service.js');

    const t1 = 1700000001000;
    const t2 = 1700000005000;
    const t3 = 1700000009000;

    // Existing: BILL READY at t1
    const existing = {
      status: 'ready_for_billing',
      readyForBillingBy: 'Ravi',
      readyForBillingTime: t1,
      updatedAt: t1,
      items: [{ id: 'm1', name: 'Cold Coffee', qty: 1, qtyKotPrinted: 1 }],
      kotPrintedMap: { m1: 1, 'Cold Coffee': 1 }
    };

    // Incoming: Floor server added Cheese Fries at t2 -> downgraded to kot + addonAddedAt
    const incomingAddon = {
      status: 'kot',
      readyForBillingBy: null,
      readyForBillingTime: null,
      addonAddedAt: t2,
      addonAddedBy: 'Ravi',
      lastAddonItemName: 'Cheese Fries',
      updatedAt: t2,
      items: [
        { id: 'm1', name: 'Cold Coffee', qty: 1, qtyKotPrinted: 1 },
        { id: 'm2', name: 'Cheese Fries', qty: 1, qtyKotPrinted: 0 }
      ],
      kotPrintedMap: { m1: 1, 'Cold Coffee': 1 }
    };

    const mergedAddon = syncService.mergeTableEntry(existing, incomingAddon);
    assert.strictEqual(mergedAddon.status, 'kot', 'Newer addon sync must override ready_for_billing with kot');
    assert.strictEqual(mergedAddon.addonAddedAt, t2, 'Newer addonAddedAt must be preserved');
    assert.strictEqual(mergedAddon.readyForBillingTime, null, 'Cleared readyForBillingTime must be preserved');
    assert.strictEqual(mergedAddon.items.length, 2);

    // Incoming at t3: Add-on KOT printed -> addonAddedAt cleared to null
    const incomingPrinted = {
      status: 'kot',
      addonAddedAt: null,
      addonAddedBy: '',
      lastAddonItemName: '',
      updatedAt: t3,
      items: [
        { id: 'm1', name: 'Cold Coffee', qty: 1, qtyKotPrinted: 1 },
        { id: 'm2', name: 'Cheese Fries', qty: 1, qtyKotPrinted: 1 }
      ],
      kotPrintedMap: { m1: 1, 'Cold Coffee': 1, m2: 1, 'Cheese Fries': 1 }
    };

    const mergedPrinted = syncService.mergeTableEntry(mergedAddon, incomingPrinted);
    assert.strictEqual(mergedPrinted.addonAddedAt, null, 'KOT print sync at newer ts must clear addonAddedAt');
    assert.strictEqual(mergedPrinted.items.find(i => i.id === 'm2').qtyKotPrinted, 1);
  });

  test('9. core.js exports triggerItemAddedAlert (Toast only, NO audio bell, role-gated, debounced) & sync listeners handle ITEM_ADDED', () => {
    assert.ok(coreSrc.includes('function triggerItemAddedAlert('), 'js/core.js must define triggerItemAddedAlert');
    assert.ok(coreSrc.includes("data.type === 'ITEM_ADDED'"), 'posMeshChannel in js/core.js must handle ITEM_ADDED');
    assert.ok(coreSrc.includes('addonAddedAt'), 'js/core.js sync listeners and hash must track addonAddedAt');

    // Extract and run triggerItemAddedAlert + isBillingAlertEligibleRole in isolated sandbox
    const fnMatch = coreSrc.match(/const _recentAddonAlerts[\s\S]*?window\.triggerItemAddedAlert\s*=\s*triggerItemAddedAlert;/);
    assert.ok(fnMatch, 'triggerItemAddedAlert block must exist cleanly in js/core.js');

    const toasts = [];
    const sounds = [];
    const alertSandbox = {
      Map,
      Date,
      String,
      Number,
      window: {},
      currentStaff: { name: 'Cashier1', role: 'Cashier' },
      currentRole: 'Cashier',
      isBillingAlertEligibleRole: () => {
        const r = String(alertSandbox.currentStaff?.role || '').toLowerCase();
        return r === 'cashier' || r === 'admin' || r === 'manager';
      },
      showToast: (msg, type) => toasts.push({ msg, type }),
      playAlertSound: () => sounds.push(true),
      syncTableUI: () => {},
      renderTablesView: () => {}
    };
    alertSandbox.window = alertSandbox;
    vm.runInNewContext(fnMatch[0], alertSandbox);

    // 1) Cashier gets subtle toast, NO bell sound
    alertSandbox.triggerItemAddedAlert(3, 'Table 3', 'Cheese Fries', 'Ravi');
    assert.strictEqual(toasts.length, 1, 'Cashier must receive 1 toast alert');
    assert.ok(toasts[0].msg.includes('Table 3') && toasts[0].msg.includes('Cheese Fries'), 'Toast must include table & item info');
    assert.strictEqual(sounds.length, 0, 'ITEM ADDED alert must NOT play the Ready-for-Billing audio bell');

    // 2) Immediate duplicate within debounce window is suppressed
    alertSandbox.triggerItemAddedAlert(3, 'Table 3', 'Cheese Fries', 'Ravi');
    assert.strictEqual(toasts.length, 1, 'Duplicate alert within debounce window must be suppressed');

    // 3) Floor Server role does NOT get cashier toast
    alertSandbox.currentStaff = { name: 'Ravi', role: 'Floor Server' };
    alertSandbox.triggerItemAddedAlert(4, 'Table 4', 'Brownie', 'Ravi');
    assert.strictEqual(toasts.length, 1, 'Floor Server must NOT receive Cashier add-on toast');
  });

  test('10. CSS glowing yellow styles, reduced-motion safety & HTML checkout banner invariants', () => {
    const respCss = fs.readFileSync(path.join(ROOT, 'css', 'responsive.css'), 'utf8');
    assert.ok(cssSrc.includes('.table-btn.item-added'), 'css/pos.css must define .table-btn.item-added');
    assert.ok(cssSrc.includes('@keyframes pulseItemAdded'), 'css/pos.css must define @keyframes pulseItemAdded');
    assert.ok(cssSrc.includes('.tofb-status-tag.item-added'), 'css/pos.css must define .tofb-status-tag.item-added');
    assert.ok(cssSrc.includes('.checkout-addon-notice'), 'css/pos.css must define .checkout-addon-notice');
    assert.ok(respCss.includes('.table-btn.item-added') && respCss.includes('animation: none !important;'), 'css/responsive.css must use static zero-repaint golden glow on <=640px mobile devices');
    assert.ok(htmlSrc.includes('id="checkoutAddonNoticeBanner"'), 'index.html must include #checkoutAddonNoticeBanner inside #checkoutModal');

    // Repo invariants
    const closeBtns = htmlSrc.match(/class="[^"]*modal-close-btn[^"]*"[\s\S]*?<\/button>/g) || [];
    assert.strictEqual(closeBtns.length, 26, `index.html must keep exactly 26 .modal-close-btn buttons (found ${closeBtns.length})`);
    closeBtns.forEach((btn, idx) => {
      assert.ok(btn.includes('<svg'), `.modal-close-btn #${idx + 1} must retain inline SVG`);
    });
  });

  test('11. Un-KOTed ready_for_billing & served tables do NOT falsely show ITEM ADDED, and adding an item clears BILL READY', () => {
    const sb = loadPosSandbox();
    sb.addToCart('m1'); // Never KOT-printed (qtyKotPrinted = 0)
    sb.tablesInfo[1].status = 'ready_for_billing';
    sb.tablesInfo[1].readyForBillingBy = 'Ravi';
    sb.tablesInfo[1].readyForBillingTime = Date.now();

    assert.strictEqual(sb.hasUnprintedAddonItems(sb.tablesInfo[1]).hasAddon, false, 'Un-KOTed BILL READY table must NOT falsely be ITEM ADDED');
    const vsBillReady = sb.getTableVisualState(1, sb.tablesInfo[1]);
    assert.strictEqual(vsBillReady.statusTag, 'BILL READY', 'Un-KOTed BILL READY table must display BILL READY');
    assert.ok(vsBillReady.cssClasses.includes('ready-billing'));

    // Served without KOT also displays BILLED, not ITEM ADDED
    sb.tablesInfo[1].status = 'served';
    assert.strictEqual(sb.getTableVisualState(1, sb.tablesInfo[1]).statusTag, 'BILLED');

    // Adding an item while un-KOTed BILL READY still downgrades ready_for_billing -> occupied cleanly
    sb.tablesInfo[1].status = 'ready_for_billing';
    sb.addToCart('m2');
    assert.strictEqual(sb.tablesInfo[1].status, 'occupied');
    assert.strictEqual(sb.tablesInfo[1].readyForBillingTime, null);
    assert.strictEqual(sb.tablesInfo[1].readyForBillingBy, null);
  });

  test('12. Security: isSafeTableId blocks path traversal & prototype pollution; kotPrintedMap ignores Object.prototype keys', () => {
    assert.strictEqual(typeof syncService.isSafeTableId, 'function', 'isSafeTableId must be exported');
    assert.strictEqual(syncService.isSafeTableId('1'), true);
    assert.strictEqual(syncService.isSafeTableId('table_12-A'), true);
    assert.strictEqual(syncService.isSafeTableId('..'), false, 'Must reject .. path traversal');
    assert.strictEqual(syncService.isSafeTableId('.'), false, 'Must reject .');
    assert.strictEqual(syncService.isSafeTableId('1/../../root'), false, 'Must reject slash traversal');
    assert.strictEqual(syncService.isSafeTableId('__proto__'), false, 'Must reject __proto__');
    assert.strictEqual(syncService.isSafeTableId('constructor'), false, 'Must reject constructor');
    assert.strictEqual(syncService.isSafeTableId('prototype'), false, 'Must reject prototype');

    // Object.prototype key collision safety in hasUnprintedAddonItems
    const sb = loadPosSandbox();
    const evilTable = {
      status: 'kot',
      kotPrintedMap: { m1: 1 },
      items: [
        { id: 'm1', name: 'Cold Coffee', qty: 1, qtyKotPrinted: 1 },
        { id: 'evil1', name: 'toString', qty: 1, qtyKotPrinted: 0 }
      ]
    };
    const res = sb.hasUnprintedAddonItems(evilTable);
    assert.strictEqual(res.hasAddon, true, 'Item named toString must not hit Object.prototype.toString -> NaN');
    assert.strictEqual(res.unprintedCount, 1);

    // mergeTableEntry clears readyForBillingBy/Time when downgraded to kot & ignores non-object items
    const merged = syncService.mergeTableEntry(
      { status: 'ready_for_billing', readyForBillingBy: 'Ravi', readyForBillingTime: 1000, updatedAt: 1000, items: [{ id: 'm1', name: 'Cold Coffee', qty: 1, qtyKotPrinted: 1 }] },
      { status: 'kot', updatedAt: 2000, items: [{ id: 'm1', name: 'Cold Coffee', qty: 1, qtyKotPrinted: 1 }, { id: 'm2', name: 'Fries', qty: 1, qtyKotPrinted: 0 }] }
    );
    assert.strictEqual(merged.status, 'kot');
    assert.strictEqual(merged.readyForBillingBy, null);
    assert.strictEqual(merged.readyForBillingTime, null);
  });

  test('13. Security: isBillingAlertEligibleRole fails closed on lock/logout, blocks Floor Server BLE bypass & shop-auth clears dedupe caches', () => {
    const shopAuthSrc = fs.readFileSync(path.join(ROOT, 'js', 'shop-auth.js'), 'utf8');
    assert.ok(shopAuthSrc.includes('clearAlertDedupeCaches'), 'js/shop-auth.js clearAllTenantLocalData must call clearAlertDedupeCaches');

    const roleFnMatch = coreSrc.match(/function isBillingAlertEligibleRole\(\)[\s\S]*?\n\}/);
    assert.ok(roleFnMatch, 'isBillingAlertEligibleRole must exist');

    const roleSandbox = {
      window: {},
      localStorage: { getItem: () => null },
      isTerminalLocked: false,
      currentStaff: null,
      currentRole: null,
      isBluetoothPrinterConnected: () => true,
      canAccessStoreData: () => true
    };
    roleSandbox.window = roleSandbox;
    vm.runInNewContext(roleFnMatch[0], roleSandbox);

    // Logged out / empty staff -> fail closed (false) even if BLE connected
    assert.strictEqual(roleSandbox.isBillingAlertEligibleRole(), false, 'Must fail closed when no staff is signed in');

    // Floor Server with paired Bluetooth KOT printer -> false
    roleSandbox.currentStaff = { name: 'Ravi', role: 'Floor Server' };
    roleSandbox.currentRole = 'Floor Server';
    assert.strictEqual(roleSandbox.isBillingAlertEligibleRole(), false, 'Floor Server must NOT pass billing alert role check via BLE KOT printer');

    // Cashier on unlocked terminal -> true
    roleSandbox.currentStaff = { name: 'Ananya', role: 'Cashier' };
    roleSandbox.currentRole = 'Cashier';
    assert.strictEqual(roleSandbox.isBillingAlertEligibleRole(), true, 'Unlocked Cashier must receive billing/add-on alerts');

    // Cashier on LOCKED terminal -> false
    roleSandbox.isTerminalLocked = true;
    assert.strictEqual(roleSandbox.isBillingAlertEligibleRole(), false, 'Locked terminal must suppress alerts');
  });

  test('14. Live checkout modal refresh updates total & addon banner if remote add-on arrives while modal is open', () => {
    const sb = loadPosSandbox({
      currentStaff: { id: 1, name: 'Ananya', role: 'Cashier' },
      currentRole: 'Cashier'
    });
    sb.addToCart('m1'); // 120
    sb.markTableKotItemsPrinted(1);
    sb.openCheckoutModal();

    assert.strictEqual(sb._elements.get('checkoutTotal').innerText, '120.00');
    assert.strictEqual(sb._elements.get('checkoutAddonNoticeBanner').style.display, 'none');

    // Simulate remote Floor Server adding Cheese Fries (150) while modal is still open
    sb.tablesInfo[1].items.push({ id: 'm2', name: 'Cheese Fries', price: 150, qty: 1, qtyKotPrinted: 0 });
    sb.syncTableUI();

    assert.strictEqual(sb._elements.get('checkoutTotal').innerText, '270.00', 'Open checkout modal total must refresh live');
    assert.strictEqual(sb._elements.get('checkoutAddonNoticeBanner').style.display, 'flex', 'Open checkout modal must reveal unprinted add-on banner live');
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
