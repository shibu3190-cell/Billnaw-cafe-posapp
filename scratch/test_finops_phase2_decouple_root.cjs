#!/usr/bin/env node
/**
 * scratch/test_finops_phase2_decouple_root.cjs
 * TDD Regression Suite for FinOps Phase 2 (Decouple Root Doc Fan-Out):
 *  T1: /kots/{kotId} subcollection dual-write + semantic dedup + safe docId sanitization
 *  T2: settings/live_meta tiny version doc (0 writes on table/KOT/plain bill; targeted bumps on profile/sub/customers/khata/expenses/void + voidInvoice + subscription)
 *  T3: getInvoicesFromFirestoreREST :runQuery created_at DESC + fallback; getStoreFromFirestoreREST subcollection hydration; generate-statement parity
 *  T4: Strict table-only fast path (0 root GET/PATCH, LWW + canSettleBills guard, Cloud Run 429->503 fail-closed, BILLNAW_DISABLE_TABLE_FAST_PATH rollback)
 *  T5: Client subscribeKotsCloudListener (bounded + chime guard), subscribeLiveMetaListener (baseline + role filter + coalesced REST pull), bounded 24h subscribeSessionsCloudListener
 *  T6: Client drops heavy root firestoreUnsubscribe for Master/Cashier/KDS/Floor Server, detaches kots/live_meta on lock & detach, supports emergency __BILLNAW_FORCE_ROOT_LISTENER__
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
  console.log('TEST SUITE: FINOPS PHASE 2 — DECOUPLE ROOT DOC FAN-OUT');
  console.log('====================================================================\n');

  const syncMod = await import(pathToFileURL(path.join(ROOT, 'server/sync-service.js')).href);
  const {
    syncStoreToFirestoreREST,
    getStoreFromFirestoreREST,
    getInvoicesFromFirestoreREST,
    voidInvoiceWithAuditInFirestore,
    jsonToFirestoreFields,
    setStoreCacheAdapter
  } = syncMod;
  const subMod = await import(pathToFileURL(path.join(ROOT, 'server/subscription-service.js')).href);

  await test('T1: /kots/{kotId} subcollection dual-write, semantic dedup, and safe docId sanitization', async () => {
    const origFetch = global.fetch;
    const memCache = new Map();
    setStoreCacheAdapter({
      get: async (k) => memCache.get(k) || null,
      set: async (k, v) => { memCache.set(k, v); return true; }
    });
    const storeCode = `SHOP_P2_KOTS_${process.pid}_${Date.now()}`;
    const calls = [];
    const kot1 = { kot_id: 'KOT_101', table: 'T1', status: 'PENDING', updatedAt: 1798650000000, items: [{ id: 1, name: 'Chai', qty: 2 }] };
    const kot2 = { kot_id: 'KOT_102/../evil', table: 'T2', status: 'PENDING', updatedAt: 1798650005000, items: [{ id: 2, name: 'Samosa', qty: 1 }] };
    let cloudKots = [kot1];

    global.fetch = async (url, opts = {}) => {
      const u = String(url);
      const method = String(opts.method || 'GET').toUpperCase();
      calls.push({ url: u, method, body: opts.body ? JSON.parse(opts.body) : null });
      if (method === 'GET' && u.includes(`/shops/${storeCode}/kots/KOT_101`)) {
        return { ok: true, status: 200, json: async () => ({ fields: jsonToFirestoreFields(kot1) }) };
      }
      if (method === 'GET' && u.includes(`/shops/${storeCode}/kots/`)) {
        return { ok: false, status: 404, json: async () => ({}) };
      }
      if (method === 'GET' && u.includes(`/shops/${storeCode}`) && !u.includes('/kots/')) {
        return { ok: true, status: 200, json: async () => ({ fields: jsonToFirestoreFields({ storeCode, kots: cloudKots }) }) };
      }
      return { ok: true, status: 200, json: async () => ({}), text: async () => '' };
    };

    try {
      await syncStoreToFirestoreREST(storeCode, { kots: [kot1, kot2] });
      const kotPatches = calls.filter(c => c.method === 'PATCH' && c.url.includes(`/shops/${storeCode}/kots/`));
      assert.strictEqual(kotPatches.length, 1, `Unchanged KOT_101 must be deduped; only new KOT_102 should PATCH /kots/, got ${kotPatches.length}`);
      assert.strictEqual(kotPatches[0].url.includes('..'), false, 'Path traversal characters must be sanitized from KOT doc ID');
      assert.ok(kotPatches[0].body?.fields?.storeCode?.stringValue === storeCode, 'Subdoc KOT must include storeCode');
      assert.ok(
        kotPatches[0].body?.fields?.updatedAt?.integerValue || kotPatches[0].body?.fields?.updatedAt?.doubleValue,
        'Subdoc KOT must carry canonical numeric updatedAt for orderBy("updatedAt","desc")'
      );

      // Phase 3A omits root kots by default; rollback flag restores dual-write
      assert.strictEqual(calls.some(c => c.method === 'PATCH' && c.url.includes(`/shops/${storeCode}?`)), false, 'Phase 3A omits root kots dual-write');
      const prevKeep = process.env.BILLNAW_KEEP_ROOT_DUPLICATION;
      process.env.BILLNAW_KEEP_ROOT_DUPLICATION = 'true';
      calls.length = 0;
      try {
        await syncStoreToFirestoreREST(storeCode, { kots: [kot1, kot2] });
        const rootPatch = calls.find(c => c.method === 'PATCH' && c.url.includes(`/shops/${storeCode}?`));
        assert.ok(rootPatch && rootPatch.body?.fields?.kots, 'Rollback flag must restore dual-writing root kots');
      } finally {
        if (prevKeep === undefined) delete process.env.BILLNAW_KEEP_ROOT_DUPLICATION; else process.env.BILLNAW_KEEP_ROOT_DUPLICATION = prevKeep;
      }
    } finally {
      global.fetch = origFetch;
      setStoreCacheAdapter(null);
    }
  });

  await test('T2: settings/live_meta emits 0 writes on table/KOT/plain bill and bumps targeted versions on profile, customers, khata, expenses, void, and subscription', async () => {
    const origFetch = global.fetch;
    const memCache = new Map();
    setStoreCacheAdapter({
      get: async (k) => memCache.get(k) || null,
      set: async (k, v) => { memCache.set(k, v); return true; }
    });
    const storeCode = `SHOP_P2_META_${process.pid}_${Date.now()}`;
    const calls = [];
    global.fetch = async (url, opts = {}) => {
      const u = String(url);
      const method = String(opts.method || 'GET').toUpperCase();
      calls.push({ url: u, method, body: opts.body ? JSON.parse(opts.body) : null });
      if (method === 'GET' && u.includes(`/shops/${storeCode}/invoices/INV_VOID_1`)) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            updateTime: '2026-12-30T10:00:00Z',
            fields: jsonToFirestoreFields({ id: 'INV_VOID_1', status: 'PAID', amount: 200, created_at: new Date().toISOString() })
          })
        };
      }
      if (method === 'GET' && u.includes(`/shops/${storeCode}`)) {
        return { ok: true, status: 200, json: async () => ({ fields: jsonToFirestoreFields({ storeCode, ownerEmail: 'owner@p2.test', profile: { name: 'Cafe P2' } }) }) };
      }
      return { ok: true, status: 200, json: async () => ({}), text: async () => '' };
    };

    try {
      // 2a: Plain KOT sync -> 0 settings/live_meta writes
      calls.length = 0;
      await syncStoreToFirestoreREST(storeCode, { kots: [{ kot_id: 'K1', status: 'PENDING', updatedAt: Date.now() }] });
      assert.strictEqual(calls.filter(c => c.url.includes('/settings/live_meta')).length, 0, 'KOT sync must make 0 writes to settings/live_meta');

      // 2b: Plain non-void bill checkout -> 0 settings/live_meta writes
      calls.length = 0;
      await syncStoreToFirestoreREST(storeCode, {
        history: [{ id: 'INV_1', billNo: 1, status: 'PAID', amount: 100, created_at: new Date().toISOString() }]
      });
      assert.strictEqual(calls.filter(c => c.url.includes('/settings/live_meta')).length, 0, 'Normal PAID bill must make 0 writes to settings/live_meta');

      // 2b-ii (M3 + Code MEDIUM #1): Empty customers/khata/expenses arrays AND already-voided bill in history MUST NOT bump live_meta
      calls.length = 0;
      await syncStoreToFirestoreREST(storeCode, { customers: [], khata: [], expenses: [] });
      assert.strictEqual(calls.filter(c => c.url.includes('/settings/live_meta')).length, 0, 'Empty arrays must make 0 writes to settings/live_meta');

      const alreadyVoidStore = `SHOP_P2_OLDVOID_${process.pid}_${Date.now()}`;
      const oldVoidCalls = [];
      const prevFetch2 = global.fetch;
      global.fetch = async (url, opts = {}) => {
        const u = String(url);
        const method = String(opts.method || 'GET').toUpperCase();
        oldVoidCalls.push({ url: u, method });
        if (method === 'GET' && u.includes(`/shops/${alreadyVoidStore}/invoices/INV_OLD_V`)) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              fields: jsonToFirestoreFields({ id: 'INV_OLD_V', billNo: 7, status: 'VOID', amount: 50, created_at: '2026-12-28T10:00:00Z' })
            })
          };
        }
        if (method === 'GET' && u.includes(`/shops/${alreadyVoidStore}/invoices/INV_NEW_P`)) {
          return { ok: false, status: 404, json: async () => ({}) };
        }
        if (method === 'GET' && u.includes(`/shops/${alreadyVoidStore}`)) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              fields: jsonToFirestoreFields({
                storeCode: alreadyVoidStore,
                history: [{ id: 'INV_OLD_V', billNo: 7, status: 'VOID', amount: 50, created_at: '2026-12-28T10:00:00Z' }]
              })
            })
          };
        }
        return { ok: true, status: 200, json: async () => ({}), text: async () => '' };
      };
      try {
        await syncStoreToFirestoreREST(alreadyVoidStore, {
          history: [
            { id: 'INV_NEW_P', billNo: 8, status: 'PAID', amount: 80, created_at: '2026-12-30T10:00:00Z' },
            { id: 'INV_OLD_V', billNo: 7, status: 'VOID', amount: 50, created_at: '2026-12-28T10:00:00Z' }
          ]
        });
        assert.strictEqual(oldVoidCalls.filter(c => c.url.includes('/settings/live_meta')).length, 0, 'Already-voided historical bill must NOT false-bump voidVersion');
      } finally {
        global.fetch = prevFetch2;
      }

      // 2c: Profile + customers + khata + expenses -> bumps ONLY those exact version fields with zero PII
      calls.length = 0;
      await syncStoreToFirestoreREST(storeCode, {
        profile: { name: 'Cafe P2 Renamed' },
        customers: [{ id: 'c1', name: 'Asha', phone: '9999999999' }],
        khata: [{ id: 'k1', customerId: 'c1', amount: 50 }],
        expenses: [{ id: 'e1', title: 'Milk', amount: 80 }]
      });
      const metaPatch = calls.find(c => c.method === 'PATCH' && c.url.includes('/settings/live_meta'));
      assert.ok(metaPatch, 'Profile/customers/khata/expenses sync must PATCH /settings/live_meta');
      assert.ok(metaPatch.url.includes('updateMask.fieldPaths=profileVersion'), 'Must mask profileVersion');
      assert.ok(metaPatch.url.includes('updateMask.fieldPaths=customersVersion'), 'Must mask customersVersion');
      assert.ok(metaPatch.url.includes('updateMask.fieldPaths=khataVersion'), 'Must mask khataVersion');
      assert.ok(metaPatch.url.includes('updateMask.fieldPaths=expensesVersion'), 'Must mask expensesVersion');
      assert.strictEqual(metaPatch.url.includes('voidVersion'), false, 'Unchanged voidVersion must NOT be masked');
      assert.strictEqual(JSON.stringify(metaPatch.body).includes('9999999999'), false, 'settings/live_meta must contain ZERO PII');

      // 2d: voidInvoiceWithAuditInFirestore bumps settings/live_meta.voidVersion
      calls.length = 0;
      const voidRes = await voidInvoiceWithAuditInFirestore(storeCode, {
        invoiceId: 'INV_VOID_1',
        voidReason: 'Customer cancelled',
        voidedBy: 'Admin'
      });
      assert.strictEqual(voidRes.success, true, `voidInvoiceWithAuditInFirestore failed: ${JSON.stringify(voidRes)}`);
      const voidMeta = calls.find(c => c.method === 'PATCH' && c.url.includes('/settings/live_meta') && c.url.includes('voidVersion'));
      assert.ok(voidMeta, 'voidInvoiceWithAuditInFirestore must bump settings/live_meta.voidVersion');

      // 2e: persistSubscriptionToFirestore bumps settings/live_meta.subVersion
      calls.length = 0;
      await subMod.persistSubscriptionToFirestore(storeCode, {
        shopId: storeCode,
        status: 'PAUSED',
        plan: 'billnaw Pro',
        updatedAt: new Date().toISOString()
      });
      const subMeta = calls.find(c => c.method === 'PATCH' && c.url.includes('/settings/live_meta') && c.url.includes('subVersion'));
      assert.ok(subMeta, 'persistSubscriptionToFirestore must bump settings/live_meta.subVersion');
    } finally {
      global.fetch = origFetch;
      setStoreCacheAdapter(null);
    }
  });

  await test('T3: getInvoicesFromFirestoreREST uses :runQuery created_at DESC with fallback, getStoreFromFirestoreREST hydrates subcollections, and generate-statement reads subcollection invoices', async () => {
    const origFetch = global.fetch;
    const memCache = new Map();
    setStoreCacheAdapter({
      get: async (k) => memCache.get(k) || null,
      set: async (k, v) => { memCache.set(k, v); return true; }
    });
    const storeCode = `SHOP_P2_HYD_${process.pid}_${Date.now()}`;
    const calls = [];

    global.fetch = async (url, opts = {}) => {
      const u = String(url);
      const method = String(opts.method || 'GET').toUpperCase();
      calls.push({ url: u, method, body: opts.body ? JSON.parse(opts.body) : null });
      if (method === 'POST' && u.includes(`/shops/${storeCode}:runQuery`)) {
        const parsedReq = opts.body ? JSON.parse(opts.body) : {};
        const collId = parsedReq?.structuredQuery?.from?.[0]?.collectionId;
        if (collId === 'kots') {
          return {
            ok: true,
            status: 200,
            json: async () => ([
              {
                document: {
                  name: `projects/p/databases/d/documents/shops/${storeCode}/kots/KOT_SUB_1`,
                  fields: jsonToFirestoreFields({ kot_id: 'KOT_SUB_1', status: 'PENDING', updatedAt: 91000, items: [{ name: 'Cold Coffee', qty: 2 }] })
                }
              }
            ])
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ([
            {
              document: {
                name: `projects/p/databases/d/documents/shops/${storeCode}/invoices/INV_NEW_2`,
                fields: jsonToFirestoreFields({ id: 'INV_NEW_2', billNo: 2, amount: 350, created_at: '2026-12-30T12:00:00Z', status: 'PAID' })
              }
            },
            {
              document: {
                name: `projects/p/databases/d/documents/shops/${storeCode}/invoices/INV_OLD_1`,
                fields: jsonToFirestoreFields({ id: 'INV_OLD_1', billNo: 1, amount: 150, created_at: '2026-12-30T10:00:00Z', status: 'PAID' })
              }
            }
          ])
        };
      }
      if (method === 'GET' && u.includes(`/shops/${storeCode}/tables`)) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            documents: [
              {
                name: `projects/p/databases/d/documents/shops/${storeCode}/tables/5`,
                fields: jsonToFirestoreFields({
                  id: '5',
                  status: 'occupied',
                  occupied: true,
                  updatedAt: 90000,
                  items: [{ id: 1, name: 'Cold Coffee', qty: 2, price: 140 }]
                })
              }
            ]
          })
        };
      }
      if (method === 'GET' && u.includes(`/shops/${storeCode}/kots`)) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            documents: [
              {
                name: `projects/p/databases/d/documents/shops/${storeCode}/kots/KOT_SUB_1`,
                fields: jsonToFirestoreFields({ kot_id: 'KOT_SUB_1', status: 'PENDING', updatedAt: 91000, items: [{ name: 'Cold Coffee', qty: 2 }] })
              }
            ]
          })
        };
      }
      if (method === 'GET' && u.includes(`/shops/${storeCode}`)) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            fields: jsonToFirestoreFields({
              storeCode,
              ownerEmail: 'owner@p2.test',
              profile: { name: 'Hydration Cafe' },
              tables: { '5': { id: '5', status: 'empty', updatedAt: 1000, items: [] } },
              kots: [],
              history: []
            })
          })
        };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    };

    try {
      // 3a: getInvoicesFromFirestoreREST uses :runQuery orderBy created_at DESCENDING & emits rq: cursor when page full
      const invRes = await getInvoicesFromFirestoreREST(storeCode, { pageSize: 2 });
      assert.strictEqual(invRes.success, true);
      assert.strictEqual(invRes.invoices.length, 2);
      assert.strictEqual(invRes.invoices[0].id, 'INV_NEW_2');
      assert.strictEqual(invRes.nextPageToken, 'rq:2026-12-30T10:00:00Z', 'Full :runQuery page must return rq: continuation token');
      const rqCall = calls.find(c => c.method === 'POST' && c.url.includes(':runQuery'));
      assert.ok(rqCall, 'getInvoicesFromFirestoreREST must use POST :runQuery when pageToken is absent');
      assert.strictEqual(rqCall.body?.structuredQuery?.orderBy?.[0]?.field?.fieldPath, 'created_at');
      assert.strictEqual(rqCall.body?.structuredQuery?.orderBy?.[0]?.direction, 'DESCENDING');

      // 3a-ii (Code HIGH #3): Empty :runQuery result (legacy bills missing created_at) falls back to GET /invoices
      const legInvStore = `SHOP_P2_LEGINV_${process.pid}_${Date.now()}`;
      const prevFetch3 = global.fetch;
      global.fetch = async (url, opts = {}) => {
        const u = String(url);
        const method = String(opts.method || 'GET').toUpperCase();
        if (method === 'POST' && u.includes(':runQuery')) {
          return { ok: true, status: 200, json: async () => ([{ readTime: '2026-12-30T12:00:00Z' }]) };
        }
        if (method === 'GET' && u.includes(`/shops/${legInvStore}/invoices`)) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              documents: [{
                name: `projects/p/databases/d/documents/shops/${legInvStore}/invoices/LEG_1`,
                fields: jsonToFirestoreFields({ id: 'LEG_1', billNo: 1, amount: 90, date: '2026-12-20' })
              }]
            })
          };
        }
        return { ok: true, status: 200, json: async () => ({}) };
      };
      try {
        const legRes = await getInvoicesFromFirestoreREST(legInvStore, { pageSize: 20 });
        assert.strictEqual(legRes.success, true);
        assert.strictEqual(legRes.invoices.length, 1, 'Empty :runQuery must fall back to GET /invoices for legacy bills lacking created_at');
        assert.strictEqual(legRes.invoices[0].id, 'LEG_1');
      } finally {
        global.fetch = prevFetch3;
      }

      // 3b: getStoreFromFirestoreREST hydrates fresher /tables, empty root /kots, empty root /invoices, and overlays VOID on hydrateInvoices=true
      calls.length = 0;
      const storeRes = await getStoreFromFirestoreREST(storeCode, { forceRefresh: true });
      assert.strictEqual(storeRes.success, true);
      assert.strictEqual(storeRes.tables['5']?.status, 'occupied', 'Fresher /tables/5 subdoc must hydrate over stale root table 5');
      assert.strictEqual(storeRes.tables['5']?.items?.[0]?.name, 'Cold Coffee');
      assert.strictEqual(storeRes.kots.length, 1, 'Empty root kots must hydrate from /kots subcollection');
      assert.strictEqual(storeRes.kots[0].kot_id, 'KOT_SUB_1');
      assert.strictEqual(storeRes.history.length, 2, 'Empty root history must hydrate from /invoices subcollection');
      assert.strictEqual(storeRes.history[0].id, 'INV_NEW_2');

      // 3b-ii (Code HIGH #5): hydrateInvoices=true overlays VOID from /invoices OVER stale PAID in root history
      const voidHydStore = `SHOP_P2_VOIDHYD_${process.pid}_${Date.now()}`;
      global.fetch = async (url, opts = {}) => {
        const u = String(url);
        const method = String(opts.method || 'GET').toUpperCase();
        if (method === 'POST' && u.includes(':runQuery')) {
          return {
            ok: true,
            status: 200,
            json: async () => ([{
              document: {
                name: `projects/p/databases/d/documents/shops/${voidHydStore}/invoices/INV_V99`,
                fields: jsonToFirestoreFields({ id: 'INV_V99', billNo: 99, status: 'VOID', amount: 250, created_at: '2026-12-30T11:00:00Z' })
              }
            }])
          };
        }
        if (method === 'GET' && u.includes(`/shops/${voidHydStore}/tables`)) {
          return { ok: true, status: 200, json: async () => ({ documents: [] }) };
        }
        if (method === 'GET' && u.includes(`/shops/${voidHydStore}`)) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              fields: jsonToFirestoreFields({
                storeCode: voidHydStore,
                history: [{ id: 'INV_V99', billNo: 99, status: 'PAID', amount: 250, created_at: '2026-12-30T11:00:00Z' }]
              })
            })
          };
        }
        return { ok: true, status: 200, json: async () => ({}) };
      };
      try {
        const vhRes = await getStoreFromFirestoreREST(voidHydStore, { forceRefresh: true, hydrateInvoices: true });
        assert.strictEqual(vhRes.history[0]?.status, 'VOID', 'hydrateInvoices=true must overlay authoritative VOID over stale root PAID');
      } finally {
        global.fetch = prevFetch3;
      }

      // 3c: generate-statement in both server.js & netlify/functions/api.js pulls getInvoicesFromFirestoreREST & excludes voidedIds across all sources
      const serverSrc = read('server.js');
      const apiSrc = read('netlify/functions/api.js');
      const srvStmt = extractBlock(serverSrc, "app.post('/api/reports/generate-statement'", 'const safeFormat = fmt;');
      const netStmt = extractBlock(apiSrc, "if (event.httpMethod === 'POST' && cleanPath === '/reports/generate-statement')", 'const csvEscape =');
      assert.ok(srvStmt.includes('getInvoicesFromFirestoreREST(') && srvStmt.includes('voidedIds'), 'server.js generate-statement must hydrate & block voidedIds across sources');
      assert.ok(netStmt.includes('getInvoicesFromFirestoreREST(') && netStmt.includes('voidedStmtIds'), 'netlify/functions/api.js generate-statement must hydrate & block voidedStmtIds across sources');
    } finally {
      global.fetch = origFetch;
      setStoreCacheAdapter(null);
    }
  });

  await test('T4: Strict table-only fast path performs 0 root ops, enforces LWW & canSettleBills RBAC, fails closed 503 on Cloud Run 429, and supports rollback flag', async () => {
    const origFetch = global.fetch;
    const memCache = new Map();
    setStoreCacheAdapter({
      get: async (k) => memCache.get(k) || null,
      set: async (k, v) => { memCache.set(k, v); return true; }
    });
    const storeCode = `SHOP_P2_FAST_${process.pid}_${Date.now()}`;
    const calls = [];
    let subdocT3 = {
      id: '3',
      status: 'occupied',
      occupied: true,
      tableSessionId: 'TS_3_LIVE',
      updatedAt: 50000,
      kotPrintedMap: { '1': 1, Tea: 1 },
      items: [{ id: '1', name: 'Tea', qty: 1, price: 20, qtyKotPrinted: 1 }]
    };

    global.fetch = async (url, opts = {}) => {
      const u = String(url);
      const method = String(opts.method || 'GET').toUpperCase();
      calls.push({ url: u, method, body: opts.body ? JSON.parse(opts.body) : null });
      if (u.includes(`/shops/${storeCode}/tables/3`)) {
        if (method === 'GET') {
          return { ok: true, status: 200, json: async () => ({ fields: jsonToFirestoreFields(subdocT3) }) };
        }
        if (method === 'PATCH') {
          return { ok: true, status: 200, json: async () => ({}), text: async () => '' };
        }
      }
      return { ok: true, status: 200, json: async () => ({ fields: {} }), text: async () => '' };
    };

    try {
      // 4a: Pure single-table update with bare ownerEmail -> 0 root GET, 0 root PATCH, 0 auth_secrets, 1 GET /tables/3 + 1 PATCH /tables/3
      const res = await syncStoreToFirestoreREST(storeCode, {
        ownerEmail: 'owner@p2.test',
        tables: {
          '3': {
            id: '3',
            status: 'occupied',
            occupied: true,
            tableSessionId: 'TS_3_LIVE',
            updatedAt: 55000,
            items: [{ id: '1', name: 'Tea', qty: 2, price: 20 }]
          }
        }
      });
      assert.strictEqual(res.success, true);
      assert.strictEqual(res.fastPath, 'tables_subcollection');
      const rootCalls = calls.filter(c => c.url.includes(`/shops/${storeCode}`) && !c.url.includes('/tables/'));
      assert.strictEqual(rootCalls.length, 0, `Table-only fast path must make 0 root/sub-meta calls, got: ${JSON.stringify(rootCalls.map(c => c.method + ' ' + c.url))}`);
      assert.strictEqual(calls.filter(c => c.method === 'GET' && c.url.includes('/tables/3')).length, 1);
      assert.strictEqual(calls.filter(c => c.method === 'PATCH' && c.url.includes('/tables/3')).length, 1);

      // 4b: Floor Server (canSettleBills: false) cannot clear occupied table on fast path!
      calls.length = 0;
      await syncStoreToFirestoreREST(
        storeCode,
        { tables: { '3': { id: '3', status: 'empty', occupied: false, items: [], clearedAt: 60000, updatedAt: 60000 } } },
        { canSettleBills: false }
      );
      const patchAfterBlockedClear = calls.find(c => c.method === 'PATCH' && c.url.includes('/tables/3'));
      assert.ok(patchAfterBlockedClear, 'Expected /tables/3 PATCH');
      assert.strictEqual(patchAfterBlockedClear.body?.fields?.status?.stringValue, 'occupied', 'canSettleBills:false must preserve occupied table on fast path');

      // 4b-ii (H1 + M1): Primitive table value must NOT enter fast path; far-future 2099 updatedAt must be clamped!
      calls.length = 0;
      const farFutureRes = await syncStoreToFirestoreREST(storeCode, {
        tables: {
          '3': { id: '3', status: 'occupied', occupied: true, tableSessionId: 'TS_3_LIVE', updatedAt: '2099-01-01T00:00:00Z', items: [{ id: '1', name: 'Tea', qty: 2, price: 20, qtyKotPrinted: 1 }] }
        }
      });
      assert.strictEqual(farFutureRes.success, true);
      const clampedPatch = calls.find(c => c.method === 'PATCH' && c.url.includes('/tables/3'));
      assert.ok(clampedPatch, 'Expected clamped /tables/3 PATCH');
      assert.strictEqual(String(clampedPatch.body?.fields?.updatedAt?.stringValue || '').startsWith('2099'), false, 'Far-future 2099 updatedAt MUST be clamped to server time');

      // 4b-iii (H2 + Code HIGH #2): Transient GET /tables/3 error MUST fail closed 503 EVEN when warm cache holds another table ('1')
      memCache.set(storeCode, { storeCode, tables: { '1': { id: '1', status: 'empty', items: [] } }, updatedAt: new Date().toISOString() });
      const prevFetch4 = global.fetch;
      global.fetch = async (url, opts = {}) => {
        if (String(opts.method || 'GET').toUpperCase() === 'GET' && String(url).includes('/tables/3')) {
          return { ok: false, status: 503, text: async () => 'UNAVAILABLE' };
        }
        return { ok: true, status: 200, json: async () => ({}), text: async () => '' };
      };
      try {
        const failGetRes = await syncStoreToFirestoreREST(
          storeCode,
          { tables: { '3': { id: '3', status: 'empty', items: [], updatedAt: 80000 } } },
          { canSettleBills: false }
        );
        assert.strictEqual(failGetRes.success, false, 'Transient GET /tables/3 503 must fail closed even if warm cache has table 1');
        assert.strictEqual(failGetRes.status, 503);
      } finally {
        global.fetch = prevFetch4;
      }

      // 4b-iv (H3): upsertTenantSessionDoc ALWAYS forces server-authoritative lastActiveAt (ignores client far-future / backdated timestamps)
      let patchedSessionDoc = null;
      global.fetch = async (url, opts = {}) => {
        if (String(opts.method || 'GET').toUpperCase() === 'PATCH' && String(url).includes('/sessions/')) {
          patchedSessionDoc = JSON.parse(opts.body);
        }
        return { ok: true, status: 200, json: async () => ({}), text: async () => '' };
      };
      try {
        await syncMod.upsertTenantSessionDoc(storeCode, { sessionId: 'sess_spoof_1', staffId: '2', lastActiveAt: '2099-12-31T00:00:00Z' });
        const stampedLastActive = patchedSessionDoc?.fields?.lastActiveAt?.stringValue || '';
        assert.ok(stampedLastActive && !stampedLastActive.startsWith('2099'), `upsertTenantSessionDoc must override forged 2099 lastActiveAt, got ${stampedLastActive}`);
      } finally {
        global.fetch = prevFetch4;
      }

      // 4c: Cloud Run HTTP 429 on /tables/3 without durable adapter -> fail closed 503
      const prevK = process.env.K_SERVICE;
      const prevNet = process.env.NETLIFY;
      setStoreCacheAdapter(null);
      process.env.K_SERVICE = 'billnaw-pos-api';
      delete process.env.NETLIFY;
      global.fetch = async (url, opts = {}) => {
        if (String(opts.method || 'GET').toUpperCase() === 'PATCH') {
          return { ok: false, status: 429, text: async () => 'RESOURCE_EXHAUSTED' };
        }
        return { ok: true, status: 200, json: async () => ({ fields: jsonToFirestoreFields(subdocT3) }) };
      };
      try {
        const res429 = await syncStoreToFirestoreREST(storeCode, {
          tables: { '3': { id: '3', status: 'occupied', updatedAt: 70000, items: [{ id: '1', name: 'Tea', qty: 3, price: 20 }] } }
        });
        assert.strictEqual(res429.success, false);
        assert.strictEqual(res429.status, 503, 'Fast path 429 on ephemeral Cloud Run MUST fail closed with 503');
        assert.strictEqual(res429.quotaExceeded, true);
      } finally {
        if (prevK === undefined) delete process.env.K_SERVICE; else process.env.K_SERVICE = prevK;
        if (prevNet !== undefined) process.env.NETLIFY = prevNet;
      }

      // 4d: Emergency rollback env flags BILLNAW_DISABLE_TABLE_FAST_PATH=true + BILLNAW_KEEP_ROOT_DUPLICATION=true restore root dot-mask path
      const prevFlag = process.env.BILLNAW_DISABLE_TABLE_FAST_PATH;
      const prevKeep = process.env.BILLNAW_KEEP_ROOT_DUPLICATION;
      process.env.BILLNAW_DISABLE_TABLE_FAST_PATH = 'true';
      process.env.BILLNAW_KEEP_ROOT_DUPLICATION = 'true';
      calls.length = 0;
      global.fetch = async (url, opts = {}) => {
        const u = String(url);
        const method = String(opts.method || 'GET').toUpperCase();
        calls.push({ url: u, method });
        if (method === 'GET') return { ok: true, status: 200, json: async () => ({ fields: jsonToFirestoreFields({ storeCode, tables: { '3': subdocT3 } }) }) };
        return { ok: true, status: 200, json: async () => ({}), text: async () => '' };
      };
      try {
        const rbRes = await syncStoreToFirestoreREST(storeCode, {
          tables: { '3': { id: '3', status: 'occupied', updatedAt: 75000, items: [{ id: '1', name: 'Tea', qty: 4, price: 20 }] } }
        });
        assert.strictEqual(rbRes.success, true);
        assert.ok(calls.some(c => c.method === 'PATCH' && c.url.includes(`/shops/${storeCode}?`)), 'Rollback flag must re-enable root PATCH');
      } finally {
        if (prevFlag === undefined) delete process.env.BILLNAW_DISABLE_TABLE_FAST_PATH; else process.env.BILLNAW_DISABLE_TABLE_FAST_PATH = prevFlag;
        if (prevKeep === undefined) delete process.env.BILLNAW_KEEP_ROOT_DUPLICATION; else process.env.BILLNAW_KEEP_ROOT_DUPLICATION = prevKeep;
      }
    } finally {
      global.fetch = origFetch;
      setStoreCacheAdapter(null);
    }
  });

  await test('T5: Client subscribeKotsCloudListener, subscribeLiveMetaListener, and 24h-bounded subscribeSessionsCloudListener', () => {
    const coreJs = read('js/core.js');

    // 5a: subscribeKotsCloudListener bounds to orderBy('updatedAt','desc'), limit(50) and chimes ONLY on new PENDING KOT after baseline
    const kotsBlock = extractBlock(coreJs, 'function subscribeKotsCloudListener(', 'window.subscribeKotsCloudListener = subscribeKotsCloudListener;');
    const mergeKotsBlock = extractBlock(coreJs, 'function _mergeActiveKotsList(', 'function getStoreCollectionName(');
    const kotsQueryArgs = [];
    let kotsCb = null;
    let chimes = 0;
    let uiUpdates = 0;
    const lsK = new Map();
    const sbK = {
      console, Date, Number, String, Boolean, Array, Object, Set, Map, JSON,
      CustomEvent: function(t, o) { this.type = t; this.detail = o?.detail; },
      window: {},
      localStorage: { getItem: (k) => lsK.get(k) ?? null, setItem: (k, v) => lsK.set(k, String(v)) },
      firestoreDB: {},
      firestoreCollection: () => ({}),
      firestoreQuery: (col, ...c) => { kotsQueryArgs.push(...c); return { col, c }; },
      firestoreOrderBy: (f, d) => ({ kind: 'orderBy', f, d }),
      firestoreLimit: (n) => ({ kind: 'limit', n }),
      firestoreOnSnapshot: (_t, cb) => { kotsCb = cb; return () => {}; },
      _isFirebaseAuthReadyForListeners: () => true,
      getStoreSubcollectionRef: () => ({ _col: 'kots' }),
      playKdsAudioChime: () => { chimes++; },
      scheduleUIUpdate: () => { uiUpdates++; },
      setCloudSyncStatus: () => {},
      dispatchEvent: () => {},
      lastCloudSyncTime: 0,
      firestoreKotsUnsubscribe: null
    };
    sbK.window = sbK;
    vm.createContext(sbK);
    vm.runInContext(mergeKotsBlock + '\n' + kotsBlock, sbK);
    sbK.subscribeKotsCloudListener('SHOP_KOT_P2');
    assert.ok(kotsQueryArgs.some(c => c.kind === 'orderBy' && c.f === 'updatedAt' && c.d === 'desc'), 'subscribeKotsCloudListener must orderBy updatedAt desc');
    assert.ok(kotsQueryArgs.some(c => c.kind === 'limit' && c.n === 50), 'subscribeKotsCloudListener must limit(50)');
    // First snapshot on cold empty localStorage -> hydrates silently without chime blast
    kotsCb({ forEach: (fn) => fn({ id: 'K1', data: () => ({ kot_id: 'K1', status: 'PENDING', updatedAt: 1000 }) }) });
    assert.strictEqual(chimes, 0, 'Initial cold KOT snapshot must not blast chimes for historical KOTs');
    // Second snapshot with brand-new PENDING KOT -> chimes once!
    kotsCb({
      forEach: (fn) => {
        fn({ id: 'K1', data: () => ({ kot_id: 'K1', status: 'PENDING', updatedAt: 1000 }) });
        fn({ id: 'K2', data: () => ({ kot_id: 'K2', status: 'PENDING', updatedAt: 2000 }) });
      }
    });
    assert.strictEqual(chimes, 1, 'Newly arriving PENDING KOT must trigger playKdsAudioChime()');
    assert.ok(uiUpdates >= 1, 'KOT update must schedule UI refresh');

    // 5b: subscribeLiveMetaListener handles !snap.exists() -> first creation (H4.1), ignores customersVersion on Floor Server, and passes hydrateInvoices on voidVersion
    const metaBlock = extractBlock(coreJs, 'function subscribeLiveMetaListener(', 'window.subscribeLiveMetaListener = subscribeLiveMetaListener;');
    let metaCb = null;
    let pullCalls = [];
    const sbM = {
      console, Date, Number, String, Boolean, Array, Object,
      setTimeout: (fn) => { fn(); return 1; },
      clearTimeout: () => {},
      window: {},
      localStorage: { getItem: () => null },
      isTerminalLocked: false,
      currentStaff: { id: '2', role: 'Floor Server' },
      isMasterTerminal: () => false,
      normalizeRole: (r) => r,
      getActiveStoreIdentifier: () => 'SHOP_META_P2',
      getStoreCollectionName: () => 'shops',
      _isFirebaseAuthReadyForListeners: () => true,
      firestoreDB: {},
      firestoreDoc: () => ({ _doc: 'live_meta' }),
      firestoreOnSnapshot: (_r, cb) => { metaCb = cb; return () => {}; },
      runBackgroundHealthCheck: (silent, opts) => { pullCalls.push({ silent, opts }); },
      firestoreLiveMetaUnsubscribe: null,
      _lastSeenLiveMetaVersions: {},
      _liveMetaSyncTimer: null,
      _pendingLiveMetaRefreshOpts: null,
      _isBgSyncRunning: false
    };
    sbM.window = sbM;
    vm.createContext(sbM);
    vm.runInContext(metaBlock, sbM);
    sbM.subscribeLiveMetaListener('SHOP_META_P2');
    // Doc does not exist yet on boot -> records zero baseline, 0 pulls
    metaCb({ exists: () => false });
    assert.strictEqual(pullCalls.length, 0, 'Missing live_meta on boot must record zero baseline with 0 pulls');
    // First-ever creation with subVersion > 0 (e.g. REVOKED/PAUSED) MUST trigger pull immediately!
    metaCb({ exists: () => true, data: () => ({ profileVersion: 0, subVersion: 100, customersVersion: 10 }) });
    assert.strictEqual(pullCalls.length, 1, 'First creation of settings/live_meta with subVersion > 0 MUST trigger pull (no first-mutation blind spot)');
    // Floor Server ignores customersVersion bump
    metaCb({ exists: () => true, data: () => ({ profileVersion: 0, subVersion: 100, customersVersion: 20 }) });
    assert.strictEqual(pullCalls.length, 1, 'Floor Server must ignore customersVersion bumps');
    // Switch to Admin -> previously ignored customersVersion + voidVersion bump now triggers pull with hydrateInvoices:true!
    sbM.currentStaff = { id: '1', role: 'Admin' };
    metaCb({ exists: () => true, data: () => ({ profileVersion: 0, subVersion: 100, customersVersion: 20, voidVersion: 500 }) });
    assert.strictEqual(pullCalls.length, 2, 'Admin unlock must detect previously unseen voidVersion/customersVersion bump');
    assert.strictEqual(pullCalls[1].opts?.preferRest, true, 'live_meta pull must prefer Cloud Run cached REST endpoint');
    assert.strictEqual(pullCalls[1].opts?.hydrateInvoices, true, 'voidVersion bump must request hydrateInvoices=true');

    // 5c: subscribeSessionsCloudListener bounds with orderBy('lastActiveAt','desc') + limit(30) (no 24h cutoff blind spot)
    const sessBlock = extractBlock(coreJs, 'function subscribeSessionsCloudListener(', 'window.subscribeSessionsCloudListener = subscribeSessionsCloudListener;');
    const sessQueryArgs = [];
    const sbS = {
      console, Date, Number, String, Boolean, Array, Object,
      window: {},
      localStorage: { getItem: () => null, setItem: () => {} },
      firestoreDB: {},
      firestoreCollection: () => ({}),
      firestoreQuery: (col, ...c) => { sessQueryArgs.push(...c); return { col, c }; },
      firestoreWhere: (f, op, v) => ({ kind: 'where', f, op, v }),
      firestoreOrderBy: (f, d) => ({ kind: 'orderBy', f, d }),
      firestoreLimit: (n) => ({ kind: 'limit', n }),
      firestoreOnSnapshot: () => () => {},
      _isFirebaseAuthReadyForListeners: () => true,
      getStoreSubcollectionRef: () => ({ _col: 'sessions' }),
      firestoreSessionsUnsubscribe: null
    };
    sbS.window = sbS;
    vm.createContext(sbS);
    vm.runInContext(sessBlock, sbS);
    sbS.subscribeSessionsCloudListener('SHOP_SESS_P2');
    assert.ok(sessQueryArgs.some(c => c.kind === 'orderBy' && c.f === 'lastActiveAt' && c.d === 'desc'), 'Sessions listener must orderBy lastActiveAt desc');
    assert.ok(sessQueryArgs.some(c => c.kind === 'limit' && c.n === 30), 'Sessions listener must cap at limit(30)');
    assert.strictEqual(sessQueryArgs.some(c => c.kind === 'where'), false, 'Sessions listener must not apply a 24h where cutoff that hides >24h remote locks');

    // 5d (H4.3): firestore.rules & database/firestore.rules lock settings/live_meta write: false AND exclude live_meta from wildcard settings/{settingId} (Firestore ORs overlapping match blocks!)
    const rules1 = read('firestore.rules');
    const rules2 = read('database/firestore.rules');
    assert.strictEqual(rules1, rules2, 'firestore.rules and database/firestore.rules must stay byte-identical');
    assert.strictEqual((rules1.match(/match \/settings\/live_meta \{ allow read: if isTenantStaff\([^)]+\); allow write: if false; \}/g) || []).length, 3, 'settings/live_meta must block client writes across cafes, shops, and clients');
    assert.strictEqual((rules1.match(/match \/settings\/\{settingId\} \{ allow read: if isTenantStaff\([^)]+\); allow write: if settingId != 'live_meta' && isTenantAdmin\([^)]+\); \}/g) || []).length, 3, 'Wildcard settings/{settingId} must exclude live_meta to prevent OR-bypass');
  });

  await test('T6: Unlocked Master/Cashier/KDS/Floor Server drop heavy root listener, lock/detach cleans up kots & live_meta, and force flag restores root fallback', () => {
    const coreJs = read('js/core.js');
    const attachBlock = extractBlock(coreJs, 'function attachFirestoreListener(', 'window.attachFirestoreListener = attachFirestoreListener;');
    const detachBlock = extractBlock(coreJs, 'function detachFirestoreListener(', 'window.detachFirestoreListener = detachFirestoreListener;');

    const rootListened = [];
    let kotsUnsubCalled = 0;
    let metaUnsubCalled = 0;
    const sb = {
      console, Date, Number, String, Boolean, Array, Object,
      window: {},
      localStorage: { getItem: (k) => (k === 'billnaw_is_master' ? 'true' : null), setItem: () => {} },
      isTerminalLocked: false,
      currentStaff: { id: '1', role: 'Admin' },
      isMasterTerminal: () => true,
      normalizeRole: (r) => r,
      getActiveStoreIdentifier: () => 'SHOP_NO_ROOT',
      _isFirebaseAuthReadyForListeners: () => true,
      canAccessStoreData: () => true,
      getStoreDocRef: () => ({ _kind: 'rootDoc' }),
      firestoreDB: {},
      firestoreDoc: () => ({}),
      firestoreCollection: () => ({}),
      firestoreOnSnapshot: (ref) => { rootListened.push(ref); return () => {}; },
      subscribeDevicesCloudListener: () => { sb.firestoreDevicesUnsubscribe = () => {}; },
      subscribeSessionsCloudListener: () => { sb.firestoreSessionsUnsubscribe = () => {}; },
      subscribeStaffCloudListener: () => { sb.firestoreStaffUnsubscribe = () => {}; },
      subscribeTablesCloudListener: () => { sb.firestoreTablesUnsubscribe = () => {}; },
      subscribeMenuMetaCloudListener: () => { sb.firestoreMenuMetaUnsubscribe = () => {}; },
      subscribeInventoryStockListener: () => { sb.firestoreInventoryStockUnsubscribe = () => {}; },
      subscribeInvoicesCloudListener: () => { sb.firestoreInvoicesUnsubscribe = () => {}; },
      subscribeKotsCloudListener: () => { sb.firestoreKotsUnsubscribe = () => { kotsUnsubCalled++; }; },
      subscribeLiveMetaListener: () => { sb.firestoreLiveMetaUnsubscribe = () => { metaUnsubCalled++; }; },
      setCloudSyncStatus: () => {},
      lastSubscribedStoreCode: null,
      lastSubscribedWasBillingRole: null,
      lastSubscribedWasRootDoc: null,
      lastSubscribedWasLocked: null,
      firestoreUnsubscribe: null,
      firestoreDevicesUnsubscribe: null,
      firestoreSessionsUnsubscribe: null,
      firestoreStaffUnsubscribe: null,
      firestoreTablesUnsubscribe: null,
      firestoreMenuMetaUnsubscribe: null,
      firestoreInventoryStockUnsubscribe: null,
      firestoreInvoicesUnsubscribe: null,
      firestoreKotsUnsubscribe: null,
      firestoreLiveMetaUnsubscribe: null
    };
    sb.window = sb;
    vm.createContext(sb);
    vm.runInContext(attachBlock + '\n' + detachBlock, sb);

    // 6a: Unlocked Master/Admin -> 0 root listener, YES kots/live_meta/tables/invoices
    sb.attachFirestoreListener('SHOP_NO_ROOT');
    assert.strictEqual(rootListened.length, 0, 'Unlocked Master/Admin must NOT attach heavy 121 KiB root listener in Phase 2');
    assert.ok(sb.firestoreKotsUnsubscribe && sb.firestoreLiveMetaUnsubscribe && sb.firestoreTablesUnsubscribe && sb.firestoreInvoicesUnsubscribe, 'Master/Admin must attach decoupled subcollection listeners');

    // 6b: KDS station -> 0 root listener, YES kots/live_meta, NO tables/invoices
    sb.detachFirestoreListener();
    assert.strictEqual(kotsUnsubCalled, 1, 'detachFirestoreListener must clean up firestoreKotsUnsubscribe');
    assert.strictEqual(metaUnsubCalled, 1, 'detachFirestoreListener must clean up firestoreLiveMetaUnsubscribe');
    sb.isMasterTerminal = () => false;
    sb.localStorage.getItem = (k) => (k === 'billnaw_station_profile' ? 'KDS' : null);
    sb.currentStaff = { id: '3', role: 'Kitchen Chef' };
    sb.attachFirestoreListener('SHOP_NO_ROOT');
    assert.strictEqual(rootListened.length, 0, 'KDS must NOT attach heavy root listener in Phase 2');
    assert.ok(sb.firestoreKotsUnsubscribe && sb.firestoreLiveMetaUnsubscribe, 'KDS must attach kots & live_meta listeners');
    assert.strictEqual(sb.firestoreInvoicesUnsubscribe, null, 'KDS must NOT attach invoices listener');

    // 6c: Locking terminal detaches kots & live_meta too
    sb.isTerminalLocked = true;
    sb.attachFirestoreListener('SHOP_NO_ROOT');
    assert.strictEqual(sb.firestoreKotsUnsubscribe, null, 'Locked terminal must detach kots listener');
    assert.strictEqual(sb.firestoreLiveMetaUnsubscribe, null, 'Locked terminal must detach live_meta listener');

    // 6d: Emergency rollback window.__BILLNAW_FORCE_ROOT_LISTENER__ = true still restores root listener
    sb.isTerminalLocked = false;
    sb.__BILLNAW_FORCE_ROOT_LISTENER__ = true;
    sb.attachFirestoreListener('SHOP_NO_ROOT');
    assert.strictEqual(rootListened.length, 1, 'Emergency __BILLNAW_FORCE_ROOT_LISTENER__ flag must restore root fallback');
  });

  console.log(`\nSUMMARY: ${passed} passed, ${failed} failed\n`);
  if (failed > 0) process.exit(1);
})();
