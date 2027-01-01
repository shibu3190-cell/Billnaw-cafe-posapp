// netlify/functions/api.js - Serverless API & OTP Delivery Engine for Billnaw POS PWA
import nodemailer from 'nodemailer';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import {
  isGeminiKeyOperational,
  verifyGeminiKeyDetailed,
  invalidateGeminiKeyCache,
  extractMenuFromDocument,
  generateMenuItemImage,
  generateMarketingCampaign,
  resolveGeminiApiKey,
  sanitizeErrorForClient,
  clearGeminiCaches,
  validateFoodImageGenRequest,
  checkFoodImageRateLimit
} from '../../server/gemini-service.js';
import { relayGoogleSheetsAction } from '../../server/sheets-service.js';
import { parseMenuFromText } from '../../server/menu-parser.js';
import {
  checkAiQuotaAndKey,
  recordSuccessfulAiUsage,
  getClientQuotaInfo,
  getClientProfileData,
  updateClientProfileData,
  releaseAiQuotaSlot,
  getCurrentYearMonth,
  normalizeShopId
} from '../../server/quota-service.js';
import {
  getShopSubscription,
  updateShopSubscription,
  validateSubscriptionTransition
} from '../../server/subscription-service.js';
import {
  syncStoreToFirestoreREST,
  deleteStaffFromFirestoreREST,
  findExistingStoreByOwnerEmailREST,
  getStoreAuthStateFromFirestoreREST,
  getStoreFromFirestoreREST,
  getInvoicesFromFirestoreREST,
  getReportsFromFirestoreREST,
  resolveReportsForRole,
  sanitizeStoreDataForRole,
  filterInvoicesForRole,
  getStoreCollectionName,
  getStoreStateFromPersistentCache,
  getShopStatus,
  getPublicClientConfig,
  createShopExportBundle,
  validateShopImportBundle,
  getFirestoreAuthHeaders,
  stripCredentialsFromStorePayload,
  upsertTenantDeviceDoc,
  upsertTenantSessionDoc,
  upsertStaffSessionPresenceDoc,
  voidInvoiceWithAuditInFirestore,
  jsonToFirestoreFields,
  firestoreValueToJson
} from '../../server/sync-service.js';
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
  saveDishRecipe,
  deleteDishRecipe,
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
  getApproxAutoFill,
  updateAlertThreshold,
  recordRestockExpense,
  getRestockExpenses,
  deductOrderInventory,
  deductOrdersBatch,
  adjustOrderInventoryDelta,
  ensureTenantInventoryHydrated,
  persistTenantInventoryOrThrow,
  executeTenantInventoryRead,
  executeTenantInventoryMutation
} from '../../server/inventory-service.js';
import {
  createSignedAuthToken,
  createFirebaseCustomToken,
  createCustomAuthToken,
  verifySignedAuthToken,
  verifyStaffSessionToken,
  getAuthTokenSecret,
  getOtpDocPath,
  getOtpTicketDocPath,
  generateOtpTicket,
  verifyOtpTicket,
  verifyTenantAuthorization,
  hasRolePermission,
  verifyEndpointAccess,
  issueStaffSessionTokenForStore,
  completeStaffFirstLoginPinForStore,
  isTrivialPinServer,
  isProductionRuntime,
  getShopRecord,
  checkRateLimit,
  normalizeBackendRole,
  normalizeEmail as normalizeAuthEmail,
  isValidEmail as isValidAuthEmail,
  hashPassword,
  hashPasswordAsync,
  hashStringServer,
  generateStoreCode,
  generateLegacyStoreCodes,
  registerUser,
  loginWithPassword,
  verifySession,
  logoutSession,
  listActiveSessions,
  revokeSession,
  revokeSessionsForStore,
  revokeSessionsForUser,
  resetStoreCloudData,
  setAuthUserRecord,
  enforceTenantRbac,
  computeSlidingTokenRefreshes,
  validateGoogleSheetsWebhookUrl
} from '../../server/auth-service.js';
import { runDailyDataRetentionRoutine } from '../../database/server-functions/retention-lifecycle.js';
import { executeValidateDeviceAndLogin } from '../../database/server-functions/device-security.js';
import { getDbClient } from '../../src/core/db-client.js';
import { CONFIG } from '../../server/config.js';

let APP_VERSION = '4.5.3';
let APP_ASSET_VER = '3015';
try {
  const pkgPath = new URL('../../package.json', import.meta.url);
  const pkgJson = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  if (pkgJson && pkgJson.version) APP_VERSION = String(pkgJson.version).trim();
  if (pkgJson && pkgJson.assetVer) APP_ASSET_VER = String(pkgJson.assetVer).trim();
} catch (_) {}

// Firebase & SMTP Configuration with Production Environment Variables & Resilient Fallbacks
const FIREBASE_PROJECT_ID = process.env.FIREBASE_PROJECT_ID || 'abhi-pro-cafe-pos';
const FIRESTORE_DATABASE_ID = process.env.FIRESTORE_DATABASE_ID || 'ai-studio-billnawcafepos-3ac17879-08c8-4e15-9a3d-a965f7d92fda';
const SMTP_HOST = process.env.SMTP_HOST || 'smtp.gmail.com';
const SMTP_PORT = parseInt(process.env.SMTP_PORT || '587', 10);
const SMTP_SECURE = process.env.SMTP_SECURE === 'true' || process.env.SMTP_PORT === '465';
const SMTP_USER = process.env.SMTP_USER || process.env.EMAIL_USER || process.env.GMAIL_USER || CONFIG?.email?.user || '';
const SMTP_PASS = (process.env.SMTP_PASS || process.env.EMAIL_PASS || process.env.GMAIL_APP_PASSWORD || CONFIG?.email?.pass || '').trim().replace(/\s+/g, '');
const SMTP_FROM = process.env.SMTP_FROM || process.env.EMAIL_FROM || CONFIG?.email?.from || (SMTP_USER ? `"Billnaw POS" <${SMTP_USER}>` : '"Billnaw POS"');

// In-memory cache for fast single-container hits
const memoryOtpStore = new Map();
const reportTokens = new Map();
const recentVerifiedOtpStore = new Map();
const OTP_IDEMPOTENCY_WINDOW_MS = 25000; // 25 seconds grace window for concurrent/duplicate submissions

function getRecentVerifiedOtpSession(email, submittedOtp) {
  if (!email || !submittedOtp) return null;
  const normEmail = normalizeEmail(email);
  const recent = recentVerifiedOtpStore.get(normEmail);
  if (!recent) return null;
  if (Date.now() > recent.expiresAt) {
    recentVerifiedOtpStore.delete(normEmail);
    return null;
  }
  const submittedHash = crypto.createHash('sha256').update(cleanOtpInput(submittedOtp)).digest('hex');
  if (recent.otpHash === submittedHash && recent.payload) {
    return recent.payload;
  }
  return null;
}

function storeRecentVerifiedOtpSession(email, submittedOtp, payload) {
  if (!email || !submittedOtp || !payload) return;
  const now = Date.now();
  if (recentVerifiedOtpStore.size > 100) {
    for (const [k, v] of recentVerifiedOtpStore.entries()) {
      if (!v || now > v.expiresAt) recentVerifiedOtpStore.delete(k);
    }
  }
  const normEmail = normalizeEmail(email);
  recentVerifiedOtpStore.set(normEmail, {
    otpHash: crypto.createHash('sha256').update(cleanOtpInput(submittedOtp)).digest('hex'),
    payload,
    expiresAt: now + OTP_IDEMPOTENCY_WINDOW_MS
  });
}

const MAX_REPORT_TOKENS = 500;
const REPORT_TOKENS_FILE = '/tmp/billnaw_report_tokens.json';

let _netlifyReportTokensWriteChain = Promise.resolve();
let _netlifyReportTokensWriteSeq = 0;

function persistReportTokensNetlify() {
  try {
    const now = Date.now();
    const active = [];
    for (const [tok, info] of reportTokens.entries()) {
      if (info && info.expiresAt > now) active.push([tok, info]);
    }
    const payload = JSON.stringify(active);
    const tmpFile = `${REPORT_TOKENS_FILE}.tmp.${process.pid}.${++_netlifyReportTokensWriteSeq}`;
    _netlifyReportTokensWriteChain = _netlifyReportTokensWriteChain
      .then(async () => {
        await fs.promises.writeFile(tmpFile, payload, 'utf8');
        await fs.promises.rename(tmpFile, REPORT_TOKENS_FILE);
      })
      .catch(async () => {
        try { await fs.promises.unlink(tmpFile); } catch (_) {}
      });
  } catch (_) {}
}

function hydrateReportTokensNetlify() {
  try {
    if (!fs.existsSync(REPORT_TOKENS_FILE)) return;
    const parsed = JSON.parse(fs.readFileSync(REPORT_TOKENS_FILE, 'utf8'));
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
hydrateReportTokensNetlify();

function pruneExpiredReportTokens() {
  const now = Date.now();
  let changed = false;
  for (const [tok, info] of reportTokens.entries()) {
    if (!info || now > info.expiresAt) {
      reportTokens.delete(tok);
      changed = true;
    }
  }
  while (reportTokens.size >= MAX_REPORT_TOKENS) {
    const oldestKey = reportTokens.keys().next().value;
    if (!oldestKey) break;
    reportTokens.delete(oldestKey);
    changed = true;
  }
  if (changed) persistReportTokensNetlify();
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

function getClientIp(headers = {}) {
  const getHeader = (name) => {
    const target = name.toLowerCase();
    for (const [k, v] of Object.entries(headers || {})) {
      if (k && String(k).toLowerCase() === target && typeof v === 'string' && v.trim()) {
        return v.trim();
      }
    }
    return '';
  };
  const trustedIp = getHeader('x-nf-client-connection-ip') || getHeader('x-real-ip');
  if (trustedIp) return trustedIp;
  const fwd = getHeader('x-forwarded-for');
  if (fwd) return fwd.split(',')[0].trim();
  return '127.0.0.1';
}

// Standard response headers including CORS
const CORS_HEADERS = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Requested-With, If-None-Match, x-shop-id, x-shop-email, x-store-code, x-auth-token, x-staff-token, x-staff-role, x-staff-id, x-session-token, x-gemini-api-key, x-api-key, x-admin-secret',
  'Access-Control-Expose-Headers': 'ETag, x-refreshed-token, x-refreshed-staff-token, x-staff-token-invalid, Authorization, Content-Type'
};

function jsonResponse(statusCode, data, extraHeaders = {}) {
  return {
    statusCode,
    headers: { ...CORS_HEADERS, ...extraHeaders },
    body: JSON.stringify(data)
  };
}

function rbacDeniedResponse(rbac) {
  const extra = (rbac && rbac.staffTokenInvalid) ? { 'x-staff-token-invalid': '1' } : {};
  const status = (rbac && rbac.status) || 403;
  const reason = (rbac && rbac.reason) || (status === 403 ? 'PERMISSION_DENIED' : undefined);
  return jsonResponse(status, {
    success: false,
    ...(reason ? { reason } : {}),
    error: (rbac && rbac.error) || 'Access denied.'
  }, extra);
}

function guardNetlifyRoute(event, body, options = {}) {
  const auth = enforceTenantRbac(event, { parsedBody: body, allowGracefulMigration: false, ...options });
  if (!auth.authorized) {
    const extra = auth.staffTokenInvalid ? { 'x-staff-token-invalid': '1' } : {};
    return {
      ok: false,
      response: jsonResponse(auth.status || 401, {
        success: false,
        ...(auth.reason ? { reason: auth.reason } : {}),
        error: auth.error || 'Access denied.'
      }, extra)
    };
  }
  const extraHeaders = {};
  if (auth.refreshedToken) extraHeaders['x-refreshed-token'] = auth.refreshedToken;
  if (auth.refreshedStaffToken) extraHeaders['x-refreshed-staff-token'] = auth.refreshedStaffToken;
  return {
    ok: true,
    auth: {
      ...auth,
      isAdminSecret: Boolean(auth.viaAdminSecret)
    },
    extraHeaders
  };
}

function extractAuthToken(event, body, { allowBodyToken = true, allowQueryToken = true } = {}) {
  const headers = event.headers || {};
  const query = event.queryStringParameters || {};
  const authHeader = headers['authorization'] || headers['Authorization'] || '';
  if (authHeader.toLowerCase().startsWith('bearer ')) {
    return authHeader.slice(7).trim();
  }
  const headerToken =
    headers['x-auth-token'] ||
    headers['X-Auth-Token'] ||
    headers['x-session-token'] ||
    headers['X-Session-Token'] ||
    '';
  if (headerToken) return String(headerToken).trim();
  if (allowQueryToken && (query.authToken || query.token)) {
    return String(query.authToken || query.token).trim();
  }
  if (allowBodyToken && body?.token) {
    return String(body.token).trim();
  }
  return '';
}

function detectImageMagicBytes(buffer) {
  if (!buffer || buffer.length < 4) return null;
  if (buffer[0] === 0xFF && buffer[1] === 0xD8 && buffer[2] === 0xFF) {
    return { mime: 'image/jpeg', ext: 'jpg' };
  }
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4E && buffer[3] === 0x47) {
    return { mime: 'image/png', ext: 'png' };
  }
  if (buffer.length >= 12) {
    const riff = buffer.subarray(0, 4).toString('ascii');
    const webp = buffer.subarray(8, 12).toString('ascii');
    if (riff === 'RIFF' && webp === 'WEBP') {
      return { mime: 'image/webp', ext: 'webp' };
    }
  }
  return null;
}

function normalizeEmail(email) {
  return normalizeAuthEmail(email);
}

function isValidEmail(email) {
  return isValidAuthEmail(email);
}

const PLACEHOLDER_STORE_CODES = new Set(['admin_pos', 'default', 'undefined', 'null', 'none']);

function sanitizeTenantStoreCode(event, body) {
  const headers = event.headers || {};
  const query = event.queryStringParameters || {};
  const candidates = [
    body?.storeCode,
    body?.shopId,
    body?.clientId,
    query.storeCode,
    query.shopId,
    query.clientId,
    headers['x-shop-id'],
    headers['X-Shop-Id'],
    headers['x-store-code'],
    headers['X-Store-Code'],
    headers['x-client-id'],
    headers['X-Client-Id']
  ];
  for (const raw of candidates) {
    if (!raw || typeof raw !== 'string') continue;
    const clean = raw.trim();
    if (!clean || PLACEHOLDER_STORE_CODES.has(clean.toLowerCase())) continue;
    if (/^[A-Za-z0-9_-]{3,64}$/.test(clean)) return clean;
  }
  return null;
}

// -------------------------------------------------------------
// Cloud Firestore & Netlify Blobs Helpers for Cross-Container State
// -------------------------------------------------------------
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

const consumedNetlifyTicketSigs = new Set();

function hasConfiguredFirebaseCredentials() {
  try {
    if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
      const parsed = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
      if (parsed && parsed.client_email && parsed.private_key) return true;
    }
  } catch (_) {}
  return Boolean(String(process.env.FIREBASE_CLIENT_EMAIL || '').trim() && String(process.env.FIREBASE_PRIVATE_KEY || '').trim());
}

function shouldFailClosedOtp() {
  return Boolean(hasConfiguredFirebaseCredentials() || isProductionRuntime());
}

function hashOtpCode(otp, salt) {
  return crypto.createHash('sha256').update(`${String(otp).trim()}:${String(salt).trim()}:billnaw_otp_v1`).digest('hex');
}

function timingSafeEqualStrings(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const hashA = crypto.createHash('sha256').update(a, 'utf8').digest();
  const hashB = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

function parseOtpTicketPayloadLocal(ticket) {
  if (!ticket || typeof ticket !== 'string') return null;
  try {
    const parsed = JSON.parse(Buffer.from(ticket, 'base64url').toString('utf8'));
    return (parsed && typeof parsed === 'object') ? parsed : null;
  } catch (_) {
    return null;
  }
}

function checkOtpTicketSignatureOnly(email, submittedOtp, allowedPurposes, ticket, expectedGeneration = null) {
  if (!ticket || typeof ticket !== 'string') return { valid: false, parsed: null };
  try {
    const normEmail = normalizeEmail(email);
    const cleanOtp = cleanOtpInput(submittedOtp);
    if (!normEmail || !cleanOtp || !/^\d{6}$/.test(cleanOtp)) return { valid: false, parsed: null };
    const parsed = parseOtpTicketPayloadLocal(ticket);
    if (!parsed) return { valid: false, parsed: null };
    if (normalizeEmail(parsed.email) !== normEmail) return { valid: false, parsed };
    const purpList = Array.isArray(allowedPurposes) ? allowedPurposes : [allowedPurposes];
    if (purpList.length > 0 && !purpList.includes(parsed.purpose)) {
      return { valid: false, wrongPurpose: true, parsed };
    }
    if (expectedGeneration && parsed.generation && parsed.generation !== expectedGeneration) {
      return { valid: false, staleGeneration: true, parsed };
    }
    if (Date.now() > Number(parsed.expiresAt || 0)) return { valid: false, parsed };
    const secret = getAuthTokenSecret();
    const hmacInput = parsed.generation
      ? `${normEmail}:${cleanOtp}:${parsed.purpose}:${parsed.expiresAt}:${parsed.salt}:${parsed.generation}`
      : `${normEmail}:${cleanOtp}:${parsed.purpose}:${parsed.expiresAt}:${parsed.salt}`;
    const expectedSig = crypto.createHmac('sha256', secret).update(hmacInput).digest('hex');
    const bufA = Buffer.from(String(parsed.sig || ''), 'utf8');
    const bufB = Buffer.from(expectedSig, 'utf8');
    const matches = bufA.length > 0 && bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
    return { valid: matches, parsed };
  } catch (_) {
    return { valid: false, parsed: null };
  }
}

const FIRESTORE_OTP_URL = (email) => {
  const docPath = getOtpDocPath(email) || `clients/_auth/otp/${encodeURIComponent(email)}`;
  return `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT_ID}/databases/${FIRESTORE_DATABASE_ID}/documents/${docPath}`;
};

const FIRESTORE_OTP_TICKET_URL = (sig) => {
  const docPath = getOtpTicketDocPath(sig);
  return `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT_ID}/databases/${FIRESTORE_DATABASE_ID}/documents/${docPath}`;
};

async function getNetlifyOtpBlobStore() {
  try {
    const blobs = await import('@netlify/blobs');
    if (blobs && typeof blobs.getStore === 'function') {
      return blobs.getStore({ name: 'billnaw-auth-otps', consistency: 'strong' });
    }
  } catch (e) {
    if (process.env.NODE_ENV !== 'test') {
      console.warn('[NetlifyBlobs OTP] Store initialization warning:', e.message);
    }
  }
  return null;
}

function getOtpBlobKey(email) {
  const norm = normalizeEmail(email);
  if (!norm) return '';
  return crypto.createHash('sha256').update(norm).digest('hex');
}

export function cleanOtpInput(val) {
  return (val !== undefined && val !== null) ? String(val).replace(/\s+/g, '').trim() : '';
}

export { generateOtpTicket, verifyOtpTicket, memoryOtpStore, recentVerifiedOtpStore };

async function persistOtpToFirestore(record) {
  if (!record || !record.email) return false;
  const email = normalizeEmail(record.email);
  const emailHash = crypto.createHash('sha256').update(email).digest('hex');
  const otpSalt = record.otpSalt || crypto.randomBytes(8).toString('hex');
  const otpHash = record.otpHash || (record.otp ? hashOtpCode(record.otp, otpSalt) : '');
  const generation = record.generation || `${record.createdAt || Date.now()}_${crypto.randomBytes(8).toString('hex')}`;
  const normalizedRecord = {
    ...record,
    email,
    emailHash,
    otpSalt,
    otpHash,
    generation,
    maxAttempts: Number(record.maxAttempts || 3),
    locked: Boolean(record.locked),
    consumed: Boolean(record.consumed),
    updatedAt: record.updatedAt || Date.now()
  };

  // 1. In-memory cache (L1 - instant local)
  memoryOtpStore.set(email, normalizedRecord);

  const failClosed = shouldFailClosedOtp();

  // 2. Netlify Blobs (L2 - shared across all Netlify serverless containers)
  let blobOk = false;
  let blobStorePresent = false;
  try {
    const blobStore = await getNetlifyOtpBlobStore();
    if (blobStore) {
      blobStorePresent = true;
      const key = getOtpBlobKey(email);
      await blobStore.setJSON(key, normalizedRecord);
      blobOk = true;
    }
  } catch (blobErr) {
    if (process.env.NODE_ENV !== 'test') {
      console.warn('[SERVERLESS OTP] Blobs write warning:', blobErr.message);
    }
  }

  // 3. Firestore REST API (L3 - atomic external cloud db, hashed OTP only)
  try {
    const fsAuth = await getFirestoreAuthHeaders();
    const fields = {
      emailHash: normalizedRecord.emailHash,
      otpHash: normalizedRecord.otpHash,
      otpSalt: normalizedRecord.otpSalt,
      purpose: normalizedRecord.purpose || 'login',
      generation: normalizedRecord.generation,
      createdAt: Number(normalizedRecord.createdAt || Date.now()),
      expiresAt: Number(normalizedRecord.expiresAt || Date.now() + 600000),
      resendAvailableAt: Number(normalizedRecord.resendAvailableAt || 0),
      attempts: Number(normalizedRecord.attempts || 0),
      maxAttempts: Number(normalizedRecord.maxAttempts || 3),
      consumed: Boolean(normalizedRecord.consumed),
      locked: Boolean(normalizedRecord.locked),
      updatedAt: Number(normalizedRecord.updatedAt || Date.now())
    };
    const res = await fetch(FIRESTORE_OTP_URL(email), {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', ...fsAuth },
      body: JSON.stringify({ fields: jsonToFirestoreFields(fields) })
    });
    if (res && res.ok) return true;
    if (failClosed) return false;
    return blobOk;
  } catch (err) {
    console.warn('[SERVERLESS OTP] Firestore write warning:', err.message);
    if (failClosed) return false;
    return blobOk || !blobStorePresent;
  }
}

async function retrieveOtpFromFirestore(email) {
  const normEmail = normalizeEmail(email);
  if (!normEmail) return null;

  const memRecord = memoryOtpStore.get(normEmail);
  const failClosed = shouldFailClosedOtp();

  // 1. Query L2 Netlify Blobs (authoritative multi-instance persistence)
  let blobStoreFound = false;
  let blobRecord = null;
  try {
    const blobStore = await getNetlifyOtpBlobStore();
    if (blobStore) {
      blobStoreFound = true;
      const key = getOtpBlobKey(normEmail);
      blobRecord = await blobStore.get(key, { type: 'json' });
    }
  } catch (blobErr) {
    if (process.env.NODE_ENV !== 'test') {
      console.warn('[SERVERLESS OTP] Blobs read warning:', blobErr.message);
    }
  }

  // If Netlify Blobs store is active and has a record
  if (blobStoreFound && blobRecord && typeof blobRecord === 'object') {
    if (normalizeEmail(blobRecord.email) !== normEmail) {
      return null;
    }
    if (blobRecord.consumed || blobRecord.locked || Date.now() > blobRecord.expiresAt) {
      memoryOtpStore.delete(normEmail);
      return blobRecord;
    }
    memoryOtpStore.set(normEmail, blobRecord);
    return blobRecord;
  }

  // 2. Check L3 Firestore REST API first when Firebase credentials/prod are active (multi-container authoritative)
  let fsError = false;
  let fsErrorStatus = 503;
  try {
    const fsAuth = await getFirestoreAuthHeaders();
    const res = await fetch(FIRESTORE_OTP_URL(normEmail), { headers: { ...fsAuth } });
    if (res && res.ok) {
      const json = await res.json();
      if (json && json.fields) {
        const parsed = firestoreValueToJson({ mapValue: { fields: json.fields } });
        const firestoreRecord = {
          otp: parsed.otp,
          otpHash: parsed.otpHash || '',
          otpSalt: parsed.otpSalt || '',
          email: parsed.email || normEmail,
          emailHash: parsed.emailHash || '',
          purpose: parsed.purpose || 'login',
          generation: parsed.generation || '',
          createdAt: Number(parsed.createdAt || 0),
          expiresAt: Number(parsed.expiresAt || 0),
          resendAvailableAt: Number(parsed.resendAvailableAt || 0),
          attempts: Number(parsed.attempts || 0),
          maxAttempts: Number(parsed.maxAttempts || 3),
          consumed: parsed.consumed === true,
          locked: parsed.locked === true,
          _updateTime: typeof json.updateTime === 'string' ? json.updateTime : ''
        };
        if (!firestoreRecord.consumed && !firestoreRecord.locked && Date.now() <= firestoreRecord.expiresAt) {
          memoryOtpStore.set(normEmail, firestoreRecord);
          return firestoreRecord;
        }
        memoryOtpStore.delete(normEmail);
        return firestoreRecord;
      }
    } else if (res && res.status !== 404) {
      fsError = true;
      fsErrorStatus = res.status;
    }
  } catch (err) {
    console.warn('[SERVERLESS OTP] Firestore read warning:', err.message);
    fsError = true;
  }

  if (fsError && failClosed) {
    return { _fetchError: true, status: fsErrorStatus };
  }

  // 3. Fallback to local memory (L1) only in local/non-fail-closed or 404 miss
  if (memRecord && !memRecord.consumed && !memRecord.locked && Date.now() <= memRecord.expiresAt) {
    return memRecord;
  }

  return null;
}

async function markOtpConsumedOrLocked(email, status = 'consumed', expectedUpdateTime = '', existingRecord = null) {
  const normEmail = normalizeEmail(email);
  if (!normEmail) return { ok: false, status: 400 };
  const now = Date.now();
  const emailHash = crypto.createHash('sha256').update(normEmail).digest('hex');
  const isLocked = status === 'locked';
  const maxAtt = Number(existingRecord?.maxAttempts || 3);
  const nextAttempts = isLocked ? maxAtt : Number(existingRecord?.attempts || 0);

  const tombstone = {
    ...(existingRecord && typeof existingRecord === 'object' ? existingRecord : {}),
    email: normEmail,
    emailHash,
    consumed: true,
    locked: isLocked,
    attempts: nextAttempts,
    maxAttempts: maxAtt,
    status,
    updatedAt: now,
    expiresAt: now + (10 * 60 * 1000)
  };
  delete tombstone.otp;

  memoryOtpStore.set(normEmail, tombstone);
  const failClosed = shouldFailClosedOtp();

  try {
    const blobStore = await getNetlifyOtpBlobStore();
    if (blobStore) {
      const key = getOtpBlobKey(normEmail);
      await blobStore.setJSON(key, tombstone);
    }
  } catch (blobErr) {
    if (failClosed) {
      return { ok: false, status: 503, error: blobErr?.message || 'Failed to persist OTP tombstone in Blobs.' };
    }
  }

  try {
    const fsAuth = await getFirestoreAuthHeaders();
    const maskFields = ['emailHash', 'consumed', 'locked', 'attempts', 'maxAttempts', 'updatedAt', 'expiresAt'];
    const maskQuery = maskFields.map(f => `updateMask.fieldPaths=${f}`).join('&');
    const casQuery = expectedUpdateTime ? `&currentDocument.updateTime=${encodeURIComponent(expectedUpdateTime)}` : '';
    const res = await fetch(`${FIRESTORE_OTP_URL(normEmail)}?${maskQuery}${casQuery}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', ...fsAuth },
      body: JSON.stringify({
        fields: jsonToFirestoreFields({
          emailHash,
          consumed: true,
          locked: isLocked,
          attempts: nextAttempts,
          maxAttempts: maxAtt,
          updatedAt: now,
          expiresAt: tombstone.expiresAt
        })
      })
    });
    if (!res) {
      return failClosed ? { ok: false, status: 503, error: 'Failed to persist OTP tombstone.' } : { ok: true };
    }
    if (res.status === 409 || res.status === 412) {
      return { ok: false, conflict: true, status: res.status };
    }
    if (!res.ok && failClosed) {
      return { ok: false, status: 503, error: 'Failed to persist OTP tombstone to Firestore.' };
    }
    return { ok: true };
  } catch (err) {
    if (failClosed) {
      return { ok: false, status: 503, error: err?.message || 'Failed to persist OTP tombstone.' };
    }
    return { ok: true };
  }
}

async function removeOtpFromFirestore(email) {
  return markOtpConsumedOrLocked(email, 'consumed');
}

async function patchOtpAttemptWithCas(email, record, nextAttempts) {
  const normEmail = normalizeEmail(email);
  const now = Date.now();
  const updated = {
    ...record,
    attempts: nextAttempts,
    updatedAt: now
  };
  memoryOtpStore.set(normEmail, updated);
  const failClosed = shouldFailClosedOtp();

  try {
    const blobStore = await getNetlifyOtpBlobStore();
    if (blobStore) {
      await blobStore.setJSON(getOtpBlobKey(normEmail), updated);
    }
  } catch (blobErr) {
    if (failClosed) {
      return { ok: false, status: 503, error: blobErr?.message || 'Failed to persist OTP attempt state.' };
    }
  }

  try {
    const fsAuth = await getFirestoreAuthHeaders();
    const casQuery = record._updateTime ? `&currentDocument.updateTime=${encodeURIComponent(record._updateTime)}` : '';
    const res = await fetch(`${FIRESTORE_OTP_URL(normEmail)}?updateMask.fieldPaths=attempts&updateMask.fieldPaths=updatedAt${casQuery}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', ...fsAuth },
      body: JSON.stringify({
        fields: jsonToFirestoreFields({
          attempts: nextAttempts,
          updatedAt: now
        })
      })
    });
    if (!res) {
      return failClosed ? { ok: false, status: 503, error: 'Failed to update OTP attempt counter.' } : { ok: true };
    }
    if (res.status === 409 || res.status === 412) {
      return { ok: false, conflict: true, status: res.status };
    }
    if (!res.ok && failClosed) {
      return { ok: false, status: 503, error: 'Failed to persist OTP attempt counter.' };
    }
    return { ok: true };
  } catch (err) {
    if (failClosed) {
      return { ok: false, status: 503, error: err?.message || 'Failed to update OTP attempt counter.' };
    }
    return { ok: true };
  }
}

