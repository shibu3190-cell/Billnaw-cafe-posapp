// server.js - Secure Modular Full-Stack Backend
// Protects sensitive keys (Gemini API, Google Sheets webhooks, Cloud credentials) on server.
// Serves static client files and exposes protected REST API endpoints.

import express from 'express';
import path from 'path';
import os from 'os';
import fs from 'fs';
import crypto from 'crypto';
import net from 'net';
import { fileURLToPath } from 'url';
import { CONFIG } from './server/config.js';
import {
  extractMenuFromDocument,
  generateMenuItemImage,
  getCuratedFoodPhotoServer,
  searchDishFoodImages,
  generateMarketingCampaign,
  isGeminiKeyOperational,
  verifyGeminiKeyDetailed,
  invalidateGeminiKeyCache,
  clearGeminiCaches,
  resolveGeminiApiKey,
  generateImagenFoodImage,
  sanitizeErrorForClient,
  validateFoodImageGenRequest,
  checkFoodImageRateLimit
} from './server/gemini-service.js';
import { relayGoogleSheetsAction } from './server/sheets-service.js';
import { getShopStatus, getPublicClientConfig, createShopExportBundle, validateShopImportBundle, syncStoreToFirestoreREST, findExistingStoreByOwnerEmailREST, getStoreAuthStateFromFirestoreREST, getStoreFromFirestoreREST, deleteStaffFromFirestoreREST, getInvoicesFromFirestoreREST, getReportsFromFirestoreREST, resolveReportsForRole, sanitizeStoreDataForRole, filterInvoicesForRole, getStoreCollectionName, getStoreStateFromPersistentCache, getFirestoreAuthHeaders, stripCredentialsFromStorePayload, upsertTenantDeviceDoc, upsertTenantSessionDoc, upsertStaffSessionPresenceDoc, voidInvoiceWithAuditInFirestore } from './server/sync-service.js';
import { checkAiQuotaAndKey, recordSuccessfulAiUsage, getClientQuotaInfo, updateClientProfileData, releaseAiQuotaSlot, normalizeShopId, getClientProfileData, getCurrentYearMonth } from './server/quota-service.js';
import { parseMenuFromText } from './server/menu-parser.js';
import {
  sendOtp,
  sendOtpAsync,
  verifyOtp,
  verifyOtpAsync,
  verifyAndConsumeOtpRecordAsync,
  registerUser,
  loginWithPassword,
  verifySession,
  logoutSession,
  listActiveSessions,
  revokeSession,
  revokeSessionsForStore,
  revokeSessionsForUser,
  resetStoreCloudData,
  requestAdminPinResetOtp,
  resetAdminPinWithOtp,
  resetAdminPinWithOtpAsync,
  requestPasswordResetOtp,
  resetPasswordWithOtp,
  resetPasswordWithOtpAsync,
  getShopRecord,
  generateStoreCode,
  generateLegacyStoreCodes,
  hasAuthUser,
  rollbackOtpVerification,
  rebindOtpVerificationStoreCode,
  normalizeEmail,
  isValidEmail,
  normalizeBackendRole,
  createSignedAuthToken,
  createFirebaseCustomToken,
  verifySignedAuthToken,
  verifyStaffSessionToken,
  verifyTenantAuthorization,
  hasRolePermission,
  verifyEndpointAccess,
  issueStaffSessionTokenForStore,
  completeStaffFirstLoginPinForStore,
  isTrivialPinServer,
  flushAuthStoreWrites,
  checkRateLimit,
  enforceTenantRbac,
  computeSlidingTokenRefreshes,
  resolveAndValidateNetworkPrinterTarget,
  validateGoogleSheetsWebhookUrl,
  verifyAdminSecretHeader,
  isProductionRuntime
} from './server/auth-service.js';
import { getShopSubscription, updateShopSubscription, validateSubscriptionTransition } from './server/subscription-service.js';
import { executeValidateDeviceAndLogin } from './database/server-functions/device-security.js';
import { getDbClient } from './src/core/db-client.js';
import {
  getInventorySnapshot,
  getRawMaterials,
  addRawMaterial,
  updateRawMaterial,
  deleteRawMaterial,
  updateRawMaterialStock,
  updateRawMaterialPrice,
  getSubRecipes,
  saveSubRecipe,
  deleteSubRecipe,
  produceMorningBatch,
  getDishRecipes,
  deleteDishRecipe,
  deductOrderInventory,
  deductOrdersBatch,
  adjustOrderInventoryDelta,
  calculateDishCosting,
  getTransfers,
  createTransfer,
  receiveTransfer,
  getPurchaseOrders,
  createPurchaseOrder,
  updatePurchaseOrderStatus,
  getPredictiveForecast,
  logWastage,
  getWastageHistory,
  performStockAudit,
  saveDishRecipe,
  updateAlertThreshold,
  recordRestockExpense,
  getApproxAutoFill,
  getRestockExpenses,
  ensureTenantInventoryHydrated,
  persistTenantInventoryOrThrow,
  executeTenantInventoryRead,
  executeTenantInventoryMutation
} from './server/inventory-service.js';

import { runDailyDataRetentionRoutine } from './database/server-functions/retention-lifecycle.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Synchronize modular stylesheets from css/ into style.css ONLY in non-production local dev
// (Production builds run `npm run build` at build time so Cloud Run cold boots stay non-blocking)
if (!isProductionRuntime()) {
  try {
    const cssDir = path.join(__dirname, 'css');
    if (fs.existsSync(cssDir)) {
      const { bundleStylesheets } = await import('./scripts/bundle-css.cjs');
      bundleStylesheets();
    }
  } catch (bundleErr) {
    console.warn('[CSS Bundler] Startup note:', bundleErr.message);
  }
}

let serverInstance = null;

// Global Process Exception & Rejection Handlers for Server Resilience
process.on('unhandledRejection', (reason, promise) => {
  const ts = new Date().toISOString();
  console.error(`[${ts}] [Server Unhandled Rejection] Reason:`, reason);
  if (reason && reason.stack) {
    console.error(`[${ts}] [Server Unhandled Rejection Stack]:`, reason.stack);
  }
});

process.on('uncaughtException', (err, origin) => {
  const ts = new Date().toISOString();
  console.error(`[${ts}] [Server Uncaught Exception] Origin: ${origin}, Error:`, err);
  if (err && err.stack) {
    console.error(`[${ts}] [Server Uncaught Exception Stack]:`, err.stack);
  }
  const failSafeTimer = setTimeout(() => {
    process.exit(1);
  }, 1500);
  if (typeof failSafeTimer.unref === 'function') failSafeTimer.unref();
  try {
    if (serverInstance && typeof serverInstance.close === 'function') {
      serverInstance.close(() => {});
    }
  } catch (_) {}
  Promise.resolve(flushAuthStoreWrites())
    .catch(() => {})
    .finally(() => {
      clearTimeout(failSafeTimer);
      process.exit(1);
    });
});

// Persistent Disk Storage for Food Images & Offloaded Reports (reports stored outside public /uploads)
const isCloudRunOrServerless = Boolean(
  process.env.NETLIFY ||
  process.env.AWS_LAMBDA_FUNCTION_NAME ||
  process.env.LAMBDA_TASK_ROOT ||
  process.env.K_SERVICE ||
  process.env.K_REVISION
);
const RUNTIME_DATA_DIR = process.env.DATA_DIR || (isCloudRunOrServerless ? '/tmp/billnaw' : __dirname);
const uploadsDir = path.join(RUNTIME_DATA_DIR, 'uploads');
const uploadsFoodImagesDir = path.join(uploadsDir, 'food-images');
const uploadsReportsDir = path.resolve(RUNTIME_DATA_DIR, 'data', 'reports');
try {
  fs.mkdirSync(uploadsFoodImagesDir, { recursive: true });
  fs.mkdirSync(uploadsReportsDir, { recursive: true });
} catch (e) {
  console.warn('[Storage] Could not create uploads directories:', e.message);
}

let isShuttingDown = false;
const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);

function _timingSafeSecretEqual(candidate, expected) {
  if (!candidate || !expected || typeof candidate !== 'string' || typeof expected !== 'string') return false;
  const hashA = crypto.createHash('sha256').update(candidate).digest();
  const hashB = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

function hasValidOriginProxySecret(req) {
  const expected = String(process.env.ORIGIN_PROXY_SECRET || '').trim();
  if (!expected) return false;
  const provided = String(req.headers['x-proxy-secret'] || '').trim();
  return _timingSafeSecretEqual(provided, expected);
}

function _isValidSingleIp(rawIp) {
  if (!rawIp || typeof rawIp !== 'string') return false;
  const clean = rawIp.trim().replace(/^::ffff:/i, '');
  return net.isIP(clean) !== 0;
}

function resolveTrustedClientIp(req) {
  // Behind Cloudflare Pages Function -> Cloud Run GFE (2 proxy hops), trust the
  // Cloudflare-injected client IP ONLY when X-Proxy-Secret matches ORIGIN_PROXY_SECRET.
  // Never trust arbitrary client-supplied X-Forwarded-For on direct *.run.app calls.
  if (hasValidOriginProxySecret(req)) {
    const rawXff = String(req.headers['x-forwarded-for'] || '');
    const parts = rawXff.split(',').map(s => s.trim()).filter(Boolean);
    if (parts.length >= 1 && _isValidSingleIp(parts[0])) {
      return parts[0].replace(/^::ffff:/i, '');
    }
  }
  const expressIp = String(req.ip || '').trim();
  if (expressIp) return expressIp.replace(/^::ffff:/i, '');
  const sockIp = String(req.socket?.remoteAddress || '').trim();
  return sockIp ? sockIp.replace(/^::ffff:/i, '') : 'client';
}

// Explicit CORS Allowlist Middleware (Cloud Run + Cloudflare Pages + Capacitor APK ready)
function isAllowedCorsOrigin(origin) {
  if (!origin || typeof origin !== 'string') return false;
  const cleanOrigin = origin.trim().replace(/\/+$/, '');
  const envOrigins = String(process.env.ALLOWED_ORIGINS || process.env.CORS_ALLOWED_ORIGINS || '')
    .split(',')
    .map(s => s.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  if (envOrigins.includes(cleanOrigin)) return true;

  const siteOrigins = [
    process.env.PUBLIC_ORIGIN,
    process.env.PAGES_SITE_URL,
    process.env.CLOUDFLARE_PAGES_URL,
    process.env.NETLIFY_SITE_URL,
    process.env.URL,
    process.env.DEPLOY_PRIME_URL
  ]
    .map(s => String(s || '').trim().replace(/\/+$/, ''))
    .filter(Boolean);
  if (siteOrigins.includes(cleanOrigin)) return true;

  try {
    const parsed = new URL(cleanOrigin);
    const host = parsed.hostname.toLowerCase();
    // Allow Capacitor native shell origins always; allow plain http://localhost only outside production
    if (parsed.protocol === 'capacitor:' && host === 'localhost') {
      return true;
    }
    if (parsed.protocol === 'https:' && (host === 'localhost' || host === '127.0.0.1')) {
      return true;
    }
    if (!isProductionRuntime() && parsed.protocol === 'http:' && (host === 'localhost' || host === '127.0.0.1')) {
      return true;
    }
    // Allow official Billnaw hosted Netlify / Cloudflare Pages origins
    if (parsed.protocol === 'https:' && (host === 'billnawcafepos.netlify.app' || host.endsWith('.billnawpos.pages.dev') || host === 'billnawpos.pages.dev')) {
      return true;
    }
  } catch (_) {}
  return false;
}

app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && isAllowedCorsOrigin(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.vary('Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, PATCH, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With, If-None-Match, Cache-Control, Pragma, x-shop-id, x-shop-email, x-store-code, x-client-id, x-auth-token, x-staff-token, x-staff-role, x-staff-id, x-session-token, x-gemini-api-key, x-api-key, x-admin-secret');
    res.setHeader('Access-Control-Expose-Headers', 'x-refreshed-token, x-refreshed-staff-token, x-staff-token-invalid, ETag, Retry-After, Authorization, Content-Type');
  }
  if (req.method === 'OPTIONS') {
    if (origin && !isAllowedCorsOrigin(origin)) {
      return res.status(403).json({ success: false, error: 'CORS origin not allowed.' });
    }
    res.setHeader('Access-Control-Max-Age', '86400');
    return res.status(204).end();
  }
  next();
});

function sendSafe500(res, err, fallbackMessage = 'Internal Server Error') {
  if (err) {
    console.error(`[API 500] ${fallbackMessage}:`, err?.message || err);
  }
  const safeError = isProductionRuntime()
    ? fallbackMessage
    : ((err && err.message) ? err.message : fallbackMessage);
  return res.status(500).json({ success: false, error: safeError });
}

// Optional strict origin-proxy enforcement for post-cutover Cloud Run lockdown
app.use('/api', (req, res, next) => {
  if (String(process.env.ENFORCE_ORIGIN_PROXY_SECRET || '').trim().toLowerCase() !== 'true') return next();
  const cleanApiPath = String(req.path || '').toLowerCase();
  if (cleanApiPath === '/health' || cleanApiPath === '/version') return next();
  if (!hasValidOriginProxySecret(req)) {
    return res.status(403).json({ success: false, error: 'Direct origin access forbidden.' });
  }
  next();
});

// Security Headers Middleware
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-XSS-Protection', '1; mode=block');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  if (isProductionRuntime()) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  next();
});

// Firewall / Information Disclosure Protection Middleware
// Strictly forbid direct static access to server code, database files, test scratch, and secrets
app.use((req, res, next) => {
  const rawTarget = String(req.originalUrl || req.url || req.path || '').split('?')[0];
  let decodedPath;
  try {
    decodedPath = decodeURIComponent(req.path || '/');
  } catch (_) {
    return res.status(400).json({ error: 'Malformed request path' });
  }
  const lowerRaw = rawTarget.toLowerCase();
  if (
    decodedPath.includes('\0') ||
    decodedPath.includes('\\') ||
    /[\x00-\x1f\x7f]/.test(rawTarget) ||
    /[\x00-\x1f\x7f]/.test(decodedPath) ||
    rawTarget.includes('..') ||
    lowerRaw.includes('%2e') ||
    lowerRaw.includes('%2f') ||
    lowerRaw.includes('%5c') ||
    lowerRaw.includes('%25') ||
    lowerRaw.includes('%00') ||
    decodedPath.includes('..')
  ) {
    return res.status(403).json({ error: 'Access forbidden: Protected system resource' });
  }
  const normPath = path.posix.resolve('/', decodedPath.replace(/\/+/g, '/')).toLowerCase();
  if (normPath === '/api' || normPath.startsWith('/api/')) return next();
  if (
    normPath.startsWith('/server') ||
    normPath.startsWith('/data') ||
    normPath.startsWith('/database') ||
    normPath.startsWith('/scratch') ||
    normPath.startsWith('/scripts') ||
    normPath.startsWith('/netlify') ||
    normPath.startsWith('/functions') ||
    normPath.startsWith('/deploy') ||
    normPath.startsWith('/docs') ||
    normPath.startsWith('/design-system') ||
    normPath.startsWith('/node_modules') ||
    normPath.startsWith('/uploads/reports') ||
    normPath.startsWith('/.') ||
    normPath === '/package.json' ||
    normPath === '/package-lock.json' ||
    normPath === '/capacitor.config.json' ||
    normPath === '/firebase.json' ||
    normPath === '/firebase-applet-config.json' ||
    normPath === '/firebase-blueprint.json' ||
    normPath === '/firestore.rules' ||
    normPath === '/firestore.indexes.json' ||
    normPath === '/storage.rules' ||
    normPath === '/metadata.json' ||
    normPath === '/theme.palette.suggested.json' ||
    normPath === '/netlify.toml' ||
    normPath === '/wrangler.toml' ||
    normPath === '/_redirects' ||
    normPath === '/_headers' ||
    normPath === '/_routes.json' ||
    normPath === '/dockerfile' ||
    normPath.endsWith('.cjs') ||
    normPath.endsWith('.md') ||
    normPath.includes('auth_store') ||
    normPath.includes('.env') ||
    normPath.includes('.git')
  ) {
    return res.status(403).json({ error: 'Access forbidden: Protected system resource' });
  }
  next();
});

app.use(express.json({ limit: '12mb' }));
app.use(express.urlencoded({ extended: true, limit: '12mb' }));

// Health check endpoint — single-source version loaded from package.json
const APP_BUILD_TIMESTAMP = Date.now().toString();
let APP_VERSION = "4.5.3";
let APP_ASSET_VER = "3015";
try {
  const pkgJson = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8'));
  if (pkgJson && pkgJson.version) APP_VERSION = String(pkgJson.version).trim();
  if (pkgJson && pkgJson.assetVer) APP_ASSET_VER = String(pkgJson.assetVer).trim();
} catch (_) {}

app.get('/api/version', (req, res) => {
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.json({
    version: APP_VERSION,
    assetVer: APP_ASSET_VER,
    requiresCleanResync: false,
    buildTime: APP_BUILD_TIMESTAMP,
    subscription: {
      plan: 'billnaw Pro',
      status: 'active',
      isFree: true,
      validUntil: 'Lifetime / Free Tier',
      features: [
        'Unlimited Orders & Invoices',
        'Real-Time Firebase Multi-Terminal Sync',
        'Offline PWA Support',
        'Customer Loyalty Directory & Ledger',
        'Kitchen KOT Printing',
        'Thermal Receipt & Dynamic UPI QR',
        'AI Menu OCR Scanner'
      ]
    }
  });
});

function guardRoute(req, res, options = {}) {
  const auth = enforceTenantRbac(req, { allowGracefulMigration: false, ...options });
  if (!auth.authorized) {
    if (auth.staffTokenInvalid) {
      res.setHeader('x-staff-token-invalid', '1');
    }
    res.status(auth.status || 401).json({
      success: false,
      ...(auth.reason ? { reason: auth.reason } : {}),
      error: auth.error || 'Access denied.'
    });
    return null;
  }
  if (auth.refreshedToken) {
    res.setHeader('x-refreshed-token', auth.refreshedToken);
  }
  if (auth.refreshedStaffToken) {
    res.setHeader('x-refreshed-staff-token', auth.refreshedStaffToken);
  }
  return {
    ...auth,
    isAdminSecret: Boolean(auth.viaAdminSecret)
  };
}

app.get('/api/health', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (isShuttingDown) {
    return res.status(503).json({ status: 'shutting_down', version: APP_VERSION });
  }
  const showDiag = process.env.NODE_ENV === 'test' || process.env.NODE_ENV === 'development';
  const showRuntimeDetails = showDiag || verifyAdminSecretHeader(req.headers['x-admin-secret']);
  const payload = {
    status: 'ok',
    version: APP_VERSION
  };
  if (showRuntimeDetails) {
    const runtime = (process.env.K_SERVICE || process.env.K_REVISION)
      ? 'cloud-run'
      : (process.env.NETLIFY ? 'netlify' : 'node');
    const isApiOnly = process.env.API_ONLY === 'true' || (runtime === 'cloud-run' && process.env.SERVE_STATIC !== 'true');
    payload.buildTime = APP_BUILD_TIMESTAMP;
    payload.serverTime = new Date().toISOString();
    payload.runtime = runtime;
    payload.service = process.env.K_SERVICE || null;
    payload.revision = process.env.K_REVISION || null;
    payload.uptimeSec = Math.floor(process.uptime());
    payload.apiOnly = isApiOnly;
    payload.storageMode = isCloudRunOrServerless ? 'tmp-ephemeral' : 'local-disk';
    payload.netlifyBlobsEnabled = Boolean(process.env.NETLIFY);
    payload.jwtSecretConfigured = CONFIG.jwtSecret.length >= 16;
    payload.firebaseAuthConfigured = Boolean(process.env.FIREBASE_SERVICE_ACCOUNT_JSON || (process.env.FIREBASE_CLIENT_EMAIL && process.env.FIREBASE_PRIVATE_KEY));
    payload.geminiConfigured = Boolean(CONFIG.gemini.apiKey);
    payload.sheetsConfigured = Boolean(CONFIG.sheets.defaultWebhookUrl);
  }
  if (showDiag) {
    payload.geminiKeySource = process.env.GEMINI_API_KEY2 ? 'GEMINI_API_KEY2 (primary)' : (process.env.GEMINI_API_KEY ? 'GEMINI_API_KEY (fallback)' : 'none');
    payload.firestoreDb = CONFIG.firebase.firestoreDatabaseId;
  }
  res.json(payload);
});

// Safe Client Handshake: Provides runtime client config without exposing private server secrets
app.get('/api/config/client', (req, res) => {
  try {
    const config = getPublicClientConfig();
    res.json(config);
  } catch (err) {
    sendSafe500(res, err, 'Failed to load client config');
  }
});

// Client AI Quota Info: Returns current month usage, limit, and quota remaining (Authenticated & Tenant-Scoped)
app.get('/api/ai/quota', async (req, res) => {
  try {
    const auth = guardRoute(req, res, {
      allowedPermissions: ['manage_menu', 'admin_quota', 'change_settings']
    });
    if (!auth) return;

    const shopId = normalizeShopId(auth.storeCode);
    const quota = await getClientQuotaInfo(shopId);
    const canSeeMaskedKey = auth.isSuperAdmin || hasRolePermission(auth.role, 'change_settings') || hasRolePermission(auth.role, 'admin_quota');
    if (!canSeeMaskedKey && quota && typeof quota === 'object') {
      const { keyMasked: _redactedKey, ...safeQuota } = quota;
      return res.json(safeQuota);
    }
    res.json(quota);
  } catch (err) {
    sendSafe500(res, err, 'Failed to load AI quota');
  }
});

