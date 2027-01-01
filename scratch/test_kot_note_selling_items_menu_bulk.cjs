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
    assert.ok(indexHtml.includes('id="sellingItemsModal" class="modal-overlay selling-items-fullpage"'), 'sellingItemsModal must keep .modal-overlay for lock/revocation/Escape dismissal AND .selling-items-fullpage for full-viewport UI');
    assert.ok(indexHtml.includes('class="selling-items-close-btn selling-page-back-btn"'), 'sellingItemsModal must use collision-free .selling-items-close-btn');
    assert.ok(indexHtml.includes('id="sellingItemsDownloadBtn" class="selling-download-btn"'), 'sellingItemsModal must have top-right Download button');
    assert.ok(indexHtml.includes('<option value="Khata">Khata / Udhar</option>'), 'dashPayModeFilter and sellingPayModeFilter must support Khata');
    assert.ok(indexHtml.includes('data-mode="Khata" onclick="setDashboardPaymentFilter(\'Khata\')"'), 'Executive Business Overview payment pills must include Khata');
    assert.ok(read('app.js').includes('.selling-items-close-btn'), 'app.js dismissTopModal must wire .selling-items-close-btn for Escape focus restore');
    const rootManifest = JSON.parse(read('manifest.json'));
    const pubManifest = JSON.parse(read('public/manifest.json'));
    assert.strictEqual(rootManifest.start_url, '/', 'manifest.json start_url must be / to avoid Cloudflare Pages /index.html redirect bar');
    assert.strictEqual(rootManifest.scope, '/', 'manifest.json scope must be /');
    assert.strictEqual(rootManifest.display, 'standalone');
    assert.deepStrictEqual(rootManifest, pubManifest, 'manifest.json and public/manifest.json must be identical');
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
      setTimeout: (fn) => { scheduledTimers.push(fn); return scheduledTimers.length; },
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
  await test('F2-01 & F2-02: Full-page Selling Items syncs 2-way with all Executive Business Overview filters (Today/Yesterday/Week/Month/All/Custom + Payment + Order Type) and enforces Cashier RBAC', () => {
    const today = new Date();
    const fmt = (dt) => `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
    const todayISO = fmt(today);
    const yDate = new Date(today.getTime());
    yDate.setDate(yDate.getDate() - 1);
    const yesterdayISO = fmt(yDate);
    const monthISO = todayISO.slice(0, 7);
    const earlierDayInMonth = (today.getDate() > 1) ? `${monthISO}-01` : `${monthISO}-15`;

    const periodBtns = ['today', 'yesterday', 'week', 'month', 'all', 'custom'].map(p => {
      const b = makeMockEl(`pill-${p}`, 'button');
      b.setAttribute('data-period', p);
      return b;
    });
    const dashPayPills = ['all', 'Cash', 'UPI', 'Card', 'Khata'].map(m => {
      const b = makeMockEl(`dash-pay-${m}`, 'button');
      b.setAttribute('data-mode', m);
      if (m === 'all') b.classList.add('active');
      return b;
    });
    const els = {
      sellingItemsModal: makeMockEl('sellingItemsModal'),
      sellingItemsModalSub: makeMockEl('sellingItemsModalSub'),
      sellingItemsDownloadBtn: makeMockEl('sellingItemsDownloadBtn', 'button'),
      sellingItemsPeriodPills: { ...makeMockEl('sellingItemsPeriodPills'), querySelectorAll: () => periodBtns },
      sellingItemsSearchInput: makeMockEl('sellingItemsSearchInput', 'input'),
      sellingSortQtyBtn: makeMockEl('sellingSortQtyBtn', 'button'),
      sellingSortRevBtn: makeMockEl('sellingSortRevBtn', 'button'),
      sellingItemsSummaryStrip: makeMockEl('sellingItemsSummaryStrip'),
      sellingItemsModalList: makeMockEl('sellingItemsModalList'),
      sellingCustomDateRow: makeMockEl('sellingCustomDateRow'),
      sellingCustomStartDate: makeMockEl('sellingCustomStartDate', 'input'),
      sellingCustomEndDate: makeMockEl('sellingCustomEndDate', 'input'),
      sellingMonthPickerRow: makeMockEl('sellingMonthPickerRow'),
      sellingMonthInput: makeMockEl('sellingMonthInput', 'input'),
      sellingPayModeFilter: { ...makeMockEl('sellingPayModeFilter', 'select'), value: 'all' },
      sellingOrderTypeFilter: { ...makeMockEl('sellingOrderTypeFilter', 'select'), value: 'all' },
      dashPayModeFilter: { ...makeMockEl('dashPayModeFilter', 'select'), value: 'all' },
      dashOrderTypeFilter: { ...makeMockEl('dashOrderTypeFilter', 'select'), value: 'all' },
      reportDateSelect: { ...makeMockEl('reportDateSelect', 'input'), value: monthISO },
      reportCustomStartDate: makeMockEl('reportCustomStartDate', 'input'),
      reportCustomEndDate: makeMockEl('reportCustomEndDate', 'input'),
      reportActiveRangeLabel: makeMockEl('reportActiveRangeLabel', 'span'),
      reportCustomDateWrap: makeMockEl('reportCustomDateWrap')
    };

    let cashierRestricted = false;
    let dashRenderCalls = 0;
    let lastDownloadedLink = null;
    let revokedUrls = [];
    let scheduledTimers = [];
    const sandbox = {
      window: {},
      shopProfile: { name: 'Amber Oak Cafe' },
      Blob,
      URL: {
        createObjectURL: () => 'blob:mock-selling-csv',
        revokeObjectURL: (u) => revokedUrls.push(u)
      },
      document: {
        getElementById: (id) => els[id] || null,
        querySelectorAll: (sel) => (sel === '.dashPayFilterPill' ? dashPayPills : []),
        createElement: (tag) => {
          const el = makeMockEl('dl', tag);
          el.click = () => { lastDownloadedLink = { href: el.href, download: el.getAttribute('download') }; };
          return el;
        },
        body: { appendChild: () => {}, removeChild: () => {} },
        addEventListener: () => {}
      },
      currentDashboardRange: 'today',
      menuItems: [
        { id: 1, name: 'Tea', category: 'Beverages', price: 15 },
        { id: 2, name: 'Chicken Curry', category: 'Mains', price: 220 },
        { id: 3, name: 'Samosa', category: 'Snacks', price: 20 }
      ],
      orderHistory: [
        // Today Cash Dine-In: Tea x5 (₹75), Chicken Curry x2 (₹440)
        { billNo: 'B1', date: todayISO, status: 'PAID', paymentMode: 'Cash', orderType: 'Dine-In', rawItems: [{ name: 'Tea', qty: 5, price: 15 }, { name: 'Chicken Curry', qty: 2, price: 220 }] },
        // Today UPI Takeaway: Cold Coffee x2 (₹200)
        { billNo: 'B1B', date: todayISO, status: 'PAID', paymentMode: 'UPI', orderType: 'Takeaway', rawItems: [{ name: 'Cold Coffee', qty: 2, price: 100 }] },
        // Today Khata Dine-In: Paneer Roll x1 (₹120)
        { billNo: 'B1C', date: todayISO, status: 'PAID', paymentMode: 'Khata', orderType: 'Dine-In', rawItems: [{ name: 'Paneer Roll', qty: 1, price: 120 }] },
        // Today VOIDED: MUST be excluded!
        { billNo: 'B2', date: todayISO, status: 'VOID', paymentMode: 'Cash', orderType: 'Dine-In', rawItems: [{ name: 'Tea', qty: 50, price: 15 }] },
        // Yesterday: Samosa x6 (legacy string fallback -> catalog price ₹20 = ₹120)
        { billNo: 'B3', date: yesterdayISO, status: 'PAID', paymentMode: 'UPI', orderType: 'Dine-In', items: 'Samosa (x6)' },
        // Earlier this month: Cold Coffee x3 (₹300) + Tea x1 with null price (falls back to catalog ₹15)
        { billNo: 'B4', date: earlierDayInMonth, status: 'PAID', paymentMode: 'Card', orderType: 'Takeaway', rawItems: [{ name: 'Cold Coffee', qty: 3, price: 100 }, { name: 'Tea', qty: 1, price: null }] },
        // Previous year order (for All Time & Month picker)
        { billNo: 'B5', date: '2025-05-10', status: 'PAID', paymentMode: 'Cash', orderType: 'Dine-In', rawItems: [{ name: 'Vintage Cake', qty: 1, price: 500 }] }
      ],
      getLocalISODate: (dt) => fmt(dt || today),
      getLocalISOMonth: () => monthISO,
      getOrderFilterDate: (o) => String(o.date || '').slice(0, 10),
      isCashierTodayOnlyMode: () => cashierRestricted,
      renderDashboardAnalytics: () => { dashRenderCalls++; sandbox.renderSellingItemsModal(); },
      escapeHtml: (v) => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;' }[c])),
      showToast: () => {},
      setTimeout: (fn) => { scheduledTimers.push(fn); return scheduledTimers.length; },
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

    const sIdx = dashJs.indexOf('// SELLING ITEMS AGGREGATION & FULL-PAGE DRILL-DOWN');
    const eIdx = dashJs.indexOf('window.downloadSellingItemsReport = downloadSellingItemsReport;') + 'window.downloadSellingItemsReport = downloadSellingItemsReport;'.length;
    assert.ok(sIdx > 0 && eIdx > sIdx, 'Selling Items full-page subsystem must exist in js/dashboard.js');
    vm.runInNewContext(dashJs.slice(sIdx, eIdx), sandbox);

    // 1. Open Today (default Qty sort: Tea=5 before Chicken Curry=2; VOID 50 excluded!)
    sandbox.openSellingItemsModal('today');
    assert.strictEqual(els.sellingItemsModal.style.display, 'flex');
    assert.ok(els.sellingItemsModalList.innerHTML.indexOf('Tea') < els.sellingItemsModalList.innerHTML.indexOf('Chicken Curry'), 'Qty sort puts Tea (5) before Chicken Curry (2)');
    assert.ok(!els.sellingItemsModalList.innerHTML.includes('55 sold'), 'VOID order quantities must be excluded');
    assert.ok(els.sellingItemsSummaryStrip.innerHTML.includes('₹ 835'), 'Today total revenue must be ₹ 835 (75 + 440 + 200 + 120)');
    assert.ok(els.sellingItemsModalList.innerHTML.includes('Beverages') && els.sellingItemsModalList.innerHTML.includes('selling-share-fill'), 'Row renders category pill and % share bar');
    assert.strictEqual(periodBtns[0].getAttribute('aria-pressed'), 'true', 'Active period pill sets aria-pressed=true');
    assert.strictEqual(els.sellingSortQtyBtn.getAttribute('aria-pressed'), 'true', 'Active sort button sets aria-pressed=true');

    // 2. Payment (including Khata) + Order Type 2-way filter sync with Executive Business Overview + dashPayFilterPill active state
    els.sellingPayModeFilter.value = 'Khata';
    sandbox.onSellingSecondaryFilterChanged();
    assert.strictEqual(els.dashPayModeFilter.value, 'Khata', 'Khata payment filter syncs back to Executive Overview');
    assert.strictEqual(dashPayPills.find(b => b.getAttribute('data-mode') === 'Khata').classList.contains('active'), true, 'Khata pill active state syncs on Reports');
    assert.strictEqual(dashPayPills.find(b => b.getAttribute('data-mode') === 'all').classList.contains('active'), false, 'Previous All pill clears active state on Reports');
    assert.ok(els.sellingItemsModalList.innerHTML.includes('Paneer Roll') && !els.sellingItemsModalList.innerHTML.includes('Tea'), 'Khata filter isolates Paneer Roll');

    els.sellingPayModeFilter.value = 'UPI';
    els.sellingOrderTypeFilter.value = 'Takeaway';
    sandbox.onSellingSecondaryFilterChanged();
    assert.strictEqual(els.dashPayModeFilter.value, 'UPI', 'Payment filter syncs back to Executive Overview');
    assert.strictEqual(els.dashOrderTypeFilter.value, 'Takeaway', 'Order Type filter syncs back to Executive Overview');
    assert.ok(els.sellingItemsModalList.innerHTML.includes('Cold Coffee') && !els.sellingItemsModalList.innerHTML.includes('Chicken Curry'), 'UPI + Takeaway filter isolates Cold Coffee');
    assert.ok(els.sellingItemsDownloadBtn.getAttribute('title').includes('UPI') && els.sellingItemsDownloadBtn.getAttribute('title').includes('Takeaway'), 'Download button title reflects active UPI + Takeaway filter');
    // Test CSV download strictly as per active UPI + Takeaway filter
    const dlRes = sandbox.downloadSellingItemsReport();
    assert.ok(dlRes && dlRes.count === 1, 'Filtered CSV download exports strictly 1 matching item');
    assert.ok(dlRes.filename.includes('Amber_Oak_Cafe_SellingItems_') && dlRes.filename.includes('UPI_Takeaway.csv'), `Unexpected filename: ${dlRes.filename}`);
    assert.ok(dlRes.csv.startsWith('\uFEFF') && dlRes.csv.includes('"Cold Coffee"') && !dlRes.csv.includes('"Chicken Curry"'), 'CSV includes UTF-8 BOM and strictly filtered item');
    assert.ok(lastDownloadedLink && lastDownloadedLink.download === dlRes.filename, 'Browser anchor download triggered with sanitized filename');
    scheduledTimers.splice(0).forEach(fn => fn());
    assert.ok(revokedUrls.includes('blob:mock-selling-csv'), 'Object URL must be revoked after download to avoid low-RAM leaks');
    // Verify CSV formula-injection neutralization (=, +, -, @, leading tab) & empty filter guard
    const injCsv = sandbox.buildSellingItemsCSV([{ name: '=SUM(A1:A2)', category: '+Attack', unitPrice: 50, qty: 1, revenue: 50 }, { name: '-Neg', category: '\tTabLead', unitPrice: 20, qty: 1, revenue: 20 }], { shopName: '@EvilShop', filterSummary: 'Today', sortBy: 'qty' });
    assert.ok(injCsv.includes('"\'=SUM(A1:A2)"') && injCsv.includes('"\'+Attack"') && injCsv.includes('"\'-Neg"') && injCsv.includes('"\'\tTabLead"') && injCsv.includes('"\'@EvilShop"'), 'CSV export must neutralize formula injection prefixes including bare leading tab');
    els.sellingItemsSearchInput.value = 'NON_EXISTENT_DISH_XYZ';
    assert.strictEqual(sandbox.downloadSellingItemsReport(), false, 'Empty filtered result returns false without downloading');
    els.sellingItemsSearchInput.value = '';
    els.sellingPayModeFilter.value = 'all';
    els.sellingOrderTypeFilter.value = 'all';
    sandbox.onSellingSecondaryFilterChanged();

    // 3. Switch Sort to Price/Revenue -> Chicken Curry (₹440) before Tea (₹75)
    sandbox.setSellingItemsSort('revenue');
    assert.strictEqual(els.sellingSortRevBtn.getAttribute('aria-pressed'), 'true', 'Price sort sets aria-pressed=true');
    assert.strictEqual(els.sellingSortQtyBtn.getAttribute('aria-pressed'), 'false', 'Qty sort clears aria-pressed=false');
    assert.ok(els.sellingItemsModalList.innerHTML.indexOf('Chicken Curry') < els.sellingItemsModalList.innerHTML.indexOf('Tea'), 'Price/Revenue sort puts Chicken Curry (₹440) before Tea (₹75)');

    // 4. Search filter works by item name AND category
    els.sellingItemsSearchInput.value = 'mains';
    sandbox.renderSellingItemsModal();
    assert.ok(els.sellingItemsModalList.innerHTML.includes('Chicken Curry') && !els.sellingItemsModalList.innerHTML.includes('Tea'));
    els.sellingItemsSearchInput.value = '';

    // 5. Yesterday & This Week views sync currentDashboardRange & resolve legacy string items + catalog price fallback
    sandbox.setSellingItemsPeriod('yesterday');
    assert.strictEqual(sandbox.currentDashboardRange, 'yesterday', 'Period switch syncs back to Executive Overview');
    assert.strictEqual(els.reportActiveRangeLabel.textContent, 'Yesterday');
    assert.ok(els.sellingItemsModalList.innerHTML.includes('Samosa'), 'Yesterday view shows Samosa');
    assert.ok(els.sellingItemsModalList.innerHTML.includes('6 sold') && els.sellingItemsModalList.innerHTML.includes('₹ 120.00'), 'Yesterday view calculates legacy item revenue from catalog fallback');
    sandbox.setSellingItemsPeriod('week');
    assert.strictEqual(sandbox.currentDashboardRange, 'week', 'Week switch syncs back to Executive Overview');
    assert.ok(els.sellingItemsModalList.innerHTML.includes('Samosa') && els.sellingItemsModalList.innerHTML.includes('Tea'), 'This Week combines Today and Yesterday');

    // 6. All Time view, Custom Date Range, and Month Picker (onSellingMonthChanged)
    sandbox.setSellingItemsPeriod('all');
    assert.ok(els.sellingItemsModalList.innerHTML.includes('Vintage Cake'), 'All Time view includes historical items');
    els.sellingCustomStartDate.value = '2025-05-01';
    els.sellingCustomEndDate.value = '2025-05-31';
    sandbox.onSellingCustomDateChanged();
    assert.strictEqual(els.reportCustomStartDate.value, '2025-05-01', 'Custom start date syncs to Executive Overview');
    assert.ok(els.sellingItemsModalList.innerHTML.includes('Vintage Cake') && !els.sellingItemsModalList.innerHTML.includes('Tea'));

    els.sellingMonthInput.value = '2025-05';
    sandbox.onSellingMonthChanged();
    assert.strictEqual(els.reportDateSelect.value, '2025-05', 'Month picker syncs back to Executive Overview');
    assert.strictEqual(els.reportActiveRangeLabel.textContent, 'Month (2025-05)', 'Month picker sets accurate range label');
    assert.ok(els.sellingItemsModalList.innerHTML.includes('Vintage Cake') && !els.sellingItemsModalList.innerHTML.includes('Tea'));

    // 7. Reset Month Picker to current month -> includes Cold Coffee & Today's items (plus null-price catalog fallback for Tea = ₹15)
    els.sellingMonthInput.value = monthISO;
    sandbox.onSellingMonthChanged();
    assert.ok(els.sellingItemsModalList.innerHTML.includes('Cold Coffee') && els.sellingItemsModalList.innerHTML.includes('Tea'));
    const monthAgg = sandbox.aggregateSellingItems(sandbox.orderHistory, { sortBy: 'qty' });
    const teaAgg = monthAgg.find(i => i.name === 'Tea');
    assert.strictEqual(teaAgg.qty, 6, 'Tea qty across month should be 5 + 1');
    assert.strictEqual(teaAgg.revenue, 90, 'Null price must fall back to catalog price (5*15 + 1*15 = 90)');

    // 8. Cashier RBAC locks period to Today, clamps currentDashboardRange, hides Download button, and blocks CSV export
    cashierRestricted = true;
    sandbox.setSellingItemsPeriod('all');
    assert.strictEqual(sandbox.currentDashboardRange, 'today', 'Cashier mode clamps currentDashboardRange to today');
    assert.strictEqual(els.sellingItemsDownloadBtn.style.display, 'none', 'Cashier mode hides Download button');
    assert.strictEqual(sandbox.downloadSellingItemsReport(), false, 'Cashier mode blocks downloadSellingItemsReport()');
    assert.strictEqual(periodBtns[0].style.display, '');
    for (let i = 1; i < periodBtns.length; i++) {
      assert.strictEqual(periodBtns[i].style.display, 'none', `Cashier must not access ${periodBtns[i].getAttribute('data-period')} pill`);
    }
    assert.ok(dashRenderCalls >= 6, 'Filter changes must trigger 2-way Executive Overview re-renders');
  });

  // -------------------------------------------------------------------------
  // 4. Feature 3: Menu Inventory Horizontal Scrollable Category Strip
  // -------------------------------------------------------------------------
  await test('F3-01: Menu Inventory #catalogCategoryChips is horizontally scrollable (nowrap + overflow-x: auto + shrink-0 pills)', () => {
    assert.ok(indexHtml.includes('id="catalogCategoryChips" class="catalog-category-scroll"'), 'catalogCategoryChips must use .catalog-category-scroll');
    assert.ok(posCss.includes('.catalog-category-scroll') && posCss.includes('flex-wrap: nowrap;') && posCss.includes('overflow-x: auto;'), 'css/pos.css must configure horizontal nowrap scroll');
    assert.ok(posCss.includes('.catalog-cat-chip') && posCss.includes('flex: 0 0 auto;') && posCss.includes('white-space: nowrap;'), 'css/pos.css must prevent category pills from shrinking or wrapping');
    assert.ok(modalsCss.includes('.kot-comment-toggle-btn') && modalsCss.includes('.selling-items-fullpage'), 'css/modals.css must include KOT comment and full-page Selling Items styles');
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
      setTimeout: (fn) => { scheduledTimers.push(fn); return scheduledTimers.length; },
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
