// scratch/test_stage1_firestore_cost_optimization.cjs
// TDD Suite for Stage 1 (Option B): Firestore Cost Optimization (₹180 -> ₹0/mo for 3 shops)
// Verifies:
// 1. Pluggable cache adapter + cache-first getStoreFromFirestoreREST + ?since= notModified (0 Firestore reads)
// 2. Cold-start 50-invoice rewrite storm eliminated (diffs against existingRootFields.history -> 1 write, not 50)
// 3. SHOP_ABHIJITMODAK 18-op runtime quarantine storm eliminated when leaked IDs are already absent
// 4. quota-service negative/positive TTL caching (0 repeat 404 Firestore reads)
// 5. Express & Netlify ?since= + cache-first /api/auth/staff-token parity
// 6. Client responsive polling, hidden-tab pause, ?since= support, no unconditional boot upload, cascade cleanup
const assert = require('assert');
const fs = require('fs');
const path = require('path');

async function runTests() {
  console.log('🧪 Running Stage 1 Firestore Cost Optimization TDD Suite...\n');

  const syncService = await import('../server/sync-service.js');
  const quotaService = await import('../server/quota-service.js');
  const originalFetch = global.fetch;

  // -------------------------------------------------------------------------
  // TEST 1: Cache-First getStoreFromFirestoreREST + ?since= Not-Modified
  // -------------------------------------------------------------------------
  console.log('📍 TEST 1: Cache-first getStoreFromFirestoreREST & ?since= notModified');
  assert.strictEqual(typeof syncService.getStoreCacheAdapter, 'function', 'getStoreCacheAdapter must be exported for Cloudflare-ready caching');
  assert.strictEqual(typeof syncService.STORE_CACHE_TTL_MS, 'number', 'STORE_CACHE_TTL_MS must be exported');

  const testShop1 = 'SHOP_STAGE1_CACHE_' + Date.now();
  let firestoreGetCount = 0;
  const mockUpdatedAt = new Date().toISOString();

  global.fetch = async (url, init = {}) => {
    const urlStr = String(url || '');
    const method = (init.method || 'GET').toUpperCase();
    if (urlStr.includes('firestore.googleapis.com')) {
      if (method === 'GET') {
        if (urlStr.includes('/tables') || urlStr.includes('/kots') || urlStr.includes('/invoices')) {
          return { ok: true, status: 200, json: async () => ({ documents: [] }) };
        }
        firestoreGetCount++;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            fields: {
              storeCode: { stringValue: testShop1 },
              updatedAt: { stringValue: mockUpdatedAt },
              profile: { mapValue: { fields: { name: { stringValue: 'Cache Cafe' } } } },
              menu: { arrayValue: { values: [{ mapValue: { fields: { id: { integerValue: '1' }, name: { stringValue: 'Chai' }, price: { integerValue: '30' } } } }] } }
            },
            updateTime: mockUpdatedAt
          })
        };
      }
      if (method === 'PATCH') {
        const body = JSON.parse(init.body || '{}');
        return { ok: true, status: 200, json: async () => ({ fields: body.fields || {} }) };
      }
    }
    return originalFetch(url, init);
  };

  try {
    // 1st call: cold cache -> 1 Firestore GET
    const res1 = await syncService.getStoreFromFirestoreREST(testShop1);
    assert.strictEqual(res1.success, true);
    assert.strictEqual(firestoreGetCount, 1, '1st cold read must hit Firestore once');

    // 2nd call within TTL: cache hit -> 0 extra Firestore GETs!
    const res2 = await syncService.getStoreFromFirestoreREST(testShop1);
    assert.strictEqual(res2.success, true);
    assert.strictEqual(firestoreGetCount, 1, '2nd read within TTL MUST serve from cache (0 Firestore reads)');

    // 3rd call with matching ?since=: returns tiny notModified payload & 0 Firestore GETs!
    const resSince = await syncService.getStoreFromFirestoreREST(testShop1, { since: res1.updatedAt });
    assert.strictEqual(resSince.success, true);
    assert.strictEqual(resSince.notModified, true, 'Unchanged ?since= poll must return notModified: true');
    assert.strictEqual(resSince.menu, undefined, 'notModified response must omit heavy menu/history arrays');
    assert.strictEqual(firestoreGetCount, 1, 'notModified poll within TTL must do 0 Firestore reads');

    // 4th call with forceRefresh: true -> bypasses TTL and hits Firestore
    const resForce = await syncService.getStoreFromFirestoreREST(testShop1, { forceRefresh: true });
    assert.strictEqual(resForce.success, true);
    assert.strictEqual(firestoreGetCount, 2, 'forceRefresh: true must fetch fresh Firestore state');

    // After a write, ?since=<oldUpdatedAt> MUST return full updated payload (not notModified!)
    await new Promise(r => setTimeout(r, 15));
    await syncService.syncStoreToFirestoreREST(testShop1, {
      tables: { '1': { status: 'occupied', items: [{ name: 'Chai', qty: 2, price: 30 }], updatedAt: Date.now() } }
    });
    const resAfterWrite = await syncService.getStoreFromFirestoreREST(testShop1, { since: res1.updatedAt });
    assert.strictEqual(resAfterWrite.success, true);
    assert.notStrictEqual(resAfterWrite.notModified, true, 'After a mutation, older ?since= must return fresh state');
    assert.ok(resAfterWrite.tables && resAfterWrite.tables['1'], 'Updated table must be present immediately');
    console.log('  ✅ PASS: Cache-first store reads, ?since= notModified (~60B, 0 reads), and instant post-write invalidation verified.');

    // -------------------------------------------------------------------------
    // TEST 2: Cold-Start 50-Invoice Rewrite Storm Eliminated
    // -------------------------------------------------------------------------
    console.log('\n📍 TEST 2: Cold-start 50-invoice rewrite storm eliminated');
    const coldShop = 'SHOP_STAGE1_COLD_INV_' + Date.now();
    const existing50 = [];
    for (let i = 1; i <= 50; i++) {
      existing50.push({
        id: `ORD-${i}`,
        billNo: i,
        amount: 100,
        status: 'PAID',
        created_at: new Date(Date.now() - (60 - i) * 60000).toISOString(),
        updatedAt: Date.now() - (60 - i) * 60000
      });
    }
    const newOrder51 = {
      id: 'ORD-51',
      billNo: 51,
      amount: 250,
      status: 'PAID',
      created_at: new Date().toISOString(),
      updatedAt: Date.now()
    };

    const invoicePatchUrls = [];
    global.fetch = async (url, init = {}) => {
      const urlStr = String(url || '');
      const method = (init.method || 'GET').toUpperCase();
      if (urlStr.includes('firestore.googleapis.com')) {
        if (method === 'POST' && urlStr.includes(`/shops/${coldShop}:runQuery`)) {
          return {
            ok: true,
            status: 200,
            json: async () => existing50.map(inv => ({
              document: {
                name: `projects/p/databases/d/documents/shops/${coldShop}/invoices/${inv.id}`,
                fields: syncService.jsonToFirestoreFields(inv)
              }
            }))
          };
        }
        if (method === 'GET' && urlStr.includes(`/shops/${coldShop}/invoices`)) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              documents: existing50.map(inv => ({
                name: `projects/p/databases/d/documents/shops/${coldShop}/invoices/${inv.id}`,
                fields: syncService.jsonToFirestoreFields(inv)
              }))
            })
          };
        }
        if (method === 'GET' && urlStr.endsWith(`/shops/${coldShop}`)) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              fields: {
                history: syncService.jsonToFirestoreValue(existing50),
                updatedAt: { stringValue: new Date(Date.now() - 60000).toISOString() }
              }
            })
          };
        }
        if (method === 'PATCH' && urlStr.includes(`/shops/${coldShop}/invoices/`)) {
          invoicePatchUrls.push(urlStr);
          return { ok: true, status: 200, json: async () => ({}) };
        }
        if (method === 'PATCH') {
          return { ok: true, status: 200, json: async () => ({}) };
        }
      }
      return originalFetch(url, init);
    };

    // Cold serverless container: NO cachedStore in memory for coldShop, sends [ORD-51, ORD-50..ORD-2]
    const incoming50 = [newOrder51, ...existing50.slice(1).reverse()];
    const coldSyncRes = await syncService.syncStoreToFirestoreREST(coldShop, { history: incoming50 });
    assert.strictEqual(coldSyncRes.success, true);
    assert.strictEqual(invoicePatchUrls.length, 1, `Cold start MUST patch ONLY 1 new invoice (ORD-51), got ${invoicePatchUrls.length}`);
    assert.ok(invoicePatchUrls[0].includes('ORD-51'), 'Patched invoice must be ORD-51');
    console.log('  ✅ PASS: Cold-start checkout patched strictly 1 invoice instead of 50.');

    // -------------------------------------------------------------------------
    // TEST 3: SHOP_ABHIJITMODAK 18-Op Runtime Quarantine Storm Eliminated
    // -------------------------------------------------------------------------
    console.log('\n📍 TEST 3: SHOP_ABHIJITMODAK 18-op per-sync quarantine loop eliminated when clean');
    let abhiDeletes = 0;
    let abhiSessionPatches = 0;
    global.fetch = async (url, init = {}) => {
      const urlStr = String(url || '');
      const method = (init.method || 'GET').toUpperCase();
      if (urlStr.includes('firestore.googleapis.com')) {
        if (method === 'GET' && urlStr.endsWith('/shops/SHOP_ABHIJITMODAK')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              fields: {
                staff: syncService.jsonToFirestoreValue([{ id: 1, name: 'Admin', role: 'Admin' }]),
                tables: syncService.jsonToFirestoreValue({})
              }
            })
          };
        }
        if (method === 'DELETE' && urlStr.includes('/staff/')) abhiDeletes++;
        if (method === 'PATCH' && urlStr.includes('/staffSessions/')) abhiSessionPatches++;
        return { ok: true, status: 200, json: async () => ({}) };
      }
      return originalFetch(url, init);
    };

    const abhiTapRes = await syncService.syncStoreToFirestoreREST('SHOP_ABHIJITMODAK', {
      tables: { '1': { status: 'occupied', items: [{ name: 'Tea', qty: 1, price: 20 }], updatedAt: Date.now() } }
    });
    assert.strictEqual(abhiTapRes.success, true);
    assert.strictEqual(abhiDeletes, 0, `Clean table tap on SHOP_ABHIJITMODAK must do 0 staff DELETEs, got ${abhiDeletes}`);
    assert.strictEqual(abhiSessionPatches, 0, `Clean table tap on SHOP_ABHIJITMODAK must do 0 staffSessions PATCHes, got ${abhiSessionPatches}`);
    assert.ok(Array.isArray(abhiTapRes.deletedStaffIds) && abhiTapRes.deletedStaffIds.length >= 9, 'deletedStaffIds metadata must still be returned');
    console.log('  ✅ PASS: Clean SHOP_ABHIJITMODAK sync eliminated all 18 redundant quarantine ops.');

    // -------------------------------------------------------------------------
    // TEST 4: quota-service Negative & Positive TTL Caching
    // -------------------------------------------------------------------------
    console.log('\n📍 TEST 4: quota-service caches 404 misses and positive hits');
    const quotaShop = 'SHOP_QUOTA_TTL_' + Date.now();
    let quotaGets = 0;
    global.fetch = async (url, init = {}) => {
      const urlStr = String(url || '');
      if (urlStr.includes('firestore.googleapis.com')) {
        quotaGets++;
        return { ok: false, status: 404, json: async () => ({ error: 'NOT_FOUND' }) };
      }
      return originalFetch(url, init);
    };

    const q1 = await quotaService.getClientProfileData(quotaShop);
    assert.strictEqual(q1, null);
    assert.strictEqual(quotaGets, 2, 'First miss checks shop quota + legacy client (2 GETs)');

    const q2 = await quotaService.getClientProfileData(quotaShop);
    assert.strictEqual(q2, null);
    assert.strictEqual(quotaGets, 2, 'Second call within TTL MUST use cached negative hit (0 extra Firestore GETs)');

    // HIGH-2: resetQuotaMemoryStore MUST clear quotaReadCacheMeta so subsequent read re-queries Firestore
    quotaService.resetQuotaMemoryStore();
    await quotaService.getClientProfileData(quotaShop);
    assert.strictEqual(quotaGets, 4, 'After resetQuotaMemoryStore, next read must re-query Firestore');

    // CRITICAL-1: Partial cold write without _hasFullSnapshot MUST NOT poison cache for GET /api/sync/store-data
    const partialShop = 'SHOP_STAGE1_PARTIAL_' + Date.now();
    let partialGets = 0;
    global.fetch = async (url, init = {}) => {
      const urlStr = String(url || '');
      const method = (init.method || 'GET').toUpperCase();
      if (urlStr.includes('firestore.googleapis.com')) {
        if (method === 'GET' && urlStr.endsWith(`/shops/${partialShop}`)) {
          partialGets++;
          return {
            ok: true,
            status: 200,
            json: async () => ({
              fields: {
                profile: { mapValue: { fields: { name: { stringValue: 'Real Cafe' }, adminPinHash: { stringValue: 'customhash' } } } },
                staff: syncService.jsonToFirestoreValue([{ id: 1, name: 'Admin', role: 'Admin', pin_hash: 'customhash' }]),
                updatedAt: { stringValue: new Date().toISOString() }
              }
            })
          };
        }
        return { ok: true, status: 200, json: async () => ({}) };
      }
      return originalFetch(url, init);
    };
    // Pure kots write skips needsRootRead (partial skeleton without _hasFullSnapshot)
    await syncService.syncStoreToFirestoreREST(partialShop, { kots: [{ kot_id: 'K1' }] });
    // Even if Firestore returns 503 right after a partial write, GET MUST fail closed (NOT return empty profile/staff)
    const prevFetch = global.fetch;
    global.fetch = async (url, init = {}) => {
      if (String(url).includes('firestore.googleapis.com')) {
        return { ok: false, status: 503, text: async () => 'Service Unavailable' };
      }
      return prevFetch(url, init);
    };
    const errAfterPartial = await syncService.getStoreFromFirestoreREST(partialShop, { forceRefresh: true });
    assert.strictEqual(errAfterPartial.success, false, 'Error fallback MUST NOT return incomplete partial cache as success');
    global.fetch = prevFetch;

    const fullAfterPartial = await syncService.getStoreFromFirestoreREST(partialShop);
    assert.strictEqual(partialGets, 1, 'CRITICAL-1: GET after partial cold write MUST fetch full snapshot from Firestore');
    assert.strictEqual(fullAfterPartial.profile?.name, 'Real Cafe', 'Full profile must not be wiped by partial cache');

    // HIGH (Round 2): Cold-container non-table write (e.g. menu save) MUST preserve existing Firestore tables in cache!
    const coldMenuShop = 'SHOP_STAGE1_COLD_MENU_' + Date.now();
    global.fetch = async (url, init = {}) => {
      const urlStr = String(url || '');
      const method = (init.method || 'GET').toUpperCase();
      if (urlStr.includes('firestore.googleapis.com')) {
        if (method === 'GET' && urlStr.endsWith(`/shops/${coldMenuShop}`)) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              fields: {
                profile: { mapValue: { fields: { name: { stringValue: 'DineIn Cafe' } } } },
                tables: syncService.jsonToFirestoreValue({ T1: { status: 'kot', items: [{ name: 'Chai', qty: 2, price: 30 }], updatedAt: Date.now() } }),
                updatedAt: { stringValue: new Date(Date.now() - 5000).toISOString() }
              }
            })
          };
        }
        return { ok: true, status: 200, json: async () => ({}) };
      }
      return originalFetch(url, init);
    };
    await syncService.syncStoreToFirestoreREST(coldMenuShop, { menu: [{ id: 1, name: 'Chai', price: 30 }], menuVersion: 2 });
    const afterColdMenu = await syncService.getStoreFromFirestoreREST(coldMenuShop);
    assert.strictEqual(afterColdMenu.success, true);
    assert.ok(afterColdMenu.tables && afterColdMenu.tables.T1 && afterColdMenu.tables.T1.status === 'kot', 'Cold non-table write MUST preserve existing Firestore tables in cache');
    console.log('  ✅ PASS: quota-service reset/TTL caching, partial-write error guard & cold non-table table preservation verified.');
  } finally {
    global.fetch = originalFetch;
  }

  // -------------------------------------------------------------------------
  // TEST 5: Express & Netlify ?since= and Authoritative /auth/staff-token Parity
  // -------------------------------------------------------------------------
  console.log('\n📍 TEST 5: Express & Netlify ?since= and authoritative staff-token parity');
  const serverSrc = fs.readFileSync(path.resolve(__dirname, '../server.js'), 'utf8');
  const netlifySrc = fs.readFileSync(path.resolve(__dirname, '../netlify/functions/api.js'), 'utf8');

  assert.ok(serverSrc.includes('req.query?.since') || serverSrc.includes('req.query.since'), 'server.js GET /api/sync/store-data must forward ?since=');
  assert.ok(netlifySrc.includes('since') && netlifySrc.includes('getStoreFromFirestoreREST(storeCode,'), 'netlify/functions/api.js GET /sync/store-data must forward ?since=');
  const serverGetIdx = serverSrc.indexOf("app.get('/api/sync/store-data'");
  const serverGetEnd = serverSrc.indexOf("app.get('/api/sync/invoices'", serverGetIdx);
  const serverGetBlock = serverSrc.slice(serverGetIdx, serverGetEnd);
  assert.ok(serverGetBlock.includes("'Cache-Control', 'no-store'"), 'server.js GET /api/sync/store-data must set Cache-Control: no-store');
  const netGetIdx = netlifySrc.indexOf("'/sync/store-data' || cleanPath.endsWith('/sync/store-data')");
  const netGetEnd = netlifySrc.indexOf("'/sync/invoices'", netGetIdx);
  const netGetBlock = netlifySrc.slice(netGetIdx, netGetEnd);
  assert.ok(netGetBlock.includes("'Cache-Control': 'no-store'"), 'netlify/functions/api.js GET /sync/store-data must set Cache-Control: no-store');

  // Verify PWA asset version busting so live customer tablets cleanly fetch Stage 1 client code
  const swRootSrc = fs.readFileSync(path.resolve(__dirname, '../service-worker.js'), 'utf8');
  const swPublicSrc = fs.readFileSync(path.resolve(__dirname, '../public/sw.js'), 'utf8');
  const htmlSrc = fs.readFileSync(path.resolve(__dirname, '../index.html'), 'utf8');
  const verMatch = swRootSrc.match(/const ASSET_VER = '(\d+)';/);
  assert.ok(verMatch && Number(verMatch[1]) >= 3004, 'service-worker.js ASSET_VER must be bumped >= 3004 for Stage 1 rollout');
  assert.strictEqual(swRootSrc, swPublicSrc, 'service-worker.js and public/sw.js must be identical');
  assert.ok(htmlSrc.includes(`js/core.js?v=${verMatch[1]}`), 'index.html must reference matching ASSET_VER for js/core.js');
  assert.ok(!htmlSrc.includes('?v=3003'), 'index.html must not leave stale ?v=3003 asset tags behind');

  const serverStaffTokIdx = serverSrc.indexOf("'/api/auth/staff-token'");
  const serverStaffTokBlock = serverSrc.slice(serverStaffTokIdx, serverStaffTokIdx + 2400);
  assert.ok(
    serverStaffTokBlock.includes('getStoreAuthStateFromFirestoreREST(storeCode)') ||
    serverStaffTokBlock.includes('getStoreFromFirestoreREST(storeCode, { forceRefresh: true })'),
    'CRITICAL-1: server.js /api/auth/staff-token must verify PIN against authoritative Firestore'
  );

  const netStaffTokIdx = netlifySrc.indexOf("'/auth/staff-token'");
  const netStaffTokBlock = netlifySrc.slice(netStaffTokIdx, netStaffTokIdx + 2400);
  assert.ok(
    netStaffTokBlock.includes('getStoreAuthStateFromFirestoreREST(storeCode)') ||
    netStaffTokBlock.includes('getStoreFromFirestoreREST(storeCode, { forceRefresh: true })'),
    'CRITICAL-1: netlify/functions/api.js /auth/staff-token must verify PIN against authoritative Firestore'
  );
  console.log('  ✅ PASS: Express & Netlify ?since= and authoritative staff-token parity verified.');

  // -------------------------------------------------------------------------
  // TEST 6: Client Polling Pause on Hidden Tab, Module-Scoped Scheduler, ?since=, No Boot Upload, Cascade Cleanup
  // -------------------------------------------------------------------------
  console.log('\n📍 TEST 6: Client polling, hidden-tab pause, module-scoped scheduler, ?since=, no boot write & cascade cleanup');
  const coreSrc = fs.readFileSync(path.resolve(__dirname, '../js/core.js'), 'utf8');
  const posSrc = fs.readFileSync(path.resolve(__dirname, '../js/pos.js'), 'utf8');
  const dashSrc = fs.readFileSync(path.resolve(__dirname, '../js/dashboard.js'), 'utf8');

  assert.ok(coreSrc.includes('since='), 'js/core.js runBackgroundHealthCheck must send ?since= parameter');
  assert.ok(coreSrc.includes('notModified'), 'js/core.js must short-circuit cleanly on notModified: true');
  assert.ok(coreSrc.includes('function _scheduleNextBgSync()'), 'HIGH-2: _scheduleNextBgSync must be module-scoped (no stale generation closure)');
  const bgStart = coreSrc.indexOf('function _scheduleNextBgSync()');
  const bgBlock = coreSrc.slice(bgStart, bgStart + 2600);
  assert.ok(bgBlock.includes('if (typeof document !== \'undefined\' && document.hidden) return;'), '_scheduleNextBgSync must pause scheduling when tab is hidden');
  assert.ok(!coreSrc.includes('SYNC_ACTIVE_INTERVAL = 4000'), '4-second polling storm constant must be replaced with responsive >= 8s interval');

  // initDatabase must NOT unconditionally push bootSyncPayload on every refresh
  const initDbEnd = coreSrc.indexOf('window.initDatabase = initDatabase;');
  const initDbBootBlock = coreSrc.slice(initDbEnd - 1200, initDbEnd);
  assert.ok(
    initDbBootBlock.includes('hasPendingOfflineBootQueue') || !initDbBootBlock.includes('dispatchBackendStoreSync(bootSyncPayload, true);'),
    'initDatabase must not unconditionally upload profile/tables on every page refresh'
  );

  // renderTablesView throttle >= 15s
  const renderTblIdx = posSrc.indexOf('function renderTablesView(');
  const renderTblBlock = posSrc.slice(renderTblIdx, renderTblIdx + 550);
  assert.ok(!renderTblBlock.includes('> 2000'), 'renderTablesView must not poll Firestore every 2 seconds');

  // voidTransaction must not fire redundant persistAllToFirestore after persistHistoryFirebase
  const voidIdx = dashSrc.indexOf('window.voidTransaction = voidTransaction;');
  const voidBlock = dashSrc.slice(voidIdx - 700, voidIdx);
  assert.ok(!voidBlock.includes('persistAllToFirestore()'), 'voidTransaction must not call redundant persistAllToFirestore() after persistHistoryFirebase');

  console.log('  ✅ PASS: Client polling, hidden-tab pause, ?since=, boot guard & cascade cleanup verified.');
  console.log('\n🎉 ALL STAGE 1 FIRESTORE COST OPTIMIZATION TESTS PASSED!');
}

runTests().catch(err => {
  console.error('❌ STAGE 1 TEST FAILED:', err);
  process.exit(1);
});