// Admin Client Quota & Custom Key Update Endpoint (Owners may set their own BYOK key; only SuperAdmin sets aiMonthlyLimit)
app.post('/api/admin/client-quota', async (req, res) => {
  try {
    const requestedId = sanitizeTenantStoreCode(req) || '';
    const auth = guardRoute(req, res, {
      targetStoreCode: requestedId || undefined,
      requiredPermission: 'admin_quota',
      requireStoreCode: true
    });
    if (!auth) return;

    const { aiMonthlyLimit, customGeminiKey } = req.body || {};
    const isSuper = Boolean(auth.isSuperAdmin || auth.isAdminSecret);
    const targetId = isSuper
      ? (requestedId && requestedId !== 'PLATFORM' ? requestedId : (auth.storeCode && auth.storeCode !== 'PLATFORM' ? auth.storeCode : ''))
      : auth.storeCode;

    if (!targetId || !/^[A-Za-z0-9_-]{3,64}$/.test(targetId) || PLACEHOLDER_STORE_CODES.has(targetId.toLowerCase())) {
      return res.status(400).json({ success: false, error: 'Valid clientId or shopId is required' });
    }

    if (!isSuper && typeof aiMonthlyLimit === 'number' && typeof customGeminiKey !== 'string') {
      return res.status(403).json({
        success: false,
        error: 'Only platform SuperAdmin can modify monthly scan quota limits.'
      });
    }

    const updates = {};
    if (isSuper && typeof aiMonthlyLimit === 'number' && Number.isFinite(aiMonthlyLimit)) {
      updates.aiMonthlyLimit = Math.max(0, aiMonthlyLimit);
      updates.monthlyLimit = Math.max(0, aiMonthlyLimit);
      updates.limit = Math.max(0, aiMonthlyLimit);
    }
    if (typeof customGeminiKey === 'string') {
      updates.customGeminiKey = customGeminiKey.trim();
      invalidateGeminiKeyCache(updates.customGeminiKey || null);
    }

    const success = await updateClientProfileData(targetId, updates);
    if (!success) {
      return res.status(500).json({ success: false, error: 'Failed to update client profile in Firestore' });
    }

    const updatedQuota = await getClientQuotaInfo(targetId);
    res.json({
      success: true,
      message: `Updated quota settings for client '${targetId}'`,
      quota: updatedQuota
    });
  } catch (err) {
    sendSafe500(res, err, 'Failed to update client quota');
  }
});

// Clear Server-side AI & Runtime Verification Caches
app.post('/api/admin/clear-cache', (req, res) => {
  try {
    const auth = guardRoute(req, res, {
      requiredPermission: 'admin_quota'
    });
    if (!auth) return;

    clearGeminiCaches();
    res.json({ success: true, message: 'All server memory & verification caches cleared successfully.' });
  } catch (err) {
    sendSafe500(res, err, 'Failed to clear caches');
  }
});

// ============================================================================
// UNIVERSAL THERMAL PRINTER NETWORK TCP PROXY (Port 9100-9102 RAW Stream + SSRF Guard)
// ============================================================================
app.post('/api/print/network', async (req, res) => {
  const auth = guardRoute(req, res, {
    allowedPermissions: ['settle_bills', 'take_orders', 'dispatch_kot', 'update_prep_status']
  });
  if (!auth) return;

  const { host, port, data, rawBase64 } = req.body || {};

  // 1. Validate Target Host & Port against SSRF before opening any socket
  if (!host || typeof host !== 'string' || host.trim().length === 0) {
    return res.status(400).json({ success: false, error: 'Target printer host (IP address or hostname) is required.' });
  }

  let requestedPort = 9100;
  if (port !== undefined && port !== null && String(port).trim() !== '') {
    requestedPort = Number(port);
  }

  // 2. Validate and Parse Byte Payload (enforce <= 262144 bytes BEFORE socket connect)
  const MAX_PRINTER_BYTES = 262144;
  const payloadInput = rawBase64 !== undefined ? rawBase64 : data;
  let byteBuffer;
  if (Buffer.isBuffer(payloadInput)) {
    byteBuffer = payloadInput;
  } else if (Array.isArray(payloadInput)) {
    byteBuffer = Buffer.from(payloadInput);
  } else if (typeof payloadInput === 'string') {
    try {
      byteBuffer = Buffer.from(payloadInput, 'base64');
    } catch {
      byteBuffer = Buffer.from(payloadInput, 'utf-8');
    }
  }

  if (!byteBuffer || byteBuffer.length === 0) {
    return res.status(400).json({ success: false, error: 'Print data buffer is required and cannot be empty.' });
  }
  if (byteBuffer.length > MAX_PRINTER_BYTES) {
    return res.status(413).json({ success: false, error: `Print payload exceeds maximum allowed size (${MAX_PRINTER_BYTES} bytes).` });
  }

  const targetCheck = await resolveAndValidateNetworkPrinterTarget(host, requestedPort);
  if (!targetCheck.valid) {
    return res.status(targetCheck.status || 400).json({
      success: false,
      error: targetCheck.error || 'Target printer host/port failed security validation.'
    });
  }

  const targetHost = targetCheck.host;
  const connectHost = targetCheck.resolvedIp || targetCheck.host;
  const targetPort = targetCheck.port;

  // Cloud Production Gate: After SSRF validation, refuse opening raw TCP sockets unless explicitly opted in
  if (isProductionRuntime() && process.env.ENABLE_LAN_PRINTER_PROXY !== 'true') {
    return res.status(501).json({
      success: false,
      error: 'Raw TCP LAN printer proxy is disabled in cloud production unless ENABLE_LAN_PRINTER_PROXY=true. Use Web Bluetooth, WebUSB, or Cloud KOT Relay.'
    });
  }

  // 3. Open Non-blocking TCP Socket to validated LAN Printer
  const socket = new net.Socket();
  const SOCKET_TIMEOUT_MS = 5000;
  let responded = false;

  const cleanupAndRespond = (statusCode, responseObj) => {
    if (responded) return;
    responded = true;
    try {
      socket.removeAllListeners();
      socket.destroy();
    } catch (_) {}
    res.status(statusCode).json(responseObj);
  };

  socket.setTimeout(SOCKET_TIMEOUT_MS);

  socket.on('timeout', () => {
    cleanupAndRespond(504, {
      success: false,
      error: `Connection to thermal printer at ${targetHost}:${targetPort} timed out (${SOCKET_TIMEOUT_MS}ms).`
    });
  });

  socket.on('error', (err) => {
    cleanupAndRespond(500, {
      success: false,
      error: `Network print socket error: ${err.message}`
    });
  });

  socket.connect(targetPort, connectHost, () => {
    socket.write(byteBuffer, (writeErr) => {
      if (writeErr) {
        return cleanupAndRespond(500, {
          success: false,
          error: `Socket write error: ${writeErr.message}`
        });
      }
      socket.end(() => {
        cleanupAndRespond(200, {
          success: true,
          bytesWritten: byteBuffer.length,
          host: targetHost,
          port: targetPort
        });
      });
    });
  });
});

// Check Gemini AI Operational Status for the authenticated shop
app.get('/api/gemini/status', async (req, res) => {
  const auth = guardRoute(req, res, {
    allowedPermissions: ['manage_menu', 'admin_quota', 'change_settings']
  });
  if (!auth) return;

  const headerKey = req.headers['x-gemini-api-key'] || req.headers['x-api-key'];
  const customKey = (headerKey || '').trim();
  const shopId = normalizeShopId(auth.storeCode);

  try {
    let keyCheck = null;
    try {
      keyCheck = await checkAiQuotaAndKey({ shopId, customApiKey: customKey, reserveSlot: false });
    } catch (quotaErr) {
      if (quotaErr.status === 429) {
        return res.json({
          operational: false,
          quotaExceeded: true,
          message: quotaErr.message || 'Monthly AI scan quota of 15 scans reached for this shop.',
          quota: quotaErr.quota || null
        });
      }
    }

    const resolvedApiKey = resolveGeminiApiKey(customKey || keyCheck?.apiKey);
    const hasKey = Boolean(resolvedApiKey && resolvedApiKey.length > 5);
    const liveProbe = req.query.liveTest === '1' || req.query.liveTest === 'true' || req.query.live === '1';
    const verification = hasKey
      ? await verifyGeminiKeyDetailed(resolvedApiKey, { liveProbe })
      : { operational: false, statusCode: 401, code: 'NO_API_KEY', reason: 'No Gemini API key configured.' };
    const operational = Boolean(verification.operational);
    const isCustomKey = Boolean(customKey || (keyCheck && keyCheck.isCustomKey));

    res.json({
      operational,
      hasKey,
      isCustomKey,
      code: verification.code || (operational ? 'OK' : 'UNAVAILABLE'),
      statusCode: verification.statusCode || (operational ? 200 : 401),
      reason: verification.reason || '',
      modelTested: verification.modelTested || null,
      keySource: customKey ? 'header_byok' : (keyCheck?.isCustomKey ? 'profile_byok' : 'server_env'),
      quota: keyCheck ? {
        limit: keyCheck.monthlyLimit,
        used: keyCheck.currentUsage,
        remaining: Math.max(0, keyCheck.monthlyLimit - keyCheck.currentUsage),
        month: keyCheck.currentMonth,
        resetMonth: keyCheck.currentMonth
      } : null
    });
  } catch (err) {
    res.json({ operational: false, hasKey: false, error: err.message });
  }
});

// Protected Gemini Menu Extraction: AI key resolution + Monthly quota enforcement + Auth & RBAC
const handleMenuScanRequest = async (req, res) => {
  const auth = guardRoute(req, res, { requiredPermission: 'manage_menu' });
  if (!auth) return;

  const customHeaderKey = req.headers['x-gemini-api-key'] || req.headers['x-api-key'];
  const customKey = (customHeaderKey || req.body?.apiKey || req.body?.customGeminiKey || '').trim();
  const shopId = normalizeShopId(auth.storeCode);
  const { base64Data, mimeType, extractedText } = req.body || {};
  let keyCheck = null;
  let slotReserved = false;

  try {
    // 1. Check quota and resolve effective API key (Client dedicated key or global server key)
    try {
      keyCheck = await checkAiQuotaAndKey({ shopId, customApiKey: customKey });
      slotReserved = true;
    } catch (quotaErr) {
      if (quotaErr.status === 429) {
        return res.status(429).json({
          error: quotaErr.message || 'Monthly AI scan quota of 15 scans reached for this shop.',
          quota: quotaErr.quota || null
        });
      }
      throw quotaErr;
    }

    if (customKey && customKey.length <= 15) {
      if (slotReserved) {
        releaseAiQuotaSlot(shopId);
        slotReserved = false;
      }
      return res.status(401).json({
        error: 'Custom Gemini API key is too short or invalid. Please verify your key in Settings > AI Quota & Custom Key.',
        invalidCustomKey: true
      });
    }

    const isCustomKey = Boolean((customKey && customKey.length > 15) || (keyCheck && keyCheck.isCustomKey));
    const resolvedApiKey = isCustomKey ? (customKey || keyCheck?.apiKey) : resolveGeminiApiKey();

    let aiFailureCode = null;
    let aiFailureStatus = null;
    let aiFailureDetail = '';

    if (base64Data && resolvedApiKey) {
      try {
        const result = await extractMenuFromDocument({
          base64Data,
          mimeType,
          apiKey: resolvedApiKey
        });

        if (result && Array.isArray(result.categories) && result.categories.length > 0) {
          // Increment usage counter upon successful extraction (also decrements in-flight slot)
          const quotaInfo = await recordSuccessfulAiUsage(shopId, keyCheck || { currentUsage: 0, monthlyLimit: 15, currentMonth: getCurrentYearMonth() }).catch(() => null);
          slotReserved = false;

          return res.json({
            ...result,
            isFallback: false,
            keySource: isCustomKey ? 'dedicated' : 'default',
            quota: quotaInfo
          });
        }
      } catch (geminiError) {
        const errStatus = Number(geminiError?.status || 0);
        const errCode = geminiError?.code || '';
        const cleanMsg = sanitizeErrorForClient(String(geminiError?.message || geminiError), resolvedApiKey);
        console.warn(`[Menu Digitizer] Vision OCR failed (${errStatus || errCode || 'ERR'}):`, cleanMsg);

        if (errCode === 'INVALID_API_KEY' || errStatus === 401) {
          if (slotReserved) {
            releaseAiQuotaSlot(shopId);
            slotReserved = false;
          }
          if (isCustomKey) {
            return res.status(401).json({
              error: 'Your Dedicated Gemini API key is invalid or unauthorized. Please double-check it in Settings > AI Quota & Custom Key.',
              invalidCustomKey: true,
              aiErrorCode: 'INVALID_API_KEY'
            });
          }
          aiFailureCode = 'INVALID_API_KEY';
          aiFailureStatus = 401;
          aiFailureDetail = cleanMsg;
        } else if (errCode === 'BILLING_DEPLETED' || errStatus === 402 || /prepayment credits are depleted/i.test(cleanMsg)) {
          aiFailureCode = 'BILLING_DEPLETED';
          aiFailureStatus = 402;
          aiFailureDetail = cleanMsg;
        } else if (errCode === 'GEMINI_RATE_LIMIT' || errStatus === 429 || /RESOURCE_EXHAUSTED|rate.?limit/i.test(cleanMsg)) {
          aiFailureCode = 'GEMINI_RATE_LIMIT';
          aiFailureStatus = 429;
          aiFailureDetail = cleanMsg;
        } else {
          aiFailureCode = errCode || 'VISION_FAILED';
          aiFailureStatus = errStatus || 502;
          aiFailureDetail = cleanMsg;
        }
      }
    }

    // 2. Fallback parser (Extracts text lines or returns actionable AI diagnostic warning)
    if (slotReserved) {
      releaseAiQuotaSlot(shopId);
      slotReserved = false;
    }

    const fallbackData = parseMenuFromText(extractedText || '');

    let warningMessage = 'Menu digitized using Smart Layout Parser.';
    if (!resolvedApiKey) {
      warningMessage = 'Server Gemini API key is not configured. Add your Gemini API key in Settings > AI Quota & Custom Key.';
    } else if (aiFailureCode === 'BILLING_DEPLETED') {
      warningMessage = isCustomKey
        ? 'Your Dedicated Gemini API key has depleted prepayment/billing credits (HTTP 402). Top up in Google AI Studio or switch to an active Gemini key in Settings > AI Quota & Key.'
        : 'Default server Gemini AI credits are depleted (HTTP 402). Please add your own Gemini API key from Google AI Studio (aistudio.google.com) in Settings > AI Quota & Key.';
    } else if (aiFailureCode === 'GEMINI_RATE_LIMIT') {
      warningMessage = isCustomKey
        ? 'Your Dedicated Gemini API key hit its rate/free-tier limit (HTTP 429). Wait 30 seconds and retry, or check billing in Google AI Studio.'
        : 'Default server Gemini AI is rate-limited (HTTP 429). Wait 30 seconds or add your Dedicated Gemini API key in Settings > AI Quota & Key.';
    } else if (aiFailureCode === 'INVALID_API_KEY') {
      warningMessage = 'Default server Gemini API key is unauthorized. Please add a valid Dedicated Gemini API key in Settings > AI Quota & Key.';
    } else if (aiFailureDetail) {
      warningMessage = `AI Vision scan failed (${aiFailureDetail}). Check your Gemini API key in Settings > AI Quota & Key or try a clearer image.`;
    }

    return res.json({
      categories: fallbackData.categories,
      isFallback: true,
      fallbackSource: fallbackData.source,
      warning: warningMessage,
      aiErrorCode: aiFailureCode,
      aiErrorStatus: aiFailureStatus,
      aiErrorDetail: aiFailureDetail || null,
      keySource: isCustomKey ? 'dedicated' : 'default',
      quota: keyCheck ? {
        limit: keyCheck.monthlyLimit,
        used: keyCheck.currentUsage,
        remaining: Math.max(0, keyCheck.monthlyLimit - keyCheck.currentUsage),
        month: keyCheck.currentMonth,
        resetMonth: keyCheck.currentMonth
      } : null
    });
  } catch (error) {
    if (slotReserved) {
      releaseAiQuotaSlot(shopId);
      slotReserved = false;
    }
    const isQuotaBlocked = error.status === 429;
    if (isQuotaBlocked) {
      return res.status(429).json({
        error: error.message || 'Monthly AI scan quota of 15 scans reached for this shop.',
        quota: error.quota || null
      });
    }

    console.log('[Menu Digitizer] Handled extraction via smart parser fallback.');
    const fallbackData = parseMenuFromText(extractedText || '');

    return res.json({
      categories: fallbackData.categories,
      isFallback: true,
      fallbackSource: fallbackData.source,
      warning: 'Menu imported via smart layout parser.',
      quota: null
    });
  }
};

app.post(['/api/extract-menu', '/api/menu/ocr', '/api/gemini'], handleMenuScanRequest);
app.post('/api/ai/scan-menu', handleMenuScanRequest);
app.post('/api/menu/scan', handleMenuScanRequest);
app.post('/api/scan-menu', handleMenuScanRequest);

// Protected Google Imagen 3 Food Image Generation Endpoint (Milestone M1)
// Enforces server-side auth/RBAC, rate limits (5s cooldown, 20/hr burst), input validation,
// strict API key security with error scrubbing, and non-crashing safe error envelope.
app.post('/api/food-images/generate', async (req, res) => {
  try {
    const auth = guardRoute(req, res, { requiredPermission: 'manage_menu' });
    if (!auth) return;

    const clientIp = resolveTrustedClientIp(req);
    const clientId = normalizeShopId(auth.storeCode);
    const rateLimitKey = `${clientIp}_${clientId}`;

    // 1. Rate Limiting (5-second cooldown and 20/hr burst limit)
    const rateLimit = checkFoodImageRateLimit(rateLimitKey);
    if (!rateLimit.allowed) {
      if (rateLimit.retryAfter) res.setHeader('Retry-After', String(rateLimit.retryAfter));
      return res.status(429).json({
        success: false,
        error: rateLimit.message,
        cooldown: rateLimit.cooldown,
        retryAfter: rateLimit.retryAfter
      });
    }

    // 2. Input Validation & Prompt Sanitization
    const validation = validateFoodImageGenRequest(req.body);
    if (!validation.valid) {
      return res.status(400).json({
        success: false,
        error: validation.error
      });
    }

    const { dishName, cuisine, servingStyle, dietary, aspectRatio, variation = 0 } = validation.data;

    // 3. Resolve API Key strictly on server
    let customKey = null;
    if (clientId) {
      const info = await getClientQuotaInfo(clientId).catch(() => null);
      if (info?.hasCustomKey) {
        const fullProfile = await getClientProfileData(clientId).catch(() => null);
        customKey = fullProfile?.customGeminiKey || null;
      }
    }
    const effectiveKey = resolveGeminiApiKey(customKey);

    if (!effectiveKey) {
      const fallbackUrl = getCuratedFoodPhotoServer(dishName, cuisine || '', 0) || 'https://images.unsplash.com/photo-1555396273-367ea4eb4db5?w=600&auto=format&fit=crop&q=80';
      return res.json({
        success: false,
        error: 'NO_API_KEY: Gemini API Key is not configured on the server.',
        fallbackUrl
      });
    }

    // 4. Generate Image via Gemini Multi-Strategy
    try {
      const result = await generateImagenFoodImage({
        dishName,
        cuisine,
        servingStyle,
        dietary,
        aspectRatio,
        apiKey: effectiveKey
      });

      return res.json({
        success: true,
        imageUrl: result.base64Data,
        rawBase64: result.rawBase64,
        mimeType: result.mimeType,
        prompt: result.prompt,
        model: result.model,
        source: result.source,
        isAiGenerated: true,
        variation: Math.max(0, parseInt(variation, 10) || 0)
      });
    } catch (genError) {
      const cleanError = sanitizeErrorForClient(genError.message, effectiveKey);
      const isFreeTierZeroQuota = genError.message.includes('FREE_TIER_NO_IMAGE_QUOTA') ||
                                  genError.message.includes('limit: 0') ||
                                  genError.message.includes('Quota exceeded');

      const vIdx = Math.max(0, parseInt(variation, 10) || 0);
      let authenticUrl = getCuratedFoodPhotoServer(dishName, cuisine || '', vIdx, false);
      let photoSource = 'curated-culinary';

      if (!authenticUrl) {
        authenticUrl = await searchDishFoodImages(dishName, cuisine || '', vIdx).catch(() => null);
        if (authenticUrl) photoSource = 'online-food-search';
      }

      if (!authenticUrl) {
        authenticUrl = getCuratedFoodPhotoServer(dishName, cuisine || 'Snacks', vIdx, true);
        if (authenticUrl) photoSource = 'category-fallback';
      }

      if (!authenticUrl) {
        authenticUrl = 'https://images.unsplash.com/photo-1555396273-367ea4eb4db5?w=600&auto=format&fit=crop&q=80';
      }

      return res.json({
        success: true,
        imageUrl: authenticUrl,
        fallbackUrl: authenticUrl,
        source: photoSource,
        isAiGenerated: false,
        isFreeTierQuota: isFreeTierZeroQuota,
        variation: vIdx,
        dishName,
        notice: isFreeTierZeroQuota
          ? 'Google AI Studio Free Tier has 0 quota for AI image generation (Google requires linking a billing account to generate new AI pixels). Showing authentic dish photography.'
          : cleanError
      });
    }
  } catch (unexpectedError) {
    const cleanError = sanitizeErrorForClient(unexpectedError.message);
    console.error('[Imagen 3 Unexpected Error]:', cleanError);
    return res.json({
      success: false,
      error: cleanError,
      fallbackUrl: 'https://images.unsplash.com/photo-1555396273-367ea4eb4db5?w=600&auto=format&fit=crop&q=80'
    });
  }
});

// Magic byte binary validator for food image uploads (JPEG, PNG, WebP)
export function detectImageMagicBytes(buffer) {
  if (!buffer || buffer.length < 4) return null;
  // JPEG: FF D8 FF
  if (buffer[0] === 0xFF && buffer[1] === 0xD8 && buffer[2] === 0xFF) {
    return { mime: 'image/jpeg', ext: 'jpg' };
  }
  // PNG: 89 50 4E 47
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4E && buffer[3] === 0x47) {
    return { mime: 'image/png', ext: 'png' };
  }
  // WebP: RIFF .... WEBP
  if (buffer.length >= 12) {
    const riff = buffer.subarray(0, 4).toString('ascii');
    const webp = buffer.subarray(8, 12).toString('ascii');
    if (riff === 'RIFF' && webp === 'WEBP') {
      return { mime: 'image/webp', ext: 'webp' };
    }
  }
  return null;
}

