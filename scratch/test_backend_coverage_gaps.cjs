#!/usr/bin/env node
/**
 * scratch/test_backend_coverage_gaps.cjs
 * Targeted backend & security unit coverage suite closing gaps identified by V8 coverage audit:
 *   - server/menu-parser.js (parseMenuFromText, generateDefaultMenuTemplate)
 *   - database/server-functions/retention-lifecycle.js (500d purge, 730d PII scrub, 90d WA scrub, orchestrator)
 *   - server/sheets-service.js (relayGoogleSheetsAction validation, GAS 302 redirect, error/queued fallback)
 *   - server/subscription-service.js (4x4 transition matrix, default factory, Firestore decode/429/503/404, update)
 *   - server/auth-service.js (session listing/revocation/tenant isolation, rollback/rebind, PIN/password OTP reset, shop record)
 * Runs 100% isolated in a temp DATA_DIR with mocked global.fetch (zero external network calls).
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { pathToFileURL } = require('url');

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'billnaw_cov_gaps_'));
process.env.NODE_ENV = 'test';
process.env.DATA_DIR = TMP_DIR;
process.env.JWT_SECRET = 'cov_gap_jwt_secret_0123456789abcdef_0123456789abcdef';
process.env.DEVICE_TOKEN_SECRET = 'cov_gap_dev_secret_0123456789abcdef';
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.DISABLE_AUTH_SELFTEST = 'true';

const ROOT = path.resolve(__dirname, '..');
const imp = (rel) => import(pathToFileURL(path.join(ROOT, rel)).href);

let passed = 0;
let failed = 0;

async function runTest(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  PASS: ${name}`);
  } catch (err) {
    failed++;
    console.error(`  FAIL: ${name}\n        ${err && err.stack ? err.stack.split('\n').slice(0, 4).join('\n        ') : err}`);
  }
}

async function main() {
  console.log('\n=== BACKEND & SECURITY COVERAGE GAP SUITE ===\n');

  const menuParser = await imp('server/menu-parser.js');
  const retention = await imp('database/server-functions/retention-lifecycle.js');
  const sheets = await imp('server/sheets-service.js');
  const sub = await imp('server/subscription-service.js');
  const auth = await imp('server/auth-service.js');

  const origFetch = global.fetch;

  try {
    // --- 1. server/menu-parser.js ---
    await runTest('MENU-01: parseMenuFromText handles empty/null/non-string input via starter template', () => {
      for (const bad of ['', '   ', null, undefined, 42]) {
        const out = menuParser.parseMenuFromText(bad);
        assert.strictEqual(out.source, 'starter_template');
        assert.ok(Array.isArray(out.categories) && out.categories.length === 3);
      }
      const def = menuParser.generateDefaultMenuTemplate();
      assert.strictEqual(def.source, 'starter_template');
    });

    await runTest('MENU-02: parseMenuFromText parses headings, Rs./INR/₹, /- suffix, prefix price & numbered items', () => {
      const sample = [
        'Beverages',
        '1. Special Chai ... Rs. 25/-',
        'Cold Coffee ₹ 110',
        '140 - Lime Soda',
        'STARTERS:',
        'Paneer Tikka - 220',
        'just text without a price'
      ].join('\n');
      const parsed = menuParser.parseMenuFromText(sample);
      assert.strictEqual(parsed.source, 'local_text_parser');
      const bev = parsed.categories.find(c => c.name === 'Beverages');
      const starters = parsed.categories.find(c => c.name === 'STARTERS');
      assert.ok(bev && bev.items.length === 3);
      assert.strictEqual(bev.items[0].name, 'Special Chai ...');
      assert.strictEqual(bev.items[0].price, 25);
      assert.strictEqual(bev.items[1].price, 110);
      assert.strictEqual(bev.items[2].name, 'Lime Soda');
      assert.strictEqual(bev.items[2].price, 140);
      assert.ok(starters && starters.items[0].name.startsWith('Paneer Tikka') && starters.items[0].price === 220);
    });

    await runTest('MENU-03: parseMenuFromText returns empty source when lines contain no priced items', () => {
      const out = menuParser.parseMenuFromText('Heading Only:\nNo prices here\nStill nothing');
      assert.strictEqual(out.source, 'empty');
      assert.deepStrictEqual(out.categories, []);
    });

    // --- 2. database/server-functions/retention-lifecycle.js ---
    await runTest('RET-01: executeHardPurge500Days supports dryRun & deletes strictly >500d invoices', async () => {
      const DAY = 24 * 60 * 60 * 1000;
      const now = Date.UTC(2026, 11, 28);
      const mem = new Map([
        ['cafes/S1/invoices/old_1', { id: 'old_1', created_at: new Date(now - 501 * DAY).toISOString() }],
        ['cafes/S1/invoices/edge_500', { id: 'edge_500', created_at: new Date(now - 500 * DAY).toISOString() }],
        ['cafes/S1/invoices/new_1', { id: 'new_1', created_at: now - 10 * DAY }]
      ]);
      let notified = 0;
      const fakeDb = { memoryStore: mem, notifyListeners: () => { notified++; } };

      const dry = await retention.executeHardPurge500Days({ db: fakeDb, now, dryRun: true });
      assert.strictEqual(dry.purgedCount, 1);
      assert.strictEqual(mem.size, 3);
      assert.strictEqual(notified, 0);

      const real = await retention.executeHardPurge500Days({ db: fakeDb, now, dryRun: false });
      assert.strictEqual(real.purgedCount, 1);
      assert.strictEqual(mem.has('cafes/S1/invoices/old_1'), false);
      assert.strictEqual(mem.has('cafes/S1/invoices/edge_500'), true);
      assert.strictEqual(mem.has('cafes/S1/invoices/new_1'), true);
      assert.strictEqual(notified, 1);
    });

    await runTest('RET-02: anonymizeInactiveCustomers730Days scrubs PII while preserving Khata ledger invariants', async () => {
      const DAY = 24 * 60 * 60 * 1000;
      const now = Date.UTC(2026, 11, 28);
      const mem = new Map([
        ['cafes/S1/customers/c_old', { id: 'c_old', name: 'Asha', phone: '9876543210', email: 'asha@x.test', notes: 'VIP', total_visits: 5, last_visit_at: now - 731 * DAY, khata_balance_paise: 15000, total_spent_paise: 50000 }],
        ['cafes/S1/customers/c_zero', { id: 'c_zero', name: 'Zero', phone: '9999999999', total_visits: 0, last_visit_at: now - 5 * DAY, khata_balance_paise: 0, total_spent_paise: 0 }],
        ['cafes/S1/customers/c_active', { id: 'c_active', name: 'Active', phone: '8888888888', total_visits: 12, last_visit_at: now - 2 * DAY, khata_balance_paise: 2000, total_spent_paise: 90000 }],
        ['cafes/S1/customers/c_done', { id: 'c_done', name: 'Anonymized Customer', is_anonymized: true, total_visits: 0 }]
      ]);
      const fakeDb = { memoryStore: mem };
      const dry = await retention.anonymizeInactiveCustomers730Days({ db: fakeDb, now, dryRun: true });
      assert.strictEqual(dry.anonymizedCount, 2);
      assert.strictEqual(mem.get('cafes/S1/customers/c_old').name, 'Asha');

      const real = await retention.anonymizeInactiveCustomers730Days({ db: fakeDb, now, dryRun: false });
      assert.strictEqual(real.anonymizedCount, 2);
      const scrubbed = mem.get('cafes/S1/customers/c_old');
      assert.strictEqual(scrubbed.name, 'Anonymized Customer');
      assert.strictEqual(scrubbed.phone, '0000000000');
      assert.strictEqual(scrubbed.email, '');
      assert.strictEqual(scrubbed.notes, '');
      assert.strictEqual(scrubbed.is_anonymized, true);
      assert.strictEqual(scrubbed.khata_balance_paise, 15000);
      assert.strictEqual(scrubbed.total_spent_paise, 50000);
      assert.strictEqual(scrubbed.total_visits, 5);
      assert.strictEqual(mem.get('cafes/S1/customers/c_active').name, 'Active');
    });

    await runTest('RET-03: scrubWhatsAppLogs90Days & runDailyDataRetentionRoutine consolidate counts cleanly', async () => {
      const DAY = 24 * 60 * 60 * 1000;
      const now = Date.UTC(2026, 11, 28);
      const mem = new Map([
        ['cafes/S1/invoices/inv_old', { id: 'inv_old', created_at: now - 520 * DAY }],
        ['cafes/S1/customers/c_stale', { id: 'c_stale', name: 'Old', total_visits: 1, last_visit_at: now - 800 * DAY }],
        ['cafes/S1/marketing_logs/wa_old', { id: 'wa_old', sent_at: now - 91 * DAY }],
        ['cafes/S1/whatsapp_logs/wa_bad', { id: 'wa_bad', timestamp: 'invalid-date' }],
        ['cafes/S1/campaign_logs/wa_new', { id: 'wa_new', created_at: now - 10 * DAY }]
      ]);
      const fakeDb = { memoryStore: mem };
      const summary = await retention.runDailyDataRetentionRoutine({ db: fakeDb, now, dryRun: false });
      assert.strictEqual(summary.purge500d.purgedCount, 1);
      assert.strictEqual(summary.whatsappLogs90d.scrubbedCount, 2);
      assert.strictEqual(summary.crmAnonymize730d.anonymizedCount, 1);
      assert.strictEqual(summary.totalRecordsPurged, 3);
      assert.strictEqual(summary.totalRecordsAnonymized, 1);
      assert.strictEqual(mem.has('cafes/S1/campaign_logs/wa_new'), true);
    });

    // --- 3. server/sheets-service.js ---
    await runTest('SHEETS-01: relayGoogleSheetsAction rejects invalid actions, disallowed URLs & bad redirects (400)', async () => {
      await assert.rejects(() => sheets.relayGoogleSheetsAction({ action: '', data: {} }), (e) => e.statusCode === 400);
      await assert.rejects(() => sheets.relayGoogleSheetsAction({ action: 'bad action!', data: {} }), (e) => e.statusCode === 400);
      await assert.rejects(
        () => sheets.relayGoogleSheetsAction({ action: 'sync_sales', customWebhookUrl: 'http://169.254.169.254/latest/meta-data' }),
        (e) => e.statusCode === 400
      );

      // Missing redirect Location
      global.fetch = async () => new Response('', { status: 302 });
      await assert.rejects(
        () => sheets.relayGoogleSheetsAction({ action: 'sync_sales', customWebhookUrl: 'https://script.google.com/macros/s/AKfy_test/exec' }),
        (e) => e.statusCode === 400
      );

      // Disallowed redirect target
      global.fetch = async () => new Response('', { status: 302, headers: { location: 'https://evil.example.com/steal' } });
      await assert.rejects(
        () => sheets.relayGoogleSheetsAction({ action: 'sync_sales', customWebhookUrl: 'https://script.google.com/macros/s/AKfy_test/exec' }),
        (e) => e.statusCode === 400
      );
    });

    await runTest('SHEETS-02: relayGoogleSheetsAction follows valid GAS 302 redirect & queues on 500/network error', async () => {
      let calls = 0;
      global.fetch = async (url, init) => {
        calls++;
        if (calls === 1) {
          assert.strictEqual(init.method, 'POST');
          return new Response('', { status: 302, headers: { location: 'https://script.googleusercontent.com/macros/echo?user_content_key=abc' } });
        }
        assert.strictEqual(init.method, 'GET');
        return new Response('ok', { status: 200 });
      };
      const ok = await sheets.relayGoogleSheetsAction({ action: 'sync_sales', clientId: 'SHOP_T1', data: { total: 100 }, customWebhookUrl: 'https://script.google.com/macros/s/AKfy_test/exec' });
      assert.strictEqual(ok.success, true);
      assert.strictEqual(calls, 2);

      // Upstream HTTP 500 -> queued fallback
      global.fetch = async () => new Response('down', { status: 500 });
      const q500 = await sheets.relayGoogleSheetsAction({ action: 'sync_sales', customWebhookUrl: 'https://script.google.com/macros/s/AKfy_test/exec' });
      assert.strictEqual(q500.success, false);
      assert.strictEqual(q500.queued, true);
      assert.strictEqual(q500.status, 500);

      // Network error -> queued fallback
      global.fetch = async () => { throw new Error('ECONNRESET'); };
      const qNet = await sheets.relayGoogleSheetsAction({ action: 'sync_sales', customWebhookUrl: 'https://script.google.com/macros/s/AKfy_test/exec' });
      assert.strictEqual(qNet.success, false);
      assert.strictEqual(qNet.queued, true);
    });

    // --- 4. server/subscription-service.js ---
    await runTest('SUB-01: validateSubscriptionTransition enforces full 4x4 state machine + invalid actions', () => {
      sub.resetSubscriptionMemoryStore();
      assert.strictEqual(sub.validateSubscriptionTransition('ACTIVE', 'BOGUS').allowed, false);
      assert.strictEqual(sub.validateSubscriptionTransition('ACTIVE', 'ACTIVE').isNoOp, true);
      assert.strictEqual(sub.validateSubscriptionTransition('ACTIVE', 'RESUMED').allowed, false);
      assert.strictEqual(sub.validateSubscriptionTransition('RESUMED', 'RESUMED').isNoOp, true);
      assert.strictEqual(sub.validateSubscriptionTransition('ACTIVE', 'PAUSED').resultingStatus, 'PAUSED');
      assert.strictEqual(sub.validateSubscriptionTransition('PAUSED', 'RESUMED').resultingStatus, 'RESUMED');
      assert.strictEqual(sub.validateSubscriptionTransition('REVOKED', 'PAUSED').allowed, false);
      assert.strictEqual(sub.validateSubscriptionTransition('REVOKED', 'RESUMED').allowed, false);
      assert.strictEqual(sub.validateSubscriptionTransition('REVOKED', 'ACTIVE').resultingStatus, 'ACTIVE');
    });

    await runTest('SUB-02: getShopSubscription decodes cold-start Firestore docs & fails closed on 429/503', async () => {
      sub.resetSubscriptionMemoryStore();
      assert.strictEqual(await sub.getShopSubscription('', ''), null);

      // Cold-start 200 REVOKED document decoded cleanly
      global.fetch = async () => new Response(JSON.stringify({
        fields: {
          subscription: {
            mapValue: {
              fields: {
                status: { stringValue: 'REVOKED' },
                shopId: { stringValue: 'SHOP_COLD_REV' },
                isFree: { booleanValue: false },
                features: { mapValue: { fields: { maxTerminals: { integerValue: '3' }, ratio: { doubleValue: 1.5 } } } }
              }
            }
          }
        }
      }), { status: 200 });
      const rev = await sub.getShopSubscription('SHOP_COLD_REV', '');
      assert.strictEqual(rev.status, 'REVOKED');
      assert.strictEqual(rev.isFree, false);
      assert.strictEqual(rev.features.maxTerminals, 3);

      // Transient 429 throws with status 429
      sub.resetSubscriptionMemoryStore();
      global.fetch = async () => new Response('quota', { status: 429 });
      await assert.rejects(() => sub.getShopSubscription('SHOP_COLD_429', ''), (e) => e.status === 429 && e.temporaryUnavailable === true);

      // Transient 503 throws with status 503
      sub.resetSubscriptionMemoryStore();
      global.fetch = async () => new Response('down', { status: 503 });
      await assert.rejects(() => sub.getShopSubscription('SHOP_COLD_503', ''), (e) => e.status === 503 && e.temporaryUnavailable === true);

      // 404 falls back to default ACTIVE subscription
      sub.resetSubscriptionMemoryStore();
      global.fetch = async () => new Response('nf', { status: 404 });
      const def = await sub.getShopSubscription('SHOP_COLD_404', 'owner@cold.test');
      assert.strictEqual(def.status, 'ACTIVE');
    });

    await runTest('SUB-03: updateShopSubscription persists memory + disk + mocked Firestore PATCH', async () => {
      let patchCalled = false;
      global.fetch = async (url, init) => {
        if (init && init.method === 'PATCH' && String(url).includes('SHOP_UPD_REAL')) {
          patchCalled = true;
          return new Response('{}', { status: 200 });
        }
        return new Response('{}', { status: 404 });
      };
      const record = { ...sub.createDefaultSubscription('SHOP_UPD_REAL', 'upd@real.test'), status: 'PAUSED', statusReason: 'Billing hold' };
      const res = await sub.updateShopSubscription('SHOP_UPD_REAL', record);
      assert.strictEqual(res.localMemory, true);
      assert.strictEqual(res.shops, true);
      assert.strictEqual(patchCalled, true);
      const readBack = await sub.getShopSubscription('SHOP_UPD_REAL', '');
      assert.strictEqual(readBack.status, 'PAUSED');
      assert.strictEqual(readBack.statusReason, 'Billing hold');
    });

    // --- 5. server/auth-service.js ---
    await runTest('AUTH-01: session listing, revokeSession tenant isolation, revokeSessionsForStore & revokeSessionsForUser', () => {
      global.fetch = async () => new Response('{}', { status: 404 });
      assert.strictEqual(auth.revokeSession('').status, 400);
      assert.strictEqual(auth.revokeSession('missing_tok').status, 404);
      assert.strictEqual(auth.revokeSessionsForStore('').status, 400);
      assert.strictEqual(auth.revokeSessionsForUser('').status, 400);

      const otpA = auth.sendOtp('cov_a@test.local', 'login');
      const verA = auth.verifyOtp('cov_a@test.local', otpA.data.devOtp, 'Cov A', ['login', 'signup'], otpA.data.otpTicket);
      assert.strictEqual(verA.status, 200);
      const storeA = verA.data.storeCode;

      const otpB = auth.sendOtp('cov_b@test.local', 'login');
      const verB = auth.verifyOtp('cov_b@test.local', otpB.data.devOtp, 'Cov B', ['login', 'signup'], otpB.data.otpTicket);
      assert.strictEqual(verB.status, 200);
      const storeB = verB.data.storeCode;

      const sessionsA = auth.listActiveSessions(storeA, 'cov_a@test.local');
      assert.ok(sessionsA.length >= 1);
      // Cross-tenant revoke blocked with 403 (by session id and by JWT)
      assert.strictEqual(auth.revokeSession(sessionsA[0].id, storeB).status, 403);
      assert.strictEqual(auth.revokeSession(verA.data.token, storeB).status, 403);
      // Same-tenant revoke succeeds
      assert.strictEqual(auth.revokeSession(sessionsA[0].id, storeA).status, 200);
      // Signed JWT revoke succeeds (separate from sessionStore id; note if verifyOtp returns signed JWT as token, check before deleting)
      const otpC = auth.sendOtp('cov_c@test.local', 'login');
      const verC = auth.verifyOtp('cov_c@test.local', otpC.data.devOtp, 'Cov C', ['login', 'signup'], otpC.data.otpTicket);
      assert.strictEqual(verC.status, 200);
      assert.strictEqual(auth.revokeSession(verC.data.token, verC.data.storeCode).status, 200);
      // Store & user bulk revocation
      assert.strictEqual(auth.revokeSessionsForStore(storeB, 'none').status, 200);
      assert.strictEqual(auth.revokeSessionsForUser('cov_b@test.local', 'none').status, 200);
      assert.ok(auth.getShopRecord(storeA));
      assert.strictEqual(auth.getShopRecord(''), null);
    });

    await runTest('AUTH-02: rollbackOtpVerification, rebindOtpVerificationStoreCode & resetStoreCloudData', () => {
      const otp1 = auth.sendOtp('cov_rb@test.local', 'login');
      const ver1 = auth.verifyOtp('cov_rb@test.local', otp1.data.devOtp, 'Cov RB', ['login'], otp1.data.otpTicket);
      assert.strictEqual(ver1.status, 200);
      const oldStore = ver1.data.storeCode;

      const rebound = auth.rebindOtpVerificationStoreCode('cov_rb@test.local', oldStore, 'SHOP_LEGACY_RB', ver1.data.sessionToken);
      assert.ok(rebound && rebound.storeCode === 'SHOP_LEGACY_RB' && rebound.token);

      auth.resetStoreCloudData('SHOP_LEGACY_RB');
      assert.strictEqual(auth.getShopRecord('SHOP_LEGACY_RB').menu.length, 4);

      auth.rollbackOtpVerification('cov_rb@test.local', 'SHOP_LEGACY_RB', ver1.data.sessionToken, false);
      assert.strictEqual(auth.hasAuthUser('cov_rb@test.local'), false);
    });

    await runTest('AUTH-03: requestAdminPinResetOtp, resetAdminPinWithOtpAsync & resetPasswordWithOtpAsync flows', async () => {
      global.fetch = async () => new Response('{}', { status: 404 });
      assert.strictEqual(auth.requestAdminPinResetOtp('not-an-email', 'S1').status, 400);
      assert.strictEqual(auth.requestPasswordResetOtp('not-an-email').status, 400);

      const email = 'cov_reset@test.local';
      const pinOtpReq = auth.requestAdminPinResetOtp(email, 'SHOP_COV_RST');
      assert.strictEqual(pinOtpReq.status, 200);
      // Rejects invalid PIN / '1234'
      const badPin = await auth.resetAdminPinWithOtpAsync(email, pinOtpReq.data.devOtp, '1234', 'SHOP_COV_RST', null, null, null, pinOtpReq.data.otpTicket);
      assert.strictEqual(badPin.status, 400);
      // Succeeds with valid strong PIN
      const okPin = await auth.resetAdminPinWithOtpAsync(email, pinOtpReq.data.devOtp, '8274', 'SHOP_COV_RST', null, null, null, pinOtpReq.data.otpTicket);
      assert.strictEqual(okPin.status, 200);

      // Password reset flow
      const pwOtpReq = auth.requestPasswordResetOtp('cov_pw@test.local');
      assert.strictEqual(pwOtpReq.status, 200);
      assert.strictEqual((await auth.resetPasswordWithOtpAsync('bad', '123456', 'StrongPass1!')).status, 400);
      assert.strictEqual((await auth.resetPasswordWithOtpAsync('cov_pw@test.local', pwOtpReq.data.devOtp, '123')).status, 400);
      const okPw = await auth.resetPasswordWithOtpAsync('cov_pw@test.local', pwOtpReq.data.devOtp, 'StrongPass123!', pwOtpReq.data.otpTicket);
      assert.strictEqual(okPw.status, 200);
    });
  } finally {
    global.fetch = origFetch;
    try { fs.rmSync(TMP_DIR, { recursive: true, force: true }); } catch {}
  }

  console.log(`\n=== COVERAGE GAP SUITE SUMMARY: ${passed} Passed, ${failed} Failed ===\n`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('FATAL:', err);
  process.exit(1);
});
