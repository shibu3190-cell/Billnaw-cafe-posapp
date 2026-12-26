#!/usr/bin/env node
/**
 * scratch/test_kot_note_selling_items_menu_bulk.cjs
 * Regression suite for:
 *  1. KOT popup untouched-until-clicked comment box + ESC/POS & HTML slip print
 *  2. Reports "Selling Items" card + drill-down modal (Qty/Price, search, Today/Yesterday/This Month, Cashier RBAC)
 *  3. Menu Inventory horizontal scrollable category strip
 *  4. Menu Inventory long-press multi-select (Bulk Out of Stock, Back In Stock, Bulk Delete, RBAC, single batched sync)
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

function makeMockEl(id = '', tag = 'div') {
  const classes = new Set();
  const attrs = {};
  const listeners = {};
  return {
    id,
    tagName: tag.toUpperCase(),
    value: '',
    innerHTML: '',
    innerText: '',
    textContent: '',
    disabled: false,
    focused: false,
    style: { display: '' },
    dataset: {},
    classList: {
      add: (...cs) => cs.forEach(c => classes.add(c)),
      remove: (...cs) => cs.forEach(c => classes.delete(c)),
      toggle: (c, force) => {
        if (force === undefined) {
          if (classes.has(c)) classes.delete(c); else classes.add(c);
        } else if (force) {
          classes.add(c);
        } else {
          classes.delete(c);
        }
      },
      contains: (c) => classes.has(c)
    },
    setAttribute: (k, v) => { attrs[k] = String(v); },
    getAttribute: (k) => (k in attrs ? attrs[k] : null),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: (ev, fn) => { (listeners[ev] = listeners[ev] || []).push(fn); },
    focus() { this.focused = true; },
    _listeners: listeners,
    _attrs: attrs
  };
}

(async function runSuite() {
  console.log('\n====================================================================');
  console.log('🧪 SUITE: KOT COMMENT + SELLING ITEMS + SCROLLABLE CATS + MENU BULK');
  console.log('====================================================================\n');

  const indexHtml = read('index.html');
  const posJs = read('js/pos.js');
  const dashJs = read('js/dashboard.js');
  const menuJs = read('js/menu.js');
  const posCss = read('css/pos.css');
  const modalsCss = read('css/modals.css');

  // -------------------------------------------------------------------------
  // 1. Invariants & Static Markup Checks
  // -------------------------------------------------------------------------
  await test('INV-01: index.html preserves exact 26 .modal-close-btn SVG buttons and uses collision-free .selling-items-close-btn', () => {
    const closeBtnMatches = indexHtml.match(/<button\b[^>]*class=["'][^"']*modal-close-btn[^"']*["'][^>]*><svg[^>]*>.*?<\/svg><\/button>/g) || [];
    assert.strictEqual(closeBtnMatches.length, 26, `Expected exactly 26 modal-close-btn SVGs, got ${closeBtnMatches.length}`);
    assert.ok(indexHtml.includes('id="sellingItemsModal"'), 'sellingItemsModal must exist');
    assert.ok(indexHtml.includes('class="selling-items-close-btn"'), 'sellingItemsModal must use .selling-items-close-btn');
    assert.ok(indexHtml.includes('id="kotCommentToggleBtn"'), 'kotCommentToggleBtn must exist in kotModal');
    assert.ok(indexHtml.includes('id="kotCommentWrap" class="kot-comment-wrap" style="display: none;"'), 'kotCommentWrap must start collapsed');
    assert.ok(indexHtml.includes('id="printKotNoteBox"'), 'printKotNoteBox must exist inside #print-kot');
    assert.ok(indexHtml.includes('id="menuBulkActionBar"'), 'menuBulkActionBar must exist in Menu Inventory');
  });

  // -------------------------------------------------------------------------
  // 2. Feature 1: KOT Popup Comment Box + ESC/POS Thermal & HTML Slip Print
  // -------------------------------------------------------------------------
  await test('F1-01: KOT comment box starts untouched/collapsed, appends quick chips without duplicates, caps at 200 chars, and resets cleanly', () => {
    const els = {
      kotCommentInput: makeMockEl('kotCommentInput', 'textarea'),
      kotCommentWrap: makeMockEl('kotCommentWrap'),
      kotCommentToggleBtn: makeMockEl('kotCommentToggleBtn', 'button'),
      kotModal: makeMockEl('kotModal'),
      printKotHeaderTitle: makeMockEl('printKotHeaderTitle', 'h2'),
      printKotTableNo: makeMockEl('printKotTableNo', 'span'),
      printKotDisplayNo: makeMockEl('printKotDisplayNo', 'h3'),
      printKotTime: makeMockEl('printKotTime', 'span'),
      printKotBiller: makeMockEl('printKotBiller', 'span'),
      printKotItems: makeMockEl('printKotItems', 'div'),
      printKotNoteBox: makeMockEl('printKotNoteBox', 'div')
    };
    els.kotCommentWrap.style.display = 'none';

    const sandbox = {
      window: {},
      document: { getElementById: (id) => els[id] || null, querySelector: () => null, querySelectorAll: () => [], body: { classList: makeMockEl().classList }, addEventListener: () => {} },
      localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      sessionStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      navigator: {},
      console,
      setTimeout,
      clearTimeout,
      Date,
      Math,
      JSON,
      escapeHtml: (v) => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;' }[c]))
    };
    sandbox.window = sandbox;

    // Extract the KOT comment helpers + populateKotPrintDom cleanly
    const startIdx = posJs.indexOf('function resetKotCommentBox()');
    const endIdx = posJs.indexOf('window.getKotCommentValue = getKotCommentValue;') + 'window.getKotCommentValue = getKotCommentValue;'.length;
    const domStart = posJs.indexOf('function populateKotPrintDom(record)');
    const domEnd = posJs.indexOf('async function testPrinterSlot(');
    assert.ok(startIdx > 0 && endIdx > startIdx, 'KOT comment helpers must exist in js/pos.js');
    assert.ok(domStart > 0 && domEnd > domStart, 'populateKotPrintDom must exist in js/pos.js');

    vm.runInNewContext(posJs.slice(startIdx, endIdx) + '\n' + posJs.slice(domStart, domEnd), sandbox);

    // Initially untouched
    assert.strictEqual(els.kotCommentWrap.style.display, 'none');
    assert.strictEqual(sandbox.getKotCommentValue(), '');

    // Toggle open focuses input
    sandbox.toggleKotCommentBox(true);
    assert.strictEqual(els.kotCommentWrap.style.display, 'block');
    assert.strictEqual(els.kotCommentToggleBtn.style.display, 'none');
    assert.strictEqual(els.kotCommentInput.focused, true);

    // Quick chips append cleanly without duplicating
    sandbox.appendKotCommentChip('Less Spicy');
    sandbox.appendKotCommentChip('No Onion');
    sandbox.appendKotCommentChip('less spicy'); // duplicate ignored
    assert.strictEqual(sandbox.getKotCommentValue(), 'Less Spicy, No Onion');

    // Newline normalization & 200-char cap
    els.kotCommentInput.value = 'Line1\nLine2\t' + 'A'.repeat(250);
    const normalized = sandbox.getKotCommentValue();
    assert.strictEqual(normalized.length, 200);
    assert.ok(!normalized.includes('\n') && !normalized.includes('\t'));

    // HTML KOT slip rendering shows note when present, hides when empty
    sandbox.populateKotPrintDom({
      tableNo: 'T4',
      kotDisplayNo: 'KOT #12',
      billerName: 'Abhijit',
      billerRole: 'Server',
      notes: 'Less Spicy, No Onion',
      items: [{ name: 'Chicken Curry', qty: 2 }]
    });
    assert.strictEqual(els.printKotNoteBox.style.display, 'block');
    assert.strictEqual(els.printKotNoteBox.textContent, 'NOTE: Less Spicy, No Onion');

    sandbox.populateKotPrintDom({
      tableNo: 'T4',
      kotDisplayNo: 'KOT #13',
      items: [{ name: 'Tea', qty: 1 }]
    });
    assert.strictEqual(els.printKotNoteBox.style.display, 'none');
    assert.strictEqual(els.printKotNoteBox.textContent, '');

    // Reset collapses & clears comment
    sandbox.resetKotCommentBox();
    assert.strictEqual(els.kotCommentInput.value, '');
    assert.strictEqual(els.kotCommentWrap.style.display, 'none');
    assert.strictEqual(els.kotCommentToggleBtn.style.display, 'inline-flex');
  });

  await test('F1-02: ThermalPrinterBridge.generateEscPosCommands strips ESC/POS control chars, prints KOT comment boldly, and Cloud Relay preserves notes', async () => {
    const bridgeMod = await import(pathToFileURL(path.join(ROOT, 'src', 'core', 'platform-bridge.js')).href);
    const { ThermalPrinterBridge, enqueueCloudKotPrintJob } = bridgeMod;
    const bytes58 = ThermalPrinterBridge.generateEscPosCommands({
      jobType: 'KOT',
      kotDisplayNo: 'KOT #22',
      table: 'T3',
      biller: 'Rahul',
      notes: 'Less Spicy\x1Bp\x00\x19\xFA\x1DV\x00, No Onion, Parcel\x07\x10',
      items: [{ name: 'Masala Dosa', qty: 2, price: 120 }]
    }, '58mm', { isKot: true, storeProfile: { name: 'Secret Cafe', gstin: '27AAAAA0000A1Z5', upiId: 'cafe@upi' } });

    const buf58 = Buffer.from(bytes58);
    const text58 = buf58.toString('utf8');
    assert.ok(text58.includes('KITCHEN TICKET'), 'Must include KOT header');
    assert.ok(text58.includes('NOTE: Less Spicy'), 'Must print wrapped KOT comment on 58mm thermal slip');
    assert.ok(text58.includes('Parcel'), 'Must include full wrapped KOT comment');
    assert.ok(text58.includes('*** END OF KOT ***'), 'Must include KOT footer');
    assert.ok(!text58.includes('Secret Cafe') && !text58.includes('27AAAAA0000A1Z5') && !text58.includes('cafe@upi'), 'KOT must stay strictly isolated from customer billing metadata');
    // Verify injected raw ESC/POS control sequences (ESC p drawer kick, GS V cut, BEL, DLE, NUL) are completely stripped from note slice
    const noteStartIdx = buf58.indexOf(Buffer.from('NOTE: '));
    const endKotIdx = buf58.indexOf(Buffer.from('*** END OF KOT ***'));
    const noteSlice = buf58.slice(noteStartIdx, endKotIdx);
    assert.strictEqual(noteSlice.indexOf(Buffer.from([0x1B, 0x70])), -1, 'Injected ESC p drawer kick must be stripped');
    assert.strictEqual(noteSlice.indexOf(Buffer.from([0x1D, 0x56])), -1, 'Injected GS V paper cut must be stripped');
    assert.strictEqual(noteSlice.indexOf(0x07), -1, 'Injected BEL must be stripped');
    assert.strictEqual(noteSlice.indexOf(0x10), -1, 'Injected DLE must be stripped');

    // Verify Cloud Print Relay (enqueueCloudKotPrintJob) preserves sanitized notes & special_instructions
    let capturedRelayDoc = null;
    await enqueueCloudKotPrintJob({
      jobType: 'KOT',
      tableNo: 'T3',
      kotId: 'KOT-22',
      items: [{ name: 'Masala Dosa', qty: 2 }],
      notes: 'Less Spicy\x1BV\nNo Onion'
    }, {
      shopId: 'SHOP_RELAY_TEST',
      setDoc: async (doc) => { capturedRelayDoc = doc; }
    });
    assert.ok(capturedRelayDoc, 'Relay jobDoc must be written');
    assert.strictEqual(capturedRelayDoc.notes, 'Less Spicy V No Onion');
    assert.strictEqual(capturedRelayDoc.special_instructions, 'Less Spicy V No Onion');
  });

  // -------------------------------------------------------------------------
  // 3. Feature 2: Selling Items Card & Interactive Drill-Down Modal
  // -------------------------------------------------------------------------
  await test('F2-01 & F2-02: Selling Items aggregates all items (Qty + Price), filters Today/Yesterday/This Month, searches, sorts, and enforces Cashier RBAC', () => {
    const today = new Date();
    const fmt = (dt) => `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
    const todayISO = fmt(today);
    const yDate = new Date(today.getTime());
    yDate.setDate(yDate.getDate() - 1);
    const yesterdayISO = fmt(yDate);
    const monthISO = todayISO.slice(0, 7);
    const earlierDayInMonth = `${monthISO}-01`;

    const periodBtns = ['today', 'yesterday', 'month'].map(p => {
      const b = makeMockEl(`pill-${p}`, 'button');
      b.setAttribute('data-period', p);
      return b;
    });
    const els = {
      sellingItemsModal: makeMockEl('sellingItemsModal'),
      sellingItemsModalSub: makeMockEl('sellingItemsModalSub'),
      sellingItemsPeriodPills: { ...makeMockEl('sellingItemsPeriodPills'), querySelectorAll: () => periodBtns },
      sellingItemsSearchInput: makeMockEl('sellingItemsSearchInput', 'input'),
      sellingSortQtyBtn: makeMockEl('sellingSortQtyBtn', 'button'),
      sellingSortRevBtn: makeMockEl('sellingSortRevBtn', 'button'),
      sellingItemsSummaryStrip: makeMockEl('sellingItemsSummaryStrip'),
      sellingItemsModalList: makeMockEl('sellingItemsModalList')
    };

    let cashierRestricted = false;
    const sandbox = {
      window: {},
      document: { getElementById: (id) => els[id] || null },
      currentDashboardRange: 'today',
      menuItems: [
        { id: 1, name: 'Tea', price: 15 },
        { id: 2, name: 'Chicken Curry', price: 220 },
        { id: 3, name: 'Samosa', price: 20 }
      ],
      orderHistory: [
        // Today: Tea x5 (₹75), Chicken Curry x2 (₹440)
        { billNo: 'B1', date: todayISO, status: 'PAID', rawItems: [{ name: 'Tea', qty: 5, price: 15 }, { name: 'Chicken Curry', qty: 2, price: 220 }] },
        // Today VOIDED: MUST be excluded!
        { billNo: 'B2', date: todayISO, status: 'VOID', rawItems: [{ name: 'Tea', qty: 50, price: 15 }] },
        // Yesterday: Samosa x6 (legacy string fallback -> catalog price ₹20 = ₹120)
        { billNo: 'B3', date: yesterdayISO, status: 'PAID', items: 'Samosa (x6)' },
        // Earlier this month: Cold Coffee x3 (₹300) + Tea x1 with null price (falls back to catalog ₹15)
        { billNo: 'B4', date: earlierDayInMonth, status: 'PAID', rawItems: [{ name: 'Cold Coffee', qty: 3, price: 100 }, { name: 'Tea', qty: 1, price: null }] }
      ],
      getLocalISODate: (dt) => fmt(dt || today),
      getLocalISOMonth: () => monthISO,
      getOrderFilterDate: (o) => String(o.date || '').slice(0, 10),
      isCashierTodayOnlyMode: () => cashierRestricted,
      escapeHtml: (v) => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;' }[c])),
      showToast: () => {},
      setTimeout,
      clearTimeout,
      Date,
      Math,
      Map,
      Array,
      Number,
      String,
      Boolean
    };
    sandbox.window = sandbox;

    const sIdx = dashJs.indexOf('// SELLING ITEMS AGGREGATION & FULL DRILL-DOWN MODAL');
    const eIdx = dashJs.indexOf('window.renderSellingItemsModal = renderSellingItemsModal;') + 'window.renderSellingItemsModal = renderSellingItemsModal;'.length;
    assert.ok(sIdx > 0 && eIdx > sIdx, 'Selling Items modal subsystem must exist in js/dashboard.js');
    vm.runInNewContext(dashJs.slice(sIdx, eIdx), sandbox);

    // 1. Open Today (default Qty sort: Tea=5 before Chicken Curry=2; VOID 50 excluded!)
    sandbox.openSellingItemsModal('today');
    assert.strictEqual(els.sellingItemsModal.style.display, 'flex');
    assert.ok(els.sellingItemsModalList.innerHTML.indexOf('Tea') < els.sellingItemsModalList.innerHTML.indexOf('Chicken Curry'), 'Qty sort puts Tea (5) before Chicken Curry (2)');
    assert.ok(!els.sellingItemsModalList.innerHTML.includes('55 sold'), 'VOID order quantities must be excluded');
    assert.ok(els.sellingItemsSummaryStrip.innerHTML.includes('₹ 515'), 'Today total sales must be ₹ 515 (75 + 440)');

    // 2. Switch Sort to Price/Revenue -> Chicken Curry (₹440) before Tea (₹75)
    sandbox.setSellingItemsSort('revenue');
    assert.ok(els.sellingItemsModalList.innerHTML.indexOf('Chicken Curry') < els.sellingItemsModalList.innerHTML.indexOf('Tea'), 'Price/Revenue sort puts Chicken Curry (₹440) before Tea (₹75)');

    // 3. Search filter narrows list cleanly
    els.sellingItemsSearchInput.value = 'curry';
    sandbox.renderSellingItemsModal();
    assert.ok(els.sellingItemsModalList.innerHTML.includes('Chicken Curry') && !els.sellingItemsModalList.innerHTML.includes('Tea'));
    els.sellingItemsSearchInput.value = '';

    // 4. Yesterday view resolves legacy string items + catalog price fallback
    sandbox.setSellingItemsPeriod('yesterday');
    assert.ok(els.sellingItemsModalList.innerHTML.includes('Samosa'), 'Yesterday view shows Samosa');
    assert.ok(els.sellingItemsModalList.innerHTML.includes('6 sold') && els.sellingItemsModalList.innerHTML.includes('₹ 120.00'), 'Yesterday view calculates legacy item revenue from catalog fallback');

    // 5. This Month view includes Cold Coffee & Today's items (plus null-price catalog fallback for Tea = ₹15)
    sandbox.setSellingItemsPeriod('month');
    assert.ok(els.sellingItemsModalList.innerHTML.includes('Cold Coffee') && els.sellingItemsModalList.innerHTML.includes('Tea'));
    const monthAgg = sandbox.aggregateSellingItems(sandbox.orderHistory, { sortBy: 'qty' });
    const teaAgg = monthAgg.find(i => i.name === 'Tea');
    assert.strictEqual(teaAgg.qty, 6, 'Tea qty across month should be 5 + 1');
    assert.strictEqual(teaAgg.revenue, 90, 'Null price must fall back to catalog price (5*15 + 1*15 = 90)');

    // 6. Cashier RBAC locks period to Today and hides Yesterday / This Month pills
    cashierRestricted = true;
    sandbox.setSellingItemsPeriod('month');
    assert.strictEqual(periodBtns[0].style.display, '');
    assert.strictEqual(periodBtns[1].style.display, 'none', 'Cashier cannot access Yesterday pill');
    assert.strictEqual(periodBtns[2].style.display, 'none', 'Cashier cannot access This Month pill');
  });

  // -------------------------------------------------------------------------
  // 4. Feature 3: Menu Inventory Horizontal Scrollable Category Strip
  // -------------------------------------------------------------------------
  await test('F3-01: Menu Inventory #catalogCategoryChips is horizontally scrollable (nowrap + overflow-x: auto + shrink-0 pills)', () => {
    assert.ok(indexHtml.includes('id="catalogCategoryChips" class="catalog-category-scroll"'), 'catalogCategoryChips must use .catalog-category-scroll');
    assert.ok(posCss.includes('.catalog-category-scroll') && posCss.includes('flex-wrap: nowrap;') && posCss.includes('overflow-x: auto;'), 'css/pos.css must configure horizontal nowrap scroll');
    assert.ok(posCss.includes('.catalog-cat-chip') && posCss.includes('flex: 0 0 auto;') && posCss.includes('white-space: nowrap;'), 'css/pos.css must prevent category pills from shrinking or wrapping');
    assert.ok(modalsCss.includes('.kot-comment-toggle-btn') && modalsCss.includes('.selling-items-modal-box'), 'css/modals.css must include KOT comment and Selling Items modal styles');
  });

  // -------------------------------------------------------------------------
  // 5. Feature 4: Menu Long-Press Multi-Select (Bulk Out of Stock, Back In Stock & Delete)
  // -------------------------------------------------------------------------
  await test('F4-01: Menu multi-select enforces Admin/Manager RBAC, executes 1 batched cloud sync for Out of Stock / Back In Stock / Delete, and protects open-table items', () => {
    let canManage = true;
    let activeRole = 'Cashier';
    let permissionPromptCalls = 0;
    let persistCalls = [];
    let deletedIds = [];
    let deletedNames = [];
    let toasts = [];
    let confirmAnswer = true;

    const els = {
      menuBulkActionBar: makeMockEl('menuBulkActionBar'),
      menuBulkSelectedCount: makeMockEl('menuBulkSelectedCount'),
      btnMenuBulkSelectAll: makeMockEl('btnMenuBulkSelectAll', 'button'),
      btnMenuMultiSelectToggle: makeMockEl('btnMenuMultiSelectToggle', 'button'),
      btnMenuBulkOutOfStock: makeMockEl('btnMenuBulkOutOfStock', 'button'),
      btnMenuBulkInStock: makeMockEl('btnMenuBulkInStock', 'button'),
      btnMenuBulkDelete: makeMockEl('btnMenuBulkDelete', 'button'),
      cleanItemCardsList: makeMockEl('cleanItemCardsList')
    };

    const sandbox = {
      window: {},
      document: { getElementById: (id) => els[id] || null },
      localStorage: { getItem: () => null, setItem: () => {} },
      navigator: {},
      menuItems: [
        { id: '101', name: 'Espresso', category: 'Coffee', price: 90, trackStock: false, stockQty: 0, isAvailable: true },
        { id: '102', name: 'Brownie', category: 'Bakery', price: 120, trackStock: true, stockQty: 8, stock: 8, isAvailable: true },
        { id: '103', name: 'Cold Brew', category: 'Coffee', price: 150, trackStock: false, stockQty: 0, isAvailable: true }
      ],
      tablesInfo: {
        1: { items: [{ id: '102', name: 'Brownie', qty: 1 }] }
      },
      get currentStaff() { return { role: activeRole }; },
      canCurrentStaffManageMenu: () => canManage,
      _requireMenuPermission: (_action, cb) => { permissionPromptCalls++; },
      persistMenu: (opts) => { persistCalls.push(opts); },
      markMenuCustomized: () => {},
      recordDeletedMenuItemId: (id) => deletedIds.push(String(id)),
      recordDeletedMenuItemName: (name) => deletedNames.push(String(name)),
      renderMenuUI: () => {},
      renderMenuCatalogUI: () => {},
      showToast: (msg, type) => toasts.push({ msg, type }),
      confirm: () => confirmAnswer,
      setTimeout,
      clearTimeout,
      Date,
      Set,
      Array,
      Number,
      String,
      Math
    };
    sandbox.window = sandbox;

    const mStart = menuJs.indexOf('// --- Menu Inventory Long-Press Multi-Select State ---');
    const mEnd = menuJs.indexOf('function renderMenuCatalogUI()');
    assert.ok(mStart > 0 && mEnd > mStart, 'Menu multi-select subsystem must exist in js/menu.js');
    vm.runInNewContext(menuJs.slice(mStart, mEnd), sandbox);

    // Enter multi-select (as triggered by 500ms long-press) and select items 101 & 102
    sandbox.enterMenuMultiSelectMode('101');
    sandbox.toggleMenuItemSelection('102');
    assert.strictEqual(els.menuBulkActionBar.style.display, 'flex');
    assert.strictEqual(els.menuBulkSelectedCount.textContent, '2 selected');

    // 1. RBAC guard blocks Cashier (and Waiter) from Bulk Out of Stock & Bulk Delete without Admin/Manager PIN override
    assert.strictEqual(sandbox.bulkSetMenuItemsStockStatus('out'), false);
    assert.strictEqual(sandbox.bulkDeleteSelectedMenuItems(), false);
    assert.strictEqual(permissionPromptCalls, 2, 'Both bulk actions must invoke Admin/Manager RBAC guard for Cashier');
    assert.strictEqual(persistCalls.length, 0, 'Unauthorized bulk actions must trigger 0 syncs');

    // 2. Authorized Admin/Manager marks 101 (Unlimited) & 102 (8 in stock) Out of Stock in 1 batched write
    activeRole = 'Manager';
    canManage = true;
    assert.strictEqual(sandbox.bulkSetMenuItemsStockStatus('out'), true);
    assert.strictEqual(persistCalls.length, 1, 'Bulk Out of Stock must perform exactly 1 batched persistMenu call');
    assert.deepStrictEqual(Array.from(persistCalls[0].stockModifiedIds).sort(), ['101', '102']);
    const i101 = sandbox.menuItems.find(i => i.id === '101');
    const i102 = sandbox.menuItems.find(i => i.id === '102');
    assert.strictEqual(i101.trackStock, true);
    assert.strictEqual(i101.stockQty, 0);
    assert.strictEqual(i101.wasUnlimitedBeforeOutOfStock, true);
    assert.strictEqual(i102.trackStock, true);
    assert.strictEqual(i102.stockQty, 0);
    assert.strictEqual(i102.prevStockQty, 8);
    assert.strictEqual(els.menuBulkActionBar.style.display, 'none', 'Multi-select exits cleanly after action');

    // 3. Bulk Back In Stock restores Unlimited for 101 and prior stockQty (8) for 102 in 1 batched write
    sandbox.enterMenuMultiSelectMode('101');
    sandbox.toggleMenuItemSelection('102');
    assert.strictEqual(sandbox.bulkSetMenuItemsStockStatus('in'), true);
    assert.strictEqual(persistCalls.length, 2, 'Bulk Back In Stock must perform 1 batched persistMenu call');
    assert.strictEqual(i101.trackStock, false, 'Previously unlimited item must restore to Unlimited');
    assert.strictEqual(i102.trackStock, true);
    assert.strictEqual(i102.stockQty, 8, 'Previously tracked item must restore prior stockQty');

    // 4. Bulk Delete respects confirm() cancellation, then deletes 101 & 102 in 1 batched write while soft-keeping open-table 102
    sandbox.enterMenuMultiSelectMode('101');
    sandbox.toggleMenuItemSelection('102');
    confirmAnswer = false;
    assert.strictEqual(sandbox.bulkDeleteSelectedMenuItems(), false);
    assert.strictEqual(persistCalls.length, 2, 'Cancelled confirm must not persist');

    confirmAnswer = true;
    assert.strictEqual(sandbox.bulkDeleteSelectedMenuItems(), true);
    assert.strictEqual(persistCalls.length, 3, 'Bulk Delete must perform exactly 1 batched persistMenu call');
    assert.deepStrictEqual(deletedIds.sort(), ['101', '102']);
    assert.ok(!sandbox.menuItems.some(i => i.id === '101'), 'Unreferenced deleted item 101 removed');
    const kept102 = sandbox.menuItems.find(i => i.id === '102');
    assert.ok(kept102 && kept102.isDeleted === true && kept102.isAvailable === false, 'Open-table item 102 preserved as soft-deleted for billing integrity');
    assert.ok(sandbox.menuItems.some(i => i.id === '103' && !i.isDeleted), 'Unselected item 103 untouched');
  });

  console.log('\n====================================================================');
  console.log(`📊 FEATURE SUITE SUMMARY: ${passed} Passed, ${failed} Failed`);
  console.log('====================================================================\n');
  if (failed > 0) process.exit(1);
})();