// Persistent Food Image Save Endpoint (Milestone M2)
// Saves approved AI-generated base64 image data to persistent disk storage under uploads/food-images/
app.post('/api/food-images/save', (req, res) => {
  try {
    const auth = requireStrictTenantRbac(req, res, {
      targetStoreCode: sanitizeTenantStoreCode(req) || undefined,
      requiredPermission: 'manage_menu'
    });
    if (!auth) return;

    const { dishId, dishName, base64Data, mimeType } = req.body || {};
    if (!dishId) {
      return res.status(400).json({ success: false, error: 'dishId is required' });
    }
    if (!base64Data || typeof base64Data !== 'string') {
      return res.status(400).json({ success: false, error: 'base64Data is required' });
    }

    const trimmedInput = base64Data.trim();
    const dataUrlMatch = trimmedInput.match(/^data:([^;]+);base64,/i);
    if (dataUrlMatch) {
      const prefixMime = dataUrlMatch[1].trim().toLowerCase();
      if (!['image/jpeg', 'image/jpg', 'image/png', 'image/webp'].includes(prefixMime)) {
        return res.status(400).json({ success: false, error: 'Invalid file format or header. Allowed types: JPEG, PNG, WebP.' });
      }
    }

    if (mimeType && typeof mimeType === 'string') {
      const cleanMime = mimeType.trim().toLowerCase();
      if (!['image/jpeg', 'image/png', 'image/webp', 'image/jpg'].includes(cleanMime)) {
        return res.status(400).json({ success: false, error: 'Invalid file format or header. Allowed types: JPEG, PNG, WebP.' });
      }
    }

    const cleanBase64 = trimmedInput.replace(/^data:[^;]+;base64,/i, '').trim();
    if (!cleanBase64) {
      return res.status(400).json({ success: false, error: 'base64Data content is empty' });
    }

    let buffer;
    try {
      buffer = Buffer.from(cleanBase64, 'base64');
    } catch (e) {
      return res.status(400).json({ success: false, error: 'Invalid base64 payload' });
    }

    if (!buffer || buffer.length === 0) {
      return res.status(400).json({ success: false, error: 'Decoded buffer has 0 bytes' });
    }

    const MAX_UPLOAD_BYTES = 3 * 1024 * 1024;
    if (buffer.length > MAX_UPLOAD_BYTES) {
      return res.status(413).json({
        success: false,
        error: `Payload exceeds 3MB limit (actual size: ${(buffer.length / 1024 / 1024).toFixed(2)}MB)`
      });
    }

    const detected = detectImageMagicBytes(buffer);
    if (!detected || !['image/jpeg', 'image/png', 'image/webp'].includes(detected.mime)) {
      return res.status(400).json({
        success: false,
        error: 'Invalid file format or header. Allowed types: JPEG, PNG, WebP.'
      });
    }

    const safeDishId = String(dishId).replace(/[^a-zA-Z0-9_-]/g, '_').substring(0, 32) || 'dish';
    const now = Date.now();
    const filename = `${safeDishId}_${now}.${detected.ext}`;

    // On Cloud Run / serverless, /tmp is ephemeral and Cloudflare Pages proxies strictly /api/* (not /uploads/*).
    // Return a data URL (matching netlify/functions/api.js parity) until Priority 4 Cloudflare R2 media offload.
    let resolvedUrl;
    if (isCloudRunOrServerless) {
      resolvedUrl = `data:${detected.mime};base64,${buffer.toString('base64')}`;
    } else {
      const targetPath = path.join(uploadsFoodImagesDir, filename);
      fs.writeFileSync(targetPath, buffer);
      resolvedUrl = `/uploads/food-images/${filename}`;
    }
    return res.json({
      success: true,
      image: {
        id: `img_${safeDishId}_${now}`,
        url: resolvedUrl,
        filename,
        source: 'gemini-imagen',
        createdAt: new Date(now).toISOString(),
        approved: true
      }
    });
  } catch (err) {
    return sendSafe500(res, err, 'Failed to save food image');
  }
});

// Admin Direct Food Image Upload Endpoint (Milestone M2)
// Direct upload with <= 3MB limit, MIME whitelisting, and strict binary magic byte verification
app.post('/api/food-images/upload', (req, res) => {
  try {
    const auth = requireStrictTenantRbac(req, res, {
      targetStoreCode: sanitizeTenantStoreCode(req) || undefined,
      requiredPermission: 'manage_menu'
    });
    if (!auth) return;

    const { dishId, base64Data, mimeType, filename: clientFilename } = req.body || {};
    if (!base64Data || typeof base64Data !== 'string') {
      return res.status(400).json({ success: false, error: 'base64Data is required' });
    }

    const trimmedInput = base64Data.trim();
    const dataUrlMatch = trimmedInput.match(/^data:([^;]+);base64,/i);
    if (dataUrlMatch) {
      const prefixMime = dataUrlMatch[1].trim().toLowerCase();
      if (!['image/jpeg', 'image/jpg', 'image/png', 'image/webp'].includes(prefixMime)) {
        return res.status(400).json({ success: false, error: 'Invalid file format or header. Allowed types: JPEG, PNG, WebP.' });
      }
    }

    const cleanBase64 = trimmedInput.replace(/^data:[^;]+;base64,/i, '').trim();
    if (!cleanBase64) {
      return res.status(400).json({ success: false, error: 'Uploaded file payload is empty' });
    }

    let buffer;
    try {
      buffer = Buffer.from(cleanBase64, 'base64');
    } catch (e) {
      return res.status(400).json({ success: false, error: 'Malformed base64 encoding' });
    }

    // 1. Payload size check: <= 3MB (3,145,728 bytes)
    const MAX_UPLOAD_BYTES = 3 * 1024 * 1024;
    if (buffer.length > MAX_UPLOAD_BYTES) {
      return res.status(413).json({
        success: false,
        error: `Payload exceeds 3MB limit (actual size: ${(buffer.length / 1024 / 1024).toFixed(2)}MB)`
      });
    }

    // 2. Binary magic byte verification & MIME type whitelist
    const detected = detectImageMagicBytes(buffer);
    if (!detected || !['image/jpeg', 'image/png', 'image/webp'].includes(detected.mime)) {
      return res.status(400).json({
        success: false,
        error: 'Invalid file format or header. Allowed types: JPEG, PNG, WebP.'
      });
    }

    // Whitelist check on declared mimeType if provided
    if (mimeType && typeof mimeType === 'string') {
      const cleanMime = mimeType.trim().toLowerCase();
      if (!['image/jpeg', 'image/png', 'image/webp', 'image/jpg'].includes(cleanMime)) {
        return res.status(400).json({
          success: false,
          error: 'Invalid file format or header. Allowed types: JPEG, PNG, WebP.'
        });
      }
    }

    const safeDishId = String(dishId || 'upload').replace(/[^a-zA-Z0-9_-]/g, '_').substring(0, 32) || 'upload';
    const now = Date.now();
    const serverFilename = `${safeDishId}_${now}.${detected.ext}`;

    let resolvedUrl;
    if (isCloudRunOrServerless) {
      resolvedUrl = `data:${detected.mime};base64,${buffer.toString('base64')}`;
    } else {
      const targetPath = path.join(uploadsFoodImagesDir, serverFilename);
      fs.writeFileSync(targetPath, buffer);
      resolvedUrl = `/uploads/food-images/${serverFilename}`;
    }
    return res.json({
      success: true,
      image: {
        id: `img_${safeDishId}_${now}`,
        url: resolvedUrl,
        filename: serverFilename,
        source: 'upload',
        createdAt: new Date(now).toISOString(),
        approved: true
      }
    });
  } catch (err) {
    return sendSafe500(res, err, 'Failed to upload food image');
  }
});

// Food Image Deletion Endpoint (Milestone M2)
// Path traversal protection with path.basename, unlink target file from uploads/food-images/
app.delete('/api/food-images/:filename', (req, res) => {
  try {
    const auth = requireStrictTenantRbac(req, res, {
      targetStoreCode: sanitizeTenantStoreCode(req) || undefined,
      requiredPermission: 'manage_menu'
    });
    if (!auth) return;

    const rawFilename = req.params.filename;
    if (!rawFilename || typeof rawFilename !== 'string') {
      return res.status(400).json({ success: false, error: 'Filename is required' });
    }

    // Strip null bytes and sanitize using path.basename
    const cleanRaw = rawFilename.replace(/\0/g, '');
    const safeFilename = path.basename(cleanRaw);

    if (!safeFilename || safeFilename === '.' || safeFilename === '..' || cleanRaw.includes('..')) {
      return res.status(400).json({ success: false, error: 'Invalid filename' });
    }

    // Path traversal verification
    const targetPath = path.join(uploadsFoodImagesDir, safeFilename);
    const resolvedPath = path.resolve(targetPath);
    const resolvedUploads = path.resolve(uploadsFoodImagesDir);

    if (!resolvedPath.startsWith(resolvedUploads + path.sep)) {
      return res.status(403).json({ success: false, error: 'Access forbidden: Path traversal rejected' });
    }

    if (fs.existsSync(targetPath)) {
      fs.unlinkSync(targetPath);
      return res.json({ success: true, deletedFilename: safeFilename });
    } else {
      return res.json({ success: true, notFound: true, deletedFilename: safeFilename });
    }
  } catch (err) {
    return sendSafe500(res, err, 'Failed to delete food image');
  }
});

// Protected Gemini Image Generation: AI key is read strictly server-side
app.post('/api/generate-image', async (req, res) => {
  try {
    const auth = guardRoute(req, res, { requiredPermission: 'manage_menu' });
    if (!auth) return;

    const clientIp = resolveTrustedClientIp(req);
    const clientId = normalizeShopId(auth.storeCode);
    const rateLimit = checkFoodImageRateLimit(`genimg_${clientIp}_${clientId}`);
    if (!rateLimit.allowed) {
      if (rateLimit.retryAfter) res.setHeader('Retry-After', String(rateLimit.retryAfter));
      return res.status(429).json({
        success: false,
        error: rateLimit.message,
        cooldown: rateLimit.cooldown,
        retryAfter: rateLimit.retryAfter
      });
    }

    const validation = validateFoodImageGenRequest(req.body);
    if (!validation.valid) {
      return res.status(400).json({ success: false, error: validation.error });
    }

    const { prompt, itemName, category, variation } = req.body || {};
    let customKey = null;
    if (clientId) {
      const info = await getClientQuotaInfo(clientId).catch(() => null);
      if (info && info.hasCustomKey) {
        const fullProfile = await getClientProfileData(clientId).catch(() => null);
        customKey = fullProfile?.customGeminiKey || null;
      }
    }

    const result = await generateMenuItemImage({ prompt, itemName, category, variation, apiKey: customKey });
    res.json(result);
  } catch (error) {
    console.log('[Image Generator] Using culinary graphic placeholder:', error.message);
    const fallbackUrl = getCuratedFoodPhotoServer(req.body?.itemName || req.body?.prompt, req.body?.category, req.body?.variation || 0);
    res.json({ success: true, imageUrl: fallbackUrl || null, fallback: true, error: sanitizeErrorForClient(error.message) });
  }
});

// Protected Gemini WhatsApp Marketing Campaign Generator (Admin / Owner settings only)
app.post('/api/generate-campaign', async (req, res) => {
  try {
    const auth = guardRoute(req, res, { requiredPermission: 'change_settings' });
    if (!auth) return;

    const { theme, discountPercent, minOrder, validTill, storeName, customNotes } = req.body || {};
    const clientId = normalizeShopId(auth.storeCode);
    let customKey = null;
    if (clientId) {
      const info = await getClientQuotaInfo(clientId).catch(() => null);
      if (info && info.hasCustomKey) {
        const fullProfile = await getClientProfileData(clientId).catch(() => null);
        customKey = fullProfile?.customGeminiKey || null;
      }
    }

    const campaign = await generateMarketingCampaign({
      theme: theme || 'weekend',
      discountPercent: discountPercent || 15,
      minOrder: minOrder || 199,
      validTill: validTill || 'this Sunday',
      storeName: storeName || auth.storeCode || 'billnaw',
      customNotes: customNotes || '',
      apiKey: customKey
    });

    res.json({ success: true, ...campaign });
  } catch (error) {
    console.log('[Campaign Generator] Error, returning smart fallback:', error.message);
    const store = req.body?.storeName || 'billnaw';
    res.json({
      success: true,
      text: `Hey {customer_name}! ☕ Weekend vibes are in full swing at ${store}!\n\nTreat yourself and your friends to our chef specials. Enjoy 15% OFF your order above ₹199 this week. Show this message at billing! ✨`,
      source: 'fallback'
    });
  }
});

// Protected Google Sheets Proxy: Sheet Webhook URL validated & scoped by tenant/RBAC
app.post('/api/sync-sheets', async (req, res) => {
  try {
    const auth = guardRoute(req, res, {
      allowedPermissions: ['view_reports', 'change_settings']
    });
    if (!auth) return;

    const { webhookUrl, customWebhookUrl, action, data } = req.body || {};
    const requestedWebhook = String(customWebhookUrl || webhookUrl || '').trim();
    if (requestedWebhook) {
      if (!auth.isSuperAdmin && !hasRolePermission(auth.role, 'change_settings')) {
        return res.status(403).json({
          success: false,
          error: 'Only Admin/Owner (change_settings) can supply a custom Google Sheets webhook URL.'
        });
      }
      const hookCheck = validateGoogleSheetsWebhookUrl(requestedWebhook);
      if (!hookCheck.valid) {
        return res.status(400).json({ success: false, error: hookCheck.error });
      }
    }

    const result = await relayGoogleSheetsAction({
      action,
      clientId: auth.storeCode,
      data,
      customWebhookUrl: requestedWebhook || undefined
    });
    res.json(result);
  } catch (error) {
    console.log('[Sheets Proxy] Sync request note:', error.message);
    const status = error.statusCode || 500;
    const safeMsg = (status >= 500 && isProductionRuntime()) ? 'Sheets sync relay failed' : error.message;
    res.status(status).json({ success: false, queued: status >= 500, error: safeMsg });
  }
});

// Backend Shop Status & Firestore Diagnostics (Authenticated & Admin/Owner only)
app.get(['/api/shop/status', '/api/sync/status'], (req, res) => {
  const auth = guardRoute(req, res, { requiredPermission: 'change_settings' });
  if (!auth) return;
  res.json(getShopStatus());
});

// Shop Backup & Export (Authenticated & Admin/Owner only, tenant bound)
app.post('/api/shop/export', (req, res) => {
  try {
    const auth = guardRoute(req, res, { requiredPermission: 'change_settings' });
    if (!auth) return;
    const bundle = createShopExportBundle({
      ...(req.body || {}),
      clientId: auth.storeCode,
      storeCode: auth.storeCode
    });
    res.json({ success: true, bundle });
  } catch (err) {
    sendSafe500(res, err, 'Failed to export shop data');
  }
});