async function claimOtpTicketTombstone(email, parsedTicket) {
  const sig = parsedTicket?.sig;
  if (!sig) return { ok: false, status: 400, error: 'Invalid OTP ticket.' };
  if (consumedNetlifyTicketSigs.has(sig)) {
    return { ok: false, status: 401, error: 'OTP ticket has already been used.' };
  }

  const failClosed = shouldFailClosedOtp();
  const now = Date.now();
  const normEmail = normalizeEmail(email);

  try {
    const fsAuth = await getFirestoreAuthHeaders();
    const res = await fetch(`${FIRESTORE_OTP_TICKET_URL(sig)}?currentDocument.exists=false`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', ...fsAuth },
      body: JSON.stringify({
        fields: jsonToFirestoreFields({
          sigHash: crypto.createHash('sha256').update(sig).digest('hex'),
          emailHash: crypto.createHash('sha256').update(normEmail).digest('hex'),
          purpose: parsedTicket.purpose || '',
          generation: parsedTicket.generation || '',
          consumedAt: now,
          expiresAt: Number(parsedTicket.expiresAt || (now + 10 * 60 * 1000))
        })
      })
    });
    if (res && (res.status === 409 || res.status === 412)) {
      return { ok: false, status: 401, error: 'OTP ticket has already been used.' };
    }
    if ((!res || !res.ok) && failClosed) {
      return { ok: false, status: 503, error: 'Failed to persist OTP ticket replay protection.' };
    }
  } catch (err) {
    if (failClosed) {
      return { ok: false, status: 503, error: err?.message || 'Failed to persist OTP ticket replay protection.' };
    }
  }

  consumedNetlifyTicketSigs.add(sig);
  setTimeout(() => consumedNetlifyTicketSigs.delete(sig), 10 * 60 * 1000).unref?.();
  return { ok: true };
}

async function verifyAndConsumeNetlifyOtp({
  email,
  submittedOtp,
  allowedPurposes,
  otpTicket = null,
  allowIdempotentReplay = false
}) {
  const normEmail = normalizeEmail(email);
  const cleanOtp = cleanOtpInput(submittedOtp);
  const purpList = Array.isArray(allowedPurposes) && allowedPurposes.length > 0 ? allowedPurposes : ['login', 'signup'];
  const failClosed = shouldFailClosedOtp();

  for (let casAttempt = 0; casAttempt < 3; casAttempt++) {
    let record = await retrieveOtpFromFirestore(normEmail);
    if (record && record._fetchError) {
      return { ok: false, status: 503, error: 'Verification service temporarily unavailable. Please try again.' };
    }
    if (!record && !failClosed) {
      record = memoryOtpStore.get(normEmail) || null;
    }

    if (record && (record.locked || Number(record.attempts || 0) >= Number(record.maxAttempts || 3))) {
      const lockRes = await markOtpConsumedOrLocked(normEmail, 'locked', record._updateTime || '', record);
      if (lockRes.conflict) continue;
      if (!lockRes.ok && failClosed) {
        return { ok: false, status: 503, error: 'Verification service temporarily unavailable. Please try again.' };
      }
      return {
        ok: false,
        status: 429,
        attemptsRemaining: 0,
        error: 'Too many incorrect attempts. Please request a new verification code.'
      };
    }

    if (record && record.consumed) {
      if (allowIdempotentReplay) {
        const recent = getRecentVerifiedOtpSession(normEmail, cleanOtp);
        if (recent) {
          return { ok: true, idempotentPayload: recent };
        }
      }
      return {
        ok: false,
        status: 400,
        error: 'Verification code has already been used. Please request a new code.'
      };
    }

    const parsedTicket = otpTicket ? parseOtpTicketPayloadLocal(otpTicket) : null;
    if (record && record.generation && parsedTicket?.generation && parsedTicket.generation !== record.generation) {
      return {
        ok: false,
        status: 401,
        error: 'Superseded or stale verification code. Please use the latest code.'
      };
    }

    const now = Date.now();
    if (record && now <= Number(record.expiresAt || 0)) {
      if (!purpList.includes(record.purpose)) {
        return {
          ok: false,
          status: 400,
          error: 'Invalid OTP purpose for this operation.'
        };
      }

      let isMatch = false;
      if (record.otpHash && record.otpSalt) {
        isMatch = timingSafeEqualStrings(hashOtpCode(cleanOtp, record.otpSalt), String(record.otpHash));
      } else if (record.otp !== undefined && record.otp !== null) {
        const cleanRecOtp = cleanOtpInput(record.otp);
        const bufA = Buffer.from(cleanRecOtp, 'utf8');
        const bufB = Buffer.from(cleanOtp, 'utf8');
        isMatch = bufA.length > 0 && bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
      }

      const ticketCheck = (!isMatch && otpTicket)
        ? checkOtpTicketSignatureOnly(normEmail, cleanOtp, purpList, otpTicket, record.generation || null)
        : (isMatch && otpTicket
            ? checkOtpTicketSignatureOnly(normEmail, cleanOtp, purpList, otpTicket, record.generation || null)
            : null);

      if (!isMatch && (!ticketCheck || !ticketCheck.valid)) {
        const nextAttempts = Number(record.attempts || 0) + 1;
        const maxAtt = Number(record.maxAttempts || 3);
        if (nextAttempts >= maxAtt) {
          const lockRes = await markOtpConsumedOrLocked(normEmail, 'locked', record._updateTime || '', record);
          if (lockRes.conflict) continue;
          if (!lockRes.ok && failClosed) {
            return { ok: false, status: 503, error: 'Failed to update OTP lockout state. Please try again.' };
          }
          return {
            ok: false,
            status: 429,
            attemptsRemaining: 0,
            error: 'Too many incorrect attempts. Please request a new verification code.'
          };
        }
        const attRes = await patchOtpAttemptWithCas(normEmail, record, nextAttempts);
        if (attRes.conflict) continue;
        if (!attRes.ok && failClosed) {
          return { ok: false, status: 503, error: 'Failed to update OTP attempt state. Please try again.' };
        }
        const remaining = Math.max(0, maxAtt - nextAttempts);
        return {
          ok: false,
          status: 400,
          attemptsRemaining: remaining,
          error: `Invalid verification code. ${remaining} attempt${remaining === 1 ? '' : 's'} remaining.`
        };
      }

      if (ticketCheck && ticketCheck.valid && ticketCheck.parsed?.sig && consumedNetlifyTicketSigs.has(ticketCheck.parsed.sig)) {
        return { ok: false, status: 401, error: 'OTP ticket has already been used.' };
      }

      const consumeRes = await markOtpConsumedOrLocked(normEmail, 'consumed', record._updateTime || '', record);
      if (consumeRes.conflict) continue;
      if (!consumeRes.ok && failClosed) {
        return { ok: false, status: 503, error: 'Failed to consume verification code. Please try again.' };
      }

      if (ticketCheck && ticketCheck.valid && ticketCheck.parsed?.sig) {
        const claimRes = await claimOtpTicketTombstone(normEmail, ticketCheck.parsed);
        if (!claimRes.ok) return claimRes;
        // Also mark inside shared auth-service ticket set for direct unit helper parity
        verifyOtpTicket(normEmail, cleanOtp, purpList, otpTicket, record.generation || null);
      }

      return { ok: true, record };
    }

    // No active record in Blobs/Firestore -> verify cryptographic ticket & claim atomic ticket tombstone
    if (!otpTicket) {
      return {
        ok: false,
        status: 400,
        error: 'Verification code has expired or was not requested. Please click Resend Code.'
      };
    }

    const ticketCheck = checkOtpTicketSignatureOnly(normEmail, cleanOtp, purpList, otpTicket, null);
    if (!ticketCheck.valid || !ticketCheck.parsed?.sig) {
      return {
        ok: false,
        status: 400,
        error: ticketCheck.wrongPurpose
          ? 'Invalid OTP purpose for this operation.'
          : 'Verification code has expired or was not requested. Please click Resend Code.'
      };
    }

    const claimRes = await claimOtpTicketTombstone(normEmail, ticketCheck.parsed);
    if (!claimRes.ok) return claimRes;
    if (!verifyOtpTicket(normEmail, cleanOtp, purpList, otpTicket, null)) {
      return { ok: false, status: 401, error: 'OTP ticket has already been used.' };
    }

    const markRes = await markOtpConsumedOrLocked(normEmail, 'consumed', record?._updateTime || '', record || null);
    if (!markRes.ok && !markRes.conflict && failClosed) {
      return { ok: false, status: 503, error: 'Failed to persist OTP consumption.' };
    }
    return { ok: true, record: null };
  }

  return { ok: false, status: 409, error: 'Concurrent OTP verification conflict. Please try again.' };
}

const FIRESTORE_USER_URL = (email) =>
  `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT_ID}/databases/${FIRESTORE_DATABASE_ID}/documents/clients/_auth/users/${encodeURIComponent(email)}`;

async function getNetlifyUserBlobStore() {
  try {
    const blobs = await import('@netlify/blobs');
    if (blobs && typeof blobs.getStore === 'function') {
      return blobs.getStore({ name: 'billnaw-auth-users', consistency: 'strong' });
    }
  } catch (e) {
    if (process.env.NODE_ENV !== 'test') {
      console.warn('[NetlifyBlobs User] Store initialization warning:', e.message);
    }
  }
  return null;
}

function getUserBlobKey(email) {
  const norm = normalizeEmail(email);
  if (!norm) return '';
  return crypto.createHash('sha256').update(norm).digest('hex');
}

async function persistAuthUserToFirestore(user) {
  try {
    if (!user || !user.email) return false;
    const normEmail = normalizeEmail(user.email);

    // Save to Netlify Blobs for resilient multi-instance user persistence
    try {
      const userStore = await getNetlifyUserBlobStore();
      if (userStore) {
        await userStore.setJSON(getUserBlobKey(normEmail), user);
      }
    } catch (_) {}

    const fsAuth = await getFirestoreAuthHeaders();
    const res = await fetch(FIRESTORE_USER_URL(normEmail), {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', ...fsAuth },
      body: JSON.stringify({
        fields: {
          uid: { stringValue: String(user.uid || '') },
          email: { stringValue: normEmail },
          firstName: { stringValue: String(user.firstName || '') },
          lastName: { stringValue: String(user.lastName || '') },
          shopName: { stringValue: String(user.shopName || '') },
          phone: { stringValue: String(user.phone || '') },
          storeCode: { stringValue: String(user.storeCode || '') },
          passwordHash: { stringValue: String(user.passwordHash || '') },
          salt: { stringValue: String(user.salt || '') },
          role: { stringValue: String(user.role || 'Owner') },
          createdAt: { stringValue: String(user.createdAt || new Date().toISOString()) }
        }
      })
    });
    return Boolean(res && res.ok);
  } catch (err) {
    console.warn('[SERVERLESS AUTH] Firestore user write warning:', err.message);
    return false;
  }
}

async function retrieveAuthUserFromFirestore(email) {
  try {
    const normEmail = normalizeEmail(email);
    if (!normEmail) return null;

    // Check Netlify Blobs first for multi-instance cache
    try {
      const userStore = await getNetlifyUserBlobStore();
      if (userStore) {
        const blobUser = await userStore.get(getUserBlobKey(normEmail), { type: 'json' });
        if (blobUser && typeof blobUser === 'object' && blobUser.email) {
          return blobUser;
        }
      }
    } catch (_) {}

    const fsAuth = await getFirestoreAuthHeaders();
    const res = await fetch(FIRESTORE_USER_URL(normEmail), { headers: { ...fsAuth } });
    if (!res || !res.ok) return null;
    const json = await res.json();
    if (!json || !json.fields) return null;
    const f = json.fields;
    return {
      uid: f.uid?.stringValue || '',
      email: f.email?.stringValue || normEmail,
      firstName: f.firstName?.stringValue || '',
      lastName: f.lastName?.stringValue || '',
      shopName: f.shopName?.stringValue || '',
      phone: f.phone?.stringValue || '',
      storeCode: f.storeCode?.stringValue || '',
      passwordHash: f.passwordHash?.stringValue || '',
      salt: f.salt?.stringValue || '',
      role: f.role?.stringValue || 'Owner',
      createdAt: f.createdAt?.stringValue || ''
    };
  } catch (err) {
    console.warn('[SERVERLESS AUTH] Firestore user read warning:', err.message);
    return null;
  }
}

