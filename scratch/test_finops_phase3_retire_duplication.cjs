#!/usr/bin/env node
/**
 * scratch/test_finops_phase3_retire_duplication.cjs
 * TDD Regression Suite for Hotfix A (Read-Storm Elimination) + FinOps Phase 3 (Retire Root Duplication):
 *  T1: live_meta removes &force=1 (uses bypassRealtimeSkip + metaVersion), exact-match self-echo skip (never suppresses subVersion), getNextUnifiedKotNumber skips persistProfile()
 *  T2: STORE_CACHE_TTL_MS >= 60s, single-flight _storeReadInFlight coalescing, metaVersion cache freshness + DoS clamp, void outside top-50 cache guard
 *  T3: Phase 3A retires root tables/history/kots writes & reads (0 root ops on checkout/KOT), BILLNAW_KEEP_ROOT_DUPLICATION=true rollback, cold KOT 10-min cutoff, appliedOrderIds <= 60
 *  T4: Critical subdoc write await contract (ZERO fake 200 on 429/502, Cloud Run 429->503 fail-closed, transient pre-write GET 503 fail-closed, no voidVersion bump on failed void write)
 *  T5: getStoreFromFirestoreREST forces subcollection hydration over stale Phase-2 root arrays (VOID/edit/WA-meta + terminal SERVED KOT priority + latestSubdocUpdatedMs across all 3 subcollections)
 *  T6: Phase 3B skips synchronous saveServerStoreCacheToDisk() on Cloud Run when !_quotaFallbackActive (still writes on _quotaFallbackActive or recovery)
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

function extractBlock(src, startMarker, endMarker) {
  const s = src.indexOf(startMarker);
  assert.ok(s !== -1, `Missing start marker: ${startMarker}`);
  const e = src.indexOf(endMarker, s);
  assert.ok(e !== -1, `Missing end marker: ${endMarker}`);
  return src.slice(s, e);
}

(async function runSuite() {
  console.log('\n====================================================================');
  console.log('TEST SUITE: HOTFIX A (READ-STORM) + FINOPS PHASE 3 (RETIRE ROOT)');
  console.log('====================================================================\n');

  const syncMod = await import(pathToFileURL(path.join(ROOT, 'server/sync-service.js')).href);
  const {
    syncStoreToFirestoreREST,
    getStoreFromFirestoreREST,
    voidInvoiceWithAuditInFirestore,
    saveStoreStateToPersistentCache,
    jsonToFirestoreFields,
    setStoreCacheAdapter,
    STORE_CACHE_TTL_MS
  } = syncMod;

  await test('T1: live_meta drops &force=1 (uses bypassRealtimeSkip + metaVersion), exact-match self-echo skip (never suppresses subVersion), and getNextUnifiedKotNumber skips persistProfile()', () => {
    const coreJs = read('js/core.js');
    const posJs = read('js/pos.js');

    // 1a: getNextUnifiedKotNumber must NOT call persistProfile() or persistShopProfile()
    const kotNoBlock = extractBlock(posJs, 'function getNextUnifiedKotNumber(', 'window.getNextUnifiedKotNumber = getNextUnifiedKotNumber;');
    assert.strictEqual(kotNoBlock.includes('persistProfile('), false, 'getNextUnifiedKotNumber must NOT call persistProfile() on every Admin KOT');
    assert.strictEqual(kotNoBlock.includes('persistShopProfile('), false, 'getNextUnifiedKotNumber must NOT call persistShopProfile() on every Admin KOT');

    // 1b: subscribeLiveMetaListener drops forceFull:true, sends bypassRealtimeSkip + metaVersion, suppresses exact-match self-echo (except subVersion)
    const metaBlock = extractBlock(coreJs, 'function subscribeLiveMetaListener(', 'window.subscribeLiveMetaListener = subscribeLiveMetaListener;');
    let metaCb = null;
    const pullCalls = [];
    const sbM = {
      console, Date, Number, String, Boolean, Array, Object, Math,
      setTimeout: (fn) => { fn(); return 1; },
      clearTimeout: () => {},
      window: {},
      localStorage: { getItem: () => null },
      isTerminalLocked: false,
      currentStaff: { id: '1', role: 'Admin' },
      isMasterTerminal: () => true,
      normalizeRole: (r) => r,
      getActiveStoreIdentifier: () => 'SHOP_P3_META',
      getStoreCollectionName: () => 'shops',
      _isFirebaseAuthReadyForListeners: () => true,
      firestoreDB: {},
      firestoreDoc: () => ({ _doc: 'live_meta' }),
      firestoreOnSnapshot: (_r, cb) => { metaCb = cb; return () => {}; },
      runBackgroundHealthCheck: (silent, opts) => { pullCalls.push({ silent, opts }); },
      firestoreLiveMetaUnsubscribe: null,
      _lastSeenLiveMetaVersions: {},
      _selfBumpedLiveMetaVersions: { SHOP_P3_META: { customersVersion: 2000, subVersion: 3000 } },
      _liveMetaSyncTimer: null,
      _pendingLiveMetaRefreshOpts: null,
      _isBgSyncRunning: false
    };
    sbM.window = sbM;
    vm.createContext(sbM);
    vm.runInContext(metaBlock, sbM);
    sbM.subscribeLiveMetaListener('SHOP_P3_META');

    // Initial baseline
    metaCb({ exists: () => true, data: () => ({ profileVersion: 1000, subVersion: 1000, customersVersion: 1000 }) });
    assert.strictEqual(pullCalls.length, 0);

    // Exact self-echo on customersVersion=2000 -> skipped (0 REST calls!)
    metaCb({ exists: () => true, data: () => ({ profileVersion: 1000, subVersion: 1000, customersVersion: 2000 }) });
    assert.strictEqual(pullCalls.length, 0, 'Exact-match self-echo on customersVersion must skip redundant REST pull');

    // Peer mutation advances customersVersion=2500 (> selfTs 2000) -> MUST pull WITHOUT forceFull:true!
    metaCb({ exists: () => true, data: () => ({ profileVersion: 1000, subVersion: 1000, customersVersion: 2500 }) });
    assert.strictEqual(pullCalls.length, 1, 'Newer peer customersVersion must trigger pull');
    assert.strictEqual(Boolean(pullCalls[0].opts?.forceFull), false, 'live_meta pull must NOT set forceFull: true (no &force=1 thundering herd)');
    assert.strictEqual(pullCalls[0].opts?.bypassRealtimeSkip, true, 'live_meta pull must set bypassRealtimeSkip: true');
    assert.strictEqual(pullCalls[0].opts?.preferRest, true);
    assert.strictEqual(pullCalls[0].opts?.metaVersion, 2500, 'live_meta pull must forward exact metaVersion');

    // subVersion MUST NEVER be suppressed even if matching _selfBumpedLiveMetaVersions!
    metaCb({ exists: () => true, data: () => ({ profileVersion: 1000, subVersion: 3000, customersVersion: 2500 }) });
    assert.strictEqual(pullCalls.length, 2, 'subVersion must NEVER be suppressed by self-echo guard');
    assert.strictEqual(pullCalls[1].opts?.metaVersion, 3000);
  });

  await test('T2: STORE_CACHE_TTL_MS >= 60s, single-flight _storeReadInFlight coalesces 3 concurrent reads into 1, metaVersion freshness + DoS clamp, and outside-top-50 void guard', async () => {
    assert.ok(STORE_CACHE_TTL_MS >= 60000, `Expected STORE_CACHE_TTL_MS >= 60000, got ${STORE_CACHE_TTL_MS}`);

    const origFetch = global.fetch;
    const memCache = new Map();
    setStoreCacheAdapter({
      get: async (k) => memCache.get(k) || null,
      set: async (k, v) => { memCache.set(k, v); return true; }
    });
    const storeCode = `SHOP_P3_SF_${process.pid}_${Date.now()}`;
    let rootGets = 0;

    global.fetch = async (url, opts = {}) => {
      const u = String(url);
      const method = String(opts.method || 'GET').toUpperCase();
      if (method === 'GET' && u.includes(`/shops/${storeCode}`) && !u.includes('/tables') && !u.includes('/kots') && !u.includes('/invoices') && !u.includes('/inventory_stock')) {
        rootGets++;
        await new Promise(r => setTimeout(r, 35));
        return {
          ok: true,
          status: 200,
          json: async () => ({
            fields: jsonToFirestoreFields({ storeCode, ownerEmail: 'owner@p3.test', profile: { name: 'SF Cafe' }, menu: [{ id: 1, name: 'Tea', price: 20 }] })
          })
        };
      }
      if (method === 'POST' && u.includes(':runQuery')) {
        return { ok: true, status: 200, json: async () => ([]) };
      }
      if (method === 'GET' && (u.includes('/tables') || u.includes('/kots') || u.includes('/invoices'))) {
        return { ok: true, status: 200, json: async () => ({ documents: [] }) };
      }
      return { ok: true, status: 200, json: async () => ({}), text: async () => '' };
    };

    try {
      // 2a: 3 simultaneous cold reads coalesce into 1 Firestore root GET
      const [r1, r2, r3] = await Promise.all([
        getStoreFromFirestoreREST(storeCode),
        getStoreFromFirestoreREST(storeCode),
        getStoreFromFirestoreREST(storeCode)
      ]);
      assert.strictEqual(r1.success && r2.success && r3.success, true);
      assert.strictEqual(rootGets, 1, `3 simultaneous cold reads must coalesce into 1 root GET, got ${rootGets}`);

      // 2b: Same-container warm write stamps _liveMetaVersion -> subsequent metaVersion GET hits RAM (0 Firestore GETs!)
      const syncRes = await syncStoreToFirestoreREST(storeCode, {
        customers: [{ id: 'c1', name: 'Meera', phone: '9876543210' }]
      });
      assert.strictEqual(syncRes.success, true);
      const custVer = syncRes.liveMetaVersions?.customersVersion;
      assert.ok(Number.isFinite(custVer) && custVer > 0, `syncStoreToFirestoreREST must return liveMetaVersions.customersVersion, got ${JSON.stringify(syncRes.liveMetaVersions)}`);

      const getsBefore = rootGets;
      const warmRes = await getStoreFromFirestoreREST(storeCode, { metaVersion: custVer });
      assert.strictEqual(warmRes.success, true);
      assert.strictEqual(rootGets, getsBefore, 'Warm cache with _liveMetaVersion >= metaVersion must serve from RAM (0 Firestore reads)');

      // 2c: Newer metaVersion from another container triggers 1 coalesced read (not 3!)
      const newerMeta = Date.now() + 500;
      const [m1, m2, m3] = await Promise.all([
        getStoreFromFirestoreREST(storeCode, { metaVersion: newerMeta }),
        getStoreFromFirestoreREST(storeCode, { metaVersion: newerMeta }),
        getStoreFromFirestoreREST(storeCode, { metaVersion: newerMeta })
      ]);
      assert.strictEqual(m1.success && m2.success && m3.success, true);
      assert.strictEqual(rootGets, getsBefore + 1, `3 concurrent stale-cache metaVersion reads must coalesce into 1 Firestore read, got ${rootGets - getsBefore}`);

      // 2d: Express & Netlify parse & clamp far-future metaVersion (> Date.now() + 60000)
      const serverSrc = read('server.js');
      const apiSrc = read('netlify/functions/api.js');
      assert.ok(serverSrc.includes('metaVersion') && serverSrc.includes('60000'), 'server.js must parse and DoS-clamp metaVersion');
      assert.ok(apiSrc.includes('metaVersion') && apiSrc.includes('60000'), 'netlify/functions/api.js must parse and DoS-clamp metaVersion');

      // 2e: voidInvoiceWithAuditInFirestore returns liveMetaVersions.voidVersion and does NOT stamp _liveMetaVersion when invoice is outside cached.history
      const prevFetchVoid = global.fetch;
      global.fetch = async (url, opts = {}) => {
        const u = String(url);
        const method = String(opts.method || 'GET').toUpperCase();
        if (method === 'GET' && u.includes(`/invoices/INV_OUTSIDE_50`)) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              updateTime: '2026-12-30T10:00:00Z',
              fields: jsonToFirestoreFields({ id: 'INV_OUTSIDE_50', status: 'PAID', amount: 400, created_at: new Date().toISOString() })
            })
          };
        }
        return { ok: true, status: 200, json: async () => ({}), text: async () => '' };
      };
      try {
        const vRes = await voidInvoiceWithAuditInFirestore(storeCode, { invoiceId: 'INV_OUTSIDE_50', voidReason: 'Outside cache void', voidedBy: 'Admin' });
        assert.strictEqual(vRes.success, true);
        assert.ok(vRes.liveMetaVersions?.voidVersion > 0, 'voidInvoiceWithAuditInFirestore must return liveMetaVersions.voidVersion');
        assert.ok((memCache.get(storeCode)?._liveMetaVersion || 0) < vRes.liveMetaVersions.voidVersion, 'Outside-top-50 void must NOT advance cached._liveMetaVersion');
      } finally {
        global.fetch = prevFetchVoid;
      }
    } finally {
      global.fetch = origFetch;
      setStoreCacheAdapter(null);
    }
  });

  await test('T3: Phase 3A retires root tables/history/kots writes & reads (0 root ops on checkout/KOT), supports BILLNAW_KEEP_ROOT_DUPLICATION=true rollback, cold KOT cutoff, and caps appliedOrderIds <= 60', async () => {
    const origFetch = global.fetch;
    const memCache = new Map();
    setStoreCacheAdapter({
      get: async (k) => memCache.get(k) || null,
      set: async (k, v) => { memCache.set(k, v); return true; }
    });
    const storeCode = `SHOP_P3_RETIRE_${process.pid}_${Date.now()}`;
    const calls = [];
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    global.fetch = async (url, opts = {}) => {
      const u = String(url);
      const method = String(opts.method || 'GET').toUpperCase();
      calls.push({ url: u, method, body: opts.body ? JSON.parse(opts.body) : null });
      if (method === 'GET' && (u.includes('/tables/') || u.includes('/invoices/') || u.includes('/kots/'))) {
        return { ok: false, status: 404, json: async () => ({}) };
      }
      if (method === 'POST' && u.includes(':runQuery')) {
        return { ok: true, status: 200, json: async () => ([]) };
      }
      return { ok: true, status: 200, json: async () => ({ fields: {} }), text: async () => '' };
    };

    try {
      // 3a: Walk-in checkout packet { tables, history, kots } -> 0 root GETs, 0 root PATCHes!
      const res = await syncStoreToFirestoreREST(storeCode, {
        ownerEmail: 'owner@p3.test',
        tables: { '2': { id: '2', status: 'cleared', occupied: false, items: [], clearedAt: nowMs, updatedAt: nowMs, lastOrderId: 'ORD_P3_1' } },
        history: [{ id: 'ORD_P3_1', billNo: 101, status: 'PAID', amount: 220, created_at: nowIso }],
        kots: [{ kot_id: 'KOT_P3_1', status: 'SERVED', updatedAt: nowMs, items: [{ name: 'Chai', qty: 2 }] }]
      });
      assert.strictEqual(res.success, true);
      const rootGets = calls.filter(c => c.method === 'GET' && c.url.includes(`/shops/${storeCode}`) && !c.url.includes('/tables') && !c.url.includes('/invoices') && !c.url.includes('/kots'));
      const rootPatches = calls.filter(c => c.method === 'PATCH' && c.url.includes(`/shops/${storeCode}?`));
      assert.strictEqual(rootGets.length, 0, `Phase 3 checkout must do 0 root GETs, got ${rootGets.length}`);
      assert.strictEqual(rootPatches.length, 0, `Phase 3 checkout must do 0 root PATCHes, got ${rootPatches.length}`);
      assert.ok(calls.some(c => c.method === 'PATCH' && c.url.includes('/tables/2')), 'Must PATCH /tables/2');
      assert.ok(calls.some(c => c.method === 'PATCH' && c.url.includes('/invoices/ORD_P3_1')), 'Must PATCH /invoices/ORD_P3_1');
      assert.ok(calls.some(c => c.method === 'PATCH' && c.url.includes('/kots/KOT_P3_1')), 'Must PATCH /kots/KOT_P3_1');

      // 3b: Cold-container bulk 50 KOTs (49 old >1h + 1 fresh) -> only writes the 1 recent KOT (prevents 50-write cold bomb!)
      const coldKotStore = `SHOP_P3_COLDKOT_${process.pid}_${Date.now()}`;
      calls.length = 0;
      const old50Kots = Array.from({ length: 49 }, (_, i) => ({
        kot_id: `OLD_KOT_${i}`,
        status: 'SERVED',
        updatedAt: nowMs - (3 * 3600 * 1000) - i * 1000
      }));
      old50Kots.unshift({ kot_id: 'FRESH_KOT_1', status: 'PENDING', updatedAt: nowMs });
      global.fetch = async (url, opts = {}) => {
        const u = String(url);
        const method = String(opts.method || 'GET').toUpperCase();
        calls.push({ url: u, method });
        if (method === 'POST' && u.includes(':runQuery')) return { ok: false, status: 503, text: async () => 'err' };
        if (method === 'GET' && u.includes('/kots')) return { ok: false, status: 503, text: async () => 'err' };
        return { ok: true, status: 200, json: async () => ({}), text: async () => '' };
      };
      await syncStoreToFirestoreREST(coldKotStore, { kots: old50Kots });
      const coldKotPatches = calls.filter(c => c.method === 'PATCH' && c.url.includes(`/shops/${coldKotStore}/kots/`));
      assert.strictEqual(coldKotPatches.length, 1, `Cold-container bulk KOTs must only PATCH recent KOTs (1), not all 50, got ${coldKotPatches.length}`);

      // 3c: Rollback env flag BILLNAW_KEEP_ROOT_DUPLICATION=true restores root dual-write
      const prevKeep = process.env.BILLNAW_KEEP_ROOT_DUPLICATION;
      process.env.BILLNAW_KEEP_ROOT_DUPLICATION = 'true';
      calls.length = 0;
      global.fetch = async (url, opts = {}) => {
        const u = String(url);
        const method = String(opts.method || 'GET').toUpperCase();
        calls.push({ url: u, method, body: opts.body ? JSON.parse(opts.body) : null });
        if (method === 'GET') return { ok: true, status: 200, json: async () => ({ fields: {} }) };
        return { ok: true, status: 200, json: async () => ({}), text: async () => '' };
      };
      try {
        await syncStoreToFirestoreREST(storeCode, {
          history: [{ id: 'ORD_RB_1', billNo: 102, status: 'PAID', amount: 100, created_at: nowIso }]
        });
        assert.ok(calls.some(c => c.method === 'PATCH' && c.url.includes(`/shops/${storeCode}?`) && c.body?.fields?.history), 'BILLNAW_KEEP_ROOT_DUPLICATION=true must restore root history dual-write');
      } finally {
        if (prevKeep === undefined) delete process.env.BILLNAW_KEEP_ROOT_DUPLICATION; else process.env.BILLNAW_KEEP_ROOT_DUPLICATION = prevKeep;
      }

      // 3d: inventory_stock/levels appliedOrderIds cap <= 60
      const syncSrc = read('server/sync-service.js');
      assert.strictEqual(syncSrc.includes('slice(-200)'), false, 'inventory_stock/levels appliedOrderIds should be trimmed below 200 (<= 60)');
    } finally {
      global.fetch = origFetch;
      setStoreCacheAdapter(null);
    }
  });

  await test('T4: Critical subdoc write await contract guarantees ZERO fake 200 on 429/502 or transient GET failure', async () => {
    const origFetch = global.fetch;
    const prevK = process.env.K_SERVICE;
    const prevNet = process.env.NETLIFY;
    setStoreCacheAdapter(null);
    process.env.K_SERVICE = 'billnaw-pos-api';
    delete process.env.NETLIFY;
    const storeCode = `SHOP_P3_CRIT_${process.pid}_${Date.now()}`;
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    try {
      // 4a: HTTP 429 on /invoices/ORD_429 on ephemeral Cloud Run -> MUST fail closed with 503 (never fake 200!)
      global.fetch = async (url, opts = {}) => {
        const u = String(url);
        const method = String(opts.method || 'GET').toUpperCase();
        if (method === 'GET') return { ok: false, status: 404, json: async () => ({}) };
        if (method === 'PATCH' && u.includes('/invoices/ORD_429')) {
          return { ok: false, status: 429, text: async () => 'RESOURCE_EXHAUSTED' };
        }
        return { ok: true, status: 200, json: async () => ({}), text: async () => '' };
      };
      const res429 = await syncStoreToFirestoreREST(storeCode, {
        tables: { '1': { id: '1', status: 'cleared', occupied: false, items: [], clearedAt: nowMs, updatedAt: nowMs } },
        history: [{ id: 'ORD_429', billNo: 429, status: 'PAID', amount: 300, created_at: nowIso }]
      });
      assert.strictEqual(res429.success, false, '429 on critical /invoices subdoc write must NOT return fake 200');
      assert.strictEqual(res429.status, 503, `Expected fail-closed 503 on ephemeral Cloud Run 429, got ${res429.status}`);
      assert.strictEqual(res429.quotaExceeded, true);

      // 4b: Non-429 failure (502) on VOID invoice write -> returns 502 and does NOT bump settings/live_meta.voidVersion
      const liveMetaCalls = [];
      global.fetch = async (url, opts = {}) => {
        const u = String(url);
        const method = String(opts.method || 'GET').toUpperCase();
        if (u.includes('/settings/live_meta')) liveMetaCalls.push(u);
        if (method === 'GET' && u.includes('/invoices/ORD_502')) {
          return { ok: true, status: 200, json: async () => ({ fields: jsonToFirestoreFields({ id: 'ORD_502', status: 'PAID', amount: 150, created_at: nowIso }) }) };
        }
        if (method === 'PATCH' && u.includes('/invoices/ORD_502')) {
          return { ok: false, status: 502, text: async () => 'BAD_GATEWAY' };
        }
        return { ok: true, status: 200, json: async () => ({}), text: async () => '' };
      };
      const res502 = await syncStoreToFirestoreREST(storeCode, {
        allowVoidAndEdit: true,
        history: [{ id: 'ORD_502', billNo: 502, status: 'VOID', amount: 150, created_at: nowIso, void_reason: 'Mistake' }]
      });
      assert.strictEqual(res502.success, false, '502 on critical /invoices write must fail');
      assert.strictEqual(res502.status, 502);
      assert.strictEqual(liveMetaCalls.length, 0, 'Must NOT bump settings/live_meta.voidVersion when invoice write failed');

      // 4c: Transient GET 503 on /invoices/{invId} pre-write baseline -> fails closed 503 (blocks blind overwrite!)
      global.fetch = async (url, opts = {}) => {
        const method = String(opts.method || 'GET').toUpperCase();
        if (method === 'GET') return { ok: false, status: 503, text: async () => 'UNAVAILABLE' };
        return { ok: true, status: 200, json: async () => ({}), text: async () => '' };
      };
      const resGetFail = await syncStoreToFirestoreREST(storeCode, {
        allowVoidAndEdit: false,
        history: [{ id: 'ORD_BLIND', billNo: 503, status: 'PAID', amount: 999, created_at: nowIso }]
      });
      assert.strictEqual(resGetFail.success, false, 'Transient GET /invoices 503 must fail closed');
      assert.strictEqual(resGetFail.status, 503);
    } finally {
      global.fetch = origFetch;
      if (prevK === undefined) delete process.env.K_SERVICE; else process.env.K_SERVICE = prevK;
      if (prevNet !== undefined) process.env.NETLIFY = prevNet;
    }
  });

  await test('T5: getStoreFromFirestoreREST hydrates subcollections over stale Phase-2 root arrays and advances updatedAt across all 3 subcollections', async () => {
    const origFetch = global.fetch;
    const memCache = new Map();
    setStoreCacheAdapter({
      get: async (k) => memCache.get(k) || null,
      set: async (k, v) => { memCache.set(k, v); return true; }
    });
    const storeCode = `SHOP_P3_STALE_${process.pid}_${Date.now()}`;
    const staleRootIso = '2026-12-31T10:00:00.000Z';
    const freshInvIso = '2027-01-01T15:00:00.000Z';
    const freshKotMs = Date.parse('2027-01-01T15:05:00.000Z');

    global.fetch = async (url, opts = {}) => {
      const u = String(url);
      const method = String(opts.method || 'GET').toUpperCase();
      if (method === 'POST' && u.includes(`/shops/${storeCode}:runQuery`)) {
        const coll = JSON.parse(opts.body)?.structuredQuery?.from?.[0]?.collectionId;
        if (coll === 'kots') {
          return {
            ok: true,
            status: 200,
            json: async () => ([{
              document: {
                name: `projects/p/databases/d/documents/shops/${storeCode}/kots/KOT_1`,
                fields: jsonToFirestoreFields({ kot_id: 'KOT_1', status: 'SERVED', updatedAt: freshKotMs })
              }
            }])
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ([
            {
              document: {
                name: `projects/p/databases/d/documents/shops/${storeCode}/invoices/INV_JAN1`,
                fields: jsonToFirestoreFields({ id: 'INV_JAN1', billNo: 201, status: 'PAID', amount: 500, created_at: freshInvIso })
              }
            },
            {
              document: {
                name: `projects/p/databases/d/documents/shops/${storeCode}/invoices/INV_DEC31`,
                fields: jsonToFirestoreFields({ id: 'INV_DEC31', billNo: 200, status: 'VOID', amount: 120, created_at: staleRootIso })
              }
            }
          ])
        };
      }
      if (method === 'GET' && u.includes(`/shops/${storeCode}/tables`)) {
        return { ok: true, status: 200, json: async () => ({ documents: [] }) };
      }
      if (method === 'GET' && u.includes(`/shops/${storeCode}`)) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            fields: jsonToFirestoreFields({
              storeCode,
              updatedAt: staleRootIso,
              profile: { name: 'Stale Root Cafe' },
              history: [{ id: 'INV_DEC31', billNo: 200, status: 'PAID', amount: 120, created_at: staleRootIso }],
              kots: [{ kot_id: 'KOT_1', status: 'PENDING', updatedAt: Date.parse(staleRootIso) }]
            })
          })
        };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    };

    try {
      const res = await getStoreFromFirestoreREST(storeCode, { since: staleRootIso, forceRefresh: true });
      assert.strictEqual(res.success, true);
      assert.notStrictEqual(res.notModified, true, 'Newer subcollection invoice/KOT must advance updatedAt past staleRootIso');
      assert.ok(res.history.some(h => h.id === 'INV_JAN1'), 'Must hydrate new Jan 1 bill even though root still has non-empty Dec 31 history');
      assert.strictEqual(res.history.find(h => h.id === 'INV_DEC31')?.status, 'VOID', 'Authoritative subdoc VOID must override stale root PAID');
      assert.strictEqual(res.kots.find(k => k.kot_id === 'KOT_1')?.status, 'SERVED', 'Terminal SERVED subdoc KOT must override stale root PENDING KOT');
    } finally {
      global.fetch = origFetch;
      setStoreCacheAdapter(null);
    }
  });

  await test('T6: Phase 3B skips synchronous saveServerStoreCacheToDisk() on Cloud Run for normal writes, but preserves it during quotaFallback & recovery', async () => {
    const prevK = process.env.K_SERVICE;
    const prevNet = process.env.NETLIFY;
    process.env.K_SERVICE = 'billnaw-pos-api';
    delete process.env.NETLIFY;
    const storeCode = `SHOP_P3_DISK_${process.pid}_${Date.now()}`;

    try {
      // Normal Cloud Run write -> diskSaved must be false (0 sync writeFileSync blocking event loop)
      const normalRes = await saveStoreStateToPersistentCache(storeCode, {
        profile: { name: 'RAM Only Cafe' },
        updatedAt: new Date().toISOString(),
        _quotaFallbackActive: false
      });
      assert.strictEqual(normalRes.ok, true, 'RAM cache save on Cloud Run must succeed');
      assert.strictEqual(normalRes.diskSaved, false, 'Normal Cloud Run write must skip synchronous disk writeFileSync');

      // Quota fallback write -> MUST still write disk
      const fbRes = await saveStoreStateToPersistentCache(storeCode, {
        profile: { name: 'Fallback Cafe' },
        updatedAt: new Date().toISOString(),
        _quotaFallbackActive: true
      });
      assert.strictEqual(fbRes.diskSaved, true, 'Active _quotaFallbackActive must still persist to disk');

      // Recovery write clearing _quotaFallbackActive -> MUST flush disk once to clear stale fallback flag
      const recRes = await saveStoreStateToPersistentCache(storeCode, {
        profile: { name: 'Recovered Cafe' },
        updatedAt: new Date().toISOString(),
        _quotaFallbackActive: false
      });
      assert.strictEqual(recRes.diskSaved, true, 'Transition from hadQuotaFallback=true -> false must flush disk once');
    } finally {
      if (prevK === undefined) delete process.env.K_SERVICE; else process.env.K_SERVICE = prevK;
      if (prevNet !== undefined) process.env.NETLIFY = prevNet;
    }
  });

  await test('T7: Security remediations block invId ".." traversal (400), Cashier CANCELLED (403), Cashier 409 cache poisoning, and future metaVersion cache poisoning', async () => {
    const origFetch = global.fetch;
    const memCache = new Map();
    setStoreCacheAdapter({
      get: async (k) => memCache.get(k) || null,
      set: async (k, v) => { memCache.set(k, v); return true; }
    });
    const storeCode = `SHOP_P3_SEC_${process.pid}_${Date.now()}`;
    const calls = [];
    const nowIso = new Date().toISOString();

    global.fetch = async (url, opts = {}) => {
      const u = String(url);
      const m = String(opts.method || 'GET').toUpperCase();
      calls.push({ url: u, method: m });
      if (m === 'GET' && u.includes('/invoices/ORD_CONFLICT')) return { ok: false, status: 404, json: async () => ({}) };
      if (m === 'PATCH' && u.includes('/invoices/ORD_CONFLICT')) return { ok: false, status: 412, text: async () => 'ALREADY_EXISTS' };
      if (m === 'GET' && u.includes(`/shops/${storeCode}`) && !u.includes('/tables') && !u.includes('/kots') && !u.includes('/invoices')) {
        return { ok: true, status: 200, json: async () => ({ fields: jsonToFirestoreFields({ storeCode, profile: { name: 'Sec Cafe' } }) }) };
      }
      if (m === 'POST' && u.includes(':runQuery')) return { ok: true, status: 200, json: async () => ([]) };
      if (m === 'GET' && (u.includes('/tables') || u.includes('/kots') || u.includes('/invoices'))) {
        return { ok: true, status: 200, json: async () => ({ documents: [] }) };
      }
      return { ok: true, status: 200, json: async () => ({}), text: async () => '' };
    };

    try {
      // 7a: invId ".." traversal blocked (400, 0 Firestore writes) on BOTH syncStoreToFirestoreREST and voidInvoiceWithAuditInFirestore
      calls.length = 0;
      const travSync = await syncStoreToFirestoreREST(storeCode, {
        history: [{ id: '..', billNo: 1, status: 'PAID', amount: 10, created_at: nowIso }]
      });
      assert.strictEqual(travSync.success, false);
      assert.strictEqual(travSync.status, 400, `Expected 400 on invId "..", got ${travSync.status}`);
      assert.strictEqual(calls.filter(c => c.method === 'PATCH').length, 0, 'Must emit 0 PATCHes on traversal invId');

      const travVoid = await voidInvoiceWithAuditInFirestore(storeCode, {
        invoiceId: '..',
        voidReason: 'Traversal attempt',
        voidedBy: 'Admin'
      });
      assert.strictEqual(travVoid.success, false);
      assert.strictEqual(travVoid.status, 400, `Expected 400 on void invoiceId "..", got ${travVoid.status}`);

      // 7b: Cashier submitting status: 'CANCELLED' must be blocked (403) matching read-side isInvVoid
      const cancelRes = await syncStoreToFirestoreREST(storeCode, {
        allowVoidAndEdit: false,
        history: [{ id: 'ORD_CAN_1', billNo: 9, status: 'CANCELLED', amount: 100, created_at: nowIso }]
      });
      assert.strictEqual(cancelRes.success, false);
      assert.strictEqual(cancelRes.status, 403, `Cashier CANCELLED invoice must be rejected 403, got ${cancelRes.status}`);

      // 7c: Cashier create 412 conflict must NOT poison warm cache with rejected order
      const confRes = await syncStoreToFirestoreREST(storeCode, {
        allowVoidAndEdit: false,
        history: [{ id: 'ORD_CONFLICT', billNo: 10, status: 'PAID', amount: 1, created_at: nowIso }]
      });
      assert.strictEqual(confRes.success, true);
      const cachedAfterConf = memCache.get(storeCode);
      assert.strictEqual(
        (cachedAfterConf?.history || []).some(h => h.id === 'ORD_CONFLICT'),
        false,
        '412-rejected Cashier create must NOT be cached as truth in history'
      );

      // 7d: Client far-future ?metaVersion=Date.now()+50000 must NOT advance cached _liveMetaVersion into the future
      const futureMeta = Date.now() + 50000;
      const beforeRead = Date.now();
      await getStoreFromFirestoreREST(storeCode, { metaVersion: futureMeta });
      const liveMetaCached = Number((await syncMod.getStoreStateFromPersistentCache(storeCode))?._liveMetaVersion || 0);
      assert.ok(liveMetaCached <= beforeRead + 2000, `Client future metaVersion (${futureMeta}) must NOT poison cached _liveMetaVersion (${liveMetaCached})`);
    } finally {
      global.fetch = origFetch;
      setStoreCacheAdapter(null);
    }
  });

  await test('T8: Quota-fallback recovery flushes dirty tables/invoices/kots on unrelated profile sync, and concurrent write-through is never clobbered by in-flight GET', async () => {
    const origFetch = global.fetch;
    const memCache = new Map();
    setStoreCacheAdapter({
      get: async (k) => memCache.get(k) || null,
      set: async (k, v) => { memCache.set(k, v); return true; }
    });
    const storeCode = `SHOP_P3_REC_${process.pid}_${Date.now()}`;
    const prevNet = process.env.NETLIFY;
    process.env.NETLIFY = 'true';
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    let online = false;
    const patchedUrls = [];

    global.fetch = async (url, opts = {}) => {
      const u = String(url);
      const m = String(opts.method || 'GET').toUpperCase();
      if (!online) {
        return { ok: false, status: 429, text: async () => 'RESOURCE_EXHAUSTED' };
      }
      if (m === 'PATCH') {
        patchedUrls.push(u);
        return { ok: true, status: 200, json: async () => ({}), text: async () => '' };
      }
      if (m === 'GET' && u.includes(`/shops/${storeCode}`) && !u.includes('/tables') && !u.includes('/kots') && !u.includes('/invoices')) {
        return { ok: true, status: 200, json: async () => ({ fields: jsonToFirestoreFields({ storeCode, profile: { name: 'Old Name' } }) }) };
      }
      return { ok: false, status: 404, json: async () => ({}), text: async () => '' };
    };

    try {
      // 8a: Store hits 429 during checkout/KOT -> durably saved with dirty subdoc IDs
      const fbRes = await syncStoreToFirestoreREST(storeCode, {
        tables: { '7': { id: '7', status: 'cleared', occupied: false, items: [], clearedAt: nowMs, updatedAt: nowMs } },
        history: [{ id: 'INV_99', billNo: 99, status: 'PAID', amount: 350, created_at: nowIso }],
        kots: [{ kot_id: 'KOT_99', status: 'SERVED', updatedAt: nowMs }]
      });
      assert.strictEqual(fbRes.success, true);
      assert.strictEqual(fbRes.quotaFallback, true);

      // Firestore recovers; next request ONLY updates profile (no tables/history/kots in payload!)
      online = true;
      patchedUrls.length = 0;
      const recRes = await syncStoreToFirestoreREST(storeCode, {
        profile: { name: 'Recovered Cafe' }
      });
      assert.strictEqual(recRes.success, true);
      assert.ok(patchedUrls.some(u => u.includes('/tables/7')), 'Recovery must flush dirty /tables/7 even when omitted from recovery payload');
      assert.ok(patchedUrls.some(u => u.includes('/invoices/INV_99')), 'Recovery must flush dirty /invoices/INV_99 without self-diffing away');
      assert.ok(patchedUrls.some(u => u.includes('/kots/KOT_99')), 'Recovery must flush dirty /kots/KOT_99 without self-diffing away');

      // 8b: Concurrent write-through during in-flight GET must NOT be clobbered by stale GET response
      const raceStore = `SHOP_P3_RACE_${process.pid}_${Date.now()}`;
      let releaseGet = null;
      const getGate = new Promise(r => { releaseGet = r; });
      global.fetch = async (url, opts = {}) => {
        const u = String(url);
        const m = String(opts.method || 'GET').toUpperCase();
        if (m === 'GET' && u.includes(`/shops/${raceStore}`) && !u.includes('/tables') && !u.includes('/kots') && !u.includes('/invoices')) {
          await getGate;
          return { ok: true, status: 200, json: async () => ({ fields: jsonToFirestoreFields({ storeCode: raceStore, profile: { name: 'Stale Name' }, updatedAt: '2026-12-30T10:00:00.000Z' }) }) };
        }
        if (m === 'POST' && u.includes(':runQuery')) return { ok: true, status: 200, json: async () => ([]) };
        if (m === 'GET' && (u.includes('/tables') || u.includes('/kots') || u.includes('/invoices'))) {
          return { ok: true, status: 200, json: async () => ({ documents: [] }) };
        }
        return { ok: true, status: 200, json: async () => ({}), text: async () => '' };
      };
      const inFlightGet = getStoreFromFirestoreREST(raceStore);
      await new Promise(r => setTimeout(r, 15));
      // Commit a newer write while GET is in flight!
      const freshWrite = await syncStoreToFirestoreREST(raceStore, {
        customers: [{ id: 'c_fresh', name: 'Fresh Cust', phone: '9000000001' }]
      });
      assert.strictEqual(freshWrite.success, true);
      releaseGet();
      await inFlightGet;
      const cachedAfterRace = await syncMod.getStoreStateFromPersistentCache(raceStore);
      assert.ok(
        Array.isArray(cachedAfterRace?.customers) && cachedAfterRace.customers.some(c => c.id === 'c_fresh'),
        'Stale in-flight GET must NOT clobber fresher concurrent write-through in RAM cache'
      );
    } finally {
      global.fetch = origFetch;
      setStoreCacheAdapter(null);
      if (prevNet === undefined) delete process.env.NETLIFY; else process.env.NETLIFY = prevNet;
    }
  });

  console.log(`\nSUMMARY: ${passed} passed, ${failed} failed\n`);
  if (failed > 0) process.exit(1);
})();