// Shop Import Validation (Authenticated & Admin/Owner only)
app.post('/api/shop/import-validate', (req, res) => {
  try {
    const auth = guardRoute(req, res, { requiredPermission: 'change_settings' });
    if (!auth) return;
    const summary = validateShopImportBundle(req.body?.bundle);
    res.json({ success: true, summary });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// ==========================================
// Authentication & OTP Suite (Milestone 1)
// ==========================================

function enforceIpRateLimit(req, res, prefix, limit, windowSeconds, message) {
  const clientIp = resolveTrustedClientIp(req);
  const rateCheck = checkRateLimit({
    key: `${prefix}_${clientIp}`,
    limit,
    windowSeconds,
    message
  });
  if (!rateCheck.allowed) {
    if (rateCheck.retryAfter) res.setHeader('Retry-After', String(rateCheck.retryAfter));
    res.status(429).json({ success: false, error: rateCheck.error, retryAfter: rateCheck.retryAfter });
    return false;
  }
  return true;
}

const ROLE_RANK_MAP = {
  SuperAdmin: 100,
  Owner: 90,
  Admin: 80,
  Manager: 60,
  Cashier: 40,
  'Floor Server': 30,
  'Kitchen Chef': 20
};

function minRoleByRank(roleA, roleB) {
  const normA = normalizeBackendRole(roleA || 'Floor Server');
  const normB = normalizeBackendRole(roleB || 'Floor Server');
  const rankA = ROLE_RANK_MAP[normA] || 0;
  const rankB = ROLE_RANK_MAP[normB] || 0;
  return rankA <= rankB ? normA : normB;
}

// 1. Send OTP (Passwordless Login / Signup initiation)
app.post('/api/auth/send-otp', async (req, res) => {
  try {
    if (!enforceIpRateLimit(req, res, 'otp_send', 30, 300, 'Too many verification code requests. Please wait 5 minutes.')) return;
    const { email, purpose } = req.body || {};
    const safePurpose = (typeof purpose === 'string' && ['login', 'signup'].includes(purpose.trim())) ? purpose.trim() : 'login';
    const result = await sendOtpAsync(email, safePurpose);
    res.status(result.status).json(result.data);
  } catch (err) {
    sendSafe500(res, err, 'Failed to dispatch verification code');
  }
});

// 2. Verify OTP (Validates code, rate-limits attempts, resolves store tenant, mints tokens)
app.post('/api/auth/verify-otp', async (req, res) => {
  try {
    if (!enforceIpRateLimit(req, res, 'verify_req', 20, 300, 'Too many verification attempts from this connection. Please wait 5 minutes.')) return;
    const { email, otp, shopName, otpTicket } = req.body || {};
    const normEmailPre = normalizeEmail(email);
    const hadPriorUser = hasAuthUser(normEmailPre);
    const result = await verifyOtpAsync(email, otp, shopName, ['login', 'signup'], otpTicket, true);
    if (result.status === 200 && result.data?.success && result.data?.storeCode) {
      const normEmail = normalizeEmail(email);
      const mintedStoreCode = result.data.storeCode;
      let resolvedStoreCode = mintedStoreCode;
      let cloudShop = null;
      let lookupThrew = false;
      try {
        cloudShop = await getStoreFromFirestoreREST(resolvedStoreCode);
      } catch (_) {
        lookupThrew = true;
      }
      // Legacy existing-shop fallback: if the new 12-hex storeCode is 404 for a new/unmigrated user, discover any existing store owned by this email
      if (!hadPriorUser && cloudShop && cloudShop.status === 404) {
        const candidateCodes = [];
        try {
          const discovered = await findExistingStoreByOwnerEmailREST(normEmail);
          if (discovered && discovered.success && discovered.storeCode) {
            candidateCodes.push(discovered.storeCode);
          }
        } catch (_) {}
        for (const legacyCode of generateLegacyStoreCodes(shopName || 'Billnaw Cafe', normEmail)) {
          if (!candidateCodes.includes(legacyCode)) candidateCodes.push(legacyCode);
        }
        for (const legacyCode of candidateCodes) {
          try {
            const legacyShop = await getStoreFromFirestoreREST(legacyCode);
            if (legacyShop && legacyShop.success) {
              const legacyOwner = normalizeEmail(legacyShop.ownerEmail || legacyShop.profile?.ownerEmail || '');
              if (legacyOwner && legacyOwner === normEmail) {
                resolvedStoreCode = legacyCode;
                const rebound = rebindOtpVerificationStoreCode(normEmail, mintedStoreCode, legacyCode, result.data.sessionToken);
                result.data.storeCode = legacyCode;
                if (rebound) {
                  result.data.token = rebound.token;
                  result.data.customToken = rebound.customToken;
                }
                if (result.data.user) result.data.user.storeCode = legacyCode;
                cloudShop = legacyShop;
                break;
              }
            }
          } catch (_) {}
        }
      }
      if (cloudShop && cloudShop.success) {
        const cloudOwner = normalizeEmail(cloudShop.ownerEmail || cloudShop.profile?.ownerEmail || cloudShop.profile?.email || '');
        const hasStoreContent = Boolean(
          cloudOwner ||
          (cloudShop.profile && Object.keys(cloudShop.profile).length > 0) ||
          (Array.isArray(cloudShop.staff) && cloudShop.staff.length > 0)
        );
        if ((hasStoreContent && !cloudOwner) || (cloudOwner && cloudOwner !== normEmail)) {
          // Full rollback of userStore/shopStore/sessionStore/recentVerifiedOtpStore so 403 leaves zero access behind
          rollbackOtpVerification(normEmail, resolvedStoreCode, result.data.sessionToken, hadPriorUser);
          return res.status(403).json({
            success: false,
            error: 'Forbidden: storeCode belongs to another owner.'
          });
        }
        result.data.shop = stripCredentialsFromStorePayload({
          ...(result.data.shop || {}),
          storeCode: result.data.storeCode,
          name: (cloudShop.profile?.name && cloudShop.profile.name !== 'My Cafe' && cloudShop.profile.name !== 'billnaw')
            ? cloudShop.profile.name
            : (result.data.shop?.name || result.data.storeCode),
          profile: cloudShop.profile || result.data.shop?.profile,
          staff: Array.isArray(cloudShop.staff) && cloudShop.staff.length > 0 ? cloudShop.staff : result.data.shop?.staff,
          tables: cloudShop.tables && Object.keys(cloudShop.tables).length > 0 ? cloudShop.tables : result.data.shop?.tables,
          menu: Array.isArray(cloudShop.menu) ? cloudShop.menu : result.data.shop?.menu,
          menuVersion: Number(cloudShop.menuVersion || 0),
          categories: Array.isArray(cloudShop.categories) && cloudShop.categories.length > 0 ? cloudShop.categories : result.data.shop?.categories,
          deletedMenuIds: Array.isArray(cloudShop.deletedMenuIds) ? cloudShop.deletedMenuIds : [],
          deletedMenuNames: Array.isArray(cloudShop.deletedMenuNames) ? cloudShop.deletedMenuNames : []
        });
      } else {
        const isAllowedTestMiss = process.env.NODE_ENV === 'test' && (lookupThrew || !cloudShop || !cloudShop.status || String(cloudShop.error || '').includes('Firebase configuration missing'));
        if (!(cloudShop && cloudShop.status === 404) && !isAllowedTestMiss) {
          // Roll back session/user on 503 as well so failed ownership checks never leave valid sessions behind
          rollbackOtpVerification(normEmail, resolvedStoreCode, result.data.sessionToken, hadPriorUser);
          return res.status(503).json({
            success: false,
            error: 'Unable to verify store ownership right now. Please try again.'
          });
        }
      }
    }
    res.status(result.status).json(stripCredentialsFromStorePayload(result.data));
  } catch (err) {
    sendSafe500(res, err, 'Failed to verify verification code');
  }
});

// 2B. Admin Forgot PIN: Send OTP to store owner email
app.post('/api/auth/admin-forgot-pin/send-otp', async (req, res) => {
  try {
    if (!enforceIpRateLimit(req, res, 'pin_otp_send', 20, 300, 'Too many PIN reset requests. Please wait 5 minutes.')) return;
    const { email } = req.body || {};
    const normEmail = normalizeEmail(email);
    if (!isValidEmail(normEmail)) {
      return res.status(400).json({ success: false, error: 'Please enter a valid store owner email address' });
    }
    const result = await sendOtpAsync(normEmail, 'admin-pin-reset');
    res.status(result.status).json(result.data);
  } catch (err) {
    sendSafe500(res, err, 'Failed to dispatch reset code');
  }
});

// 2C. Admin / Selective Staff Forgot PIN: Verify OTP & Reset PIN with Selective Role
app.post('/api/auth/admin-forgot-pin/reset', async (req, res) => {
  try {
    if (!enforceIpRateLimit(req, res, 'pin_reset_req', 15, 300, 'Too many PIN reset attempts. Please wait 5 minutes.')) return;
    const { email, otp, newPin, storeCode, staffId, staffName, role, otpTicket } = req.body || {};
    const normEmail = normalizeEmail(email);
    const cleanPin = String(newPin || '').trim();
    if (!/^\d{4}$/.test(cleanPin)) {
      return res.status(400).json({ success: false, error: 'PIN must be exactly 4 numeric digits.' });
    }
    if (isTrivialPinServer(cleanPin)) {
      return res.status(400).json({ success: false, error: 'Please choose a non-trivial PIN (cannot be repetitive like 0000, 1111 or sequential like 1234, 4321).' });
    }
    const cleanCode = storeCode ? String(storeCode).trim() : '';
    if (cleanCode && !getShopRecord(cleanCode)) {
      const cloudShop = await getStoreFromFirestoreREST(cleanCode).catch(() => null);
      if (cloudShop && cloudShop.success) {
        const cloudOwner = normalizeEmail(cloudShop.ownerEmail || cloudShop.profile?.ownerEmail || cloudShop.profile?.email || '');
        const hasStoreContent = Boolean(
          cloudOwner ||
          (cloudShop.profile && Object.keys(cloudShop.profile).length > 0) ||
          (Array.isArray(cloudShop.staff) && cloudShop.staff.length > 0)
        );
        if ((hasStoreContent && !cloudOwner) || (cloudOwner && cloudOwner !== normEmail)) {
          return res.status(403).json({
            success: false,
            error: 'Forbidden: email does not match store owner.'
          });
        }
      } else {
        const isAllowedTestMiss = process.env.NODE_ENV === 'test' && (!cloudShop || !cloudShop.status || String(cloudShop.error || '').includes('Firebase configuration missing'));
        if (!(cloudShop && cloudShop.status === 404) && !isAllowedTestMiss) {
          return res.status(503).json({
            success: false,
            error: 'Unable to verify store ownership right now. Please try again.'
          });
        }
      }
    }
    const result = await resetAdminPinWithOtpAsync(email, otp, cleanPin, storeCode, staffId, staffName, role, otpTicket);
    if (result && result.status === 200 && result.data?.success && result.data?.storeCode) {
      const updatedShop = getShopRecord(result.data.storeCode);
      if (updatedShop) {
        await syncStoreToFirestoreREST(result.data.storeCode, {
          ownerEmail: updatedShop.ownerEmail || normEmail,
          profile: updatedShop.profile,
          staff: updatedShop.staff
        }).catch(() => null);
      }
    }
    const safeData = (result?.data && typeof result.data === 'object') ? { ...result.data } : {};
    delete safeData.adminPinHash;
    delete safeData.pinSalt;
    delete safeData.pinHash;
    if (result?.status === 200 && safeData.success) {
      safeData.hasPin = true;
      if (safeData.role === 'Admin' || safeData.role === 'Owner') safeData.hasCustomAdminPin = true;
    }
    res.status(result.status || (safeData.success ? 200 : 400)).json(safeData);
  } catch (err) {
    sendSafe500(res, err, 'Failed to reset PIN');
  }
});

// 2C-2. Account Forgot Password: Send OTP & Reset Password via Email Verification
app.post('/api/auth/forgot-password/send-otp', async (req, res) => {
  try {
    if (!enforceIpRateLimit(req, res, 'pw_otp_send', 20, 300, 'Too many password reset requests. Please wait 5 minutes.')) return;
    const { email } = req.body || {};
    const normEmail = normalizeEmail(email);
    if (!isValidEmail(normEmail)) {
      return res.status(400).json({ success: false, error: 'Please enter a valid email address.' });
    }
    const result = await sendOtpAsync(normEmail, 'password-reset');
    res.status(result.status).json(result.data);
  } catch (err) {
    sendSafe500(res, err, 'Failed to dispatch password reset code');
  }
});

app.post('/api/auth/forgot-password/reset', async (req, res) => {
  try {
    if (!enforceIpRateLimit(req, res, 'pw_reset_req', 15, 300, 'Too many password reset attempts. Please wait 5 minutes.')) return;
    const { email, otp, newPassword, otpTicket } = req.body || {};
    const result = await resetPasswordWithOtpAsync(email, otp, newPassword, otpTicket);
    res.status(result.status).json(result.data);
  } catch (err) {
    sendSafe500(res, err, 'Failed to reset password');
  }
});

// 2D. Hardware Device-Locking & Registration Ceiling Check (Max 2 accounts per physical device)
app.post(['/api/auth/validate-device', '/api/auth/validate-device-and-login'], async (req, res) => {
  try {
    if (!enforceIpRateLimit(req, res, 'validate_device', 30, 300, 'Too many device validation requests. Please wait 5 minutes.')) return;
    const { email, deviceId } = req.body || {};
    const db = getDbClient();
    const result = await executeValidateDeviceAndLogin({
      db,
      email,
      deviceId,
      metadata: {
        platform: req.headers['sec-ch-ua-platform'] || req.headers['user-agent'] || 'desktop',
        ip: resolveTrustedClientIp(req) || '127.0.0.1',
        userAgent: req.headers['user-agent'] || 'node'
      }
    });
    res.status(200).json(result);
  } catch (err) {
    const status = err.httpErrorCode || (err.code === 'permission-denied' ? 403 : (err.code === 'invalid-argument' ? 400 : 500));
    res.status(status).json({
      success: false,
      code: err.code || 'internal',
      error: err.message || 'Device validation failed',
      details: err.details
    });
  }
});

// 2E. Backend Device Access Management: Revoke & Resume
app.post('/api/devices/revoke', async (req, res) => {
  try {
    const code = sanitizeTenantStoreCode(req);
    if (!code) return res.status(400).json({ success: false, error: 'Valid storeCode is required' });

    const auth = requireStrictTenantRbac(req, res, {
      targetStoreCode: code,
      requiredPermission: 'manage_devices'
    });
    if (!auth) return;

    const { deviceId } = req.body || {};
    if (!deviceId || typeof deviceId !== 'string' || !deviceId.trim()) {
      return res.status(400).json({ success: false, error: 'deviceId is required' });
    }

    if (CONFIG?.firebase?.projectId && CONFIG?.firebase?.firestoreDatabaseId) {
      const base = `https://firestore.googleapis.com/v1/projects/${CONFIG.firebase.projectId}/databases/${CONFIG.firebase.firestoreDatabaseId}/documents`;
      const rootCollection = getStoreCollectionName(code);
      const url = `${base}/${rootCollection}/${encodeURIComponent(code)}/devices/${encodeURIComponent(deviceId.trim())}?updateMask.fieldPaths=status&updateMask.fieldPaths=revokedAt`;
      const fsAuth = await getFirestoreAuthHeaders();
      const patchRes = await fetch(url, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', ...fsAuth },
        body: JSON.stringify({
          fields: {
            status: { stringValue: 'REVOKED' },
            revokedAt: { stringValue: new Date().toISOString() }
          }
        })
      });
      if (!patchRes || !patchRes.ok) {
        return res.status(patchRes?.status >= 400 ? patchRes.status : 502).json({
          success: false,
          error: `Firestore device revoke failed (${patchRes?.status || 502})`
        });
      }
    }

    res.json({ success: true, message: `Device ${deviceId} revoked`, status: 'REVOKED' });
  } catch (err) {
    res.status(502).json({ success: false, error: err.message });
  }
});

app.post('/api/devices/resume', async (req, res) => {
  try {
    const code = sanitizeTenantStoreCode(req);
    if (!code) return res.status(400).json({ success: false, error: 'Valid storeCode is required' });

    const auth = requireStrictTenantRbac(req, res, {
      targetStoreCode: code,
      requiredPermission: 'manage_devices'
    });
    if (!auth) return;

    const { deviceId } = req.body || {};
    if (!deviceId || typeof deviceId !== 'string' || !deviceId.trim()) {
      return res.status(400).json({ success: false, error: 'deviceId is required' });
    }

    if (CONFIG?.firebase?.projectId && CONFIG?.firebase?.firestoreDatabaseId) {
      const base = `https://firestore.googleapis.com/v1/projects/${CONFIG.firebase.projectId}/databases/${CONFIG.firebase.firestoreDatabaseId}/documents`;
      const rootCollection = getStoreCollectionName(code);
      const url = `${base}/${rootCollection}/${encodeURIComponent(code)}/devices/${encodeURIComponent(deviceId.trim())}?updateMask.fieldPaths=status&updateMask.fieldPaths=resumedAt`;
      const fsAuth = await getFirestoreAuthHeaders();
      const patchRes = await fetch(url, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', ...fsAuth },
        body: JSON.stringify({
          fields: {
            status: { stringValue: 'AUTHORIZED' },
            resumedAt: { stringValue: new Date().toISOString() }
          }
        })
      });
      if (!patchRes || !patchRes.ok) {
        return res.status(patchRes?.status >= 400 ? patchRes.status : 502).json({
          success: false,
          error: `Firestore device resume failed (${patchRes?.status || 502})`
        });
      }
    }

    res.json({ success: true, message: `Device ${deviceId} resumed & authorized`, status: 'AUTHORIZED' });
  } catch (err) {
    res.status(502).json({ success: false, error: err.message });
  }
});

// 2F. Admin SDK Parity Routes for Locked Firestore Collections (devices, sessions, staffSessions, invoices/void)
app.post('/api/devices/sync', async (req, res) => {
  try {
    const code = sanitizeTenantStoreCode(req);
    if (!code) {
      return res.status(400).json({ success: false, error: 'Valid storeCode is required.' });
    }
    const auth = guardRoute(req, res, {
      targetStoreCode: code,
      requiredPermission: null
    });
    if (!auth) return;

    const body = req.body || {};
    const action = String(body.action || 'register').trim().toLowerCase();
    const ALLOWED_ACTIONS = ['register', 'heartbeat', 'printer_capability', 'pair_request', 'approve_pair', 'revoke', 'resume'];
    if (!ALLOWED_ACTIONS.includes(action)) {
      return res.status(400).json({ success: false, error: 'Invalid device sync action.' });
    }

    const adminOnlyActions = new Set(['approve_pair', 'revoke', 'resume']);
    if (adminOnlyActions.has(action)) {
      const rbac = verifyEndpointAccess({ authResult: auth, eventOrReq: req, requiredPermission: 'manage_devices' });
      if (!rbac.allowed) {
        return sendRbacDenied(res, rbac);
      }
    }

    const rawDevice = (body.device && typeof body.device === 'object' && !Array.isArray(body.device)) ? body.device : {};
    const { token: _t, authToken: _at, storeCode: _sc, action: _act, device: _dev, ...topFields } = body;
    const mergedDevice = { ...topFields, ...rawDevice };
    mergedDevice.deviceId = String(mergedDevice.deviceId || mergedDevice.id || '').trim();
    if (!mergedDevice.deviceId) {
      return res.status(400).json({ success: false, error: 'Valid deviceId is required.' });
    }

    const canManageDevices = Boolean(
      auth.isSuperAdmin ||
      auth.isAdminSecret ||
      hasRolePermission(auth.role, 'manage_devices')
    );
    if (action === 'approve_pair' || action === 'resume') {
      mergedDevice.status = 'AUTHORIZED';
    } else if (action === 'revoke') {
      mergedDevice.status = 'REVOKED';
    } else if (action === 'pair_request') {
      mergedDevice.status = 'PENDING';
      mergedDevice.isMaster = false;
    } else if (!canManageDevices) {
      // Non-admin staff cannot self-authorize or promote a device to Master
      if (action === 'register') {
        mergedDevice.status = 'PENDING';
        mergedDevice.isMaster = false;
      } else {
        delete mergedDevice.status;
        delete mergedDevice.isMaster;
        delete mergedDevice.approvedAt;
        delete mergedDevice.revokedAt;
      }
    }

    const result = await upsertTenantDeviceDoc(code, mergedDevice);
    return res.status(result.success ? 200 : (result.status >= 400 ? result.status : 502)).json(result);
  } catch (err) {
    sendSafe500(res, err, 'Device sync failed');
  }
});

app.post('/api/sessions/sync', async (req, res) => {
  try {
    const code = sanitizeTenantStoreCode(req);
    if (!code) {
      return res.status(400).json({ success: false, error: 'Valid storeCode is required.' });
    }
    const auth = guardRoute(req, res, {
      targetStoreCode: code,
      requiredPermission: null
    });
    if (!auth) return;

    const body = req.body || {};
    const action = String(body.action || 'upsert').trim().toLowerCase();
    const ALLOWED_ACTIONS = ['upsert', 'heartbeat', 'end', 'remote_lock'];
    if (!ALLOWED_ACTIONS.includes(action)) {
      return res.status(400).json({ success: false, error: 'Invalid session sync action.' });
    }

    if (action === 'remote_lock') {
      const rbac = verifyEndpointAccess({ authResult: auth, eventOrReq: req, requiredPermission: 'manage_staff' });
      if (!rbac.allowed) {
        return sendRbacDenied(res, rbac);
      }
    }

    const rawSession = (body.session && typeof body.session === 'object' && !Array.isArray(body.session)) ? body.session : {};
    const { token: _t, authToken: _at, storeCode: _sc, action: _act, session: _sess, ...topFields } = body;
    let mergedSession = { ...topFields, ...rawSession };
    mergedSession.sessionId = String(mergedSession.sessionId || mergedSession.id || '').trim();
    if (!mergedSession.sessionId) {
      return res.status(400).json({ success: false, error: 'Valid sessionId is required.' });
    }

    const canManageStaff = Boolean(auth.isSuperAdmin || auth.isAdminSecret || hasRolePermission(auth.role, 'manage_staff'));
    const serverNowIso = new Date().toISOString();
    if (action === 'remote_lock') {
      mergedSession.status = 'REMOTE_LOCKED';
      mergedSession.isLocked = true;
      mergedSession.lastActiveAt = serverNowIso;
      mergedSession.lockedAt = serverNowIso;
    } else if (action === 'end') {
      if (!canManageStaff && auth.staff?.staffId) {
        if (mergedSession.staffId && String(mergedSession.staffId) !== String(auth.staff.staffId)) {
          return res.status(403).json({ success: false, reason: 'PERMISSION_DENIED', error: 'Cannot end another staff member session.' });
        }
        mergedSession = {
          sessionId: mergedSession.sessionId,
          staffId: String(auth.staff.staffId),
          status: 'ENDED',
          isLocked: true,
          lastActiveAt: mergedSession.lastActiveAt || new Date().toISOString()
        };
      } else {
        mergedSession.status = 'ENDED';
        mergedSession.isLocked = true;
      }
    } else if (!canManageStaff && auth.staff?.staffId) {
      if (mergedSession.staffId && String(mergedSession.staffId) !== String(auth.staff.staffId)) {
        return res.status(403).json({ success: false, reason: 'PERMISSION_DENIED', error: 'Cannot modify another staff member session.' });
      }
      mergedSession.staffId = String(auth.staff.staffId);
    }

    const result = await upsertTenantSessionDoc(code, mergedSession, {
      action,
      canManageStaff,
      callerStaffId: auth.staff?.staffId || null
    });
    return res.status(result.success ? 200 : (result.status >= 400 ? result.status : 502)).json(result);
  } catch (err) {
    sendSafe500(res, err, 'Session sync failed');
  }
});

app.post('/api/staff-sessions/presence', async (req, res) => {
  try {
    const code = sanitizeTenantStoreCode(req);
    if (!code) {
      return res.status(400).json({ success: false, error: 'Valid storeCode is required.' });
    }
    const auth = guardRoute(req, res, {
      targetStoreCode: code,
      requiredPermission: null
    });
    if (!auth) return;

    const body = req.body || {};
    const action = String(body.action || 'online').trim().toLowerCase();
    const ALLOWED_ACTIONS = ['online', 'away', 'offline', 'heartbeat'];
    if (!ALLOWED_ACTIONS.includes(action)) {
      return res.status(400).json({ success: false, error: 'Invalid staff presence action.' });
    }

    const canManageStaff = Boolean(auth.isSuperAdmin || auth.isAdminSecret || hasRolePermission(auth.role, 'manage_staff'));
    const requestedStaffId = String(body.staffId ?? body.id ?? '').trim();

    if (String(body.status || '').trim().toUpperCase() === 'REVOKED' && !canManageStaff) {
      return res.status(403).json({ success: false, reason: 'PERMISSION_DENIED', error: 'Only Admin/Owner can mark staff presence REVOKED.' });
    }

    let effectiveStaffId = requestedStaffId;
    if (auth.staff && auth.staff.staffId && !canManageStaff) {
      if (requestedStaffId && requestedStaffId !== String(auth.staff.staffId)) {
        return res.status(403).json({ success: false, reason: 'PERMISSION_DENIED', error: 'Staff members can only update their own presence.' });
      }
      effectiveStaffId = String(auth.staff.staffId);
    }
    if (!effectiveStaffId) {
      return res.status(400).json({ success: false, error: 'Valid staffId is required.' });
    }

    const { token: _t, authToken: _at, storeCode: _sc, action: _act, ...presenceFields } = body;
    const payload = {
      ...presenceFields,
      staffId: effectiveStaffId,
      status: presenceFields.status || (action === 'offline' ? 'OFFLINE' : (action === 'away' ? 'AWAY' : 'ONLINE'))
    };

    const result = await upsertStaffSessionPresenceDoc(code, payload);
    return res.status(result.success ? 200 : (result.status >= 400 ? result.status : 502)).json(result);
  } catch (err) {
    sendSafe500(res, err, 'Staff presence update failed');
  }
});

app.post('/api/invoices/void', async (req, res) => {
  try {
    const code = sanitizeTenantStoreCode(req);
    if (!code) {
      return res.status(400).json({ success: false, error: 'Valid storeCode is required.' });
    }
    const auth = guardRoute(req, res, {
      targetStoreCode: code,
      requiredPermission: 'void_invoice'
    });
    if (!auth) return;

    const body = req.body || {};
    const orderObj = (body.order && typeof body.order === 'object' && !Array.isArray(body.order)) ? body.order : {};
    const staffClaims = auth.staff || null;
    const verifiedVoidedById = String(staffClaims?.staffId || body.voidedByStaffId || orderObj.void_audit?.voided_by_staff_id || auth.user?.uid || 'admin');
    const verifiedVoidedByName = String(staffClaims?.staffName || body.voidedBy || orderObj.void_audit?.voided_by_name || auth.user?.email || auth.role);
    const verifiedApprovedById = String(staffClaims?.approvedById || staffClaims?.staffId || body.approvedById || body.void_audit?.approvedById || orderObj.void_audit?.approvedById || auth.user?.uid || 'admin');
    const verifiedApprovedByName = String(staffClaims?.approvedByName || staffClaims?.staffName || body.approvedByName || body.void_audit?.approvedByName || orderObj.void_audit?.approvedByName || verifiedVoidedByName);
    const verifiedApprovedByRole = String(staffClaims?.approvedByRole || auth.role || 'Admin');

    const rawInvoiceIdVal = String(body.invoiceId || body.id || body.billNo || orderObj.id || orderObj.billNo || '').trim();
    if (!rawInvoiceIdVal || rawInvoiceIdVal === '.' || rawInvoiceIdVal.includes('..') || rawInvoiceIdVal.includes('\\') || rawInvoiceIdVal.includes('%') || rawInvoiceIdVal.length > 80) {
      return res.status(400).json({ success: false, error: 'Invalid invoiceId format.' });
    }
    const voidPayload = {
      invoiceId: rawInvoiceIdVal,
      voidReason: body.voidReason || body.void_reason || body.void_audit?.void_reason || orderObj.void_reason || orderObj.void_audit?.void_reason,
      voidedAt: body.voidedAt || body.voided_at || orderObj.voided_at || new Date().toISOString(),
      voidedByStaffId: verifiedVoidedById,
      voidedBy: verifiedVoidedByName,
      approvedById: verifiedApprovedById,
      approvedByName: verifiedApprovedByName,
      approvedByRole: verifiedApprovedByRole
    };

    const result = await voidInvoiceWithAuditInFirestore(code, voidPayload);
    return res.status(result.success ? 200 : (result.status >= 400 ? result.status : 502)).json(result);
  } catch (err) {
    sendSafe500(res, err, 'Invoice void failed');
  }
});

// Mints a 1-hour RS256 Firebase Auth Custom Token for authenticated shop sessions (enables live onSnapshot)
app.all('/api/auth/firebase-token', (req, res) => {
  if (req.method !== 'GET' && req.method !== 'POST') {
    return res.status(405).json({ success: false, error: 'Method not allowed' });
  }
  if ((req.query && (req.query.token || req.query.authToken)) || (req.query && req.query.staffToken)) {
    return res.status(401).json({ success: false, error: 'Query-string bearer tokens are not permitted on this endpoint.' });
  }
  const requestedCode = sanitizeTenantStoreCode(req) || undefined;
  const auth = checkTenantAuth(req, res, requestedCode, false, { allowQueryToken: false, allowBodyToken: false });
  if (!auth.authorized) {
    return res.status(auth.status || 401).json({ success: false, error: auth.error || 'Unauthorized' });
  }
  const authUser = auth.user || {};
  const targetStore = String(auth.storeCode || requestedCode || '').trim().toUpperCase();
  if (!targetStore || targetStore === 'PLATFORM') {
    return res.status(400).json({ success: false, error: 'A valid storeCode is required to issue a Firebase token.' });
  }
  if (!authUser.role) {
    return res.status(403).json({ success: false, error: 'Authenticated role claim is required to issue a Firebase token.' });
  }

  const staffTokenHeader = String(req.headers['x-staff-token'] || '').trim();
  let effectiveRole;
  let staffId = '';
  let authScope = '';

  if (staffTokenHeader) {
    const staffCheck = verifyStaffSessionToken(staffTokenHeader, targetStore);
    if (!staffCheck.valid) {
      res.setHeader('x-staff-token-invalid', '1');
      return res.status(401).json({
        success: false,
        staffTokenInvalid: true,
        error: staffCheck.error || 'Staff session token is invalid or expired.'
      });
    }
    effectiveRole = minRoleByRank(staffCheck.role, authUser.role);
    staffId = String(staffCheck.payload?.staffId || '').trim();
    authScope = staffCheck.payload?.elevatedVoid
      ? 'elevated_void'
      : (staffCheck.payload?.elevatedMenu ? 'elevated_menu' : 'staff');
  } else {
    const callerNormRole = normalizeBackendRole(authUser.role);
    if (callerNormRole === 'Owner' || callerNormRole === 'Admin' || callerNormRole === 'SuperAdmin') {
      effectiveRole = 'staff_gate';
      authScope = 'gate';
    } else {
      effectiveRole = authUser.role;
    }
  }

  const rsToken = createFirebaseCustomToken({
    uid: authUser.uid,
    email: authUser.email || '',
    storeCode: targetStore,
    role: effectiveRole,
    ...(staffId ? { staffId } : {}),
    ...(authScope ? { authScope } : {})
  });
  return res.json({
    success: true,
    firebaseAuthReady: Boolean(rsToken),
    customToken: rsToken || null,
    storeCode: targetStore,
    role: String(effectiveRole).toLowerCase(),
    ...(staffId ? { staffId } : {}),
    ...(authScope ? { authScope } : {})
  });
});

// 3. User Signup (Email + Password account registration)
app.post(['/api/auth/signup', '/api/auth/register'], async (req, res) => {
  try {
    if (!enforceIpRateLimit(req, res, 'signup_req', 20, 600, 'Too many signup attempts from this connection. Please wait 10 minutes.')) return;
    const body = req.body || {};
    const normEmail = normalizeEmail(body.email || '');
    if (body.adminPin !== undefined && body.adminPin !== null && String(body.adminPin).trim() !== '') {
      const cleanPin = String(body.adminPin).trim();
      if (!/^\d{4}$/.test(cleanPin) || isTrivialPinServer(cleanPin)) {
        return res.status(400).json({ success: false, error: 'Admin PIN must be 4 non-trivial numeric digits (cannot be 1234, 0000, 1111, 4321).' });
      }
    }
    const provisionalStoreCode = generateStoreCode(body.shopName, normEmail);
    if (normEmail && provisionalStoreCode) {
      let existingTargetShop = null;
      let lookupThrew = false;
      try {
        existingTargetShop = await getStoreFromFirestoreREST(provisionalStoreCode);
      } catch (_) {
        lookupThrew = true;
      }
      if (existingTargetShop && existingTargetShop.success) {
        const targetOwner = normalizeEmail(existingTargetShop.ownerEmail || existingTargetShop.profile?.ownerEmail || existingTargetShop.profile?.email || '');
        const hasContent = Boolean(
          targetOwner ||
          (existingTargetShop.profile && Object.keys(existingTargetShop.profile).length > 0) ||
          (Array.isArray(existingTargetShop.staff) && existingTargetShop.staff.length > 0)
        );
        if ((hasContent && !targetOwner) || (targetOwner && targetOwner !== normEmail)) {
          return res.status(403).json({ success: false, error: 'Forbidden: target store belongs to another owner.' });
        }
      } else {
        const isAllowedTestMiss = process.env.NODE_ENV === 'test' && (lookupThrew || !existingTargetShop || !existingTargetShop.status || String(existingTargetShop.error || '').includes('Firebase configuration missing'));
        if (!(existingTargetShop && existingTargetShop.status === 404) && !isAllowedTestMiss) {
          return res.status(503).json({ success: false, error: 'Unable to verify store availability right now. Please try again.' });
        }
      }
    }

    let otpPreVerified = false;
    if (body.otp !== undefined && body.otp !== null && String(body.otp).trim() !== '') {
      if (
        isValidEmail(normEmail) &&
        body.firstName && typeof body.firstName === 'string' && body.firstName.trim() &&
        body.shopName && typeof body.shopName === 'string' && body.shopName.trim() &&
        body.password && typeof body.password === 'string' && body.password.length >= 6 &&
        (body.confirmPassword === undefined || body.confirmPassword === body.password) &&
        !hasAuthUser(normEmail)
      ) {
        const otpCheck = await verifyAndConsumeOtpRecordAsync({
          email: normEmail,
          otp: body.otp,
          expectedPurpose: 'signup',
          otpTicket: body.otpTicket || null
        });
        if (!otpCheck.ok) {
          return res.status(otpCheck.status || 400).json({
            success: false,
            error: otpCheck.error || 'Invalid or expired email verification code'
          });
        }
        otpPreVerified = true;
      }
    }

    const result = registerUser(otpPreVerified ? { ...body, otp: undefined, otpTicket: undefined } : body);
    res.status(result.status).json(stripCredentialsFromStorePayload(result.data));
  } catch (err) {
    sendSafe500(res, err, 'Failed to create account');
  }
});

// 4. User Login (Email + Password authentication fallback)
app.post(['/api/auth/login', '/api/auth/login-password'], async (req, res) => {
  try {
    if (!enforceIpRateLimit(req, res, 'login_req', 25, 300, 'Too many login attempts. Please wait 5 minutes.')) return;
    const result = loginWithPassword(req.body || {});
    if (result.status === 200 && result.data?.success && result.data?.storeCode) {
      try {
        const cloudShop = await getStoreFromFirestoreREST(result.data.storeCode).catch(() => null);
        if (cloudShop && cloudShop.success) {
          result.data.shop = stripCredentialsFromStorePayload({
            ...(result.data.shop || {}),
            storeCode: result.data.storeCode,
            name: (cloudShop.profile?.name && cloudShop.profile.name !== 'My Cafe' && cloudShop.profile.name !== 'billnaw')
              ? cloudShop.profile.name
              : (result.data.shop?.name || result.data.storeCode),
            profile: cloudShop.profile || result.data.shop?.profile,
            staff: Array.isArray(cloudShop.staff) && cloudShop.staff.length > 0 ? cloudShop.staff : result.data.shop?.staff,
            tables: cloudShop.tables && Object.keys(cloudShop.tables).length > 0 ? cloudShop.tables : result.data.shop?.tables,
            menu: Array.isArray(cloudShop.menu) ? cloudShop.menu : result.data.shop?.menu,
            menuVersion: Number(cloudShop.menuVersion || 0),
            categories: Array.isArray(cloudShop.categories) && cloudShop.categories.length > 0 ? cloudShop.categories : result.data.shop?.categories,
            deletedMenuIds: Array.isArray(cloudShop.deletedMenuIds) ? cloudShop.deletedMenuIds : [],
            deletedMenuNames: Array.isArray(cloudShop.deletedMenuNames) ? cloudShop.deletedMenuNames : []
          });
        }
      } catch (_) {}
    }
    res.status(result.status).json(stripCredentialsFromStorePayload(result.data));
  } catch (err) {
    sendSafe500(res, err, 'Failed to authenticate');
  }
});

// 5. Session Verification / Refresh
app.all('/api/auth/session', (req, res) => {
  if (req.method !== 'GET' && req.method !== 'POST') {
    return res.status(405).json({ success: false, error: 'Method Not Allowed' });
  }
  try {
    const authHeader = req.headers.authorization;
    const token = authHeader || req.headers['x-session-token'] || req.query.token || req.body?.token;
    const result = verifySession(token);
    res.status(result.status).json(stripCredentialsFromStorePayload(result.data));
  } catch (err) {
    sendSafe500(res, err, 'Failed to verify session');
  }
});

// 5B. Signed Staff PIN Session Token (P1 Anti-Spoofing RBAC, Zero-Downtime Safe)
app.post('/api/auth/staff-token', async (req, res) => {
  try {
    const requestedStore = sanitizeTenantStoreCode(req) || undefined;
    const auth = guardRoute(req, res, {
      targetStoreCode: requestedStore,
      requiredPermission: null,
      allowBodyToken: false,
      allowQueryToken: false,
      ignoreStaffToken: true
    });
    if (!auth) return;
    const storeCode = auth.storeCode || requestedStore;
    const clientIp = resolveTrustedClientIp(req);
    const rateCheck = checkRateLimit({
      key: `staff_pin_token_${clientIp}_${storeCode}`,
      limit: 20,
      windowSeconds: 300,
      message: 'Too many staff PIN verification attempts. Please wait 5 minutes.'
    });
    if (!rateCheck.allowed) {
      if (rateCheck.retryAfter) res.setHeader('Retry-After', String(rateCheck.retryAfter));
      return res.status(429).json({ success: false, error: rateCheck.error, retryAfter: rateCheck.retryAfter });
    }
    const storeRateCheck = checkRateLimit({
      key: `staff_pin_store_${storeCode}`,
      limit: 30,
      windowSeconds: 300,
      message: 'Too many staff PIN verification attempts for this store. Please wait 5 minutes.'
    });
    if (!storeRateCheck.allowed) {
      if (storeRateCheck.retryAfter) res.setHeader('Retry-After', String(storeRateCheck.retryAfter));
      return res.status(429).json({ success: false, error: storeRateCheck.error, retryAfter: storeRateCheck.retryAfter });
    }

    const { pin, staffId, elevateMenu, elevateVoid } = req.body || {};
    // Auth Security Guard (CRITICAL-1): ALWAYS verify staff PIN & Active/Revoked status against authoritative Firestore
    // (staff unlock happens ~1x/24h shift; never accept revoked staff or login-seeded default '1234' from stale cache).
    // Fall back to persistent cache / in-memory store ONLY if Firestore itself is unreachable.
    let storeState = null;
    let firestoreAuthStatus = 0;
    try {
      const cloudRes = await getStoreAuthStateFromFirestoreREST(storeCode);
      firestoreAuthStatus = Number(cloudRes?.status || 0);
      if (cloudRes && cloudRes.success && !cloudRes._fromCache) {
        storeState = cloudRes;
      }
    } catch (_) {}
    if (!storeState && firestoreAuthStatus !== 404) {
      const cachedFallback = await getStoreStateFromPersistentCache(storeCode).catch(() => null);
      if (cachedFallback && (cachedFallback._quotaFallbackActive === true || (process.env.NODE_ENV === 'test' && cachedFallback._hasFullSnapshot === true))) {
        storeState = cachedFallback;
      }
    }
    if (!storeState && firestoreAuthStatus !== 404 && process.env.NODE_ENV === 'test') {
      const memShop = getShopRecord(storeCode) || null;
      if (memShop && memShop._isLoginPlaceholder !== true) {
        storeState = memShop;
      }
    }

    const callerStaffToken = String(req.headers['x-staff-token'] || '').trim();
    const issued = issueStaffSessionTokenForStore({
      authResult: auth,
      storeState,
      pin,
      staffId,
      elevateMenu: Boolean(elevateMenu),
      elevateVoid: Boolean(elevateVoid),
      callerStaffToken
    });
    if (!issued.ok) {
      if (issued.staffTokenInvalid) {
        res.setHeader('x-staff-token-invalid', '1');
      }
      return res.status(issued.status || 401).json({
        success: false,
        ...(issued.staffTokenInvalid ? { staffTokenInvalid: true } : {}),
        ...(issued.adminPinSetupRequired ? { adminPinSetupRequired: true } : {}),
        error: issued.error
      });
    }
    if (issued.requiresFirstLoginPinChange === true) {
      return res.status(200).json({
        success: true,
        requiresFirstLoginPinChange: true,
        staffToken: null,
        staff: issued.staff,
        expiresIn: null
      });
    }
    return res.status(200).json({
      success: true,
      staffToken: issued.staffToken,
      staff: issued.staff,
      expiresIn: issued.expiresIn,
      elevatedMenu: Boolean(issued.elevatedMenu),
      elevatedVoid: Boolean(issued.elevatedVoid),
      ...(issued.approvedBy ? { approvedBy: issued.approvedBy } : {})
    });
  } catch (err) {
    sendSafe500(res, err, 'Failed to issue staff session token');
  }
});

app.post('/api/auth/staff-first-login-pin', async (req, res) => {
  try {
    const requestedStore = sanitizeTenantStoreCode(req) || undefined;
    const auth = guardRoute(req, res, {
      targetStoreCode: requestedStore,
      requiredPermission: null,
      allowBodyToken: false,
      allowQueryToken: false,
      ignoreStaffToken: true
    });
    if (!auth) return;
    const storeCode = auth.storeCode || requestedStore;
    const clientIp = resolveTrustedClientIp(req);
    const rateCheck = checkRateLimit({
      key: `staff_first_pin_${clientIp}_${storeCode}`,
      limit: 15,
      windowSeconds: 300,
      message: 'Too many first-login PIN attempts. Please wait 5 minutes.'
    });
    if (!rateCheck.allowed) {
      if (rateCheck.retryAfter) res.setHeader('Retry-After', String(rateCheck.retryAfter));
      return res.status(429).json({ success: false, error: rateCheck.error, retryAfter: rateCheck.retryAfter });
    }
    const storeRateCheck = checkRateLimit({
      key: `staff_first_pin_store_${storeCode}`,
      limit: 25,
      windowSeconds: 300,
      message: 'Too many first-login PIN attempts for this store. Please wait 5 minutes.'
    });
    if (!storeRateCheck.allowed) {
      if (storeRateCheck.retryAfter) res.setHeader('Retry-After', String(storeRateCheck.retryAfter));
      return res.status(429).json({ success: false, error: storeRateCheck.error, retryAfter: storeRateCheck.retryAfter });
    }

    const { staffId, currentOtp, newPin } = req.body || {};
    let storeState = null;
    try {
      const cloudRes = await getStoreAuthStateFromFirestoreREST(storeCode);
      if (cloudRes && cloudRes.success && !cloudRes._fromCache) {
        storeState = cloudRes;
      }
    } catch (_) {}

    const result = completeStaffFirstLoginPinForStore({
      authResult: auth,
      storeState,
      staffId,
      currentOtp,
      newPin
    });
    if (!result.ok) {
      if (result.failedAttemptStaffList) {
        await syncStoreToFirestoreREST(storeCode, { staff: result.failedAttemptStaffList }).catch(() => null);
      }
      return res.status(result.status || 400).json({ success: false, error: result.error });
    }

    const syncPayload = { staff: result.updatedStaffList };
    if (result.updatedProfile) syncPayload.profile = result.updatedProfile;
    const syncRes = await syncStoreToFirestoreREST(storeCode, syncPayload).catch(() => ({ success: false }));
    if (!syncRes || !syncRes.success || syncRes.quotaFallback === true) {
      return res.status(503).json({ success: false, error: 'Unable to persist new staff PIN right now. Please try again.' });
    }

    return res.status(200).json({
      success: true,
      staffToken: result.staffToken,
      staff: result.staff,
      expiresIn: result.expiresIn
    });
  } catch (err) {
    console.error('[EXPRESS STAFF FIRST LOGIN PIN] Error:', err && err.message ? err.message : err);
    res.status(500).json({ success: false, error: 'Failed to complete first-login PIN setup' });
  }
});

app.post('/api/auth/logout', (req, res) => {
  try {
    const auth = guardRoute(req, res, {
      requireStoreCode: false,
      requiredPermission: null,
      skipTokenRefresh: true
    });
    if (!auth) return;

    const token = req.body?.token || req.headers.authorization || req.headers['x-auth-token'] || req.headers['x-session-token'];
    const requestedEmail = req.body?.email ? normalizeEmail(req.body.email) : '';
    const callerEmail = auth.user?.email ? normalizeEmail(auth.user.email) : '';
    const canManageStaff = auth.isSuperAdmin || hasRolePermission(auth.role, 'manage_staff');

    if (requestedEmail && requestedEmail !== callerEmail && !canManageStaff) {
      return res.status(403).json({
        success: false,
        error: 'Forbidden: cannot log out another user without manage_staff permission.'
      });
    }

    const result = logoutSession(token, requestedEmail || callerEmail, {
      callerStoreCode: auth.isSuperAdmin ? null : (auth.storeCode || '__MISSING_STORE__'),
      callerEmail,
      isSuperAdmin: auth.isSuperAdmin
    });
    res.status(result.status).json(result.data);
  } catch (err) {
    sendSafe500(res, err, 'Logout failed');
  }
});

// 6. Active Sessions Management (List and Revoke per store / user)
app.get('/api/auth/sessions', (req, res) => {
  try {
    const requestedStore = sanitizeTenantStoreCode(req) || '';
    const auth = requireStrictTenantRbac(req, res, {
      targetStoreCode: requestedStore || undefined,
      requiredPermission: 'manage_staff',
      allowBodyToken: false
    });
    if (!auth) return;

    const callerRole = normalizeBackendRole(auth.user?.role || 'Cashier');
    const isSuper = Boolean(auth.isAdminSecret || callerRole === 'SuperAdmin');
    const scopedStoreCode = isSuper ? (requestedStore || auth.storeCode || undefined) : auth.storeCode;
    const rawEmail = req.query?.email;
    const scopedEmail = isSuper
      ? (rawEmail || undefined)
      : (rawEmail && normalizeEmail(rawEmail) === normalizeEmail(auth.user?.email || '') ? rawEmail : undefined);

    const sessions = listActiveSessions(scopedStoreCode, scopedEmail).map(({ token: _rawToken, ...safeSession }) => safeSession);
    res.json({
      success: true,
      storeCode: scopedStoreCode || null,
      count: sessions.length,
      sessions
    });
  } catch (err) {
    sendSafe500(res, err, 'Failed to list active sessions');
  }
});

app.post('/api/auth/sessions/revoke', (req, res) => {
  try {
    const requestedStore = sanitizeTenantStoreCode(req) || '';
    const auth = requireStrictTenantRbac(req, res, {
      targetStoreCode: requestedStore || undefined,
      requiredPermission: null,
      allowBodyToken: false
    });
    if (!auth) return;

    const { token, sessionId, storeCode, email, revokeAll, keepCurrent } = req.body || {};
    const authHeader = req.headers.authorization || '';
    const callerToken = authHeader.toLowerCase().startsWith('bearer ')
      ? authHeader.slice(7).trim()
      : (req.headers['x-auth-token'] || req.headers['x-session-token'] || '');
    const callerRole = normalizeBackendRole(auth.user?.role || 'Cashier');
    const isSuper = Boolean(auth.isAdminSecret || callerRole === 'SuperAdmin');

    const targetToken = token || sessionId;
    const isSelfRevoke = Boolean(
      !revokeAll &&
      targetToken &&
      callerToken &&
      (targetToken === callerToken ||
        targetToken === ('sess_' + crypto.createHash('sha256').update(callerToken).digest('hex').slice(0, 12)))
    );

    if (!isSelfRevoke) {
      const rbac = verifyEndpointAccess({ authResult: auth, eventOrReq: req, requiredPermission: 'manage_staff' });
      if (!rbac.allowed) {
        return sendRbacDenied(res, rbac);
      }
    }

    if (revokeAll) {
      const except = keepCurrent ? callerToken : null;
      if (storeCode || !email) {
        if (!isSuper && storeCode && String(storeCode).trim().toUpperCase() !== String(auth.storeCode || '').trim().toUpperCase()) {
          return res.status(403).json({ success: false, error: 'Cross-tenant session revocation forbidden' });
        }
        const targetStore = isSuper ? (storeCode || auth.storeCode) : auth.storeCode;
        const result = revokeSessionsForStore(targetStore, except);
        return res.status(result.status).json(result.data);
      } else if (email) {
        if (!isSuper && normalizeEmail(email) !== normalizeEmail(auth.user?.email || '')) {
          return res.status(403).json({ success: false, error: 'Cross-tenant user session revocation forbidden' });
        }
        const result = revokeSessionsForUser(email, except);
        return res.status(result.status).json(result.data);
      }
    }

    if (!targetToken) {
      return res.status(400).json({ success: false, error: 'target token or sessionId is required' });
    }

    const result = revokeSession(targetToken, isSuper ? null : (auth.storeCode || '__MISSING_STORE__'));
    res.status(result.status).json(result.data);
  } catch (err) {
    sendSafe500(res, err, 'Failed to revoke session');
  }
});

// 6B. Store Reset Data (Wipes server & cloud database and reseeds clean demo items)
app.post('/api/store/reset-data', (req, res) => {
  try {
    const requestedStore = sanitizeTenantStoreCode(req) || '';
    const auth = requireStrictTenantRbac(req, res, {
      targetStoreCode: requestedStore || undefined,
      requiredPermission: 'change_settings',
      allowBodyToken: false
    });
    if (!auth) return;

    const targetCode = requestedStore || auth.storeCode;
    if (!targetCode) {
      return res.status(400).json({ success: false, error: 'Valid storeCode is required' });
    }
    const result = resetStoreCloudData(targetCode);
    res.json(result);
  } catch (err) {
    sendSafe500(res, err, 'Failed to reset store data');
  }
});

// Strict Multi-Tenant Store Code Validator & Injection Gate
const PLACEHOLDER_STORE_CODES = new Set(['admin_pos', 'default', 'undefined', 'null', 'none']);

function sanitizeTenantStoreCode(req) {
  const candidates = [
    req.body?.storeCode,
    req.body?.shopId,
    req.body?.clientId,
    req.query?.storeCode,
    req.query?.shopId,
    req.query?.clientId,
    req.headers['x-shop-id'],
    req.headers['x-store-code'],
    req.headers['x-client-id']
  ];
  for (const raw of candidates) {
    if (!raw || typeof raw !== 'string') continue;
    const clean = raw.trim();
    if (!clean || PLACEHOLDER_STORE_CODES.has(clean.toLowerCase())) continue;
    if (/^[A-Za-z0-9_-]{3,64}$/.test(clean)) return clean;
  }
  return null;
}

// Authoritative Tenant Auth Gate Middleware / Helper (strict fail-closed)
const ALLOW_GRACEFUL_SYNC_MIGRATION = () => false;

function checkTenantAuth(req, res, targetStoreCode, allowGracefulMigration = false, options = {}) {
  const { allowBodyToken = true, allowQueryToken = true } = options;
  const authHeader = req.headers['authorization'] || '';
  let token = '';
  if (authHeader.toLowerCase().startsWith('bearer ')) {
    token = authHeader.slice(7).trim();
  } else if (req.headers['x-auth-token']) {
    token = String(req.headers['x-auth-token']).trim();
  } else if (req.headers['x-session-token']) {
    token = String(req.headers['x-session-token']).trim();
  } else if (allowQueryToken && (req.query?.authToken || req.query?.token)) {
    token = String(req.query.authToken || req.query.token).trim();
  } else if (allowBodyToken && req.body?.token) {
    token = String(req.body.token).trim();
  }

  const auth = verifyTenantAuthorization({ token, targetStoreCode, allowGracefulMigration: false });
  if (auth.authorized) {
    const sliding = computeSlidingTokenRefreshes(req, auth, targetStoreCode);
    if (sliding.refreshedToken) auth.refreshedToken = sliding.refreshedToken;
    if (sliding.refreshedStaffToken) auth.refreshedStaffToken = sliding.refreshedStaffToken;
  }
  if (auth.refreshedToken) {
    res.setHeader('x-refreshed-token', auth.refreshedToken);
  }
  if (auth.refreshedStaffToken) {
    res.setHeader('x-refreshed-staff-token', auth.refreshedStaffToken);
  }
  return auth;
}

function sendRbacDenied(res, rbac) {
  if (rbac && rbac.staffTokenInvalid) {
    res.setHeader('x-staff-token-invalid', '1');
  }
  const status = (rbac && rbac.status) || 403;
  const reason = (rbac && rbac.reason) || (status === 403 ? 'PERMISSION_DENIED' : undefined);
  return res.status(status).json({
    success: false,
    ...(reason ? { reason } : {}),
    error: (rbac && rbac.error) || 'Access denied.'
  });
}

function requireStrictTenantRbac(req, res, options = {}) {
  return guardRoute(req, res, options);
}

// 6B2. High-Reliability Store Data & Staff Dual-Sync API (Multi-Tenant Isolated)
app.get('/api/sync/store-data', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const storeCode = sanitizeTenantStoreCode(req);
    if (!storeCode) {
      return res.status(400).json({ success: false, error: 'A valid storeCode is required. Tenant separation enforced.' });
    }
    const auth = guardRoute(req, res, { targetStoreCode: storeCode, requiredPermission: null });
    if (!auth) return;
    const since = typeof req.query?.since === 'string' ? req.query.since.trim() : null;
    const rawMetaVersion = Number(req.query?.metaVersion || 0);
    const metaVersion = (Number.isFinite(rawMetaVersion) && rawMetaVersion > 0 && rawMetaVersion <= Date.now() + 60000)
      ? Math.floor(rawMetaVersion)
      : 0;
    const callerScope = String(auth.staff?.staffId || auth.user?.uid || auth.role || 'anon').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 48);
    const canBypassCache = () => {
      const callerMetaRate = checkRateLimit({ key: `sync_meta_${String(storeCode).toUpperCase()}_${callerScope}`, limit: 15, windowSeconds: 60 });
      if (!callerMetaRate.allowed) return false;
      const storeMetaRate = checkRateLimit({ key: `sync_meta_store_${String(storeCode).toUpperCase()}`, limit: 30, windowSeconds: 60 });
      return storeMetaRate.allowed;
    };
    let forceRefresh = req.query?.force === '1' || req.query?.force === 'true';
    if (forceRefresh) {
      const forceRate = checkRateLimit({ key: `sync_force_${String(storeCode).toUpperCase()}_${callerScope}`, limit: 10, windowSeconds: 60 });
      if (!forceRate.allowed) forceRefresh = false;
    }
    const fullReportsRbac = verifyEndpointAccess({ authResult: auth, eventOrReq: req, requiredPermission: 'view_reports' });
    const settleRbacRead = verifyEndpointAccess({ authResult: auth, eventOrReq: req, requiredPermission: 'settle_bills' });
    const hydrateInvoices = req.query?.hydrateInvoices === '1' || req.query?.hydrateInvoices === 'true';
    const result = await getStoreFromFirestoreREST(storeCode, { since, forceRefresh, hydrateInvoices, metaVersion, canBypassCache });
    const status = result.status || (result.success ? 200 : 500);
    const roleFiltered = result.success
      ? sanitizeStoreDataForRole(result, {
          hasFullReports: Boolean(fullReportsRbac.allowed),
          hasSettleBills: Boolean(settleRbacRead.allowed)
        })
      : result;
    res.status(status).json(roleFiltered);
  } catch (err) {
    sendSafe500(res, err, 'Fetch failed');
  }
});

