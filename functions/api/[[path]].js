// functions/api/[[path]].js — Cloudflare Pages Function Same-Origin API Proxy -> Google Cloud Run
// Routes all /api/* traffic from billnawcafepos.pages.dev to the Node 22 Express backend on Cloud Run.
// Hardened against SSRF, open-proxy, path traversal, redirect chains, header spoofing, and edge caching.

const ALLOWED_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
const MAX_BODY_BYTES = 12 * 1024 * 1024; // 12 MB (matches server.js express.json limit)
const DEFAULT_TIMEOUT_MS = 28000;
const AI_OCR_TIMEOUT_MS = 50000;

const AI_EXTENDED_TIMEOUT_PATHS = new Set([
  '/api/extract-menu',
  '/api/menu/ocr',
  '/api/gemini',
  '/api/ai/scan-menu',
  '/api/menu/scan',
  '/api/scan-menu',
  '/api/food-images/generate',
  '/api/generate-image'
]);

const REQUEST_HEADER_ALLOWLIST = new Set([
  'authorization',
  'x-auth-token',
  'x-staff-token',
  'x-staff-role',
  'x-staff-id',
  'x-shop-id',
  'x-shop-email',
  'x-store-code',
  'x-client-id',
  'x-session-token',
  'x-gemini-api-key',
  'x-api-key',
  'if-none-match',
  'if-modified-since',
  'cache-control',
  'pragma',
  'content-type',
  'accept',
  'x-requested-with',
  'user-agent',
  'sec-ch-ua-platform',
  'origin'
]);

const RESPONSE_HEADER_ALLOWLIST = new Set([
  'content-type',
  'content-disposition',
  'etag',
  'cache-control',
  'vary',
  'retry-after',
  'x-refreshed-token',
  'x-refreshed-staff-token',
  'x-staff-token-invalid',
  'access-control-allow-origin',
  'access-control-allow-methods',
  'access-control-allow-headers',
  'access-control-expose-headers',
  'access-control-max-age'
]);

const CLOUD_RUN_HOST_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9-]+)*\.run\.app$/i;
const IPV4_RE = /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)$/;
const IPV6_STRICT_RE = /^(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4}$|^((?:[0-9a-f]{1,4}:){0,6}[0-9a-f]{1,4})?::((?:[0-9a-f]{1,4}:){0,6}[0-9a-f]{1,4})?$/i;

function isValidSingleIp(val) {
  if (!val || typeof val !== 'string') return false;
  const clean = val.trim();
  if (!clean || /[\s,\r\n]/.test(clean)) return false;
  if (IPV4_RE.test(clean)) return true;
  if (clean.includes(':') && clean.length <= 45 && !clean.includes(':::') && IPV6_STRICT_RE.test(clean)) {
    return clean !== '::' && (clean.split('::').length <= 2);
  }
  return false;
}

function applyBaselineSecurityHeaders(headers) {
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('X-Frame-Options', 'DENY');
  headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  headers.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  headers.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
}