// -------------------------------------------------------------
// SMTP Email Dispatcher (Gmail SMTP / Custom)
// -------------------------------------------------------------
async function dispatchEmail(toEmail, otp, purpose = 'login') {
  const isSignup = purpose === 'signup';
  const actionText = isSignup ? 'verify your new cafe shop profile' : 'sign in to your shop counter';
  const subject = `Billnaw POS - Your 6-Digit Code is ${otp}`;

  const html = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <title>Billnaw POS Verification Code</title>
</head>
<body style="margin: 0; padding: 24px 12px; background-color: #FAF7F4; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;">
  <table role="presentation" width="100%" border="0" cellspacing="0" cellpadding="0">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" style="max-width: 520px; background: #FFFFFF; border-radius: 16px; overflow: hidden; border: 1.5px solid #E6DCCD; box-shadow: 0 4px 18px rgba(35, 22, 16, 0.08);" border="0" cellspacing="0" cellpadding="0">
          <tr>
            <td style="background: linear-gradient(135deg, #143832 0%, #0D2622 100%); padding: 28px 24px; text-align: center;">
              <h1 style="color: #FFFFFF; margin: 0; font-size: 24px; font-weight: 800; letter-spacing: -0.5px;">Billnaw POS</h1>
              <p style="color: #2DD4BF; margin: 6px 0 0 0; font-size: 13px; font-weight: 600;">Cafe Counter & Cloud Operations</p>
            </td>
          </tr>
          <tr>
            <td style="padding: 32px 28px;">
              <p style="color: #1F2937; font-size: 16px; font-weight: 700; margin: 0 0 12px 0;">Hello,</p>
              <p style="color: #4B5563; font-size: 14px; line-height: 1.5; margin: 0 0 20px 0;">
                Your one-time 6-digit verification code to <strong>${actionText}</strong> is:
              </p>
              <div style="background: #FAF7F4; border: 2px dashed #143832; border-radius: 12px; padding: 18px 24px; text-align: center; margin: 0 0 24px 0;">
                <span style="font-size: 34px; font-weight: 800; letter-spacing: 10px; color: #143832; font-family: monospace; display: inline-block;">${otp}</span>
              </div>
              <p style="color: #6B7280; font-size: 12px; line-height: 1.5; margin: 0 0 10px 0;">
                This code is valid for <strong>10 minutes</strong> and can only be used once.
              </p>
              <p style="color: #DC2626; font-size: 12px; line-height: 1.5; margin: 0;">
                For security, never share this code with anyone. Billnaw staff will never ask for your code.
              </p>
            </td>
          </tr>
          <tr>
            <td style="background: #F9FAFB; padding: 16px 24px; text-align: center; border-top: 1px solid #E5E7EB;">
              <span style="color: #9CA3AF; font-size: 11px;">Billnaw POS • Smart Counter Terminal</span>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

  const text = `Billnaw POS Verification Code: ${otp}\n\nUse this 6-digit code to ${actionText}.\nThis code expires in 10 minutes.\nNever share this code with anyone.`;

  const resolvedResendKey = String(process.env.RESEND_API_KEY || CONFIG?.email?.resendApiKey || '').trim();
  const resolvedSmtpUser = process.env.SMTP_USER || process.env.EMAIL_USER || process.env.GMAIL_USER || CONFIG?.email?.user || SMTP_USER;
  const resolvedSmtpPass = (process.env.SMTP_PASS || process.env.EMAIL_PASS || process.env.GMAIL_APP_PASSWORD || CONFIG?.email?.pass || SMTP_PASS || '').trim().replace(/\s+/g, '');
  const rawCfgFrom = String(CONFIG?.email?.from || '').trim();
  const resolvedFrom = process.env.SMTP_FROM || process.env.EMAIL_FROM ||
    (rawCfgFrom.includes('@') ? rawCfgFrom : '') ||
    (resolvedSmtpUser ? `"Billnaw POS" <${resolvedSmtpUser}>` : 'Billnaw POS <onboarding@resend.dev>');

  let resendFailureDetail = '';
  if (resolvedResendKey) {
    try {
      const resendRes = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${resolvedResendKey}`,
          'Content-Type': 'application/json'
        },
        signal: typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(8000) : undefined,
        body: JSON.stringify({
          from: resolvedFrom,
          to: [toEmail],
          subject,
          html,
          text
        })
      });
      if (resendRes.ok) {
        return { provider: 'resend', ok: true };
      }
      const errBody = await resendRes.text().catch(() => '');
      resendFailureDetail = `Resend API rejected email (HTTP ${resendRes.status})${errBody ? `: ${errBody.slice(0, 180)}` : ''}`;
      console.warn('[NETLIFY OTP]', resendFailureDetail);
    } catch (resendErr) {
      resendFailureDetail = `Resend API request failed: ${resendErr?.message || resendErr}`;
      console.warn('[NETLIFY OTP]', resendFailureDetail);
    }
  }

  if (!resolvedSmtpUser || !resolvedSmtpPass) {
    if (resendFailureDetail) {
      throw new Error(`Email delivery failed (${resendFailureDetail}).`);
    }
    throw new Error('Email delivery credentials (SMTP or RESEND_API_KEY) are not configured. Please use password login or contact support.');
  }

  const transporter = nodemailer.createTransport({
    host: SMTP_HOST,
    port: SMTP_PORT,
    secure: SMTP_SECURE,
    connectionTimeout: 8000,
    greetingTimeout: 8000,
    socketTimeout: 10000,
    auth: {
      user: resolvedSmtpUser,
      pass: resolvedSmtpPass
    }
  });

  const info = await transporter.sendMail({
    from: resolvedFrom,
    to: toEmail,
    subject,
    text,
    html
  });

  return info;
}

// -------------------------------------------------------------
// Netlify Lambda Handler Entry Point
// -------------------------------------------------------------
export async function handler(event, context) {
  // Connect Netlify Lambda compatibility environment for @netlify/blobs
  try {
    const blobs = await import('@netlify/blobs');
    if (blobs && typeof blobs.connectLambda === 'function') {
      blobs.connectLambda(event);
    }
  } catch (_) {}

  // 1. Handle HTTP OPTIONS preflight
  if (event.httpMethod === 'OPTIONS') {
    return {
      statusCode: 204,
      headers: CORS_HEADERS,
      body: ''
    };
  }

  // 2. Normalize requested path across all Netlify serverless rewrite formats
  const rawHeaders = event.headers || {};
  const getHeader = (name) => {
    const target = name.toLowerCase();
    for (const [k, v] of Object.entries(rawHeaders)) {
      if (k.toLowerCase() === target) return v;
    }
    return '';
  };

  const headerOriginalUrl = getHeader('x-nf-original-url') || getHeader('x-original-url') || getHeader('x-rewrite-url') || '';
  let rawPath = '';
  if (headerOriginalUrl) {
    rawPath = headerOriginalUrl.split('?')[0];
  } else if (event.rawUrl) {
    try {
      rawPath = new URL(event.rawUrl).pathname;
    } catch (_) {
      rawPath = event.path || '';
    }
  } else {
    rawPath = event.path || '';
  }

  if (!rawPath || rawPath === '/.netlify/functions/api' || rawPath === '/.netlify/functions/api/') {
    if (event.path && event.path !== '/.netlify/functions/api' && event.path !== '/.netlify/functions/api/') {
      rawPath = event.path;
    }
  }

  const cleanPath = (rawPath || '')
    .replace(/^\/\.netlify\/functions\/api/, '')
    .replace(/^\/api/, '')
    .replace(/\/$/, '');

  let body = {};
  if (event.body) {
    try {
      const rawBodyStr = event.isBase64Encoded
        ? Buffer.from(event.body, 'base64').toString('utf8')
        : event.body;
      body = JSON.parse(rawBodyStr);
    } catch (e) {
      // Body not JSON
    }
  }

  const headers = event.headers || {};
  console.log(`[NETLIFY API] ${event.httpMethod} ${cleanPath}`);

  // ===========================================================
  // AI & GEMINI SUITE ENDPOINTS
  // ===========================================================

  // -----------------------------------------------------------
  // Route: /gemini/status (Check Gemini AI Operational Status — Authenticated)
  // -----------------------------------------------------------
  if (event.httpMethod === 'GET' && cleanPath === '/gemini/status') {
    const gate = guardNetlifyRoute(event, body, {
      allowedPermissions: ['manage_menu', 'admin_quota', 'change_settings']
    });
    if (!gate.ok) return gate.response;

    const headerKey = headers['x-gemini-api-key'] || headers['x-api-key'];
    const customKey = (headerKey || '').trim();
    const shopId = normalizeShopId(gate.auth.storeCode);
    let keyCheck = null;
    try {
      keyCheck = await checkAiQuotaAndKey({ shopId, customApiKey: customKey, reserveSlot: false });
    } catch (quotaErr) {
      if (quotaErr.status === 429) {
        return jsonResponse(200, {
          operational: false,
          quotaExceeded: true,
          message: quotaErr.message || 'Monthly AI scan quota of 15 scans reached for this shop.',
          quota: quotaErr.quota || null
        }, gate.extraHeaders);
      }
    }
    const resolvedApiKey = resolveGeminiApiKey(customKey || keyCheck?.apiKey);
    const liveProbe = event.queryStringParameters?.liveTest === '1' || event.queryStringParameters?.liveTest === 'true' || event.queryStringParameters?.live === '1';
    let verification = { operational: false, statusCode: 401, code: 'NO_API_KEY', reason: 'No Gemini API key configured.' };
    try {
      if (resolvedApiKey) {
        verification = await verifyGeminiKeyDetailed(resolvedApiKey, { liveProbe });
      }
    } catch (e) {
      verification = { operational: false, statusCode: 502, code: 'PROBE_FAILED', reason: sanitizeErrorForClient(e.message, resolvedApiKey || '') };
    }
    const operational = Boolean(verification.operational);
    return jsonResponse(200, {
      operational,
      keyAvailable: Boolean(resolvedApiKey),
      isCustomKey: Boolean(customKey || (keyCheck && keyCheck.isCustomKey)),
      code: verification.code || (operational ? 'OK' : 'UNAVAILABLE'),
      statusCode: verification.statusCode || (operational ? 200 : 401),
      reason: verification.reason || '',
      modelTested: verification.modelTested || null,
      model: CONFIG?.gemini?.model || 'gemini-3.5-flash-lite',
      scansRemaining: keyCheck ? Math.max(0, keyCheck.monthlyLimit - keyCheck.currentUsage) : 15,
      monthlyLimit: keyCheck?.monthlyLimit || 15,
      quota: keyCheck ? {
        limit: keyCheck.monthlyLimit,
        remaining: Math.max(0, keyCheck.monthlyLimit - keyCheck.currentUsage),
        used: keyCheck.currentUsage
      } : {
        limit: 15,
        remaining: 15,
        used: 0
      }
    }, gate.extraHeaders);
  }

  // -----------------------------------------------------------
  // Route: /ai/quota (Client AI Quota Telemetry — Authenticated)
  // -----------------------------------------------------------
  if (event.httpMethod === 'GET' && cleanPath === '/ai/quota') {
    const gate = guardNetlifyRoute(event, body, {
      allowedPermissions: ['manage_menu', 'admin_quota', 'change_settings']
    });
    if (!gate.ok) return gate.response;

    const clientId = normalizeShopId(gate.auth.storeCode);
    try {
      const quota = await getClientQuotaInfo(clientId);
      const canSeeMaskedKey = gate.auth.isSuperAdmin || hasRolePermission(gate.auth.role, 'change_settings') || hasRolePermission(gate.auth.role, 'admin_quota');
      const { keyMasked, ...restQuota } = (quota && typeof quota === 'object') ? quota : {};
      return jsonResponse(200, {
        tier: 'Pro',
        status: 'operational',
        monthlyLimit: quota.limit,
        usedThisMonth: quota.used,
        ...restQuota,
        ...(canSeeMaskedKey && keyMasked !== undefined ? { keyMasked } : {})
      }, gate.extraHeaders);
    } catch (err) {
      return jsonResponse(500, { error: sanitizeErrorForClient(err.message, '') }, gate.extraHeaders);
    }
  }

  // -----------------------------------------------------------
  // Route: /admin/client-quota (Update Client Quota — SuperAdmin for limits; Owner for BYOK)
  // -----------------------------------------------------------
  if (event.httpMethod === 'POST' && cleanPath === '/admin/client-quota') {
    const requestedId = sanitizeTenantStoreCode(event, body) || '';
    const gate = guardNetlifyRoute(event, body, {
      targetStoreCode: requestedId || undefined,
      requiredPermission: 'admin_quota',
      requireStoreCode: true
    });
    if (!gate.ok) return gate.response;

    const { aiMonthlyLimit, customGeminiKey } = body || {};
    const isSuper = Boolean(gate.auth.isSuperAdmin || gate.auth.isAdminSecret);
    const targetId = isSuper
      ? (requestedId && requestedId !== 'PLATFORM' ? requestedId : (gate.auth.storeCode && gate.auth.storeCode !== 'PLATFORM' ? gate.auth.storeCode : ''))
      : gate.auth.storeCode;

    if (!targetId || !/^[A-Za-z0-9_-]{3,64}$/.test(targetId) || PLACEHOLDER_STORE_CODES.has(targetId.toLowerCase())) {
      return jsonResponse(400, { success: false, error: 'Valid clientId or shopId is required' }, gate.extraHeaders);
    }

    if (!isSuper && typeof aiMonthlyLimit === 'number' && typeof customGeminiKey !== 'string') {
      return jsonResponse(403, {
        success: false,
        error: 'Only platform SuperAdmin can modify monthly scan quota limits.'
      }, gate.extraHeaders);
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
      return jsonResponse(500, { success: false, error: 'Failed to update client profile in Firestore' }, gate.extraHeaders);
    }

    const updatedQuota = await getClientQuotaInfo(targetId);
    return jsonResponse(200, {
      success: true,
      message: `Updated quota settings for client '${targetId}'`,
      quota: updatedQuota
    }, gate.extraHeaders);
  }

  // -----------------------------------------------------------
  // Route: /admin/clear-cache (Clear AI & Verification Caches)
  // -----------------------------------------------------------
  if (event.httpMethod === 'POST' && cleanPath === '/admin/clear-cache') {
    const gate = guardNetlifyRoute(event, body, { requiredPermission: 'admin_quota' });
    if (!gate.ok) return gate.response;
    clearGeminiCaches();
    return jsonResponse(200, { success: true, message: 'All server memory & verification caches cleared successfully.' }, gate.extraHeaders);
  }

  // -----------------------------------------------------------
  // Route: /admin/maintenance/purge (SuperAdmin / ADMIN_SECRET only)
  // -----------------------------------------------------------
  if (event.httpMethod === 'POST' && (cleanPath === '/admin/maintenance/purge' || cleanPath.endsWith('/admin/maintenance/purge'))) {
    const gate = guardNetlifyRoute(event, body, {
      targetStoreCode: undefined,
      requiredPermission: 'admin_quota',
      requireStoreCode: false
    });
    if (!gate.ok) return gate.response;
    if (!gate.auth.isAdminSecret && !gate.auth.isSuperAdmin) {
      return jsonResponse(403, { success: false, error: 'Access denied: SuperAdmin privileges required for global data retention purge.' });
    }
    const { dryRun = false, now = null } = body || {};
    const executionNow = (now !== null && now !== undefined && now !== '')
      ? (typeof now === 'number' ? now : new Date(now).getTime())
      : Date.now();
    if (!Number.isFinite(executionNow)) {
      return jsonResponse(400, { success: false, error: 'Invalid now timestamp provided.' });
    }
    try {
      const report = await runDailyDataRetentionRoutine({ now: executionNow, dryRun: dryRun === true });
      return jsonResponse(200, { success: true, report }, gate.extraHeaders);
    } catch (err) {
      return jsonResponse(500, { success: false, error: err.message || 'Data retention purge failed' });
    }
  }

  // -----------------------------------------------------------
  // Route: /extract-menu, /menu/ocr, /gemini, /ai/scan-menu, /menu/scan, /scan-menu
  // -----------------------------------------------------------
  if (event.httpMethod === 'POST' && (
    cleanPath === '/extract-menu' ||
    cleanPath === '/menu/ocr' ||
    cleanPath === '/gemini' ||
    cleanPath === '/ai/scan-menu' ||
    cleanPath === '/menu/scan' ||
    cleanPath === '/scan-menu'
  )) {
    const gate = guardNetlifyRoute(event, body, { requiredPermission: 'manage_menu' });
    if (!gate.ok) return gate.response;

    const { base64Data, mimeType, extractedText } = body;
    const customHeaderKey = headers['x-gemini-api-key'] || headers['x-api-key'];
    const customKey = (customHeaderKey || body.apiKey || body.customGeminiKey || '').trim();
    const shopId = normalizeShopId(gate.auth.storeCode);

    let keyCheck = null;
    let slotReserved = false;

    try {
      try {
        keyCheck = await checkAiQuotaAndKey({ shopId, customApiKey: customKey });
        slotReserved = true;
      } catch (quotaErr) {
        if (quotaErr.status === 429) {
          return jsonResponse(429, {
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
        return jsonResponse(401, {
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
          const result = await extractMenuFromDocument({ base64Data, mimeType, apiKey: resolvedApiKey });
          if (result && Array.isArray(result.categories) && result.categories.length > 0) {
            const quotaInfo = await recordSuccessfulAiUsage(shopId, keyCheck || { currentUsage: 0, monthlyLimit: 15, currentMonth: getCurrentYearMonth() }).catch(() => null);
            slotReserved = false;
            return jsonResponse(200, {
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
          console.warn(`[Menu Digitizer Netlify] Vision OCR failed (${errStatus || errCode || 'ERR'}):`, cleanMsg);

          if (errCode === 'INVALID_API_KEY' || errStatus === 401) {
            if (slotReserved) {
              releaseAiQuotaSlot(shopId);
              slotReserved = false;
            }
            if (isCustomKey) {
              return jsonResponse(401, {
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

      if (slotReserved) {
        releaseAiQuotaSlot(shopId);
        slotReserved = false;
      }

      const fallback = parseMenuFromText(extractedText || '');
      let fallbackWarning = 'Menu processed using smart layout parser.';
      if (!resolvedApiKey) {
        fallbackWarning = 'Server Gemini API key is not configured. Add your Gemini API key in Settings > AI Quota & Custom Key.';
      } else if (aiFailureCode === 'BILLING_DEPLETED') {
        fallbackWarning = isCustomKey
          ? 'Your Dedicated Gemini API key has depleted prepayment/billing credits (HTTP 402). Top up in Google AI Studio or switch to an active Gemini key in Settings > AI Quota & Key.'
          : 'Default server Gemini AI credits are depleted (HTTP 402). Please add your own Gemini API key from Google AI Studio (aistudio.google.com) in Settings > AI Quota & Key.';
      } else if (aiFailureCode === 'GEMINI_RATE_LIMIT') {
        fallbackWarning = isCustomKey
          ? 'Your Dedicated Gemini API key hit its rate/free-tier limit (HTTP 429). Wait 30 seconds and retry, or check billing in Google AI Studio.'
          : 'Default server Gemini AI is rate-limited (HTTP 429). Wait 30 seconds or add your Dedicated Gemini API key in Settings > AI Quota & Key.';
      } else if (aiFailureCode === 'INVALID_API_KEY') {
        fallbackWarning = 'Default server Gemini API key is unauthorized. Please add a valid Dedicated Gemini API key in Settings > AI Quota & Key.';
      } else if (aiFailureDetail) {
        fallbackWarning = `AI Vision scan failed (${aiFailureDetail}). Check your Gemini API key in Settings > AI Quota & Key or try a clearer image.`;
      }
      return jsonResponse(200, {
        categories: fallback.categories,
        isFallback: true,
        fallbackSource: fallback.source,
        warning: fallbackWarning,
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
    } catch (err) {
      if (slotReserved) {
        releaseAiQuotaSlot(shopId);
        slotReserved = false;
      }
      return jsonResponse(500, { error: sanitizeErrorForClient(err.message, customKey || '') });
    }
  }

  // ===========================================================
  // CLOUD STORE & STAFF SYNC ENDPOINTS (Multi-Tenant Isolated)
  // ===========================================================

  // Route: /sync/store-data (GET)
  if (event.httpMethod === 'GET' && (cleanPath === '/sync/store-data' || cleanPath.endsWith('/sync/store-data'))) {
    const storeCode = sanitizeTenantStoreCode(event, body);
    if (!storeCode) {
      return jsonResponse(400, { success: false, error: 'A valid storeCode is required. Tenant separation enforced.' }, { 'Cache-Control': 'no-store' });
    }
    const gate = guardNetlifyRoute(event, body, { targetStoreCode: storeCode, requiredPermission: null });
    if (!gate.ok) return gate.response;
    const extraHeaders = { ...(gate.extraHeaders || {}), 'Cache-Control': 'no-store' };
    const queryParams = event.queryStringParameters || {};
    const since = typeof queryParams.since === 'string' ? queryParams.since.trim() : null;
    const rawMetaVersion = Number(queryParams.metaVersion || 0);
    const metaVersion = (Number.isFinite(rawMetaVersion) && rawMetaVersion > 0 && rawMetaVersion <= Date.now() + 60000)
      ? Math.floor(rawMetaVersion)
      : 0;
    const callerScope = String(gate.auth?.staff?.staffId || gate.auth?.user?.uid || gate.auth?.role || 'anon').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 48);
    const canBypassCache = () => {
      const callerMetaRate = checkRateLimit({ key: `sync_meta_${String(storeCode).toUpperCase()}_${callerScope}`, limit: 15, windowSeconds: 60 });
      if (!callerMetaRate.allowed) return false;
      const storeMetaRate = checkRateLimit({ key: `sync_meta_store_${String(storeCode).toUpperCase()}`, limit: 30, windowSeconds: 60 });
      return storeMetaRate.allowed;
    };
    let forceRefresh = queryParams.force === '1' || queryParams.force === 'true';
    if (forceRefresh) {
      const forceRate = checkRateLimit({ key: `sync_force_${String(storeCode).toUpperCase()}_${callerScope}`, limit: 10, windowSeconds: 60 });
      if (!forceRate.allowed) forceRefresh = false;
    }
    const fullReportsRbac = verifyEndpointAccess({ authResult: gate.auth, eventOrReq: event, requiredPermission: 'view_reports' });
    const settleRbacRead = verifyEndpointAccess({ authResult: gate.auth, eventOrReq: event, requiredPermission: 'settle_bills' });
    const hydrateInvoices = queryParams.hydrateInvoices === '1' || queryParams.hydrateInvoices === 'true';
    try {
      const result = await getStoreFromFirestoreREST(storeCode, { since, forceRefresh, hydrateInvoices, metaVersion, canBypassCache });
      const status = result.status || (result.success ? 200 : 500);
      const roleFiltered = result.success
        ? sanitizeStoreDataForRole(result, {
            hasFullReports: Boolean(fullReportsRbac.allowed),
            hasSettleBills: Boolean(settleRbacRead.allowed)
          })
        : result;
      return jsonResponse(status, roleFiltered, extraHeaders);
    } catch (err) {
      return jsonResponse(500, { success: false, error: err.message || 'Fetch failed' }, extraHeaders);
    }
  }

  // Route: /sync/invoices (GET)
  if (event.httpMethod === 'GET' && (cleanPath === '/sync/invoices' || cleanPath.endsWith('/sync/invoices'))) {
    const storeCode = sanitizeTenantStoreCode(event, body);
    if (!storeCode) {
      return jsonResponse(400, { success: false, error: 'A valid storeCode is required. Tenant separation enforced.' });
    }
    const gate = guardNetlifyRoute(event, body, {
      targetStoreCode: storeCode,
      allowedPermissions: ['view_reports', 'settle_bills']
    });
    if (!gate.ok) return gate.response;
    const queryParams = event.queryStringParameters || {};
    const pageSize = parseInt(queryParams.pageSize, 10) || 50;
    const pageToken = queryParams.pageToken || null;
    const fullReportsInvRbac = verifyEndpointAccess({ authResult: gate.auth, eventOrReq: event, requiredPermission: 'view_reports' });
    if (!fullReportsInvRbac.allowed && pageToken) {
      return jsonResponse(403, { success: false, error: 'Cashier invoice archive pagination is restricted to Admin/Manager.' }, gate.extraHeaders);
    }
    try {
      const result = await getInvoicesFromFirestoreREST(storeCode, { pageSize, pageToken });
      const status = result.status || (result.success ? 200 : 500);
      const filteredInv = result.success
        ? filterInvoicesForRole(result, { hasFullReports: Boolean(fullReportsInvRbac.allowed) })
        : result;
      return jsonResponse(status, filteredInv, gate.extraHeaders);
    } catch (err) {
      return jsonResponse(500, { success: false, error: err.message || 'Fetch failed' }, gate.extraHeaders);
    }
  }

  // Route: /sync/reports (GET)
  if (event.httpMethod === 'GET' && (cleanPath === '/sync/reports' || cleanPath.endsWith('/sync/reports'))) {
    const storeCode = sanitizeTenantStoreCode(event, body);
    if (!storeCode) {
      return jsonResponse(400, { success: false, error: 'A valid storeCode is required. Tenant separation enforced.' });
    }
    const gate = guardNetlifyRoute(event, body, {
      targetStoreCode: storeCode,
      allowedPermissions: ['view_reports', 'settle_bills']
    });
    if (!gate.ok) return gate.response;
    const queryParams = event.queryStringParameters || {};
    const date = queryParams.date || null;
    const summaryScope = queryParams.summaryScope || null;
    const pageSize = parseInt(queryParams.pageSize, 10) || 30;
    const pageToken = queryParams.pageToken || null;
    const fullReportsRbac = verifyEndpointAccess({ authResult: gate.auth, eventOrReq: event, requiredPermission: 'view_reports' });
    try {
      const result = await resolveReportsForRole({
        storeCode,
        date,
        summaryScope,
        pageSize,
        pageToken,
        hasFullReports: Boolean(fullReportsRbac.allowed)
      });
      const status = result.status || (result.success ? 200 : 500);
      return jsonResponse(status, result, gate.extraHeaders);
    } catch (err) {
      return jsonResponse(500, { success: false, error: err.message || 'Fetch failed' }, gate.extraHeaders);
    }
  }

  // Route: /sync/store-data (POST)
  if (event.httpMethod === 'POST' && (cleanPath === '/sync/store-data' || cleanPath.endsWith('/sync/store-data'))) {
    const storeCode = sanitizeTenantStoreCode(event, body);
    if (!storeCode) {
      return jsonResponse(400, { success: false, error: 'A valid storeCode is required. Cross-tenant data injection prevented.' });
    }
    const token = extractAuthToken(event, body);
    const auth = verifyTenantAuthorization({ token, targetStoreCode: storeCode, allowGracefulMigration: false });
    if (!auth.authorized) {
      return jsonResponse(auth.status || 401, {
        success: false,
        ...(auth.reason ? { reason: auth.reason } : {}),
        error: auth.error
      });
    }
    const sliding = computeSlidingTokenRefreshes(event, auth, storeCode);
    const extraHeaders = {};
    if (sliding.refreshedToken || auth.refreshedToken) extraHeaders['x-refreshed-token'] = sliding.refreshedToken || auth.refreshedToken;
    if (sliding.refreshedStaffToken || auth.refreshedStaffToken) extraHeaders['x-refreshed-staff-token'] = sliding.refreshedStaffToken || auth.refreshedStaffToken;

    const { ownerEmail, profile, staff, replaceStaff, deletedStaffId, deletedStaffIds, tables, menu, deletedMenuIds, deletedMenuNames, menuVersion, categories, history, expenses, customers, khata, kots, dailyReport, stockUpdates, stockDeltas, stockModifiedIds, replaceMenu } = body || {};

    if (staff !== undefined || replaceStaff !== undefined || deletedStaffId !== undefined || deletedStaffIds !== undefined) {
      const staffRbac = verifyEndpointAccess({ authResult: auth, eventOrReq: event, requiredPermission: 'manage_staff' });
      if (!staffRbac.allowed) {
        return rbacDeniedResponse(staffRbac);
      }
    }
    if (menu !== undefined || deletedMenuIds !== undefined || deletedMenuNames !== undefined || menuVersion !== undefined || categories !== undefined || stockModifiedIds !== undefined) {
      const menuRbac = verifyEndpointAccess({ authResult: auth, eventOrReq: event, requiredPermission: 'manage_menu' });
      if (!menuRbac.allowed) {
        return rbacDeniedResponse(menuRbac);
      }
    }
    const settleTableRbac = verifyEndpointAccess({ authResult: auth, eventOrReq: event, requiredPermission: 'settle_bills' });
    if (tables !== undefined || customers !== undefined) {
      const opsRbac = verifyEndpointAccess({ authResult: auth, eventOrReq: event, requiredPermission: 'take_orders' });
      if (!opsRbac.allowed) {
        return rbacDeniedResponse(opsRbac);
      }
      if (tables && typeof tables === 'object' && !Array.isArray(tables)) {
        const hasNonObjectTable = Object.values(tables).some(t => t !== undefined && t !== null && (typeof t !== 'object' || Array.isArray(t)));
        if (hasNonObjectTable) {
          return jsonResponse(400, { success: false, error: 'Invalid table payload: table entries must be objects.' });
        }
        const settlementKeys = Object.keys(tables).filter(k => {
          const t = tables[k];
          if (!t || typeof t !== 'object') return false;
          const st = String(t.status || '').trim().toLowerCase();
          return st === 'billed' || st === 'cleared';
        });
        if (settlementKeys.length > 0 && !settleTableRbac.allowed) {
          // If payload contains ONLY unauthorized settlement clears, reject with 403;
          // if mixed with valid Floor Server active KOT tables (e.g. legacy multi-table upload), strip unauthorized clears.
          if (settlementKeys.length === Object.keys(tables).length) {
            return rbacDeniedResponse(settleTableRbac);
          }
          for (const sk of settlementKeys) delete tables[sk];
        }
      }
    }
    if (expenses !== undefined || dailyReport !== undefined) {
      const reportWriteRbac = verifyEndpointAccess({ authResult: auth, eventOrReq: event, requiredPermission: 'view_reports' });
      if (!reportWriteRbac.allowed) {
        return rbacDeniedResponse(reportWriteRbac);
      }
    }
    if (kots !== undefined) {
      const kotOrderRbac = verifyEndpointAccess({ authResult: auth, eventOrReq: event, requiredPermission: 'take_orders' });
      if (!kotOrderRbac.allowed) {
        if (kotOrderRbac.staffTokenInvalid) {
          return rbacDeniedResponse(kotOrderRbac);
        }
        const kotPrepRbac = verifyEndpointAccess({ authResult: auth, eventOrReq: event, requiredPermission: 'update_prep_status' });
        if (!kotPrepRbac.allowed) {
          return rbacDeniedResponse(kotPrepRbac);
        }
      }
    }
    if (history !== undefined) {
      const settleRbac = verifyEndpointAccess({ authResult: auth, eventOrReq: event, requiredPermission: 'settle_bills' });
      if (!settleRbac.allowed) {
        return rbacDeniedResponse(settleRbac);
      }
    }
    if (khata !== undefined) {
      const khataRbac = verifyEndpointAccess({ authResult: auth, eventOrReq: event, requiredPermission: 'settle_bills' });
      if (!khataRbac.allowed) {
        return rbacDeniedResponse(khataRbac);
      }
    }
    if (stockUpdates !== undefined || stockDeltas !== undefined) {
      const stockRbac = verifyEndpointAccess({ authResult: auth, eventOrReq: event, requiredPermission: 'settle_bills' });
      if (!stockRbac.allowed) {
        return rbacDeniedResponse(stockRbac);
      }
    }

    const settingsRbac = verifyEndpointAccess({ authResult: auth, eventOrReq: event, requiredPermission: 'change_settings' });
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
      return rbacDeniedResponse(settingsRbac);
    }

    const normalizedEmail = settingsRbac.allowed
      ? (ownerEmail || profile?.ownerEmail || profile?.email || headers['x-shop-email'] || headers['X-Shop-Email'] || '').trim().toLowerCase()
      : '';
    const safeProfile = settingsRbac.allowed && profile
      ? { ...profile, ownerEmail: normalizedEmail || profile.ownerEmail }
      : undefined;

    const menuStockRbac = verifyEndpointAccess({ authResult: auth, eventOrReq: event, requiredPermission: 'manage_menu' });
    const voidAndEditRbac = verifyEndpointAccess({ authResult: auth, eventOrReq: event, requiredPermission: 'void_invoice' });
    const supervisorEditRbac = verifyEndpointAccess({ authResult: auth, eventOrReq: event, requiredPermission: 'apply_discount' });
    const allowVoidAndEdit = Boolean(
      (voidAndEditRbac.allowed && !voidAndEditRbac.elevatedVoid) ||
      (supervisorEditRbac.allowed && String(supervisorEditRbac.role || '').trim().toLowerCase() === 'manager')
    );
    const allowVoidOnly = Boolean(voidAndEditRbac.allowed && voidAndEditRbac.elevatedVoid === true);

    const verifiedEditorRole = String(voidAndEditRbac.role || supervisorEditRbac.role || auth.role || '').trim();
    try {
      const result = await syncStoreToFirestoreREST(storeCode, {
        ownerEmail: normalizedEmail || undefined,
        profile: safeProfile,
        allowVoidAndEdit,
        allowVoidOnly,
        verifiedEditorRole,
        staff, replaceStaff, deletedStaffId, deletedStaffIds, tables, menu, deletedMenuIds, deletedMenuNames, menuVersion, categories, history, expenses, customers, khata, kots, dailyReport, stockUpdates, stockDeltas, stockModifiedIds, replaceMenu
      }, { canEditStock: Boolean(menuStockRbac.allowed), canDeleteStockLevels: allowVoidAndEdit, canRestoreStock: allowVoidAndEdit, canSettleBills: Boolean(settleTableRbac.allowed) });
      return jsonResponse(result.success ? 200 : (result.status >= 400 ? result.status : 500), result, extraHeaders);
    } catch (err) {
      return jsonResponse(500, { success: false, error: err.message || 'Sync failed' }, extraHeaders);
    }
  }

  // Route: /sync/staff (POST)
  if (event.httpMethod === 'POST' && (cleanPath === '/sync/staff' || cleanPath.endsWith('/sync/staff'))) {
    const storeCode = sanitizeTenantStoreCode(event, body);
    if (!storeCode) {
      return jsonResponse(400, { success: false, error: 'A valid storeCode is required. Tenant separation enforced.' });
    }
    const token = extractAuthToken(event, body);
    const auth = verifyTenantAuthorization({ token, targetStoreCode: storeCode, allowGracefulMigration: false });
    if (!auth.authorized) {
      return jsonResponse(auth.status || 401, {
        success: false,
        ...(auth.reason ? { reason: auth.reason } : {}),
        error: auth.error
      });
    }
    const rbac = verifyEndpointAccess({ authResult: auth, eventOrReq: event, requiredPermission: 'manage_staff' });
    if (!rbac.allowed) {
      return rbacDeniedResponse(rbac);
    }
    const extraHeaders = {};
  if (auth.refreshedToken) extraHeaders['x-refreshed-token'] = auth.refreshedToken;
  if (auth.refreshedStaffToken) extraHeaders['x-refreshed-staff-token'] = auth.refreshedStaffToken;

    const { staff, replaceStaff, deletedStaffId, deletedStaffIds } = body || {};
    try {
      const result = await syncStoreToFirestoreREST(storeCode, { staff, replaceStaff, deletedStaffId, deletedStaffIds });
      return jsonResponse(result.success ? 200 : (result.status >= 400 ? result.status : 500), result, extraHeaders);
    } catch (err) {
      return jsonResponse(500, { success: false, error: err.message || 'Staff sync failed' }, extraHeaders);
    }
  }

  // Route: /sync/staff/delete (POST)
  if (event.httpMethod === 'POST' && (cleanPath === '/sync/staff/delete' || cleanPath.endsWith('/sync/staff/delete'))) {
    const storeCode = sanitizeTenantStoreCode(event, body);
    if (!storeCode) {
      return jsonResponse(400, { success: false, error: 'A valid storeCode is required. Tenant separation enforced.' });
    }
    const token = extractAuthToken(event, body);
    const auth = verifyTenantAuthorization({ token, targetStoreCode: storeCode, allowGracefulMigration: false });
    if (!auth.authorized) {
      return jsonResponse(auth.status || 401, {
        success: false,
        ...(auth.reason ? { reason: auth.reason } : {}),
        error: auth.error
      });
    }
    const rbac = verifyEndpointAccess({ authResult: auth, eventOrReq: event, requiredPermission: 'manage_staff' });
    if (!rbac.allowed) {
      return rbacDeniedResponse(rbac);
    }
    const extraHeaders = {};
  if (auth.refreshedToken) extraHeaders['x-refreshed-token'] = auth.refreshedToken;
  if (auth.refreshedStaffToken) extraHeaders['x-refreshed-staff-token'] = auth.refreshedStaffToken;

    const { staffId, staff } = body || {};
    try {
      const result = await deleteStaffFromFirestoreREST(storeCode, staffId, staff);
      return jsonResponse(result.success ? 200 : (result.status >= 400 ? result.status : 500), result, extraHeaders);
    } catch (err) {
      return jsonResponse(500, { success: false, error: err.message || 'Staff deletion sync failed' }, extraHeaders);
    }
  }

  // Route: /sync/status & /shop/status (GET)
  if (event.httpMethod === 'GET' && (cleanPath === '/sync/status' || cleanPath === '/shop/status')) {
    const gate = guardNetlifyRoute(event, body, { requiredPermission: 'change_settings' });
    if (!gate.ok) return gate.response;
    try {
      return jsonResponse(200, getShopStatus(), gate.extraHeaders);
    } catch (err) {
      return jsonResponse(500, { success: false, error: err.message }, gate.extraHeaders);
    }
  }

  // -----------------------------------------------------------
  // Route: /subscription/status & /api/subscription/status (Authenticated & Tenant-Scoped)
  // -----------------------------------------------------------
  if (event.httpMethod === 'GET' && cleanPath === '/subscription/status') {
    const gate = guardNetlifyRoute(event, body, { requiredPermission: null });
    if (!gate.ok) return gate.response;

    const q = event.queryStringParameters || {};
    const email = normalizeEmail(q.email || q.shopEmail || headers['x-shop-email'] || headers['X-Shop-Email'] || '');
    const rawShopId = String(q.shopId || q.storeCode || '').trim();
    const isAdminPosPlaceholder = rawShopId.toLowerCase() === 'admin_pos';
    const rawHeaderStore = sanitizeTenantStoreCode(event, body) || gate.auth.storeCode;
    const shopId = (!rawShopId || isAdminPosPlaceholder) ? rawHeaderStore : rawShopId;

    if (email && !isValidEmail(email)) {
      return jsonResponse(400, { success: false, error: 'Invalid email address provided.' }, gate.extraHeaders);
    }
    try {
      const subscription = await getShopSubscription(shopId, email);
      if (!subscription) {
        return jsonResponse(404, { success: false, error: 'Shop not found for the provided identifier.' }, gate.extraHeaders);
      }

      if (!gate.auth.isSuperAdmin) {
        const subStore = String(subscription.shopId || '').trim().toUpperCase();
        const callerStore = String(gate.auth.storeCode || '').trim().toUpperCase();
        const subEmail = normalizeEmail(subscription.shopEmail || '');
        const callerEmail = normalizeEmail(gate.auth.user?.email || '');
        if ((subStore && subStore !== callerStore) || (!subStore && email && subEmail !== callerEmail)) {
          return jsonResponse(403, { success: false, error: 'Cross-tenant subscription access forbidden.' }, gate.extraHeaders);
        }
      }
      return jsonResponse(200, { success: true, subscription }, gate.extraHeaders);
    } catch (err) {
      const status = (err && (err.status === 429 || err.status === 503)) ? err.status : 500;
      return jsonResponse(status, { success: false, temporaryUnavailable: Boolean(err && err.temporaryUnavailable), error: err.message || 'Failed to retrieve subscription status' }, gate.extraHeaders);
    }
  }

  // -----------------------------------------------------------
  // Route: /subscription/manage & /api/subscription/manage
  // -----------------------------------------------------------
  if (event.httpMethod === 'POST' && (cleanPath === '/subscription/manage' || cleanPath.endsWith('/subscription/manage'))) {
    const email = normalizeEmail(body.email || body.shopEmail || headers['x-shop-email'] || headers['X-Shop-Email'] || '');
    const rawShopId = String(body.shopId || body.storeCode || headers['x-shop-id'] || headers['X-Shop-Id'] || '').trim();
    const shopId = rawShopId && !PLACEHOLDER_STORE_CODES.has(rawShopId.toLowerCase()) ? rawShopId : '';

    // Enforce strict authentication and RBAC unconditionally (allowGracefulMigration = false)
    const gate = guardNetlifyRoute(event, body, {
      targetStoreCode: shopId || undefined,
      requiredPermission: 'manage_subscription'
    });
    if (!gate.ok) return gate.response;

    const action = String(body.action || '').trim().toUpperCase();
    const reason = String(body.reason || '').trim();
    const updatedBy = String(body.updatedBy || gate.auth.user?.email || 'admin').trim();

    if (!action || (!email && !shopId)) {
      return jsonResponse(400, {
        success: false,
        error: "Missing required field: action ('ACTIVE', 'PAUSED', 'RESUMED', 'REVOKED') and at least one of shopEmail or shopId."
      });
    }
    if (email && !isValidEmail(email)) {
      return jsonResponse(400, { success: false, error: 'Invalid shopEmail address format.' });
    }

    try {
      const isSuper = Boolean(gate.auth.isAdminSecret || gate.auth.isSuperAdmin);
      const lookupStoreId = isSuper ? shopId : (shopId || gate.auth.storeCode);
      const lookupEmail = (!lookupStoreId || isSuper) ? email : '';
      const currentSub = await getShopSubscription(lookupStoreId, lookupEmail);
      if (!currentSub) {
        return jsonResponse(404, { success: false, error: 'Shop not found for the provided email or shopId.' });
      }

      if (!isSuper) {
        const authStore = String(gate.auth.storeCode || '').trim().toUpperCase();
        const subStore = String(currentSub.shopId || '').trim().toUpperCase();
        if (!authStore || (subStore && authStore !== subStore)) {
          return jsonResponse(403, {
            success: false,
            error: `Cross-tenant access forbidden: store [${authStore || 'NONE'}] cannot manage subscription for [${subStore}].`
          });
        }
        if (!shopId && email && gate.auth.user?.email && normalizeEmail(gate.auth.user.email) !== email) {
          return jsonResponse(403, {
            success: false,
            error: 'Cross-tenant access forbidden: email does not match authenticated account.'
          });
        }
        if (shopId && email && currentSub.shopEmail && normalizeEmail(currentSub.shopEmail) !== email) {
          return jsonResponse(403, {
            success: false,
            error: 'Cross-tenant access forbidden: email does not match target store subscription.'
          });
        }
        if (String(currentSub.status || '').toUpperCase() === 'REVOKED') {
          return jsonResponse(403, {
            success: false,
            error: 'Only platform SuperAdmin can reinstate a revoked subscription.'
          });
        }
      }

      const transitionCheck = validateSubscriptionTransition(currentSub?.status, action);
      if (!transitionCheck.allowed) {
        return jsonResponse(transitionCheck.statusCode || 400, { success: false, error: transitionCheck.error });
      }

      const updatedSub = {
        ...currentSub,
        status: transitionCheck.resultingStatus,
        plan: body.plan || currentSub.plan || 'billnaw Pro',
        statusReason: reason.slice(0, 500),
        updatedAt: new Date().toISOString(),
        updatedBy
      };

      const propagated = await updateShopSubscription(updatedSub.shopId, updatedSub);

      return jsonResponse(200, {
        success: true,
        message: `Subscription status successfully updated to ${updatedSub.status}`,
        previousStatus: currentSub.status,
        status: updatedSub.status,
        action: updatedSub.status,
        subscription: updatedSub,
        propagated
      }, gate.extraHeaders);
    } catch (err) {
      const status = (err && (err.status === 429 || err.status === 503)) ? err.status : 500;
      return jsonResponse(status, { success: false, temporaryUnavailable: Boolean(err && err.temporaryUnavailable), error: err.message || 'Failed to manage subscription' }, gate.extraHeaders);
    }
  }

  // -----------------------------------------------------------
  // Route: /subscription/features
  // -----------------------------------------------------------
  if (event.httpMethod === 'GET' && (cleanPath === '/subscription/features' || cleanPath.endsWith('/subscription/features'))) {
    let resolvedValidUntil = null;
    try {
      const q = event.queryStringParameters || {};
      const storeCode = sanitizeTenantStoreCode(event, body) || '';
      const rawEmail = q.email || q.shopEmail || headers['x-shop-email'] || headers['X-Shop-Email'] || '';
      const cleanEmail = rawEmail ? normalizeEmail(rawEmail) : '';
      const rawTok = extractAuthToken(event, body, { allowBodyToken: false, allowQueryToken: false });
      let lookupStore = storeCode;
      let lookupEmail = cleanEmail;
      if (rawTok) {
        const authCheck = verifyTenantAuthorization({ token: rawTok, targetStoreCode: storeCode || null, allowGracefulMigration: false });
        if (authCheck.authorized) {
          lookupStore = lookupStore || authCheck.storeCode || '';
          lookupEmail = lookupEmail || normalizeEmail(authCheck.user?.email || '');
        }
      }
      if (lookupStore || (lookupEmail && isValidEmail(lookupEmail))) {
        const sub = await getShopSubscription(lookupStore, lookupEmail).catch(() => null);
        if (sub && sub.validUntil) resolvedValidUntil = sub.validUntil;
      }
    } catch (_) {}
    return jsonResponse(200, {
      success: true,
      validUntil: resolvedValidUntil,
      features: {
        maxTerminals: 10,
        unlimitedOrders: true,
        kdsAndKot: true,
        aiMenuScansPerMonth: 15,
        cloudSync: true
      }
    });
  }

  // -----------------------------------------------------------
  // Route: /generate-image (Dish Gourmet Photo / Classifier — Authenticated & Tenant-Scoped)
  // -----------------------------------------------------------
  if (event.httpMethod === 'POST' && cleanPath === '/generate-image') {
    const gate = guardNetlifyRoute(event, body, { requiredPermission: 'manage_menu' });
    if (!gate.ok) return gate.response;

    const clientIp = getClientIp(headers);
    const clientId = normalizeShopId(gate.auth.storeCode);
    const rateLimit = checkFoodImageRateLimit(`genimg_${clientIp}_${clientId}`);
    if (!rateLimit.allowed) {
      return jsonResponse(429, {
        success: false,
        error: rateLimit.message,
        cooldown: rateLimit.cooldown,
        retryAfter: rateLimit.retryAfter
      }, gate.extraHeaders);
    }

    const validation = validateFoodImageGenRequest(body);
    if (!validation.valid) {
      return jsonResponse(400, { success: false, error: validation.error }, gate.extraHeaders);
    }

    const { prompt, itemName, category, variation } = body || {};
    let customKey = null;
    try {
      const info = await getClientQuotaInfo(clientId).catch(() => null);
      if (info && info.hasCustomKey) {
        const fullProfile = await getClientProfileData(clientId).catch(() => null);
        customKey = fullProfile?.customGeminiKey || null;
      }
      const result = await generateMenuItemImage({ prompt, itemName, category, variation, apiKey: customKey });
      return jsonResponse(200, { success: true, ...result }, gate.extraHeaders);
    } catch (err) {
      console.warn('[NETLIFY AI] Generate image error, returning fallback:', err.message);
      return jsonResponse(200, {
        success: true,
        imageUrl: 'https://images.unsplash.com/photo-1546069901-ba9599a7e63c?w=600&auto=format&fit=crop&q=80',
        source: 'curated-culinary',
        variation: 0
      }, gate.extraHeaders);
    }
  }

  // -----------------------------------------------------------
  // Route: /food-images/generate (AI Food Image Generator — Authenticated, Rate-Limited & Tenant-Scoped)
  // -----------------------------------------------------------
  if (event.httpMethod === 'POST' && cleanPath === '/food-images/generate') {
    const gate = guardNetlifyRoute(event, body, { requiredPermission: 'manage_menu' });
    if (!gate.ok) return gate.response;

    const clientIp = getClientIp(headers);
    const clientId = normalizeShopId(gate.auth.storeCode);
    const rateLimit = checkFoodImageRateLimit(`${clientIp}_${clientId}`);
    if (!rateLimit.allowed) {
      return jsonResponse(429, {
        success: false,
        error: rateLimit.message,
        cooldown: rateLimit.cooldown,
        retryAfter: rateLimit.retryAfter
      }, gate.extraHeaders);
    }

    const validation = validateFoodImageGenRequest(body);
    if (!validation.valid) {
      return jsonResponse(400, { success: false, error: validation.error }, gate.extraHeaders);
    }

    const { dishName, cuisine, variation } = validation.data;
    let customKey = null;
    try {
      const info = await getClientQuotaInfo(clientId).catch(() => null);
      if (info && info.hasCustomKey) {
        const fullProfile = await getClientProfileData(clientId).catch(() => null);
        customKey = fullProfile?.customGeminiKey || null;
      }
      const result = await generateMenuItemImage({
        itemName: dishName,
        category: cuisine || 'Main Course',
        variation,
        apiKey: customKey
      });
      return jsonResponse(200, {
        success: true,
        imageUrl: result.imageUrl,
        source: result.source || 'gemini-ai',
        isAiGenerated: true,
        variation: result.variation || 0
      }, gate.extraHeaders);
    } catch (err) {
      return jsonResponse(200, {
        success: true,
        imageUrl: 'https://images.unsplash.com/photo-1546069901-ba9599a7e63c?w=600&auto=format&fit=crop&q=80',
        source: 'authentic-curated',
        isAiGenerated: false
      }, gate.extraHeaders);
    }
  }

  // -----------------------------------------------------------
  // Route: /food-images/save & /food-images/upload (Authenticated, 3MB, Magic Bytes)
  // -----------------------------------------------------------
  if (event.httpMethod === 'POST' && (
    cleanPath === '/food-images/save' || cleanPath.endsWith('/food-images/save') ||
    cleanPath === '/food-images/upload' || cleanPath.endsWith('/food-images/upload')
  )) {
    const isSave = cleanPath === '/food-images/save' || cleanPath.endsWith('/food-images/save');
    const gate = guardNetlifyRoute(event, body, {
      targetStoreCode: sanitizeTenantStoreCode(event, body) || undefined,
      requiredPermission: 'manage_menu'
    });
    if (!gate.ok) return gate.response;

    const { dishId, base64Data, mimeType } = body || {};
    if (isSave && !dishId) {
      return jsonResponse(400, { success: false, error: 'dishId is required' });
    }
    if (!base64Data || typeof base64Data !== 'string') {
      return jsonResponse(400, { success: false, error: 'base64Data is required' });
    }

    const trimmedInput = base64Data.trim();
    const dataUrlMatch = trimmedInput.match(/^data:([^;]+);base64,/i);
    if (dataUrlMatch) {
      const prefixMime = dataUrlMatch[1].trim().toLowerCase();
      if (!['image/jpeg', 'image/jpg', 'image/png', 'image/webp'].includes(prefixMime)) {
        return jsonResponse(400, { success: false, error: 'Invalid file format or header. Allowed types: JPEG, PNG, WebP.' });
      }
    }

    if (mimeType && typeof mimeType === 'string') {
      const cleanMime = mimeType.trim().toLowerCase();
      if (!['image/jpeg', 'image/png', 'image/webp', 'image/jpg'].includes(cleanMime)) {
        return jsonResponse(400, { success: false, error: 'Invalid file format or header. Allowed types: JPEG, PNG, WebP.' });
      }
    }

    const cleanBase64 = trimmedInput.replace(/^data:[^;]+;base64,/i, '').trim();
    if (!cleanBase64) {
      return jsonResponse(400, { success: false, error: 'Uploaded file payload is empty' });
    }

    let buffer;
    try {
      buffer = Buffer.from(cleanBase64, 'base64');
    } catch (e) {
      return jsonResponse(400, { success: false, error: 'Malformed base64 encoding' });
    }

    if (!buffer || buffer.length === 0) {
      return jsonResponse(400, { success: false, error: 'Decoded buffer has 0 bytes' });
    }

    const MAX_UPLOAD_BYTES = 3 * 1024 * 1024;
    if (buffer.length > MAX_UPLOAD_BYTES) {
      return jsonResponse(413, {
        success: false,
        error: `Payload exceeds 3MB limit (actual size: ${(buffer.length / 1024 / 1024).toFixed(2)}MB)`
      });
    }

    const detected = detectImageMagicBytes(buffer);
    if (!detected || !['image/jpeg', 'image/png', 'image/webp'].includes(detected.mime)) {
      return jsonResponse(400, {
        success: false,
        error: 'Invalid file format or header. Allowed types: JPEG, PNG, WebP.'
      });
    }

    const safeDishId = String(dishId || (isSave ? 'dish' : 'upload')).replace(/[^a-zA-Z0-9_-]/g, '_').substring(0, 32) || 'upload';
    const now = Date.now();
    const serverFilename = `${safeDishId}_${now}.${detected.ext}`;
    const dataUrl = `data:${detected.mime};base64,${cleanBase64}`;

    return jsonResponse(200, {
      success: true,
      dishId: safeDishId,
      url: dataUrl,
      image: {
        id: `img_${safeDishId}_${now}`,
        url: dataUrl,
        filename: serverFilename,
        source: isSave ? 'gemini-imagen' : 'upload',
        createdAt: new Date(now).toISOString(),
        approved: true
      },
      message: isSave ? 'Image saved successfully' : 'Image uploaded successfully'
    }, gate.extraHeaders);
  }

  // -----------------------------------------------------------
  // Route: DELETE /food-images/:filename
  // -----------------------------------------------------------
  const foodImageDeleteMatch = cleanPath.match(/\/food-images\/([^/]+)$/);
  if (event.httpMethod === 'DELETE' && foodImageDeleteMatch) {
    const gate = guardNetlifyRoute(event, body, {
      targetStoreCode: sanitizeTenantStoreCode(event, body) || undefined,
      requiredPermission: 'manage_menu'
    });
    if (!gate.ok) return gate.response;

    const rawName = decodeURIComponent(foodImageDeleteMatch[1] || '').replace(/\0/g, '');
    const safeFilename = rawName.split(/[\\/]/).pop();
    if (!safeFilename || safeFilename === '.' || safeFilename === '..' || rawName.includes('..')) {
      return jsonResponse(400, { success: false, error: 'Invalid filename' });
    }
    return jsonResponse(200, { success: true, deletedFilename: safeFilename }, gate.extraHeaders);
  }

  // -----------------------------------------------------------
  // Route: /generate-campaign (AI WhatsApp Marketing Copy — Admin / Owner Settings Only)
  // -----------------------------------------------------------
  if (event.httpMethod === 'POST' && cleanPath === '/generate-campaign') {
    const gate = guardNetlifyRoute(event, body, { requiredPermission: 'change_settings' });
    if (!gate.ok) return gate.response;

    const { theme, discountPercent, minOrder, validTill, storeName, customNotes } = body || {};
    const clientId = normalizeShopId(gate.auth.storeCode);
    let customKey = null;
    try {
      const info = await getClientQuotaInfo(clientId).catch(() => null);
      if (info && info.hasCustomKey) {
        const fullProfile = await getClientProfileData(clientId).catch(() => null);
        customKey = fullProfile?.customGeminiKey || null;
      }
      const campaign = await generateMarketingCampaign({
        theme,
        discountPercent,
        minOrder,
        validTill,
        storeName: storeName || gate.auth.storeCode || 'billnaw',
        customNotes,
        apiKey: customKey
      });
      return jsonResponse(200, {
        success: true,
        text: campaign.text,
        campaignText: campaign.text,
        source: campaign.source || 'gemini-ai'
      }, gate.extraHeaders);
    } catch (err) {
      const sName = storeName || gate.auth.storeCode || 'our cafe';
      const fallbackText = `Hey {customer_name}! ☕ Weekend specials are live at ${sName}!\n\nEnjoy an exclusive ${discountPercent || 15}% OFF on orders above ₹${minOrder || 199}. Show this message at billing!\n\nValid till ${validTill || 'this Sunday'}. See you soon! ✨`;
      return jsonResponse(200, {
        success: true,
        text: fallbackText,
        campaignText: fallbackText,
        source: 'smart-fallback'
      }, gate.extraHeaders);
    }
  }

  // -----------------------------------------------------------
  // Route: /inventory/auto-fill (Intelligent Recipe Auto-Fill — manage_inventory or manage_menu)
  // -----------------------------------------------------------
  if (event.httpMethod === 'GET' && cleanPath === '/inventory/auto-fill') {
    const gate = guardNetlifyRoute(event, body, { allowedPermissions: ['manage_inventory', 'manage_menu'] });
    if (!gate.ok) return gate.response;
    const query = event.queryStringParameters || {};
    const dishName = query.dish_name || query.name || '';
    const category = query.category || '';
    const suggestion = getApproxAutoFill(dishName, category);
    return jsonResponse(200, {
      success: true,
      auto_fill: suggestion
    }, gate.extraHeaders);
  }

  // Fail-closed cloud boundary for all stateful /inventory/* routes (propagates 503 on Firestore outage/conflict)
  let _invExtraHeaders = {};
  const guardNetlifyInventoryRoute = (rbacOptions = {}) => {
    const targetStore = sanitizeTenantStoreCode(event, body) || undefined;
    const gate = guardNetlifyRoute(event, body, { targetStoreCode: targetStore, ...rbacOptions });
    if (!gate.ok) return gate;
    _invExtraHeaders = gate.extraHeaders || {};
    return { ...gate, storeCode: targetStore || gate.auth.storeCode };
  };
  try {
  // -----------------------------------------------------------
  // Route: /inventory/transfers & /inventory/transfers/:id/receive
  // -----------------------------------------------------------
  if (cleanPath === '/inventory/transfers') {
    const gate = guardNetlifyInventoryRoute({ requiredPermission: 'manage_inventory' });
    if (!gate.ok) return gate.response;
    if (event.httpMethod === 'GET') {
      const transfers = await executeTenantInventoryRead(gate.storeCode, (sc) => getTransfers(sc));
      return jsonResponse(200, { success: true, transfers }, gate.extraHeaders);
    }
    if (event.httpMethod === 'POST') {
      const res = await executeTenantInventoryMutation(gate.storeCode, (sc) => createTransfer(body || {}, sc));
      return jsonResponse(res.status, res.data, gate.extraHeaders);
    }
  }

  const transferReceiveMatch = cleanPath.match(/^\/inventory\/transfers\/([^/]+)\/receive$/);
  if (event.httpMethod === 'POST' && transferReceiveMatch) {
    const gate = guardNetlifyInventoryRoute({ requiredPermission: 'manage_inventory' });
    if (!gate.ok) return gate.response;
    const res = await executeTenantInventoryMutation(gate.storeCode, (sc) => receiveTransfer(transferReceiveMatch[1], sc));
    return jsonResponse(res.status, res.data, gate.extraHeaders);
  }

  // -----------------------------------------------------------
  // Route: /inventory/purchase-orders & status update
  // -----------------------------------------------------------
  if (cleanPath === '/inventory/purchase-orders') {
    const gate = guardNetlifyInventoryRoute({ requiredPermission: 'manage_inventory' });
    if (!gate.ok) return gate.response;
    if (event.httpMethod === 'GET') {
      const purchase_orders = await executeTenantInventoryRead(gate.storeCode, (sc) => getPurchaseOrders(sc));
      return jsonResponse(200, { success: true, purchase_orders }, gate.extraHeaders);
    }
    if (event.httpMethod === 'POST') {
      const res = await executeTenantInventoryMutation(gate.storeCode, (sc) => createPurchaseOrder(body || {}, sc));
      return jsonResponse(res.status, res.data, gate.extraHeaders);
    }
  }

  const poStatusMatch = cleanPath.match(/^\/inventory\/purchase-orders\/([^/]+)(?:\/status)?$/);
  if (event.httpMethod === 'POST' && poStatusMatch) {
    const gate = guardNetlifyInventoryRoute({ requiredPermission: 'manage_inventory' });
    if (!gate.ok) return gate.response;
    const res = await executeTenantInventoryMutation(gate.storeCode, (sc) => updatePurchaseOrderStatus(poStatusMatch[1], body?.status, sc));
    return jsonResponse(res.status, res.data, gate.extraHeaders);
  }

  // -----------------------------------------------------------
  // Route: /inventory/costing & /inventory/forecast
  // -----------------------------------------------------------
  if (event.httpMethod === 'GET' && cleanPath === '/inventory/costing') {
    const gate = guardNetlifyInventoryRoute({ requiredPermission: 'manage_inventory' });
    if (!gate.ok) return gate.response;
    const costing = await executeTenantInventoryRead(gate.storeCode, (sc) => calculateDishCosting(sc));
    return jsonResponse(200, { success: true, costing }, gate.extraHeaders);
  }

  if (event.httpMethod === 'GET' && cleanPath === '/inventory/forecast') {
    const gate = guardNetlifyInventoryRoute({ requiredPermission: 'manage_inventory' });
    if (!gate.ok) return gate.response;
    const forecast = await executeTenantInventoryRead(gate.storeCode, (sc) => getPredictiveForecast(sc));
    return jsonResponse(200, { success: true, forecast }, gate.extraHeaders);
  }

  // -----------------------------------------------------------
  // Route: /inventory/wastage
  // -----------------------------------------------------------
  if (cleanPath === '/inventory/wastage') {
    const gate = guardNetlifyInventoryRoute({ requiredPermission: 'manage_inventory' });
    if (!gate.ok) return gate.response;
    if (event.httpMethod === 'GET') {
      const wasteData = await executeTenantInventoryRead(gate.storeCode, (sc) => getWastageHistory(sc));
      return jsonResponse(200, { success: true, ...wasteData }, gate.extraHeaders);
    }
    if (event.httpMethod === 'POST') {
      const res = await executeTenantInventoryMutation(gate.storeCode, (sc) => logWastage(body || {}, sc));
      return jsonResponse(res.status, res.data, gate.extraHeaders);
    }
  }

  // -----------------------------------------------------------
  // Route: /inventory/restock-history & /inventory/restock
  // -----------------------------------------------------------
  if (event.httpMethod === 'GET' && cleanPath === '/inventory/restock-history') {
    const gate = guardNetlifyInventoryRoute({ requiredPermission: 'manage_inventory' });
    if (!gate.ok) return gate.response;
    const expenses = await executeTenantInventoryRead(gate.storeCode, (sc) => getRestockExpenses(sc));
    return jsonResponse(200, { success: true, expenses }, gate.extraHeaders);
  }

  if (event.httpMethod === 'POST' && cleanPath === '/inventory/restock') {
    const gate = guardNetlifyInventoryRoute({ requiredPermission: 'manage_inventory' });
    if (!gate.ok) return gate.response;
    const res = await executeTenantInventoryMutation(gate.storeCode, (sc) => recordRestockExpense(body || {}, sc));
    return jsonResponse(res.status, res.data, gate.extraHeaders);
  }

  const safeDecodePathParam = (raw) => {
    try {
      return decodeURIComponent(raw);
    } catch (_) {
      return null;
    }
  };

  // -----------------------------------------------------------
  // Route: /inventory/snapshot (1-call bundled hydration; strict manage_inventory RBAC + tenant-scoped ETag/304)
  // -----------------------------------------------------------
  if (event.httpMethod === 'GET' && cleanPath === '/inventory/snapshot') {
    const gate = guardNetlifyInventoryRoute({ requiredPermission: 'manage_inventory' });
    if (!gate.ok) return gate.response;
    const rawIfNoneMatch = String(getHeader('if-none-match') || '').trim();
    const etagMatch = rawIfNoneMatch.match(/^(?:W\/)?["']?v-(?:([A-Za-z0-9_-]+)-)?(\d+)["']?$/i);
    const etagTenantOk = !etagMatch || !etagMatch[1] || etagMatch[1].toUpperCase() === String(gate.storeCode || '').toUpperCase();
    const headerVer = (etagMatch && etagTenantOk) ? Number(etagMatch[2]) : 0;
    const sinceParam = event.queryStringParameters?.sinceVersion !== undefined ? Number(event.queryStringParameters.sinceVersion) : 0;
    const sinceVersion = (Number.isFinite(sinceParam) && sinceParam > 0) ? sinceParam : ((Number.isFinite(headerVer) && headerVer > 0) ? headerVer : 0);
    const snapshot = await executeTenantInventoryRead(gate.storeCode, (sc) => getInventorySnapshot(sc, { sinceVersion }));
    const extra = {
      ...(gate.extraHeaders || {}),
      'Cache-Control': 'no-store',
      'Vary': 'Authorization, x-store-code, x-shop-id, x-client-id, x-staff-token',
      ...(snapshot && snapshot.culinary_version > 0 ? { ETag: `"v-${gate.storeCode}-${snapshot.culinary_version}"` } : {})
    };
    if (snapshot && snapshot.not_modified && !event.queryStringParameters?.sinceVersion && headerVer > 0) {
      return { statusCode: 304, headers: { ...CORS_HEADERS, ...extra }, body: '' };
    }
    return jsonResponse(200, snapshot, extra);
  }

  // -----------------------------------------------------------
  // Route: /inventory/raw-materials (and /:id PUT/DELETE)
  // -----------------------------------------------------------
  if (cleanPath === '/inventory/raw-materials') {
    const gate = guardNetlifyInventoryRoute({ requiredPermission: 'manage_inventory' });
    if (!gate.ok) return gate.response;
    if (event.httpMethod === 'GET') {
      const materials = await executeTenantInventoryRead(gate.storeCode, (sc) => getRawMaterials(sc));
      return jsonResponse(200, { success: true, materials }, gate.extraHeaders);
    }
    if (event.httpMethod === 'POST') {
      const res = await executeTenantInventoryMutation(gate.storeCode, (sc) => addRawMaterial(body || {}, sc));
      return jsonResponse(res.status, res.data, gate.extraHeaders);
    }
  }

  const rawMatIdMatch = cleanPath.match(/^\/inventory\/raw-materials\/([^/]+)$/);
  if (rawMatIdMatch && rawMatIdMatch[1] !== 'stock' && rawMatIdMatch[1] !== 'price') {
    const gate = guardNetlifyInventoryRoute({ requiredPermission: 'manage_inventory' });
    if (!gate.ok) return gate.response;
    const targetId = safeDecodePathParam(rawMatIdMatch[1]);
    if (!targetId) return jsonResponse(400, { success: false, error: 'Malformed material ID encoding' }, gate.extraHeaders);
    if (event.httpMethod === 'PUT') {
      const res = await executeTenantInventoryMutation(gate.storeCode, (sc) => updateRawMaterial(targetId, body || {}, sc));
      return jsonResponse(res.status, res.data, gate.extraHeaders);
    }
    if (event.httpMethod === 'DELETE') {
      const force = String(event.queryStringParameters?.force || body?.force || '').toLowerCase() === 'true';
      const res = await executeTenantInventoryMutation(gate.storeCode, (sc) => deleteRawMaterial(targetId, { force }, sc));
      return jsonResponse(res.status, res.data, gate.extraHeaders);
    }
  }

  if (event.httpMethod === 'POST' && cleanPath === '/inventory/raw-materials/stock') {
    const gate = guardNetlifyInventoryRoute({ requiredPermission: 'manage_inventory' });
    if (!gate.ok) return gate.response;
    const res = await executeTenantInventoryMutation(gate.storeCode, (sc) => updateRawMaterialStock(body.materialId || body.id, body.adjustment ?? body.stock, body.isAbsolute, sc));
    return jsonResponse(res.status, res.data, gate.extraHeaders);
  }

  if (event.httpMethod === 'POST' && cleanPath === '/inventory/raw-materials/price') {
    const gate = guardNetlifyInventoryRoute({ requiredPermission: 'manage_inventory' });
    if (!gate.ok) return gate.response;
    const res = await executeTenantInventoryMutation(gate.storeCode, (sc) => updateRawMaterialPrice(body.materialId || body.id, body.newPrice ?? body.price, sc));
    return jsonResponse(res.status, res.data, gate.extraHeaders);
  }

  // -----------------------------------------------------------
  // Route: /inventory/sub-recipes & /inventory/batch-produce
  // -----------------------------------------------------------
  if (cleanPath === '/inventory/sub-recipes') {
    const gate = guardNetlifyInventoryRoute({ requiredPermission: 'manage_inventory' });
    if (!gate.ok) return gate.response;
    if (event.httpMethod === 'GET') {
      const sub_recipes = await executeTenantInventoryRead(gate.storeCode, (sc) => getSubRecipes(sc));
      return jsonResponse(200, { success: true, sub_recipes }, gate.extraHeaders);
    }
    if (event.httpMethod === 'POST') {
      const res = await executeTenantInventoryMutation(gate.storeCode, (sc) => saveSubRecipe(body || {}, sc));
      return jsonResponse(res.status, res.data, gate.extraHeaders);
    }
  }

  const subRecIdMatch = cleanPath.match(/^\/inventory\/sub-recipes\/([^/]+)$/);
  if (subRecIdMatch) {
    const gate = guardNetlifyInventoryRoute({ requiredPermission: 'manage_inventory' });
    if (!gate.ok) return gate.response;
    const targetId = safeDecodePathParam(subRecIdMatch[1]);
    if (!targetId) return jsonResponse(400, { success: false, error: 'Malformed sub-recipe ID encoding' }, gate.extraHeaders);
    if (event.httpMethod === 'PUT') {
      const res = await executeTenantInventoryMutation(gate.storeCode, (sc) => saveSubRecipe({ ...(body || {}), id: targetId }, sc));
      return jsonResponse(res.status, res.data, gate.extraHeaders);
    }
    if (event.httpMethod === 'DELETE') {
      const force = String(event.queryStringParameters?.force || body?.force || '').toLowerCase() === 'true';
      const res = await executeTenantInventoryMutation(gate.storeCode, (sc) => deleteSubRecipe(targetId, { force }, sc));
      return jsonResponse(res.status, res.data, gate.extraHeaders);
    }
  }

  if (event.httpMethod === 'POST' && cleanPath === '/inventory/batch-produce') {
    const gate = guardNetlifyInventoryRoute({ requiredPermission: 'manage_inventory' });
    if (!gate.ok) return gate.response;
    const res = await executeTenantInventoryMutation(gate.storeCode, (sc) => produceMorningBatch(body.subRecipeId || body.id, body.produceQuantity ?? body.quantity, sc));
    return jsonResponse(res.status, res.data, gate.extraHeaders);
  }

  // -----------------------------------------------------------
  // Route: /inventory/recipes & /inventory/save-recipe (manage_inventory or manage_menu)
  // -----------------------------------------------------------
  if (cleanPath === '/inventory/recipes') {
    const gate = guardNetlifyInventoryRoute({ allowedPermissions: ['manage_inventory', 'manage_menu'] });
    if (!gate.ok) return gate.response;
    if (event.httpMethod === 'GET') {
      const recipes = await executeTenantInventoryRead(gate.storeCode, (sc) => getDishRecipes(sc));
      return jsonResponse(200, { success: true, recipes }, gate.extraHeaders);
    }
    if (event.httpMethod === 'POST') {
      const res = await executeTenantInventoryMutation(gate.storeCode, (sc) => saveDishRecipe(body || {}, sc));
      return jsonResponse(res.status, res.data, gate.extraHeaders);
    }
  }

  if (event.httpMethod === 'POST' && cleanPath === '/inventory/save-recipe') {
    const gate = guardNetlifyInventoryRoute({ allowedPermissions: ['manage_inventory', 'manage_menu'] });
    if (!gate.ok) return gate.response;
    const res = await executeTenantInventoryMutation(gate.storeCode, (sc) => saveDishRecipe(body || {}, sc));
    return jsonResponse(res.status, res.data, gate.extraHeaders);
  }

  const recipeIdMatch = cleanPath.match(/^\/inventory\/recipes\/([^/]+)$/);
  if (recipeIdMatch && event.httpMethod === 'DELETE') {
    const gate = guardNetlifyInventoryRoute({ requiredPermission: 'manage_inventory' });
    if (!gate.ok) return gate.response;
    const targetId = safeDecodePathParam(recipeIdMatch[1]);
    if (!targetId) return jsonResponse(400, { success: false, error: 'Malformed recipe ID encoding' }, gate.extraHeaders);
    const res = await executeTenantInventoryMutation(gate.storeCode, (sc) => deleteDishRecipe(targetId, sc));
    return jsonResponse(res.status, res.data, gate.extraHeaders);
  }

  // -----------------------------------------------------------
  // Route: /inventory/pos-deduct, /inventory/alert-threshold, /inventory/audit
  // -----------------------------------------------------------
  if (event.httpMethod === 'POST' && cleanPath === '/inventory/pos-deduct') {
    const gate = guardNetlifyInventoryRoute({ allowedPermissions: ['settle_bills', 'manage_inventory'] });
    if (!gate.ok) return gate.response;
    const res = await executeTenantInventoryMutation(gate.storeCode, (sc) => deductOrderInventory(body?.order || body, sc));
    return jsonResponse(res.status, res.data, gate.extraHeaders);
  }

  if (event.httpMethod === 'POST' && cleanPath === '/inventory/pos-deduct-batch') {
    const gate = guardNetlifyInventoryRoute({ allowedPermissions: ['settle_bills', 'manage_inventory'] });
    if (!gate.ok) return gate.response;
    const res = await executeTenantInventoryMutation(gate.storeCode, (sc) => deductOrdersBatch(body?.orders ?? body, sc));
    return jsonResponse(res.status, res.data, gate.extraHeaders);
  }

  if (event.httpMethod === 'POST' && cleanPath === '/inventory/pos-adjust-delta') {
    const gate = guardNetlifyInventoryRoute({ requiredPermission: 'manage_inventory' });
    if (!gate.ok) return gate.response;
    const res = await executeTenantInventoryMutation(gate.storeCode, (sc) => adjustOrderInventoryDelta(body || {}, sc));
    return jsonResponse(res.status, res.data, gate.extraHeaders);
  }

  if (event.httpMethod === 'POST' && cleanPath === '/inventory/alert-threshold') {
    const gate = guardNetlifyInventoryRoute({ requiredPermission: 'manage_inventory' });
    if (!gate.ok) return gate.response;
    const res = await executeTenantInventoryMutation(gate.storeCode, (sc) => updateAlertThreshold(body.materialId || body.id || body.material_id, body.minThreshold ?? body.threshold ?? body.min_threshold, sc));
    return jsonResponse(res.status, res.data, gate.extraHeaders);
  }

  if (event.httpMethod === 'POST' && cleanPath === '/inventory/audit') {
    const gate = guardNetlifyInventoryRoute({ requiredPermission: 'manage_inventory' });
    if (!gate.ok) return gate.response;
    const entries = Array.isArray(body?.entries) ? body.entries : (Array.isArray(body) ? body : []);
    const res = await executeTenantInventoryMutation(gate.storeCode, (sc) => performStockAudit(entries, sc));
    return jsonResponse(res.status, res.data, gate.extraHeaders);
  }
  } catch (invErr) {
    const errStatus = (invErr && (invErr.status === 503 || invErr.inventoryUnavailable)) ? 503 : 500;
    return jsonResponse(errStatus, {
      success: false,
      error: invErr?.message || 'Inventory error',
      ...(errStatus === 503 ? { temporaryUnavailable: true } : {})
    }, _invExtraHeaders);
  }

  // ===========================================================
  // AUTHENTICATION & OTP SUITE
  // ===========================================================

  // -----------------------------------------------------------
  // Route: /auth/send-otp (Passwordless Login & Signup OTP)
  // -----------------------------------------------------------
  if (event.httpMethod === 'POST' && (cleanPath === '/auth/send-otp' || cleanPath === '/send-otp')) {
    const clientIp = getClientIp(headers);
    const rateCheck = checkRateLimit({
      key: `otp_req_${clientIp}`,
      limit: 10,
      windowSeconds: 600,
      message: 'Too many verification code requests from this device. Please wait 10 minutes.'
    });
    if (!rateCheck.allowed) {
      return jsonResponse(429, { success: false, error: rateCheck.error, retryAfter: rateCheck.retryAfter });
    }

    const email = normalizeEmail(body.email);
    const rawPurpose = typeof body.purpose === 'string' ? body.purpose.trim() : 'login';
    const purpose = ['login', 'signup'].includes(rawPurpose) ? rawPurpose : 'login';

    if (!isValidEmail(email)) {
      return jsonResponse(400, { success: false, error: 'Please enter a valid email address.' });
    }

    const now = Date.now();
    const existing = await retrieveOtpFromFirestore(email) || (!shouldFailClosedOtp() ? memoryOtpStore.get(email) : null);
    if (existing && existing._fetchError) {
      return jsonResponse(503, { success: false, error: 'Verification service temporarily unavailable. Please try again.' });
    }
    if (existing && !existing.consumed && !existing.locked && now < Number(existing.resendAvailableAt || 0)) {
      const retryAfter = Math.ceil((Number(existing.resendAvailableAt) - now) / 1000);
      return jsonResponse(429, {
        success: false,
        error: `Please wait ${retryAfter} seconds before requesting a new code.`,
        retryAfter
      });
    }

    // Generate 6-digit cryptographic numeric OTP + unique generation ID
    const otp = crypto.randomInt(100000, 1000000).toString();
    const otpSalt = crypto.randomBytes(8).toString('hex');
    const otpHash = hashOtpCode(otp, otpSalt);
    const generation = `${now}_${crypto.randomBytes(8).toString('hex')}`;
    const record = {
      email,
      ...(process.env.NODE_ENV === 'test' ? { otp } : {}),
      otpHash,
      otpSalt,
      purpose,
      generation,
      createdAt: now,
      expiresAt: now + (600 * 1000), // 10 minutes
      resendAvailableAt: now + (60 * 1000), // 60 seconds
      attempts: 0,
      maxAttempts: 3,
      consumed: false,
      locked: false,
      updatedAt: now
    };

    // Cache locally & persist in Firestore for serverless multi-instance availability
    memoryOtpStore.set(email, record);
    const persisted = await persistOtpToFirestore(record);
    if (!persisted && shouldFailClosedOtp()) {
      memoryOtpStore.delete(email);
      return jsonResponse(503, {
        success: false,
        error: 'Failed to persist verification code. Please try again.'
      });
    }

    const otpTicket = generateOtpTicket(email, otp, purpose, generation);

    // Send the real email via Nodemailer and AWAIT completion
    try {
      await dispatchEmail(email, otp, purpose);
      console.log(`[NETLIFY API] ✅ Real OTP email delivered to ${email}`);
      return jsonResponse(200, {
        success: true,
        message: `A 6-digit verification code has been dispatched to ${email}.`,
        email,
        otpTicket,
        cooldownSeconds: 60,
        expiresInSeconds: 600,
        realEmailDispatched: true
      });
    } catch (mailErr) {
      memoryOtpStore.delete(email);
      await removeOtpFromFirestore(email).catch(() => {});
      console.error(`[NETLIFY API] ❌ SMTP Email dispatch error for ${email}:`, mailErr);
      return jsonResponse(500, {
        success: false,
        error: `Failed to dispatch verification email to ${email}. Please check your email or use password login.`
      });
    }
  }

  // -----------------------------------------------------------
  // Route: /auth/verify-otp (Validates OTP & Mints Session)
  // -----------------------------------------------------------
  if (event.httpMethod === 'POST' && (cleanPath === '/auth/verify-otp' || cleanPath === '/verify-otp')) {
    const clientIp = getClientIp(headers);
    const rateCheck = checkRateLimit({
      key: `verify_req_${clientIp}`,
      limit: 20,
      windowSeconds: 300,
      message: 'Too many verification attempts from this connection. Please wait 5 minutes.'
    });
    if (!rateCheck.allowed) {
      return jsonResponse(429, { success: false, error: rateCheck.error, retryAfter: rateCheck.retryAfter });
    }

    const email = normalizeEmail(body.email);
    const submittedOtp = (body.otp !== undefined && body.otp !== null) ? String(body.otp).replace(/\s+/g, '').trim() : '';
    const shopName = body.shopName ? String(body.shopName).trim() : '';

    if (!isValidEmail(email)) {
      return jsonResponse(400, { success: false, error: 'Invalid email address.' });
    }
    if (!/^\d{6}$/.test(submittedOtp)) {
      return jsonResponse(400, { success: false, error: 'Please enter a valid 6-digit code.' });
    }

    // Fast-path idempotency window for concurrent / double-submit verifications
    const recentSession = getRecentVerifiedOtpSession(email, submittedOtp);
    if (recentSession) {
      console.log(`[NETLIFY API] 🔄 Concurrent duplicate verify-otp resolved idempotently for ${email}`);
      return jsonResponse(200, stripCredentialsFromStorePayload(recentSession));
    }

    const otpCheck = await verifyAndConsumeNetlifyOtp({
      email,
      submittedOtp,
      allowedPurposes: ['login', 'signup'],
      otpTicket: body.otpTicket || null,
      allowIdempotentReplay: true
    });
    if (!otpCheck.ok) {
      return jsonResponse(otpCheck.status || 400, {
        success: false,
        error: otpCheck.error || 'Verification code has expired or was not requested. Please click Resend Code.',
        ...(otpCheck.attemptsRemaining !== undefined ? { attemptsRemaining: otpCheck.attemptsRemaining } : {})
      });
    }
    if (otpCheck.idempotentPayload) {
      return jsonResponse(200, stripCredentialsFromStorePayload(otpCheck.idempotentPayload));
    }

    // Generate authenticated token & store tenant code safely
    let existingUser = await retrieveAuthUserFromFirestore(email);
    let cleanStoreCode = '';

    const requestedCode = (body.storeCode && typeof body.storeCode === 'string' && /^[A-Za-z0-9_-]{3,64}$/.test(body.storeCode.trim()))
      ? body.storeCode.trim()
      : '';

    if (existingUser?.storeCode && /^[A-Za-z0-9_-]{3,64}$/.test(existingUser.storeCode)) {
      cleanStoreCode = existingUser.storeCode;
    } else {
      // Legacy existing-shop compatibility: before creating a new 12-hex storeCode,
      // discover any existing store (e.g. PRO-CAFESK-0441, SHOP_ABHIJITMODAK, CAFE_*) strictly owned by this exact email.
      let matchedLegacyCode = '';
      if (!requestedCode) {
        let discoveryLookupFailed = false;
        try {
          const discovered = await findExistingStoreByOwnerEmailREST(email);
          if (discovered && discovered.success && discovered.storeCode) {
            matchedLegacyCode = discovered.storeCode;
          } else if (discovered && discovered.lookupFailed) {
            discoveryLookupFailed = true;
          }
        } catch (_) {
          discoveryLookupFailed = true;
        }
        if (!matchedLegacyCode) {
          const legacyCandidates = generateLegacyStoreCodes(shopName || 'Billnaw Cafe', email);
          for (const legacyCode of legacyCandidates) {
            try {
              const legacyShop = await getStoreFromFirestoreREST(legacyCode);
              if (legacyShop && legacyShop.success) {
                const legacyOwner = normalizeEmail(legacyShop?.ownerEmail || legacyShop?.profile?.ownerEmail || '');
                if (legacyOwner && legacyOwner === email) {
                  matchedLegacyCode = legacyCode;
                  break;
                }
              }
            } catch (_) {}
          }
        }
        // Fail closed on transient Firestore query failure so returning legacy shops are never permanently bound to a blank store
        if (!matchedLegacyCode && discoveryLookupFailed && process.env.NODE_ENV !== 'test') {
          return jsonResponse(503, { success: false, error: 'Unable to verify existing shop binding right now. Please try again.' });
        }
      }
      cleanStoreCode = requestedCode || matchedLegacyCode || generateStoreCode(shopName || 'Billnaw Cafe', email);
      // Security guard: ALWAYS verify resolved store does not belong to another owner (fail-closed)
      let candidateShop = null;
      let lookupThrew = false;
      try {
        candidateShop = await getStoreFromFirestoreREST(cleanStoreCode);
      } catch (_) {
        lookupThrew = true;
      }
      const candidateOwner = normalizeEmail(candidateShop?.ownerEmail || candidateShop?.profile?.ownerEmail || candidateShop?.profile?.email || '');
      if (candidateShop && candidateShop.success) {
        const hasContent = Boolean(
          candidateOwner ||
          (candidateShop.profile && Object.keys(candidateShop.profile).length > 0) ||
          (Array.isArray(candidateShop.staff) && candidateShop.staff.length > 0)
        );
        const isOwnedByCaller = !hasContent || (candidateOwner && candidateOwner === email);
        if (!isOwnedByCaller) {
          return jsonResponse(403, { success: false, error: 'Forbidden: storeCode belongs to another owner.' });
        }
      } else {
        const isAllowedTestMiss = process.env.NODE_ENV === 'test' && (lookupThrew || !candidateShop || !candidateShop.status || String(candidateShop.error || '').includes('Firebase configuration missing'));
        if (!(candidateShop && candidateShop.status === 404) && !isAllowedTestMiss) {
          return jsonResponse(503, { success: false, error: 'Unable to verify store ownership right now. Please try again.' });
        }
      }
    }

    // Persist verified user record so returning users remain bound to their storeCode
    if (!existingUser) {
      const newUserRecord = {
        uid: 'usr_' + crypto.createHash('sha256').update(email).digest('hex').slice(0, 10),
        email,
        storeCode: cleanStoreCode,
        shopName: shopName || cleanStoreCode,
        role: 'Owner',
        createdAt: new Date().toISOString()
      };
      await persistAuthUserToFirestore(newUserRecord).catch(() => {});
    }

    const resolvedUid = (existingUser && existingUser.uid)
      ? existingUser.uid
      : ('usr_' + crypto.createHash('sha256').update(email).digest('hex').slice(0, 10));
    const resolvedRole = (existingUser && existingUser.role) ? existingUser.role : 'Owner';
    const isResolvedOwner = ['owner', 'admin', 'superadmin'].includes(String(resolvedRole).trim().toLowerCase());
    const token = createSignedAuthToken({ uid: resolvedUid, email, storeCode: cleanStoreCode, role: resolvedRole });
    const sessionToken = 'billnaw_' + crypto.randomBytes(24).toString('hex');

    let existingShop = null;
    try {
      existingShop = await getStoreFromFirestoreREST(cleanStoreCode);
    } catch(e) {}

    const resolvedShopName = (shopName && shopName.trim() && shopName !== 'My Cafe')
      ? shopName.trim()
      : ((existingShop?.profile?.name && existingShop.profile.name !== 'My Cafe' && existingShop.profile.name !== 'billnaw')
          ? existingShop.profile.name
          : ((existingShop?.name && existingShop.name !== 'My Cafe') ? existingShop.name : (shopName || cleanStoreCode)));

    const firebaseCustomTok = createCustomAuthToken({ uid: resolvedUid, email, storeCode: cleanStoreCode, role: resolvedRole });
    const successPayload = {
      success: true,
      token,
      sessionToken,
      customToken: firebaseCustomTok,
      storeCode: cleanStoreCode,
      isOwner: isResolvedOwner,
      user: {
        uid: resolvedUid,
        email,
        role: resolvedRole,
        isOwner: isResolvedOwner
      },
      shop: stripCredentialsFromStorePayload(existingShop ? {
        storeCode: cleanStoreCode,
        name: resolvedShopName,
        profile: existingShop.profile,
        staff: existingShop.staff,
        tables: existingShop.tables,
        menu: existingShop.menu,
        menuVersion: Number(existingShop.menuVersion || 0),
        deletedMenuIds: Array.isArray(existingShop.deletedMenuIds) ? existingShop.deletedMenuIds : [],
        deletedMenuNames: Array.isArray(existingShop.deletedMenuNames) ? existingShop.deletedMenuNames : [],
        categories: existingShop.categories
      } : {
        name: resolvedShopName,
        storeCode: cleanStoreCode
      }),
      message: 'Email verified successfully!'
    };

    storeRecentVerifiedOtpSession(email, submittedOtp, successPayload);
    return jsonResponse(200, successPayload);
  }

  // -----------------------------------------------------------
  // Route: /auth/admin-forgot-pin/send-otp
  // -----------------------------------------------------------
  if (event.httpMethod === 'POST' && (cleanPath === '/auth/admin-forgot-pin/send-otp' || cleanPath.endsWith('/admin-forgot-pin/send-otp'))) {
    const clientIp = getClientIp(headers);
    const rateCheck = checkRateLimit({
      key: `pin_otp_req_${clientIp}`,
      limit: 10,
      windowSeconds: 600,
      message: 'Too many PIN reset code requests from this device. Please wait 10 minutes.'
    });
    if (!rateCheck.allowed) {
      return jsonResponse(429, { success: false, error: rateCheck.error, retryAfter: rateCheck.retryAfter });
    }

    const email = normalizeEmail(body.email);
    if (!isValidEmail(email)) {
      return jsonResponse(400, { success: false, error: 'Invalid store owner email.' });
    }

    const now = Date.now();
    const existing = await retrieveOtpFromFirestore(email) || (!shouldFailClosedOtp() ? memoryOtpStore.get(email) : null);
    if (existing && existing._fetchError) {
      return jsonResponse(503, { success: false, error: 'Verification service temporarily unavailable. Please try again.' });
    }
    if (existing && !existing.consumed && !existing.locked && now < Number(existing.resendAvailableAt || 0)) {
      const retryAfter = Math.ceil((Number(existing.resendAvailableAt) - now) / 1000);
      return jsonResponse(429, {
        success: false,
        error: `Please wait ${retryAfter} seconds before requesting a new code.`,
        retryAfter
      });
    }

    const otp = crypto.randomInt(100000, 1000000).toString();
    const otpSalt = crypto.randomBytes(8).toString('hex');
    const otpHash = hashOtpCode(otp, otpSalt);
    const generation = `${now}_${crypto.randomBytes(8).toString('hex')}`;
    const otpTicket = generateOtpTicket(email, otp, 'admin-pin-reset', generation);
    const record = {
      email,
      ...(process.env.NODE_ENV === 'test' ? { otp } : {}),
      otpHash,
      otpSalt,
      purpose: 'admin-pin-reset',
      generation,
      createdAt: now,
      expiresAt: now + (600 * 1000),
      resendAvailableAt: now + (60 * 1000),
      attempts: 0,
      maxAttempts: 3,
      consumed: false,
      locked: false,
      updatedAt: now
    };

    memoryOtpStore.set(email, record);
    const persisted = await persistOtpToFirestore(record);
    if (!persisted && shouldFailClosedOtp()) {
      memoryOtpStore.delete(email);
      return jsonResponse(503, {
        success: false,
        error: 'Failed to persist PIN reset verification code. Please try again.'
      });
    }

    try {
      await dispatchEmail(email, otp, 'admin-pin-reset');
      return jsonResponse(200, {
        success: true,
        message: `Admin PIN reset code sent to ${email}`,
        email,
        otpTicket,
        cooldownSeconds: 60,
        expiresInSeconds: 600
      });
    } catch (err) {
      memoryOtpStore.delete(email);
      await removeOtpFromFirestore(email).catch(() => {});
      console.error(`[NETLIFY API] ❌ PIN reset email error for ${email}:`, err);
      return jsonResponse(500, {
        success: false,
        error: `Could not send PIN reset email to ${email}. Please check your email or contact support.`
      });
    }
  }

  // -----------------------------------------------------------
  // Route: /auth/admin-forgot-pin/reset
  // -----------------------------------------------------------
  if (event.httpMethod === 'POST' && (cleanPath === '/auth/admin-forgot-pin/reset' || cleanPath.endsWith('/admin-forgot-pin/reset'))) {
    const clientIp = getClientIp(headers);
    const rateCheck = checkRateLimit({
      key: `pin_reset_${clientIp}`,
      limit: 15,
      windowSeconds: 300,
      message: 'Too many PIN reset attempts. Please wait 5 minutes.'
    });
    if (!rateCheck.allowed) {
      return jsonResponse(429, { success: false, error: rateCheck.error, retryAfter: rateCheck.retryAfter });
    }

    const email = normalizeEmail(body.email);
    const submittedOtp = cleanOtpInput(body.otp);
    const newPin = String(body.newPin || '').trim();
    const requestedStoreCode = sanitizeTenantStoreCode(event, body) || '';
    const staffId = body.staffId !== undefined ? body.staffId : null;
    const staffName = body.staffName || null;
    const requestedRole = body.role || null;

    if (!isValidEmail(email)) {
      return jsonResponse(400, { success: false, error: 'Invalid store owner email.' });
    }
    if (!/^\d{6}$/.test(submittedOtp)) {
      return jsonResponse(400, { success: false, error: 'Invalid or expired reset code.' });
    }
    if (!/^\d{4}$/.test(newPin)) {
      return jsonResponse(400, { success: false, error: 'PIN must be exactly 4 numeric digits.' });
    }
    if (isTrivialPinServer(newPin)) {
      return jsonResponse(400, {
        success: false,
        error: 'Please choose a non-trivial PIN (cannot be repetitive like 0000, 1111 or sequential like 1234, 4321).'
      });
    }

    let existingShop = null;
    let existingOwnerEmail = '';
    if (requestedStoreCode) {
      try {
        existingShop = await getStoreFromFirestoreREST(requestedStoreCode);
        if (existingShop && existingShop.success) {
          existingOwnerEmail = normalizeEmail(
            existingShop.ownerEmail ||
            existingShop.profile?.ownerEmail ||
            existingShop.profile?.email ||
            ''
          );
          const hasStoreContent = Boolean(
            existingOwnerEmail ||
            (existingShop.profile && Object.keys(existingShop.profile).length > 0) ||
            (Array.isArray(existingShop.staff) && existingShop.staff.length > 0)
          );
          if ((hasStoreContent && !existingOwnerEmail) || (existingOwnerEmail && existingOwnerEmail !== email)) {
            return jsonResponse(403, {
              success: false,
              error: 'Forbidden: email does not match store owner.'
            });
          }
        } else {
          const isAllowedTestMiss = process.env.NODE_ENV === 'test' && (!existingShop || !existingShop.status || String(existingShop.error || '').includes('Firebase configuration missing'));
          if (!(existingShop && existingShop.status === 404) && !isAllowedTestMiss) {
            return jsonResponse(503, {
              success: false,
              error: 'Unable to verify store ownership right now. Please try again.'
            });
          }
        }
      } catch (lookupErr) {
        console.warn('[NETLIFY PIN RESET] Store lookup warning:', lookupErr.message);
        if (process.env.NODE_ENV !== 'test') {
          return jsonResponse(503, {
            success: false,
            error: 'Unable to verify store ownership right now. Please try again.'
          });
        }
      }
    }

    const otpCheck = await verifyAndConsumeNetlifyOtp({
      email,
      submittedOtp,
      allowedPurposes: ['admin-pin-reset'],
      otpTicket: body.otpTicket || null,
      allowIdempotentReplay: false
    });
    if (!otpCheck.ok) {
      return jsonResponse(otpCheck.status || 400, {
        success: false,
        error: otpCheck.error || 'Invalid or expired reset code.',
        ...(otpCheck.attemptsRemaining !== undefined ? { attemptsRemaining: otpCheck.attemptsRemaining } : {})
      });
    }

    const pinSalt = crypto.randomBytes(16).toString('hex');
    const saltedPinHash = crypto.createHash('sha256').update(`${newPin}:${pinSalt}:billnaw_pin_v2`).digest('hex');
    const pinHash = hashStringServer(newPin);
    const resolvedRole = requestedRole || 'Admin';
    const stationProfile = resolvedRole === 'Kitchen Chef' ? 'KDS'
      : (resolvedRole === 'Floor Server' ? 'WAITER_MOBILE'
        : (resolvedRole === 'Admin' ? 'ADMIN_MASTER' : 'BILLING_COUNTER'));

    let resolvedStaffId = staffId || (resolvedRole === 'Admin' ? 1 : Date.now());
    let resolvedStaffName = staffName || (resolvedRole === 'Admin' ? 'Store Owner' : resolvedRole);
    let finalRole = resolvedRole;

    if (requestedStoreCode) {
      try {
        const shopProfile = (existingShop && existingShop.success && existingShop.profile && typeof existingShop.profile === 'object')
          ? { ...existingShop.profile }
          : {};
        if (existingOwnerEmail) {
          shopProfile.ownerEmail = existingOwnerEmail;
        }
        const shopStaff = (existingShop && existingShop.success && Array.isArray(existingShop.staff))
          ? existingShop.staff.map(s => ({ ...s }))
          : [];

        let targetStaff = null;
        if (staffId !== null && staffId !== undefined && String(staffId).trim() !== '') {
          targetStaff = shopStaff.find(s => String(s.id || s.staffId) === String(staffId));
        }
        if (!targetStaff && requestedRole) {
          targetStaff = shopStaff.find(s => s.role === requestedRole && (!staffName || s.name === staffName));
        }
        if (!targetStaff && !staffId && (!requestedRole || requestedRole === 'Admin')) {
          targetStaff = shopStaff.find(s => s.role === 'Admin');
        }

        if (targetStaff) {
          finalRole = targetStaff.role || resolvedRole;
          resolvedStaffId = targetStaff.id || resolvedStaffId;
          resolvedStaffName = targetStaff.name || resolvedStaffName;
          delete targetStaff.pin;
          delete targetStaff.initialOtp;
          delete targetStaff.otp;
          targetStaff.otpHash = null;
          targetStaff.pin_hash = saltedPinHash;
          targetStaff.pin_salt = pinSalt;
          targetStaff.pinSalt = pinSalt;
          targetStaff.pinHash = saltedPinHash;
          targetStaff.mustChangePin = false;
          targetStaff.otpConsumed = true;
          targetStaff.updatedAt = new Date().toISOString();
        } else {
          shopStaff.push({
            id: resolvedStaffId,
            name: resolvedStaffName,
            role: finalRole,
            stationProfile,
            status: 'Active',
            pin_hash: saltedPinHash,
            pin_salt: pinSalt,
            pinSalt,
            pinHash: saltedPinHash,
            mustChangePin: false,
            otpConsumed: true,
            updatedAt: new Date().toISOString()
          });
        }

        if (finalRole === 'Admin') {
          shopProfile.adminPinHash = pinHash;
          shopProfile.adminPinSalt = pinSalt;
          shopProfile.adminSaltedPinHash = saltedPinHash;
          shopProfile.hasCustomAdminPin = true;
        }

        await syncStoreToFirestoreREST(requestedStoreCode, {
          ownerEmail: existingOwnerEmail || email,
          profile: shopProfile,
          staff: shopStaff
        }).catch(() => null);
      } catch (syncErr) {
        console.warn('[NETLIFY PIN RESET] Store sync warning:', syncErr.message);
      }
    }

    return jsonResponse(200, {
      success: true,
      message: `${resolvedStaffName} (${finalRole}) PIN reset successfully!`,
      hasPin: true,
      ...(finalRole === 'Admin' || finalRole === 'Owner' ? { hasCustomAdminPin: true } : {}),
      staffId: resolvedStaffId,
      staffName: resolvedStaffName,
      role: finalRole,
      stationProfile,
      storeCode: requestedStoreCode
    });
  }

  // -----------------------------------------------------------
  // Route: /auth/forgot-password/send-otp
  // -----------------------------------------------------------
  if (event.httpMethod === 'POST' && (cleanPath === '/auth/forgot-password/send-otp' || cleanPath.endsWith('/forgot-password/send-otp'))) {
    const clientIp = getClientIp(headers);
    const rateCheck = checkRateLimit({
      key: `pw_otp_req_${clientIp}`,
      limit: 10,
      windowSeconds: 600,
      message: 'Too many password reset requests from this device. Please wait 10 minutes.'
    });
    if (!rateCheck.allowed) {
      return jsonResponse(429, { success: false, error: rateCheck.error, retryAfter: rateCheck.retryAfter });
    }

    const email = normalizeEmail(body.email);
    if (!isValidEmail(email)) {
      return jsonResponse(400, { success: false, error: 'Please enter a valid email address.' });
    }

    const now = Date.now();
    const existing = await retrieveOtpFromFirestore(email) || (!shouldFailClosedOtp() ? memoryOtpStore.get(email) : null);
    if (existing && existing._fetchError) {
      return jsonResponse(503, { success: false, error: 'Verification service temporarily unavailable. Please try again.' });
    }
    if (existing && !existing.consumed && !existing.locked && now < Number(existing.resendAvailableAt || 0)) {
      const retryAfter = Math.ceil((Number(existing.resendAvailableAt) - now) / 1000);
      return jsonResponse(429, {
        success: false,
        error: `Please wait ${retryAfter} seconds before requesting a new code.`,
        retryAfter
      });
    }

    const otp = crypto.randomInt(100000, 1000000).toString();
    const otpSalt = crypto.randomBytes(8).toString('hex');
    const otpHash = hashOtpCode(otp, otpSalt);
    const generation = `${now}_${crypto.randomBytes(8).toString('hex')}`;
    const otpTicket = generateOtpTicket(email, otp, 'password-reset', generation);
    const record = {
      email,
      ...(process.env.NODE_ENV === 'test' ? { otp } : {}),
      otpHash,
      otpSalt,
      purpose: 'password-reset',
      generation,
      createdAt: now,
      expiresAt: now + (600 * 1000),
      resendAvailableAt: now + (60 * 1000),
      attempts: 0,
      maxAttempts: 3,
      consumed: false,
      locked: false,
      updatedAt: now
    };

    memoryOtpStore.set(email, record);
    const persisted = await persistOtpToFirestore(record);
    if (!persisted && shouldFailClosedOtp()) {
      memoryOtpStore.delete(email);
      return jsonResponse(503, {
        success: false,
        error: 'Failed to persist password reset verification code. Please try again.'
      });
    }

    try {
      await dispatchEmail(email, otp, 'password-reset');
      return jsonResponse(200, {
        success: true,
        message: `Password reset code sent to ${email}`,
        email,
        otpTicket,
        cooldownSeconds: 60
      });
    } catch (err) {
      memoryOtpStore.delete(email);
      await removeOtpFromFirestore(email).catch(() => {});
      console.error(`[NETLIFY API] ❌ Password reset email error for ${email}:`, err);
      return jsonResponse(500, {
        success: false,
        error: `Could not send password reset email to ${email}. Please check your email or sign in with Email + OTP.`
      });
    }
  }

  // -----------------------------------------------------------
  // Route: /auth/forgot-password/reset
  // -----------------------------------------------------------
  if (event.httpMethod === 'POST' && (cleanPath === '/auth/forgot-password/reset' || cleanPath.endsWith('/forgot-password/reset'))) {
    const clientIp = getClientIp(headers);
    const rateCheck = checkRateLimit({
      key: `pw_reset_${clientIp}`,
      limit: 15,
      windowSeconds: 300,
      message: 'Too many password reset attempts. Please wait 5 minutes.'
    });
    if (!rateCheck.allowed) {
      return jsonResponse(429, { success: false, error: rateCheck.error, retryAfter: rateCheck.retryAfter });
    }

    const email = normalizeEmail(body.email);
    const submittedOtp = cleanOtpInput(body.otp);
    const newPassword = String(body.newPassword || '');

    if (!isValidEmail(email)) {
      return jsonResponse(400, { success: false, error: 'Invalid email address.' });
    }
    if (!/^\d{6}$/.test(submittedOtp)) {
      return jsonResponse(400, { success: false, error: 'Please enter the 6-digit reset code.' });
    }
    if (!newPassword || newPassword.length < 6) {
      return jsonResponse(400, { success: false, error: 'Password must be at least 6 characters.' });
    }

    const otpCheck = await verifyAndConsumeNetlifyOtp({
      email,
      submittedOtp,
      allowedPurposes: ['password-reset'],
      otpTicket: body.otpTicket || null,
      allowIdempotentReplay: false
    });
    if (!otpCheck.ok) {
      return jsonResponse(otpCheck.status || 400, {
        success: false,
        error: otpCheck.error || 'Invalid or expired reset code.',
        ...(otpCheck.attemptsRemaining !== undefined ? { attemptsRemaining: otpCheck.attemptsRemaining } : {})
      });
    }

    const salt = crypto.randomBytes(16).toString('hex');
    const passwordHash = await hashPasswordAsync(newPassword, salt);
    let existingUser = await retrieveAuthUserFromFirestore(email);
    const uid = existingUser?.uid || ('usr_' + crypto.createHash('sha256').update(email).digest('hex').slice(0, 10));
    const storeCode = existingUser?.storeCode || generateStoreCode(existingUser?.shopName || 'Billnaw Cafe', email);
    const updatedUser = {
      ...(existingUser || {}),
      uid,
      email,
      firstName: existingUser?.firstName || '',
      lastName: existingUser?.lastName || '',
      shopName: existingUser?.shopName || 'Billnaw Cafe',
      phone: existingUser?.phone || '',
      storeCode,
      passwordHash,
      salt,
      role: existingUser?.role || 'Owner',
      createdAt: existingUser?.createdAt || new Date().toISOString()
    };

    setAuthUserRecord(updatedUser);
    await persistAuthUserToFirestore(updatedUser);

    return jsonResponse(200, {
      success: true,
      message: 'Password updated successfully! You can now sign in.',
      email,
      storeCode
    });
  }

  // -----------------------------------------------------------
  // Route: /auth/staff-token (P1 Signed Staff PIN Session Token)
  // -----------------------------------------------------------
  if (event.httpMethod === 'POST' && (cleanPath === '/auth/staff-token' || cleanPath.endsWith('/auth/staff-token'))) {
    const requestedStore = sanitizeTenantStoreCode(event, body) || undefined;
    const gate = guardNetlifyRoute(event, body, {
      targetStoreCode: requestedStore,
      requiredPermission: null,
      allowBodyToken: false,
      allowQueryToken: false,
      ignoreStaffToken: true
    });
    if (!gate.ok) return gate.response;
    const auth = gate.auth;
    const storeCode = auth.storeCode || requestedStore;
    const clientIp = getClientIp(headers);
    const rateCheck = checkRateLimit({
      key: `staff_pin_token_${clientIp}_${storeCode}`,
      limit: 20,
      windowSeconds: 300,
      message: 'Too many staff PIN verification attempts. Please wait 5 minutes.'
    });
    if (!rateCheck.allowed) {
      return jsonResponse(429, { success: false, error: rateCheck.error, retryAfter: rateCheck.retryAfter });
    }
    const storeRateCheck = checkRateLimit({
      key: `staff_pin_store_${storeCode}`,
      limit: 30,
      windowSeconds: 300,
      message: 'Too many staff PIN verification attempts for this store. Please wait 5 minutes.'
    });
    if (!storeRateCheck.allowed) {
      return jsonResponse(429, { success: false, error: storeRateCheck.error, retryAfter: storeRateCheck.retryAfter });
    }

    const { pin, staffId, elevateMenu, elevateVoid } = body || {};
    // Auth Security Guard (CRITICAL-1): ALWAYS verify staff PIN & Active/Revoked status against authoritative Firestore;
    // use lightweight masked auth-state read (staff/profile only) so PIN verification completes fast on slow networks.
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

    const callerStaffToken = String(getHeader('x-staff-token') || '').trim();
    const issued = issueStaffSessionTokenForStore({
      authResult: auth,
      storeState,
      pin,
      staffId,
      elevateMenu: Boolean(elevateMenu),
      elevateVoid: Boolean(elevateVoid),
      callerStaffToken
    });
    const extraHeaders = {};
  if (auth.refreshedToken) extraHeaders['x-refreshed-token'] = auth.refreshedToken;
  if (auth.refreshedStaffToken) extraHeaders['x-refreshed-staff-token'] = auth.refreshedStaffToken;
    if (!issued.ok) {
      if (issued.staffTokenInvalid) {
        extraHeaders['x-staff-token-invalid'] = '1';
      }
      return jsonResponse(issued.status || 401, {
        success: false,
        ...(issued.staffTokenInvalid ? { staffTokenInvalid: true } : {}),
        ...(issued.adminPinSetupRequired ? { adminPinSetupRequired: true } : {}),
        error: issued.error
      }, extraHeaders);
    }
    if (issued.requiresFirstLoginPinChange === true) {
      return jsonResponse(200, {
        success: true,
        requiresFirstLoginPinChange: true,
        staffToken: null,
        staff: issued.staff,
        expiresIn: null
      }, extraHeaders);
    }
    return jsonResponse(200, {
      success: true,
      staffToken: issued.staffToken,
      staff: issued.staff,
      expiresIn: issued.expiresIn,
      elevatedMenu: Boolean(issued.elevatedMenu),
      elevatedVoid: Boolean(issued.elevatedVoid),
      ...(issued.approvedBy ? { approvedBy: issued.approvedBy } : {})
    }, extraHeaders);
  }

  // -----------------------------------------------------------
  // Route: /auth/staff-first-login-pin (First-Login OTP -> Personal 4-Digit PIN + Signed Staff Token)
  // -----------------------------------------------------------
  if (event.httpMethod === 'POST' && (cleanPath === '/auth/staff-first-login-pin' || cleanPath.endsWith('/auth/staff-first-login-pin'))) {
    const requestedStore = sanitizeTenantStoreCode(event, body) || undefined;
    const gate = guardNetlifyRoute(event, body, {
      targetStoreCode: requestedStore,
      requiredPermission: null,
      allowBodyToken: false,
      allowQueryToken: false,
      ignoreStaffToken: true
    });
    if (!gate.ok) return gate.response;
    const auth = gate.auth;
    const storeCode = auth.storeCode || requestedStore;
    const clientIp = getClientIp(headers);
    const rateCheck = checkRateLimit({
      key: `staff_first_pin_${clientIp}_${storeCode}`,
      limit: 15,
      windowSeconds: 300,
      message: 'Too many first-login PIN attempts. Please wait 5 minutes.'
    });
    if (!rateCheck.allowed) {
      return jsonResponse(429, { success: false, error: rateCheck.error, retryAfter: rateCheck.retryAfter });
    }
    const storeRateCheck = checkRateLimit({
      key: `staff_first_pin_store_${storeCode}`,
      limit: 25,
      windowSeconds: 300,
      message: 'Too many first-login PIN attempts for this store. Please wait 5 minutes.'
    });
    if (!storeRateCheck.allowed) {
      return jsonResponse(429, { success: false, error: storeRateCheck.error, retryAfter: storeRateCheck.retryAfter });
    }

    const { staffId, currentOtp, newPin } = body || {};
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
    const extraHeaders = {};
    if (auth.refreshedToken) extraHeaders['x-refreshed-token'] = auth.refreshedToken;
    if (!result.ok) {
      if (result.failedAttemptStaffList) {
        await syncStoreToFirestoreREST(storeCode, { staff: result.failedAttemptStaffList }).catch(() => null);
      }
      return jsonResponse(result.status || 400, { success: false, error: result.error }, extraHeaders);
    }

    const syncPayload = { staff: result.updatedStaffList };
    if (result.updatedProfile) syncPayload.profile = result.updatedProfile;
    const syncRes = await syncStoreToFirestoreREST(storeCode, syncPayload).catch(() => ({ success: false }));
    if (!syncRes || !syncRes.success || syncRes.quotaFallback === true) {
      return jsonResponse(503, { success: false, error: 'Unable to persist new staff PIN right now. Please try again.' }, extraHeaders);
    }

    return jsonResponse(200, {
      success: true,
      staffToken: result.staffToken,
      staff: result.staff,
      expiresIn: result.expiresIn
    }, extraHeaders);
  }

  // -----------------------------------------------------------
  // Route: /auth/validate-device & /auth/validate-device-and-login
  // -----------------------------------------------------------
  if (event.httpMethod === 'POST' && (cleanPath === '/auth/validate-device' || cleanPath === '/auth/validate-device-and-login')) {
    const clientIp = getClientIp(headers);
    const rateCheck = checkRateLimit({
      key: `validate_device_${clientIp}`,
      limit: 30,
      windowSeconds: 300,
      message: 'Too many device validation requests. Please wait 5 minutes.'
    });
    if (!rateCheck.allowed) {
      return jsonResponse(429, { success: false, error: rateCheck.error, retryAfter: rateCheck.retryAfter });
    }
    try {
      const { email, deviceId } = body || {};
      const db = getDbClient();
      const result = await executeValidateDeviceAndLogin({
        db,
        email,
        deviceId,
        metadata: {
          platform: headers['sec-ch-ua-platform'] || headers['user-agent'] || 'desktop',
          ip: clientIp,
          userAgent: headers['user-agent'] || 'netlify'
        }
      });
      return jsonResponse(200, result);
    } catch (err) {
      const status = err.httpErrorCode || (err.code === 'permission-denied' ? 403 : (err.code === 'invalid-argument' ? 400 : 500));
      return jsonResponse(status, {
        success: false,
        code: err.code || 'internal',
        error: err.message || 'Device validation failed',
        details: err.details
      });
    }
  }

  // -----------------------------------------------------------
  // Route: /auth/login & /auth/login-password (PBKDF2 + Firestore Fallback)
  // -----------------------------------------------------------
  if (event.httpMethod === 'POST' && (cleanPath === '/auth/login' || cleanPath === '/auth/login-password')) {
    const clientIp = getClientIp(headers);
    const rateCheck = checkRateLimit({
      key: `login_req_${clientIp}`,
      limit: 15,
      windowSeconds: 300,
      message: 'Too many login attempts. Please wait 5 minutes.'
    });
    if (!rateCheck.allowed) {
      return jsonResponse(429, { success: false, error: rateCheck.error, retryAfter: rateCheck.retryAfter });
    }

    const email = normalizeEmail(body.email);
    const password = String(body.password || '');
    if (!email || !password) {
      return jsonResponse(400, { success: false, error: 'Email and password are required.' });
    }
    if (!isValidEmail(email)) {
      return jsonResponse(400, { success: false, error: 'Invalid email address.' });
    }

    // 1. Check in-memory auth-service userStore (includes demo@billnawcafe.com and warm-container signups)
    const localAuth = loginWithPassword({ email, password });
    let verifiedUser = null;
    let storeCode = '';
    let sessionToken = '';
    let localShop = null;

    if (localAuth.status === 200 && localAuth.data?.success) {
      verifiedUser = localAuth.data.user;
      storeCode = localAuth.data.storeCode;
      sessionToken = localAuth.data.sessionToken;
      localShop = localAuth.data.shop;
    } else {
      // 2. Serverless cold-start fallback via Firestore clients/_auth/users/{email}
      const cloudUser = await retrieveAuthUserFromFirestore(email);
      if (!cloudUser || !cloudUser.passwordHash || !cloudUser.salt) {
        return jsonResponse(401, { success: false, error: 'Invalid credentials' });
      }
      const computedHash = await hashPasswordAsync(password, cloudUser.salt);
      const computedBuf = Buffer.from(computedHash, 'hex');
      const storedBuf = Buffer.from(cloudUser.passwordHash, 'hex');
      if (computedBuf.length !== storedBuf.length || !crypto.timingSafeEqual(computedBuf, storedBuf)) {
        return jsonResponse(401, { success: false, error: 'Invalid credentials' });
      }
      setAuthUserRecord(cloudUser);
      verifiedUser = {
        uid: cloudUser.uid,
        email: cloudUser.email,
        firstName: cloudUser.firstName,
        lastName: cloudUser.lastName,
        shopName: cloudUser.shopName,
        storeCode: cloudUser.storeCode,
        role: cloudUser.role || 'Owner'
      };
      storeCode = cloudUser.storeCode || generateStoreCode(cloudUser.shopName, email);
      sessionToken = 'billnaw_' + crypto.randomBytes(24).toString('hex');
    }

    const resolvedRole = verifiedUser.role || 'Owner';
    const token = createSignedAuthToken({
      uid: verifiedUser.uid,
      email: verifiedUser.email,
      storeCode,
      role: resolvedRole
    });

    let existingShop = null;
    try {
      existingShop = await getStoreFromFirestoreREST(storeCode);
    } catch (e) {}

    const shopPayload = (existingShop && existingShop.success)
      ? {
          storeCode,
          name: (existingShop.profile?.name && existingShop.profile.name !== 'My Cafe' && existingShop.profile.name !== 'billnaw')
            ? existingShop.profile.name
            : (existingShop.name && existingShop.name !== 'My Cafe' ? existingShop.name : (verifiedUser.shopName || storeCode)),
          profile: existingShop.profile,
          staff: existingShop.staff,
          tables: existingShop.tables,
          menu: existingShop.menu,
          menuVersion: Number(existingShop.menuVersion || 0),
          deletedMenuIds: Array.isArray(existingShop.deletedMenuIds) ? existingShop.deletedMenuIds : [],
          deletedMenuNames: Array.isArray(existingShop.deletedMenuNames) ? existingShop.deletedMenuNames : [],
          categories: existingShop.categories
        }
      : (localShop ? { ...localShop, menu: [] } : { name: verifiedUser.shopName || body.shopName || storeCode, storeCode });

    const firebaseLoginTok = createCustomAuthToken({ uid: verifiedUser.uid, email: verifiedUser.email, storeCode, role: resolvedRole });
    return jsonResponse(200, {
      success: true,
      message: 'Login successful',
      token,
      sessionToken,
      customToken: firebaseLoginTok,
      storeCode,
      isOwner: true,
      user: { ...verifiedUser, role: resolvedRole, isOwner: true },
      shop: stripCredentialsFromStorePayload(shopPayload)
    });
  }

  // -----------------------------------------------------------
  // Route: /auth/signup & /auth/register (PBKDF2 + Firestore Persistence)
  // -----------------------------------------------------------
  if (event.httpMethod === 'POST' && (cleanPath === '/auth/signup' || cleanPath === '/auth/register')) {
    const clientIp = getClientIp(headers);
    const rateCheck = checkRateLimit({
      key: `signup_req_${clientIp}`,
      limit: 10,
      windowSeconds: 600,
      message: 'Too many signup attempts from this connection. Please wait 10 minutes.'
    });
    if (!rateCheck.allowed) {
      return jsonResponse(429, { success: false, error: rateCheck.error, retryAfter: rateCheck.retryAfter });
    }

    const email = normalizeEmail(body.email);
    const shopName = String(body.shopName || '').trim() || (email ? ('Shop ' + email.split('@')[0]) : '');
    const firstName = String(body.firstName || 'Owner').trim();
    const lastName = String(body.lastName || '').trim();
    const password = body.password;
    const confirmPassword = body.confirmPassword;
    const adminPin = body.adminPin;
    const phone = body.phone;
    const submittedOtp = cleanOtpInput(body.otp);

    if (!isValidEmail(email)) {
      return jsonResponse(400, { success: false, error: 'Invalid email address' });
    }
    if (!password || typeof password !== 'string' || password.length < 6) {
      return jsonResponse(400, { success: false, error: 'Password must be at least 6 characters' });
    }
    if (confirmPassword !== undefined && confirmPassword !== password) {
      return jsonResponse(400, { success: false, error: 'Passwords do not match' });
    }
    if (adminPin !== undefined && adminPin !== null && String(adminPin).trim() !== '') {
      const cleanSignupPin = String(adminPin).trim();
      if (!/^\d{4}$/.test(cleanSignupPin)) {
        return jsonResponse(400, { success: false, error: 'Admin PIN must be a valid 4-digit number.' });
      }
      if (isTrivialPinServer(cleanSignupPin)) {
        return jsonResponse(400, { success: false, error: 'Trivial or sequential PINs (like 1234 or 0000) are not allowed. Please choose a unique 4-digit PIN.' });
      }
    }

    // Fast-path idempotency window for concurrent / double-submit OTP signups (before user existence check)
    if (submittedOtp !== '') {
      const recentSession = getRecentVerifiedOtpSession(email, submittedOtp);
      if (recentSession) {
        console.log(`[NETLIFY API] 🔄 Concurrent duplicate signup resolved idempotently for ${email}`);
        const cleanRecent = stripCredentialsFromStorePayload(recentSession);
        if (cleanRecent?.shopData && typeof cleanRecent.shopData === 'object') {
          cleanRecent.shopData = stripCredentialsFromStorePayload(cleanRecent.shopData);
        }
        if (cleanRecent?.store && typeof cleanRecent.store === 'object') {
          cleanRecent.store = stripCredentialsFromStorePayload(cleanRecent.store);
        }
        return jsonResponse(200, cleanRecent);
      }
    }

    // Check duplicate in Firestore as well as memory
    const existingCloudUser = await retrieveAuthUserFromFirestore(email);
    if (existingCloudUser && existingCloudUser.email === email) {
      return jsonResponse(400, { success: false, error: 'An account with this email already exists' });
    }

    // Verify OTP atomically via Netlify CAS / Blobs / Firestore helper if provided
    let otpValid = false;
    if (submittedOtp !== '') {
      const otpCheck = await verifyAndConsumeNetlifyOtp({
        email,
        submittedOtp,
        allowedPurposes: ['signup'],
        otpTicket: body.otpTicket || null,
        allowIdempotentReplay: true
      });
      if (!otpCheck.ok) {
        return jsonResponse(otpCheck.status || 400, {
          success: false,
          error: otpCheck.error || 'Invalid or expired email verification code',
          ...(otpCheck.attemptsRemaining !== undefined ? { attemptsRemaining: otpCheck.attemptsRemaining } : {})
        });
      }
      if (otpCheck.idempotentPayload) {
        console.log(`[NETLIFY API] 🔄 Concurrent duplicate signup resolved idempotently for ${email}`);
        const cleanReplay = stripCredentialsFromStorePayload(otpCheck.idempotentPayload);
        if (cleanReplay?.shopData && typeof cleanReplay.shopData === 'object') {
          cleanReplay.shopData = stripCredentialsFromStorePayload(cleanReplay.shopData);
        }
        if (cleanReplay?.store && typeof cleanReplay.store === 'object') {
          cleanReplay.store = stripCredentialsFromStorePayload(cleanReplay.store);
        }
        return jsonResponse(200, cleanReplay);
      }
      otpValid = true;
    }

    const regResult = registerUser({
      firstName,
      lastName,
      shopName,
      email,
      password,
      confirmPassword,
      phone,
      adminPin,
      otp: otpValid ? undefined : submittedOtp,
      otpTicket: otpValid ? undefined : body.otpTicket
    });

    if (regResult.status !== 200 || !regResult.data?.success) {
      return jsonResponse(regResult.status || 400, regResult.data || { success: false, error: 'Signup failed' });
    }

    // Persist hashed user record to Firestore for cold-start login continuity
    const regUser = regResult.data.user;
    const storeCode = regResult.data.storeCode;

    // Defense-in-depth: fail closed if derived storeCode already belongs to another owner or Firestore verification fails
    let existingTargetShop = null;
    let signupLookupThrew = false;
    try {
      existingTargetShop = await getStoreFromFirestoreREST(storeCode);
    } catch (_) {
      signupLookupThrew = true;
    }
    if (existingTargetShop && existingTargetShop.success) {
      const targetOwner = normalizeEmail(existingTargetShop.ownerEmail || existingTargetShop.profile?.ownerEmail || existingTargetShop.profile?.email || '');
      const hasContent = Boolean(
        targetOwner ||
        (existingTargetShop.profile && Object.keys(existingTargetShop.profile).length > 0) ||
        (Array.isArray(existingTargetShop.staff) && existingTargetShop.staff.length > 0)
      );
      if ((hasContent && !targetOwner) || (targetOwner && targetOwner !== email)) {
        return jsonResponse(403, { success: false, error: 'Forbidden: target store belongs to another owner.' });
      }
    } else {
      const isAllowedTestMiss = process.env.NODE_ENV === 'test' && (signupLookupThrew || !existingTargetShop || !existingTargetShop.status || String(existingTargetShop.error || '').includes('Firebase configuration missing'));
      if (!(existingTargetShop && existingTargetShop.status === 404) && !isAllowedTestMiss) {
        return jsonResponse(503, { success: false, error: 'Unable to verify store availability right now. Please try again.' });
      }
    }
    const salt = crypto.randomBytes(16).toString('hex');
    const passwordHash = await hashPasswordAsync(password, salt);
    // Keep auth-service in-memory userStore and Firestore in sync with identical salt/hash
    const persistentUserRecord = setAuthUserRecord({
      ...regUser,
      passwordHash,
      salt,
      role: 'Owner',
      createdAt: new Date().toISOString()
    });
    await persistAuthUserToFirestore(persistentUserRecord);

    const token = createSignedAuthToken({
      uid: regUser.uid,
      email: regUser.email,
      storeCode,
      role: 'Owner'
    });

    // Seed shop into Firestore using configured non-trivial adminPin (never seed default '1234')
    try {
      const providedPin = (adminPin && /^\d{4}$/.test(String(adminPin).trim()) && !isTrivialPinServer(String(adminPin).trim()))
        ? String(adminPin).trim()
        : '';
      const hasCustomAdminPin = Boolean(providedPin);
      const pinSalt = hasCustomAdminPin ? crypto.randomBytes(16).toString('hex') : '';
      const saltedPinHash = hasCustomAdminPin ? crypto.createHash('sha256').update(`${providedPin}:${pinSalt}:billnaw_pin_v2`).digest('hex') : '';
      const pinHash = hasCustomAdminPin ? hashStringServer(providedPin) : '';
      const defaultTables = {};
      for (let i = 1; i <= 10; i++) {
        defaultTables[String(i)] = { id: String(i), name: `Table ${i}`, status: 'available' };
      }
      await syncStoreToFirestoreREST(storeCode, {
        ownerEmail: email,
        profile: {
          ...regResult.data.shop?.profile,
          name: shopName,
          tableCount: 10,
          phone: regUser.phone || '9876543210',
          ...(hasCustomAdminPin ? {
            adminPinHash: pinHash,
            adminPinSalt: pinSalt,
            adminSaltedPinHash: saltedPinHash,
            hasCustomAdminPin: true
          } : {
            hasCustomAdminPin: false
          }),
          gstMode: 'inclusive',
          defaultGstRate: 5
        },
        staff: [
          {
            id: 1,
            name: 'Store Owner',
            role: 'Admin',
            status: 'Active',
            phone: regUser.phone || '9876543210',
            hasPin: hasCustomAdminPin,
            ...(hasCustomAdminPin ? {
              pinSalt,
              pinHash: saltedPinHash,
              pin_salt: pinSalt,
              pin_hash: saltedPinHash
            } : {})
          }
        ],
        tables: defaultTables,
        categories: ['All', 'Snacks', 'Beverages', 'Main Course'],
        menu: regResult.data.shop?.menu || []
      });
    } catch (seedErr) {
      console.warn('[NETLIFY SIGNUP] Auto-seed note:', seedErr.message);
    }

    const firebaseSignupTok = createCustomAuthToken({ uid: regUser.uid, email: regUser.email, storeCode, role: 'Owner' });
    const signupResponse = {
      success: true,
      message: 'Account created successfully',
      token,
      sessionToken: regResult.data.sessionToken,
      customToken: firebaseSignupTok,
      storeCode,
      isOwner: true,
      user: { ...regUser, role: 'Owner', isOwner: true },
      shop: stripCredentialsFromStorePayload(regResult.data.shop || { name: shopName, storeCode })
    };

    if (submittedOtp) {
      storeRecentVerifiedOtpSession(email, submittedOtp, signupResponse);
    }

    return jsonResponse(200, signupResponse);
  }

  // -----------------------------------------------------------
  // Route: /auth/session (Session Verification / Refresh)
  // -----------------------------------------------------------
  if (cleanPath === '/auth/session') {
    if (event.httpMethod !== 'GET' && event.httpMethod !== 'POST') {
      return jsonResponse(405, { success: false, error: 'Method Not Allowed' });
    }
    try {
      const token = extractAuthToken(event, body);
      const result = await verifySession(token);
      if (!result || result.status !== 200 || !result.data?.success) {
        return jsonResponse(result?.status || 401, stripCredentialsFromStorePayload(result?.data || { success: false, error: 'Invalid or expired session' }));
      }
      return jsonResponse(200, stripCredentialsFromStorePayload(result.data));
    } catch (_) {
      return jsonResponse(500, { success: false, error: 'Failed to verify session' });
    }
  }

  // -----------------------------------------------------------
  // Route: /auth/firebase-token (Mints 1-hour RS256 Firebase Custom Token for live onSnapshot)
  // -----------------------------------------------------------
  if (cleanPath === '/auth/firebase-token') {
    if (event.httpMethod !== 'GET' && event.httpMethod !== 'POST') {
      return jsonResponse(405, { success: false, error: 'Method not allowed' });
    }
    const qp = event.queryStringParameters || {};
    if (qp.token || qp.authToken || qp.staffToken) {
      return jsonResponse(401, { success: false, error: 'Query-string bearer tokens are not permitted on this endpoint.' });
    }
    const rawToken = extractAuthToken(event, {}, { allowQueryToken: false, allowBodyToken: false });
    const requestedStoreCode = sanitizeTenantStoreCode(event, body) || undefined;
    const auth = verifyTenantAuthorization({ token: rawToken, targetStoreCode: requestedStoreCode, allowGracefulMigration: false });
    if (!auth.authorized) {
      return jsonResponse(auth.status || 401, { success: false, error: auth.error || 'Unauthorized' });
    }
    const authUser = auth.user || {};
    const targetStore = String(auth.storeCode || requestedStoreCode || '').trim().toUpperCase();
    if (!targetStore || targetStore === 'PLATFORM') {
      return jsonResponse(400, { success: false, error: 'A valid storeCode is required to issue a Firebase token.' });
    }
    if (!authUser.role) {
      return jsonResponse(403, { success: false, error: 'Authenticated role claim is required to issue a Firebase token.' });
    }

    const staffToken = String(headers['x-staff-token'] || headers['X-Staff-Token'] || '').trim();
    let effectiveRole = authUser.role;
    let staffId = '';
    let authScope = '';

    if (staffToken) {
      const staffCheck = verifyStaffSessionToken(staffToken, targetStore);
      if (!staffCheck.valid) {
        return jsonResponse(401, {
          success: false,
          staffTokenInvalid: true,
          error: staffCheck.error || 'Invalid or expired staff session token.'
        }, { 'x-staff-token-invalid': '1' });
      }
      effectiveRole = minRoleByRank(staffCheck.role, authUser.role);
      staffId = String(staffCheck.payload?.staffId || '').trim();
      authScope = staffCheck.payload?.elevatedVoid
        ? 'elevated_void'
        : (staffCheck.payload?.elevatedMenu ? 'elevated_menu' : 'staff');
    } else {
      const normalizedAccountRole = normalizeBackendRole(authUser.role);
      if (['Owner', 'Admin', 'SuperAdmin'].includes(normalizedAccountRole)) {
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
    const sliding = computeSlidingTokenRefreshes(event, auth, targetStore);
    const extraHeaders = {};
    if (sliding.refreshedToken || auth.refreshedToken) extraHeaders['x-refreshed-token'] = sliding.refreshedToken || auth.refreshedToken;
    if (sliding.refreshedStaffToken || auth.refreshedStaffToken) extraHeaders['x-refreshed-staff-token'] = sliding.refreshedStaffToken || auth.refreshedStaffToken;
    return jsonResponse(200, {
      success: true,
      firebaseAuthReady: Boolean(rsToken),
      customToken: rsToken || null,
      storeCode: targetStore,
      role: String(effectiveRole).toLowerCase(),
      ...(staffId ? { staffId } : {}),
      ...(authScope ? { authScope } : {})
    }, extraHeaders);
  }

  // -----------------------------------------------------------
  // Route: /auth/logout (Authenticated, Prevents Cross-User Logout Without manage_staff)
  // -----------------------------------------------------------
  if (event.httpMethod === 'POST' && cleanPath === '/auth/logout') {
    const gate = guardNetlifyRoute(event, body, {
      requireStoreCode: false,
      requiredPermission: null,
      skipTokenRefresh: true
    });
    if (!gate.ok) return gate.response;

    const token = body?.token || headers['authorization'] || headers['Authorization'] || headers['x-auth-token'] || headers['x-session-token'];
    const requestedEmail = body?.email ? normalizeEmail(body.email) : '';
    const callerEmail = gate.auth.user?.email ? normalizeEmail(gate.auth.user.email) : '';
    const canManageStaff = gate.auth.isSuperAdmin || hasRolePermission(gate.auth.role, 'manage_staff');

    if (requestedEmail && requestedEmail !== callerEmail && !canManageStaff) {
      return jsonResponse(403, {
        success: false,
        error: 'Forbidden: cannot log out another user without manage_staff permission.'
      }, gate.extraHeaders);
    }

    const res = logoutSession(token, requestedEmail || callerEmail, {
      callerStoreCode: gate.auth.isSuperAdmin ? null : (gate.auth.storeCode || '__MISSING_STORE__'),
      callerEmail,
      isSuperAdmin: gate.auth.isSuperAdmin
    });
    return jsonResponse(res.status, res.data, gate.extraHeaders);
  }

  // -----------------------------------------------------------
  // Route: /auth/sessions (Authenticated, Tenant-Scoped, Redacted)
  // -----------------------------------------------------------
  if (event.httpMethod === 'GET' && cleanPath === '/auth/sessions') {
    const requestedStore = sanitizeTenantStoreCode(event, body) || undefined;
    const gate = guardNetlifyRoute(event, body, {
      targetStoreCode: requestedStore,
      requiredPermission: 'manage_staff',
      allowBodyToken: false
    });
    if (!gate.ok) return gate.response;

    const q = event.queryStringParameters || {};
    const isSuper = Boolean(gate.auth.isAdminSecret || gate.auth.isSuperAdmin);
    const scopedStoreCode = isSuper ? (requestedStore || (gate.auth.storeCode !== 'PLATFORM' ? gate.auth.storeCode : undefined)) : gate.auth.storeCode;
    const scopedEmail = isSuper ? (q.email || undefined) : (q.email && normalizeEmail(q.email) === normalizeEmail(gate.auth.user?.email || '') ? q.email : undefined);

    const sessions = listActiveSessions(scopedStoreCode, scopedEmail).map(({ token: _rawToken, ...safeSession }) => safeSession);
    return jsonResponse(200, {
      success: true,
      storeCode: scopedStoreCode || null,
      count: sessions.length,
      sessions
    }, gate.extraHeaders);
  }

  // -----------------------------------------------------------
  // Route: /auth/sessions/revoke
  // -----------------------------------------------------------
  if (event.httpMethod === 'POST' && cleanPath === '/auth/sessions/revoke') {
    const requestedStore = sanitizeTenantStoreCode(event, body) || undefined;
    const gate = guardNetlifyRoute(event, body, {
      targetStoreCode: requestedStore,
      requiredPermission: null,
      allowBodyToken: false
    });
    if (!gate.ok) return gate.response;

    const { token: targetTok, sessionId, storeCode, email, revokeAll, keepCurrent } = body || {};
    const callerToken = extractAuthToken(event, body, { allowBodyToken: false });
    const isSuper = Boolean(gate.auth.isAdminSecret || gate.auth.isSuperAdmin);

    const targetId = targetTok || sessionId;
    const isSelfRevoke = Boolean(
      !revokeAll &&
      targetId &&
      callerToken &&
      (targetId === callerToken ||
        targetId === ('sess_' + crypto.createHash('sha256').update(callerToken).digest('hex').slice(0, 12)))
    );

    if (!isSelfRevoke && !isSuper && !hasRolePermission(gate.auth.role, 'manage_staff')) {
      return jsonResponse(403, {
        success: false,
        error: `Role '${gate.auth.role}' lacks required permission (manage_staff).`
      }, gate.extraHeaders);
    }

    if (revokeAll) {
      const targetStore = isSuper ? (storeCode || gate.auth.storeCode) : gate.auth.storeCode;
      const except = keepCurrent ? callerToken : null;
      if (storeCode || !email) {
        if (!isSuper && storeCode && String(storeCode).trim().toUpperCase() !== String(gate.auth.storeCode || '').trim().toUpperCase()) {
          return jsonResponse(403, { success: false, error: 'Cross-tenant session revocation forbidden' });
        }
        const result = revokeSessionsForStore(targetStore, except);
        return jsonResponse(result.status, result.data, gate.extraHeaders);
      }
      if (!isSuper && normalizeEmail(email) !== normalizeEmail(gate.auth.user?.email || '')) {
        return jsonResponse(403, { success: false, error: 'Cross-tenant user session revocation forbidden' });
      }
      const result = revokeSessionsForUser(email, except);
      return jsonResponse(result.status, result.data, gate.extraHeaders);
    }

    if (!targetId) {
      return jsonResponse(400, { success: false, error: 'target token or sessionId is required' });
    }
    const result = revokeSession(targetId, isSuper ? null : (gate.auth.storeCode || '__MISSING_STORE__'));
    return jsonResponse(result.status, result.data, gate.extraHeaders);
  }

  // -----------------------------------------------------------
  // Route: /devices/revoke & /devices/resume
  // -----------------------------------------------------------
  if (event.httpMethod === 'POST' && (cleanPath === '/devices/revoke' || cleanPath === '/devices/resume')) {
    const isRevoke = cleanPath === '/devices/revoke';
    const requestedCode = sanitizeTenantStoreCode(event, body) || undefined;
    const gate = guardNetlifyRoute(event, body, {
      targetStoreCode: requestedCode,
      requiredPermission: 'manage_devices'
    });
    if (!gate.ok) return gate.response;
    const code = (gate.auth.isSuperAdmin || gate.auth.isAdminSecret)
      ? (requestedCode || (gate.auth.storeCode && gate.auth.storeCode !== 'PLATFORM' ? gate.auth.storeCode : ''))
      : gate.auth.storeCode;
    if (!code) {
      return jsonResponse(400, { success: false, error: 'Valid storeCode is required' });
    }

    const { deviceId } = body || {};
    if (!deviceId || typeof deviceId !== 'string' || !deviceId.trim()) {
      return jsonResponse(400, { success: false, error: 'deviceId is required' });
    }

    if (FIREBASE_PROJECT_ID && FIRESTORE_DATABASE_ID) {
      const base = `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT_ID}/databases/${FIRESTORE_DATABASE_ID}/documents`;
      const fieldName = isRevoke ? 'revokedAt' : 'resumedAt';
      const newStatus = isRevoke ? 'REVOKED' : 'AUTHORIZED';
      const rootCollection = getStoreCollectionName(code);
      const url = `${base}/${rootCollection}/${encodeURIComponent(code)}/devices/${encodeURIComponent(deviceId.trim())}?updateMask.fieldPaths=status&updateMask.fieldPaths=${fieldName}`;
      try {
        const fsAuth = await getFirestoreAuthHeaders();
        const patchRes = await fetch(url, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', ...fsAuth },
          body: JSON.stringify({
            fields: {
              status: { stringValue: newStatus },
              [fieldName]: { stringValue: new Date().toISOString() }
            }
          })
        });
        if (!patchRes || !patchRes.ok) {
          return jsonResponse(patchRes?.status >= 400 ? patchRes.status : 502, {
            success: false,
            error: `Firestore device ${isRevoke ? 'revoke' : 'resume'} failed (${patchRes?.status || 502})`
          });
        }
      } catch (err) {
        return jsonResponse(502, { success: false, error: err.message || 'Firestore device update failed' });
      }
    }

    return jsonResponse(200, {
      success: true,
      message: isRevoke ? `Device ${deviceId} revoked` : `Device ${deviceId} resumed & authorized`,
      status: isRevoke ? 'REVOKED' : 'AUTHORIZED'
    }, gate.extraHeaders);
  }

  // -----------------------------------------------------------
  // Parity Admin SDK Routes: /devices/sync, /sessions/sync, /staff-sessions/presence, /invoices/void
  // -----------------------------------------------------------
  if (event.httpMethod === 'POST' && cleanPath === '/devices/sync') {
    const requestedStore = sanitizeTenantStoreCode(event, body) || undefined;
    if (!requestedStore) {
      return jsonResponse(400, { success: false, error: 'Valid storeCode is required.' });
    }
    const gate = guardNetlifyRoute(event, body, {
      targetStoreCode: requestedStore,
      requiredPermission: null
    });
    if (!gate.ok) return gate.response;

    const action = String(body?.action || 'register').trim().toLowerCase();
    const ALLOWED_ACTIONS = ['register', 'heartbeat', 'printer_capability', 'pair_request', 'approve_pair', 'revoke', 'resume'];
    if (!ALLOWED_ACTIONS.includes(action)) {
      return jsonResponse(400, { success: false, error: 'Invalid device sync action.' });
    }

    const adminOnlyActions = new Set(['approve_pair', 'revoke', 'resume']);
    if (adminOnlyActions.has(action)) {
      const rbac = verifyEndpointAccess({ authResult: gate.auth, eventOrReq: event, requiredPermission: 'manage_devices' });
      if (!rbac.allowed) {
        return rbacDeniedResponse(rbac);
      }
    }

    const rawDevice = (body?.device && typeof body.device === 'object' && !Array.isArray(body.device)) ? body.device : {};
    const { token: _t, authToken: _at, storeCode: _sc, action: _act, device: _dev, ...topFields } = body || {};
    const mergedDevice = { ...topFields, ...rawDevice };
    mergedDevice.deviceId = String(mergedDevice.deviceId || mergedDevice.id || '').trim();
    if (!mergedDevice.deviceId) {
      return jsonResponse(400, { success: false, error: 'Valid deviceId is required.' });
    }

    const canManageDevices = Boolean(
      gate.auth.isSuperAdmin ||
      gate.auth.isAdminSecret ||
      hasRolePermission(gate.auth.role, 'manage_devices')
    );
    if (action === 'approve_pair' || action === 'resume') {
      mergedDevice.status = 'AUTHORIZED';
    } else if (action === 'revoke') {
      mergedDevice.status = 'REVOKED';
    } else if (action === 'pair_request') {
      mergedDevice.status = 'PENDING';
      mergedDevice.isMaster = false;
    } else if (!canManageDevices) {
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

    const result = await upsertTenantDeviceDoc(requestedStore, mergedDevice);
    return jsonResponse(result.success ? 200 : (result.status >= 400 ? result.status : 502), result, gate.extraHeaders);
  }

  if (event.httpMethod === 'POST' && cleanPath === '/sessions/sync') {
    const requestedStore = sanitizeTenantStoreCode(event, body) || undefined;
    if (!requestedStore) {
      return jsonResponse(400, { success: false, error: 'Valid storeCode is required.' });
    }
    const gate = guardNetlifyRoute(event, body, {
      targetStoreCode: requestedStore,
      requiredPermission: null
    });
    if (!gate.ok) return gate.response;

    const action = String(body?.action || 'upsert').trim().toLowerCase();
    const ALLOWED_ACTIONS = ['upsert', 'heartbeat', 'end', 'remote_lock'];
    if (!ALLOWED_ACTIONS.includes(action)) {
      return jsonResponse(400, { success: false, error: 'Invalid session sync action.' });
    }

    if (action === 'remote_lock') {
      const rbac = verifyEndpointAccess({ authResult: gate.auth, eventOrReq: event, requiredPermission: 'manage_staff' });
      if (!rbac.allowed) {
        return rbacDeniedResponse(rbac);
      }
    }

    const rawSession = (body?.session && typeof body.session === 'object' && !Array.isArray(body.session)) ? body.session : {};
    const { token: _t, authToken: _at, storeCode: _sc, action: _act, session: _sess, ...topFields } = body || {};
    let mergedSession = { ...topFields, ...rawSession };
    mergedSession.sessionId = String(mergedSession.sessionId || mergedSession.id || '').trim();
    if (!mergedSession.sessionId) {
      return jsonResponse(400, { success: false, error: 'Valid sessionId is required.' });
    }

    const canManageStaff = Boolean(gate.auth.isSuperAdmin || gate.auth.isAdminSecret || hasRolePermission(gate.auth.role, 'manage_staff'));
    const serverNowIso = new Date().toISOString();
    if (action === 'remote_lock') {
      mergedSession.status = 'REMOTE_LOCKED';
      mergedSession.isLocked = true;
      mergedSession.lastActiveAt = serverNowIso;
      mergedSession.lockedAt = serverNowIso;
    } else if (action === 'end') {
      if (!canManageStaff && gate.auth.staff?.staffId) {
        if (mergedSession.staffId && String(mergedSession.staffId) !== String(gate.auth.staff.staffId)) {
          return jsonResponse(403, { success: false, reason: 'PERMISSION_DENIED', error: 'Cannot end another staff member session.' });
        }
        mergedSession = {
          sessionId: mergedSession.sessionId,
          staffId: String(gate.auth.staff.staffId),
          status: 'ENDED',
          isLocked: true,
          lastActiveAt: mergedSession.lastActiveAt || new Date().toISOString()
        };
      } else {
        mergedSession.status = 'ENDED';
        mergedSession.isLocked = true;
      }
    } else if (!canManageStaff && gate.auth.staff?.staffId) {
      if (mergedSession.staffId && String(mergedSession.staffId) !== String(gate.auth.staff.staffId)) {
        return jsonResponse(403, { success: false, reason: 'PERMISSION_DENIED', error: 'Cannot modify another staff member session.' });
      }
      mergedSession.staffId = String(gate.auth.staff.staffId);
    }

    const result = await upsertTenantSessionDoc(requestedStore, mergedSession, {
      action,
      canManageStaff,
      callerStaffId: gate.auth.staff?.staffId || null
    });
    return jsonResponse(result.success ? 200 : (result.status >= 400 ? result.status : 502), result, gate.extraHeaders);
  }

  if (event.httpMethod === 'POST' && cleanPath === '/staff-sessions/presence') {
    const requestedStore = sanitizeTenantStoreCode(event, body) || undefined;
    if (!requestedStore) {
      return jsonResponse(400, { success: false, error: 'Valid storeCode is required.' });
    }
    const gate = guardNetlifyRoute(event, body, {
      targetStoreCode: requestedStore,
      requiredPermission: null
    });
    if (!gate.ok) return gate.response;

    const action = String(body?.action || 'online').trim().toLowerCase();
    const ALLOWED_ACTIONS = ['online', 'away', 'offline', 'heartbeat'];
    if (!ALLOWED_ACTIONS.includes(action)) {
      return jsonResponse(400, { success: false, error: 'Invalid staff presence action.' });
    }

    const canManageStaff = Boolean(gate.auth.isSuperAdmin || gate.auth.isAdminSecret || hasRolePermission(gate.auth.role, 'manage_staff'));
    const requestedStaffId = String(body?.staffId ?? body?.id ?? '').trim();

    if (String(body?.status || '').trim().toUpperCase() === 'REVOKED' && !canManageStaff) {
      return jsonResponse(403, { success: false, reason: 'PERMISSION_DENIED', error: 'Only Admin/Owner can mark staff presence REVOKED.' });
    }

    let effectiveStaffId = requestedStaffId;
    if (gate.auth.staff && gate.auth.staff.staffId && !canManageStaff) {
      if (requestedStaffId && requestedStaffId !== String(gate.auth.staff.staffId)) {
        return jsonResponse(403, { success: false, reason: 'PERMISSION_DENIED', error: 'Staff members can only update their own presence.' });
      }
      effectiveStaffId = String(gate.auth.staff.staffId);
    }
    if (!effectiveStaffId) {
      return jsonResponse(400, { success: false, error: 'Valid staffId is required.' });
    }

    const { token: _t, authToken: _at, storeCode: _sc, action: _act, ...presenceFields } = body || {};
    const payload = {
      ...presenceFields,
      staffId: effectiveStaffId,
      status: presenceFields.status || (action === 'offline' ? 'OFFLINE' : (action === 'away' ? 'AWAY' : 'ONLINE'))
    };

    const result = await upsertStaffSessionPresenceDoc(requestedStore, payload);
    return jsonResponse(result.success ? 200 : (result.status >= 400 ? result.status : 502), result, gate.extraHeaders);
  }

  if (event.httpMethod === 'POST' && cleanPath === '/invoices/void') {
    const requestedStore = sanitizeTenantStoreCode(event, body) || undefined;
    if (!requestedStore) {
      return jsonResponse(400, { success: false, error: 'Valid storeCode is required.' });
    }
    const gate = guardNetlifyRoute(event, body, {
      targetStoreCode: requestedStore,
      requiredPermission: 'void_invoice'
    });
    if (!gate.ok) return gate.response;

    const orderObj = (body?.order && typeof body.order === 'object' && !Array.isArray(body.order)) ? body.order : {};
    const staffClaims = gate.auth.staff || null;
    const verifiedVoidedById = String(staffClaims?.staffId || body?.voidedByStaffId || orderObj.void_audit?.voided_by_staff_id || gate.auth.user?.uid || 'admin');
    const verifiedVoidedByName = String(staffClaims?.staffName || body?.voidedBy || orderObj.void_audit?.voided_by_name || gate.auth.user?.email || gate.auth.role);
    const verifiedApprovedById = String(staffClaims?.approvedById || staffClaims?.staffId || body?.approvedById || body?.void_audit?.approvedById || orderObj.void_audit?.approvedById || gate.auth.user?.uid || 'admin');
    const verifiedApprovedByName = String(staffClaims?.approvedByName || staffClaims?.staffName || body?.approvedByName || body?.void_audit?.approvedByName || orderObj.void_audit?.approvedByName || verifiedVoidedByName);
    const verifiedApprovedByRole = String(staffClaims?.approvedByRole || gate.auth.role || 'Admin');

    const rawInvoiceIdVal = String(body?.invoiceId || body?.id || body?.billNo || orderObj.id || orderObj.billNo || '').trim();
    if (!rawInvoiceIdVal || rawInvoiceIdVal === '.' || rawInvoiceIdVal.includes('..') || rawInvoiceIdVal.includes('\\') || rawInvoiceIdVal.includes('%') || rawInvoiceIdVal.length > 80) {
      return jsonResponse(400, { success: false, error: 'Invalid invoiceId format.' }, gate.extraHeaders);
    }
    const voidPayload = {
      invoiceId: rawInvoiceIdVal,
      voidReason: body?.voidReason || body?.void_reason || body?.void_audit?.void_reason || orderObj.void_reason || orderObj.void_audit?.void_reason,
      voidedAt: body?.voidedAt || body?.voided_at || orderObj.voided_at || new Date().toISOString(),
      voidedByStaffId: verifiedVoidedById,
      voidedBy: verifiedVoidedByName,
      approvedById: verifiedApprovedById,
      approvedByName: verifiedApprovedByName,
      approvedByRole: verifiedApprovedByRole
    };

    const result = await voidInvoiceWithAuditInFirestore(requestedStore, voidPayload);
    return jsonResponse(result.success ? 200 : (result.status >= 400 ? result.status : 502), result, gate.extraHeaders);
  }

  // -----------------------------------------------------------
  // Route: /store/reset-data
  // -----------------------------------------------------------
  if (event.httpMethod === 'POST' && cleanPath === '/store/reset-data') {
    const requestedStore = sanitizeTenantStoreCode(event, body) || undefined;
    const gate = guardNetlifyRoute(event, body, {
      targetStoreCode: requestedStore,
      requiredPermission: 'change_settings',
      allowBodyToken: false
    });
    if (!gate.ok) return gate.response;

    const targetCode = (gate.auth.isSuperAdmin || gate.auth.isAdminSecret)
      ? (requestedStore || (gate.auth.storeCode !== 'PLATFORM' ? gate.auth.storeCode : ''))
      : gate.auth.storeCode;
    if (!targetCode) {
      return jsonResponse(400, { success: false, error: 'Valid storeCode is required' });
    }
    const result = resetStoreCloudData(targetCode);
    return jsonResponse(200, result, gate.extraHeaders);
  }

  // -----------------------------------------------------------
  // Route: /reports/generate-statement
  // -----------------------------------------------------------
  if (event.httpMethod === 'POST' && cleanPath === '/reports/generate-statement') {
    const requestedCode = sanitizeTenantStoreCode(event, body) || undefined;
    const gate = guardNetlifyRoute(event, body, {
      targetStoreCode: requestedCode,
      requiredPermission: 'view_reports'
    });
    if (!gate.ok) return gate.response;

    const code = (gate.auth.isSuperAdmin || gate.auth.isAdminSecret)
      ? (requestedCode || (gate.auth.storeCode && gate.auth.storeCode !== 'PLATFORM' ? gate.auth.storeCode : ''))
      : gate.auth.storeCode;
    if (!code) {
      return jsonResponse(400, { success: false, error: 'Valid storeCode is required' });
    }

    const { startDate, endDate, format, transactions } = body || {};
    const fmt = (format === undefined || format === null || String(format).trim() === '')
      ? 'csv'
      : String(format).trim().toLowerCase();
    if (!['csv', 'pdf'].includes(fmt)) {
      return jsonResponse(400, { success: false, error: 'Invalid statement format. Supported formats are csv and pdf.' });
    }
    pruneExpiredReportTokens();
    const startMs = startDate ? Date.parse(startDate) : (Date.now() - 30 * 86400000);
    const parseEndMs = (val) => {
      if (!val) return Date.now();
      const s = String(val).trim();
      if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return Date.parse(`${s}T23:59:59.999Z`);
      return Date.parse(s);
    };
    const endMs = parseEndMs(endDate);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) {
      return jsonResponse(400, { success: false, error: 'Invalid startDate or endDate' });
    }

    const getStmtKey = (tx) => {
      if (!tx || typeof tx !== 'object') return '';
      const rawId = String(tx.id || tx.invoiceNo || tx.billNo || tx.bill_no || '').trim();
      if (rawId) return rawId;
      return `${tx.created_at || tx.createdAt || ''}_${tx.amount || tx.total || 0}`;
    };
    const isStmtVoid = (tx) => {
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
    const [cachedStoreState, cloudStore] = await Promise.all([
      getStoreStateFromPersistentCache(code).catch(() => null),
      getStoreFromFirestoreREST(code, { skipInvoiceHydration: true }).catch(() => null)
    ]);
    const allStmtBatches = [
      paginatedCloudInvoices,
      (cachedStoreState && Array.isArray(cachedStoreState.history)) ? cachedStoreState.history : [],
      (cloudStore && cloudStore.success && Array.isArray(cloudStore.history)) ? cloudStore.history : [],
      Array.isArray(transactions) ? transactions : []
    ];
    const voidedStmtIds = new Set();
    for (const batch of allStmtBatches) {
      for (const tx of batch) {
        if (isStmtVoid(tx)) {
          const k = getStmtKey(tx);
          if (k) voidedStmtIds.add(k);
        }
      }
    }
    const seenKeys = new Set();
    const sourceHistory = [];
    for (const batch of allStmtBatches) {
      for (const tx of batch) {
        if (!tx || typeof tx !== 'object' || isStmtVoid(tx)) continue;
        const k = getStmtKey(tx);
        if (!k || voidedStmtIds.has(k) || seenKeys.has(k)) continue;
        seenKeys.add(k);
        sourceHistory.push(tx);
      }
    }

    const csvEscape = (v) => {
      const s = String(v ?? '');
      const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
      return `"${safe.replace(/"/g, '""')}"`;
    };

    const filtered = sourceHistory.filter((tx) => {
      if (!tx || typeof tx !== 'object') return false;
      const st = String(tx.status || 'SETTLED').trim().toUpperCase();
      if (st === 'VOID' || st === 'CANCELLED') return false;
      const dt = Date.parse(tx.createdAt || tx.created_at || tx.date || tx.settled_at || '');
      if (Number.isFinite(dt) && (dt < startMs || dt > endMs)) return false;
      return true;
    });

    const header = 'Date,Bill No,Table,Customer,Items,Payment Mode,Gross (Rs),Tax (Rs),Net Total (Rs),Status';
    const rows = [header];
    for (const tx of filtered) {
      const itemsStr = Array.isArray(tx.items)
        ? tx.items.map(i => `${i.name || 'Item'} (x${i.qty || i.quantity || 1})`).join('; ')
        : String(tx.items || '');
      rows.push([
        csvEscape(String(tx.date || tx.createdAt || tx.created_at || '').slice(0, 10)),
        csvEscape(tx.billNo || tx.invoiceNo || tx.id || ''),
        csvEscape(tx.table || tx.tableName || 'Counter'),
        csvEscape(tx.customerName || tx.customer?.name || 'Walk-in'),
        csvEscape(itemsStr),
        csvEscape(tx.paymentMode || tx.paymentMethod || 'Cash'),
        csvEscape(Number(tx.grossTotal ?? tx.subtotal ?? tx.total ?? 0).toFixed(2)),
        csvEscape(Number(tx.tax ?? tx.gst ?? 0).toFixed(2)),
        csvEscape(Number(tx.total ?? tx.amount ?? 0).toFixed(2)),
        csvEscape(String(tx.status || 'SETTLED').toUpperCase())
      ].join(','));
    }

    const safeExt = fmt;
    const safeStoreSlug = code.toLowerCase().replace(/[^a-z0-9_-]/g, '_');
    const filename = `statement_${safeStoreSlug}_${new Date(startMs).toISOString().slice(0, 10)}_to_${new Date(endMs).toISOString().slice(0, 10)}.${safeExt}`;
    const token = crypto.randomBytes(32).toString('hex');
    const csvContent = safeExt === 'csv' ? rows.join('\n') : undefined;
    const pdfBuffer = safeExt === 'pdf'
      ? buildMinimalStatementPdfBuffer({
          storeCode: code,
          start: new Date(startMs).toISOString(),
          end: new Date(endMs).toISOString(),
          transactions: filtered
        })
      : null;
    const expiresAtMs = Date.now() + 15 * 60 * 1000;

    reportTokens.set(token, {
      storeCode: code,
      filename,
      format: safeExt,
      content: csvContent || '',
      pdfBase64: pdfBuffer ? pdfBuffer.toString('base64') : undefined,
      expiresAt: expiresAtMs
    });
    persistReportTokensNetlify();

    return jsonResponse(200, {
      success: true,
      token,
      format: safeExt,
      downloadUrl: `/api/reports/download/${token}?filename=${encodeURIComponent(filename)}`,
      filename,
      totalRecords: filtered.length,
      ...(csvContent !== undefined ? { csvContent } : {}),
      expiresAt: new Date(expiresAtMs).toISOString()
    }, gate.extraHeaders);
  }

  // -----------------------------------------------------------
  // Route: /reports/download/:token
  // -----------------------------------------------------------
  const reportDlMatch = event.httpMethod === 'GET' && cleanPath.match(/^\/reports\/download\/([^/]+)$/);
  if (reportDlMatch) {
    const gate = guardNetlifyRoute(event, body, {
      targetStoreCode: undefined,
      requiredPermission: 'view_reports',
      allowBodyToken: false,
      allowQueryToken: true
    });
    if (!gate.ok) return gate.response;

    const dlToken = decodeURIComponent(reportDlMatch[1] || '').trim();
    if (!reportTokens.has(dlToken)) hydrateReportTokensNetlify();
    const info = reportTokens.get(dlToken);
    if (!info || Date.now() > info.expiresAt) {
      if (info) reportTokens.delete(dlToken);
      return {
        statusCode: 404,
        headers: { ...CORS_HEADERS, 'Content-Type': 'text/plain' },
        body: 'Download link expired or invalid.'
      };
    }

    const callerRole = normalizeBackendRole(gate.auth.user?.role || 'Cashier');
    if (!gate.auth.isAdminSecret && callerRole !== 'SuperAdmin') {
      const authStore = String(gate.auth.storeCode || '').trim().toUpperCase();
      const reportStore = String(info.storeCode || '').trim().toUpperCase();
      if (!authStore || authStore !== reportStore) {
        return jsonResponse(403, {
          success: false,
          error: `Cross-tenant access forbidden: store [${authStore}] cannot download report for [${reportStore}].`
        });
      }
    }

    const q = event.queryStringParameters || {};
    const rawName = String(q.filename || info.filename || '');
    const stripped = rawName.replace(/[\r\n\x00-\x1f"';\\\/]/g, '');
    const baseName = path.basename(stripped);
    const ext = info.format === 'pdf' ? '.pdf' : '.csv';
    const safeStem = baseName.replace(/\.(csv|pdf)$/i, '').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 100) || `statement_${dlToken.slice(0, 8)}`;
    const safeFilename = `${safeStem}${ext}`;

    if (info.format === 'pdf') {
      const base64Body = info.pdfBase64 || buildMinimalStatementPdfBuffer({ storeCode: info.storeCode, start: '', end: '', transactions: [] }).toString('base64');
      return {
        statusCode: 200,
        isBase64Encoded: true,
        headers: {
          ...CORS_HEADERS,
          ...gate.extraHeaders,
          'Content-Disposition': `attachment; filename="${safeFilename}"`,
          'Content-Type': 'application/pdf',
          'Cache-Control': 'no-store'
        },
        body: base64Body
      };
    }

    return {
      statusCode: 200,
      headers: {
        ...CORS_HEADERS,
        ...gate.extraHeaders,
        'Content-Disposition': `attachment; filename="${safeFilename}"`,
        'Content-Type': 'text/csv; charset=utf-8',
        'Cache-Control': 'no-store'
      },
      body: info.content || ''
    };
  }

  // -----------------------------------------------------------
  // Route: /config/client (Firebase Client Configuration)
  // -----------------------------------------------------------
  if (event.httpMethod === 'GET' && cleanPath === '/config/client') {
    return jsonResponse(200, {
      apiKey: 'AIzaSyCha9cL9MOmOZjweNd9ZXCX9V5sDh-RlAU',
      authDomain: 'abhi-pro-cafe-pos.firebaseapp.com',
      projectId: FIREBASE_PROJECT_ID,
      storageBucket: 'abhi-pro-cafe-pos.firebasestorage.app',
      messagingSenderId: '323985422709',
      appId: '1:323985422709:web:700b77f1a0ff4dc723bb3c',
      firestoreDatabaseId: FIRESTORE_DATABASE_ID
    });
  }

  // -----------------------------------------------------------
  // Route: /version (Single-source package.json version; clients prefer static /version.json)
  // -----------------------------------------------------------
  if (event.httpMethod === 'GET' && cleanPath === '/version') {
    return jsonResponse(200, {
      version: APP_VERSION,
      assetVer: APP_ASSET_VER,
      requiresCleanResync: false,
      status: 'online',
      runtime: 'netlify-serverless',
      timestamp: Date.now()
    }, { 'Cache-Control': 'no-cache, no-store, must-revalidate' });
  }

  // -----------------------------------------------------------
  // Route: /sync-sheets, /shop/export, /shop/import-validate & /print/network Parity
  // -----------------------------------------------------------
  if (event.httpMethod === 'POST' && cleanPath === '/sync-sheets') {
    const gate = guardNetlifyRoute(event, body, { allowedPermissions: ['view_reports', 'change_settings'] });
    if (!gate.ok) return gate.response;

    const { webhookUrl, customWebhookUrl, action, data } = body || {};
    const requestedWebhook = String(customWebhookUrl || webhookUrl || '').trim();
    if (requestedWebhook) {
      if (!gate.auth.isSuperAdmin && !hasRolePermission(gate.auth.role, 'change_settings')) {
        return jsonResponse(403, {
          success: false,
          error: 'Only Admin/Owner (change_settings) can supply a custom Google Sheets webhook URL.'
        }, gate.extraHeaders);
      }
      const hookCheck = validateGoogleSheetsWebhookUrl(requestedWebhook);
      if (!hookCheck.valid) {
        return jsonResponse(400, { success: false, error: hookCheck.error }, gate.extraHeaders);
      }
    }

    try {
      const result = await relayGoogleSheetsAction({
        action,
        clientId: gate.auth.storeCode,
        data,
        customWebhookUrl: requestedWebhook || undefined
      });
      return jsonResponse(200, result, gate.extraHeaders);
    } catch (err) {
      const status = err.statusCode || 500;
      return jsonResponse(status, { success: false, queued: status >= 500, error: err.message }, gate.extraHeaders);
    }
  }

  if (event.httpMethod === 'POST' && cleanPath === '/shop/export') {
    const gate = guardNetlifyRoute(event, body, { requiredPermission: 'change_settings' });
    if (!gate.ok) return gate.response;
    try {
      const bundle = createShopExportBundle({
        ...(body || {}),
        clientId: gate.auth.storeCode,
        storeCode: gate.auth.storeCode
      });
      return jsonResponse(200, { success: true, bundle }, gate.extraHeaders);
    } catch (err) {
      return jsonResponse(500, { success: false, error: err.message }, gate.extraHeaders);
    }
  }

  if (event.httpMethod === 'POST' && cleanPath === '/shop/import-validate') {
    const gate = guardNetlifyRoute(event, body, { requiredPermission: 'change_settings' });
    if (!gate.ok) return gate.response;
    try {
      const summary = validateShopImportBundle(body?.bundle);
      return jsonResponse(200, { success: true, summary }, gate.extraHeaders);
    } catch (err) {
      return jsonResponse(400, { success: false, error: err.message }, gate.extraHeaders);
    }
  }

  if (event.httpMethod === 'POST' && cleanPath === '/print/network') {
    const gate = guardNetlifyRoute(event, body, {
      allowedPermissions: ['settle_bills', 'take_orders', 'dispatch_kot', 'update_prep_status']
    });
    if (!gate.ok) return gate.response;
    return jsonResponse(501, {
      success: false,
      error: 'Raw TCP printer proxy is unsupported in serverless Netlify Functions; use local Express POS bridge or Bluetooth/WebUSB.'
    }, gate.extraHeaders);
  }

  // -----------------------------------------------------------
  // Route: /health
  // -----------------------------------------------------------
  if (event.httpMethod === 'GET' && (cleanPath === '/health' || cleanPath === '')) {
    return jsonResponse(200, {
      status: 'ok',
      service: 'billnaw-pos-serverless',
      timestamp: Date.now()
    });
  }

  // Fallback for unhandled routes
  return jsonResponse(404, {
    error: 'Route not found',
    path: cleanPath
  });
}

// Netlify Functions v2 Path Configuration
export const config = {
  path: ["/api/*", "/.netlify/functions/api/*"]
};