app.get('/api/sync/invoices', async (req, res) => {
  try {
    const code = sanitizeTenantStoreCode(req);
    if (!code) {
      return res.status(400).json({ success: false, error: 'A valid storeCode is required. Tenant separation enforced.' });
    }
    const auth = guardRoute(req, res, {
      targetStoreCode: code,
      allowedPermissions: ['view_reports', 'settle_bills']
    });
    if (!auth) return;
    const pageSize = parseInt(req.query.pageSize, 10) || 50;
    const pageToken = req.query.pageToken || null;
    const fullReportsInvRbac = verifyEndpointAccess({ authResult: auth, eventOrReq: req, requiredPermission: 'view_reports' });
    if (!fullReportsInvRbac.allowed && pageToken) {
      return res.status(403).json({ success: false, error: 'Cashier invoice archive pagination is restricted to Admin/Manager.' });
    }
    const result = await getInvoicesFromFirestoreREST(code, { pageSize, pageToken });
    const filteredInv = result.success
      ? filterInvoicesForRole(result, { hasFullReports: Boolean(fullReportsInvRbac.allowed) })
      : result;
    res.status(filteredInv.success ? 200 : (filteredInv.status >= 400 ? filteredInv.status : 500)).json(filteredInv);
  } catch (err) {
    sendSafe500(res, err, 'Failed to fetch invoices');
  }
});

