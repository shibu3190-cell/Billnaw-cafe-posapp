#!/usr/bin/env node
/**
 * scratch/test_pos_restock_badge_patch.cjs
 * Regression suite for:
 *  1. renderMenuUI() in-place DOM patching (.is-out, .sold-overlay, .stock-badge, .stock-pill, .stock-indicator)
 *  2. Consistent stockQty ?? stock fallback across menu, catalog, cart, and checkout (with 0 preserved)
 *  3. Clearing stale wasUnlimitedBeforeOutOfStock / prevStockQty flags & stamping stockUpdatedAt
 *  4. Client realtime stock listener + handleRemoteFirestoreUpdate Case 2 stockUpdatedAt LWW
 *  5. Server mergeMenuItems, getStoreFromFirestoreREST, syncStoreToFirestoreREST stock overlay/deletion/LWW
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
    console.log(`  PASS: ${name}`);
    passed++;
  } catch (err) {
    console.error(`  FAIL: ${name}\n     ${err && err.stack ? err.stack : err}`);
    failed++;
  }
}

// Minimal tree-capable mock DOM supporting querySelector/querySelectorAll/remove/appendChild/innerHTML
function makeNode(tag = 'div', ownerDoc = null) {
  const classes = new Set();
  const attrs = {};
  const node = {
    tagName: String(tag).toUpperCase(),
    id: '',
    _className: '',
    _textContent: '',
    _innerHTML: '',
    value: '',
    checked: false,
    disabled: false,
    style: { display: '', cssText: '' },
    dataset: {},
    children: [],
    parentNode: null,
    get className() {
      return this._className;
    },
    set className(val) {
      this._className = String(val || '');
      classes.clear();
      this._className.split(/\s+/).filter(Boolean).forEach(c => classes.add(c));
    },
    get textContent() {
      if (this.children.length > 0 && !this._textContent) {
        return this.children.map(c => c.textContent).join(' ');
      }
      return this._textContent;
    },
    set textContent(val) {
      this._textContent = String(val ?? '');
      this._innerHTML = this._textContent;
      this.children = [];
    },
    get innerText() {
      return this.textContent;
    },
    set innerText(val) {
      this.textContent = val;
    },
    get innerHTML() {
      return this._innerHTML;
    },
    set innerHTML(val) {
      const html = String(val ?? '');
      this._innerHTML = html;
      this._textContent = html.replace(/<[^>]+>/g, '').trim();
      this.children = [];
      // Parse .menu-card / .clean-item-card HTML snippets needed for tests
      if (html.includes('class="menu-card')) {
        node._parseMenuCards(html);
      } else if (html.includes('class="clean-item-card')) {
        node._parseCatalogCards(html);
      } else if (html.includes('sold-badge')) {
        const badge = makeNode('span', ownerDoc);
        badge.className = 'sold-badge';
        badge.textContent = 'Sold Out';
        this.appendChild(badge);
      }
    },
    classList: {
      add: (...cs) => {
        cs.forEach(c => { if (c) classes.add(c); });
        node._className = Array.from(classes).join(' ');
      },
      remove: (...cs) => {
        cs.forEach(c => classes.delete(c));
        node._className = Array.from(classes).join(' ');
      },
      toggle: (c, force) => {
        const shouldAdd = force === undefined ? !classes.has(c) : Boolean(force);
        if (shouldAdd) classes.add(c); else classes.delete(c);
        node._className = Array.from(classes).join(' ');
        return shouldAdd;
      },
      contains: (c) => classes.has(c)
    },
    setAttribute(k, v) {
      attrs[k] = String(v);
      if (k === 'id') this.id = String(v);
      if (k === 'class') this.className = String(v);
      if (k.startsWith('data-')) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        this.dataset[camel] = String(v);
      }
    },
    getAttribute(k) {
      return Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null;
    },
    removeAttribute(k) {
      delete attrs[k];
    },
    appendChild(child) {
      if (!child) return child;
      if (child.parentNode) child.parentNode.children = child.parentNode.children.filter(c => c !== child);
      child.parentNode = this;
      this.children.push(child);
      return child;
    },
    remove() {
      if (this.parentNode) {
        this.parentNode.children = this.parentNode.children.filter(c => c !== this);
        this.parentNode = null;
      }
    },
    matchesSelector(sel) {
      const s = String(sel || '').trim();
      if (!s) return false;
      if (s.startsWith('#')) return this.id === s.slice(1);
      // Support compound selectors like .menu-card, .card-price-col .price, img.card-img, .clean-item-card[data-catalog-item-id]
      const attrMatch = s.match(/\[([^\]=]+)(?:="([^"]*)")?\]/);
      let core = s;
      if (attrMatch) {
        const attrVal = this.getAttribute(attrMatch[1]);
        if (attrVal === null) return false;
        if (attrMatch[2] !== undefined && attrVal !== attrMatch[2]) return false;
        core = core.replace(attrMatch[0], '');
      }
      const tagAndClasses = core.match(/^([a-zA-Z0-9_-]+)?((?:\.[a-zA-Z0-9_-]+)*)$/);
      if (!tagAndClasses) return false;
      if (tagAndClasses[1] && this.tagName !== tagAndClasses[1].toUpperCase()) return false;
      const neededClasses = (tagAndClasses[2] || '').split('.').filter(Boolean);
      return neededClasses.every(c => classes.has(c));
    },
    querySelectorAll(selector) {
      const parts = String(selector || '').trim().split(/\s+/).filter(Boolean);
      const out = [];
      const walk = (el, partIdx) => {
        for (const child of el.children) {
          if (child.matchesSelector(parts[partIdx])) {
            if (partIdx === parts.length - 1) out.push(child);
            else walk(child, partIdx + 1);
          } else {
            walk(child, partIdx);
          }
        }
      };
      walk(this, 0);
      return out;
    },
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    },
    _parseMenuCards(html) {
      const cardParts = html.split(/<div class="menu-card/).slice(1);
      for (const rawPart of cardParts) {
        const idMatch = rawPart.match(/data-item-id="([^"]+)"/);
        const clsMatch = rawPart.match(/^([^"]*)"/);
        const card = makeNode('div', ownerDoc);
        card.className = 'menu-card' + (clsMatch ? clsMatch[1] : '');
        if (idMatch) {
          card.setAttribute('data-item-id', idMatch[1]);
          card.id = 'menu-card-' + idMatch[1];
        }
        const imgWrap = makeNode('div', ownerDoc);
        imgWrap.className = 'card-img-wrapper';
        const imgMatch = rawPart.match(/<img[^>]*data-resolved-src="([^"]*)"[^>]*>/);
        if (imgMatch) {
          const img = makeNode('img', ownerDoc);
          img.className = 'card-img';
          img.setAttribute('src', imgMatch[1]);
          img.dataset.resolvedSrc = imgMatch[1];
          imgWrap.appendChild(img);
        }
        const badgeMatch = rawPart.match(/<div class="(stock-badge[^"]*)">([^<]*)<\/div>/);
        if (badgeMatch) {
          const badge = makeNode('div', ownerDoc);
          badge.className = badgeMatch[1];
          badge.textContent = badgeMatch[2];
          imgWrap.appendChild(badge);
        }
        if (rawPart.includes('class="sold-overlay"')) {
          const ov = makeNode('div', ownerDoc);
          ov.className = 'sold-overlay';
          ov.innerHTML = '<span class="sold-badge">Sold Out</span>';
          imgWrap.appendChild(ov);
        }
        card.appendChild(imgWrap);

        const content = makeNode('div', ownerDoc);
        content.className = 'card-content';
        const topRow = makeNode('div', ownerDoc);
        topRow.className = 'card-top-row';
        const catMatch = rawPart.match(/<span class="cat-label">([^<]*)<\/span>/);
        if (catMatch) {
          const catEl = makeNode('span', ownerDoc);
          catEl.className = 'cat-label';
          catEl.textContent = catMatch[1];
          topRow.appendChild(catEl);
        }
        const pillMatch = rawPart.match(/<span class="stock-pill">([^<]*)<\/span>/);
        if (pillMatch) {
          const pill = makeNode('span', ownerDoc);
          pill.className = 'stock-pill';
          pill.textContent = pillMatch[1];
          topRow.appendChild(pill);
        }
        content.appendChild(topRow);

        const nameMatch = rawPart.match(/<div class="name">([^<]*)<\/div>/);
        if (nameMatch) {
          const nameEl = makeNode('div', ownerDoc);
          nameEl.className = 'name';
          nameEl.textContent = nameMatch[1];
          content.appendChild(nameEl);
        }
        const bottomRow = makeNode('div', ownerDoc);
        bottomRow.className = 'card-bottom-row';
        const priceCol = makeNode('div', ownerDoc);
        priceCol.className = 'card-price-col';
        const priceMatch = rawPart.match(/<span class="price">([^<]*)<\/span>/);
        if (priceMatch) {
          const priceEl = makeNode('span', ownerDoc);
          priceEl.className = 'price';
          priceEl.textContent = priceMatch[1];
          priceCol.appendChild(priceEl);
        }
        const indMatch = rawPart.match(/<span class="(stock-indicator[^"]*)">([\s\S]*?)<\/span>/);
        if (indMatch) {
          const ind = makeNode('span', ownerDoc);
          ind.className = indMatch[1];
          ind.innerHTML = indMatch[2];
          priceCol.appendChild(ind);
        }
        bottomRow.appendChild(priceCol);
        const wrapMatch = rawPart.match(/id="(menu-action-wrap-[^"]+)"/);
        if (wrapMatch) {
          const actionWrap = makeNode('div', ownerDoc);
          actionWrap.id = wrapMatch[1];
          bottomRow.appendChild(actionWrap);
        }
        content.appendChild(bottomRow);
        card.appendChild(content);
        this.appendChild(card);
      }
    },
    _parseCatalogCards(html) {
      const cardParts = html.split(/<div class="clean-item-card/).slice(1);
      for (const rawPart of cardParts) {
        const idMatch = rawPart.match(/data-catalog-item-id="([^"]+)"/);
        const card = makeNode('div', ownerDoc);
        card.className = 'clean-item-card';
        if (idMatch) card.setAttribute('data-catalog-item-id', idMatch[1]);
        const stockMatch = rawPart.match(/<span class="(clean-item-stock-tag[^"]*)">([^<]*)<\/span>/);
        if (stockMatch) {
          const st = makeNode('span', ownerDoc);
          st.className = stockMatch[1];
          st.textContent = stockMatch[2];
          card.appendChild(st);
        }
        this.appendChild(card);
      }
    }
  };
  return node;
}

function makeMockEnv() {
  const byId = new Map();
  const doc = {
    body: makeNode('body'),
    createElement: (tag) => makeNode(tag, doc),
    createTextNode: (txt) => {
      const tn = makeNode('#text', doc);
      tn._textContent = String(txt ?? '');
      return tn;
    },
    getElementById: (id) => {
      if (byId.has(id)) return byId.get(id);
      const found = doc.body.querySelector('#' + id);
      return found || null;
    },
    querySelector: (sel) => doc.body.querySelector(sel),
    querySelectorAll: (sel) => doc.body.querySelectorAll(sel),
    addEventListener: () => {}
  };
  const reg = (id, tag = 'div') => {
    const el = makeNode(tag, doc);
    el.id = id;
    byId.set(id, el);
    doc.body.appendChild(el);
    return el;
  };
  return { doc, byId, reg };
}

function extractBlock(src, startPattern, endPattern) {
  const sIdx = src.indexOf(startPattern);
  assert.ok(sIdx !== -1, `Could not locate start marker: ${startPattern}`);
  const eIdx = src.indexOf(endPattern, sIdx);
  assert.ok(eIdx !== -1, `Could not locate end marker: ${endPattern}`);
  return src.slice(sIdx, eIdx);
}

function loadMenuSandbox(initialItems = []) {
  const menuJs = read('js/menu.js');
  const { doc, reg } = makeMockEnv();
  const posGrid = reg('menuGridUI');
  const cleanList = reg('cleanItemCardsList');
  reg('menuSearchInput', 'input');
  reg('quickAdjustStockModal');
  reg('quickAdjustItemName');
  reg('quickAdjustItemCategory');
  reg('quickAdjustItemId', 'input');
  reg('quickAdjustStockInput', 'input');
  reg('newItemName', 'input');
  reg('newItemPrice', 'input');
  reg('newItemCategory', 'input');
  reg('newItemGst', 'input');
  const trackChk = reg('newItemTrackStock', 'input');
  trackChk.checked = false;
  reg('newItemStock', 'input');
  reg('newItemCuisine', 'input');
  reg('newItemServingStyle', 'input');
  reg('newItemImagePreview', 'img');
  reg('menuItemModal');
  reg('menuFormTitle');
  reg('addMenuBtn', 'button');

  const persistCalls = [];
  const toasts = [];
  const lsMap = new Map();
  const sandbox = {
    console,
    Math,
    Date,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Set,
    Map,
    JSON,
    parseInt,
    parseFloat,
    isNaN,
    setTimeout: () => 0,
    clearTimeout: () => {},
    IntersectionObserver: undefined,
    document: doc,
    window: {},
    localStorage: {
      getItem: (k) => lsMap.has(k) ? lsMap.get(k) : null,
      setItem: (k, v) => lsMap.set(k, String(v)),
      removeItem: (k) => lsMap.delete(k)
    },
    menuItems: initialItems.map(i => ({ ...i })),
    menuCategories: ['Snacks', 'Beverages'],
    activeCategory: 'All',
    catalogActiveCategoryFilter: 'All',
    activeTable: '1',
    tablesInfo: { '1': { items: [] } },
    _menuRenderLimit: 36,
    _MENU_PAGE_SIZE: 36,
    _catalogRenderLimit: 40,
    _menuInfiniteScrollObserver: null,
    _selectedMenuIds: new Set(),
    _menuMultiSelectMode: false,
    _lastVisibleCatalogIds: [],
    editingMenuItemId: null,
    currentItemImageBase64: '',
    currentItemImageMetadata: null,
    escapeHtml: (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
    _menuEsc: (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
    _resolveStableMenuThumb: (item) => item.image || 'thumb.webp',
    _handleMenuImgError: () => {},
    _isMenuCatalogViewActive: () => false,
    _attachMenuInfiniteScrollObserver: () => {},
    canCurrentStaffManageMenu: () => true,
    _requireMenuPermission: (_label, cb) => { if (cb) return true; return true; },
    showToast: (msg, type) => toasts.push({ msg, type }),
    persistMenu: (opts) => persistCalls.push({ opts, items: sandbox.menuItems.map(i => ({ ...i })) }),
    persistCategories: () => {},
    renderCategoryDropdown: () => {},
    renderCategoryFilters: () => {},
    getStoreGstConfig: () => ({ enabled: true }),
    _bindCatalogLongPressListeners: () => {},
    syncMenuBulkActionBar: () => {},
    exitMenuMultiSelectMode: () => { sandbox._selectedMenuIds.clear(); sandbox._menuMultiSelectMode = false; },
    markMenuCustomized: () => {},
    removeDeletedMenuItemId: () => {},
    removeDeletedMenuItemName: () => {},
    getSelectedDietaryTags: () => [],
    getGourmetFoodImage: () => 'thumb.webp',
    generateFallbackImage: () => 'thumb.webp',
    closeAddMenuItemModal: () => {},
    updateFimStatusPill: () => {},
    setFimActionDockVisible: () => {},
    _persistCalls: persistCalls,
    _toasts: toasts,
    _posGrid: posGrid,
    _cleanList: cleanList,
    _doc: doc
  };
  sandbox.window = sandbox;

  vm.createContext(sandbox);
  // Load helper if present + targeted real functions straight from js/menu.js
  const renderBlock = menuJs.includes('function _getMenuStockQty(')
    ? extractBlock(menuJs, 'function _getMenuStockQty(', 'window.renderMenuUI = renderMenuUI;')
    : extractBlock(menuJs, 'function renderMenuUI()', 'window.renderMenuUI = renderMenuUI;');
  vm.runInContext(renderBlock, sandbox);
  vm.runInContext(extractBlock(menuJs, 'function _executeBulkSetMenuItemsStockStatus(', 'function bulkSetMenuItemsStockStatus('), sandbox);
  vm.runInContext(extractBlock(menuJs, 'function renderMenuCatalogUI(', 'window.renderMenuCatalogUI = renderMenuCatalogUI;'), sandbox);
  vm.runInContext(extractBlock(menuJs, 'let activeAdjustingItem = null;', '// ✨ For You Modal Handlers'), sandbox);
  vm.runInContext(extractBlock(menuJs, 'function syncMenuUIQuantities(', 'window.syncMenuUIQuantities = syncMenuUIQuantities;'), sandbox);
  vm.runInContext(extractBlock(menuJs, 'function addMenuItem(', 'window.addMenuItem = addMenuItem;'), sandbox);
  return sandbox;
}

(async function runSuite() {
  console.log('\n====================================================================');
  console.log('TEST SUITE: POS RESTOCK BADGE PATCH & STOCK SYNC CONSISTENCY');
  console.log('====================================================================\n');

  await test('T1: renderMenuUI() canPatchInPlace updates .is-out, .sold-overlay, .stock-indicator, .stock-pill, and .stock-badge across full lifecycle', () => {
    const sb = loadMenuSandbox([{ id: '101', name: 'Cold Coffee', category: 'Beverages', price: 120, trackStock: true, stockQty: 10, stock: 10 }]);
    sb.renderMenuUI();
    const cardRef = sb._posGrid.querySelector('.menu-card');
    assert.ok(cardRef, 'Initial card must render');
    assert.strictEqual(cardRef.classList.contains('is-out'), false);
    assert.ok(cardRef.querySelector('.stock-indicator.green'), 'Initial green indicator');
    assert.ok(cardRef.querySelector('.stock-pill').textContent.includes('+10pc'));
    assert.ok(cardRef.querySelector('.stock-badge').textContent.includes('10 left'));

    // 10 -> 0 (out of stock)
    sb.menuItems[0] = { ...sb.menuItems[0], stockQty: 0, stock: 0 };
    sb.renderMenuUI();
    assert.strictEqual(sb._posGrid.querySelector('.menu-card'), cardRef, 'Must patch card in place');
    assert.strictEqual(cardRef.classList.contains('is-out'), true);
    assert.ok(cardRef.querySelector('.sold-overlay'), 'Sold overlay added');
    const indOut = cardRef.querySelector('.stock-indicator');
    assert.ok(indOut && indOut.className.includes('red') && indOut.textContent.includes('Out of Stock'), `Indicator must flip to red Out of Stock, got ${indOut?.className} / ${indOut?.textContent}`);
    const pillOut = cardRef.querySelector('.stock-pill');
    assert.ok(!pillOut || pillOut.style.display === 'none', 'Stock pill must hide/remove when out of stock');
    const badgeOut = cardRef.querySelector('.stock-badge');
    assert.ok(!badgeOut || badgeOut.style.display === 'none', 'Stock badge must hide/remove when out of stock');

    // 0 -> 3 (restock low)
    sb.menuItems[0] = { ...sb.menuItems[0], stockQty: 3, stock: 3 };
    sb.renderMenuUI();
    assert.strictEqual(sb._posGrid.querySelector('.menu-card'), cardRef, 'Must patch card in place');
    assert.strictEqual(cardRef.classList.contains('is-out'), false);
    assert.strictEqual(cardRef.querySelector('.sold-overlay'), null);
    const indLow = cardRef.querySelector('.stock-indicator');
    assert.ok(indLow && indLow.className.includes('green') && indLow.textContent.includes('In Stock'), `Indicator must flip back to green In Stock, got ${indLow?.className} / ${indLow?.textContent}`);
    const pillLow = cardRef.querySelector('.stock-pill');
    assert.ok(pillLow && pillLow.style.display !== 'none' && pillLow.textContent === '+3pc', `Stock pill must show +3pc, got ${pillLow?.textContent} (display=${pillLow?.style.display})`);
    const badgeLow = cardRef.querySelector('.stock-badge');
    assert.ok(badgeLow && badgeLow.style.display !== 'none' && badgeLow.className.includes('low') && badgeLow.textContent === '3 left', `Low stock badge must show 3 left, got ${badgeLow?.className} / ${badgeLow?.textContent}`);

    // 3 -> 12 (high stock)
    sb.menuItems[0] = { ...sb.menuItems[0], stockQty: 12, stock: 12 };
    sb.renderMenuUI();
    const badgeHigh = cardRef.querySelector('.stock-badge');
    assert.ok(badgeHigh && badgeHigh.className === 'stock-badge' && badgeHigh.textContent === '12 left');
    assert.strictEqual(cardRef.querySelector('.stock-pill').textContent, '+12pc');

    // 12 -> unlimited
    sb.menuItems[0] = { ...sb.menuItems[0], trackStock: false };
    sb.renderMenuUI();
    const badgeUnlim = cardRef.querySelector('.stock-badge');
    const pillUnlim = cardRef.querySelector('.stock-pill');
    const indUnlim = cardRef.querySelector('.stock-indicator');
    assert.ok(!badgeUnlim || badgeUnlim.style.display === 'none', 'Stock badge hidden/removed on unlimited');
    assert.ok(!pillUnlim || pillUnlim.style.display === 'none', 'Stock pill hidden/removed on unlimited');
    assert.ok(!indUnlim || indUnlim.style.display === 'none', 'Stock indicator hidden/removed on unlimited');

    // unlimited -> out-of-stock (nodes didn't exist before!)
    sb.menuItems[0] = { ...sb.menuItems[0], trackStock: true, stockQty: 0, stock: 0 };
    sb.renderMenuUI();
    assert.strictEqual(cardRef.classList.contains('is-out'), true);
    assert.ok(cardRef.querySelector('.sold-overlay'));
    const indReOut = cardRef.querySelector('.stock-indicator');
    assert.ok(indReOut && indReOut.className.includes('red') && indReOut.textContent.includes('Out of Stock'), 'Must create .stock-indicator red when moving unlimited -> out');

    // out-of-stock -> restocked 8 (creates .stock-badge and .stock-pill cleanly)
    sb.menuItems[0] = { ...sb.menuItems[0], trackStock: true, stockQty: 8, stock: 8 };
    sb.renderMenuUI();
    assert.strictEqual(cardRef.classList.contains('is-out'), false);
    assert.strictEqual(cardRef.querySelector('.sold-overlay'), null);
    assert.ok(cardRef.querySelector('.stock-indicator.green').textContent.includes('In Stock'));
    const pillRestocked = cardRef.querySelector('.stock-pill');
    const badgeRestocked = cardRef.querySelector('.stock-badge');
    assert.ok(pillRestocked && pillRestocked.style.display !== 'none' && pillRestocked.textContent === '+8pc', 'Must create .stock-pill +8pc');
    assert.ok(badgeRestocked && badgeRestocked.style.display !== 'none' && badgeRestocked.textContent === '8 left', 'Must create .stock-badge 8 left');
  });

  await test('T2: stockQty ?? stock fallback works across menu, catalog, cart, and checkout (0 preserved)', () => {
    const sb = loadMenuSandbox([
      { id: '201', name: 'Samosa', category: 'Snacks', price: 20, trackStock: true, stock: 7 },
      { id: '202', name: 'Tea', category: 'Beverages', price: 15, trackStock: true, stockQty: null, stock: 4 },
      { id: '203', name: 'Lassi', category: 'Beverages', price: 50, trackStock: true, stockQty: 0, stock: 9 }
    ]);
    sb.renderMenuUI();
    const c201 = sb._posGrid.querySelector('[data-item-id="201"]');
    const c202 = sb._posGrid.querySelector('[data-item-id="202"]');
    const c203 = sb._posGrid.querySelector('[data-item-id="203"]');
    assert.strictEqual(c201.classList.contains('is-out'), false, 'stock: 7 with undefined stockQty must be in stock');
    assert.strictEqual(c201.querySelector('.stock-badge').textContent, '7 left');
    assert.strictEqual(c201.querySelector('.stock-pill').textContent, '+7pc');
    assert.strictEqual(c202.classList.contains('is-out'), false, 'stock: 4 with null stockQty must be in stock');
    assert.strictEqual(c202.querySelector('.stock-badge').textContent, '4 left');
    assert.strictEqual(c203.classList.contains('is-out'), true, 'stockQty: 0 must stay out of stock even if stock: 9');

    sb.renderMenuCatalogUI();
    assert.ok(sb._cleanList.querySelector('[data-catalog-item-id="201"] .clean-item-stock-tag').textContent.includes('7 in stock'));
    assert.ok(sb._cleanList.querySelector('[data-catalog-item-id="202"] .clean-item-stock-tag').textContent.includes('4 low'));
    assert.ok(sb._cleanList.querySelector('[data-catalog-item-id="203"] .clean-item-stock-tag').textContent.includes('Out of stock'));

    // Check js/pos.js addToCart / modifyQty / confirmCheckout behavior
    const posJs = read('js/pos.js');
    const addBlock = extractBlock(posJs, 'function addToCart(', 'window.addToCart = addToCart;');
    const modBlock = extractBlock(posJs, 'function modifyQty(', 'window.modifyQty = modifyQty;');
    const posToasts = [];
    const posSb = {
      console, Date, Math, Number, String, Boolean, Array, Object,
      activeTable: '1',
      tablesInfo: { '1': { items: [] } },
      localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      menuItems: [
        { id: '201', name: 'Samosa', price: 20, trackStock: true, stock: 2 },
        { id: '203', name: 'Lassi', price: 50, trackStock: true, stockQty: 0, stock: 9 }
      ],
      showToast: (m) => posToasts.push(m),
      saveToLocal: () => {},
      persistTables: () => {},
      debouncedPersistTables: () => {},
      scheduleDebouncedTablePersist: () => {},
      scheduleUIUpdate: () => {},
      syncMenuUIQuantities: () => {},
      syncTableUI: () => {},
      updateCartUI: () => {},
      renderCartUI: () => {},
      window: {}
    };
    posSb.window = posSb;
    vm.createContext(posSb);
    vm.runInContext(addBlock, posSb);
    vm.runInContext(modBlock, posSb);
    posSb.addToCart('201');
    assert.strictEqual(posSb.tablesInfo['1'].items.length, 1, 'addToCart must allow item with stock: 2 and undefined stockQty');
    posSb.modifyQty('201', 1);
    assert.strictEqual(posSb.tablesInfo['1'].items[0].qty, 2, 'modifyQty must allow incrementing up to stock: 2');
    posSb.modifyQty('201', 1);
    assert.strictEqual(posSb.tablesInfo['1'].items[0].qty, 2, 'modifyQty must cap at stock: 2');
    posSb.addToCart('203');
    assert.strictEqual(posSb.tablesInfo['1'].items.length, 1, 'addToCart must block stockQty: 0 even when stock: 9');

    // confirmCheckout must fall back to mItem.stock and bump mItem.stockUpdatedAt
    const checkoutSnippet = extractBlock(posJs, 'const stockUpdatedAt = Date.now();', 'if (stockModified) {');
    assert.ok(checkoutSnippet.includes('stockUpdatedAt'), 'confirmCheckout must set mItem.stockUpdatedAt');
    assert.ok(/mItem\.stockUpdatedAt\s*=\s*stockUpdatedAt/.test(checkoutSnippet), 'confirmCheckout must assign mItem.stockUpdatedAt = stockUpdatedAt');
    assert.ok(/mItem\.stock\b/.test(checkoutSnippet.slice(0, checkoutSnippet.indexOf('mItem.stock = newStock'))), 'confirmCheckout must fall back to mItem.stock when stockQty is unset');
  });

  await test('T3: Bulk out/in, toggleStockUnlimited, saveQuickStockAdjustment, addMenuItem clear stale bulk flags and stamp stockUpdatedAt', () => {
    const sb = loadMenuSandbox([
      { id: '301', name: 'Puff', category: 'Snacks', price: 25, trackStock: true, stock: 6 },
      { id: '302', name: 'Chai', category: 'Beverages', price: 15, trackStock: false, prevStockQty: 4 }
    ]);
    sb._selectedMenuIds.add('301');
    sb._selectedMenuIds.add('302');
    sb._executeBulkSetMenuItemsStockStatus('out');
    assert.strictEqual(sb.menuItems[0].prevStockQty, 6, 'Bulk out must capture item.stock fallback into prevStockQty');
    assert.strictEqual(sb.menuItems[1].wasUnlimitedBeforeOutOfStock, true);
    assert.strictEqual(sb.menuItems[1].prevStockQty, undefined, 'Bulk out on unlimited item must delete stale prevStockQty');

    sb._selectedMenuIds.add('301');
    sb._selectedMenuIds.add('302');
    sb._executeBulkSetMenuItemsStockStatus('in');
    assert.strictEqual(sb.menuItems[0].stockQty, 6);
    assert.strictEqual(sb.menuItems[0].prevStockQty, undefined);
    assert.strictEqual(sb.menuItems[0].wasUnlimitedBeforeOutOfStock, undefined, 'Bulk in must delete wasUnlimitedBeforeOutOfStock');
    assert.strictEqual(sb.menuItems[1].trackStock, false);
    assert.strictEqual(sb.menuItems[1].wasUnlimitedBeforeOutOfStock, undefined);
    assert.strictEqual(sb.menuItems[1].prevStockQty, undefined);

    // toggleStockUnlimited must clear flags, bump stockUpdatedAt, and pass stockModifiedIds: ['301']
    sb.menuItems[0].wasUnlimitedBeforeOutOfStock = true;
    sb.menuItems[0].prevStockQty = 9;
    sb.menuItems[0].stockUpdatedAt = 100;
    sb.openQuickAdjustStockModal('301');
    sb._persistCalls.length = 0;
    sb.toggleStockUnlimited();
    assert.strictEqual(sb.menuItems[0].trackStock, false);
    assert.strictEqual(sb.menuItems[0].wasUnlimitedBeforeOutOfStock, undefined);
    assert.strictEqual(sb.menuItems[0].prevStockQty, undefined);
    assert.ok(sb.menuItems[0].stockUpdatedAt > 100, 'toggleStockUnlimited must bump stockUpdatedAt');
    assert.strictEqual(JSON.stringify(sb._persistCalls[0].opts.stockModifiedIds), JSON.stringify(['301']), 'toggleStockUnlimited must send stockModifiedIds so server clears levels[id]');

    // saveQuickStockAdjustment must clear stale flags
    sb.menuItems[0].wasUnlimitedBeforeOutOfStock = true;
    sb.menuItems[0].prevStockQty = 9;
    sb.openQuickAdjustStockModal('301');
    sb._doc.getElementById('quickAdjustStockInput').value = '14';
    sb.saveQuickStockAdjustment();
    assert.strictEqual(sb.menuItems[0].trackStock, true);
    assert.strictEqual(sb.menuItems[0].stockQty, 14);
    assert.strictEqual(sb.menuItems[0].wasUnlimitedBeforeOutOfStock, undefined);
    assert.strictEqual(sb.menuItems[0].prevStockQty, undefined);

    // addMenuItem edit with changed stock must clear stale flags and bump stockUpdatedAt
    sb.menuItems[0].wasUnlimitedBeforeOutOfStock = true;
    sb.menuItems[0].prevStockQty = 5;
    sb.editingMenuItemId = '301';
    sb._editingInitialStockSnapshot = { id: '301', trackStock: true, stockQty: 14 };
    sb._doc.getElementById('newItemName').value = 'Puff';
    sb._doc.getElementById('newItemPrice').value = '25';
    sb._doc.getElementById('newItemCategory').value = 'Snacks';
    sb._doc.getElementById('newItemGst').value = '5';
    sb._doc.getElementById('newItemTrackStock').checked = true;
    sb._doc.getElementById('newItemStock').value = '20';
    sb._persistCalls.length = 0;
    sb.addMenuItem(true);
    assert.strictEqual(sb.menuItems[0].stockQty, 20);
    assert.strictEqual(sb.menuItems[0].wasUnlimitedBeforeOutOfStock, undefined);
    assert.strictEqual(sb.menuItems[0].prevStockQty, undefined);
    assert.strictEqual(JSON.stringify(sb._persistCalls[0].opts.stockModifiedIds), JSON.stringify(['301']));
  });

  await test('T4: Client _applyRealtimeStockLevelsToLocalMenu & handleRemoteFirestoreUpdate Case 2 guard trackStock and stockUpdatedAt', () => {
    const coreJs = read('js/core.js');
    const rtFn = extractBlock(coreJs, 'function _applyRealtimeStockLevelsToLocalMenu(', 'function subscribeInventoryStockListener(');
    const rtSb = {
      console, Date, Number, String, Boolean, Array, Object,
      menuItems: [
        { id: '1', name: 'Unlimited Coffee', trackStock: false, stockQty: 0, stock: 0, stockUpdatedAt: 1000 },
        { id: '2', name: 'Restocked Cake', trackStock: true, stockQty: 10, stock: 10, stockUpdatedAt: 5000 },
        { id: '3', name: 'Active Roll', trackStock: true, stockQty: 10, stock: 10, stockUpdatedAt: 2000 }
      ],
      window: {},
      idb: { set: () => {} },
      scheduleUIUpdate: () => {}
    };
    rtSb.window = rtSb;
    vm.createContext(rtSb);
    vm.runInContext(rtFn, rtSb);

    // Unlimited item MUST be ignored; item 2 with localStockUpdatedMs=5000 MUST ignore perItemTs=0; item 3 with perItemTs=6000 updates to 4
    rtSb._applyRealtimeStockLevelsToLocalMenu({ '1': 0, '2': 0, '3': 4 }, { '3': 6000 }, 0);
    assert.strictEqual(rtSb.menuItems[0].stockQty, 0);
    assert.strictEqual(rtSb.menuItems[0].stockUpdatedAt, 1000, 'Unlimited item must not be touched by realtime stock doc');
    assert.strictEqual(rtSb.menuItems[1].stockQty, 10, 'Untimestamped stock level (0) must NOT overwrite timestamped local restock');
    assert.strictEqual(rtSb.menuItems[2].stockQty, 4, 'Newer timestamped stock level must update tracked item');

    // Verify Case 2 stockUpdatedAt reconciliation in js/core.js
    const case2Block = extractBlock(coreJs, '// CASE 2: Remote has a strictly newer version', '// CASE 3: Local was only the pristine');
    assert.ok(case2Block.includes('stockUpdatedAt'), 'handleRemoteFirestoreUpdate Case 2 must reconcile stock fields by stockUpdatedAt');
    const c2Sb = {
      console, Date, Number, String, Boolean, Array, Object, Map,
      localMenuVersion: 10,
      incomingMenuVersion: 11,
      shopProfile: {},
      window: {},
      idb: { set: () => {} },
      _changed: {},
      _setLocalStorageIfChanged: () => {},
      _buildLocalMenuItemMap: (items) => {
        const m = new Map();
        items.forEach(it => { m.set('id:' + String(it.id), it); });
        return m;
      },
      _preserveLocalCustomDishImages: (it) => it,
      syncMenuUIQuantities: () => {},
      menuItems: [
        { id: '1', name: 'OldName', price: 100, trackStock: true, stockQty: 9, stock: 9, updatedAt: 2000, stockUpdatedAt: 9000 },
        { id: '2', name: 'NewLocalName', price: 150, trackStock: true, stockQty: 1, stock: 1, updatedAt: 9000, stockUpdatedAt: 2000 }
      ],
      cleanRemoteMenu: [
        { id: '1', name: 'NewRemoteName', price: 110, trackStock: true, stockQty: 0, stock: 0, updatedAt: 8000, stockUpdatedAt: 3000 },
        { id: '2', name: 'OldRemoteName', price: 120, trackStock: true, stockQty: 12, stock: 12, updatedAt: 3000, stockUpdatedAt: 9500 }
      ],
      data: {}
    };
    c2Sb.window = c2Sb;
    vm.createContext(c2Sb);
    vm.runInContext('if (false) {} ' + case2Block, c2Sb);
    assert.strictEqual(c2Sb.menuItems[0].name, 'NewRemoteName', 'Remote newer updatedAt wins name');
    assert.strictEqual(c2Sb.menuItems[0].stockQty, 9, 'Local strictly newer stockUpdatedAt must survive remote non-stock edit');
    assert.strictEqual(c2Sb.menuItems[1].name, 'NewLocalName', 'Local newer updatedAt wins name');
    assert.strictEqual(c2Sb.menuItems[1].stockQty, 12, 'Remote strictly newer stockUpdatedAt must survive local non-stock edit');
  });

  await test('T5: Server mergeMenuItems, getStoreFromFirestoreREST, and syncStoreToFirestoreREST handle stockUpdatedAt LWW, null fallback, and level deletion', async () => {
    const mod = await import(pathToFileURL(path.join(ROOT, 'server/sync-service.js')).href);
    const { mergeMenuItems, getStoreFromFirestoreREST, syncStoreToFirestoreREST, jsonToFirestoreFields, setStoreCacheAdapter } = mod;

    // 5a: mergeMenuItems preserves strictly newer incoming stockUpdatedAt even when existing.updatedAt is newer
    const merged1 = mergeMenuItems(
      [{ id: '1', name: 'Burger', price: 120, trackStock: true, stockQty: 0, stock: 0, updatedAt: 8000, stockUpdatedAt: 2000 }],
      [{ id: '1', name: 'OldBurger', price: 100, trackStock: true, stockQty: 15, stock: 15, updatedAt: 3000, stockUpdatedAt: 9000 }]
    );
    assert.strictEqual(merged1[0].name, 'Burger');
    assert.strictEqual(merged1[0].stockQty, 15, 'Newer incoming stockUpdatedAt must win even if existing.updatedAt is newer');

    // 5b: mergeMenuItems _stockUnchanged allows intentional trackStock change when stockUpdatedAt is newer
    const merged2 = mergeMenuItems(
      [{ id: '2', name: 'Wrap', trackStock: true, stockQty: 0, stock: 0, updatedAt: 2000, stockUpdatedAt: 2000 }],
      [{ id: '2', name: 'Wrap', trackStock: false, stockQty: 0, stock: 0, updatedAt: 3000, stockUpdatedAt: 2500, _stockUnchanged: true }]
    );
    assert.strictEqual(merged2[0].trackStock, false, 'Newer intentional trackStock change must win');
    assert.strictEqual(merged2[0].stockUpdatedAt, 2500);

    // 5b-2: stale _stockUnchanged modal rename (older stockUpdatedAt) MUST NOT revert concurrent trackStock: true flip
    const merged2b = mergeMenuItems(
      [{ id: '2', name: 'Wrap', trackStock: true, stockQty: 0, stock: 0, updatedAt: 5000, stockUpdatedAt: 5000 }],
      [{ id: '2', name: 'Wrap Renamed', trackStock: false, stockQty: 0, stock: 0, updatedAt: 6000, stockUpdatedAt: 1000, _stockUnchanged: true }]
    );
    assert.strictEqual(merged2b[0].name, 'Wrap Renamed', 'Newer rename must still apply');
    assert.strictEqual(merged2b[0].trackStock, true, 'Stale _stockUnchanged rename must NOT revert newer trackStock: true state');
    assert.strictEqual(merged2b[0].stockUpdatedAt, 5000);

    // 5c: getStoreFromFirestoreREST ignores levels[id] for unlimited item and ignores untimestamped 0 over newer item stockUpdatedAt
    const origFetch = global.fetch;
    const memStoreCache = new Map();
    if (typeof setStoreCacheAdapter === 'function') {
      setStoreCacheAdapter({
        get: async (k) => memStoreCache.get(k) || null,
        set: async (k, v) => { memStoreCache.set(k, v); return true; }
      });
    }
    try {
      const storeCode = `TEST_RESTOCK_SYNC_${process.pid}_${Date.now()}_A`;
      const docCalls = [];
      global.fetch = async (url, opts = {}) => {
        const u = String(url);
        docCalls.push({ url: u, method: opts.method || 'GET', body: opts.body ? JSON.parse(opts.body) : null });
        if (u.includes('/inventory_stock/levels') && (opts.method || 'GET') === 'GET') {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              updateTime: '2026-12-30T10:00:00Z',
              fields: jsonToFirestoreFields({
                levels: { '1': 0, '2': 0, '3': 7 },
                itemTimestamps: { '1': 5000, '3': 9000 },
                updatedAt: ''
              })
            })
          };
        }
        if ((opts.method || 'GET') === 'GET' && u.includes(`/shops/${storeCode}`)) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              fields: jsonToFirestoreFields({
                storeCode,
                menuVersion: 5,
                menu: [
                  { id: '1', name: 'Unlim', trackStock: false, stockQty: 0, stock: 0, stockUpdatedAt: 1000 },
                  { id: '2', name: 'Restocked', trackStock: true, stockQty: 11, stock: 11, stockUpdatedAt: 5000 },
                  { id: '3', name: 'Tracked', trackStock: true, stockQty: 2, stock: 2, stockUpdatedAt: 3000 }
                ]
              })
            })
          };
        }
        return { ok: true, status: 200, json: async () => ({}), text: async () => '' };
      };

      const loaded = await getStoreFromFirestoreREST(storeCode, { forceRefresh: true });
      assert.strictEqual(loaded.menu[0].stockUpdatedAt, 1000, 'GET must ignore levels[id] for trackStock: false item');
      assert.strictEqual(loaded.menu[1].stockQty, 11, 'GET must reject untimestamped (0) levels[id] over positive stockUpdatedAt');
      assert.strictEqual(loaded.menu[2].stockQty, 7, 'GET must apply newer timestamped levels[id]');

      // 5d: syncStoreToFirestoreREST with null stockQty falls back to m.stock & explicit stockModifiedIds refreshes timestamp
      docCalls.length = 0;
      await syncStoreToFirestoreREST(storeCode, {
        menuVersion: 6,
        menu: [
          { id: '3', name: 'Tracked', trackStock: true, stockQty: null, stock: 7, stockUpdatedAt: 10000 }
        ],
        stockModifiedIds: ['3']
      });
      const stockPatch1 = docCalls.find(c => c.method === 'PATCH' && c.url.includes('/inventory_stock/levels'));
      assert.ok(stockPatch1, 'Explicit stockModifiedIds must PATCH inventory_stock/levels even when qty matches cloud');
      assert.strictEqual(Number(stockPatch1.body.fields.levels.mapValue.fields['3'].integerValue), 7, 'null stockQty must fall back to m.stock=7');
      assert.ok(stockPatch1.body.fields.itemTimestamps.mapValue.fields['3'], 'itemTimestamps[3] must be refreshed');

      // 5e: flipping the ONLY tracked item to Unlimited with stockModifiedIds deletes levels.3 and itemTimestamps.3
      docCalls.length = 0;
      await syncStoreToFirestoreREST(storeCode, {
        menuVersion: 7,
        menu: [
          { id: '3', name: 'Tracked', trackStock: false, stockQty: 7, stock: 7, stockUpdatedAt: 11000 }
        ],
        stockModifiedIds: ['3']
      });
      const stockGetAfterUnlim = docCalls.find(c => c.method === 'GET' && c.url.includes('/inventory_stock/levels'));
      assert.ok(stockGetAfterUnlim, 'Must read inventory_stock/levels when stockModifiedIds is non-empty even if no tracked item remains');
      const stockDeletePatch = docCalls.find(c => c.method === 'PATCH' && c.url.includes('/inventory_stock/levels'));
      assert.ok(stockDeletePatch, 'Must PATCH inventory_stock/levels to delete key 3 when switched to unlimited');
      const decodedDeleteUrl = decodeURIComponent(stockDeletePatch.url);
      assert.ok(decodedDeleteUrl.includes('levels.`3`') && decodedDeleteUrl.includes('itemTimestamps.`3`'), `Expected updateMask to include levels.\`3\` and itemTimestamps.\`3\`, got ${decodedDeleteUrl}`);
      const levelFields = stockDeletePatch.body.fields.levels?.mapValue?.fields || {};
      const tsFields = stockDeletePatch.body.fields.itemTimestamps?.mapValue?.fields || {};
      assert.strictEqual(Object.prototype.hasOwnProperty.call(levelFields, '3'), false, 'Deleted key 3 must be omitted from levels.mapValue.fields');
      assert.strictEqual(Object.prototype.hasOwnProperty.call(tsFields, '3'), false, 'Deleted key 3 must be omitted from itemTimestamps.mapValue.fields');

      // 5f: !explicitlyModified menu reconciliation selects highest-timestamp stock level (existing menu restock beats older stock doc)
      docCalls.length = 0;
      const storeCode2 = `TEST_RESTOCK_SYNC_${process.pid}_${Date.now()}_B`;
      global.fetch = async (url, opts = {}) => {
        const u = String(url);
        docCalls.push({ url: u, method: opts.method || 'GET', body: opts.body ? JSON.parse(opts.body) : null });
        if (u.includes('/inventory_stock/levels') && (opts.method || 'GET') === 'GET') {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              updateTime: '2026-12-30T10:00:00Z',
              fields: jsonToFirestoreFields({
                levels: { '9': 0 },
                itemTimestamps: { '9': 2000 },
                updatedAt: '2026-12-30T00:00:02Z'
              })
            })
          };
        }
        if ((opts.method || 'GET') === 'GET' && u.includes(`/shops/${storeCode2}`)) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              fields: jsonToFirestoreFields({
                storeCode: storeCode2,
                menuVersion: 2,
                menu: [
                  { id: '9', name: 'Muffin', trackStock: true, stockQty: 14, stock: 14, stockUpdatedAt: 9000, updatedAt: 9000 }
                ]
              })
            })
          };
        }
        return { ok: true, status: 200, json: async () => ({}), text: async () => '' };
      };
      await syncStoreToFirestoreREST(storeCode2, {
        menuVersion: 3,
        menu: [
          { id: '9', name: 'Muffin Renamed', trackStock: true, stockQty: 0, stock: 0, stockUpdatedAt: 1000, updatedAt: 10000, _stockUnchanged: true }
        ],
        stockModifiedIds: []
      });
      const rootPatch2 = docCalls.find(c => c.method === 'PATCH' && c.url.includes(`/shops/${storeCode2}?`));
      assert.ok(rootPatch2, 'Expected root doc PATCH for menuVersion 3');
      const patchedMuffin = rootPatch2.body.fields.menu.arrayValue.values[0].mapValue.fields;
      assert.strictEqual(Number(patchedMuffin.stockQty.integerValue), 14, 'Strictly newer existing menu stockUpdatedAt (9000) must beat older stock doc (2000)');

      // 5g: CAS 412 retry on pure trackStock: true -> false deletion succeeds without dropping deletion
      const storeCode3 = `TEST_RESTOCK_SYNC_${process.pid}_${Date.now()}_C`;
      let deleteAttempts = 0;
      let deleteSucceeded = false;
      global.fetch = async (url, opts = {}) => {
        const u = String(url);
        if (u.includes('/inventory_stock/levels') && (opts.method || 'GET') === 'GET') {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              updateTime: deleteAttempts === 0 ? '2026-12-30T10:00:00Z' : '2026-12-30T10:00:05Z',
              fields: jsonToFirestoreFields({ levels: { '5': 4 }, itemTimestamps: { '5': 3000 } })
            })
          };
        }
        if (u.includes('/inventory_stock/levels') && opts.method === 'PATCH') {
          deleteAttempts++;
          if (deleteAttempts === 1) return { ok: false, status: 412, json: async () => ({}), text: async () => 'Precondition failed' };
          deleteSucceeded = true;
          return { ok: true, status: 200, json: async () => ({ updateTime: '2026-12-30T10:00:06Z' }), text: async () => '' };
        }
        if ((opts.method || 'GET') === 'GET' && u.includes(`/shops/${storeCode3}`)) {
          return { ok: true, status: 200, json: async () => ({ fields: jsonToFirestoreFields({ storeCode: storeCode3, menuVersion: 1, menu: [{ id: '5', name: 'Tart', trackStock: true, stockQty: 4, stock: 4, stockUpdatedAt: 3000 }] }) }) };
        }
        return { ok: true, status: 200, json: async () => ({}), text: async () => '' };
      };
      await syncStoreToFirestoreREST(storeCode3, {
        menuVersion: 2,
        menu: [{ id: '5', name: 'Tart', trackStock: false, stockQty: 4, stock: 4, stockUpdatedAt: 4000 }],
        stockModifiedIds: ['5']
      }, { canEditStock: true, canDeleteStockLevels: true });
      assert.strictEqual(deleteAttempts, 2, 'Pure trackStock deletion must retry on HTTP 412 CAS conflict');
      assert.strictEqual(deleteSucceeded, true, 'Retry deletion PATCH must succeed');

      // 5h: canDeleteStockLevels: false blocks deletion from inventory_stock/levels
      let unauthDeletePatches = 0;
      const storeCode4 = `TEST_RESTOCK_SYNC_${process.pid}_${Date.now()}_D`;
      global.fetch = async (url, opts = {}) => {
        const u = String(url);
        if (u.includes('/inventory_stock/levels') && (opts.method || 'GET') === 'GET') {
          return { ok: true, status: 200, json: async () => ({ updateTime: '2026-12-30T10:00:00Z', fields: jsonToFirestoreFields({ levels: { '5': 4 }, itemTimestamps: { '5': 3000 } }) }) };
        }
        if (u.includes('/inventory_stock/levels') && opts.method === 'PATCH') {
          unauthDeletePatches++;
          return { ok: true, status: 200, json: async () => ({}), text: async () => '' };
        }
        if ((opts.method || 'GET') === 'GET' && u.includes(`/shops/${storeCode4}`)) {
          return { ok: true, status: 200, json: async () => ({ fields: jsonToFirestoreFields({ storeCode: storeCode4, menuVersion: 1, menu: [{ id: '5', name: 'Tart', trackStock: true, stockQty: 4, stock: 4, stockUpdatedAt: 3000 }] }) }) };
        }
        return { ok: true, status: 200, json: async () => ({}), text: async () => '' };
      };
      await syncStoreToFirestoreREST(storeCode4, {
        menuVersion: 2,
        menu: [{ id: '5', name: 'Tart', trackStock: false, stockQty: 4, stock: 4, stockUpdatedAt: 4000 }],
        stockModifiedIds: ['5']
      }, { canEditStock: true, canDeleteStockLevels: false });
      assert.strictEqual(unauthDeletePatches, 0, 'Cashier (canDeleteStockLevels: false) must not delete inventory_stock/levels keys');
    } finally {
      global.fetch = origFetch;
      if (typeof setStoreCacheAdapter === 'function') setStoreCacheAdapter(null);
    }
  });

  console.log(`\nSUMMARY: ${passed} passed, ${failed} failed\n`);
  if (failed > 0) process.exit(1);
})();