function makeJsonError(status, error, code, requestId) {
  const headers = new Headers({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  applyBaselineSecurityHeaders(headers);
  return new Response(
    JSON.stringify({ success: false, error, code, requestId }),
    { status, headers }
  );
}

/**
 * Strictly validates the configured Cloud Run upstream origin to prevent SSRF / open-proxy.
 */
export function validateUpstreamOrigin(rawOrigin, allowedOriginsCsv = '') {
  const clean = String(rawOrigin || '').trim().replace(/\/+$/, '');
  if (!clean) return { valid: false, reason: 'missing' };

  let parsed;
  try {
    parsed = new URL(clean);
  } catch (_) {
    return { valid: false, reason: 'malformed' };
  }

  if (parsed.protocol !== 'https:') return { valid: false, reason: 'non_https' };
  if (parsed.username || parsed.password) return { valid: false, reason: 'credentials_forbidden' };
  if (parsed.port) return { valid: false, reason: 'custom_port_forbidden' };
  if (parsed.pathname !== '/' || parsed.search || parsed.hash) {
    return { valid: false, reason: 'must_be_bare_origin' };
  }

  const host = parsed.hostname.toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.') || IPV4_RE.test(host) || host.includes(':')) {
    return { valid: false, reason: 'invalid_host' };
  }

  const explicitAllowlist = String(allowedOriginsCsv || '')
    .split(',')
    .map(s => s.trim().replace(/\/+$/, '').toLowerCase())
    .filter(Boolean);

  if (explicitAllowlist.length > 0) {
    if (!explicitAllowlist.includes(parsed.origin.toLowerCase())) {
      return { valid: false, reason: 'not_in_allowlist' };
    }
    return { valid: true, origin: parsed.origin };
  }

  if (!CLOUD_RUN_HOST_RE.test(host)) {
    return { valid: false, reason: 'host_not_cloud_run' };
  }
  return { valid: true, origin: parsed.origin };
}

/**
 * Validates incoming pathname strictly starts with /api/ and contains no traversal or encoding smuggling.
 */
export function validateApiPath(rawPathname) {
  const raw = String(rawPathname || '');
  if (raw !== '/api' && !raw.startsWith('/api/')) {
    return { valid: false, reason: 'non_api_path' };
  }
  if (raw.startsWith('//') || raw.includes('//')) {
    return { valid: false, reason: 'double_slash' };
  }
  const lowerRaw = raw.toLowerCase();
  if (
    raw.includes('\0') ||
    raw.includes('\\') ||
    raw.includes('..') ||
    /[\x00-\x1f\x7f]/.test(raw) ||
    lowerRaw.includes('%2e') ||
    lowerRaw.includes('%2f') ||
    lowerRaw.includes('%5c') ||
    lowerRaw.includes('%25') ||
    lowerRaw.includes('%00')
  ) {
    return { valid: false, reason: 'traversal_or_smuggling' };
  }

  let decoded;
  try {
    decoded = decodeURIComponent(raw);
  } catch (_) {
    return { valid: false, reason: 'malformed_encoding' };
  }
  if (
    decoded.includes('\0') ||
    decoded.includes('\\') ||
    decoded.includes('..') ||
    /[\x00-\x1f\x7f]/.test(decoded) ||
    decoded.includes('//')
  ) {
    return { valid: false, reason: 'decoded_traversal' };
  }
  return { valid: true, pathname: raw };
}

/**
 * Builds strict allowlisted headers for upstream Cloud Run request.
 */
export function buildForwardHeaders(request, reqUrl, env = {}) {
  const out = new Headers();

  // RFC 9110 §7.6.1: strip any headers named in Connection in addition to non-allowlisted headers
  const connectionTokens = new Set(
    String(request.headers.get('connection') || '')
      .split(',')
      .map(s => s.trim().toLowerCase())
      .filter(Boolean)
  );

  const allowAdminSecret = String(env.ALLOW_PROXY_ADMIN_SECRET || '').trim().toLowerCase() === 'true';

  for (const [key, value] of request.headers.entries()) {
    const lk = key.toLowerCase();
    if (connectionTokens.has(lk)) continue;
    if (lk === 'x-admin-secret') {
      if (allowAdminSecret) out.set(lk, value);
      continue;
    }
    if (REQUEST_HEADER_ALLOWLIST.has(lk)) {
      out.set(lk, value);
    }
  }

  // Overwrite X-Forwarded-For with Cloudflare's authenticated client IP (never append spoofed client XFF)
  const cfIp = request.headers.get('cf-connecting-ip') || request.headers.get('CF-Connecting-IP') || '';
  if (isValidSingleIp(cfIp)) {
    out.set('x-forwarded-for', cfIp.trim());
  }
  out.set('x-forwarded-host', reqUrl.host);
  out.set('x-forwarded-proto', 'https');

  // Attach shared proxy secret so Cloud Run can safely trust the 2-hop client IP without spoofing risk
  const proxySecret = String(env.ORIGIN_PROXY_SECRET || '').trim();
  if (proxySecret) {
    out.set('x-proxy-secret', proxySecret);
  }

  return out;
}

/**
 * Copies only safe allowlisted response headers back to the browser client.
 * Explicitly drops content-encoding & content-length (Workers fetch auto-decompresses).
 */
export function buildClientResponseHeaders(upstreamHeaders) {
  const out = new Headers();
  if (upstreamHeaders && typeof upstreamHeaders.forEach === 'function') {
    upstreamHeaders.forEach((value, key) => {
      const lk = key.toLowerCase();
      if (RESPONSE_HEADER_ALLOWLIST.has(lk)) {
        out.set(lk, value);
      }
    });
  }
  // Always enforce no-store on proxied /api/* responses (Pages _headers does not apply to Functions)
  out.set('cache-control', 'no-store');
  applyBaselineSecurityHeaders(out);
  return out;
}

/**
 * Streams request body with strict incremental MAX_BODY_BYTES cap so chunked / spoofed-length
 * payloads can never OOM a Cloudflare Worker isolate before returning HTTP 413.
 */
async function readBodyWithLimit(request, maxBytes) {
  if (!request.body || typeof request.body.getReader !== 'function') {
    const ab = await request.arrayBuffer();
    if (ab.byteLength > maxBytes) {
      const err = new Error('PAYLOAD_TOO_LARGE');
      err.code = 'PAYLOAD_TOO_LARGE';
      throw err;
    }
    return new Uint8Array(ab);
  }

  const reader = request.body.getReader();
  const chunks = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
      totalBytes += chunk.byteLength;
      if (totalBytes > maxBytes) {
        try { await reader.cancel(); } catch (_) {}
        const err = new Error('PAYLOAD_TOO_LARGE');
        err.code = 'PAYLOAD_TOO_LARGE';
        throw err;
      }
      chunks.push(chunk);
    }
  } finally {
    try { reader.releaseLock(); } catch (_) {}
  }

  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }
  return merged;
}