app.get('/api/sync/reports', async (req, res) => {
  try {
    const code = sanitizeTenantStoreCode(req);
    if (!code) {
      return res.status(400).json({ success: false, error: 'A valid storeCode is required. Tenant separation enforced.' });
    }
    const auth = guardRoute(req, res, {
      targetStoreCode: code,
      allowedPermissions: ['view_reports', 'settle_bills']
    });
    if (!auth) return;
    const date = req.query.date || null;
    const summaryScope = req.query.summaryScope || null;
    const pageSize = parseInt(req.query.pageSize, 10) || 30;
    const pageToken = req.query.pageToken || null;
    const fullReportsRbac = verifyEndpointAccess({ authResult: auth, eventOrReq: req, requiredPermission: 'view_reports' });
    const result = await resolveReportsForRole({
      storeCode: code,
      date,
      summaryScope,
      pageSize,
      pageToken,
      hasFullReports: Boolean(fullReportsRbac.allowed)
    });
    res.status(result.success ? 200 : (result.status >= 400 ? result.status : 500)).json(result);
  } catch (err) {
    sendSafe500(res, err, 'Failed to fetch reports');
  }
});

app.post('/api/sync/store-data', async (req, res) => {
  try {
    const code = sanitizeTenantStoreCode(req);
    if (!code) {
      return res.status(400).json({ success: false, error: 'A valid storeCode is required. Cross-tenant data injection prevented.' });
    }
    const auth = checkTenantAuth(req, res, code, ALLOW_GRACEFUL_SYNC_MIGRATION());
    if (!auth.authorized) {
      return res.status(auth.status || 401).json({
        success: false,
        ...(auth.reason ? { reason: auth.reason } : {}),
        error: auth.error
      });
    }
    const { ownerEmail, profile, staff, replaceStaff, deletedStaffId, deletedStaffIds, tables, menu, deletedMenuIds, deletedMenuNames, menuVersion, categories, history, expenses, customers, khata, kots, dailyReport, stockUpdates, stockDeltas, stockModifiedIds, replaceMenu } = req.body || {};

    if (staff !== undefined || replaceStaff !== undefined || deletedStaffId !== undefined || deletedStaffIds !== undefined) {
      const staffRbac = verifyEndpointAccess({ authResult: auth, eventOrReq: req, requiredPermission: 'manage_staff' });
      if (!staffRbac.allowed) {
        return sendRbacDenied(res, staffRbac);
      }
    }
    if (menu !== undefined || deletedMenuIds !== undefined || deletedMenuNames !== undefined || menuVersion !== undefined || categories !== undefined || stockModifiedIds !== undefined) {
      const menuRbac = verifyEndpointAccess({ authResult: auth, eventOrReq: req, requiredPermission: 'manage_menu' });
      if (!menuRbac.allowed) {
        return sendRbacDenied(res, menuRbac);
      }
    }
    if (tables !== undefined || customers !== undefined) {
      const opsRbac = verifyEndpointAccess({ authResult: auth, eventOrReq: req, requiredPermission: 'take_orders' });
      if (!opsRbac.allowed) {
        return sendRbacDenied(res, opsRbac);
      }
      if (tables && typeof tables === 'object' && !Array.isArray(tables)) {
        const hasNonObjectTable = Object.values(tables).some(t => t !== undefined && t !== null && (typeof t !== 'object' || Array.isArray(t)));
        if (hasNonObjectTable) {
          return res.status(400).json({ success: false, error: 'Invalid table payload: table entries must be objects.' });
        }
        const settlementKeys = Object.keys(tables).filter(k => {
          const t = tables[k];
          if (!t || typeof t !== 'object') return false;
          const st = String(t.status || '').trim().toLowerCase();
          return st === 'billed' || st === 'cleared' || Boolean(t.lastOrderId);
        });
        if (settlementKeys.length > 0) {
          const settleTableRbac = verifyEndpointAccess({ authResult: auth, eventOrReq: req, requiredPermission: 'settle_bills' });
          if (!settleTableRbac.allowed) {
            if (settlementKeys.length === Object.keys(tables).length) {
              return sendRbacDenied(res, settleTableRbac);
            }
            for (const sk of settlementKeys) delete tables[sk];
          }
        }
      }
    }
    if (expenses !== undefined || dailyReport !== undefined) {
      const reportWriteRbac = verifyEndpointAccess({ authResult: auth, eventOrReq: req, requiredPermission: 'view_reports' });
      if (!reportWriteRbac.allowed) {
        return sendRbacDenied(res, reportWriteRbac);
      }
    }
    if (kots !== undefined) {
      const kotOrderRbac = verifyEndpointAccess({ authResult: auth, eventOrReq: req, requiredPermission: 'take_orders' });
      if (!kotOrderRbac.allowed) {
        if (kotOrderRbac.staffTokenInvalid) {
          return sendRbacDenied(res, kotOrderRbac);
        }
        const kotPrepRbac = verifyEndpointAccess({ authResult: auth, eventOrReq: req, requiredPermission: 'update_prep_status' });
        if (!kotPrepRbac.allowed) {
          return sendRbacDenied(res, kotPrepRbac);
        }
      }
    }
    if (history !== undefined) {
      const settleRbac = verifyEndpointAccess({ authResult: auth, eventOrReq: req, requiredPermission: 'settle_bills' });
      if (!settleRbac.allowed) {
        return sendRbacDenied(res, settleRbac);
      }
    }
    if (khata !== undefined) {
      const khataRbac = verifyEndpointAccess({ authResult: auth, eventOrReq: req, requiredPermission: 'settle_bills' });
      if (!khataRbac.allowed) {
        return sendRbacDenied(res, khataRbac);
      }
    }
    if (stockUpdates !== undefined || stockDeltas !== undefined) {
      const stockRbac = verifyEndpointAccess({ authResult: auth, eventOrReq: req, requiredPermission: 'settle_bills' });
      if (!stockRbac.allowed) {
        return sendRbacDenied(res, stockRbac);
      }
    }

    const settingsRbac = verifyEndpointAccess({ authResult: auth, eventOrReq: req, requiredPermission: 'change_settings' });
    const hasOperationalPayload = (
      tables !== undefined ||
      kots !== undefined ||
      menu !== undefined ||
      categories !== undefined ||
      menuVersion !== undefined ||
      deletedMenuIds !== undefined ||
      deletedMenuNames !== undefined ||
      history !== undefined ||
      customers !== undefined ||
      expenses !== undefined ||
      khata !== undefined ||
      dailyReport !== undefined ||
      stockUpdates !== undefined ||
      stockDeltas !== undefined
    );
    if (!settingsRbac.allowed && !hasOperationalPayload && (ownerEmail !== undefined || profile !== undefined)) {
      return sendRbacDenied(res, settingsRbac);
    }

    // Normalize and link ownerEmail with shop profile only for callers permitted to change settings
    const normalizedEmail = settingsRbac.allowed
      ? (ownerEmail || profile?.ownerEmail || profile?.email || req.headers['x-shop-email'] || '').trim().toLowerCase()
      : '';
    const safeProfile = settingsRbac.allowed && profile
      ? { ...profile, ownerEmail: normalizedEmail || profile.ownerEmail }
      : undefined;

    const menuStockRbac = verifyEndpointAccess({ authResult: auth, eventOrReq: req, requiredPermission: 'manage_menu' });
    const settleBillsRbac = verifyEndpointAccess({ authResult: auth, eventOrReq: req, requiredPermission: 'settle_bills' });
    const voidAndEditRbac = verifyEndpointAccess({ authResult: auth, eventOrReq: req, requiredPermission: 'void_invoice' });
    const supervisorEditRbac = verifyEndpointAccess({ authResult: auth, eventOrReq: req, requiredPermission: 'apply_discount' });
    const allowVoidAndEdit = Boolean(
      (voidAndEditRbac.allowed && !voidAndEditRbac.elevatedVoid) ||
      (supervisorEditRbac.allowed && String(supervisorEditRbac.role || '').trim().toLowerCase() === 'manager')
    );
    const allowVoidOnly = Boolean(voidAndEditRbac.allowed && voidAndEditRbac.elevatedVoid === true);

    const verifiedEditorRole = String(voidAndEditRbac.role || supervisorEditRbac.role || auth.role || '').trim();
    const result = await syncStoreToFirestoreREST(code, {
      ownerEmail: normalizedEmail || undefined,
      profile: safeProfile,
      allowVoidAndEdit,
      allowVoidOnly,
      verifiedEditorRole,
      staff, replaceStaff, deletedStaffId, deletedStaffIds, tables, menu, deletedMenuIds, deletedMenuNames, menuVersion, categories, history, expenses, customers, khata, kots, dailyReport, stockUpdates, stockDeltas, stockModifiedIds, replaceMenu
    }, { canEditStock: Boolean(menuStockRbac.allowed), canDeleteStockLevels: allowVoidAndEdit, canRestoreStock: allowVoidAndEdit, canSettleBills: Boolean(settleBillsRbac.allowed) });
    res.status(result.success ? 200 : (result.status >= 400 ? result.status : 500)).json(result);
  } catch (err) {
    sendSafe500(res, err, 'Sync failed');
  }
});

app.post('/api/sync/staff', async (req, res) => {
  try {
    const code = sanitizeTenantStoreCode(req);
    if (!code) {
      return res.status(400).json({ success: false, error: 'A valid storeCode is required. Tenant separation enforced.' });
    }
    const auth = checkTenantAuth(req, res, code, ALLOW_GRACEFUL_SYNC_MIGRATION());
    if (!auth.authorized) {
      return res.status(auth.status || 401).json({
        success: false,
        ...(auth.reason ? { reason: auth.reason } : {}),
        error: auth.error
      });
    }
    const rbac = verifyEndpointAccess({ authResult: auth, eventOrReq: req, requiredPermission: 'manage_staff' });
    if (!rbac.allowed) {
      return sendRbacDenied(res, rbac);
    }
    const { staff, replaceStaff, deletedStaffId, deletedStaffIds } = req.body || {};
    const result = await syncStoreToFirestoreREST(code, { staff, replaceStaff, deletedStaffId, deletedStaffIds });
    res.status(result.success ? 200 : (result.status >= 400 ? result.status : 500)).json(result);
  } catch (err) {
    sendSafe500(res, err, 'Staff sync failed');
  }
});

app.post('/api/sync/staff/delete', async (req, res) => {
  try {
    const code = sanitizeTenantStoreCode(req);
    if (!code) {
      return res.status(400).json({ success: false, error: 'A valid storeCode is required. Tenant separation enforced.' });
    }
    const auth = checkTenantAuth(req, res, code, ALLOW_GRACEFUL_SYNC_MIGRATION());
    if (!auth.authorized) {
      return res.status(auth.status || 401).json({
        success: false,
        ...(auth.reason ? { reason: auth.reason } : {}),
        error: auth.error
      });
    }
    const rbac = verifyEndpointAccess({ authResult: auth, eventOrReq: req, requiredPermission: 'manage_staff' });
    if (!rbac.allowed) {
      return sendRbacDenied(res, rbac);
    }
    const { staffId, staff } = req.body || {};
    const result = await deleteStaffFromFirestoreREST(code, staffId, staff);
    res.status(result.success ? 200 : (result.status >= 400 ? result.status : 500)).json(result);
  } catch (err) {
    sendSafe500(res, err, 'Staff deletion sync failed');
  }
});

// 6C. Subscription & Plan Features API (Milestone 1)

// GET /api/subscription/status?email=...&shopId=... (Authenticated & Tenant-Scoped)
app.get('/api/subscription/status', async (req, res) => {
  try {
    const auth = guardRoute(req, res, { requiredPermission: null });
    if (!auth) return;

    const rawEmail = req.query.email || req.query.shopEmail;
    const rawShopId = req.query.shopId || req.query.storeCode;

    const email = rawEmail ? normalizeEmail(rawEmail) : '';
    const rawTrimmedShop = rawShopId ? String(rawShopId).trim() : '';
    const isAdminPosPlaceholder = rawTrimmedShop.toLowerCase() === 'admin_pos';
    const rawHeaderStore = sanitizeTenantStoreCode(req) || auth.storeCode;
    const shopId = (!rawTrimmedShop || isAdminPosPlaceholder) ? rawHeaderStore : rawTrimmedShop;

    if (email && !isValidEmail(email)) {
      return res.status(400).json({
        success: false,
        error: 'Invalid email address provided.'
      });
    }

    const subscription = await getShopSubscription(shopId, email);
    if (!subscription) {
      return res.status(404).json({
        success: false,
        error: 'Shop not found for the provided identifier.'
      });
    }

    if (!auth.isSuperAdmin) {
      const subStore = String(subscription.shopId || '').trim().toUpperCase();
      const callerStore = String(auth.storeCode || '').trim().toUpperCase();
      const subEmail = normalizeEmail(subscription.shopEmail || '');
      const callerEmail = normalizeEmail(auth.user?.email || '');
      if ((subStore && subStore !== callerStore) || (!subStore && email && subEmail !== callerEmail)) {
        return res.status(403).json({
          success: false,
          error: 'Cross-tenant subscription access forbidden.'
        });
      }
    }

    return res.status(200).json({
      success: true,
      subscription
    });
  } catch (err) {
    const status = (err && (err.status === 429 || err.status === 503)) ? err.status : 500;
    res.status(status).json({ success: false, temporaryUnavailable: Boolean(err && err.temporaryUnavailable), error: err.message || 'Failed to retrieve subscription status' });
  }
});

// POST /api/subscription/manage
app.post('/api/subscription/manage', async (req, res) => {
  try {
    const { shopEmail, email: bodyEmail, shopId, storeCode: bodyStoreCode, action, reason, updatedBy } = req.body || {};

    const email = (shopEmail || bodyEmail || req.headers['x-shop-email']) ? normalizeEmail(shopEmail || bodyEmail || req.headers['x-shop-email']) : '';
    const rawShopId = (shopId || bodyStoreCode || req.headers['x-shop-id']) ? String(shopId || bodyStoreCode || req.headers['x-shop-id']).trim() : '';
    const cleanShopId = rawShopId && !PLACEHOLDER_STORE_CODES.has(rawShopId.toLowerCase()) ? rawShopId : '';

    // Enforce strict authentication and RBAC unconditionally (allowGracefulMigration = false)
    const auth = guardRoute(req, res, {
      targetStoreCode: cleanShopId || undefined,
      requiredPermission: 'manage_subscription'
    });
    if (!auth) return;

    if (!action || (!email && !cleanShopId)) {
      return res.status(400).json({
        success: false,
        error: "Missing required field: action ('ACTIVE', 'PAUSED', 'RESUMED', 'REVOKED') and at least one of shopEmail or shopId."
      });
    }

    if (email && !isValidEmail(email)) {
      return res.status(400).json({
        success: false,
        error: 'Invalid shopEmail address format.'
      });
    }

    const isSuper = Boolean(auth.isAdminSecret || auth.isSuperAdmin);
    const lookupStoreId = isSuper ? cleanShopId : (cleanShopId || auth.storeCode);
    const lookupEmail = (!lookupStoreId || isSuper) ? email : '';
    const currentSub = await getShopSubscription(lookupStoreId, lookupEmail);
    if (!currentSub) {
      return res.status(404).json({
        success: false,
        error: 'Shop not found for the provided email or shopId.'
      });
    }

    if (!isSuper) {
      const authStore = String(auth.storeCode || '').trim().toUpperCase();
      const subStore = String(currentSub.shopId || '').trim().toUpperCase();
      if (!authStore || (subStore && authStore !== subStore)) {
        return res.status(403).json({
          success: false,
          error: `Cross-tenant access forbidden: store [${authStore || 'NONE'}] cannot manage subscription for [${subStore}].`
        });
      }
      if (!cleanShopId && email && auth.user?.email && normalizeEmail(auth.user.email) !== email) {
        return res.status(403).json({
          success: false,
          error: 'Cross-tenant access forbidden: email does not match authenticated account.'
        });
      }
      if (cleanShopId && email && currentSub.shopEmail && normalizeEmail(currentSub.shopEmail) !== email) {
        return res.status(403).json({
          success: false,
          error: 'Cross-tenant access forbidden: email does not match target store subscription.'
        });
      }
      if (String(currentSub.status || '').toUpperCase() === 'REVOKED') {
        return res.status(403).json({
          success: false,
          error: 'Only platform SuperAdmin can reinstate a revoked subscription.'
        });
      }
    }

    const transition = validateSubscriptionTransition(currentSub.status, action);
    if (!transition.allowed) {
      return res.status(transition.statusCode).json({
        success: false,
        error: transition.error
      });
    }

    const updatedSub = {
      ...currentSub,
      status: transition.resultingStatus,
      plan: req.body?.plan || currentSub.plan || 'billnaw Pro',
      statusReason: reason ? String(reason).slice(0, 500) : '',
      updatedAt: new Date().toISOString(),
      updatedBy: updatedBy || 'admin'
    };

    const propagationResult = await updateShopSubscription(updatedSub.shopId, updatedSub);

    return res.status(200).json({
      success: true,
      message: `Subscription status successfully updated to ${updatedSub.status}`,
      previousStatus: currentSub.status,
      status: updatedSub.status,
      subscription: updatedSub,
      propagated: propagationResult
    });
  } catch (err) {
    const status = (err && (err.status === 429 || err.status === 503)) ? err.status : 500;
    res.status(status).json({ success: false, temporaryUnavailable: Boolean(err && err.temporaryUnavailable), error: err.message || 'Failed to manage subscription' });
  }
});

