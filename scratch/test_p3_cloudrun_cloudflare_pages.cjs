#!/usr/bin/env node
/**
 * scratch/test_p3_cloudrun_cloudflare_pages.cjs
 * Comprehensive Priority 3 Verification Suite:
 *   1. Cloudflare Pages dist/ allowlist build, _headers, _routes.json, SW parity & security gate
 *   2. Cloudflare Pages Function proxy (functions/api/[[path]].js) SSRF, header, 304/204, 3xx, timeout & error handling
 *   3. Cloud Run Express hardening (K_SERVICE, /tmp storage, Blobs gate, Vary: Origin, CORS, X-Proxy-Secret 2-hop IP, fail-closed boot, API_ONLY 404, Dockerfile)
 *   4. Staged Netlify cutover template & dry-run validator (leaving live netlify.toml & _redirects untouched)
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const { pathToFileURL } = require('url');

const ROOT = path.resolve(__dirname, '..');

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log(`  ✅ PASS: ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ❌ FAIL: ${name}`);
    console.error('    ', err && err.stack ? err.stack : err);
    failed++;
  }
}

function httpRequest(port, method, reqPath, headers = {}, body = null) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: reqPath,
      method,
      headers
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch (_) {}
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

(async function runPriority3Suite() {
  console.log('\n====================================================================');
  console.log('☁️  PRIORITY 3 SUITE: CLOUD RUN + CLOUDFLARE PAGES + STAGED CUTOVER');
  console.log('====================================================================\n');

  // -------------------------------------------------------------------------
  // SECTION 1: Cloudflare Pages Client-Only Build (`scripts/build-pages.cjs`)
  // -------------------------------------------------------------------------
  await test('P3-01: scripts/build-pages.cjs builds clean allowlisted dist/ with _headers, _routes.json & all SW assets', () => {
    const { buildPages } = require(path.join(ROOT, 'scripts', 'build-pages.cjs'));
    const res = buildPages({ quiet: true, skipPreBuild: true });
    const distDir = res.distDir;
    assert.ok(fs.existsSync(distDir), 'dist/ directory must be created');
    assert.ok(res.fileCount >= 70, `Expected >= 70 client files in dist/, got ${res.fileCount}`);
    assert.ok(res.swChecked >= 50, `Expected >= 50 SW shell assets verified, got ${res.swChecked}`);

    // Required client files
    for (const rel of [
      'index.html', 'style.css', 'app.js', 'manifest.json', 'version.json',
      'service-worker.js', 'sw.js', 'js/core.js', 'js/vendor/qrcode.min.js',
      'src/core/platform-bridge.js', '_headers', '_routes.json'
    ]) {
      assert.ok(fs.existsSync(path.join(distDir, rel)), `dist/${rel} must exist`);
    }

    // Forbidden server/secret/config/test files MUST NEVER exist in dist/
    for (const bad of [
      'server.js', 'server', 'netlify', 'netlify.toml', '_redirects',
      '.env', '.git', 'package.json', 'package-lock.json', 'firestore.rules',
      'storage.rules', 'data', 'scratch', 'docs', 'deploy', 'functions',
      'scripts', 'Dockerfile', 'firebase-applet-config.json'
    ]) {
      assert.strictEqual(fs.existsSync(path.join(distDir, bad)), false, `Forbidden path must NOT exist in dist/: ${bad}`);
    }

    // Verify dist/_headers security & cache parity
    const headersText = fs.readFileSync(path.join(distDir, '_headers'), 'utf8');
    assert.ok(headersText.includes('X-Frame-Options: DENY'));
    assert.ok(headersText.includes('Strict-Transport-Security: max-age=31536000; includeSubDomains'));
    assert.ok(headersText.includes('Permissions-Policy: camera=(), microphone=(), geolocation=()'));
    assert.ok(headersText.includes('/sw.js') && headersText.includes('/service-worker.js') && headersText.includes('/version.json'));
    assert.ok(headersText.includes('/api/*') && headersText.includes('Cache-Control: no-store'));

    // Verify dist/_routes.json scopes Functions strictly to /api/*
    const routes = JSON.parse(fs.readFileSync(path.join(distDir, '_routes.json'), 'utf8'));
    assert.deepStrictEqual(routes, { version: 1, include: ['/api/*'], exclude: [] });
  });

  await test('P3-02: Live netlify.toml enforces safe Priority 3 cutover ordering with rollback backups intact', () => {
    const liveToml = fs.readFileSync(path.join(ROOT, 'netlify.toml'), 'utf8');
    const hasRootRedirects = fs.existsSync(path.join(ROOT, '_redirects'));
    if (liveToml.includes('status = 301')) {
      // Post-cutover invariants: /api/* -> Cloud Run 200 MUST precede SW 200 and /* -> Pages 301; no shadowing _redirects; rollback backups present
      assert.ok(liveToml.includes('to = "https://billnaw-pos-api-323985422709.asia-southeast1.run.app/api/:splat"'), 'Cutover netlify.toml must proxy /api/* to Cloud Run');
      assert.ok(liveToml.includes('to = "https://billnawpos.pages.dev/:splat"'), 'Cutover netlify.toml must redirect /* to billnawpos.pages.dev');
      assert.ok(liveToml.indexOf('from = "/api/*"') < liveToml.indexOf('from = "/sw.js"'), '/api/* 200 proxy must precede /sw.js');
      assert.ok(liveToml.indexOf('from = "/sw.js"') < liveToml.indexOf('from = "/*"'), '/sw.js 200 guard must precede /* 301 redirect');
      assert.strictEqual(hasRootRedirects, false, 'Root _redirects must be removed post-cutover so it cannot shadow netlify.toml');
      assert.ok(fs.existsSync(path.join(ROOT, 'deploy', 'netlify.rollback.toml')), 'deploy/netlify.rollback.toml backup must exist');
      assert.ok(fs.existsSync(path.join(ROOT, 'deploy', 'redirects.rollback')), 'deploy/redirects.rollback backup must exist');
    } else {
      const liveRedirects = fs.readFileSync(path.join(ROOT, '_redirects'), 'utf8');
      assert.ok(liveToml.includes('to = "/.netlify/functions/api"'), 'Pre-cutover netlify.toml must route /api/* to Netlify Function');
      assert.ok(liveRedirects.includes('/.netlify/functions/api/:splat'), 'Pre-cutover root _redirects must stay intact');
    }
  });

  // -------------------------------------------------------------------------
  // SECTION 2: Cloudflare Pages Function Proxy (`functions/api/[[path]].js`)
  // -------------------------------------------------------------------------
  const proxyMod = await import(pathToFileURL(path.join(ROOT, 'functions', 'api', '[[path]].js')).href);

  await test('P3-03: validateUpstreamOrigin & validateApiPath block SSRF, open-proxy, and traversal vectors', () => {
    const { validateUpstreamOrigin, validateApiPath } = proxyMod;
    assert.strictEqual(validateUpstreamOrigin('https://billnaw-pos-api-abc123-as.a.run.app').valid, true);
    assert.strictEqual(validateUpstreamOrigin('https://billnaw-pos-api-abc123-as.a.run.app/').valid, true);
    assert.strictEqual(validateUpstreamOrigin('http://billnaw-pos-api-abc123-as.a.run.app').valid, false);
    assert.strictEqual(validateUpstreamOrigin('https://evil.example.com').valid, false);
    assert.strictEqual(validateUpstreamOrigin('https://evil.example.com', 'https://evil.example.com').valid, true);
    assert.strictEqual(validateUpstreamOrigin('https://127.0.0.1').valid, false);
    assert.strictEqual(validateUpstreamOrigin('https://localhost').valid, false);
    assert.strictEqual(validateUpstreamOrigin('https://user:pass@billnaw-pos-api-as.a.run.app').valid, false);
    assert.strictEqual(validateUpstreamOrigin('https://billnaw-pos-api-as.a.run.app:8443').valid, false);
    assert.strictEqual(validateUpstreamOrigin('https://billnaw-pos-api-as.a.run.app/extra').valid, false);

    assert.strictEqual(validateApiPath('/api/health').valid, true);
    assert.strictEqual(validateApiPath('/api/sync/store-data').valid, true);
    assert.strictEqual(validateApiPath('/server.js').valid, false);
    assert.strictEqual(validateApiPath('/api/../server.js').valid, false);
    assert.strictEqual(validateApiPath('/api/%2e%2e/etc/passwd').valid, false);
    assert.strictEqual(validateApiPath('/api/%252e%252e/secret').valid, false);
    assert.strictEqual(validateApiPath('/api//evil.com').valid, false);
    assert.strictEqual(validateApiPath('/api/foo\\bar').valid, false);
  });

  await test('P3-04: functions/api/[[path]].js forwards allowlisted headers, overwrites XFF, strips x-admin-secret, handles 304/204/3xx/504/502', async () => {
    const { onRequest } = proxyMod;
    const origFetch = global.fetch;
    const captured = [];
    const env = {
      CLOUD_RUN_API_ORIGIN: 'https://billnaw-pos-api-test-as.a.run.app',
      ORIGIN_PROXY_SECRET: 'super_secret_proxy_key_32_bytes_long_1234'
    };

    try {
      // 1. Missing origin -> 503 JSON
      const misconfRes = await onRequest({
        request: new Request('https://billnawcafepos.pages.dev/api/health'),
        env: {}
      });
      assert.strictEqual(misconfRes.status, 503);
      const misconfJson = await misconfRes.json();
      assert.strictEqual(misconfJson.code, 'UPSTREAM_MISCONFIGURED');

      // 2. Method not allowed -> 405
      const mnaRes = await onRequest({
        request: { method: 'TRACE', url: 'https://billnawcafepos.pages.dev/api/health', headers: new Headers() },
        env
      });
      assert.strictEqual(mnaRes.status, 405);

      // 3. Payload > 12MB -> 413 (both Content-Length header AND streamed chunked body without Content-Length)
      const bigRes = await onRequest({
        request: new Request('https://billnawcafepos.pages.dev/api/sync/store-data', {
          method: 'POST',
          headers: { 'content-length': String(13 * 1024 * 1024), 'content-type': 'application/json' },
          body: '{}'
        }),
        env
      });
      assert.strictEqual(bigRes.status, 413);

      let chunksSent = 0;
      const chunkedStream = new ReadableStream({
        pull(controller) {
          chunksSent++;
          controller.enqueue(new Uint8Array(1024 * 1024)); // 1 MB chunk
          if (chunksSent >= 15) controller.close();
        }
      });
      const chunkedBigRes = await onRequest({
        request: new Request('https://billnawcafepos.pages.dev/api/sync/store-data', {
          method: 'POST',
          headers: { 'content-type': 'application/octet-stream' },
          body: chunkedStream,
          duplex: 'half'
        }),
        env
      });
      assert.strictEqual(chunkedBigRes.status, 413, 'Chunked body >12MB without Content-Length must abort with 413');
      assert.ok(chunksSent <= 14, `Stream reader must abort early on >12MB instead of buffering unbounded body (chunks=${chunksSent})`);

      // 4. Normal POST proxy: header allowlist, XFF overwrite from CF-Connecting-IP, strip x-admin-secret, strip content-encoding/length, force no-store
      global.fetch = async (url, init) => {
        captured.push({ url, init });
        return new Response(JSON.stringify({ success: true, ok: true }), {
          status: 200,
          headers: {
            'content-type': 'application/json',
            'cache-control': 'public, max-age=3600',
            'content-encoding': 'gzip',
            'content-length': '9999',
            'server': 'Google Frontend',
            'x-powered-by': 'Express',
            'etag': '"v-SHOP1-4"',
            'x-refreshed-token': 'tok_refreshed_1',
            'x-refreshed-staff-token': 'st_refreshed_1',
            'x-staff-token-invalid': '1',
            'vary': 'Origin, Authorization'
          }
        });
      };

      const okRes = await onRequest({
        request: new Request('https://billnawcafepos.pages.dev/api/sync/store-data?since=123', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'authorization': 'Bearer shop_jwt_abc',
            'x-staff-token': 'staff_jwt_xyz',
            'x-store-code': 'SHOP1',
            'x-client-id': 'DEV_1',
            'if-none-match': '"v-SHOP1-3"',
            'x-admin-secret': 'should_be_stripped_by_default',
            'x-forwarded-for': '1.2.3.4',
            'cf-connecting-ip': '203.0.113.55',
            'x-evil-header': 'drop-me'
          },
          body: JSON.stringify({ tables: {} })
        }),
        env
      });
      assert.strictEqual(okRes.status, 200);
      assert.strictEqual(captured[0].url, 'https://billnaw-pos-api-test-as.a.run.app/api/sync/store-data?since=123');
      assert.strictEqual(captured[0].init.redirect, 'manual');
      const sentH = captured[0].init.headers;
      assert.strictEqual(sentH.get('authorization'), 'Bearer shop_jwt_abc');
      assert.strictEqual(sentH.get('x-staff-token'), 'staff_jwt_xyz');
      assert.strictEqual(sentH.get('x-store-code'), 'SHOP1');
      assert.strictEqual(sentH.get('x-client-id'), 'DEV_1');
      assert.strictEqual(sentH.get('if-none-match'), '"v-SHOP1-3"');
      assert.strictEqual(sentH.get('x-forwarded-for'), '203.0.113.55', 'Must overwrite spoofed XFF with CF-Connecting-IP');
      assert.strictEqual(sentH.get('x-proxy-secret'), env.ORIGIN_PROXY_SECRET);
      assert.strictEqual(sentH.get('x-admin-secret'), null, 'x-admin-secret must be stripped by default');
      assert.strictEqual(sentH.get('x-evil-header'), null, 'Non-allowlisted header must be dropped');

      // Response header checks
      assert.strictEqual(okRes.headers.get('etag'), '"v-SHOP1-4"');
      assert.strictEqual(okRes.headers.get('x-refreshed-token'), 'tok_refreshed_1');
      assert.strictEqual(okRes.headers.get('x-refreshed-staff-token'), 'st_refreshed_1');
      assert.strictEqual(okRes.headers.get('x-staff-token-invalid'), '1');
      assert.strictEqual(okRes.headers.get('content-encoding'), null, 'content-encoding must be stripped');
      assert.strictEqual(okRes.headers.get('content-length'), null, 'content-length must be stripped');
      assert.strictEqual(okRes.headers.get('server'), null, 'upstream server header must be stripped');
      assert.strictEqual(okRes.headers.get('x-powered-by'), null, 'x-powered-by must be stripped');
      assert.strictEqual(okRes.headers.get('cache-control'), 'no-store');
      assert.strictEqual(okRes.headers.get('x-frame-options'), 'DENY');

      // 5. 304 Not Modified returns null body cleanly
      global.fetch = async () => new Response(null, { status: 304, headers: { etag: '"v-SHOP1-4"', 'cache-control': 'no-store' } });
      const res304 = await onRequest({
        request: new Request('https://billnawcafepos.pages.dev/api/inventory/snapshot', { headers: { 'if-none-match': '"v-SHOP1-4"' } }),
        env
      });
      assert.strictEqual(res304.status, 304);
      assert.strictEqual(res304.body, null);

      // 6. Upstream 302 redirect -> fail closed 502 without leaking Location
      global.fetch = async () => new Response(null, { status: 302, headers: { location: 'https://internal.run.app/secret' } });
      const res302 = await onRequest({
        request: new Request('https://billnawcafepos.pages.dev/api/health'),
        env
      });
      assert.strictEqual(res302.status, 502);
      assert.strictEqual(res302.headers.get('location'), null);
      const j302 = await res302.json();
      assert.strictEqual(j302.code, 'UPSTREAM_REDIRECT_BLOCKED');

      // 7. AbortError -> 504; generic network error -> 502 (never leaks *.run.app)
      global.fetch = async () => { const e = new Error('aborted https://billnaw-pos-api-test-as.a.run.app'); e.name = 'AbortError'; throw e; };
      const res504 = await onRequest({ request: new Request('https://billnawcafepos.pages.dev/api/health'), env });
      assert.strictEqual(res504.status, 504);
      const t504 = await res504.text();
      assert.ok(!t504.includes('run.app'), '504 response must never leak upstream origin');

      global.fetch = async () => { throw new Error('ECONNREFUSED https://billnaw-pos-api-test-as.a.run.app'); };
      const res502 = await onRequest({ request: new Request('https://billnawcafepos.pages.dev/api/health'), env });
      assert.strictEqual(res502.status, 502);
      const t502 = await res502.text();
      assert.ok(!t502.includes('run.app'), '502 response must never leak upstream origin');
    } finally {
      global.fetch = origFetch;
    }
  });

  // -------------------------------------------------------------------------
  // SECTION 3: Cloud Run Backend Hardening & Live Express Verification
  // -------------------------------------------------------------------------
  await test('P3-05: server/sync-service.js gates @netlify/blobs strictly to NETLIFY env (0 warnings on Cloud Run/local)', async () => {
    const syncSvc = await import(pathToFileURL(path.join(ROOT, 'server', 'sync-service.js')).href);
    const adapter = syncSvc.getStoreCacheAdapter();
    assert.notStrictEqual(adapter.name, 'netlify-blobs-strong', 'Non-Netlify runtime must not select netlify-blobs-strong');
    assert.strictEqual(await adapter.get('SHOP_PROBE'), null);
    assert.strictEqual(await adapter.set('SHOP_PROBE', { ok: true }), false);
  });

  await test('P3-06: Live Express server.js verifies /api/health, CORS ETag/If-None-Match, Vary: Origin, X-Proxy-Secret IP resolution, and expanded firewall', async () => {
    const prevNodeEnv = process.env.NODE_ENV;
    const prevProxySecret = process.env.ORIGIN_PROXY_SECRET;
    const prevEnforce = process.env.ENFORCE_ORIGIN_PROXY_SECRET;
    process.env.NODE_ENV = 'test';
    process.env.ORIGIN_PROXY_SECRET = 'p3_test_origin_proxy_secret_32_bytes_ok';
    process.env.ENFORCE_ORIGIN_PROXY_SECRET = 'false';

    const srvMod = await import(pathToFileURL(path.join(ROOT, 'server.js')).href);
    const { app, resolveTrustedClientIp } = srvMod;
    const server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const port = server.address().port;

    try {
      // 1. /api/health readiness payload & security headers
      const hRes = await httpRequest(port, 'GET', '/api/health');
      assert.strictEqual(hRes.status, 200);
      assert.strictEqual(hRes.json.status, 'ok');
      assert.strictEqual(hRes.json.netlifyBlobsEnabled, false);
      assert.strictEqual(hRes.headers['x-powered-by'], undefined, 'x-powered-by must be disabled');
      assert.strictEqual(hRes.headers['x-frame-options'], 'DENY');
      assert.ok(String(hRes.headers['permissions-policy'] || '').includes('camera=()'));

      // 2. CORS preflight parity for billnawpos.pages.dev (and preview subdomains), rejecting unclaimed subdomains
      const optRes = await httpRequest(port, 'OPTIONS', '/api/inventory/snapshot', {
        Origin: 'https://billnawpos.pages.dev',
        'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Headers': 'If-None-Match, Authorization, x-store-code, x-client-id'
      });
      assert.strictEqual(optRes.status, 204);
      assert.strictEqual(optRes.headers['access-control-allow-origin'], 'https://billnawpos.pages.dev');
      assert.ok(String(optRes.headers['access-control-allow-methods']).includes('PATCH'));
      assert.ok(String(optRes.headers['access-control-allow-headers']).includes('If-None-Match'));
      assert.ok(String(optRes.headers['access-control-allow-headers']).includes('x-client-id'));
      assert.ok(String(optRes.headers['access-control-expose-headers']).includes('ETag'));
      assert.ok(String(optRes.headers['access-control-expose-headers']).includes('Retry-After'));

      const previewOptRes = await httpRequest(port, 'OPTIONS', '/api/inventory/snapshot', {
        Origin: 'https://preview.billnawpos.pages.dev',
        'Access-Control-Request-Method': 'GET'
      });
      assert.strictEqual(previewOptRes.status, 204);
      assert.strictEqual(previewOptRes.headers['access-control-allow-origin'], 'https://preview.billnawpos.pages.dev');

      const unclaimedOptRes = await httpRequest(port, 'OPTIONS', '/api/inventory/snapshot', {
        Origin: 'https://billnawcafepos.pages.dev',
        'Access-Control-Request-Method': 'GET'
      });
      assert.strictEqual(unclaimedOptRes.status, 403, 'Unclaimed legacy Pages subdomain must not be allowed by default CORS');

      // 3. Trusted 2-hop IP resolution: spoofed XFF ignored without valid secret; trusted with valid secret
      const spoofedReq = { ip: '198.51.100.10', headers: { 'x-forwarded-for': '8.8.8.8, 198.51.100.10' }, socket: { remoteAddress: '198.51.100.10' } };
      assert.strictEqual(resolveTrustedClientIp(spoofedReq), '198.51.100.10', 'Must NOT trust spoofed X-Forwarded-For without X-Proxy-Secret');

      const trustedReq = {
        ip: '198.51.100.10',
        headers: {
          'x-forwarded-for': '203.0.113.42, 198.51.100.10',
          'x-proxy-secret': process.env.ORIGIN_PROXY_SECRET
        },
        socket: { remoteAddress: '198.51.100.10' }
      };
      assert.strictEqual(resolveTrustedClientIp(trustedReq), '203.0.113.42', 'Must trust Cloudflare client IP when X-Proxy-Secret matches');

      // 4. ENFORCE_ORIGIN_PROXY_SECRET lockdown check
      process.env.ENFORCE_ORIGIN_PROXY_SECRET = 'true';
      const blockedDirect = await httpRequest(port, 'GET', '/api/config/client');
      assert.strictEqual(blockedDirect.status, 403, 'Direct /api/* without X-Proxy-Secret must return 403 when enforced');
      const allowedHealth = await httpRequest(port, 'GET', '/api/health');
      assert.strictEqual(allowedHealth.status, 200, '/api/health must stay reachable for Cloud Run probes');
      const allowedProxied = await httpRequest(port, 'GET', '/api/config/client', {
        'x-proxy-secret': process.env.ORIGIN_PROXY_SECRET
      });
      assert.strictEqual(allowedProxied.status, 200, 'Proxied /api/* with valid X-Proxy-Secret must succeed');
      process.env.ENFORCE_ORIGIN_PROXY_SECRET = 'false';

      // 5. Expanded firewall blocks sensitive root & config files
      for (const forbiddenPath of ['/Dockerfile', '/storage.rules', '/firebase-applet-config.json', '/functions/api/[[path]].js', '/deploy/netlify.cutover.toml', '/_redirects']) {
        const fwRes = await httpRequest(port, 'GET', forbiddenPath);
        assert.strictEqual(fwRes.status, 403, `Firewall must block ${forbiddenPath} with 403, got ${fwRes.status}`);
      }
    } finally {
      server.close();
      process.env.NODE_ENV = prevNodeEnv;
      if (prevProxySecret === undefined) delete process.env.ORIGIN_PROXY_SECRET; else process.env.ORIGIN_PROXY_SECRET = prevProxySecret;
      if (prevEnforce === undefined) delete process.env.ENFORCE_ORIGIN_PROXY_SECRET; else process.env.ENFORCE_ORIGIN_PROXY_SECRET = prevEnforce;
    }
  });

  await test('P3-07: Cloud Run subprocess verifies fail-closed missing JWT_SECRET boot AND API_ONLY=true runtime + clean SIGTERM', async () => {
    // (A) Fail-closed boot when K_SERVICE is set and JWT_SECRET or DEVICE_TOKEN_SECRET is missing
    for (const badEnv of [
      { JWT_SECRET: '', DEVICE_TOKEN_SECRET: 'valid_device_secret_123456' },
      { JWT_SECRET: 'cloud_run_test_jwt_secret_32_bytes_minimum_value', DEVICE_TOKEN_SECRET: '' },
      { JWT_SECRET: 'cloud_run_test_jwt_secret_32_bytes_minimum_value', DEVICE_TOKEN_SECRET: 'valid_device_secret_123456', ORIGIN_PROXY_SECRET: 'too_short' }
    ]) {
      const failExitCode = await new Promise((resolve) => {
        const child = spawn(process.execPath, ['server.js'], {
          cwd: ROOT,
          env: {
            ...process.env,
            NODE_ENV: 'production',
            K_SERVICE: 'billnaw-pos-api',
            API_ONLY: 'true',
            PORT: '0',
            AUTH_TOKEN_SECRET: '',
            SESSION_SECRET: '',
            ...badEnv
          },
          stdio: 'pipe'
        });
        child.on('exit', (code) => resolve(code));
      });
      assert.notStrictEqual(failExitCode, 0, 'Cloud Run production boot MUST fail-closed on missing/weak required secrets');
    }

    // (B) Healthy Cloud Run API_ONLY=true boot on ephemeral port + minimal unauth /api/health + full proxied /api/health + JSON 404 on / + data URL upload parity + clean SIGTERM
    const port = 43000 + Math.floor(Math.random() * 2000);
    const testProxySecret = 'cloud_run_proxy_secret_32_bytes_ok_123456';
    const testAdminSecret = 'cloud_run_admin_secret_32_bytes_ok_123456';
    const testJwtSecret = 'cloud_run_test_jwt_secret_32_bytes_minimum_value';
    const child = spawn(process.execPath, ['server.js'], {
      cwd: ROOT,
      env: {
        ...process.env,
        NODE_ENV: 'production',
        K_SERVICE: 'billnaw-pos-api',
        K_REVISION: 'billnaw-pos-api-00001-xyz',
        API_ONLY: 'true',
        DATA_DIR: '/tmp/billnaw',
        PORT: String(port),
        HOST: '127.0.0.1',
        JWT_SECRET: testJwtSecret,
        DEVICE_TOKEN_SECRET: 'cloud_run_device_secret_1234567890',
        ORIGIN_PROXY_SECRET: testProxySecret,
        ADMIN_SECRET: testAdminSecret,
        REQUIRE_SIGNED_STAFF_TOKEN: 'true',
        ENABLE_DEMO_ACCOUNT: 'false'
      },
      stdio: ['ignore', 'pipe', 'pipe']
    });

    try {
      let ready = false;
      for (let i = 0; i < 40; i++) {
        await new Promise(r => setTimeout(r, 150));
        try {
          // Public /api/health (even with X-Proxy-Secret from Cloudflare Pages) returns minimal status without leaking internals
          const pubRes = await httpRequest(port, 'GET', '/api/health', { 'x-proxy-secret': testProxySecret });
          if (pubRes.status === 200) {
            assert.strictEqual(pubRes.json.status, 'ok');
            assert.strictEqual(pubRes.json.service, undefined, 'Public prod /api/health must not expose K_SERVICE');
            assert.strictEqual(pubRes.json.jwtSecretConfigured, undefined, 'Public prod /api/health must not expose secret flags');

            // Operator /api/health with valid x-admin-secret exposes full Cloud Run readiness metadata
            const privRes = await httpRequest(port, 'GET', '/api/health', { 'x-admin-secret': testAdminSecret });
            assert.strictEqual(privRes.status, 200);
            assert.strictEqual(privRes.json.runtime, 'cloud-run');
            assert.strictEqual(privRes.json.service, 'billnaw-pos-api');
            assert.strictEqual(privRes.json.revision, 'billnaw-pos-api-00001-xyz');
            assert.strictEqual(privRes.json.apiOnly, true);
            assert.strictEqual(privRes.json.storageMode, 'tmp-ephemeral');
            assert.strictEqual(privRes.json.netlifyBlobsEnabled, false);
            assert.strictEqual(privRes.json.jwtSecretConfigured, true);
            ready = true;
            break;
          }
        } catch (_) {}
      }
      assert.ok(ready, 'Cloud Run API_ONLY Express server must become healthy on /api/health');

      // Non-API root path must return 404 JSON (never index.html)
      const rootRes = await httpRequest(port, 'GET', '/');
      assert.strictEqual(rootRes.status, 404);
      assert.strictEqual(rootRes.json?.success, false);

      // Food image upload on Cloud Run must return data:image/png;base64,... (never unroutable /uploads/food-images/...)
      const crypto = require('crypto');
      const signJwt = (payload) => {
        const h = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
        const p = Buffer.from(JSON.stringify(payload)).toString('base64url');
        const sig = crypto.createHmac('sha256', testJwtSecret).update(`${h}.${p}`).digest('base64url');
        return `${h}.${p}.${sig}`;
      };
      const shopTok = signJwt({ storeCode: 'SHOP_P3_IMG', role: 'Owner', exp: Math.floor(Date.now() / 1000) + 3600 });
      const staffTok = signJwt({ tokenType: 'staff_session', storeCode: 'SHOP_P3_IMG', role: 'Admin', staffId: '1', exp: Math.floor(Date.now() / 1000) + 3600 });
      // Valid 1x1 PNG binary
      const png1x1B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
      const uploadRes = await httpRequest(
        port,
        'POST',
        '/api/food-images/upload',
        {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${shopTok}`,
          'x-staff-token': staffTok,
          'x-store-code': 'SHOP_P3_IMG',
          'x-proxy-secret': testProxySecret
        },
        JSON.stringify({ dishId: 'paneer1', base64Data: `data:image/png;base64,${png1x1B64}`, mimeType: 'image/png' })
      );
      assert.strictEqual(uploadRes.status, 200, `Cloud Run /api/food-images/upload must succeed, got ${uploadRes.status}: ${uploadRes.text}`);
      assert.ok(String(uploadRes.json?.image?.url || '').startsWith('data:image/png;base64,'), 'Cloud Run upload must return data URL for Cloudflare Pages compatibility');
    } finally {
      child.kill('SIGTERM');
      await new Promise((resolve) => {
        const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch (_) {} resolve(); }, 3000);
        child.once('exit', () => { clearTimeout(t); resolve(); });
      });
    }
  });

  // -------------------------------------------------------------------------
  // SECTION 4: Dockerfile, .dockerignore, Staged Cutover & Runbook Contracts
  // -------------------------------------------------------------------------
  await test('P3-08: Dockerfile & .dockerignore enforce Node 22 slim, USER node, minimal COPY allowlist & exec CMD', () => {
    const dockerfile = fs.readFileSync(path.join(ROOT, 'Dockerfile'), 'utf8');
    const dockerignore = fs.readFileSync(path.join(ROOT, '.dockerignore'), 'utf8');
    assert.ok(dockerfile.includes('FROM node:22-slim'));
    assert.ok(dockerfile.includes('npm ci --omit=dev'));
    assert.ok(!/^\s*COPY\s+\.\s+\./m.test(dockerfile), 'Dockerfile must never use wholesale COPY . . instruction');
    assert.ok(dockerfile.includes('COPY server.js ./'));
    assert.ok(dockerfile.includes('COPY server/ ./server/'));
    assert.ok(dockerfile.includes('COPY database/server-functions/ ./database/server-functions/'));
    assert.ok(dockerfile.includes('COPY src/core/ ./src/core/'));
    assert.ok(dockerfile.includes('USER node'));
    assert.ok(dockerfile.includes('CMD ["node", "server.js"]'));
    for (const ignored of ['.git', '.env', 'scratch', 'docs', 'data', 'netlify', 'dist']) {
      assert.ok(dockerignore.includes(ignored), `.dockerignore must exclude ${ignored}`);
    }
  });

  await test('P3-09: Staged Netlify cutover template & dry-run validator enforce strict /api/* -> 200 above /* -> 301 ordering', () => {
    const { validateHttpsOrigin, renderCutoverToml, applyCutover } = require(path.join(ROOT, 'scripts', 'apply-netlify-cutover.cjs'));
    assert.throws(() => validateHttpsOrigin('http://billnaw-pos-api-as.a.run.app', 'backend'));
    assert.throws(() => validateHttpsOrigin('https://billnaw-pos-api-as.a.run.app/', 'backend'));
    assert.throws(() => validateHttpsOrigin('https://127.0.0.1', 'backend'));
    assert.throws(() => validateHttpsOrigin('https://localhost', 'backend'));

    const { rendered } = renderCutoverToml({
      backendUrl: 'https://billnaw-pos-api-abc-as.a.run.app'
    });
    assert.ok(rendered.includes('to = "https://billnaw-pos-api-abc-as.a.run.app/api/:splat"'));
    assert.ok(rendered.includes('to = "https://billnawpos.pages.dev/:splat"'));
    assert.ok(rendered.indexOf('from = "/api/*"') < rendered.indexOf('from = "/sw.js"'));
    assert.ok(rendered.indexOf('from = "/sw.js"') < rendered.indexOf('from = "/*"'));

    const liveBefore = fs.readFileSync(path.join(ROOT, 'netlify.toml'), 'utf8');
    const dryRes = applyCutover({
      backendUrl: 'https://billnaw-pos-api-abc-as.a.run.app',
      pagesUrl: 'https://billnawpos.pages.dev',
      apply: false
    });
    assert.strictEqual(dryRes.applied, false);
    assert.strictEqual(fs.readFileSync(path.join(ROOT, 'netlify.toml'), 'utf8'), liveBefore, 'Dry-run must not modify live netlify.toml');
    assert.ok(fs.existsSync(path.join(ROOT, 'docs', 'PRIORITY3_CLOUDRUN_PAGES_RUNBOOK.md')));
    const ps1 = fs.readFileSync(path.join(ROOT, 'deploy', 'cloudrun-deploy.ps1'), 'utf8');
    const sh = fs.readFileSync(path.join(ROOT, 'deploy', 'cloudrun-deploy.sh'), 'utf8');
    assert.ok(ps1.includes('--service-account=$ServiceAccount') && ps1.includes('--env-vars-file=$tmpEnvFile') && ps1.includes('IncludeResendSecret'), 'cloudrun-deploy.ps1 must use dedicated SA, YAML env-vars-file, and opt-in Resend secret');
    assert.ok(sh.includes('--service-account="${SERVICE_ACCOUNT}"') && sh.includes('INCLUDE_RESEND_SECRET'), 'cloudrun-deploy.sh must use dedicated SA and opt-in Resend secret');
  });

  console.log(`\n====================================================================`);
  console.log(`📊 PRIORITY 3 TEST SUMMARY: ${passed} Passed, ${failed} Failed`);
  console.log(`====================================================================\n`);
  process.exit(failed > 0 ? 1 : 0);
})();
