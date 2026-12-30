/**
 * Regression suite: sendOtpAsync() must await live email delivery (prevents Cloud Run CPU
 * throttling from killing/timing out background SMTP TLS handshakes), return HTTP 502
 * on delivery failure (never a fake 200), and shorten retry cooldown to 5s so users
 * can retry promptly without waiting 60s.
 */

'use strict';

const assert = require('assert');
const crypto = require('crypto');
const path = require('path');
const { pathToFileURL } = require('url');

const ROOT = path.resolve(__dirname, '..');

async function main() {
  const SMTP_KEYS = ['SMTP_USER', 'SMTP_PASS', 'EMAIL_USER', 'EMAIL_PASS', 'GMAIL_USER', 'GMAIL_APP_PASSWORD'];
  const origEnv = {
    NODE_ENV: process.env.NODE_ENV,
    RESEND_API_KEY: process.env.RESEND_API_KEY,
    JWT_SECRET: process.env.JWT_SECRET,
    FIREBASE_PROJECT_ID: process.env.FIREBASE_PROJECT_ID,
    FIREBASE_DATABASE_ID: process.env.FIREBASE_DATABASE_ID,
    FIREBASE_SERVICE_ACCOUNT_JSON: process.env.FIREBASE_SERVICE_ACCOUNT_JSON
  };
  for (const k of SMTP_KEYS) {
    origEnv[k] = process.env[k];
    delete process.env[k];
  }
  const origFetch = global.fetch;

  process.env.JWT_SECRET = process.env.JWT_SECRET || 'test_jwt_secret_otp_sync_delivery_0123456789abcdef';
  process.env.FIREBASE_PROJECT_ID = 'test-otp-proj';
  process.env.FIREBASE_DATABASE_ID = '(default)';
  delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  delete process.env.RESEND_API_KEY;

  const authMod = await import(pathToFileURL(path.join(ROOT, 'server', 'auth-service.js')).href);
  // Clear again after import because server/config.js loads .env into process.env at module load time
  for (const k of [...SMTP_KEYS, 'RESEND_API_KEY']) {
    delete process.env[k];
  }
  let passed = 0;
  let failed = 0;

  async function runTest(name, fn) {
    try {
      await fn();
      passed++;
      console.log(`  PASS: ${name}`);
    } catch (err) {
      failed++;
      console.error(`  FAIL: ${name}\n    ${err.stack || err.message}`);
    }
  }

  console.log('\n=== TEST SUITE: Awaited OTP Email Delivery ===');

  try {
    await runTest('T1: sendOtpAsync awaits live email delivery before resolving HTTP 200', async () => {
      process.env.NODE_ENV = 'production';
      process.env.RESEND_API_KEY = 're_test_sync_await_key';
      const email = `sync_ok_${Date.now()}@cafe.example`;
      let resendResolved = false;
      const fsPatches = [];

      global.fetch = async (url, init = {}) => {
        const u = String(url);
        if (u.includes('api.resend.com/emails')) {
          await new Promise((r) => setTimeout(r, 150));
          resendResolved = true;
          return { ok: true, status: 200, text: async () => '{"id":"msg_1"}', json: async () => ({ id: 'msg_1' }) };
        }
        if (u.includes('firestore.googleapis.com')) {
          const method = String(init.method || 'GET').toUpperCase();
          if (method === 'GET') return { ok: false, status: 404, text: async () => 'not found', json: async () => ({}) };
          if (method === 'PATCH') {
            fsPatches.push({ url: u, body: JSON.parse(init.body || '{}') });
            return {
              ok: true,
              status: 200,
              text: async () => '{}',
              json: async () => ({ updateTime: '2026-12-30T08:25:00.123456Z' })
            };
          }
        }
        return { ok: false, status: 404, text: async () => '', json: async () => ({}) };
      };

      const started = Date.now();
      const res = await authMod.sendOtpAsync(email, 'login', { forceFirestore: true });
      const elapsed = Date.now() - started;

      assert.strictEqual(resendResolved, true, 'sendOtpAsync must NOT return before email dispatch resolves');
      assert.ok(elapsed >= 130, `Expected awaited delay >= 130ms, got ${elapsed}ms`);
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.data.success, true);
      assert.strictEqual(res.data.realEmailDispatched, true);
      assert.ok(res.data.otpTicket);
      assert.strictEqual(res.data.devOtp, undefined, 'Production must never expose devOtp');

      // 60s cooldown must remain enforced after successful delivery
      const second = await authMod.sendOtpAsync(email, 'login', { forceFirestore: true });
      assert.strictEqual(second.status, 429, 'Immediate resend after successful delivery must return 429');
      assert.ok(second.data.retryAfter >= 55, `Expected ~60s cooldown, got ${second.data.retryAfter}s`);
    });

    await runTest('T2: sendOtpAsync returns HTTP 502 (no fake 200, no otpTicket) and lowers cooldown to 5s on live failure', async () => {
      process.env.NODE_ENV = 'production';
      process.env.RESEND_API_KEY = 're_test_sync_fail_key';
      const email = `sync_fail_${Date.now()}@cafe.example`;
      const fsPatches = [];

      global.fetch = async (url, init = {}) => {
        const u = String(url);
        if (u.includes('api.resend.com/emails')) {
          return { ok: false, status: 500, text: async () => 'TLS handshake timed out', json: async () => ({}) };
        }
        if (u.includes('firestore.googleapis.com')) {
          const method = String(init.method || 'GET').toUpperCase();
          if (method === 'GET') return { ok: false, status: 404, text: async () => 'not found', json: async () => ({}) };
          if (method === 'PATCH') {
            fsPatches.push({ url: u, body: JSON.parse(init.body || '{}') });
            return {
              ok: true,
              status: 200,
              text: async () => '{}',
              json: async () => ({ updateTime: '2026-12-30T08:25:00.123456Z' })
            };
          }
        }
        return { ok: false, status: 404, text: async () => '', json: async () => ({}) };
      };

      const res = await authMod.sendOtpAsync(email, 'login', { forceFirestore: true });
      assert.strictEqual(res.status, 502, `Expected HTTP 502 on live email failure, got ${res.status}`);
      assert.strictEqual(res.data.success, false);
      assert.strictEqual(res.data.otpTicket, undefined, 'Failed delivery must not issue otpTicket');
      assert.strictEqual(res.data.devOtp, undefined, 'Failed delivery must not expose devOtp');
      assert.strictEqual(res.data.retryAfter, 5);

      const cooldownPatch = fsPatches.find((p) => p.url.includes('updateMask.fieldPaths=resendAvailableAt'));
      assert.ok(cooldownPatch, 'Must PATCH Firestore resendAvailableAt down to ~5s on delivery failure');
      assert.ok(
        cooldownPatch.url.includes('currentDocument.updateTime=2026-12-30T08%3A25%3A00.123456Z'),
        `Cooldown PATCH must guard with currentDocument.updateTime CAS, got ${cooldownPatch.url}`
      );
      const patchedAt = Number(cooldownPatch.body?.fields?.resendAvailableAt?.integerValue || 0);
      const deltaMs = patchedAt - Date.now();
      assert.ok(deltaMs > 0 && deltaMs <= 6000, `Expected Firestore cooldown <= 6s, got ${deltaMs}ms`);

      // Verify immediate retry reports <= 5s (not 60s)
      const immediateRetry = await authMod.sendOtpAsync(email, 'login', { forceFirestore: true });
      assert.strictEqual(immediateRetry.status, 429);
      assert.ok(immediateRetry.data.retryAfter <= 5, `Expected retryAfter <= 5s after delivery failure, got ${immediateRetry.data.retryAfter}s`);
    });

    await runTest('T3: sendOtpAsync preserves test-mock flow cleanly under NODE_ENV=test', async () => {
      process.env.NODE_ENV = 'test';
      delete process.env.RESEND_API_KEY;
      const email = `mock_${crypto.randomBytes(4).toString('hex')}@billnawcafe.com`;
      const res = await authMod.sendOtpAsync(email, 'login', { forceFirestore: false });
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.data.success, true);
      assert.ok(/^\d{6}$/.test(String(res.data.devOtp)));
    });
  } finally {
    global.fetch = origFetch;
    for (const [k, v] of Object.entries(origEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }

  console.log(`\n=== SUMMARY: ${passed} Passed, ${failed} Failed (Total: ${passed + failed}) ===`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('FATAL:', err);
  process.exit(1);
});