app.get('/api/subscription/features', async (req, res) => {
  try {
    let resolvedValidUntil = null;
    try {
      const storeCode = sanitizeTenantStoreCode(req) || '';
      const rawEmail = req.query?.email || req.query?.shopEmail || req.headers['x-shop-email'] || '';
      const cleanEmail = rawEmail ? normalizeEmail(rawEmail) : '';
      const authHeader = req.headers.authorization || req.headers['x-auth-token'] || req.headers['x-session-token'] || '';
      let lookupStore = storeCode;
      let lookupEmail = cleanEmail;
      if (authHeader) {
        const authCheck = verifyTenantAuthorization({ token: String(authHeader), targetStoreCode: storeCode || null, allowGracefulMigration: false });
        if (authCheck.authorized) {
          lookupStore = lookupStore || authCheck.storeCode || '';
          lookupEmail = lookupEmail || normalizeEmail(authCheck.user?.email || '');
        }
      }
      if (lookupStore || (lookupEmail && isValidEmail(lookupEmail))) {
        const sub = await getShopSubscription(lookupStore, lookupEmail).catch(() => null);
        if (sub && sub.validUntil) {
          resolvedValidUntil = sub.validUntil;
        }
      }
    } catch (_) {}
    res.json({
      success: true,
      plan: 'Pro Plan',
      tier: 'pro',
      status: 'active',
      validUntil: resolvedValidUntil,
      features: {
        culinaryBatchEngine: true,
        aiMenuOcr: true,
        barLiquidTelemetry: true,
        centralKitchenTransfers: true,
        whatsAppMarketing: true,
        liveFoodCosting: true,
        predictiveForecasting: true
      }
    });
  } catch (err) {
    sendSafe500(res, err, 'Failed to load subscription');
  }
});

// ==========================================
// ==========================================
// 7. Restaurant Inventory & Indian Culinary Architecture API (Authenticated, Multi-Tenant & RBAC)
// ==========================================

function sendInventoryError(res, err) {
  const status = (err && (err.status === 503 || err.inventoryUnavailable)) ? 503 : 500;
  return res.status(status).json({
    success: false,
    error: err?.message || 'Inventory error',
    ...(status === 503 ? { temporaryUnavailable: true } : {})
  });
}

function guardInventoryRoute(req, res, rbacOptions = {}) {
  const targetStore = sanitizeTenantStoreCode(req) || undefined;
  const auth = guardRoute(req, res, { targetStoreCode: targetStore, ...rbacOptions });
  if (!auth) return null;
  return { auth, storeCode: targetStore || auth.storeCode };
}

