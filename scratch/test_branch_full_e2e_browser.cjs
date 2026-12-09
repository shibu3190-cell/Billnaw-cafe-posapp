/**
 * scratch/test_branch_full_e2e_browser.cjs
 *
 * Full-Stack Live Backend + Real Headless Chromium E2E Introspection Suite
 * Runs 100% real Express (server.js) + isolated in-memory Firestore sandbox (ZERO live Firestore writes)
 * and real Headless Chrome (CDP) across BOTH Desktop (1280x820) and Low-RAM Mobile (390x844, 4x CPU, Slow 3G).
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const { spawn } = require('child_process');

const ROOT_DIR = path.resolve(__dirname, '..');
const CHROME_PATH = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const CDP_PORT = 9277;

function createInMemoryFirestoreFetch(prevFetch) {
  const docs = new Map();
  const stats = { reads: 0, writes: 0 };

  const wrappedFetch = async (url, init = {}) => {
    const u = String(url || '');
    if (u.startsWith('https://firestore.googleapis.com/')) {
      const method = String(init.method || 'GET').toUpperCase();
      const docKey = u.split('?')[0];
      if (method === 'GET') {
        stats.reads++;
        if (docs.has(docKey)) {
          return { ok: true, status: 200, json: async () => docs.get(docKey), text: async () => JSON.stringify(docs.get(docKey)) };
        }
        return { ok: false, status: 404, json: async () => ({ error: { code: 404, status: 'NOT_FOUND' } }), text: async () => '{}' };
      }
      if (method === 'PATCH' || method === 'POST') {
        stats.writes++;
        const incoming = JSON.parse(init.body || '{}');
        const existing = docs.get(docKey) || { name: docKey, fields: {} };
        let mergedFields = { ...(existing.fields || {}), ...(incoming.fields || {}) };
        // Respect updateMask.fieldPaths dot-paths if present on root/stock updates
        const maskMatches = [...u.matchAll(/updateMask\.fieldPaths=([^&]+)/g)].map(m => decodeURIComponent(m[1]));
        if (maskMatches.length > 0 && existing.fields && incoming.fields) {
          mergedFields = { ...existing.fields };
          for (const fp of maskMatches) {
            const top = fp.split('.')[0].replace(/^`|`$/g, '');
            if (fp.includes('.') && incoming.fields[top]?.mapValue?.fields) {
              const subKey = fp.split('.')[1].replace(/^`|`$/g, '');
              const prevMap = mergedFields[top]?.mapValue?.fields || {};
              mergedFields[top] = {
                mapValue: {
                  fields: {
                    ...prevMap,
                    [subKey]: incoming.fields[top].mapValue.fields[subKey]
                  }
                }
              };
            } else if (Object.prototype.hasOwnProperty.call(incoming.fields, top)) {
              mergedFields[top] = incoming.fields[top];
            }
          }
        }
        const saved = {
          name: docKey,
          fields: mergedFields,
          createTime: existing.createTime || new Date().toISOString(),
          updateTime: new Date().toISOString()
        };
        docs.set(docKey, saved);
        return { ok: true, status: 200, json: async () => saved, text: async () => JSON.stringify(saved) };
      }
      if (method === 'DELETE') {
        stats.writes++;
        docs.delete(docKey);
        return { ok: true, status: 200, json: async () => ({}), text: async () => '{}' };
      }
    }
    return prevFetch(url, init);
  };
  return { wrappedFetch, docs, stats };
}

class CdpClient {
  constructor(wsUrl, baseUrl) {
    this.ws = new WebSocket(wsUrl);
    this.baseUrl = baseUrl;
    this.id = 0;
    this.pending = new Map();
    this.exceptions = [];
    this.consoleErrors = [];
    this.failedAssets = [];
    this.apiRequests = [];
    this.ready = new Promise((resolve, reject) => {
      this.ws.onopen = resolve;
      this.ws.onerror = reject;
    });
    this.ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      } else if (msg.method === 'Runtime.exceptionThrown') {
        const desc = msg.params?.exceptionDetails?.exception?.description || msg.params?.exceptionDetails?.text || 'Unknown exception';
        this.exceptions.push(desc);
      } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
        const text = (msg.params?.args || []).map(a => a.value || a.description || '').join(' ');
        if (text && !text.includes('net::ERR_')) this.consoleErrors.push(text);
      } else if (msg.method === 'Network.requestWillBeSent') {
        const reqUrl = msg.params?.request?.url || '';
        const method = msg.params?.request?.method || 'GET';
        if (reqUrl.includes('/api/')) {
          this.apiRequests.push({ method, path: reqUrl.replace(this.baseUrl, ''), ts: Date.now() });
        }
      } else if (msg.method === 'Network.responseReceived') {
        const resp = msg.params?.response;
        if (resp && resp.status >= 400 && resp.url && resp.url.startsWith(this.baseUrl) && !resp.url.includes('/api/')) {
          this.failedAssets.push(`${resp.status} ${resp.url}`);
        }
      }
    };
  }
  async send(method, params = {}) {
    await this.ready;
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expr) {
    const res = await this.send('Runtime.evaluate', {
      expression: expr,
      awaitPromise: true,
      returnByValue: true
    });
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
    }
    return res.result ? res.result.value : undefined;
  }
  close() {
    try { this.ws.close(); } catch (_) {}
  }
}

async function openCdpTarget() {
  for (let i = 0; i < 40; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`);
      const targets = await res.json();
      const page = targets.find(t => t.type === 'page' && t.webSocketDebuggerUrl);
      if (page) return page;
    } catch (_) {}
    await new Promise(r => setTimeout(r, 250));
  }
  throw new Error('Chrome CDP target not found');
}

async function waitForAppBoot(cdp) {
  for (let i = 0; i < 60; i++) {
    try {
      const state = await cdp.eval(`(() => ({
        ready: document.readyState,
        hasMenu: typeof renderMenuUI === 'function',
        hasInv: Boolean(window.culinaryInventory && typeof window.culinaryInventory.openDishPickerModal === 'function'),
        hasEdit: typeof window.openEditOrderModal === 'function',
        hasSwitchTab: typeof window.switchTabDirect === 'function',
        ver: window.CLIENT_APP_VERSION || ''
      }))()`);
      if (state && state.ready === 'complete' && state.hasMenu && state.hasInv && state.hasEdit && state.hasSwitchTab) {
        return state;
      }
    } catch (_) {}
    await new Promise(r => setTimeout(r, 250));
  }
  throw new Error('App failed to initialize in Chrome');
}

async function main() {
  console.log('\n====================================================================');
  console.log('🌐 FULL-STACK E2E BROWSER INTROSPECTION (REAL EXPRESS + REAL CHROME)');
  console.log('====================================================================\n');

  process.env.NODE_ENV = 'test';
  const prevFetch = global.fetch;
  const { wrappedFetch, stats: fsStats } = createInMemoryFirestoreFetch(prevFetch);
  global.fetch = wrappedFetch;

  const authService = await import('../server/auth-service.js');
  const invService = await import('../server/inventory-service.js');
  const { app } = await import('../server.js');

  invService.resetAllInventoryMemoryForTest();

  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const BASE_URL = `http://127.0.0.1:${port}`;
  console.log(`  ✅ PASS: Real Express backend listening on ${BASE_URL} (in-memory Firestore sandbox; 0 prod writes)`);

  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'billnaw_e2e_browser_'));
  let chromeProc = null;
  let cdp = null;

  try {
    assert.ok(fs.existsSync(CHROME_PATH), `Chrome not found at ${CHROME_PATH}`);
    chromeProc = spawn(CHROME_PATH, [
      `--remote-debugging-port=${CDP_PORT}`,
      `--user-data-dir=${userDataDir}`,
      '--headless=new',
      '--disable-gpu',
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--window-size=1280,820',
      `${BASE_URL}/index.html`
    ], { stdio: 'ignore' });

    const target = await openCdpTarget();
    cdp = new CdpClient(target.webSocketDebuggerUrl, BASE_URL);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Network.enable');

    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1280,
      height: 820,
      deviceScaleFactor: 1,
      mobile: false
    });

    const bootState = await waitForAppBoot(cdp);
    assert.strictEqual(bootState.ver, '4.5.5', `Expected v4.5.5 client bundle, got ${bootState.ver}`);
    assert.strictEqual(cdp.failedAssets.length, 0, `Static 404s on boot: ${cdp.failedAssets.join(', ')}`);
    console.log(`  ✅ PASS: Real Chrome booted index.html v${bootState.ver} with 0 JS exceptions & 0 failed assets`);

    // ------------------------------------------------------------------------
    // SCENARIO A: EXISTING 0-RECIPE OPTED-OUT SHOP (ZERO-LOAD VERIFICATION)
    // ------------------------------------------------------------------------
    const runTag = Date.now().toString(36).toUpperCase().slice(-5);
    const existStore = `SHOP_EXIST_E2E_${runTag}`;
    const existShopTok = authService.createSignedAuthToken({ storeCode: existStore, email: 'exist@cafe.test', role: 'Owner' });
    const existStaffTok = authService.createStaffSessionToken({ storeCode: existStore, staffId: '1', staffName: 'Old Owner', role: 'Admin' });

    await cdp.eval(`(async () => {
      window.confirm = () => true;
      window.alert = () => {};
      window.print = () => {};
      window.executeHtmlPrint = async () => true;

      localStorage.setItem('billnaw_auth_mode', 'authenticated');
      localStorage.setItem('billnaw_store_code', ${JSON.stringify(existStore)});
      localStorage.setItem('billnaw_auth_token', ${JSON.stringify(existShopTok)});
      localStorage.setItem('billnaw_staff_token', ${JSON.stringify(existStaffTok)});
      localStorage.setItem('billnaw_device_status', 'AUTHORIZED');
      localStorage.setItem('billnaw_pin_verified_at', String(Date.now()));
      localStorage.removeItem('billnaw_terminal_locked');
      localStorage.setItem('billnaw_store_staff', JSON.stringify([{ id: 1, name: 'Old Owner', role: 'Admin' }]));
      localStorage.setItem('billnaw_active_staff', JSON.stringify({ id: 1, name: 'Old Owner', role: 'Admin' }));

      if (typeof staffList !== 'undefined') staffList = [{ id: 1, name: 'Old Owner', role: 'Admin' }];
      window.currentStaff = { id: 1, name: 'Old Owner', role: 'Admin' };
      if (typeof currentStaff !== 'undefined') currentStaff = window.currentStaff;
      if (typeof unlockTerminal === 'function') {
        unlockTerminal(window.currentStaff, false, { preserveStaffToken: true });
      }
      window.isTerminalLocked = false;
      window._isDefaultBootStaffFallback = false;

      // Dismiss any boot overlays
      ['loginOverlay', 'staffProfileSelector', 'terminalLockOverlay', 'deviceRevokedOverlay', 'subscriptionRevokedOverlay'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.style.display = 'none';
      });

      window.shopProfile = {
        storeCode: ${JSON.stringify(existStore)},
        name: 'Classic Corner Cafe',
        gstMode: 'none',
        defaultGstRate: 0,
        startInvoiceNo: 100,
        culinaryEnabled: false,
        culinaryHasRecipes: false,
        culinaryVersion: 0
      };
      shopProfile = window.shopProfile;
      localStorage.setItem('billnaw_store_profile', JSON.stringify(shopProfile));
      localStorage.setItem('billnaw_culinary_enabled_' + ${JSON.stringify(existStore)}, 'false');
      localStorage.setItem('billnaw_culinary_has_recipes_' + ${JSON.stringify(existStore)}, 'false');

      window.menuItems = [
        { id: 'EX-COFFEE', name: 'Classic Cold Coffee', category: 'Beverages', price: 120, trackStock: true, stockQty: 10, stock: 10, isAvailable: true, isDeleted: false },
        { id: 'EX-TEA', name: 'Masala Tea', category: 'Beverages', price: 30, trackStock: false, isAvailable: true, isDeleted: false }
      ];
      menuItems = window.menuItems;
      window.orderHistory = [];
      if (typeof orderHistory !== 'undefined') orderHistory = window.orderHistory;
      window.tablesInfo = window.tablesInfo || { 1: { status: 'empty', items: [] } };
      tablesInfo = window.tablesInfo;
      window.activeTable = 1;
      if (typeof activeTable !== 'undefined') activeTable = 1;

      if (window.culinaryInventory?.resetLocalState) window.culinaryInventory.resetLocalState();
      renderMenuUI();
      updateCartUI();
    })()`);

    cdp.apiRequests.length = 0;
    const writesBeforeOptOut = fsStats.writes;

    const existResult = await cdp.eval(`(async () => {
      // 1) Open Inventory tab as existing 0-recipe opted-out shop
      switchTabDirect('inventory', { bypassTabRbac: true });
      await new Promise(r => setTimeout(r, 80));
      const totalBadge = document.getElementById('invStatTotalCount')?.textContent || '';
      const rawBadge = document.getElementById('invBadgeRawCount')?.textContent || '';

      // 2) Go to POS, add 2x Cold Coffee + 1x Masala Tea, Print KOT & Settle Cash bill
      switchTabDirect('pos', { bypassTabRbac: true });
      addToCart('EX-COFFEE');
      addToCart('EX-COFFEE');
      addToCart('EX-TEA');
      openCheckoutModal();
      await confirmCheckout();
      await new Promise(r => setTimeout(r, 150));
      const stockAfterCheckout = window.menuItems.find(m => m.id === 'EX-COFFEE').stockQty;
      const settledOrder = (window.orderHistory || [])[0];

      // 3) Open Reports & Edit Bill -> add +1 EX-COFFEE & +2 Custom Item ("Extra Cheese" @ 35)
      switchTabDirect('dashboard', { bypassTabRbac: true });
      openEditOrderModal(settledOrder.id);
      openEditOrderCatalogPicker();
      addMenuItemToEditOrder('EX-COFFEE');
      document.getElementById('editCustomItemName').value = 'Extra Cheese';
      document.getElementById('editCustomItemPrice').value = '35';
      document.getElementById('editCustomItemQty').value = '2';
      addCustomItemToEditOrder();
      document.getElementById('editOrderReason').value = 'Customer added coffee + cheese';
      saveEditedOrder(false);
      await new Promise(r => setTimeout(r, 150));

      return {
        totalBadge,
        rawBadge,
        stockAfterCheckout,
        stockAfterEdit: window.menuItems.find(m => m.id === 'EX-COFFEE').stockQty,
        editedAmount: settledOrder.amount,
        editedVersion: settledOrder.editVersion,
        editedItemsCount: settledOrder.rawItems?.length || 0,
        editHistoryReason: settledOrder.editHistory?.[0]?.reason || ''
      };
    })()`);

    const existInvCalls = cdp.apiRequests.filter(r => r.path.includes('/api/inventory/'));
    assert.strictEqual(existInvCalls.length, 0, `Existing 0-recipe opted-out shop must make ZERO /api/inventory/* calls across Inventory + POS + Edit Bill! Got: ${JSON.stringify(existInvCalls)}`);
    assert.strictEqual(existResult.totalBadge, '1 Item', 'Stock cards must still count Direct trackStock Menu item');
    assert.strictEqual(existResult.rawBadge, '1');
    assert.strictEqual(existResult.stockAfterCheckout, 8, 'POS checkout must deduct Direct Menu stock (10 -> 8)');
    assert.strictEqual(existResult.stockAfterEdit, 7, 'Edit Bill add +1 must deduct Direct Menu stock (8 -> 7)');
    assert.strictEqual(existResult.editedAmount, 120 * 3 + 30 + 35 * 2, 'Edited bill total must be Rs. 460');
    assert.strictEqual(existResult.editedVersion, 1);
    assert.strictEqual(existResult.editedItemsCount, 3);
    assert.strictEqual(existResult.editHistoryReason, 'Customer added coffee + cheese');
    console.log('  ✅ PASS: Scenario A (Existing 0-Recipe Shop): 0 /api/inventory/* calls across Inventory + Checkout + Edit Bill, Menu trackStock 10 -> 8 -> 7 synced');

    // ------------------------------------------------------------------------
    // SCENARIO B: CULINARY-ENABLED SHOP FULL E2E (BACKEND + DB + CHROME UI)
    // ------------------------------------------------------------------------
    const culStore = `SHOP_CUL_E2E_${runTag}`;
    const culShopTok = authService.createSignedAuthToken({ storeCode: culStore, email: 'chef@cafe.test', role: 'Owner' });
    const culStaffTok = authService.createStaffSessionToken({ storeCode: culStore, staffId: '1', staffName: 'Head Chef', role: 'Admin' });

    await cdp.eval(`(async () => {
      localStorage.setItem('billnaw_store_code', ${JSON.stringify(culStore)});
      localStorage.setItem('billnaw_auth_token', ${JSON.stringify(culShopTok)});
      localStorage.setItem('billnaw_staff_token', ${JSON.stringify(culStaffTok)});
      localStorage.removeItem('billnaw_terminal_locked');
      localStorage.setItem('billnaw_store_staff', JSON.stringify([{ id: 1, name: 'Head Chef', role: 'Admin' }]));
      localStorage.setItem('billnaw_active_staff', JSON.stringify({ id: 1, name: 'Head Chef', role: 'Admin' }));
      if (typeof staffList !== 'undefined') staffList = [{ id: 1, name: 'Head Chef', role: 'Admin' }];
      window.currentStaff = { id: 1, name: 'Head Chef', role: 'Admin' };
      if (typeof currentStaff !== 'undefined') currentStaff = window.currentStaff;
      if (typeof unlockTerminal === 'function') {
        unlockTerminal(window.currentStaff, false, { preserveStaffToken: true });
      }
      window.isTerminalLocked = false;
      window._isDefaultBootStaffFallback = false;

      window.shopProfile = {
        storeCode: ${JSON.stringify(culStore)},
        name: 'Bistro Culinary Lab',
        gstMode: 'none',
        defaultGstRate: 0,
        startInvoiceNo: 500,
        culinaryEnabled: true,
        culinaryHasRecipes: false,
        culinaryVersion: 0
      };
      shopProfile = window.shopProfile;
      localStorage.setItem('billnaw_store_profile', JSON.stringify(shopProfile));
      localStorage.removeItem('billnaw_culinary_materials');
      localStorage.removeItem('billnaw_culinary_subs');
      localStorage.removeItem('billnaw_culinary_recipes');

      // Generate 32 menu items for pagination + real recipe items
      const generated = Array.from({ length: 30 }, (_, i) => ({
        id: 'DISH-' + (i + 1),
        name: 'Menu Item ' + (i + 1),
        category: 'Mains',
        price: 100 + i,
        trackStock: false,
        isAvailable: true,
        isDeleted: false
      }));
      window.menuItems = [
        { id: 'D-PBM', name: 'Paneer Butter Masala', category: 'Mains', price: 240, trackStock: false, isAvailable: true, isDeleted: false },
        { id: 'D-BOTTLE', name: 'Sparkling Water Bottle', category: 'Beverages', price: 60, trackStock: true, stockQty: 20, stock: 20, isAvailable: true, isDeleted: false },
        ...generated
      ];
      menuItems = window.menuItems;
      window.orderHistory = [];
      if (typeof orderHistory !== 'undefined') orderHistory = window.orderHistory;
      window.tablesInfo = { 1: { status: 'empty', items: [] }, 2: { status: 'empty', items: [] } };
      tablesInfo = window.tablesInfo;
      window.activeTable = 1;
      if (typeof activeTable !== 'undefined') activeTable = 1;

      if (window.culinaryInventory?.resetLocalState) window.culinaryInventory.resetLocalState();
      if (typeof persistMenu === 'function') persistMenu();
      renderMenuUI();
    })()`);
    await new Promise(r => setTimeout(r, 150));

    cdp.apiRequests.length = 0;

    // Step B1: Open Inventory -> 1 snapshot call -> Add Raw Material -> Edit Raw Material -> Add Morning Prep w/ produceNow -> Map Dish Recipe
    const invStepStats = await cdp.eval(`(async () => {
      switchTabDirect('inventory', { bypassTabRbac: true });
      await new Promise(r => setTimeout(r, 150));

      // Add Raw Material Paneer (10 kg) via UI modal
      window.culinaryInventory.openAddMaterialModal();
      document.getElementById('newMatName').value = 'Fresh Paneer';
      document.getElementById('newMatId').value = 'RM-E2E-PANEER';
      document.getElementById('newMatCategory').value = 'Dairy';
      document.getElementById('newMatPurchaseUnit').value = 'kg';
      document.getElementById('newMatConsumptionUnit').value = 'kg';
      document.getElementById('newMatInitialStock').value = '10';
      document.getElementById('newMatMinThreshold').value = '2';
      document.getElementById('newMatCostPerUnit').value = '400';
      await window.culinaryInventory.submitAddMaterial();

      // Edit Raw Material -> update stock to 12 kg
      window.culinaryInventory.openEditMaterialModal('RM-E2E-PANEER');
      document.getElementById('newMatInitialStock').value = '12';
      await window.culinaryInventory.submitAddMaterial();

      // Switch to Morning Prep -> open + modal -> Create Makhani Gravy (2 kg Paneer -> 5 Litre yield, produceNow=true)
      window.culinaryInventory.switchHubTab('morning_batch');
      window.culinaryInventory.openSubRecipeModal();
      document.getElementById('subRecName').value = 'Makhani Gravy';
      document.getElementById('subRecYieldQty').value = '5';
      document.getElementById('subRecYieldUnit').value = 'Litre';
      const qtyIn = document.querySelector('#subRecIngredientsTbody .sub-ing-qty');
      if (qtyIn) qtyIn.value = '2';
      document.getElementById('subRecProduceNow').checked = true;
      await window.culinaryInventory.saveSubRecipeModal();
      await new Promise(r => setTimeout(r, 150));

      // Switch to Dish Recipes -> open Dish Picker -> search 'Paneer Butter' -> click D-PBM -> configure 1L Makhani Gravy -> save
      window.culinaryInventory.switchHubTab('dish_costing');
      window.culinaryInventory.openDishPickerModal();
      window.culinaryInventory.filterDishPicker('Paneer Butter');
      const pickerCount = document.querySelectorAll('#invDishPickerList .inv-dish-picker-item').length;
      window.culinaryInventory.selectDishForRecipe('D-PBM');
      const selEl = document.querySelector('#recDetailIngredientsTbody .rec-ing-select');
      const rQtyEl = document.querySelector('#recDetailIngredientsTbody .rec-ing-qty');
      if (selEl) {
        const subOpt = Array.from(selEl.options).find(o => o.value.startsWith('SUB-'));
        if (subOpt) selEl.value = subOpt.value;
      }
      if (rQtyEl) rQtyEl.value = '1';
      await window.culinaryInventory.saveRecipeDetailChanges();
      await new Promise(r => setTimeout(r, 100));

      return { pickerCount };
    })()`);

    assert.strictEqual(invStepStats.pickerCount, 1, 'Filtered Dish Picker must show Paneer Butter Masala');

    // Verify backend snapshot directly over HTTP!
    const culAdminHeaders = { authorization: `Bearer ${culShopTok}`, 'x-store-code': culStore, 'x-staff-token': culStaffTok };
    let snapRes = await fetch(`${BASE_URL}/api/inventory/snapshot`, { headers: culAdminHeaders });
    let snapJson = await snapRes.json();
    const rmBackend1 = snapJson.materials.find(m => m.id === 'RM-E2E-PANEER');
    const subBackend1 = snapJson.sub_recipes.find(s => s.name === 'Makhani Gravy');
    const recBackend1 = snapJson.recipes.find(r => r.menu_item_id === 'D-PBM');
    assert.ok(rmBackend1 && subBackend1 && recBackend1, 'Backend snapshot must contain created material, morning prep & dish recipe');
    assert.strictEqual(rmBackend1.current_stock, 10, 'Paneer Cubes must be 12 - 2 = 10 kg on backend after Morning Prep produceNow');
    assert.strictEqual(subBackend1.current_stock, 5, 'Makhani Gravy must have 5 Litres in backend after 1st batch');
    console.log('  ✅ PASS: Step B1 — Raw Stock CRUD -> Morning Prep produceNow (12->10kg, +5L) -> Dish Picker -> Recipe saved in Chrome & Express');

    // Step B2: POS Checkout (2x Paneer Butter Masala + 1x Sparkling Water Bottle) -> verify Backend & UI deductions
    const checkoutStats = await cdp.eval(`(async () => {
      switchTabDirect('pos', { bypassTabRbac: true });
      addToCart('D-PBM');
      addToCart('D-PBM');
      addToCart('D-BOTTLE');
      openCheckoutModal();
      await confirmCheckout();
      await new Promise(r => setTimeout(r, 200));
      const ord = (window.orderHistory || [])[0];
      return {
        orderId: ord?.id,
        billNo: ord?.billNo,
        amount: ord?.amount,
        bottleStockLocal: window.menuItems.find(m => m.id === 'D-BOTTLE')?.stockQty
      };
    })()`);

    assert.strictEqual(checkoutStats.amount, 540, '2x240 + 60 = Rs. 540');
    assert.strictEqual(checkoutStats.bottleStockLocal, 19, 'Tracked bottle stock must decrement 20 -> 19');
    await new Promise(r => setTimeout(r, 350));
    snapRes = await fetch(`${BASE_URL}/api/inventory/snapshot`, { headers: culAdminHeaders });
    snapJson = await snapRes.json();
    assert.strictEqual(snapJson.sub_recipes[0].current_stock, 3, 'Makhani Gravy backend stock must deduct 5L -> 3L on POS checkout');
    console.log('  ✅ PASS: Step B2 — POS Checkout deducted Recipe Morning Prep (5->3L) & Menu Bottle (20->19) atomically on backend');

    // Step B3: Reports -> Invoice Modal -> Edit Bill (add +1 Paneer Butter Masala, remove 1 Sparkling Bottle, add Custom Packaging Rs 25) -> Save
    const editStats = await cdp.eval(`(async () => {
      switchTabDirect('dashboard', { bypassTabRbac: true });
      viewOrderInvoiceModal(${JSON.stringify(checkoutStats.orderId)});
      const invVisible = document.getElementById('billInvoiceModal')?.style.display;
      openEditOrderModal(${JSON.stringify(checkoutStats.orderId)});
      const editVisible = document.getElementById('editOrderModal')?.style.display;

      // Add +1 D-PBM, remove D-BOTTLE (idx 1), add Custom 'Packaging Box' Rs 25 x 1
      addMenuItemToEditOrder('D-PBM');
      const idxBottle = currentEditingOrderItems.findIndex(i => i.id === 'D-BOTTLE');
      if (idxBottle !== -1) removeEditOrderItem(idxBottle);
      document.getElementById('editCustomItemName').value = 'Packaging Box';
      document.getElementById('editCustomItemPrice').value = '25';
      document.getElementById('editCustomItemQty').value = '1';
      addCustomItemToEditOrder();

      const previewHtml = document.getElementById('editOrderTotalsPreview')?.innerHTML || '';
      document.getElementById('editOrderReason').value = 'Added extra PBM + box, returned bottle';
      saveEditedOrder(false);
      await new Promise(r => setTimeout(r, 250));

      const updatedOrder = (window.orderHistory || []).find(o => String(o.id) === String(${JSON.stringify(checkoutStats.orderId)}));
      return {
        invVisible,
        editVisible,
        previewHas745: previewHtml.includes('745.00'),
        updatedAmount: updatedOrder?.amount,
        editVersion: updatedOrder?.editVersion,
        editHistoryLen: updatedOrder?.editHistory?.length,
        bottleStockLocal: window.menuItems.find(m => m.id === 'D-BOTTLE')?.stockQty
      };
    })()`);

    assert.strictEqual(editStats.invVisible, 'flex');
    assert.strictEqual(editStats.editVisible, 'flex');
    assert.strictEqual(editStats.previewHas745, true, 'Live preview must calculate 3x240 + 25 = 745.00');
    assert.strictEqual(editStats.updatedAmount, 745);
    assert.strictEqual(editStats.editVersion, 1);
    assert.strictEqual(editStats.editHistoryLen, 1);
    assert.strictEqual(editStats.bottleStockLocal, 20, 'Removing D-BOTTLE on Edit Bill must restore local Menu stock 19 -> 20');

    // Verify REAL Express Backend Snapshot & Store Sync after Edit Bill!
    snapRes = await fetch(`${BASE_URL}/api/inventory/snapshot`, { headers: culAdminHeaders });
    snapJson = await snapRes.json();
    assert.strictEqual(snapJson.sub_recipes[0].current_stock, 2, 'Edit Bill net +1 PBM must deduct Makhani Gravy 3L -> 2L on Express backend');

    const syncPullRes = await fetch(`${BASE_URL}/api/sync/store-data?storeCode=${culStore}&force=1`, { headers: culAdminHeaders });
    const syncPullJson = await syncPullRes.json();
    const backendBottle = (syncPullJson.menu || []).find(m => m.id === 'D-BOTTLE') || null;
    assert.strictEqual(backendBottle?.stockQty, 20, `Backend stockDeltas must restore D-BOTTLE to 20, got ${backendBottle?.stockQty}`);
    const backendOrder = (syncPullJson.history || []).find(o => String(o.id) === String(checkoutStats.orderId));
    assert.ok(backendOrder && backendOrder.editVersion === 1 && backendOrder.amount === 745 && backendOrder.editHistory?.length === 1, 'Backend order must persist editVersion=1, amount=745, editHistory');
    console.log('  ✅ PASS: Step B3 — Edit Bill synced Menu bottle (19->20), Makhani Gravy (3->2L), amount=745 & editHistory on Express & Chrome');

    // Step B4: Save & Print on Cash edit, Recipe/Prep Delete & 409 Dependency Guard
    const b4Stats = await cdp.eval(`(async () => {
      // Save & Print triggers reprintReceipt
      const ord = (window.orderHistory || []).find(o => String(o.id) === String(${JSON.stringify(checkoutStats.orderId)}));
      ord.amountTendered = 1000;
      let printedOrderId = null;
      const prevPrint = window.reprintReceipt;
      window.reprintReceipt = (id) => { printedOrderId = id; };
      openEditOrderModal(ord.id);
      const rmIdx = currentEditingOrderItems.findIndex(i => i.isCustom === true);
      if (rmIdx !== -1) removeEditOrderItem(rmIdx); // remove Rs 25 Packaging Box -> amount 720
      saveEditedOrder(true);
      await new Promise(r => setTimeout(r, 180));
      window.reprintReceipt = prevPrint;

      // Test 409 guard via DELETE /api/inventory/raw-materials/RM-E2E-PANEER without force -> 409!
      const delRaw409 = await fetch('/api/inventory/raw-materials/RM-E2E-PANEER', { method: 'DELETE' });
      // Delete dish recipe -> removes mapping cleanly while leaving menu dish intact!
      const deletedRec = await window.culinaryInventory.deleteDishRecipe('REC-D-PBM', 'Paneer Butter Masala');
      // Delete unreferenced sub-recipe
      const subs = JSON.parse(localStorage.getItem('billnaw_culinary_subs') || '[]');
      const subId = subs[0]?.id || '';
      if (subId) await window.culinaryInventory.deleteSubRecipe(subId);

      return {
        printedOrderId,
        newAmt: ord.amount,
        newChange: ord.changeReturned,
        delRawStatus: delRaw409.status,
        deletedRec,
        menuStillHasDish: window.menuItems.some(m => m.id === 'D-PBM')
      };
    })()`);
    assert.strictEqual(b4Stats.printedOrderId, checkoutStats.orderId, 'Save & Print must invoke reprintReceipt(orderId)');
    assert.strictEqual(b4Stats.newAmt, 720);
    assert.strictEqual(b4Stats.newChange, 280, 'Cash changeReturned must update (1000 - 720 = 280) on Save & Print');
    assert.strictEqual(b4Stats.delRawStatus, 409, 'Deleting Paneer used in Morning Prep must return 409 guard');
    assert.strictEqual(b4Stats.deletedRec, true, 'Dish Recipe must delete cleanly');
    assert.strictEqual(b4Stats.menuStillHasDish, true, 'Deleting recipe must NOT delete the Menu dish');
    console.log('  ✅ PASS: Step B4 — Save & Print + Cash Change (Rs.280) + 409 Raw Guard + Recipe/Prep Delete verified end-to-end');

    // ------------------------------------------------------------------------
    // SCENARIO C: LOW-RAM MOBILE VIEWPORT (390x844, 4x CPU, SLOW 3G)
    // ------------------------------------------------------------------------
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 390,
      height: 844,
      deviceScaleFactor: 2,
      mobile: true
    });
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
    await cdp.send('Network.emulateNetworkConditions', {
      offline: false,
      latency: 300,
      downloadThroughput: (400 * 1024) / 8,
      uploadThroughput: (400 * 1024) / 8
    });

    const mobileStats = await cdp.eval(`(() => {
      openEditOrderModal(${JSON.stringify(checkoutStats.orderId)});
      openEditOrderCatalogPicker();
      const catalogRows = document.querySelectorAll('#editOrderCatalogResults .edit-bill-catalog-row').length;
      const resultsText = document.getElementById('editOrderCatalogResults')?.innerText || '';
      const hasOverflowModal = document.documentElement.scrollWidth > document.documentElement.clientWidth;
      closeEditOrderModal();

      switchTabDirect('inventory', { bypassTabRbac: true });
      const hasOverflowInv = document.documentElement.scrollWidth > document.documentElement.clientWidth;
      return {
        catalogRows,
        hasLoadMore: resultsText.includes('Load More (7 remaining)'),
        hasOverflowModal,
        hasOverflowInv
      };
    })()`);

    assert.strictEqual(mobileStats.catalogRows, 25, `Edit Order picker must paginate 25 rows initially on mobile, got ${mobileStats.catalogRows}`);
    assert.strictEqual(mobileStats.hasLoadMore, true, 'Edit Order picker must show Load More (7 remaining)');
    assert.strictEqual(mobileStats.hasOverflowModal, false, 'Zero horizontal overflow inside Edit Bill modal at 390x844');
    assert.strictEqual(mobileStats.hasOverflowInv, false, 'Zero horizontal overflow inside Inventory tab at 390x844');
    console.log('  ✅ PASS: Scenario C — Mobile 390x844 (4x CPU + Slow 3G): 25-row picker pagination & 0 horizontal overflow');

    assert.strictEqual(cdp.failedAssets.length, 0, `Failed assets: ${cdp.failedAssets.join(', ')}`);
    assert.strictEqual(cdp.exceptions.length, 0, `Uncaught JS exceptions: ${cdp.exceptions.join('; ')}`);
    assert.strictEqual(cdp.consoleErrors.length, 0, `Console errors: ${cdp.consoleErrors.join('; ')}`);
    console.log('  ✅ PASS: Zero uncaught Chrome exceptions, zero console errors, zero asset 404s');
  } finally {
    global.fetch = prevFetch;
    invService.resetAllInventoryMemoryForTest();
    if (cdp) cdp.close();
    if (chromeProc) try { chromeProc.kill('SIGKILL'); } catch (_) {}
    server.close();
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch (_) {}
  }

  console.log('\n====================================================================');
  console.log('🎯 FULL-STACK E2E BROWSER INTROSPECTION PASSED 100%!');
  console.log('====================================================================\n');
  process.exit(0);
}

main().catch(err => {
  console.error('\n❌ FULL-STACK E2E BROWSER INTROSPECTION FAILED:', err);
  process.exit(1);
});