export async function onRequest(context) {
  const { request, env = {} } = context;
  const requestId = (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function')
    ? crypto.randomUUID()
    : `req_${Date.now().toString(36)}`;

  const method = String(request.method || 'GET').toUpperCase();
  if (!ALLOWED_METHODS.has(method)) {
    return makeJsonError(405, 'Method not allowed.', 'METHOD_NOT_ALLOWED', requestId);
  }

  const rawOrigin = env.CLOUD_RUN_API_ORIGIN || env.BACKEND_ORIGIN || '';
  const originCheck = validateUpstreamOrigin(rawOrigin, env.CLOUD_RUN_ALLOWED_ORIGINS || '');
  if (!originCheck.valid) {
    return makeJsonError(503, 'Upstream API origin not configured.', 'UPSTREAM_MISCONFIGURED', requestId);
  }

  let reqUrl;
  try {
    reqUrl = new URL(request.url);
  } catch (_) {
    return makeJsonError(400, 'Malformed request URL.', 'BAD_REQUEST', requestId);
  }

  const pathCheck = validateApiPath(reqUrl.pathname);
  if (!pathCheck.valid) {
    return makeJsonError(400, 'Invalid API request path.', 'INVALID_API_PATH', requestId);
  }

  let upstreamUrl;
  try {
    upstreamUrl = new URL(pathCheck.pathname + reqUrl.search, originCheck.origin);
  } catch (_) {
    return makeJsonError(400, 'Failed to construct upstream URL.', 'BAD_REQUEST', requestId);
  }

  // Post-construction SSRF guard
  if (
    upstreamUrl.origin !== originCheck.origin ||
    upstreamUrl.protocol !== 'https:' ||
    (upstreamUrl.pathname !== '/api' && !upstreamUrl.pathname.startsWith('/api/'))
  ) {
    return makeJsonError(400, 'Invalid upstream target.', 'INVALID_UPSTREAM_TARGET', requestId);
  }

  const hasBody = method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS';
  let bodyBytes = undefined;
  if (hasBody) {
    const contentLenHeader = Number(request.headers.get('content-length') || 0);
    if (Number.isFinite(contentLenHeader) && contentLenHeader > MAX_BODY_BYTES) {
      return makeJsonError(413, 'Request payload exceeds 12 MB limit.', 'PAYLOAD_TOO_LARGE', requestId);
    }
    try {
      bodyBytes = await readBodyWithLimit(request, MAX_BODY_BYTES);
    } catch (readErr) {
      if (readErr && readErr.code === 'PAYLOAD_TOO_LARGE') {
        return makeJsonError(413, 'Request payload exceeds 12 MB limit.', 'PAYLOAD_TOO_LARGE', requestId);
      }
      return makeJsonError(400, 'Failed to read request body.', 'INVALID_BODY', requestId);
    }
  }

  const forwardHeaders = buildForwardHeaders(request, reqUrl, env);

  const normalizedPath = pathCheck.pathname.toLowerCase().replace(/\/+$/, '');
  const configuredTimeout = Number(env.PROXY_TIMEOUT_MS || 0);
  const baseTimeout = (Number.isFinite(configuredTimeout) && configuredTimeout >= 3000 && configuredTimeout <= 60000)
    ? configuredTimeout
    : DEFAULT_TIMEOUT_MS;
  const timeoutMs = AI_EXTENDED_TIMEOUT_PATHS.has(normalizedPath)
    ? Math.max(baseTimeout, AI_OCR_TIMEOUT_MS)
    : baseTimeout;

  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;

  try {
    const upstreamRes = await fetch(upstreamUrl.toString(), {
      method,
      headers: forwardHeaders,
      body: (hasBody && bodyBytes && bodyBytes.byteLength > 0) ? bodyBytes : undefined,
      redirect: 'manual',
      signal: controller ? controller.signal : undefined,
      cf: { cacheTtl: 0, cacheEverything: false }
    });

    // Fail closed on upstream 3xx redirects so internal *.run.app locations or external redirect chains never leak
    if (upstreamRes.status >= 300 && upstreamRes.status < 400 && upstreamRes.status !== 304) {
      try { await upstreamRes.body?.cancel?.(); } catch (_) {}
      return makeJsonError(502, 'Upstream redirect rejected.', 'UPSTREAM_REDIRECT_BLOCKED', requestId);
    }

    const respHeaders = buildClientResponseHeaders(upstreamRes.headers);
    if (upstreamRes.status === 204 || upstreamRes.status === 304) {
      return new Response(null, { status: upstreamRes.status, headers: respHeaders });
    }

    return new Response(upstreamRes.body, {
      status: upstreamRes.status,
      headers: respHeaders
    });
  } catch (err) {
    if (err && (err.name === 'AbortError' || err.name === 'TimeoutError')) {
      return makeJsonError(504, 'Upstream API request timed out.', 'UPSTREAM_TIMEOUT', requestId);
    }
    return makeJsonError(502, 'Upstream API service unavailable.', 'UPSTREAM_BAD_GATEWAY', requestId);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