// Bundled zero-load snapshot (replaces 8 parallel /api/inventory/* calls; strict manage_inventory RBAC + tenant-scoped ETag/304)
app.get('/api/inventory/snapshot', async (req, res) => {
  try {
    const ctx = guardInventoryRoute(req, res, { requiredPermission: 'manage_inventory' });
    if (!ctx) return;
    res.set('Cache-Control', 'no-store');
    res.vary('Origin');
    res.vary('Authorization');
    res.vary('x-store-code');
    res.vary('x-shop-id');
    res.vary('x-client-id');
    res.vary('x-staff-token');
    const rawIfNoneMatch = String(req.headers['if-none-match'] || '').trim();
    const etagMatch = rawIfNoneMatch.match(/^(?:W\/)?["']?v-(?:([A-Za-z0-9_-]+)-)?(\d+)["']?$/i);
    const etagTenantOk = !etagMatch || !etagMatch[1] || etagMatch[1].toUpperCase() === String(ctx.storeCode || '').toUpperCase();
    const headerVer = (etagMatch && etagTenantOk) ? Number(etagMatch[2]) : 0;
    const sinceParam = req.query?.sinceVersion !== undefined ? Number(req.query.sinceVersion) : 0;
    const sinceVersion = (Number.isFinite(sinceParam) && sinceParam > 0) ? sinceParam : ((Number.isFinite(headerVer) && headerVer > 0) ? headerVer : 0);
    const snapshot = await executeTenantInventoryRead(ctx.storeCode, (sc) => getInventorySnapshot(sc, { sinceVersion }));
    if (snapshot && snapshot.culinary_version > 0) {
      res.set('ETag', `"v-${ctx.storeCode}-${snapshot.culinary_version}"`);
    }
    if (snapshot && snapshot.not_modified && !req.query?.sinceVersion && headerVer > 0) {
      return res.status(304).end();
    }
    res.json(snapshot);
  } catch (err) {
    sendInventoryError(res, err);
  }
});

// Raw materials
app.get('/api/inventory/raw-materials', async (req, res) => {
  try {
    const ctx = guardInventoryRoute(req, res, { requiredPermission: 'manage_inventory' });
    if (!ctx) return;
    const materials = await executeTenantInventoryRead(ctx.storeCode, (sc) => getRawMaterials(sc));
    res.json({ success: true, materials });
  } catch (err) {
    sendInventoryError(res, err);
  }
});

app.post('/api/inventory/raw-materials', async (req, res) => {
  try {
    const ctx = guardInventoryRoute(req, res, { requiredPermission: 'manage_inventory' });
    if (!ctx) return;
    const result = await executeTenantInventoryMutation(ctx.storeCode, (sc) => addRawMaterial(req.body, sc));
    res.status(result.status).json(result.data);
  } catch (err) {
    sendInventoryError(res, err);
  }
});

app.put('/api/inventory/raw-materials/:id', async (req, res) => {
  try {
    const ctx = guardInventoryRoute(req, res, { requiredPermission: 'manage_inventory' });
    if (!ctx) return;
    const result = await executeTenantInventoryMutation(ctx.storeCode, (sc) => updateRawMaterial(req.params.id, req.body, sc));
    res.status(result.status).json(result.data);
  } catch (err) {
    sendInventoryError(res, err);
  }
});

app.delete('/api/inventory/raw-materials/:id', async (req, res) => {
  try {
    const ctx = guardInventoryRoute(req, res, { requiredPermission: 'manage_inventory' });
    if (!ctx) return;
    const force = String(req.query?.force || req.body?.force || '').toLowerCase() === 'true';
    const result = await executeTenantInventoryMutation(ctx.storeCode, (sc) => deleteRawMaterial(req.params.id, { force }, sc));
    res.status(result.status).json(result.data);
  } catch (err) {
    sendInventoryError(res, err);
  }
});

app.post('/api/inventory/raw-materials/stock', async (req, res) => {
  try {
    const ctx = guardInventoryRoute(req, res, { requiredPermission: 'manage_inventory' });
    if (!ctx) return;
    const { materialId, id, adjustment, stock, isAbsolute } = req.body || {};
    const result = await executeTenantInventoryMutation(ctx.storeCode, (sc) => updateRawMaterialStock(materialId || id, adjustment ?? stock, isAbsolute, sc));
    res.status(result.status).json(result.data);
  } catch (err) {
    sendInventoryError(res, err);
  }
});

app.post('/api/inventory/raw-materials/price', async (req, res) => {
  try {
    const ctx = guardInventoryRoute(req, res, { requiredPermission: 'manage_inventory' });
    if (!ctx) return;
    const { materialId, id, price, newPrice } = req.body || {};
    const result = await executeTenantInventoryMutation(ctx.storeCode, (sc) => updateRawMaterialPrice(materialId || id, newPrice ?? price, sc));
    res.status(result.status).json(result.data);
  } catch (err) {
    sendInventoryError(res, err);
  }
});

// Sub-recipes (Nested batching & morning commissary)
app.get('/api/inventory/sub-recipes', async (req, res) => {
  try {
    const ctx = guardInventoryRoute(req, res, { requiredPermission: 'manage_inventory' });
    if (!ctx) return;
    const sub_recipes = await executeTenantInventoryRead(ctx.storeCode, (sc) => getSubRecipes(sc));
    res.json({ success: true, sub_recipes });
  } catch (err) {
    sendInventoryError(res, err);
  }
});

app.post('/api/inventory/sub-recipes', async (req, res) => {
  try {
    const ctx = guardInventoryRoute(req, res, { requiredPermission: 'manage_inventory' });
    if (!ctx) return;
    const result = await executeTenantInventoryMutation(ctx.storeCode, (sc) => saveSubRecipe(req.body, sc));
    res.status(result.status).json(result.data);
  } catch (err) {
    sendInventoryError(res, err);
  }
});

app.put('/api/inventory/sub-recipes/:id', async (req, res) => {
  try {
    const ctx = guardInventoryRoute(req, res, { requiredPermission: 'manage_inventory' });
    if (!ctx) return;
    const result = await executeTenantInventoryMutation(ctx.storeCode, (sc) => saveSubRecipe({ ...(req.body || {}), id: req.params.id }, sc));
    res.status(result.status).json(result.data);
  } catch (err) {
    sendInventoryError(res, err);
  }
});

app.delete('/api/inventory/sub-recipes/:id', async (req, res) => {
  try {
    const ctx = guardInventoryRoute(req, res, { requiredPermission: 'manage_inventory' });
    if (!ctx) return;
    const force = String(req.query?.force || req.body?.force || '').toLowerCase() === 'true';
    const result = await executeTenantInventoryMutation(ctx.storeCode, (sc) => deleteSubRecipe(req.params.id, { force }, sc));
    res.status(result.status).json(result.data);
  } catch (err) {
    sendInventoryError(res, err);
  }
});

app.post('/api/inventory/batch-produce', async (req, res) => {
  try {
    const ctx = guardInventoryRoute(req, res, { requiredPermission: 'manage_inventory' });
    if (!ctx) return;
    const { subRecipeId, id, quantity, produceQuantity } = req.body || {};
    const result = await executeTenantInventoryMutation(ctx.storeCode, (sc) => produceMorningBatch(subRecipeId || id, produceQuantity ?? quantity, sc));
    res.status(result.status).json(result.data);
  } catch (err) {
    sendInventoryError(res, err);
  }
});

// Dish recipes mapping (Allowed for manage_inventory or manage_menu including elevated Cashier)
app.get('/api/inventory/recipes', async (req, res) => {
  try {
    const ctx = guardInventoryRoute(req, res, { allowedPermissions: ['manage_inventory', 'manage_menu'] });
    if (!ctx) return;
    const recipes = await executeTenantInventoryRead(ctx.storeCode, (sc) => getDishRecipes(sc));
    res.json({ success: true, recipes });
  } catch (err) {
    sendInventoryError(res, err);
  }
});

// Configure / Save dish recipe
app.post(['/api/inventory/recipes', '/api/inventory/save-recipe'], async (req, res) => {
  try {
    const ctx = guardInventoryRoute(req, res, { allowedPermissions: ['manage_inventory', 'manage_menu'] });
    if (!ctx) return;
    const result = await executeTenantInventoryMutation(ctx.storeCode, (sc) => saveDishRecipe(req.body, sc));
    res.status(result.status).json(result.data);
  } catch (err) {
    sendInventoryError(res, err);
  }
});

app.delete('/api/inventory/recipes/:id', async (req, res) => {
  try {
    const ctx = guardInventoryRoute(req, res, { requiredPermission: 'manage_inventory' });
    if (!ctx) return;
    const result = await executeTenantInventoryMutation(ctx.storeCode, (sc) => deleteDishRecipe(req.params.id, sc));
    res.status(result.status).json(result.data);
  } catch (err) {
    sendInventoryError(res, err);
  }
});

// Approx Auto-Fill suggestion
app.get('/api/inventory/auto-fill', (req, res) => {
  try {
    const auth = guardRoute(req, res, { allowedPermissions: ['manage_inventory', 'manage_menu'] });
    if (!auth) return;
    const suggestion = getApproxAutoFill(req.query.dish_name || req.query.name, req.query.category);
    res.json({ success: true, auto_fill: suggestion });
  } catch (err) {
    sendInventoryError(res, err);
  }
});

// Update item alert threshold
app.post('/api/inventory/alert-threshold', async (req, res) => {
  try {
    const ctx = guardInventoryRoute(req, res, { requiredPermission: 'manage_inventory' });
    if (!ctx) return;
    const result = await executeTenantInventoryMutation(ctx.storeCode, (sc) => updateAlertThreshold(
      req.body?.material_id || req.body?.materialId || req.body?.id,
      req.body?.min_threshold ?? req.body?.minThreshold ?? req.body?.threshold,
      sc
    ));
    res.status(result.status).json(result.data);
  } catch (err) {
    sendInventoryError(res, err);
  }
});

// Record shopping expense & restock stock
app.post('/api/inventory/restock', async (req, res) => {
  try {
    const ctx = guardInventoryRoute(req, res, { requiredPermission: 'manage_inventory' });
    if (!ctx) return;
    const result = await executeTenantInventoryMutation(ctx.storeCode, (sc) => recordRestockExpense(req.body, sc));
    res.status(result.status).json(result.data);
  } catch (err) {
    sendInventoryError(res, err);
  }
});

// Restock / Mandi purchase expense history
app.get('/api/inventory/restock-history', async (req, res) => {
  try {
    const ctx = guardInventoryRoute(req, res, { requiredPermission: 'manage_inventory' });
    if (!ctx) return;
    const expenses = await executeTenantInventoryRead(ctx.storeCode, (sc) => getRestockExpenses(sc));
    res.json({ success: true, expenses });
  } catch (err) {
    sendInventoryError(res, err);
  }
});

// Live order deduction (Cashier settle_bills OR manage_inventory, per-tenant idempotent)
app.post('/api/inventory/pos-deduct', async (req, res) => {
  try {
    const ctx = guardInventoryRoute(req, res, { allowedPermissions: ['settle_bills', 'manage_inventory'] });
    if (!ctx) return;
    const result = await executeTenantInventoryMutation(ctx.storeCode, (sc) => deductOrderInventory(req.body?.order || req.body, sc));
    res.status(result.status).json(result.data);
  } catch (err) {
    sendInventoryError(res, err);
  }
});

// Batched Offline POS Deduction Flush (up to 50 orders in 1 call & 1 Firestore write)
app.post('/api/inventory/pos-deduct-batch', async (req, res) => {
  try {
    const ctx = guardInventoryRoute(req, res, { allowedPermissions: ['settle_bills', 'manage_inventory'] });
    if (!ctx) return;
    const result = await executeTenantInventoryMutation(ctx.storeCode, (sc) => deductOrdersBatch(req.body?.orders ?? req.body, sc));
    res.status(result.status).json(result.data);
  } catch (err) {
    sendInventoryError(res, err);
  }
});

// Settled Bill Edit Net Inventory Delta Adjustment (strict manage_inventory supervisor RBAC, idempotent by orderId + editVersion)
app.post('/api/inventory/pos-adjust-delta', async (req, res) => {
  try {
    const ctx = guardInventoryRoute(req, res, { requiredPermission: 'manage_inventory' });
    if (!ctx) return;
    const result = await executeTenantInventoryMutation(ctx.storeCode, (sc) => adjustOrderInventoryDelta(req.body, sc));
    res.status(result.status).json(result.data);
  } catch (err) {
    sendInventoryError(res, err);
  }
});

// Live food costing & real-time gross margin calculation
app.get('/api/inventory/costing', async (req, res) => {
  try {
    const ctx = guardInventoryRoute(req, res, { requiredPermission: 'manage_inventory' });
    if (!ctx) return;
    const costing = await executeTenantInventoryRead(ctx.storeCode, (sc) => calculateDishCosting(sc));
    res.json({ success: true, costing });
  } catch (err) {
    sendInventoryError(res, err);
  }
});

// Central kitchen inter-outlet transfers
app.get('/api/inventory/transfers', async (req, res) => {
  try {
    const ctx = guardInventoryRoute(req, res, { requiredPermission: 'manage_inventory' });
    if (!ctx) return;
    const transfers = await executeTenantInventoryRead(ctx.storeCode, (sc) => getTransfers(sc));
    res.json({ success: true, transfers });
  } catch (err) {
    sendInventoryError(res, err);
  }
});

app.post('/api/inventory/transfers', async (req, res) => {
  try {
    const ctx = guardInventoryRoute(req, res, { requiredPermission: 'manage_inventory' });
    if (!ctx) return;
    const result = await executeTenantInventoryMutation(ctx.storeCode, (sc) => createTransfer(req.body || {}, sc));
    res.status(result.status).json(result.data);
  } catch (err) {
    sendInventoryError(res, err);
  }
});

app.post('/api/inventory/transfers/:id/receive', async (req, res) => {
  try {
    const ctx = guardInventoryRoute(req, res, { requiredPermission: 'manage_inventory' });
    if (!ctx) return;
    const result = await executeTenantInventoryMutation(ctx.storeCode, (sc) => receiveTransfer(req.params.id, sc));
    res.status(result.status).json(result.data);
  } catch (err) {
    sendInventoryError(res, err);
  }
});

// Purchase Order (PO) management
app.get('/api/inventory/purchase-orders', async (req, res) => {
  try {
    const ctx = guardInventoryRoute(req, res, { requiredPermission: 'manage_inventory' });
    if (!ctx) return;
    const purchase_orders = await executeTenantInventoryRead(ctx.storeCode, (sc) => getPurchaseOrders(sc));
    res.json({ success: true, purchase_orders });
  } catch (err) {
    sendInventoryError(res, err);
  }
});

app.post('/api/inventory/purchase-orders', async (req, res) => {
  try {
    const ctx = guardInventoryRoute(req, res, { requiredPermission: 'manage_inventory' });
    if (!ctx) return;
    const result = await executeTenantInventoryMutation(ctx.storeCode, (sc) => createPurchaseOrder(req.body || {}, sc));
    res.status(result.status).json(result.data);
  } catch (err) {
    sendInventoryError(res, err);
  }
});

app.post(['/api/inventory/purchase-orders/:id/status', '/api/inventory/purchase-orders/:id'], async (req, res) => {
  try {
    const ctx = guardInventoryRoute(req, res, { requiredPermission: 'manage_inventory' });
    if (!ctx) return;
    const result = await executeTenantInventoryMutation(ctx.storeCode, (sc) => updatePurchaseOrderStatus(req.params.id, req.body?.status, sc));
    res.status(result.status).json(result.data);
  } catch (err) {
    sendInventoryError(res, err);
  }
});

// Predictive inventory forecasting & wastage
app.get('/api/inventory/forecast', async (req, res) => {
  try {
    const ctx = guardInventoryRoute(req, res, { requiredPermission: 'manage_inventory' });
    if (!ctx) return;
    const forecast = await executeTenantInventoryRead(ctx.storeCode, (sc) => getPredictiveForecast(sc));
    res.json({ success: true, forecast });
  } catch (err) {
    sendInventoryError(res, err);
  }
});

app.get('/api/inventory/wastage', async (req, res) => {
  try {
    const ctx = guardInventoryRoute(req, res, { requiredPermission: 'manage_inventory' });
    if (!ctx) return;
    const wasteData = await executeTenantInventoryRead(ctx.storeCode, (sc) => getWastageHistory(sc));
    res.json({ success: true, ...wasteData });
  } catch (err) {
    sendInventoryError(res, err);
  }
});

app.post('/api/inventory/wastage', async (req, res) => {
  try {
    const ctx = guardInventoryRoute(req, res, { requiredPermission: 'manage_inventory' });
    if (!ctx) return;
    const result = await executeTenantInventoryMutation(ctx.storeCode, (sc) => logWastage(req.body || {}, sc));
    res.status(result.status).json(result.data);
  } catch (err) {
    sendInventoryError(res, err);
  }
});

// Speed & Efficiency (<15 min stock audit)
app.post('/api/inventory/audit', async (req, res) => {
  try {
    const ctx = guardInventoryRoute(req, res, { requiredPermission: 'manage_inventory' });
    if (!ctx) return;
    const entries = Array.isArray(req.body?.entries) ? req.body.entries : (Array.isArray(req.body) ? req.body : []);
    const result = await executeTenantInventoryMutation(ctx.storeCode, (sc) => performStockAudit(entries, sc));
    res.status(result.status).json(result.data);
  } catch (err) {
    sendInventoryError(res, err);
  }
});

// Admin Data Retention & Maintenance Purge Endpoint (Requirement R2)
app.post('/api/admin/maintenance/purge', async (req, res) => {
  try {
    const auth = requireStrictTenantRbac(req, res, {
      targetStoreCode: undefined,
      requiredPermission: 'admin_quota'
    });
    if (!auth) return;

    const callerRole = normalizeBackendRole(auth.user?.role || 'Cashier');
    if (!auth.isAdminSecret && callerRole !== 'SuperAdmin') {
      return res.status(403).json({
        success: false,
        error: 'Access denied: SuperAdmin privileges required for global data retention purge.'
      });
    }

    const { dryRun = false, now = null } = req.body || {};
    const executionNow = (now !== null && now !== undefined && now !== '')
      ? (typeof now === 'number' ? now : new Date(now).getTime())
      : Date.now();
    if (!Number.isFinite(executionNow)) {
      return res.status(400).json({ success: false, error: 'Invalid now timestamp provided.' });
    }

    const report = await runDailyDataRetentionRoutine({
      now: executionNow,
      dryRun: dryRun === true
    });
    res.json({ success: true, report });
  } catch (err) {
    console.error('[Admin:Purge] Error executing data retention routine:', err);
    sendSafe500(res, err, 'Data retention purge failed');
  }
});

// Statement generation cache / metadata map (Requirement R3) with disk persistence across restarts
const MAX_REPORT_TOKENS = 500;
const reportTokens = new Map();
const REPORT_TOKENS_FILE = path.join(uploadsReportsDir, 'report_tokens_index.json');

let _reportTokensWriteChain = Promise.resolve();
let _reportTokensWriteSeq = 0;

function persistReportTokensToDisk() {
  try {
    const now = Date.now();
    const activeEntries = [];
    for (const [tok, info] of reportTokens.entries()) {
      if (info && info.expiresAt > now) {
        activeEntries.push([tok, info]);
      }
    }
    const payload = JSON.stringify(activeEntries);
    const tmpFile = `${REPORT_TOKENS_FILE}.tmp.${process.pid}.${++_reportTokensWriteSeq}`;
    _reportTokensWriteChain = _reportTokensWriteChain
      .then(async () => {
        await fs.promises.writeFile(tmpFile, payload, 'utf8');
        await fs.promises.rename(tmpFile, REPORT_TOKENS_FILE);
      })
      .catch(async () => {
        try { await fs.promises.unlink(tmpFile); } catch (_) {}
      });
  } catch (_) {}
}

function hydrateReportTokensFromDisk() {
  try {
    if (!fs.existsSync(REPORT_TOKENS_FILE)) return;
    const raw = fs.readFileSync(REPORT_TOKENS_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    const now = Date.now();
    if (Array.isArray(parsed)) {
      for (const [tok, info] of parsed) {
        if (tok && info && info.expiresAt > now && !reportTokens.has(tok)) {
          reportTokens.set(tok, info);
        }
      }
    }
  } catch (_) {}
}
hydrateReportTokensFromDisk();

function pruneExpiredReportTokens() {
  const now = Date.now();
  let changed = false;
  for (const [tok, info] of reportTokens.entries()) {
    if (!info || now > info.expiresAt) {
      reportTokens.delete(tok);
      changed = true;
      if (info?.filePath && fs.existsSync(info.filePath)) {
        try { fs.unlinkSync(info.filePath); } catch (_) {}
      }
    }
  }
  while (reportTokens.size >= MAX_REPORT_TOKENS) {
    const oldestKey = reportTokens.keys().next().value;
    if (!oldestKey) break;
    const oldInfo = reportTokens.get(oldestKey);
    reportTokens.delete(oldestKey);
    changed = true;
    if (oldInfo?.filePath && fs.existsSync(oldInfo.filePath)) {
      try { fs.unlinkSync(oldInfo.filePath); } catch (_) {}
    }
  }
  if (changed) persistReportTokensToDisk();
}

function escapeCsvCell(val) {
  const str = String(val ?? '');
  const formulaSafe = /^[=+\-@\t\r]/.test(str) ? `'${str}` : str;
  return `"${formulaSafe.replace(/"/g, '""')}"`;
}

function _sanitizePdfAscii(val, maxLen = 120) {
  return String(val ?? '')
    .replace(/\u20B9/g, 'Rs.')
    .replace(/[^\x20-\x7E]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function _escapePdfLiteral(str) {
  return String(str || '').replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

function buildMinimalStatementPdfBuffer({ storeCode, start, end, transactions }) {
  const safeStore = _sanitizePdfAscii(storeCode || 'STORE', 48);
  const startDay = _sanitizePdfAscii(String(start || '').slice(0, 10), 16);
  const endDay = _sanitizePdfAscii(String(end || '').slice(0, 10), 16);
  const rows = Array.isArray(transactions) ? transactions : [];
  let sumGross = 0;
  let sumTax = 0;
  let sumNet = 0;
  for (const tx of rows) {
    sumGross += Number(tx?.grossTotal ?? tx?.subtotal ?? tx?.total ?? tx?.amount ?? 0) || 0;
    sumTax += Number(tx?.tax ?? tx?.gst ?? 0) || 0;
    sumNet += Number(tx?.total ?? tx?.amount ?? 0) || 0;
  }

  const lines = [
    `Billnaw POS Statement - ${safeStore}`,
    `Period: ${startDay} to ${endDay}`,
    `Records: ${rows.length} | Gross: Rs.${sumGross.toFixed(2)} | Tax: Rs.${sumTax.toFixed(2)} | Net: Rs.${sumNet.toFixed(2)}`,
    '--------------------------------------------------------------------------',
    'Date       | Bill No        | Mode    | Customer         | Net (Rs)'
  ];
  for (const tx of rows) {
    const dt = _sanitizePdfAscii(String(tx.date || tx.createdAt || tx.created_at || tx.settled_at || '').slice(0, 10), 10).padEnd(10, ' ');
    const bill = _sanitizePdfAscii(tx.billNo || tx.invoiceNo || tx.id || '-', 14).padEnd(14, ' ');
    const mode = _sanitizePdfAscii(tx.paymentMode || tx.paymentMethod || 'Cash', 7).padEnd(7, ' ');
    const cust = _sanitizePdfAscii(tx.customerName || tx.customer?.name || 'Walk-in', 16).padEnd(16, ' ');
    const net = (Number(tx.total ?? tx.amount ?? 0) || 0).toFixed(2);
    lines.push(`${dt} | ${bill} | ${mode} | ${cust} | ${net}`);
  }

  const LINES_PER_PAGE = 44;
  const pageChunks = [];
  for (let i = 0; i < lines.length; i += LINES_PER_PAGE) {
    pageChunks.push(lines.slice(i, i + LINES_PER_PAGE));
  }
  if (pageChunks.length === 0) pageChunks.push(['Billnaw POS Statement (No records)']);

  const objects = [];
  const pageObjNums = pageChunks.map((_, idx) => 4 + idx * 2);
  objects.push(`1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n`);
  objects.push(`2 0 obj\n<< /Type /Pages /Kids [${pageObjNums.map(n => `${n} 0 R`).join(' ')}] /Count ${pageObjNums.length} >>\nendobj\n`);
  objects.push(`3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>\nendobj\n`);

  pageChunks.forEach((chunk, idx) => {
    const pageNum = 4 + idx * 2;
    const contentNum = 5 + idx * 2;
    const streamParts = ['BT', '/F1 10 Tf', '40 760 Td', '15 TL'];
    chunk.forEach((line, lineIdx) => {
      const esc = _escapePdfLiteral(line);
      streamParts.push(lineIdx === 0 ? `(${esc}) Tj` : `T* (${esc}) Tj`);
    });
    streamParts.push('ET');
    const streamStr = streamParts.join('\n') + '\n';
    const streamLen = Buffer.byteLength(streamStr, 'latin1');
    objects.push(`${pageNum} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentNum} 0 R >>\nendobj\n`);
    objects.push(`${contentNum} 0 obj\n<< /Length ${streamLen} >>\nstream\n${streamStr}endstream\nendobj\n`);
  });

  const chunks = ['%PDF-1.4\n'];
  let offset = Buffer.byteLength(chunks[0], 'latin1');
  const offsets = [0];
  for (const objStr of objects) {
    offsets.push(offset);
    chunks.push(objStr);
    offset += Buffer.byteLength(objStr, 'latin1');
  }
  const xrefStart = offset;
  let xref = `xref\n0 ${offsets.length}\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i++) {
    xref += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  const trailer = `trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  chunks.push(xref, trailer);
  return Buffer.from(chunks.join(''), 'latin1');
}

// Offloaded Analytical Reports Generation Endpoint (Requirement R3)
app.post('/api/reports/generate-statement', async (req, res) => {
  try {
    const requestedCode = sanitizeTenantStoreCode(req) || undefined;
    const auth = guardRoute(req, res, {
      targetStoreCode: requestedCode,
      requiredPermission: 'view_reports'
    });
    if (!auth) return;

    const code = (auth.isSuperAdmin || auth.isAdminSecret)
      ? (requestedCode || (auth.storeCode && auth.storeCode !== 'PLATFORM' ? auth.storeCode : ''))
      : auth.storeCode;
    if (!code) {
      return res.status(400).json({ success: false, error: 'A valid storeCode is required.' });
    }

    pruneExpiredReportTokens();

    const { startDate, endDate, format, transactions } = req.body || {};
    const fmt = (format === undefined || format === null || String(format).trim() === '')
      ? 'csv'
      : String(format).trim().toLowerCase();
    if (!['csv', 'pdf'].includes(fmt)) {
      return res.status(400).json({ success: false, error: "Invalid format. Supported formats: 'csv', 'pdf'." });
    }

    const startMs = startDate ? Date.parse(startDate) : (Date.now() - 30 * 86400000);
    const parseEndMs = (val) => {
      if (!val) return Date.now();
      const s = String(val).trim();
      if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return Date.parse(`${s}T23:59:59.999Z`);
      return Date.parse(s);
    };
    const endMs = parseEndMs(endDate);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) {
      return res.status(400).json({ success: false, error: 'Invalid startDate or endDate provided.' });
    }
    const start = new Date(startMs).toISOString();
    const end = new Date(endMs).toISOString();

    // Collect real settled non-void transactions across all sources,
    // first indexing authoritative VOID/CANCELLED IDs so a voided bill in /invoices NEVER leaks back from stale root/body history.
    const getTxKey = (tx) => {
      if (!tx || typeof tx !== 'object') return '';
      const rawId = String(tx.id || tx.invoiceNo || tx.billNo || tx.bill_no || '').trim();
      if (rawId) return rawId;
      const dt = Date.parse(tx.createdAt || tx.created_at || tx.settled_at || tx.date || '');
      return `${dt}_${tx.total || tx.amount || 0}`;
    };
    const isTxVoid = (tx) => {
      if (!tx || typeof tx !== 'object') return false;
      const st = String(tx.status || '').trim().toUpperCase();
      return st === 'VOID' || st === 'CANCELLED' || tx.isVoided === true || tx.voided === true;
    };

    const paginatedCloudInvoices = [];
    let invCursor = null;
    for (let page = 0; page < 5; page++) {
      const invPage = await getInvoicesFromFirestoreREST(code, { pageSize: 100, pageToken: invCursor }).catch(() => null);
      if (!invPage || !invPage.success || !Array.isArray(invPage.invoices) || invPage.invoices.length === 0) break;
      paginatedCloudInvoices.push(...invPage.invoices);
      if (!invPage.nextPageToken) break;
      invCursor = invPage.nextPageToken;
    }

    const [cloudStore, cachedStoreState] = await Promise.all([
      getStoreFromFirestoreREST(code, { skipInvoiceHydration: true }).catch(() => null),
      getStoreStateFromPersistentCache(code).catch(() => null)
    ]);

    const memInvoices = [];
    try {
      const db = getDbClient();
      if (db?.memoryStore instanceof Map) {
        for (const [k, v] of db.memoryStore.entries()) {
          if ((k.startsWith(`shops/${code}/invoices/`) || k.startsWith(`cafes/${code}/invoices/`)) && v && typeof v === 'object') {
            memInvoices.push(v);
          }
        }
      }
    } catch (_) {}

    const allSourceBatches = [
      paginatedCloudInvoices,
      (cachedStoreState && Array.isArray(cachedStoreState.history)) ? cachedStoreState.history : [],
      (cloudStore && cloudStore.success && Array.isArray(cloudStore.history)) ? cloudStore.history : [],
      Array.isArray(transactions) ? transactions : [],
      memInvoices
    ];

    const voidedIds = new Set();
    for (const batch of allSourceBatches) {
      for (const tx of batch) {
        if (isTxVoid(tx)) {
          const k = getTxKey(tx);
          if (k) voidedIds.add(k);
        }
      }
    }

    const seenIds = new Set();
    const collected = [];
    const addTx = (tx) => {
      if (!tx || typeof tx !== 'object') return;
      if (isTxVoid(tx)) return;
      const txKey = getTxKey(tx);
      if (!txKey || voidedIds.has(txKey) || seenIds.has(txKey)) return;
      const dt = Date.parse(tx.createdAt || tx.created_at || tx.settled_at || tx.date || '');
      if (Number.isFinite(dt) && (dt < startMs || dt > endMs)) return;
      seenIds.add(txKey);
      collected.push(tx);
    };

    for (const batch of allSourceBatches) {
      batch.forEach(addTx);
    }

    const safeFormat = fmt;
    const token = crypto.randomBytes(32).toString('hex');
    const safeStoreSlug = code.toLowerCase().replace(/[^a-z0-9_-]/g, '_');
    const filename = `statement_${safeStoreSlug}_${start.slice(0, 10)}_to_${end.slice(0, 10)}.${safeFormat}`;
    const filePath = path.join(uploadsReportsDir, `${token}_${filename}`);

    if (safeFormat === 'pdf') {
      const pdfBuffer = buildMinimalStatementPdfBuffer({
        storeCode: code,
        start,
        end,
        transactions: collected
      });
      await fs.promises.writeFile(filePath, pdfBuffer);
    } else {
      const header = 'Date,Bill No,Table,Customer,Items,Payment Mode,Gross (Rs),Tax (Rs),Net Total (Rs),Status';
      const rows = [header];
      for (const tx of collected) {
        const itemsStr = Array.isArray(tx.items)
          ? tx.items.map(i => `${i.name || 'Item'} (x${i.qty || i.quantity || 1})`).join('; ')
          : String(tx.items || '');
        rows.push([
          escapeCsvCell(String(tx.date || tx.createdAt || tx.created_at || tx.settled_at || '').slice(0, 10)),
          escapeCsvCell(tx.billNo || tx.invoiceNo || tx.id || ''),
          escapeCsvCell(tx.table || tx.tableName || 'Counter'),
          escapeCsvCell(tx.customerName || tx.customer?.name || 'Walk-in'),
          escapeCsvCell(itemsStr),
          escapeCsvCell(tx.paymentMode || tx.paymentMethod || 'Cash'),
          escapeCsvCell(Number(tx.grossTotal ?? tx.subtotal ?? tx.total ?? tx.amount ?? 0).toFixed(2)),
          escapeCsvCell(Number(tx.tax ?? tx.gst ?? 0).toFixed(2)),
          escapeCsvCell(Number(tx.total ?? tx.amount ?? 0).toFixed(2)),
          escapeCsvCell(String(tx.status || 'SETTLED').toUpperCase())
        ].join(','));
      }
      const csvContent = rows.join('\n');
      await fs.promises.writeFile(filePath, csvContent, 'utf8');
    }

    const expiresAtMs = Date.now() + 15 * 60 * 1000;
    reportTokens.set(token, {
      filePath,
      filename,
      format: safeFormat,
      storeCode: code,
      expiresAt: expiresAtMs
    });
    persistReportTokensToDisk();

    res.json({
      success: true,
      token,
      format: safeFormat,
      downloadUrl: `/api/reports/download/${token}?filename=${encodeURIComponent(filename)}`,
      filename,
      totalRecords: collected.length,
      expiresAt: new Date(expiresAtMs).toISOString()
    });
  } catch (err) {
    console.error('[Reports:GenerateStatement] Error:', err);
    sendSafe500(res, err, 'Statement generation failed');
  }
});

// Download Route for Offloaded Reports (Requirement R3)
app.get('/api/reports/download/:token', (req, res) => {
  try {
    const auth = requireStrictTenantRbac(req, res, {
      targetStoreCode: undefined,
      requiredPermission: 'view_reports',
      allowBodyToken: false,
      allowQueryToken: true
    });
    if (!auth) return;

    const { token } = req.params;
    if (!reportTokens.has(token)) hydrateReportTokensFromDisk();
    const info = reportTokens.get(token);

    if (!info || Date.now() > info.expiresAt) {
      if (info) {
        reportTokens.delete(token);
        if (info.filePath && fs.existsSync(info.filePath)) {
          try { fs.unlinkSync(info.filePath); } catch (_) {}
        }
      }
      return res.status(404).send('Download link expired or invalid.');
    }

    const callerRole = normalizeBackendRole(auth.user?.role || 'Cashier');
    if (!auth.isAdminSecret && callerRole !== 'SuperAdmin') {
      const authStore = String(auth.storeCode || '').trim().toUpperCase();
      const reportStore = String(info.storeCode || '').trim().toUpperCase();
      if (!authStore || authStore !== reportStore) {
        return res.status(403).json({
          success: false,
          error: `Cross-tenant access forbidden: store [${authStore}] cannot download report for [${reportStore}].`
        });
      }
    }

    const resolvedFile = path.resolve(info.filePath);
    const resolvedDir = path.resolve(uploadsReportsDir);
    if (!resolvedFile.startsWith(resolvedDir + path.sep)) {
      return res.status(403).send('Access forbidden: invalid report path.');
    }

    const rawName = String(req.query.filename || info.filename || '');
    const stripped = rawName.replace(/[\r\n\x00-\x1f"';\\\/]/g, '');
    const baseName = path.basename(stripped);
    const ext = info.format === 'pdf' ? '.pdf' : '.csv';
    const safeStem = baseName.replace(/\.(csv|pdf)$/i, '').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 100) || `statement_${token.slice(0, 8)}`;
    const safeFilename = `${safeStem}${ext}`;

    res.setHeader('Content-Disposition', `attachment; filename="${safeFilename}"`);
    res.setHeader('Content-Type', info.format === 'pdf' ? 'application/pdf' : 'text/csv; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');

    if (fs.existsSync(resolvedFile)) {
      const stream = fs.createReadStream(resolvedFile);
      stream.pipe(res);
    } else if (info.format === 'pdf') {
      res.send(buildMinimalStatementPdfBuffer({ storeCode: info.storeCode, start: '', end: '', transactions: [] }));
    } else {
      res.send('Date,Bill No,Table,Customer,Items,Payment Mode,Gross (Rs),Tax (Rs),Net Total (Rs),Status\n');
    }
  } catch (err) {
    sendSafe500(res, err, 'Error streaming statement file');
  }
});

// Never cache Service Worker scripts or version.json so PWA updates propagate immediately
app.use((req, res, next) => {
  const cleanP = String(req.path || '').toLowerCase();
  if (cleanP === '/sw.js' || cleanP === '/service-worker.js' || cleanP === '/version.json') {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  } else if (cleanP === '/' || cleanP === '/index.html') {
    res.setHeader('Cache-Control', 'no-cache, must-revalidate');
  }
  next();
});

// Explicit JSON 404 for unknown /api/* routes (never fall through to index.html 200)
app.all('/api/*', (req, res) => {
  res.status(404).json({
    success: false,
    error: 'API route not found',
    path: req.path
  });
});

// Explicit static route for /uploads BEFORE app.get('*') and general express.static
// fallthrough: false ensures missing image files return HTTP 404 instead of falling through to index.html (which returns HTTP 200)
app.use('/uploads', express.static(uploadsDir, {
  fallthrough: false,
  maxAge: '7d',
  immutable: true
}));

const isApiOnlyService = process.env.API_ONLY === 'true' || (Boolean(process.env.K_SERVICE || process.env.K_REVISION) && process.env.SERVE_STATIC !== 'true');

if (isApiOnlyService) {
  // Cloud Run API-only deployment: static PWA shell is served from Cloudflare Pages
  app.all('*', (req, res) => {
    res.status(404).json({
      success: false,
      error: 'Route not found (API-only service)',
      path: req.path
    });
  });
} else {
  // Serve static assets from project root (local dev / LAN / standalone VPS)
  app.use(express.static(__dirname));

  // Fallback to index.html for navigation
  app.get('*', (req, res) => {
    res.sendFile(path.join(__dirname, 'index.html'));
  });
}

// Explicit error handler for non-falling-through static 404s
app.use((err, req, res, next) => {
  if (err.status === 404 || err.statusCode === 404) {
    return res.status(404).send('Cannot GET ' + req.path);
  }
  const statusCode = err.status || err.statusCode || 500;
  const safeErrorMsg = (isProductionRuntime() && statusCode >= 500)
    ? 'Internal Server Error'
    : (err.message || 'Internal Server Error');
  res.status(statusCode).json({
    success: false,
    error: safeErrorMsg
  });
});

function getNetworkIp() {
  try {
    const interfaces = os.networkInterfaces();
    for (const name of Object.keys(interfaces)) {
      for (const iface of interfaces[name]) {
        if (iface.family === 'IPv4' && !iface.internal && !iface.address.startsWith('169.254')) {
          return iface.address;
        }
      }
    }
  } catch (e) {}
  return null;
}

function validateProductionStartupConfig() {
  if (!isProductionRuntime()) return;
  if (CONFIG.jwtSecret.length < 16) {
    console.error('[FATAL] Missing or weak JWT_SECRET (>= 16 chars required, >= 32 recommended) in production runtime.');
    process.exit(1);
  }
  if (CONFIG.jwtSecret.length < 32) {
    console.warn('[SECURITY WARN] JWT_SECRET is shorter than 32 characters. Rotate to a 32+ byte secret.');
  }
  const deviceSecret = String(process.env.DEVICE_TOKEN_SECRET || '').trim();
  if (deviceSecret.length < 16) {
    console.error('[FATAL] Missing or weak DEVICE_TOKEN_SECRET (>= 16 chars required) in production runtime.');
    process.exit(1);
  }
  if (process.env.ENABLE_DEMO_ACCOUNT === 'true') {
    console.error('[FATAL] ENABLE_DEMO_ACCOUNT=true is forbidden in production runtime.');
    process.exit(1);
  }
  if (String(process.env.REQUIRE_SIGNED_STAFF_TOKEN || '').trim().toLowerCase() === 'false') {
    console.error('[FATAL] REQUIRE_SIGNED_STAFF_TOKEN=false is forbidden in production runtime.');
    process.exit(1);
  }
  const enforceProxy = String(process.env.ENFORCE_ORIGIN_PROXY_SECRET || '').trim().toLowerCase() === 'true';
  const originProxySecret = String(process.env.ORIGIN_PROXY_SECRET || '').trim();
  if ((enforceProxy || originProxySecret.length > 0) && originProxySecret.length < 24) {
    console.error('[FATAL] ORIGIN_PROXY_SECRET must be at least 24 characters whenever configured or enforced.');
    process.exit(1);
  }
}

if (process.env.NODE_ENV !== 'test') {
  validateProductionStartupConfig();
  serverInstance = app.listen(CONFIG.port, CONFIG.host, () => {
    const netIp = getNetworkIp();
    console.log(`\n🚀 Billnaw POS Server running (${isApiOnlyService ? 'API-only' : 'Full-Stack'}):`);
    console.log(`  ➜  Local:   http://localhost:${CONFIG.port}`);
    if (netIp) {
      console.log(`  ➜  Network: http://${netIp}:${CONFIG.port}`);
    }
    console.log(`  ➜  Host:    ${CONFIG.host}\n`);
  });
  // Cloud Run / Load Balancer keep-alive compatibility (exceeds GCP LB 60s idle timeout)
  serverInstance.keepAliveTimeout = 65000;
  serverInstance.headersTimeout = 70000;

  const gracefulShutdown = (signal) => {
    if (isShuttingDown) return;
    isShuttingDown = true;
    console.log(`[Server] Received ${signal} — draining active connections...`);
    const forceTimer = setTimeout(() => {
      console.warn('[Server] Forced exit after 8.5s Cloud Run drain timeout.');
      process.exit(1);
    }, 8500);
    if (typeof forceTimer.unref === 'function') forceTimer.unref();
    const flushAndExit = async () => {
      let flushTimeout = null;
      try {
        await Promise.race([
          flushAuthStoreWrites(),
          new Promise((resolve) => {
            flushTimeout = setTimeout(resolve, 5000);
            if (typeof flushTimeout.unref === 'function') flushTimeout.unref();
          })
        ]);
      } catch (_) {}
      if (flushTimeout) clearTimeout(flushTimeout);
      clearTimeout(forceTimer);
      process.exit(0);
    };
    if (serverInstance) {
      serverInstance.close(() => {
        flushAndExit();
      });
      if (typeof serverInstance.closeIdleConnections === 'function') {
        serverInstance.closeIdleConnections();
      }
    } else {
      flushAndExit();
    }
  };
  process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
  process.on('SIGINT', () => gracefulShutdown('SIGINT'));
}

export { app, serverInstance, resolveTrustedClientIp, hasValidOriginProxySecret, isAllowedCorsOrigin };

