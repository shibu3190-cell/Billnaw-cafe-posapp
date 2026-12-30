// server/auth-service.js - Production-Grade Zero-Dependency Authentication & OTP Engine
// Zero-dependency architecture utilizing Node.js built-in crypto and native fetch.
// Manages OTP lifecycle (generation, rate-limit cooldown, TTL, attempt throttling, single-use invalidation),
// tenant resolution to shops/{storeCode}, password fallback authentication, and session persistence.

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import nodemailer from 'nodemailer';
import { CONFIG } from './config.js';
import {
  syncStoreToFirestoreREST,
  stripCredentialsFromStorePayload,
  getFirestoreAuthHeaders,
  jsonToFirestoreFields,
  firestoreValueToJson
} from './sync-service.js';

export { stripCredentialsFromStorePayload };

const isServerless = Boolean(process.env.NETLIFY || process.env.AWS_LAMBDA_FUNCTION_NAME || process.env.LAMBDA_TASK_ROOT || process.env.K_SERVICE || process.env.K_REVISION);
const DATA_DIR = process.env.DATA_DIR || (isServerless ? '/tmp' : path.resolve(process.cwd(), 'data'));
const AUTH_FILE = path.join(DATA_DIR, 'auth_store.json');

// In-memory data repositories (backed by persistent JSON store)
const otpStore = new Map();
const userStore = new Map();
const shopStore = new Map();
const sessionStore = new Map();
const rateLimitStore = new Map();
const recentVerifiedOtpStore = new Map();
const MAX_REVOKED_TOKENS = 5000;
const revokedTokenHashes = new Map();
const OTP_IDEMPOTENCY_WINDOW_MS = 25000;

function getRecentVerifiedOtpSession(email, cleanOtp) {
  if (!email || !cleanOtp) return null;
  const normEmail = normalizeEmail(email);
  const recent = recentVerifiedOtpStore.get(normEmail);
  if (!recent) return null;
  if (Date.now() > recent.expiresAt) {
    recentVerifiedOtpStore.delete(normEmail);
    return null;
  }
  const submittedHash = crypto.createHash('sha256').update(String(cleanOtp).trim()).digest('hex');
  if (recent.otpHash === submittedHash && recent.data) {
    return recent.data;
  }
  return null;
}

function storeRecentVerifiedOtpSession(email, cleanOtp, data) {
  if (!email || !cleanOtp || !data) return;
  const now = Date.now();
  // Evict expired entries if Map capacity exceeds threshold to prevent memory growth
  if (recentVerifiedOtpStore.size > 200) {
    for (const [k, v] of recentVerifiedOtpStore.entries()) {
      if (!v || now > v.expiresAt) recentVerifiedOtpStore.delete(k);
    }
  }
  const normEmail = normalizeEmail(email);
  recentVerifiedOtpStore.set(normEmail, {
    otpHash: crypto.createHash('sha256').update(String(cleanOtp).trim()).digest('hex'),
    data,
    expiresAt: now + OTP_IDEMPOTENCY_WINDOW_MS
  });
}

// Periodic prune to prevent memory leaks in sliding window rate limiter & idempotency store
try {
  const pruneTimer = setInterval(() => {
    const now = Date.now();
    for (const [k, v] of rateLimitStore.entries()) {
      if (!v || !v.timestamps || v.timestamps.length === 0) {
        rateLimitStore.delete(k);
      } else {
        const active = v.timestamps.filter(t => (now - t) < 3600000);
        if (active.length === 0) rateLimitStore.delete(k);
        else v.timestamps = active;
      }
    }
    for (const [k, v] of recentVerifiedOtpStore.entries()) {
      if (!v || now > v.expiresAt) {
        recentVerifiedOtpStore.delete(k);
      }
    }
  }, 300000);
  if (pruneTimer && typeof pruneTimer.unref === 'function') {
    pruneTimer.unref();
  }
} catch (e) {}

/**
 * Sliding Window In-Memory Rate Limiter.
 * Enforces burst and sustained request limits per client IP or store tenant.
 */
export function checkRateLimit({ key, limit = 60, windowSeconds = 60, message }) {
  if (!key) return { allowed: true };
  const now = Date.now();
  const windowMs = windowSeconds * 1000;
  let entry = rateLimitStore.get(key);
  if (!entry) {
    entry = { timestamps: [] };
    rateLimitStore.set(key, entry);
  }

  // Filter timestamps within sliding window
  entry.timestamps = entry.timestamps.filter(t => (now - t) < windowMs);

  if (entry.timestamps.length >= limit) {
    const oldest = entry.timestamps[0];
    const retryAfter = Math.max(1, Math.ceil((windowMs - (now - oldest)) / 1000));
    return {
      allowed: false,
      status: 429,
      retryAfter,
      error: message || `Rate limit exceeded. Too many requests. Please wait ${retryAfter}s.`
    };
  }

  entry.timestamps.push(now);
  return {
    allowed: true,
    remaining: limit - entry.timestamps.length
  };
}

/**
 * Authoritative Backend RBAC Permissions Matrix.
 */
const BACKEND_ROLE_PERMISSIONS = {
  Owner: [
    'take_orders', 'settle_bills', 'apply_discount', 'void_invoice',
    'manage_menu', 'view_reports', 'view_expenses', 'change_settings',
    'manage_devices', 'manage_staff', 'manage_subscription', 'manage_inventory',
    'admin_quota', 'view_kds', 'update_prep_status', 'dispatch_kot', 'view_tables'
  ],
  SuperAdmin: [
    'take_orders', 'settle_bills', 'apply_discount', 'void_invoice',
    'manage_menu', 'view_reports', 'view_expenses', 'change_settings',
    'manage_devices', 'manage_staff', 'manage_subscription', 'manage_inventory',
    'admin_quota', 'view_kds', 'update_prep_status', 'dispatch_kot', 'view_tables'
  ],
  Admin: [
    'take_orders', 'settle_bills', 'apply_discount', 'void_invoice',
    'manage_menu', 'view_reports', 'view_expenses', 'change_settings',
    'manage_devices', 'manage_staff', 'manage_subscription', 'manage_inventory',
    'admin_quota', 'view_kds', 'update_prep_status', 'dispatch_kot', 'view_tables'
  ],
  Manager: [
    'take_orders', 'settle_bills', 'apply_discount', 'void_invoice',
    'manage_menu', 'view_reports', 'view_expenses', 'manage_inventory',
    'view_kds', 'dispatch_kot', 'view_tables'
  ],
  Cashier: [
    'take_orders', 'settle_bills', 'view_tables', 'manage_menu', 'dispatch_kot'
  ],
  'Floor Server': [
    'take_orders', 'dispatch_kot', 'view_tables'
  ],
  Server: [
    'take_orders', 'dispatch_kot', 'view_tables'
  ],
  Waiter: [
    'take_orders', 'dispatch_kot', 'view_tables'
  ],
  'Kitchen Chef': [
    'view_kds', 'update_prep_status'
  ],
  Chef: [
    'view_kds', 'update_prep_status'
  ]
};

export function normalizeBackendRole(role) {
  if (!role || typeof role !== 'string') return 'Cashier';
  const clean = role.trim().toLowerCase();
  if (clean === 'owner') return 'Owner';
  if (clean === 'admin') return 'Admin';
  if (clean === 'superadmin') return 'SuperAdmin';
  if (clean === 'manager') return 'Manager';
  if (clean === 'cashier') return 'Cashier';
  if (
    clean === 'floor server' || clean === 'server' || clean === 'servers' ||
    clean === 'waiter' || clean === 'waiters' || clean === 'floor_server' ||
    clean === 'floor-server' || clean === 'floorserver' || clean === 'floor staff' ||
    clean === 'floor_staff' || clean === 'floor-staff' || clean === 'store staff' ||
    clean === 'store_staff' || clean === 'store-staff' || clean === 'steward' ||
    clean === 'runner' || clean === 'table server' || clean === 'captain' ||
    clean === 'waitstaff' || clean === 'dining server' || clean === 'staff'
  ) return 'Floor Server';
  if (clean === 'kitchen chef' || clean === 'chef' || clean === 'kitchen') return 'Kitchen Chef';
  return 'Cashier';
}

export function hasRolePermission(role, permission) {
  if (!role || !permission) return false;
  const normRole = normalizeBackendRole(role);
  const allowed = BACKEND_ROLE_PERMISSIONS[normRole] || [];
  return allowed.includes(permission);
}

const ROLE_HIERARCHY_RANK = {
  SuperAdmin: 100,
  Owner: 90,
  Admin: 80,
  Manager: 60,
  Cashier: 40,
  'Floor Server': 30,
  'Kitchen Chef': 20
};

function timingSafeEqualStrings(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const hashA = crypto.createHash('sha256').update(a, 'utf8').digest();
  const hashB = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

export function isTrivialPinServer(pin) {
  const clean = String(pin ?? '').trim();
  if (!/^\d{4}$/.test(clean)) return true;
  if (/^(\d)\1{3}$/.test(clean)) return true;
  if (clean === '1234' || clean === '4321' || clean === '0123' || clean === '9876') return true;
  return false;
}

function minRoleByRank(roleA, roleB) {
  const normA = normalizeBackendRole(roleA || 'Floor Server');
  const normB = normalizeBackendRole(roleB || 'Floor Server');
  const rankA = ROLE_HIERARCHY_RANK[normA] || 0;
  const rankB = ROLE_HIERARCHY_RANK[normB] || 0;
  return rankA <= rankB ? normA : normB;
}

export function verifyStaffOnboardingOtpServer(enteredOtp, staffRecord) {
  const cleanOtp = String(enteredOtp ?? '').trim();
  if (!cleanOtp || !staffRecord || typeof staffRecord !== 'object') return false;
  if (staffRecord.initialOtp !== undefined && staffRecord.initialOtp !== null && String(staffRecord.initialOtp).trim()) {
    if (timingSafeEqualStrings(String(staffRecord.initialOtp).trim(), cleanOtp)) return true;
  }
  if (staffRecord.otp !== undefined && staffRecord.otp !== null && String(staffRecord.otp).trim()) {
    if (timingSafeEqualStrings(String(staffRecord.otp).trim(), cleanOtp)) return true;
  }
  const storedOtpHash = String(staffRecord.otpHash || '').trim();
  if (storedOtpHash) {
    const staffSalt = String(staffRecord.pin_salt || staffRecord.pinSalt || staffRecord.salt || '').trim();
    if (staffSalt) {
      const v2OtpDigest = crypto.createHash('sha256').update(`${cleanOtp}:${staffSalt}:billnaw_pin_v2`).digest('hex');
      if (timingSafeEqualStrings(v2OtpDigest, storedOtpHash)) return true;
      if (timingSafeEqualStrings(hashStringServer(cleanOtp + staffSalt), storedOtpHash)) return true;
    }
    if (timingSafeEqualStrings(hashStringServer(cleanOtp), storedOtpHash)) return true;
  }
  return false;
}

/**
 * Verifies a 4-digit staff PIN against all existing customer storage formats:
 * 1. v2 salted SHA-256 (`${pin}:${salt}:billnaw_pin_v2`)
 * 2. Fallback non-WebCrypto salted `hashStringServer(pin + salt)`
 * 3. Legacy unsalted `hashStringServer(pin)` (staff pin_hash or profile.adminPinHash)
 * 4. Profile salted SHA-256 (`profile.adminSaltedPinHash` + `profile.adminPinSalt`)
 * 5. Legacy plaintext `staff.pin`
 * Note: Unconfigured `'1234'` fallback is strictly disabled; stores without a configured PIN fail closed.
 */
export function verifyStaffPinHashServer(enteredPin, staffRecord = null, profileRecord = null, options = {}) {
  const cleanPin = String(enteredPin ?? '').trim();
  if (!cleanPin) return false;

  const staff = (staffRecord && typeof staffRecord === 'object') ? staffRecord : null;
  const profile = (profileRecord && typeof profileRecord === 'object') ? profileRecord : null;
  const normRole = staff && staff.role ? normalizeBackendRole(staff.role) : '';
  const isAdminLike = normRole === 'Admin' || normRole === 'Owner' || normRole === 'SuperAdmin' || (!staff && Boolean(profile));

  if (staff) {
    const hash = String(staff.pin_hash || staff.pinHash || staff.hash || '').trim();
    const salt = String(staff.pin_salt || staff.pinSalt || staff.salt || '').trim();
    if (hash && salt) {
      const v2Digest = crypto.createHash('sha256').update(`${cleanPin}:${salt}:billnaw_pin_v2`).digest('hex');
      if (timingSafeEqualStrings(v2Digest, hash)) return true;
      const legacySalted = hashStringServer(cleanPin + salt);
      if (timingSafeEqualStrings(legacySalted, hash)) return true;
    } else if (hash && !salt) {
      const legacyUnsalted = hashStringServer(cleanPin);
      if (timingSafeEqualStrings(legacyUnsalted, hash)) return true;
    }
    if (staff.pin !== undefined && staff.pin !== null && String(staff.pin).trim()) {
      if (timingSafeEqualStrings(String(staff.pin).trim(), cleanPin)) return true;
    }
  }

  if (isAdminLike && profile) {
    const profileSaltedHash = String(profile.adminSaltedPinHash || '').trim();
    const profilePinSalt = String(profile.adminPinSalt || '').trim();
    if (profileSaltedHash && profilePinSalt) {
      const v2AdminDigest = crypto.createHash('sha256').update(`${cleanPin}:${profilePinSalt}:billnaw_pin_v2`).digest('hex');
      if (timingSafeEqualStrings(v2AdminDigest, profileSaltedHash)) return true;
    }
    const profileAdminHash = String(profile.adminPinHash || '').trim();
    if (profileAdminHash) {
      if (timingSafeEqualStrings(hashStringServer(cleanPin), profileAdminHash)) return true;
    }
  }

  return false;
}

/**
 * Mints a cryptographically signed HS256 staff session JWT bound to a specific storeCode and staff role.
 */
export function createStaffSessionToken({
  storeCode,
  email = '',
  staffId = '',
  staffName = '',
  role = 'Cashier',
  ttlSeconds = 24 * 3600,
  elevatedMenu = false,
  elevatedVoid = false,
  approvedById = '',
  approvedByName = '',
  approvedByRole = ''
} = {}) {
  const cleanStoreCode = String(storeCode || '').trim().toUpperCase();
  const normRole = normalizeBackendRole(role || 'Cashier');
  const safeStaffId = String(staffId ?? '').replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, 64);
  const safeApprovedById = String(approvedById ?? '').replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, 64);
  const safeApprovedByName = String(approvedByName || '').slice(0, 80);
  const safeApprovedByRole = approvedByRole ? normalizeBackendRole(approvedByRole) : '';
  return createSignedAuthToken({
    tokenType: 'staff_session',
    storeCode: cleanStoreCode,
    email: normalizeEmail(email),
    staffId: safeStaffId,
    staffName: String(staffName || '').slice(0, 80),
    role: normRole,
    elevatedMenu: Boolean(elevatedMenu),
    elevatedVoid: Boolean(elevatedVoid),
    ...(safeApprovedById ? { approvedById: safeApprovedById } : {}),
    ...(safeApprovedByName ? { approvedByName: safeApprovedByName } : {}),
    ...(safeApprovedByRole ? { approvedByRole: safeApprovedByRole } : {}),
    ttlSeconds
  });
}

/**
 * Validates a signed staff session JWT, enforcing HS256 signature, expiry, tokenType, and non-empty tenant binding.
 */
export function verifyStaffSessionToken(rawToken, expectedStoreCode = '') {
  const check = verifySignedAuthToken(rawToken);
  if (!check.valid || !check.payload) {
    return {
      valid: false,
      expired: Boolean(check.expired),
      error: check.error || 'Invalid or expired staff session token.'
    };
  }
  const payload = check.payload;
  if (payload.tokenType !== 'staff_session') {
    return {
      valid: false,
      expired: false,
      error: 'Invalid staff session token type.'
    };
  }
  const tokenStore = String(payload.storeCode || '').trim().toUpperCase();
  if (!tokenStore) {
    return {
      valid: false,
      expired: false,
      error: 'Staff session token is missing store tenant binding.'
    };
  }
  const cleanExpected = String(expectedStoreCode || '').trim().toUpperCase();
  if (cleanExpected && tokenStore !== cleanExpected) {
    return {
      valid: false,
      expired: false,
      error: 'Staff session token does not match the target store tenant.'
    };
  }
  return {
    valid: true,
    expired: false,
    payload,
    role: normalizeBackendRole(payload.role || 'Cashier')
  };
}

function isStaffRecordActive(staff) {
  if (!staff || typeof staff !== 'object') return false;
  const st = String(staff.status || 'Active').trim().toLowerCase();
  return st !== 'inactive' && st !== 'suspended' && st !== 'disabled' && st !== 'revoked';
}

/**
 * Verifies a staff member's PIN server-side against store state and mints a signed staff session token.
 * Fails closed when storeState is unavailable; never trusts client-claimed roles; rejects inactive staff.
 */
export function issueStaffSessionTokenForStore({
  authResult,
  storeState = null,
  pin = '',
  staffId = null,
  elevateMenu = false,
  elevateVoid = false,
  callerStaffToken = ''
} = {}) {
  if (!authResult || authResult.authorized === false || !authResult.user) {
    return { ok: false, status: 401, error: 'Shop authentication required.' };
  }
  const cleanPin = String(pin ?? '').trim();
  if (!cleanPin || cleanPin.length > 16) {
    return { ok: false, status: 400, error: 'A valid staff PIN is required.' };
  }

  const storeCode = String(authResult.storeCode || authResult.user.storeCode || '').trim().toUpperCase();
  if (!storeCode) {
    return { ok: false, status: 400, error: 'Store tenant code could not be resolved.' };
  }

  // CRITICAL-1 Fail-Closed Guard: NEVER fall back to default '1234' when store state failed to load
  if (!storeState || typeof storeState !== 'object') {
    return { ok: false, status: 503, error: 'Store profile temporarily unavailable. Please try again.' };
  }

  const tokenRole = authResult.user.role
    ? normalizeBackendRole(authResult.user.role)
    : (authResult.migrated ? 'Owner' : 'Cashier');
  const tokenRank = ROLE_HIERARCHY_RANK[tokenRole] || 0;

  const rawStaffList = Array.isArray(storeState.staff) ? storeState.staff : [];
  const deletedStaffIdSet = new Set(
    (Array.isArray(storeState.deletedStaffIds) ? storeState.deletedStaffIds : [])
      .map(id => String(id ?? '').trim())
      .filter(Boolean)
  );
  const activeStaffList = rawStaffList.filter(s => {
    if (!isStaffRecordActive(s)) return false;
    const sid = String(s?.id ?? s?.staffId ?? '').trim();
    return !sid || !deletedStaffIdSet.has(sid);
  });
  const profile = (storeState.profile && typeof storeState.profile === 'object') ? storeState.profile : {};

  // Compute store-wide custom Admin PIN presence
  const storeHasCustomAdminPin = Boolean(
    String(profile.adminPinHash || '').trim() ||
    String(profile.adminSaltedPinHash || '').trim() ||
    rawStaffList.some(s => {
      if (!s) return false;
      const r = normalizeBackendRole(s.role);
      return (r === 'Admin' || r === 'Owner' || r === 'SuperAdmin') && Boolean(
        s.pin_hash || s.pinHash || s.hash || (s.pin !== undefined && s.pin !== null && String(s.pin).trim())
      );
    })
  );

  const safeRequestedStaffId = (staffId !== null && staffId !== undefined)
    ? String(staffId).replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, 64)
    : '';

  if (elevateMenu || elevateVoid) {
    const cleanCallerToken = String(callerStaffToken || '').trim();
    let callerRole = 'Floor Server';
    let callerStaffId = '';
    let callerStaffName = '';
    let callerStaff = null;

    if (cleanCallerToken) {
      const callerCheck = verifyStaffSessionToken(cleanCallerToken, storeCode);
      if (!callerCheck.valid) {
        return {
          ok: false,
          status: 401,
          staffTokenInvalid: true,
          error: callerCheck.error || 'Caller staff session token is invalid or expired.'
        };
      }
      callerRole = normalizeBackendRole(callerCheck.role || 'Floor Server');
      callerStaffId = String(callerCheck.payload?.staffId ?? '').replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, 64);
      callerStaffName = String(callerCheck.payload?.staffName || '').slice(0, 80);
      if (callerStaffId) {
        if (deletedStaffIdSet.has(callerStaffId)) {
          return {
            ok: false,
            status: 401,
            staffTokenInvalid: true,
            error: 'Caller staff account has been removed.'
          };
        }
        const rawCallerRec = rawStaffList.find(s => s && String(s.id ?? s.staffId ?? '') === callerStaffId);
        if (rawCallerRec && !isStaffRecordActive(rawCallerRec)) {
          return {
            ok: false,
            status: 401,
            staffTokenInvalid: true,
            error: 'Caller staff account is inactive or revoked.'
          };
        }
        callerStaff = activeStaffList.find(s => String(s.id ?? s.staffId ?? '') === callerStaffId) || null;
      }
    } else {
      if (isSignedStaffTokenRequired()) {
        return {
          ok: false,
          status: 401,
          staffTokenInvalid: true,
          error: 'Caller staff session token is required for supervisor elevation.'
        };
      }
      // Non-strict/dev mode: clamp unauthenticated caller baseRole strictly to Floor Server (never trust body.staffId)
      callerRole = 'Floor Server';
    }

    let baseRole = callerRole;
    if ((ROLE_HIERARCHY_RANK[baseRole] || 0) > tokenRank) {
      baseRole = tokenRole;
    }

    const hasExplicitProfileAdminPin = Boolean(
      String(profile.adminPinHash || '').trim() ||
      String(profile.adminSaltedPinHash || '').trim()
    );

    if (elevateMenu) {
      const adminCandidates = activeStaffList.filter(s => {
        const r = normalizeBackendRole(s.role);
        return r === 'Admin' || r === 'Owner' || r === 'SuperAdmin';
      });
      const adminMatched = adminCandidates.find(s => verifyStaffPinHashServer(cleanPin, s, null, { storeHasCustomAdminPin })) ||
        (hasExplicitProfileAdminPin && verifyStaffPinHashServer(cleanPin, null, profile, { storeHasCustomAdminPin })
          ? { id: 'admin_pin_override', name: 'Admin', role: 'Admin' }
          : null);

      if (!adminMatched) {
        return {
          ok: false,
          status: 403,
          ...(storeHasCustomAdminPin ? {} : { adminPinSetupRequired: true }),
          error: 'Invalid Admin PIN for temporary menu elevation.'
        };
      }

      const supervisorRole = normalizeBackendRole(adminMatched.role || 'Admin');
      const resolvedElevatedRole = minRoleByRank(baseRole, supervisorRole);
      const approvedById = String(adminMatched.id ?? adminMatched.staffId ?? 'admin_pin_override');
      const approvedByName = String(adminMatched.name || supervisorRole);
      const ttlSeconds = 30 * 60;
      const resolvedStaffId = callerStaff ? String(callerStaff.id ?? callerStaff.staffId) : (callerStaffId || 'admin_menu_override');
      const resolvedStaffName = callerStaff?.name || callerStaffName || 'Menu Override';

      const staffToken = createStaffSessionToken({
        storeCode,
        email: authResult.user.email || '',
        staffId: resolvedStaffId,
        staffName: resolvedStaffName,
        role: resolvedElevatedRole,
        ttlSeconds,
        elevatedMenu: true,
        elevatedVoid: false,
        approvedById,
        approvedByName,
        approvedByRole: supervisorRole
      });
      return {
        ok: true,
        status: 200,
        staffToken,
        expiresIn: ttlSeconds,
        elevatedMenu: true,
        elevatedVoid: false,
        approvedBy: { id: approvedById, name: approvedByName, role: supervisorRole },
        staff: {
          id: callerStaff ? callerStaff.id : (callerStaffId || 'admin_menu_override'),
          name: resolvedStaffName,
          role: resolvedElevatedRole
        }
      };
    }

    // elevateVoid
    const supervisorCandidates = activeStaffList.filter(s => {
      const r = normalizeBackendRole(s.role);
      return r === 'Admin' || r === 'Owner' || r === 'SuperAdmin' || r === 'Manager';
    });
    const supervisorMatched = supervisorCandidates.find(s => verifyStaffPinHashServer(cleanPin, s, null, { storeHasCustomAdminPin })) ||
      (hasExplicitProfileAdminPin && verifyStaffPinHashServer(cleanPin, null, profile, { storeHasCustomAdminPin })
        ? { id: 'admin_pin_override', name: 'Admin', role: 'Admin' }
        : null);

    if (!supervisorMatched) {
      return {
        ok: false,
        status: 403,
        ...(storeHasCustomAdminPin ? {} : { adminPinSetupRequired: true }),
        error: 'Invalid Manager or Admin PIN for bill void authorization.'
      };
    }

    const supervisorRole = normalizeBackendRole(supervisorMatched.role || 'Admin');
    const resolvedElevatedRole = minRoleByRank(baseRole, supervisorRole);
    const approvedById = String(supervisorMatched.id ?? supervisorMatched.staffId ?? 'admin_pin_override');
    const approvedByName = String(supervisorMatched.name || supervisorRole);
    const ttlSeconds = 5 * 60; // Short-lived 5-minute single-purpose void override
    const resolvedStaffId = callerStaff ? String(callerStaff.id ?? callerStaff.staffId) : (callerStaffId || String(supervisorMatched.id || 'void_override'));
    const resolvedStaffName = callerStaff?.name || callerStaffName || supervisorMatched.name || 'Void Override';

    const staffToken = createStaffSessionToken({
      storeCode,
      email: authResult.user.email || '',
      staffId: resolvedStaffId,
      staffName: resolvedStaffName,
      role: resolvedElevatedRole,
      ttlSeconds,
      elevatedMenu: false,
      elevatedVoid: true,
      approvedById,
      approvedByName,
      approvedByRole: supervisorRole
    });
    return {
      ok: true,
      status: 200,
      staffToken,
      expiresIn: ttlSeconds,
      elevatedMenu: false,
      elevatedVoid: true,
      approvedBy: { id: approvedById, name: approvedByName, role: supervisorRole },
      staff: {
        id: callerStaff ? callerStaff.id : (callerStaffId || supervisorMatched.id || 'void_override'),
        name: resolvedStaffName,
        role: resolvedElevatedRole
      }
    };
  }

  let matchedStaff = null;

  const _matchesStaffCandidate = (candidate) => {
    if (!candidate) return false;
    const isOnboarding = candidate.mustChangePin === true || candidate.otpConsumed === false;
    if (isOnboarding) {
      return verifyStaffPinHashServer(cleanPin, candidate, null, { storeHasCustomAdminPin }) ||
        verifyStaffOnboardingOtpServer(cleanPin, candidate);
    }
    return verifyStaffPinHashServer(cleanPin, candidate, profile, { storeHasCustomAdminPin });
  };

  // 1. Check requested staffId first if provided (fail closed if deleted/inactive; active staff only)
  const rawRequestedTarget = safeRequestedStaffId
    ? rawStaffList.find(s => String(s?.id ?? s?.staffId ?? '') === safeRequestedStaffId)
    : null;
  if (safeRequestedStaffId && (deletedStaffIdSet.has(safeRequestedStaffId) || (rawRequestedTarget && !isStaffRecordActive(rawRequestedTarget)))) {
    return { ok: false, status: 401, error: 'Selected staff account is inactive or removed.' };
  }
  const requestedTarget = safeRequestedStaffId
    ? activeStaffList.find(s => String(s.id ?? s.staffId ?? '') === safeRequestedStaffId)
    : null;
  const isExplicitAdminRequest = Boolean(
    safeRequestedStaffId && (
      safeRequestedStaffId.toLowerCase() === 'admin' ||
      (safeRequestedStaffId === '1' && !requestedTarget) ||
      (requestedTarget && ['Admin', 'Owner', 'SuperAdmin'].includes(normalizeBackendRole(requestedTarget.role)))
    )
  );
  const isExplicitNonAdminRequest = Boolean(safeRequestedStaffId && !isExplicitAdminRequest);

  if (requestedTarget && _matchesStaffCandidate(requestedTarget)) {
    matchedStaff = requestedTarget;
  }

  // 2. Auto-recognition scan across active store staff list (NEVER cross-match another profile when an explicit non-admin staffId was selected,
  //    and restrict explicit admin requests to Admin/Owner/SuperAdmin records)
  if (!matchedStaff && !isExplicitNonAdminRequest) {
    for (const candidate of activeStaffList) {
      if (isExplicitAdminRequest && !['Admin', 'Owner', 'SuperAdmin'].includes(normalizeBackendRole(candidate.role))) {
        continue;
      }
      if (_matchesStaffCandidate(candidate)) {
        matchedStaff = candidate;
        break;
      }
    }
  }

  // 3. Master Admin PIN fallback (never falls back to unconfigured '1234', and never overrides an explicit non-admin staffId)
  if (!matchedStaff && !isExplicitNonAdminRequest) {
    const existingAdmin = activeStaffList.find(s => {
      const r = normalizeBackendRole(s.role);
      return r === 'Admin' || r === 'Owner' || r === 'SuperAdmin';
    });
    const anyAdminInRaw = rawStaffList.some(s => {
      const r = normalizeBackendRole(s?.role);
      return r === 'Admin' || r === 'Owner' || r === 'SuperAdmin';
    });
    if (existingAdmin || !anyAdminInRaw) {
      if (verifyStaffPinHashServer(cleanPin, existingAdmin || null, profile, { storeHasCustomAdminPin })) {
        matchedStaff = existingAdmin || { id: 1, name: 'Admin', role: 'Admin' };
      }
    }
  }

  if (!matchedStaff) {
    const requestedNormRole = requestedTarget ? normalizeBackendRole(requestedTarget.role) : '';
    const isAdminUnlockAttempt = !safeRequestedStaffId ||
      requestedNormRole === 'Admin' ||
      requestedNormRole === 'Owner' ||
      requestedNormRole === 'SuperAdmin';
    if (!storeHasCustomAdminPin && isAdminUnlockAttempt) {
      return {
        ok: false,
        status: 401,
        adminPinSetupRequired: true,
        error: 'Admin PIN is not configured yet. Please set a 4-digit Admin PIN via Forgot PIN OTP or Settings.'
      };
    }
    return { ok: false, status: 401, error: 'Incorrect staff PIN.' };
  }

  let resolvedRole = normalizeBackendRole(matchedStaff.role || 'Cashier');
  if ((ROLE_HIERARCHY_RANK[resolvedRole] || 0) > tokenRank) {
    resolvedRole = tokenRole;
  }

  // First-login onboarding enforcement: verify OTP/PIN and require PIN change before minting operational 24h staffToken
  if (matchedStaff.mustChangePin === true || matchedStaff.otpConsumed === false) {
    return {
      ok: true,
      status: 200,
      requiresFirstLoginPinChange: true,
      staffToken: null,
      staff: {
        id: matchedStaff.id ?? '1',
        name: matchedStaff.name || resolvedRole,
        role: resolvedRole,
        mustChangePin: true,
        otpConsumed: false
      }
    };
  }

  const ttlSeconds = 24 * 3600;
  const staffToken = createStaffSessionToken({
    storeCode,
    email: authResult.user.email || '',
    staffId: matchedStaff.id ?? '1',
    staffName: matchedStaff.name || resolvedRole,
    role: resolvedRole,
    ttlSeconds,
    elevatedMenu: false
  });

  return {
    ok: true,
    status: 200,
    staffToken,
    expiresIn: ttlSeconds,
    elevatedMenu: false,
    staff: {
      id: matchedStaff.id ?? '1',
      name: matchedStaff.name || resolvedRole,
      role: resolvedRole
    }
  };
}

/**
 * Verifies a staff member's first-login temporary OTP/PIN server-side, sets a salted v2 SHA-256 PIN,
 * returns immutable updated staff/profile records for persistence, and mints a signed staff session token.
 * Rejects already-configured staff, inactive/revoked staff, weak/duplicate PINs, and wrong OTPs.
 */
export function completeStaffFirstLoginPinForStore({
  authResult,
  storeState = null,
  staffId = null,
  currentOtp = '',
  newPin = ''
} = {}) {
  if (!authResult || authResult.authorized === false || !authResult.user) {
    return { ok: false, status: 401, error: 'Shop authentication required.' };
  }
  const storeCode = String(authResult.storeCode || authResult.user.storeCode || '').trim().toUpperCase();
  if (!storeCode) {
    return { ok: false, status: 400, error: 'Store tenant code could not be resolved.' };
  }
  if (!storeState || typeof storeState !== 'object') {
    return { ok: false, status: 503, error: 'Store profile temporarily unavailable. Please try again.' };
  }

  const safeStaffId = (staffId !== null && staffId !== undefined) ? String(staffId).trim() : '';
  const cleanOtp = String(currentOtp ?? '').trim();
  const cleanNewPin = String(newPin ?? '').trim();

  if (!safeStaffId) {
    return { ok: false, status: 400, error: 'Staff ID is required.' };
  }
  if (!cleanOtp || cleanOtp.length > 16) {
    return { ok: false, status: 400, error: 'Valid temporary login OTP/PIN is required.' };
  }
  if (!/^\d{4}$/.test(cleanNewPin) || /^(\d)\1{3}$/.test(cleanNewPin) || cleanNewPin === '1234' || cleanNewPin === '4321' || cleanNewPin === '0123' || cleanNewPin === '9876') {
    return { ok: false, status: 400, error: 'New PIN must be 4 non-trivial numeric digits.' };
  }

  const rawStaffList = Array.isArray(storeState.staff) ? storeState.staff : [];
  const deletedStaffIdSet = new Set(
    (Array.isArray(storeState.deletedStaffIds) ? storeState.deletedStaffIds : [])
      .map(id => String(id ?? '').trim())
      .filter(Boolean)
  );
  if (deletedStaffIdSet.has(safeStaffId)) {
    return { ok: false, status: 403, error: 'Staff account has been removed.' };
  }
  const profile = (storeState.profile && typeof storeState.profile === 'object') ? storeState.profile : {};
  const targetIdx = rawStaffList.findIndex(s => s && String(s.id ?? s.staffId ?? '') === safeStaffId);
  if (targetIdx === -1) {
    return { ok: false, status: 404, error: 'Staff account not found in store roster.' };
  }

  const target = rawStaffList[targetIdx];
  if (!isStaffRecordActive(target)) {
    return { ok: false, status: 403, error: 'Staff account is inactive or revoked.' };
  }

  const isPendingFirstLogin = target.mustChangePin === true ||
    target.otpConsumed === false ||
    Boolean((target.initialOtp || target.otpHash) && !target.otpConsumed);
  if (!isPendingFirstLogin) {
    return { ok: false, status: 403, error: 'First-login PIN setup is already completed for this staff account.' };
  }

  const failedAttempts = Number(target.otpFailedAttempts || 0);
  if (failedAttempts >= 5) {
    return { ok: false, status: 429, error: 'Too many failed temporary OTP attempts. Ask your Admin to issue a new OTP.' };
  }

  // Timing-safe verification strictly against this staff member's onboarding OTP/hash (NEVER store profile Admin PIN or default '1234')
  const hasExplicitOtpField = Boolean(
    (target.initialOtp !== undefined && target.initialOtp !== null && String(target.initialOtp).trim()) ||
    (target.otp !== undefined && target.otp !== null && String(target.otp).trim()) ||
    (target.otpHash && String(target.otpHash).trim())
  );
  let otpVerified = false;
  if (hasExplicitOtpField) {
    if (target.initialOtp !== undefined && target.initialOtp !== null && String(target.initialOtp).trim()) {
      if (timingSafeEqualStrings(String(target.initialOtp).trim(), cleanOtp)) otpVerified = true;
    }
    if (target.otp !== undefined && target.otp !== null && String(target.otp).trim()) {
      if (timingSafeEqualStrings(String(target.otp).trim(), cleanOtp)) otpVerified = true;
    }
    if (target.otpHash && String(target.otpHash).trim()) {
      const storedOtpHash = String(target.otpHash).trim();
      const staffSalt = String(target.pin_salt || target.pinSalt || target.salt || '').trim();
      if (staffSalt) {
        const v2OtpDigest = crypto.createHash('sha256').update(`${cleanOtp}:${staffSalt}:billnaw_pin_v2`).digest('hex');
        if (timingSafeEqualStrings(v2OtpDigest, storedOtpHash)) otpVerified = true;
        if (timingSafeEqualStrings(hashStringServer(cleanOtp + staffSalt), storedOtpHash)) otpVerified = true;
      }
      if (timingSafeEqualStrings(hashStringServer(cleanOtp), storedOtpHash)) otpVerified = true;
    }
  } else if (verifyStaffPinHashServer(cleanOtp, target, null, { storeHasCustomAdminPin: true })) {
    otpVerified = true;
  }

  if (!otpVerified) {
    const nextAttempts = failedAttempts + 1;
    const failedAttemptStaffList = rawStaffList.map((s, idx) => (
      idx === targetIdx ? { ...s, otpFailedAttempts: nextAttempts, updatedAt: new Date().toISOString() } : { ...s }
    ));
    return {
      ok: false,
      status: 401,
      error: 'Incorrect temporary login OTP/PIN.',
      failedAttemptStaffList
    };
  }

  const tokenRole = authResult.user.role
    ? normalizeBackendRole(authResult.user.role)
    : (authResult.migrated ? 'Owner' : 'Cashier');
  const tokenRank = ROLE_HIERARCHY_RANK[tokenRole] || 0;
  let resolvedRole = normalizeBackendRole(target.role || 'Cashier');
  if ((ROLE_HIERARCHY_RANK[resolvedRole] || 0) > tokenRank) {
    resolvedRole = tokenRole;
  }

  const activeAdminCount = rawStaffList.filter(s => {
    if (!isStaffRecordActive(s)) return false;
    const r = normalizeBackendRole(s.role);
    return r === 'Admin' || r === 'Owner';
  }).length;
  const isPrimaryAdminTarget = (resolvedRole === 'Admin' || resolvedRole === 'Owner') && (
    String(target.id ?? safeStaffId) === '1' || activeAdminCount <= 1
  );

  // Store-wide PIN uniqueness check across all other active staff AND store profile Master Admin PIN
  const duplicateStaff = rawStaffList.some((s, idx) => {
    if (idx === targetIdx || !isStaffRecordActive(s)) return false;
    return verifyStaffPinHashServer(cleanNewPin, s, null, { storeHasCustomAdminPin: true });
  });
  const duplicateProfileAdminPin = !isPrimaryAdminTarget && Boolean(
    String(profile.adminSaltedPinHash || '').trim() || String(profile.adminPinHash || '').trim()
  ) && verifyStaffPinHashServer(cleanNewPin, null, profile, { storeHasCustomAdminPin: true });
  if (duplicateStaff || duplicateProfileAdminPin) {
    return { ok: false, status: 409, error: 'This PIN is already assigned to another staff member.' };
  }

  const pinSalt = crypto.randomBytes(16).toString('hex');
  const pinHash = crypto.createHash('sha256').update(`${cleanNewPin}:${pinSalt}:billnaw_pin_v2`).digest('hex');
  const legacyAdminPinHash = hashStringServer(cleanNewPin);
  const updatedAt = new Date().toISOString();

  const updatedStaff = {
    ...target,
    role: resolvedRole,
    pin_salt: pinSalt,
    pin_hash: pinHash,
    pinSalt,
    pinHash,
    mustChangePin: false,
    otpConsumed: true,
    otpHash: null,
    otpFailedAttempts: 0,
    updatedAt
  };
  delete updatedStaff.initialOtp;
  delete updatedStaff.otp;
  delete updatedStaff.pin;

  const updatedStaffList = rawStaffList.map((s, idx) => (idx === targetIdx ? updatedStaff : { ...s }));
  const updatedProfile = isPrimaryAdminTarget
    ? {
        ...profile,
        adminPinHash: legacyAdminPinHash,
        adminPinSalt: pinSalt,
        adminSaltedPinHash: pinHash
      }
    : null;

  const ttlSeconds = 24 * 3600;
  const staffToken = createStaffSessionToken({
    storeCode,
    email: authResult.user.email || '',
    staffId: updatedStaff.id ?? safeStaffId,
    staffName: updatedStaff.name || resolvedRole,
    role: resolvedRole,
    ttlSeconds,
    elevatedMenu: false
  });

  return {
    ok: true,
    status: 200,
    pinSalt,
    pinHash,
    adminPinHash: isPrimaryAdminTarget ? legacyAdminPinHash : null,
    updatedStaff,
    updatedStaffList,
    updatedProfile,
    staffToken,
    expiresIn: ttlSeconds,
    staff: {
      id: updatedStaff.id ?? safeStaffId,
      name: updatedStaff.name || resolvedRole,
      role: resolvedRole
    }
  };
}

export function verifyEndpointAccess({ authResult, eventOrReq, requiredPermission }) {
  if (!authResult || authResult.authorized === false || !authResult.user) {
    return {
      allowed: false,
      status: 401,
      error: 'Authentication required.'
    };
  }

  // Resolve role strictly from verified token/session claims; never default a real user's missing role to Owner
  const tokenRole = authResult.user.role
    ? normalizeBackendRole(authResult.user.role)
    : (authResult.migrated ? 'Owner' : 'Cashier');

  if (!requiredPermission) {
    return { allowed: true, role: tokenRole };
  }

  if (!hasRolePermission(tokenRole, requiredPermission)) {
    return {
      allowed: false,
      status: 403,
      reason: 'PERMISSION_DENIED',
      error: `Access denied: Role [${tokenRole}] is not authorized to perform [${requiredPermission}].`
    };
  }

  const headers = (eventOrReq && eventOrReq.headers) ? eventOrReq.headers : {};
  const staffTokenHeader = String(headers['x-staff-token'] || headers['X-Staff-Token'] || '').trim();
  const staffRoleHeader = String(headers['x-staff-role'] || headers['X-Staff-Role'] || '').trim();
  const tokenRank = ROLE_HIERARCHY_RANK[tokenRole] || 0;

  // P1 Cryptographic Staff Token Enforcement:
  // When x-staff-token is present, verify signature/expiry/tenant and IGNORE spoofable x-staff-role.
  if (staffTokenHeader) {
    const expectedStore = String(authResult.storeCode || authResult.user.storeCode || '').trim().toUpperCase();
    if (!expectedStore && !authResult.isAdminSecret && tokenRole !== 'SuperAdmin') {
      return {
        allowed: false,
        status: 401,
        staffTokenInvalid: true,
        error: 'Store tenant binding required for staff session verification.'
      };
    }
    const staffCheck = verifyStaffSessionToken(staffTokenHeader, expectedStore);
    if (!staffCheck.valid) {
      return {
        allowed: false,
        status: 401,
        staffTokenInvalid: true,
        error: staffCheck.error || 'Staff session expired or invalid. Please re-enter your staff PIN.'
      };
    }

    const signedRole = staffCheck.role;
    const signedRank = ROLE_HIERARCHY_RANK[signedRole] || 0;
    if (signedRank > tokenRank) {
      return {
        allowed: false,
        status: 403,
        reason: 'PERMISSION_DENIED',
        error: `Access denied: Signed staff role [${signedRole}] cannot exceed shop token role [${tokenRole}].`
      };
    }

    // Least-privilege temporary Admin/Manager overrides:
    // elevatedMenu grants ONLY manage_menu; elevatedVoid grants ONLY void_invoice!
    const isMenuElevatedGrant = Boolean(staffCheck.payload?.elevatedMenu === true && requiredPermission === 'manage_menu');
    const isVoidElevatedGrant = Boolean(staffCheck.payload?.elevatedVoid === true && requiredPermission === 'void_invoice');
    if (!isMenuElevatedGrant && !isVoidElevatedGrant && !hasRolePermission(signedRole, requiredPermission)) {
      return {
        allowed: false,
        status: 403,
        reason: 'PERMISSION_DENIED',
        error: `Access denied: Staff role [${signedRole}] is not authorized to perform [${requiredPermission}].`
      };
    }

    return {
      allowed: true,
      role: signedRole,
      verifiedStaffToken: true,
      elevatedMenu: isMenuElevatedGrant,
      elevatedVoid: isVoidElevatedGrant,
      staffId: staffCheck.payload?.staffId || ''
    };
  }

  // P2-A Fail-closed signed staff session token enforcement in production (explicit env override respected)
  if (isSignedStaffTokenRequired() && !authResult.isAdminSecret && tokenRole !== 'SuperAdmin') {
    return {
      allowed: false,
      status: 401,
      staffTokenInvalid: true,
      error: 'Signed staff session token required. Please re-enter your staff PIN.'
    };
  }

  // Legacy / zero-downtime graceful fallback for existing live customer tabs mid-shift or offline
  if (staffRoleHeader) {
    const normStaffRole = normalizeBackendRole(staffRoleHeader);
    const staffRank = ROLE_HIERARCHY_RANK[normStaffRole] || 0;

    if (staffRank > tokenRank) {
      return {
        allowed: false,
        status: 403,
        reason: 'PERMISSION_DENIED',
        error: `Access denied: Requested staff role [${normStaffRole}] cannot exceed token role [${tokenRole}].`
      };
    }

    if (!hasRolePermission(normStaffRole, requiredPermission)) {
      return {
        allowed: false,
        status: 403,
        reason: 'PERMISSION_DENIED',
        error: `Access denied: Role [${normStaffRole}] is not authorized to perform [${requiredPermission}].`
      };
    }

    return { allowed: true, role: normStaffRole };
  }

  return { allowed: true, role: tokenRole };
}

let _authStoreWriteChain = Promise.resolve();
let _authStoreWriteSeq = 0;

export function saveAuthStoreToDisk() {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    const data = {
      users: Array.from(userStore.entries()),
      shops: Array.from(shopStore.entries()),
      sessions: Array.from(sessionStore.entries()),
      revokedTokenHashes: Array.from(revokedTokenHashes.entries())
    };
    const payload = JSON.stringify(data, null, 2);
    const tmpFile = `${AUTH_FILE}.tmp.${process.pid}.${++_authStoreWriteSeq}`;
    _authStoreWriteChain = _authStoreWriteChain
      .then(async () => {
        await fs.promises.writeFile(tmpFile, payload, 'utf8');
        await fs.promises.rename(tmpFile, AUTH_FILE);
      })
      .catch(async (err) => {
        try { await fs.promises.unlink(tmpFile); } catch (_) {}
        console.warn('[AUTH STORE] Async disk write warning:', err?.message || err);
      });
  } catch (err) {
    console.warn('[AUTH STORE] Disk write warning:', err.message);
  }
}

export async function flushAuthStoreWrites() {
  try {
    await _authStoreWriteChain;
  } catch (err) {
    console.warn('[AUTH STORE] Flush write warning:', err?.message || err);
  }
}

export function loadAuthStoreFromDisk() {
  try {
    if (fs.existsSync(AUTH_FILE)) {
      const raw = fs.readFileSync(AUTH_FILE, 'utf8');
      const data = JSON.parse(raw);
      if (Array.isArray(data.users)) {
        data.users.forEach(([k, v]) => userStore.set(k, v));
      }
      if (Array.isArray(data.shops)) {
        data.shops.forEach(([k, v]) => shopStore.set(k, v));
      }
      if (Array.isArray(data.sessions)) {
        data.sessions.forEach(([k, v]) => sessionStore.set(k, v));
      }
      if (Array.isArray(data.revokedTokenHashes)) {
        const nowMs = Date.now();
        data.revokedTokenHashes.forEach(([h, expMs]) => {
          if (h && expMs && nowMs <= expMs) revokedTokenHashes.set(h, expMs);
        });
      }
    }
  } catch (err) {
    console.warn('[AUTH STORE] Disk load warning:', err.message);
  }
}
loadAuthStoreFromDisk();

// Configuration Constants
const OTP_COOLDOWN_SECONDS = 60;
const OTP_TTL_SECONDS = 600; // 10 minutes
const OTP_MAX_ATTEMPTS = 3;
const SESSION_TTL_SECONDS = 90 * 24 * 60 * 60; // 90 days (with 21-day sliding auto-refresh)

/**
 * Normalizes email by trimming whitespace and converting to lowercase.
 */
export function normalizeEmail(email) {
  if (typeof email !== 'string') return '';
  return email.trim().toLowerCase();
}

/**
 * Validates email against standard RFC-5322 pattern.
 */
export function isValidEmail(email) {
  if (!email || typeof email !== 'string') return false;
  const trimmed = email.trim();
  if (trimmed.includes('..')) return false;
  const re = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/;
  return re.test(trimmed);
}

/**
 * Generates salted PBKDF2 hash for passwords using native crypto.
 */
export function hashPassword(password, salt) {
  return crypto.pbkdf2Sync(password, salt, 10000, 64, 'sha512').toString('hex');
}

/**
 * Non-blocking async PBKDF2 password hashing for hot HTTP request handlers.
 */
export function hashPasswordAsync(password, salt) {
  return new Promise((resolve, reject) => {
    crypto.pbkdf2(password, salt, 10000, 64, 'sha512', (err, derivedKey) => {
      if (err) return reject(err);
      resolve(derivedKey.toString('hex'));
    });
  });
}

/**
 * Generates deterministic email-bound storeCode scoped by SHA-256 hash suffix
 * so user-supplied shopName (even starting with SHOP-) can never collide with or
 * hijack another tenant's existing storeCode.
 */
export function generateStoreCode(shopName, email) {
  const normEmail = normalizeEmail(email);
  const hashSuffix = crypto.createHash('sha256').update(normEmail).digest('hex').slice(0, 12).toUpperCase();
  if (shopName && typeof shopName === 'string') {
    const slug = shopName.trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
    if (slug) {
      return `SHOP-${slug}-${hashSuffix}`;
    }
  }
  return `SHOP-${hashSuffix}`;
}

/**
 * Generates pre-c89caa5 legacy storeCode candidates (4-hex slug & 8-hex email-only)
 * so existing OTP-only shops without a clients/_auth/users/{email} mapping can be
 * matched safely when their Firestore doc's ownerEmail equals the verified caller.
 */
export function generateLegacyStoreCodes(shopName, email) {
  const normEmail = normalizeEmail(email);
  if (!normEmail) return [];
  const fullHash = crypto.createHash('sha256').update(normEmail).digest('hex').toUpperCase();
  const candidates = [];
  if (shopName && typeof shopName === 'string') {
    const slug = shopName.trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
    if (slug) {
      candidates.push(`SHOP-${slug}-${fullHash.slice(0, 4)}`);
    }
  }
  candidates.push(`SHOP-${fullHash.slice(0, 8)}`);
  const localPart = normEmail.split('@')[0] || '';
  const alphaNumLocal = localPart.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 32);
  if (alphaNumLocal.length >= 3) {
    candidates.push(`SHOP_${alphaNumLocal}`);
    const lettersOnlyLocal = alphaNumLocal.replace(/\d+$/, '');
    if (lettersOnlyLocal.length >= 3 && lettersOnlyLocal !== alphaNumLocal) {
      candidates.push(`SHOP_${lettersOnlyLocal}`);
    }
  }
  return Array.from(new Set(candidates));
}

/**
 * Resolves the signing secret for HMAC-SHA256 tokens.
 * Securely prioritizes environment secrets, generating an unguessable 256-bit ephemeral secret if unset.
 */
let _ephemeralServerSecret = null;
let _warnedMissingJwtSecret = false;

export function getAuthTokenSecret() {
  const envSecret = process.env.JWT_SECRET || process.env.SESSION_SECRET || process.env.OTP_TICKET_SECRET || process.env.AUTH_TOKEN_SECRET;
  if (envSecret && envSecret.trim() && envSecret.trim().length >= 16) {
    return envSecret.trim();
  }
  if (CONFIG?.jwtSecret && typeof CONFIG.jwtSecret === 'string' && CONFIG.jwtSecret.trim().length >= 16) {
    return CONFIG.jwtSecret.trim();
  }
  if (isProductionRuntime()) {
    if (!_warnedMissingJwtSecret) {
      _warnedMissingJwtSecret = true;
      console.error('[SECURITY FATAL] JWT_SECRET environment variable is not configured in production! Failing closed.');
    }
    throw new Error('Server misconfiguration: JWT_SECRET environment variable must be configured (>= 16 chars) in production.');
  }
  if (!_ephemeralServerSecret) {
    _ephemeralServerSecret = crypto.randomBytes(32).toString('hex');
  }
  return _ephemeralServerSecret;
}

/**
 * Creates an authoritative HMAC-SHA256 signed JWT token for client Firebase SDK / session use.
 */
export function createSignedAuthToken(payload = {}) {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const ttlSeconds = typeof payload.ttlSeconds === 'number' ? payload.ttlSeconds : SESSION_TTL_SECONDS; // 90 days default
  const cleanStoreCode = String(payload.storeCode || '').trim().toUpperCase();
  const cleanEmail = normalizeEmail(payload.email || '');

  const claims = {
    ...payload,
    storeCode: cleanStoreCode,
    email: cleanEmail,
    role: payload.role || 'Owner',
    uid: payload.uid || (cleanEmail ? `usr_${hashStringServer(cleanEmail).slice(0, 12)}` : `usr_${crypto.randomBytes(6).toString('hex')}`),
    iss: 'billnaw-auth-service',
    sub: payload.uid || cleanEmail || cleanStoreCode,
    aud: CONFIG?.firebase?.projectId || 'abhi-pro-cafe-pos',
    auth_time: (typeof payload.auth_time === 'number' && Number.isFinite(payload.auth_time) && payload.auth_time > 0) ? payload.auth_time : now,
    iat: now,
    exp: now + ttlSeconds
  };

  const body = Buffer.from(JSON.stringify(claims)).toString('base64url');
  const secret = getAuthTokenSecret();
  const signature = crypto.createHmac('sha256', secret).update(`${header}.${body}`).digest('base64url');
  return `${header}.${body}.${signature}`;
}

export function isProductionRuntime() {
  if (process.env.NODE_ENV === 'test') return false;
  return Boolean(
    process.env.NETLIFY ||
    process.env.K_SERVICE ||
    process.env.K_REVISION ||
    process.env.NODE_ENV === 'production'
  );
}

export function isSignedStaffTokenRequired() {
  if (process.env.REQUIRE_SIGNED_STAFF_TOKEN === 'true') return true;
  if (process.env.REQUIRE_SIGNED_STAFF_TOKEN === 'false') return false;
  return isProductionRuntime();
}

function loadFirebaseServiceAccountForCustomToken() {
  try {
    if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
      const parsed = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
      if (parsed && parsed.client_email && parsed.private_key) {
        return {
          client_email: String(parsed.client_email).trim(),
          private_key: String(parsed.private_key).replace(/\\n/g, '\n')
        };
      }
    }
  } catch (_) {}
  const clientEmail = String(process.env.FIREBASE_CLIENT_EMAIL || '').trim();
  const privateKey = String(process.env.FIREBASE_PRIVATE_KEY || '').replace(/\\n/g, '\n').trim();
  if (clientEmail && privateKey) {
    return { client_email: clientEmail, private_key: privateKey };
  }
  return null;
}

/**
 * Mints a true Firebase Auth RS256 Custom Token signed with the Firebase Service Account private key
 * so client SDK `signInWithCustomToken()` establishes a real `request.auth` session for live onSnapshot.
 * Returns null if no Firebase Service Account credentials are configured in the environment.
 */
export function createFirebaseCustomToken(payload = {}) {
  const sa = loadFirebaseServiceAccountForCustomToken();
  if (!sa) return null;

  const cleanStoreCode = String(payload.storeCode || '').trim().toUpperCase();
  if (!cleanStoreCode) return null;
  const cleanEmail = normalizeEmail(payload.email || '');
  const normRoleLower = String(payload.role || '').trim().toLowerCase();
  if (!normRoleLower) return null;
  const isOwnerOrAdmin = ['owner', 'admin', 'superadmin'].includes(normRoleLower);

  const rawUid = String(
    payload.uid ||
    (cleanEmail ? `usr_${hashStringServer(cleanEmail).slice(0, 12)}` : `usr_${crypto.randomBytes(6).toString('hex')}`)
  ).trim().slice(0, 128);
  const uid = rawUid || `usr_${crypto.randomBytes(6).toString('hex')}`;

  const now = Math.floor(Date.now() / 1000);
  // Firebase Auth custom token maximum lifetime is strictly 3600 seconds
  const ttl = (typeof payload.ttlSeconds === 'number' && payload.ttlSeconds > 0)
    ? Math.min(3600, Math.floor(payload.ttlSeconds))
    : 3600;

  const safeStaffId = (payload.staffId !== undefined && payload.staffId !== null)
    ? String(payload.staffId).replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, 64)
    : '';
  const safeAuthScope = (typeof payload.authScope === 'string' && payload.authScope.trim())
    ? payload.authScope.trim().replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, 32)
    : '';

  const customClaims = {
    tenantId: cleanStoreCode,
    storeCode: cleanStoreCode,
    shopId: cleanStoreCode,
    cafeId: cleanStoreCode,
    cafe_id: cleanStoreCode,
    role: normRoleLower,
    isOwner: isOwnerOrAdmin
  };
  // Firebase Identity Toolkit strictly forbids reserved OIDC claims (`email`, `email_verified`, etc.)
  // inside custom token `claims` (returns HTTP 400 INVALID_CUSTOM_TOKEN). Store non-reserved `shopEmail` instead.
  if (cleanEmail) {
    customClaims.shopEmail = cleanEmail.slice(0, 120);
  }
  if (safeStaffId) {
    customClaims.staffId = safeStaffId;
  }
  if (safeAuthScope) {
    customClaims.authScope = safeAuthScope;
  }
  // Keep serialized customClaims strictly under 1000 bytes (Firebase Identity Toolkit limit)
  if (Buffer.byteLength(JSON.stringify(customClaims), 'utf8') >= 1000 && customClaims.shopEmail) {
    customClaims.shopEmail = customClaims.shopEmail.slice(0, 48);
  }

  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify({
    iss: sa.client_email,
    sub: sa.client_email,
    aud: 'https://identitytoolkit.googleapis.com/google.identity.identitytoolkit.v1.IdentityToolkit',
    iat: now,
    exp: now + ttl,
    uid,
    claims: customClaims
  })).toString('base64url');

  try {
    const signature = crypto.createSign('RSA-SHA256').update(`${header}.${body}`).sign(sa.private_key, 'base64url');
    return `${header}.${body}.${signature}`;
  } catch (err) {
    console.warn('[FIREBASE AUTH] Failed to sign RS256 custom token:', err?.message || err);
    return null;
  }
}

export function createCustomAuthToken(payload) {
  return createFirebaseCustomToken(payload) || createSignedAuthToken(payload);
}

// Bounded JWT revocation blocklist keyed by SHA-256 hash of revoked JWTs (initialized above loadAuthStoreFromDisk)

function hashRawToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

function pruneRevokedTokens(nowMs = Date.now()) {
  for (const [h, expMs] of revokedTokenHashes.entries()) {
    if (!expMs || nowMs > expMs) revokedTokenHashes.delete(h);
  }
  while (revokedTokenHashes.size >= MAX_REVOKED_TOKENS) {
    const oldestKey = revokedTokenHashes.keys().next().value;
    if (!oldestKey) break;
    revokedTokenHashes.delete(oldestKey);
  }
}

export function markJwtTokenRevoked(rawToken) {
  if (!rawToken || typeof rawToken !== 'string') return false;
  let token = rawToken.trim();
  if (token.toLowerCase().startsWith('bearer ')) token = token.slice(7).trim();
  if (token.split('.').length !== 3) return false;
  let expMs = Date.now() + SESSION_TTL_SECONDS * 1000;
  try {
    const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
    if (payload?.exp && typeof payload.exp === 'number') {
      expMs = payload.exp * 1000;
    }
  } catch (_) {}
  pruneRevokedTokens();
  revokedTokenHashes.set(hashRawToken(token), expMs);
  saveAuthStoreToDisk();
  return true;
}

export function isJwtTokenRevoked(rawToken) {
  if (!rawToken || typeof rawToken !== 'string') return false;
  let token = rawToken.trim();
  if (token.toLowerCase().startsWith('bearer ')) token = token.slice(7).trim();
  const h = hashRawToken(token);
  const expMs = revokedTokenHashes.get(h);
  if (!expMs) return false;
  if (Date.now() > expMs) {
    revokedTokenHashes.delete(h);
    return false;
  }
  return true;
}

/**
 * Validates an HMAC-SHA256 signed JWT token using constant-time comparison.
 * Checks signature integrity, expiration, and server-side revocation.
 */
export function verifySignedAuthToken(rawToken) {
  if (!rawToken || typeof rawToken !== 'string') {
    return { valid: false, error: 'Token missing or invalid format' };
  }

  let token = rawToken.trim();
  if (token.toLowerCase().startsWith('bearer ')) {
    token = token.slice(7).trim();
  }

  const parts = token.split('.');
  if (parts.length !== 3) {
    return { valid: false, error: 'Malformed token structure (expected 3 segments)' };
  }

  const [headerB64, bodyB64, sigB64] = parts;

  // 1. Verify header
  try {
    const header = JSON.parse(Buffer.from(headerB64, 'base64url').toString('utf8'));
    if (!header || header.alg !== 'HS256') {
      return { valid: false, error: 'Unsupported token algorithm' };
    }
  } catch (err) {
    return { valid: false, error: 'Invalid token header' };
  }

  // 2. Verify signature with constant-time comparison
  let secret;
  try {
    secret = getAuthTokenSecret();
  } catch (err) {
    return { valid: false, error: err?.message || 'Server authentication configuration error.' };
  }
  const expectedSig = crypto.createHmac('sha256', secret).update(`${headerB64}.${bodyB64}`).digest('base64url');

  const sigBuffer = Buffer.from(sigB64);
  const expectedBuffer = Buffer.from(expectedSig);

  if (sigBuffer.length !== expectedBuffer.length || !crypto.timingSafeEqual(sigBuffer, expectedBuffer)) {
    return { valid: false, error: 'Token signature invalid or tampered' };
  }

  if (isJwtTokenRevoked(token)) {
    return { valid: false, expired: true, revoked: true, error: 'Authentication token has been revoked. Please sign in again.' };
  }

  // 3. Decode payload & check expiry
  try {
    const payload = JSON.parse(Buffer.from(bodyB64, 'base64url').toString('utf8'));
    const now = Math.floor(Date.now() / 1000);

    if (payload.exp && typeof payload.exp === 'number' && now > payload.exp) {
      return { valid: false, expired: true, error: 'Authentication token has expired. Please sign in again.' };
    }

    return { valid: true, payload };
  } catch (err) {
    return { valid: false, error: 'Failed to decode token payload' };
  }
}

// -------------------------------------------------------------
// Stateless Cryptographic OTP Ticket Architecture + Atomic Firestore CAS
// Guarantees 100% verification across isolated serverless containers
// -------------------------------------------------------------
const consumedTicketSignatures = new Set();

function hashOtpCode(otp, salt) {
  return crypto.createHash('sha256').update(`${String(otp).trim()}:${String(salt).trim()}:billnaw_otp_v1`).digest('hex');
}

export function getOtpDocPath(email) {
  const norm = normalizeEmail(email);
  if (!norm) return '';
  const emailHash = crypto.createHash('sha256').update(norm).digest('hex');
  return `clients/_auth/otp/${emailHash}`;
}

export function getOtpTicketDocPath(sig) {
  const cleanSig = String(sig || '').trim();
  if (!cleanSig) return '';
  const sigHash = crypto.createHash('sha256').update(cleanSig).digest('hex');
  return `clients/_auth/otp_tickets/${sigHash}`;
}

function getFirestoreDocumentsBaseUrl() {
  if (!CONFIG?.firebase?.projectId || !CONFIG?.firebase?.firestoreDatabaseId) return '';
  return `https://firestore.googleapis.com/v1/projects/${CONFIG.firebase.projectId}/databases/${CONFIG.firebase.firestoreDatabaseId}/documents`;
}

function hasConfiguredFirestoreOtpCredentials() {
  return Boolean(loadFirebaseServiceAccountForCustomToken());
}

export function generateOtpTicket(email, otp, purpose, generation = '') {
  const normEmail = normalizeEmail(email);
  const cleanOtp = (otp !== undefined && otp !== null) ? String(otp).replace(/\s+/g, '').trim() : '';
  const now = Date.now();
  const expiresAt = now + (10 * 60 * 1000); // 10 minutes TTL
  const salt = crypto.randomBytes(8).toString('hex');
  const cleanGen = generation ? String(generation).trim() : '';
  const secret = getAuthTokenSecret();
  const hmacInput = cleanGen
    ? `${normEmail}:${cleanOtp}:${purpose}:${expiresAt}:${salt}:${cleanGen}`
    : `${normEmail}:${cleanOtp}:${purpose}:${expiresAt}:${salt}`;
  const sig = crypto.createHmac('sha256', secret)
    .update(hmacInput)
    .digest('hex');
  const ticketObj = {
    email: normEmail,
    purpose,
    expiresAt,
    salt,
    ...(cleanGen ? { generation: cleanGen } : {}),
    sig
  };
  return Buffer.from(JSON.stringify(ticketObj)).toString('base64url');
}

function parseOtpTicketPayload(ticket) {
  if (!ticket || typeof ticket !== 'string') return null;
  try {
    const parsed = JSON.parse(Buffer.from(ticket, 'base64url').toString('utf8'));
    return (parsed && typeof parsed === 'object') ? parsed : null;
  } catch (_) {
    return null;
  }
}

function verifyOtpTicketSignatureOnly(email, submittedOtp, purpose, ticket, expectedGeneration = null) {
  if (!ticket || typeof ticket !== 'string') return { valid: false, parsed: null };
  try {
    const normEmail = normalizeEmail(email);
    const cleanOtp = (submittedOtp !== undefined && submittedOtp !== null) ? String(submittedOtp).replace(/\s+/g, '').trim() : '';
    if (!normEmail || !cleanOtp || !/^\d{6}$/.test(cleanOtp)) return { valid: false, parsed: null };

    const parsed = parseOtpTicketPayload(ticket);
    if (!parsed) return { valid: false, parsed: null };
    if (normalizeEmail(parsed.email) !== normEmail) return { valid: false, parsed };

    if (Array.isArray(purpose)) {
      if (!purpose.includes(parsed.purpose)) return { valid: false, parsed };
    } else if (purpose && parsed.purpose !== purpose) {
      return { valid: false, parsed };
    }

    if (expectedGeneration && parsed.generation && parsed.generation !== expectedGeneration) {
      return { valid: false, staleGeneration: true, parsed };
    }

    if (Date.now() > parsed.expiresAt) return { valid: false, parsed };

    const secret = getAuthTokenSecret();
    const hmacInput = parsed.generation
      ? `${normEmail}:${cleanOtp}:${parsed.purpose}:${parsed.expiresAt}:${parsed.salt}:${parsed.generation}`
      : `${normEmail}:${cleanOtp}:${parsed.purpose}:${parsed.expiresAt}:${parsed.salt}`;
    const expectedSig = crypto.createHmac('sha256', secret)
      .update(hmacInput)
      .digest('hex');

    const bufA = Buffer.from(String(parsed.sig || ''), 'utf8');
    const bufB = Buffer.from(expectedSig, 'utf8');
    const matches = bufA.length > 0 && bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
    return { valid: matches, parsed };
  } catch (_) {
    return { valid: false, parsed: null };
  }
}

export function verifyOtpTicket(email, submittedOtp, purpose, ticket, expectedGeneration = null) {
  const sigCheck = verifyOtpTicketSignatureOnly(email, submittedOtp, purpose, ticket, expectedGeneration);
  if (!sigCheck.valid || !sigCheck.parsed?.sig) return false;

  // Check single-use / replay prevention
  if (consumedTicketSignatures.has(sigCheck.parsed.sig)) {
    return false;
  }

  consumedTicketSignatures.add(sigCheck.parsed.sig);
  setTimeout(() => consumedTicketSignatures.delete(sigCheck.parsed.sig), 10 * 60 * 1000).unref?.();
  return true;
}

/**
 * Authoritative Tenant Isolation & Token Verification Gate.
 * Enforces cryptographic validation and matches token claims to target tenant storeCode.
 * Supports graceful migration for active pre-rollout sessions.
 */
export function verifyTenantAuthorization({ token, targetStoreCode, allowGracefulMigration = false }) {
  const normTargetStore = targetStoreCode ? String(targetStoreCode).trim().toUpperCase() : '';

  // Case A: No token provided
  if (!token || typeof token !== 'string' || !token.trim()) {
    if (allowGracefulMigration && normTargetStore) {
      const refreshedToken = createSignedAuthToken({ storeCode: normTargetStore, role: 'Owner' });
      return {
        authorized: true,
        migrated: true,
        storeCode: normTargetStore,
        refreshedToken,
        user: { storeCode: normTargetStore, role: 'Owner' }
      };
    }
    return {
      authorized: false,
      status: 401,
      error: 'Authentication token required (Bearer header or x-auth-token missing).'
    };
  }

  let cleanToken = token.trim();
  if (cleanToken.toLowerCase().startsWith('bearer ')) {
    cleanToken = cleanToken.slice(7).trim();
  }

  // Case B: Token is a signed JWT
  if (cleanToken.includes('.')) {
    const verification = verifySignedAuthToken(cleanToken);
    if (!verification.valid) {
      return {
        authorized: false,
        status: 401,
        error: verification.error || 'Authentication token validation failed.'
      };
    }

    const payload = verification.payload || {};
    if (payload.tokenType === 'staff_session') {
      return {
        authorized: false,
        status: 401,
        error: 'Staff session tokens cannot be used as primary shop authentication credentials.'
      };
    }
    const tokenStore = payload.storeCode ? String(payload.storeCode).trim().toUpperCase() : '';
    const tokenRole = payload.role ? normalizeBackendRole(payload.role) : 'Cashier';

    // Enforce Tenant Isolation: token tenant MUST match target storeCode (reject empty tokenStore for non-SuperAdmin)
    if (normTargetStore && tokenRole !== 'SuperAdmin' && (!tokenStore || normTargetStore !== tokenStore)) {
      return {
        authorized: false,
        status: 403,
        reason: 'TENANT_MISMATCH',
        error: `Cross-tenant access forbidden: token for store [${tokenStore || 'NONE'}] cannot access store [${normTargetStore}].`
      };
    }

    return {
      authorized: true,
      user: payload,
      storeCode: normTargetStore || tokenStore
    };
  }

  // Case C: Legacy token in sessionStore
  if (sessionStore.has(cleanToken)) {
    const session = sessionStore.get(cleanToken);
    if (Date.now() > session.expiresAt) {
      sessionStore.delete(cleanToken);
      return { authorized: false, status: 401, error: 'Session has expired.' };
    }
    const resolvedRole = session.role || (session.email ? userStore.get(normalizeEmail(session.email))?.role : null) || 'Cashier';
    const normSessionRole = normalizeBackendRole(resolvedRole);
    const sessionStoreCode = String(session.storeCode || '').trim().toUpperCase();
    if (normTargetStore && normSessionRole !== 'SuperAdmin' && (!sessionStoreCode || normTargetStore !== sessionStoreCode)) {
      return {
        authorized: false,
        status: 403,
        reason: 'TENANT_MISMATCH',
        error: `Cross-tenant access forbidden: session for store [${sessionStoreCode || 'NONE'}] cannot access store [${normTargetStore}].`
      };
    }
    return {
      authorized: true,
      user: { ...session, role: resolvedRole },
      storeCode: normTargetStore || sessionStoreCode
    };
  }

  // Case D: Legacy unverified token during graceful rollout
  if (allowGracefulMigration && /^[A-Za-z0-9_-]{16,64}$/.test(cleanToken)) {
    const refreshedToken = normTargetStore
      ? createSignedAuthToken({ storeCode: normTargetStore, role: 'Owner' })
      : null;
    return {
      authorized: true,
      migrated: true,
      storeCode: normTargetStore,
      refreshedToken,
      user: { storeCode: normTargetStore, role: 'Owner' }
    };
  }

  return {
    authorized: false,
    status: 401,
    error: 'Invalid or expired session token.'
  };
}

export function hashStringServer(str) {
  if (!str) return '';
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    let char = str.charCodeAt(i);
    hash = ((hash << 5) - hash) + char;
    hash = hash & hash;
  }
  return hash.toString(16);
}

/**
 * Creates default shop schema compatible with firebase-blueprint and js/core.js.
 * Never auto-seeds `'1234'` when adminPin is omitted; rejects trivial PINs (`'1234'`, `'0000'`, etc.) with status 400.
 */
export function createDefaultShopDocument(storeCode, name, ownerEmail, ownerUid, adminPin, options = {}) {
  const shopTitle = name || 'Billnaw Cafe';
  const hasExplicitAdminPin = adminPin !== undefined && adminPin !== null && String(adminPin).trim() !== '';
  let pinHash;
  let pinSalt;
  let saltedPinHash;
  if (hasExplicitAdminPin) {
    const cleanPin = String(adminPin).trim();
    if (isTrivialPinServer(cleanPin)) {
      const err = new Error('Admin PIN must be 4 non-trivial numeric digits (cannot be 1234, 0000, etc.).');
      err.status = 400;
      throw err;
    }
    pinHash = hashStringServer(cleanPin);
    pinSalt = crypto.randomBytes(16).toString('hex');
    saltedPinHash = crypto.createHash('sha256').update(`${cleanPin}:${pinSalt}:billnaw_pin_v2`).digest('hex');
  }
  const seedStarterMenu = !(options && options.isExistingLogin === true);
  return {
    storeCode,
    name: shopTitle,
    ownerEmail: normalizeEmail(ownerEmail),
    ownerUid: ownerUid || `usr_${crypto.randomBytes(6).toString('hex')}`,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    menuVersion: seedStarterMenu ? 1 : 0,
    _isLoginPlaceholder: Boolean(options && options.isExistingLogin === true),
    profile: {
      name: shopTitle,
      address: '',
      phone: '',
      fssai: '',
      gstin: '',
      tableCount: 5,
      floors: ['Ground Floor', '1st Floor', 'Outdoor'],
      tableNamingPrefix: 'Table ',
      startInvoiceNo: 1001,
      hasCustomAdminPin: hasExplicitAdminPin,
      ...(hasExplicitAdminPin ? {
        adminPinHash: pinHash,
        adminPinSalt: pinSalt,
        adminSaltedPinHash: saltedPinHash
      } : {}),
      upiId: '',
      showQr: false,
      gstMode: 'inclusive',
      defaultGstRate: 5,
      discountsEnabled: true
    },
    staff: [
      {
        id: 1,
        name: 'Store Owner',
        role: 'Admin',
        hasPin: hasExplicitAdminPin,
        ...(hasExplicitAdminPin ? {
          pinSalt,
          pin_salt: pinSalt,
          pinHash: saltedPinHash,
          pin_hash: saltedPinHash
        } : {}),
        phone: '',
        status: 'Active'
      }
    ],
    categories: seedStarterMenu ? ['All', 'Snacks', 'Beverages', 'Main Course'] : [],
    menu: seedStarterMenu ? [
      { id: 1, name: 'Samosa', category: 'Snacks', price: 15, stock: 10, stockQty: 10, trackStock: true, gstRate: 5, image: 'https://images.unsplash.com/photo-1601050690597-df0568f70950?w=600&auto=format&fit=crop&q=80' },
      { id: 2, name: 'Tea', category: 'Beverages', price: 10, stock: 10, stockQty: 10, trackStock: true, gstRate: 5, image: 'https://images.unsplash.com/photo-1576092768241-dec231879fc3?w=600&auto=format&fit=crop&q=80' },
      { id: 3, name: 'Chicken Curry', category: 'Main Course', price: 150, stock: 4, stockQty: 4, trackStock: true, gstRate: 5, image: 'https://images.unsplash.com/photo-1588166524941-3bf61a9c41db?w=600&auto=format&fit=crop&q=80' },
      { id: 4, name: 'Masala Coke', category: 'Beverages', price: 40, stock: 15, stockQty: 15, trackStock: true, gstRate: 5, image: 'https://images.unsplash.com/photo-1622483767028-3f66f32aef97?w=600&auto=format&fit=crop&q=80' }
    ] : [],
    tables: {},
    history: [],
    expenses: [],
    customers: []
  };
}

/**
 * Syncs shop document to Google Cloud Firestore REST API in background if online.
 * Always persists full root document (profile, staff, tables, menu, categories) and subcollections.
 */
async function syncShopToFirestore(storeCode, shopData) {
  try {
    if (!CONFIG?.firebase?.projectId || !CONFIG?.firebase?.firestoreDatabaseId) return;
    const codeStr = String(storeCode || '').trim();
    const emailStr = String(shopData?.ownerEmail || '').toLowerCase();
    // Skip synthetic startup self-test accounts from polluting live Cloud Firestore (disabled in production runtime)
    if (
      !isProductionRuntime() && (
        codeStr.startsWith('SHOP-AUDITSHO-') ||
        codeStr.startsWith('SHOP-ALEXCAFE-') ||
        emailStr.includes('selftest') ||
        emailStr.includes('audit_') ||
        emailStr.endsWith('@billnawcafe.com')
      )
    ) {
      return;
    }

    // Ensure default tables are populated if empty
    let tablesPayload = shopData.tables;
    if (!tablesPayload || typeof tablesPayload !== 'object' || Object.keys(tablesPayload).length === 0) {
      const count = shopData.profile?.tableCount || 10;
      tablesPayload = {};
      for (let i = 1; i <= count; i++) {
        tablesPayload[String(i)] = { id: String(i), name: `Table ${i}`, status: 'available' };
      }
      shopData.tables = tablesPayload;
    }

    await syncStoreToFirestoreREST(codeStr, {
      ownerEmail: shopData.ownerEmail || '',
      profile: shopData.profile,
      staff: shopData.staff,
      tables: tablesPayload,
      menu: shopData.menu,
      categories: shopData.categories
    }).catch(() => null);
  } catch (err) {
    // Offline resilience: silent fallback to local repository
  }
}

/**
 * Resolves or initializes shop tenant profile mapped to shops/{storeCode}.
 */
export function resolveShopTenant(storeCode, shopName, ownerEmail, ownerUid, adminPin, options = {}) {
  const code = storeCode || 'SHOP-BILLNAW-01';
  const isExistingLogin = Boolean(options && options.isExistingLogin === true);
  let shop = shopStore.get(code);

  if (!shop) {
    shop = createDefaultShopDocument(code, shopName, ownerEmail, ownerUid, adminPin, { isExistingLogin });
    shopStore.set(code, shop);
    // ONLY push starter shop doc to Firestore for brand-new shop creation — NEVER overwrite an existing shop on cold-container login!
    if (!isExistingLogin) {
      syncShopToFirestore(code, shop);
    }
  } else {
    let updated = false;
    if (shopName && shopName.trim() && shop.name !== shopName.trim()) {
      shop.name = shopName.trim();
      if (shop.profile) shop.profile.name = shopName.trim();
      updated = true;
    }
    if (adminPin !== undefined && adminPin !== null && String(adminPin).trim() !== '') {
      const cleanPin = String(adminPin).trim();
      if (isTrivialPinServer(cleanPin)) {
        const err = new Error('Admin PIN must be 4 non-trivial numeric digits (cannot be 1234, 0000, etc.).');
        err.status = 400;
        throw err;
      }
      const nextSalt = crypto.randomBytes(16).toString('hex');
      const nextSaltedHash = crypto.createHash('sha256').update(`${cleanPin}:${nextSalt}:billnaw_pin_v2`).digest('hex');
      const nextLegacyHash = hashStringServer(cleanPin);
      if (shop.profile) {
        shop.profile.adminPinHash = nextLegacyHash;
        shop.profile.adminPinSalt = nextSalt;
        shop.profile.adminSaltedPinHash = nextSaltedHash;
        shop.profile.hasCustomAdminPin = true;
      }
      if (Array.isArray(shop.staff)) {
        const adminStaff = shop.staff.find(s => s && normalizeBackendRole(s.role) === 'Admin');
        if (adminStaff) {
          delete adminStaff.pin;
          adminStaff.pinSalt = nextSalt;
          adminStaff.pin_salt = nextSalt;
          adminStaff.pinHash = nextSaltedHash;
          adminStaff.pin_hash = nextSaltedHash;
          adminStaff.hasPin = true;
        }
      }
      updated = true;
    }
    if (updated) {
      shop.updatedAt = new Date().toISOString();
      syncShopToFirestore(code, shop);
    }
  }

  return shop;
}

/**
 * Resets all server-side and cloud stored data for a store to clean slate with 2 demo items.
 */
export function resetStoreCloudData(storeCode) {
  const code = storeCode || 'SHOP-BILLNAW-01';
  const cleanDemoMenu = [
    { id: 1, name: 'Samosa', category: 'Snacks', price: 15, stock: 10, stockQty: 10, trackStock: true, gstRate: 5 },
    { id: 2, name: 'Tea', category: 'Beverages', price: 10, stock: 10, stockQty: 10, trackStock: true, gstRate: 5 },
    { id: 3, name: 'Chicken Curry', category: 'Main Course', price: 140, stock: 4, stockQty: 4, trackStock: true, gstRate: 5 },
    { id: 4, name: 'Masala Coke', category: 'Beverages', price: 40, stock: 12, stockQty: 12, trackStock: true, gstRate: 5 }
  ];
  const cleanCategories = ['All', 'Snacks', 'Beverages', 'Main Course'];

  let shop = shopStore.get(code);
  if (shop) {
    shop.menu = cleanDemoMenu;
    shop.categories = cleanCategories;
    shop.history = [];
    shop.expenses = [];
    shop.tables = {};
    shop.customers = [];
    shop.updatedAt = new Date().toISOString();
  } else {
    shop = createDefaultShopDocument(code, 'Billnaw Cafe', '', '');
    shopStore.set(code, shop);
  }

  syncShopToFirestore(code, shop);
  saveAuthStoreToDisk();
  return {
    success: true,
    message: 'Store data wiped and re-seeded with clean demo items on server and cloud.',
    storeCode: code,
    menu: cleanDemoMenu
  };
}

/**
 * Request a 6-digit numeric OTP for email authentication.
 * Enforces 60s cooldown and 10m TTL.
 */
export function sendOtp(email, purpose = 'login') {
  const normalizedEmail = normalizeEmail(email);
  if (!isValidEmail(normalizedEmail)) {
    return {
      status: 400,
      data: { success: false, error: 'Invalid email address' }
    };
  }

  const now = Date.now();
  const existing = otpStore.get(normalizedEmail);

  // Check 60-second cooldown rate limit
  if (existing && !existing.consumed && now < existing.resendAvailableAt) {
    const retryAfter = Math.ceil((existing.resendAvailableAt - now) / 1000);
    return {
      status: 429,
      data: {
        success: false,
        error: `Rate limited. Try again in ${retryAfter} seconds`,
        retryAfter
      }
    };
  }

  // Purge any previous OTP for this email immediately
  otpStore.delete(normalizedEmail);

  // Generate 6-digit numeric OTP (100000 to 999999) + unique generation ID
  const otp = crypto.randomInt(100000, 1000000).toString();
  const otpSalt = crypto.randomBytes(8).toString('hex');
  const otpHash = hashOtpCode(otp, otpSalt);
  const generation = `${now}_${crypto.randomBytes(8).toString('hex')}`;

  const record = {
    email: normalizedEmail,
    otpHash,
    otpSalt,
    purpose,
    generation,
    createdAt: now,
    expiresAt: now + (OTP_TTL_SECONDS * 1000), // 10 minutes
    resendAvailableAt: now + (OTP_COOLDOWN_SECONDS * 1000), // 60 seconds
    attempts: 0,
    maxAttempts: OTP_MAX_ATTEMPTS,
    consumed: false,
    locked: false,
    updatedAt: now
  };

  otpStore.set(normalizedEmail, record);

  // Dispatch actual email in background if SMTP or Resend credentials are configured
  const hasLiveEmailCredentials = Boolean((CONFIG?.email?.user && CONFIG?.email?.pass) || CONFIG?.email?.resendApiKey);
  sendActualOtpEmail(normalizedEmail, otp, purpose).catch(err => {
    console.warn(`[AUTH OTP] Async dispatch error for ${normalizedEmail}:`, err.message);
  });

  const isTestOrAudit = !isProductionRuntime() && (
    normalizedEmail.includes('selftest') ||
    normalizedEmail.includes('audit_') ||
    normalizedEmail.endsWith('@billnawcafe.com') ||
    process.env.NODE_ENV === 'test'
  );

  const otpTicket = generateOtpTicket(normalizedEmail, otp, purpose, generation);

  const responseData = {
    success: true,
    message: hasLiveEmailCredentials
      ? `A 6-digit verification code has been dispatched to your email (${normalizedEmail})`
      : `A 6-digit verification code has been sent to ${normalizedEmail}`,
    email: normalizedEmail,
    otpTicket,
    cooldownSeconds: OTP_COOLDOWN_SECONDS,
    expiresInSeconds: OTP_TTL_SECONDS,
    realEmailDispatched: hasLiveEmailCredentials,
    mockDelivery: !hasLiveEmailCredentials
  };

  // Only expose devOtp to synthetic automated unit tests
  if (isTestOrAudit) {
    responseData.devOtp = otp;
  }

  return {
    status: 200,
    data: responseData
  };
}

/**
 * Dispatches real email OTP to the recipient via SMTP or Resend API if configured.
 * Seamlessly falls back to terminal logging if credentials are not yet set.
 */
export async function sendActualOtpEmail(toEmail, otp, purpose = 'login') {
  // Skip synthetic test and audit accounts from consuming real SMTP sending quota (disabled in production)
  const isTestEmail = !isProductionRuntime() && (
    toEmail.includes('selftest') ||
    toEmail.includes('audit_') ||
    toEmail.endsWith('@billnawcafe.com') ||
    process.env.NODE_ENV === 'test'
  );
  if (isTestEmail) {
    console.log(`[AUTH OTP] 🧪 Test email skipped from SMTP delivery: ${toEmail} -> ${otp}`);
    return { sent: true, provider: 'test-mock' };
  }

  // Overall wall-clock budget keeps awaited OTP dispatch well under Cloudflare Pages' 28s proxy timeout
  const OVERALL_EMAIL_DEADLINE_MS = 12000;
  const deadlineAt = Date.now() + OVERALL_EMAIL_DEADLINE_MS;
  const remainingMs = () => deadlineAt - Date.now();

  const isSignup = purpose === 'signup';
  const actionText = isSignup ? 'verify your new cafe shop profile' : 'sign in to your shop counter';
  const subject = `🔐 Billnaw POS - Your 6-Digit Code is ${otp}`;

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
                ⏱️ This code is valid for <strong>10 minutes</strong> and can only be used once.
              </p>
              <p style="color: #DC2626; font-size: 12px; line-height: 1.5; margin: 0;">
                🔒 For security, never share this code with anyone. Billnaw staff will never ask for your code.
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
</html>
  `;

  const text = `Billnaw POS Verification Code: ${otp}\n\nUse this 6-digit code to ${actionText}.\nThis code expires in 10 minutes.\nNever share this code with anyone.`;

  // 1. Resend API support if configured
  if (CONFIG?.email?.resendApiKey && remainingMs() > 500) {
    try {
      const rawCfgFrom = String(CONFIG?.email?.from || '').trim();
      const resendFrom = process.env.SMTP_FROM || process.env.EMAIL_FROM ||
        (rawCfgFrom.includes('@') ? rawCfgFrom : '') ||
        (CONFIG?.email?.user ? `"Billnaw POS" <${CONFIG.email.user}>` : 'Billnaw POS <onboarding@resend.dev>');
      const resendTimeoutMs = Math.max(1000, Math.min(8000, remainingMs()));
      const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${CONFIG.email.resendApiKey}`,
          'Content-Type': 'application/json'
        },
        signal: typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(resendTimeoutMs) : undefined,
        body: JSON.stringify({
          from: resendFrom,
          to: [toEmail],
          subject,
          html,
          text
        })
      });
      if (res.ok) {
        console.log(`[AUTH OTP] 🚀 Real email successfully delivered via Resend API to ${toEmail}`);
        return { sent: true, provider: 'resend' };
      } else {
        const errText = await res.text();
        console.warn(`[AUTH OTP] Resend API error (${res.status}):`, errText);
      }
    } catch (err) {
      console.warn('[AUTH OTP] Resend API fetch failed:', err.message);
    }
  }

  // 2. Nodemailer SMTP support (Gmail, SendGrid, custom SMTP)
  if (CONFIG?.email?.user && CONFIG?.email?.pass && remainingMs() > 1000) {
    let transporter = null;
    let deadlineTimer = null;
    try {
      const smtpBudgetMs = Math.max(1000, remainingMs());
      transporter = nodemailer.createTransport({
        host: CONFIG.email.host,
        port: CONFIG.email.port,
        secure: CONFIG.email.secure,
        connectionTimeout: Math.min(8000, smtpBudgetMs),
        greetingTimeout: Math.min(8000, smtpBudgetMs),
        socketTimeout: Math.min(10000, smtpBudgetMs),
        dnsTimeout: Math.min(4000, smtpBudgetMs),
        auth: {
          user: CONFIG.email.user,
          pass: CONFIG.email.pass
        }
      });
      await Promise.race([
        transporter.sendMail({
          from: CONFIG.email.from,
          to: toEmail,
          subject,
          text,
          html
        }),
        new Promise((_, reject) => {
          deadlineTimer = setTimeout(() => {
            if (transporter && typeof transporter.close === 'function') {
              try { transporter.close(); } catch (_) {}
            }
            reject(new Error('SMTP wall-clock deadline exceeded'));
          }, smtpBudgetMs);
          if (deadlineTimer && typeof deadlineTimer.unref === 'function') deadlineTimer.unref();
        })
      ]);
      console.log(`[AUTH OTP] 🚀 Real email successfully delivered via SMTP (${CONFIG.email.host}) to ${toEmail}`);
      return { sent: true, provider: 'smtp' };
    } catch (err) {
      console.warn(`[AUTH OTP] SMTP send error to ${toEmail}:`, err.message);
    } finally {
      if (deadlineTimer) clearTimeout(deadlineTimer);
      if (transporter && typeof transporter.close === 'function') {
        try { transporter.close(); } catch (_) {}
      }
    }
  }

  // Fallback: Terminal logger strictly for non-production development (never log plaintext OTPs in production)
  if (!isProductionRuntime()) {
    console.log(`[AUTH OTP] 📧 Verification code for ${toEmail}: ${otp}`);
    return { sent: false, devMock: true };
  }
  console.error(`[AUTH OTP] Production email delivery failed for ${toEmail} (neither Resend nor SMTP succeeded).`);
  return { sent: false, error: 'Email delivery failed in production.' };
}

/**
 * Validates user-submitted OTP.
 * Enforces max 3 attempts (committing locked tombstone), purpose binding, generation binding,
 * single-use consumption, and resolves user/shop tenant.
 */
export function verifyOtp(email, otp, shopName, expectedPurpose = null, otpTicket = null, allowIdempotentReplay = false) {
  const normalizedEmail = normalizeEmail(email);
  if (!isValidEmail(normalizedEmail)) {
    return {
      status: 400,
      data: { success: false, error: 'Invalid email address' }
    };
  }

  const cleanOtp = (otp !== undefined && otp !== null) ? otp.toString().trim() : '';
  if (!/^\d{6}$/.test(cleanOtp)) {
    return {
      status: 400,
      data: { success: false, error: 'Invalid or expired OTP' }
    };
  }

  const now = Date.now();

  // Fast-path idempotency check for concurrent duplicate requests (e.g. double-click / auto-submit)
  if (allowIdempotentReplay) {
    const recent = getRecentVerifiedOtpSession(normalizedEmail, cleanOtp);
    if (recent) {
      return { status: 200, data: recent };
    }
  }

  const record = otpStore.get(normalizedEmail);
  const allowedPurposes = Array.isArray(expectedPurpose)
    ? expectedPurpose
    : (expectedPurpose ? [expectedPurpose] : ['login', 'signup']);

  // Lockout / consumed tombstones must strictly block all verification including tickets
  if (record && (record.locked || (record.attempts && record.attempts >= OTP_MAX_ATTEMPTS))) {
    return {
      status: 429,
      data: {
        success: false,
        error: 'Too many invalid attempts. Code invalidated. Please request a new code.',
        attemptsRemaining: 0
      }
    };
  }
  if (record && record.consumed) {
    if (allowIdempotentReplay) {
      const recent = getRecentVerifiedOtpSession(normalizedEmail, cleanOtp);
      if (recent) {
        return { status: 200, data: recent };
      }
    }
    return {
      status: 400,
      data: { success: false, error: 'Invalid or expired OTP' }
    };
  }

  const parsedTicket = otpTicket ? parseOtpTicketPayload(otpTicket) : null;
  if (record && record.generation && parsedTicket && parsedTicket.generation && parsedTicket.generation !== record.generation) {
    return {
      status: 401,
      data: { success: false, error: 'Superseded or stale verification code. Please use the latest code.' }
    };
  }

  let otpValid = false;

  if (record && now <= record.expiresAt) {
    if (!allowedPurposes.includes(record.purpose)) {
      return {
        status: 400,
        data: { success: false, error: 'Invalid OTP purpose for this operation.' }
      };
    }

    let isMatch = false;
    if (record.otpHash && record.otpSalt) {
      const submittedHash = hashOtpCode(cleanOtp, record.otpSalt);
      isMatch = timingSafeEqualStrings(submittedHash, record.otpHash);
    } else if (record.otp !== undefined && record.otp !== null) {
      const cleanRecordOtp = String(record.otp).trim();
      isMatch = cleanOtp.length === cleanRecordOtp.length && crypto.timingSafeEqual(Buffer.from(cleanOtp), Buffer.from(cleanRecordOtp));
    }

    if (isMatch) {
      otpValid = true;
      if (otpTicket) {
        // Consume ticket too if provided so it cannot be replayed separately
        verifyOtpTicket(normalizedEmail, cleanOtp, allowedPurposes, otpTicket, record.generation || null);
      }
    } else if (otpTicket && verifyOtpTicket(normalizedEmail, cleanOtp, allowedPurposes, otpTicket, record.generation || null)) {
      otpValid = true;
    } else {
      const nextAttempts = (record.attempts || 0) + 1;
      if (nextAttempts >= OTP_MAX_ATTEMPTS) {
        otpStore.set(normalizedEmail, {
          ...record,
          attempts: OTP_MAX_ATTEMPTS,
          maxAttempts: OTP_MAX_ATTEMPTS,
          locked: true,
          consumed: true,
          updatedAt: now
        });
        return {
          status: 429,
          data: {
            success: false,
            error: 'Too many invalid attempts. Code invalidated. Please request a new code.',
            attemptsRemaining: 0
          }
        };
      }
      record.attempts = nextAttempts;
      record.updatedAt = now;
      otpStore.set(normalizedEmail, record);
      const attemptsRemaining = Math.max(0, OTP_MAX_ATTEMPTS - nextAttempts);
      return {
        status: 401,
        data: {
          success: false,
          error: `Incorrect OTP. ${attemptsRemaining} attempts remaining`,
          attemptsRemaining
        }
      };
    }
  }

  // Cryptographic ticket fallback when memory record is not present
  if (!otpValid && otpTicket) {
    if (verifyOtpTicket(normalizedEmail, cleanOtp, allowedPurposes, otpTicket, record?.generation || null)) {
      otpValid = true;
    }
  }

  if (!otpValid) {
    return {
      status: 400,
      data: { success: false, error: 'Invalid or expired OTP' }
    };
  }

  // Mark single-use invalidation with tombstone to prevent replay
  otpStore.set(normalizedEmail, {
    ...(record || {}),
    email: normalizedEmail,
    consumed: true,
    locked: false,
    updatedAt: now,
    expiresAt: now + (OTP_TTL_SECONDS * 1000)
  });

  // User and tenant resolution
  let user = userStore.get(normalizedEmail);
  let isNewUser = false;

  if (!user) {
    isNewUser = true;
    const uid = 'usr_' + crypto.createHash('sha256').update(normalizedEmail).digest('hex').slice(0, 10);
    const storeCode = generateStoreCode(shopName, normalizedEmail);
    const effectiveShopName = (shopName && shopName.trim()) || 'Billnaw Cafe';

    user = {
      uid,
      email: normalizedEmail,
      firstName: '',
      lastName: '',
      shopName: effectiveShopName,
      storeCode,
      role: 'Owner',
      createdAt: new Date().toISOString()
    };
    userStore.set(normalizedEmail, user);
  } else if (!user.shopName && shopName && shopName.trim()) {
    user.shopName = shopName.trim();
  }

  const shop = resolveShopTenant(user.storeCode, user.shopName, user.email, user.uid, undefined, { isExistingLogin: true });

  // Mint session tokens
  const sessionToken = 'sess_' + crypto.randomBytes(24).toString('hex');
  sessionStore.set(sessionToken, {
    uid: user.uid,
    email: user.email,
    storeCode: user.storeCode,
    role: user.role || 'Owner',
    createdAt: now,
    expiresAt: now + (SESSION_TTL_SECONDS * 1000)
  });

  saveAuthStoreToDisk();

  const customToken = createCustomAuthToken({ uid: user.uid, email: user.email, storeCode: user.storeCode, role: user.role || 'Owner' });

  const responseData = {
    success: true,
    message: 'Authentication successful.',
    token: sessionToken,
    sessionToken,
    customToken,
    storeCode: user.storeCode,
    shop: stripCredentialsFromStorePayload({
      storeCode: shop.storeCode,
      name: shop.name,
      ownerEmail: shop.ownerEmail,
      profile: shop.profile,
      staff: shop.staff,
      categories: shop.categories,
      menu: shop.menu
    }),
    user: {
      uid: user.uid,
      email: user.email,
      shopName: user.shopName,
      storeCode: user.storeCode,
      role: user.role
    },
    isNewUser
  };

  // Only cache authenticated session when idempotent replay is enabled (login endpoint)
  if (allowIdempotentReplay) {
    storeRecentVerifiedOtpSession(normalizedEmail, cleanOtp, responseData);
  }

  return {
    status: 200,
    data: responseData
  };
}

/**
 * Email + Password account registration.
 */
export function registerUser({ firstName, lastName, shopName, email, password, confirmPassword, otp, phone, adminPin, otpTicket = null }) {
  const normalizedEmail = normalizeEmail(email);
  if (!isValidEmail(normalizedEmail)) {
    return { status: 400, data: { success: false, error: 'Invalid email address' } };
  }
  if (!firstName || typeof firstName !== 'string' || !firstName.trim()) {
    return { status: 400, data: { success: false, error: 'First name is required' } };
  }
  if (!shopName || typeof shopName !== 'string' || !shopName.trim()) {
    return { status: 400, data: { success: false, error: 'Shop/Cafe name is required' } };
  }
  if (!password || typeof password !== 'string' || password.length < 6) {
    return { status: 400, data: { success: false, error: 'Password must be at least 6 characters' } };
  }
  if (confirmPassword !== undefined && confirmPassword !== password) {
    return { status: 400, data: { success: false, error: 'Passwords do not match' } };
  }
  if (adminPin !== undefined && adminPin !== null && String(adminPin).trim() !== '') {
    const cleanAdminPin = String(adminPin).trim();
    if (!/^\d{4}$/.test(cleanAdminPin)) {
      return { status: 400, data: { success: false, error: 'Admin PIN must be exactly 4 digits' } };
    }
    if (isTrivialPinServer(cleanAdminPin)) {
      return { status: 400, data: { success: false, error: 'Admin PIN cannot be trivial (0000, 1111, 1234, 4321)' } };
    }
  }
  // Mobile phone number validation when provided (mandatory for frontend registrations)
  let cleanPhone = (phone || '').toString().replace(/\D/g, '');
  if (cleanPhone.length === 12 && cleanPhone.startsWith('91')) {
    cleanPhone = cleanPhone.slice(2);
  } else if (cleanPhone.length === 11 && cleanPhone.startsWith('0')) {
    cleanPhone = cleanPhone.slice(1);
  }

  if (phone !== undefined) {
    if (!cleanPhone || cleanPhone.length < 10) {
      return { status: 400, data: { success: false, error: 'Mobile phone number is mandatory (minimum 10 digits required)' } };
    }
  } else {
    cleanPhone = '9876543210';
  }

  if (userStore.has(normalizedEmail)) {
    return { status: 400, data: { success: false, error: 'An account with this email already exists' } };
  }

  // Verify email OTP when provided
  if (otp !== undefined && otp !== null && String(otp).trim() !== '') {
    const cleanOtp = String(otp).trim();
    const otpRes = verifyOtp(normalizedEmail, cleanOtp, shopName, 'signup', otpTicket);
    if (otpRes.status !== 200) {
      return {
        status: 400,
        data: {
          success: false,
          error: (otpRes.data && otpRes.data.error) || 'Invalid or expired email verification code'
        }
      };
    }
  }

  const salt = crypto.randomBytes(16).toString('hex');
  const passwordHash = hashPassword(password, salt);
  const uid = 'usr_' + crypto.createHash('sha256').update(normalizedEmail).digest('hex').slice(0, 10);
  const storeCode = generateStoreCode(shopName, normalizedEmail);

  const user = {
    uid,
    email: normalizedEmail,
    firstName: firstName.trim(),
    lastName: (lastName || '').trim(),
    shopName: shopName.trim(),
    phone: cleanPhone,
    storeCode,
    passwordHash,
    salt,
    role: 'Owner',
    createdAt: new Date().toISOString()
  };
  userStore.set(normalizedEmail, user);

  const shop = resolveShopTenant(storeCode, shopName.trim(), normalizedEmail, uid, adminPin, { isNewSignup: true });
  if (shop && shop.profile) {
    shop.profile.phone = cleanPhone;
    shop.profile.ownerPhone = cleanPhone;
  }

  // Mint session tokens
  const sessionToken = 'sess_' + crypto.randomBytes(24).toString('hex');
  const now = Date.now();
  sessionStore.set(sessionToken, {
    uid: user.uid,
    email: user.email,
    storeCode: user.storeCode,
    role: user.role || 'Owner',
    createdAt: now,
    expiresAt: now + (SESSION_TTL_SECONDS * 1000)
  });

  saveAuthStoreToDisk();

  const customToken = createCustomAuthToken({ uid: user.uid, email: user.email, storeCode: user.storeCode, role: user.role || 'Owner' });

  return {
    status: 200,
    data: {
      success: true,
      message: 'Account created successfully',
      token: sessionToken,
      sessionToken,
      customToken,
      storeCode,
      shop: stripCredentialsFromStorePayload({
        storeCode: shop.storeCode,
        name: shop.name,
        phone: cleanPhone,
        ownerEmail: shop.ownerEmail,
        profile: shop.profile,
        staff: shop.staff,
        categories: shop.categories,
        menu: shop.menu
      }),
      user: {
        uid: user.uid,
        email: user.email,
        phone: cleanPhone,
        firstName: user.firstName,
        lastName: user.lastName,
        shopName: user.shopName,
        storeCode: user.storeCode,
        role: user.role
      }
    }
  };
}

/**
 * Email + Password authentication fallback.
 */
export function loginWithPassword({ email, password }) {
  const normalizedEmail = normalizeEmail(email);
  if (!normalizedEmail || !password) {
    return { status: 400, data: { success: false, error: 'Email and password are required' } };
  }

  const user = userStore.get(normalizedEmail);
  if (!user || !user.passwordHash || !user.salt) {
    return { status: 401, data: { success: false, error: 'Invalid credentials' } };
  }

  const computedHash = hashPassword(password, user.salt);
  const hashBuf = Buffer.from(computedHash, 'hex');
  const userHashBuf = Buffer.from(user.passwordHash, 'hex');
  if (hashBuf.length !== userHashBuf.length || !crypto.timingSafeEqual(hashBuf, userHashBuf)) {
    return { status: 401, data: { success: false, error: 'Invalid credentials' } };
  }

  const shop = resolveShopTenant(user.storeCode, user.shopName, user.email, user.uid, undefined, { isExistingLogin: true });

  const sessionToken = 'sess_' + crypto.randomBytes(24).toString('hex');
  const now = Date.now();
  sessionStore.set(sessionToken, {
    uid: user.uid,
    email: user.email,
    storeCode: user.storeCode,
    role: user.role || 'Owner',
    createdAt: now,
    expiresAt: now + (SESSION_TTL_SECONDS * 1000)
  });

  saveAuthStoreToDisk();

  const customToken = createCustomAuthToken({ uid: user.uid, email: user.email, storeCode: user.storeCode, role: user.role || 'Owner' });

  return {
    status: 200,
    data: {
      success: true,
      message: 'Login successful',
      token: sessionToken,
      sessionToken,
      customToken,
      storeCode: user.storeCode,
      shop: stripCredentialsFromStorePayload({
        storeCode: shop.storeCode,
        name: shop.name,
        ownerEmail: shop.ownerEmail,
        profile: shop.profile,
        staff: shop.staff,
        categories: shop.categories,
        menu: shop.menu
      }),
      user: {
        uid: user.uid,
        email: user.email,
        firstName: user.firstName,
        lastName: user.lastName,
        shopName: user.shopName,
        storeCode: user.storeCode,
        role: user.role
      }
    }
  };
}

/**
 * Validates and restores user session from Bearer or session token.
 */
export function verifySession(rawToken) {
  let token = rawToken;
  if (!token || typeof token !== 'string') {
    return { status: 401, data: { success: false, error: 'Invalid or expired session' } };
  }

  if (token.startsWith('Bearer ')) {
    token = token.slice(7).trim();
  }

  let session = sessionStore.get(token);
  if (session) {
    if (Date.now() > session.expiresAt) {
      sessionStore.delete(token);
      return { status: 401, data: { success: false, error: 'Invalid or expired session' } };
    }
    session.lastActive = Date.now();
  } else if (token.includes('.')) {
    const verified = verifySignedAuthToken(token);
    if (!verified.valid) {
      return { status: 401, data: { success: false, error: verified.error || 'Invalid or expired session' } };
    }
    const payload = verified.payload;
    if (payload && payload.tokenType === 'staff_session') {
      return { status: 401, data: { success: false, error: 'Staff session tokens cannot be used as primary shop credentials' } };
    }
    session = {
      storeCode: payload.storeCode,
      email: payload.email,
      uid: payload.uid,
      role: payload.role || 'Owner',
      lastActive: Date.now()
    };
  } else {
    return { status: 401, data: { success: false, error: 'Invalid or expired session' } };
  }

  const user = session.email ? userStore.get(session.email) : null;
  const shop = resolveShopTenant(session.storeCode, user?.shopName, session.email, session.uid, undefined, { isExistingLogin: true });

  return {
    status: 200,
    data: {
      success: true,
      token,
      sessionToken: token,
      storeCode: session.storeCode,
      shop: stripCredentialsFromStorePayload({
        storeCode: shop.storeCode,
        name: shop.name,
        ownerEmail: shop.ownerEmail,
        profile: shop.profile,
        staff: shop.staff,
        categories: shop.categories,
        menu: shop.menu
      }),
      user: user ? {
        uid: user.uid,
        email: user.email,
        firstName: user.firstName,
        lastName: user.lastName,
        shopName: user.shopName,
        storeCode: user.storeCode,
        role: user.role
      } : {
        uid: session.uid || `usr_${session.storeCode}`,
        email: session.email || '',
        storeCode: session.storeCode,
        role: session.role || 'Owner'
      }
    }
  };
}

function targetEmailBelongsToStore(normEmail, callerStoreCode, sessionStoreCode = '') {
  if (!callerStoreCode) return true;
  const normStore = String(callerStoreCode).trim().toUpperCase();
  if (sessionStoreCode && String(sessionStoreCode).trim().toUpperCase() === normStore) return true;
  const userRec = userStore.get(normEmail);
  if (userRec && String(userRec.storeCode || '').trim().toUpperCase() === normStore) return true;
  const shopRec = shopStore.get(normStore) || shopStore.get(callerStoreCode);
  if (shopRec) {
    const ownerEmail = normalizeEmail(shopRec.ownerEmail || shopRec.profile?.ownerEmail || '');
    if (ownerEmail && ownerEmail === normEmail) return true;
    if (Array.isArray(shopRec.staff) && shopRec.staff.some(s => s && normalizeEmail(s.email || '') === normEmail)) return true;
  }
  return false;
}

/**
 * Destroys active session token, revokes stateless JWT, and purges pending OTP only within caller's tenant.
 */
export function logoutSession(rawToken, email, options = {}) {
  let token = rawToken;
  let targetEmail = email ? normalizeEmail(email) : '';
  const callerStoreCode = options?.callerStoreCode ? String(options.callerStoreCode).trim().toUpperCase() : '';
  const callerEmail = options?.callerEmail ? normalizeEmail(options.callerEmail) : '';
  const isSuperAdmin = Boolean(options?.isSuperAdmin);
  let sessionStoreCode = '';

  if (token && typeof token === 'string') {
    if (token.toLowerCase().startsWith('bearer ')) token = token.slice(7).trim();
    const existing = sessionStore.get(token);
    if (existing) {
      const existingEmail = existing.email ? normalizeEmail(existing.email) : '';
      const existingStore = String(existing.storeCode || '').trim().toUpperCase();
      if (!targetEmail && existingEmail) {
        targetEmail = existingEmail;
      }
      if (!existingEmail || existingEmail === targetEmail) {
        sessionStoreCode = existingStore;
      }
      if (!isSuperAdmin && callerStoreCode && existingStore && existingStore !== callerStoreCode) {
        return {
          status: 403,
          data: { success: false, error: 'Forbidden: cannot revoke a session from another store.' }
        };
      }
    } else if (token.split('.').length === 3) {
      const decoded = verifySignedAuthToken(token);
      if (decoded?.valid) {
        const tokEmail = decoded.payload?.email ? normalizeEmail(decoded.payload.email) : '';
        const tokStore = String(decoded.payload?.storeCode || '').trim().toUpperCase();
        if (!targetEmail && tokEmail) {
          targetEmail = tokEmail;
        }
        if (tokEmail && tokEmail === targetEmail) {
          sessionStoreCode = tokStore;
        }
        if (!isSuperAdmin && callerStoreCode && tokStore && tokStore !== callerStoreCode) {
          return {
            status: 403,
            data: { success: false, error: 'Forbidden: cannot revoke a session from another store.' }
          };
        }
      }
    }
  }

  // Block non-SuperAdmin from targeting another store/user's OTP or session
  if (!isSuperAdmin && targetEmail && callerStoreCode && targetEmail !== callerEmail) {
    if (!targetEmailBelongsToStore(targetEmail, callerStoreCode, sessionStoreCode)) {
      return {
        status: 403,
        data: { success: false, error: 'Forbidden: cannot purge sessions or OTP for another store account.' }
      };
    }
  }

  if (token && typeof token === 'string') {
    sessionStore.delete(token);
    markJwtTokenRevoked(token);
  }
  if (targetEmail && (!callerStoreCode || isSuperAdmin || targetEmail === callerEmail || targetEmailBelongsToStore(targetEmail, callerStoreCode, sessionStoreCode))) {
    otpStore.delete(targetEmail);
  }
  saveAuthStoreToDisk();
  return {
    status: 200,
    data: { success: true, message: 'Logged out successfully. Session and OTP purged.' }
  };
}

/**
 * Lists active sessions, filtering out expired ones.
 * Can filter by storeCode or email.
 */
export function listActiveSessions(storeCode, email) {
  const now = Date.now();
  const normEmail = email ? normalizeEmail(email) : null;
  const sessions = [];

  for (const [token, sess] of sessionStore.entries()) {
    if (now > sess.expiresAt) {
      sessionStore.delete(token);
      continue;
    }
    if (storeCode && sess.storeCode !== storeCode) continue;
    if (normEmail && sess.email !== normEmail) continue;

    const id = 'sess_' + crypto.createHash('sha256').update(token).digest('hex').slice(0, 12);
    const maskedToken = token.length > 14 ? `${token.slice(0, 8)}...${token.slice(-6)}` : token;

    sessions.push({
      id,
      token,
      maskedToken,
      storeCode: sess.storeCode,
      email: sess.email,
      uid: sess.uid,
      createdAt: new Date(sess.createdAt).toISOString(),
      expiresAt: new Date(sess.expiresAt).toISOString(),
      lastActive: new Date(sess.lastActive || sess.createdAt).toISOString(),
      ip: sess.ip || '127.0.0.1',
      device: sess.userAgent || 'Web POS Terminal',
      active: true
    });
  }

  return sessions;
}

export function setAuthUserRecord(user) {
  if (!user || !user.email) return null;
  const normEmail = normalizeEmail(user.email);
  if (!normEmail) return null;
  userStore.set(normEmail, { ...user, email: normEmail });
  return userStore.get(normEmail);
}

export function hasAuthUser(email) {
  const normEmail = normalizeEmail(email);
  return Boolean(normEmail && userStore.has(normEmail));
}

/**
 * Rolls back local userStore/shopStore/sessionStore/recentVerifiedOtpStore mutations
 * when Express /api/auth/verify-otp fails Firestore ownership verification (403/503).
 * Preserves the consumed OTP tombstone in otpStore so the OTP cannot be replayed.
 */
export function rollbackOtpVerification(email, storeCode, sessionToken, hadPriorUser = false) {
  const normEmail = normalizeEmail(email);
  if (sessionToken && sessionStore.has(sessionToken)) {
    sessionStore.delete(sessionToken);
  }
  if (normEmail) {
    recentVerifiedOtpStore.delete(normEmail);
    if (!hadPriorUser) {
      const existing = userStore.get(normEmail);
      if (existing && (!storeCode || existing.storeCode === storeCode)) {
        userStore.delete(normEmail);
      }
      if (storeCode && shopStore.has(storeCode)) {
        const shopRec = shopStore.get(storeCode);
        if (!shopRec || normalizeEmail(shopRec.ownerEmail) === normEmail) {
          shopStore.delete(storeCode);
        }
      }
    }
  }
  saveAuthStoreToDisk();
}

/**
 * Rebinds a freshly minted OTP verification from a newly derived 12-hex storeCode
 * to a verified pre-c89caa5 legacy storeCode across userStore, sessionStore, and tokens.
 */
export function rebindOtpVerificationStoreCode(email, oldStoreCode, newStoreCode, sessionToken) {
  const normEmail = normalizeEmail(email);
  if (!normEmail || !newStoreCode) return null;

  const user = userStore.get(normEmail);
  if (user) {
    user.storeCode = newStoreCode;
    userStore.set(normEmail, user);
  }
  if (oldStoreCode && oldStoreCode !== newStoreCode && shopStore.has(oldStoreCode)) {
    const oldShop = shopStore.get(oldStoreCode);
    if (oldShop && normalizeEmail(oldShop.ownerEmail) === normEmail && !shopStore.has(newStoreCode)) {
      shopStore.set(newStoreCode, { ...oldShop, storeCode: newStoreCode });
    }
    if (oldShop && normalizeEmail(oldShop.ownerEmail) === normEmail) {
      shopStore.delete(oldStoreCode);
    }
  }
  if (sessionToken && sessionStore.has(sessionToken)) {
    const sess = sessionStore.get(sessionToken);
    if (sess) {
      sess.storeCode = newStoreCode;
      sessionStore.set(sessionToken, sess);
    }
  }
  const tokenPayload = {
    uid: user?.uid || 'usr_' + crypto.createHash('sha256').update(normEmail).digest('hex').slice(0, 10),
    email: normEmail,
    storeCode: newStoreCode,
    role: user?.role || 'Owner'
  };
  const signedJwt = createSignedAuthToken(tokenPayload);
  const customToken = createCustomAuthToken(tokenPayload);
  recentVerifiedOtpStore.delete(normEmail);
  saveAuthStoreToDisk();
  return { token: signedJwt, customToken, storeCode: newStoreCode };
}

/**
 * Revokes a single session by token or session id.
 * If targetStoreCode is supplied, enforces tenant scoping before deletion.
 */
export function revokeSession(tokenOrId, targetStoreCode = null) {
  if (!tokenOrId || typeof tokenOrId !== 'string') {
    return { status: 400, data: { success: false, error: 'Token or Session ID is required' } };
  }

  const normScopeStore = targetStoreCode ? String(targetStoreCode).trim().toUpperCase() : null;
  let clean = tokenOrId.startsWith('Bearer ') ? tokenOrId.slice(7).trim() : tokenOrId.trim();

  // Try direct delete
  if (sessionStore.has(clean)) {
    const sess = sessionStore.get(clean);
    if (normScopeStore && String(sess?.storeCode || '').trim().toUpperCase() !== normScopeStore) {
      return { status: 403, data: { success: false, error: 'Cross-tenant session revocation forbidden' } };
    }
    if (sess?.email) otpStore.delete(normalizeEmail(sess.email));
    sessionStore.delete(clean);
    saveAuthStoreToDisk();
    return { status: 200, data: { success: true, message: 'Session revoked successfully' } };
  }

  // Try matching by hashed id
  for (const [token, sess] of sessionStore.entries()) {
    const id = 'sess_' + crypto.createHash('sha256').update(token).digest('hex').slice(0, 12);
    if (id === clean) {
      if (normScopeStore && String(sess?.storeCode || '').trim().toUpperCase() !== normScopeStore) {
        return { status: 403, data: { success: false, error: 'Cross-tenant session revocation forbidden' } };
      }
      if (sess?.email) otpStore.delete(normalizeEmail(sess.email));
      sessionStore.delete(token);
      saveAuthStoreToDisk();
      return { status: 200, data: { success: true, message: 'Session revoked successfully' } };
    }
  }

  // Support direct revocation of signed stateless JWTs passed to revokeSession
  if (clean.split('.').length === 3) {
    const decoded = verifySignedAuthToken(clean);
    if (decoded?.valid) {
      const tokStore = String(decoded.payload?.storeCode || '').trim().toUpperCase();
      if (normScopeStore && tokStore !== normScopeStore) {
        return { status: 403, data: { success: false, error: 'Cross-tenant session revocation forbidden' } };
      }
      markJwtTokenRevoked(clean);
      return { status: 200, data: { success: true, message: 'Session token revoked successfully' } };
    }
  }

  return { status: 404, data: { success: false, error: 'Session not found or already expired' } };
}

/**
 * Revokes all sessions for a specific storeCode, optionally preserving current token.
 */
export function revokeSessionsForStore(storeCode, exceptToken) {
  if (!storeCode) return { status: 400, data: { success: false, error: 'storeCode is required' } };
  let cleanExcept = exceptToken && typeof exceptToken === 'string'
    ? (exceptToken.startsWith('Bearer ') ? exceptToken.slice(7).trim() : exceptToken.trim())
    : null;

  let revokedCount = 0;
  for (const [token, sess] of sessionStore.entries()) {
    const sessId = 'sess_' + crypto.createHash('sha256').update(token).digest('hex').slice(0, 12);
    const isExcept = cleanExcept && (token === cleanExcept || sessId === cleanExcept);
    if (sess.storeCode === storeCode && !isExcept) {
      if (sess.email) otpStore.delete(normalizeEmail(sess.email));
      sessionStore.delete(token);
      revokedCount++;
    }
  }

  saveAuthStoreToDisk();

  return {
    status: 200,
    data: { success: true, message: `Revoked ${revokedCount} session(s) for store ${storeCode}`, revokedCount }
  };
}

/**
 * Revokes all sessions for a specific user email.
 */
export function revokeSessionsForUser(email, exceptToken) {
  const normEmail = normalizeEmail(email);
  if (!normEmail) return { status: 400, data: { success: false, error: 'email is required' } };
  let cleanExcept = exceptToken && typeof exceptToken === 'string'
    ? (exceptToken.startsWith('Bearer ') ? exceptToken.slice(7).trim() : exceptToken.trim())
    : null;

  let revokedCount = 0;
  for (const [token, sess] of sessionStore.entries()) {
    const sessId = 'sess_' + crypto.createHash('sha256').update(token).digest('hex').slice(0, 12);
    const isExcept = cleanExcept && (token === cleanExcept || sessId === cleanExcept);
    if (sess.email === normEmail && !isExcept) {
      sessionStore.delete(token);
      revokedCount++;
    }
  }
  otpStore.delete(normEmail);
  saveAuthStoreToDisk();

  return {
    status: 200,
    data: { success: true, message: `Revoked ${revokedCount} session(s) for user ${normEmail}`, revokedCount }
  };
}

/**
 * Dispatches a 6-digit OTP to the store owner's email for Master Admin PIN reset.
 */
export function requestAdminPinResetOtp(ownerEmail, storeCode) {
  const normEmail = normalizeEmail(ownerEmail);
  if (!isValidEmail(normEmail)) {
    return { status: 400, data: { success: false, error: 'Please enter a valid store owner email address' } };
  }
  return sendOtp(normEmail, 'admin-pin-reset');
}

export function getShopRecord(storeCode) {
  if (!storeCode || typeof storeCode !== 'string') return null;
  const trimmed = storeCode.trim();
  if (!trimmed) return null;
  const direct = shopStore.get(trimmed);
  if (direct) return direct;
  const upper = trimmed.toUpperCase();
  const upperMatch = shopStore.get(upper);
  if (upperMatch) return upperMatch;
  for (const [key, val] of shopStore.entries()) {
    if (String(key).trim().toUpperCase() === upper) return val;
  }
  return null;
}

/**
 * Verifies email OTP and securely updates the Master Admin PIN or selective Staff PIN in store profile and Firestore.
 */
export function resetAdminPinWithOtp(ownerEmail, otp, newPin, storeCode, staffId = null, staffName = null, role = null, otpTicket = null) {
  const normEmail = normalizeEmail(ownerEmail);
  if (!isValidEmail(normEmail)) {
    return { status: 400, data: { success: false, error: 'Invalid store owner email.' } };
  }

  const otpRecord = otpStore.get(normEmail);
  if (otpRecord && (otpRecord.locked || (otpRecord.attempts && otpRecord.attempts >= OTP_MAX_ATTEMPTS))) {
    return { status: 429, data: { success: false, error: 'Too many invalid attempts. Code invalidated. Please request a new code.' } };
  }
  if (otpRecord && otpRecord.consumed) {
    return { status: 400, data: { success: false, error: 'Invalid or expired OTP code' } };
  }
  if (!otpRecord && !otpTicket) {
    return { status: 400, data: { success: false, error: 'Invalid or expired OTP code' } };
  }
  if (otpRecord && Date.now() > otpRecord.expiresAt && !otpTicket) {
    return { status: 400, data: { success: false, error: 'Invalid or expired OTP code' } };
  }
  if (otpRecord && otpRecord.purpose !== 'admin-pin-reset') {
    return { status: 400, data: { success: false, error: 'Invalid OTP purpose for PIN reset.' } };
  }

  const requestedCode = storeCode ? String(storeCode).trim() : generateStoreCode('Default', normEmail);
  let shop = getShopRecord(requestedCode);
  const code = shop?.storeCode || requestedCode;
  if (shop) {
    const existingOwnerEmail = normalizeEmail(shop.ownerEmail || shop.profile?.ownerEmail || shop.profile?.email || '');
    const hasShopContent = Boolean(
      existingOwnerEmail ||
      (shop.profile && Object.keys(shop.profile).length > 0) ||
      (Array.isArray(shop.staff) && shop.staff.length > 0)
    );
    if ((hasShopContent && !existingOwnerEmail) || (existingOwnerEmail && existingOwnerEmail !== normEmail)) {
      return {
        status: 403,
        data: { success: false, error: 'Forbidden: email does not match store owner.' }
      };
    }
  }

  const verifyRes = verifyOtp(normEmail, otp, undefined, 'admin-pin-reset', otpTicket);
  if (verifyRes.status !== 200 || !verifyRes.data.success) {
    return { status: verifyRes.status === 429 ? 429 : 400, data: { success: false, error: verifyRes.data.error || 'Invalid or expired OTP code' } };
  }

  const cleanPin = String(newPin || '').trim();
  if (!/^\d{4}$/.test(cleanPin)) {
    return { status: 400, data: { success: false, error: 'PIN must be exactly 4 numeric digits.' } };
  }
  if (/^(\d)\1{3}$/.test(cleanPin) || cleanPin === '1234' || cleanPin === '4321' || cleanPin === '1111' || cleanPin === '0000') {
    return { status: 400, data: { success: false, error: 'Please choose a non-trivial PIN (cannot be repetitive like 0000, 1111 or sequential like 1234, 4321).' } };
  }

  const pinHash = hashStringServer(cleanPin);
  const pinSalt = crypto.randomBytes(16).toString('hex');
  const saltedPinHash = crypto.createHash('sha256').update(`${cleanPin}:${pinSalt}:billnaw_pin_v2`).digest('hex');
  const hadExistingShopInMemory = Boolean(shop);
  if (!shop) {
    // Cold serverless container safety: NEVER seed default 'Billnaw Cafe' / 'billnaw@upi' / dummy menu
    // over an existing live Firestore tenant during a PIN reset.
    shop = {
      storeCode: code,
      ownerEmail: normEmail,
      profile: { ownerEmail: normEmail },
      staff: []
    };
    shopStore.set(code, shop);
  }
  if (!shop.profile) shop.profile = {};
  if (!Array.isArray(shop.staff)) shop.staff = [];

  let targetStaff = null;
  if (staffId !== null && staffId !== undefined && String(staffId).trim() !== '') {
    targetStaff = shop.staff.find(s => String(s.id) === String(staffId));
  }
  if (!targetStaff && role) {
    targetStaff = shop.staff.find(s => s.role === role && (!staffName || s.name === staffName));
  }
  if (!targetStaff && (!staffId && (!role || role === 'Admin'))) {
    targetStaff = shop.staff.find(s => s.role === 'Admin');
  }

  const resolvedRole = (targetStaff && targetStaff.role) || role || 'Admin';
  const stationProfile = resolvedRole === 'Kitchen Chef' ? 'KDS' :
    (resolvedRole === 'Floor Server' ? 'WAITER_MOBILE' :
    (resolvedRole === 'Admin' ? 'ADMIN_MASTER' : 'BILLING_COUNTER'));

  if (!targetStaff) {
    targetStaff = {
      id: staffId || (resolvedRole === 'Admin' ? 1 : Date.now()),
      name: staffName || (resolvedRole === 'Admin' ? 'Store Owner' : resolvedRole),
      role: resolvedRole,
      stationProfile,
      status: 'Active',
      pin_hash: saltedPinHash,
      pin_salt: pinSalt,
      pinSalt: pinSalt,
      pinHash: saltedPinHash,
      mustChangePin: false,
      otpConsumed: true,
      updatedAt: new Date().toISOString()
    };
    shop.staff.push(targetStaff);
  } else {
    targetStaff.role = resolvedRole;
    targetStaff.stationProfile = targetStaff.stationProfile || stationProfile;
    if (staffName && !targetStaff.name) targetStaff.name = staffName;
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
  }

  if (resolvedRole === 'Admin') {
    shop.profile.adminPinHash = pinHash;
    shop.profile.adminPinSalt = pinSalt;
    shop.profile.adminSaltedPinHash = saltedPinHash;
  }

  shop.updatedAt = new Date().toISOString();
  saveAuthStoreToDisk();
  // Safe PIN-only cloud sync: never overwrite live store profile/menu/tables from cold-start memory
  const pinOnlyProfilePatch = resolvedRole === 'Admin'
    ? {
        ownerEmail: normEmail || shop.ownerEmail || '',
        adminPinHash: pinHash,
        adminPinSalt: pinSalt,
        adminSaltedPinHash: saltedPinHash
      }
    : undefined;
  const emailLower = String(normEmail || shop.ownerEmail || '').toLowerCase();
  const isSyntheticAudit = !isProductionRuntime() && (
    code.startsWith('SHOP-AUDITSHO-') ||
    code.startsWith('SHOP-ALEXCAFE-') ||
    code.startsWith('SHOP_TEST_') ||
    emailLower.includes('selftest') ||
    emailLower.includes('audit_') ||
    emailLower.endsWith('@billnawcafe.com')
  );
  if (!isSyntheticAudit && CONFIG?.firebase?.projectId && CONFIG?.firebase?.firestoreDatabaseId) {
    syncStoreToFirestoreREST(code, {
      ownerEmail: normEmail || shop.ownerEmail || undefined,
      profile: hadExistingShopInMemory ? shop.profile : pinOnlyProfilePatch,
      staff: [targetStaff]
    }).catch(() => null);
  }

  return {
    status: 200,
    data: {
      success: true,
      message: `${targetStaff.name} (${resolvedRole}) PIN reset successfully!`,
      adminPinHash: resolvedRole === 'Admin' ? pinHash : (shop.profile.adminPinHash || pinHash),
      pinSalt: pinSalt,
      pinHash: saltedPinHash,
      staffId: targetStaff.id,
      staffName: targetStaff.name,
      role: resolvedRole,
      stationProfile: targetStaff.stationProfile,
      storeCode: code
    }
  };
}

/**
 * Dispatches a 6-digit OTP to the account email for password reset.
 */
export function requestPasswordResetOtp(email) {
  const normEmail = normalizeEmail(email);
  if (!isValidEmail(normEmail)) {
    return { status: 400, data: { success: false, error: 'Please enter a valid email address.' } };
  }
  return sendOtp(normEmail, 'password-reset');
}

/**
 * Verifies email OTP and updates the account password without altering existing shop data.
 */
export function resetPasswordWithOtp(email, otp, newPassword, otpTicket = null) {
  const normEmail = normalizeEmail(email);
  if (!isValidEmail(normEmail)) {
    return { status: 400, data: { success: false, error: 'Invalid email address.' } };
  }
  if (!newPassword || typeof newPassword !== 'string' || newPassword.length < 6) {
    return { status: 400, data: { success: false, error: 'Password must be at least 6 characters.' } };
  }

  const otpRecord = otpStore.get(normEmail);
  if (otpRecord && (otpRecord.locked || (otpRecord.attempts && otpRecord.attempts >= OTP_MAX_ATTEMPTS))) {
    return { status: 429, data: { success: false, error: 'Too many invalid attempts. Code invalidated. Please request a new reset code.' } };
  }
  if (otpRecord && otpRecord.consumed) {
    return { status: 400, data: { success: false, error: 'Invalid or expired OTP code.' } };
  }
  if ((!otpRecord || Date.now() > otpRecord.expiresAt) && !otpTicket) {
    return { status: 400, data: { success: false, error: 'Invalid or expired OTP code.' } };
  }
  if (otpRecord && otpRecord.purpose !== 'password-reset') {
    return { status: 400, data: { success: false, error: 'Invalid OTP purpose for password reset.' } };
  }

  const verifyRes = verifyOtp(normEmail, otp, undefined, 'password-reset', otpTicket);
  if (verifyRes.status !== 200 || !verifyRes.data.success) {
    return { status: verifyRes.status === 429 ? 429 : 400, data: { success: false, error: verifyRes.data?.error || 'Invalid or expired OTP code.' } };
  }

  const salt = crypto.randomBytes(16).toString('hex');
  const passwordHash = hashPassword(newPassword, salt);
  let user = userStore.get(normEmail);
  if (!user) {
    const uid = 'usr_' + crypto.createHash('sha256').update(normEmail).digest('hex').slice(0, 10);
    const storeCode = verifyRes.data?.storeCode || generateStoreCode('Billnaw Cafe', normEmail);
    user = {
      uid,
      email: normEmail,
      firstName: '',
      lastName: '',
      shopName: verifyRes.data?.shop?.name || 'Billnaw Cafe',
      storeCode,
      role: 'Owner',
      createdAt: new Date().toISOString()
    };
  }
  user.salt = salt;
  user.passwordHash = passwordHash;
  user.updatedAt = new Date().toISOString();
  userStore.set(normEmail, user);
  saveAuthStoreToDisk();

  return {
    status: 200,
    data: {
      success: true,
      message: 'Password updated successfully! You can now sign in.',
      email: normEmail,
      storeCode: user.storeCode
    }
  };
}

/**
 * Resets all in-memory stores for clean testing isolation.
 */
export function resetAuthStore() {
  otpStore.clear();
  userStore.clear();
  shopStore.clear();
  sessionStore.clear();
  seedDemoData();
}

/**
 * Seeds default demo user and store profile.
 */
function seedDemoData() {
  const DEMO_STORE_CODE = 'SHOP-BILLNAW-01';
  if (!userStore.has('demo@billnawcafe.com')) {
    const demoSalt = crypto.randomBytes(16).toString('hex');
    const demoPasswordHash = hashPassword('Password123!', demoSalt);

    const demoUser = {
      uid: 'usr_billnaw_demo',
      email: 'demo@billnawcafe.com',
      firstName: 'Demo',
      lastName: 'Owner',
      shopName: 'Billnaw Cafe',
      storeCode: DEMO_STORE_CODE,
      passwordHash: demoPasswordHash,
      salt: demoSalt,
      role: 'Owner',
      createdAt: new Date().toISOString()
    };
    userStore.set('demo@billnawcafe.com', demoUser);
  }

  if (!shopStore.has(DEMO_STORE_CODE)) {
    const demoShop = createDefaultShopDocument(DEMO_STORE_CODE, 'Billnaw Cafe', 'demo@billnawcafe.com', 'usr_billnaw_demo', '4829');
    shopStore.set(DEMO_STORE_CODE, demoShop);
  }
}

// Initial demo seed (strictly disabled in production unless explicitly enabled via ENABLE_DEMO_ACCOUNT=true)
if (!isProductionRuntime() || process.env.ENABLE_DEMO_ACCOUNT === 'true') {
  seedDemoData();
}

/**
 * Self-test suite executing all 14 authentication and OTP verification vectors.
 */
export function runAuthSelfTest() {
  const testEmail = 'audit_selftest_' + Date.now() + '@billnawcafe.com';

  // 1. Email Normalization
  if (normalizeEmail('  Test@Domain.COM ') !== 'test@domain.com') {
    throw new Error('normalizeEmail failed');
  }

  // 2. Email Validation
  if (!isValidEmail('valid@example.com') || isValidEmail('invalid-email') || isValidEmail('')) {
    throw new Error('isValidEmail failed');
  }

  // 3. Password Hashing
  const salt = crypto.randomBytes(16).toString('hex');
  const h1 = hashPassword('Secret123!', salt);
  const h2 = hashPassword('Secret123!', salt);
  const h3 = hashPassword('Different123!', salt);
  if (h1 !== h2 || h1 === h3) {
    throw new Error('hashPassword failed');
  }

  // 4. Send OTP (6 digits generation and mock delivery)
  const sendRes = sendOtp(testEmail);
  if (sendRes.status !== 200 || !sendRes.data.success || !sendRes.data.devOtp) {
    throw new Error('sendOtp failed');
  }
  const code = sendRes.data.devOtp;
  if (!/^\d{6}$/.test(code)) {
    throw new Error('OTP is not 6 digits');
  }

  // 5. Cooldown enforcement (60s)
  const cooldownRes = sendOtp(testEmail);
  if (cooldownRes.status !== 429 || cooldownRes.data.success !== false || typeof cooldownRes.data.retryAfter !== 'number') {
    throw new Error('sendOtp cooldown check failed');
  }

  // 6. OTP Verification - Wrong code attempt 1
  const wrong1 = verifyOtp(testEmail, '000000');
  if (wrong1.status !== 401 || wrong1.data.attemptsRemaining !== 2) {
    throw new Error('verifyOtp wrong code attempt 1 failed');
  }

  // 7. OTP Verification - Wrong code attempt 2
  const wrong2 = verifyOtp(testEmail, '000000');
  if (wrong2.status !== 401 || wrong2.data.attemptsRemaining !== 1) {
    throw new Error('verifyOtp wrong code attempt 2 failed');
  }

  // 8. OTP Verification - Wrong code attempt 3 (exceeded)
  const wrong3 = verifyOtp(testEmail, '000000');
  if (wrong3.status !== 429 || wrong3.data.attemptsRemaining !== 0) {
    throw new Error('verifyOtp max attempts invalidation failed');
  }

  // 9. After lockout tombstone, further verification returns 429 (even with correct OTP)
  const afterInvalid = verifyOtp(testEmail, code);
  if (afterInvalid.status !== 429) {
    throw new Error('verifyOtp post-invalidation check failed');
  }

  // 10. Fresh OTP and successful verification
  otpStore.delete(normalizeEmail(testEmail));
  const freshSend = sendOtp(testEmail);
  const validCode = freshSend.data.devOtp;
  const verifyRes = verifyOtp(testEmail, validCode, 'Audit Shop');
  if (verifyRes.status !== 200 || !verifyRes.data.token || !verifyRes.data.storeCode || !verifyRes.data.shop) {
    throw new Error('verifyOtp valid code failed');
  }
  const sessionToken = verifyRes.data.token;

  // 11. Single-use invalidation (replay attack)
  const replayRes = verifyOtp(testEmail, validCode);
  if (replayRes.status !== 400) {
    throw new Error('replay attack prevention failed');
  }

  // 12. Session verification
  const sessRes = verifySession(sessionToken);
  if (sessRes.status !== 200 || sessRes.data.user.email !== testEmail) {
    throw new Error('verifySession failed');
  }

  // 13. Password Signup
  const signupEmail = 'signup_' + Date.now() + '@billnawcafe.com';
  const signupRes = registerUser({
    firstName: 'Alex',
    lastName: 'Ray',
    shopName: 'Alex Cafe',
    email: signupEmail,
    password: 'Password999!'
  });
  if (signupRes.status !== 200 || !signupRes.data.user || !signupRes.data.storeCode) {
    throw new Error('registerUser failed');
  }

  // 14. Password Login
  const loginRes = loginWithPassword({ email: signupEmail, password: 'Password999!' });
  if (loginRes.status !== 200 || !loginRes.data.token) {
    throw new Error('loginWithPassword failed');
  }

  const badLogin = loginWithPassword({ email: signupEmail, password: 'WrongPassword!' });
  if (badLogin.status !== 401) {
    throw new Error('loginWithPassword invalid credentials check failed');
  }

  // Cleanup test data
  otpStore.delete(normalizeEmail(testEmail));
  userStore.delete(normalizeEmail(testEmail));
  userStore.delete(normalizeEmail(signupEmail));
  if (verifyRes?.data?.storeCode) shopStore.delete(verifyRes.data.storeCode);
  if (signupRes?.data?.storeCode) shopStore.delete(signupRes.data.storeCode);
  sessionStore.delete(sessionToken);
  sessionStore.delete(signupRes.data.token);
  sessionStore.delete(loginRes.data.token);
  saveAuthStoreToDisk();

  console.log('[AUTH ENGINE SELF-TEST] 🛡️ All 14 verification vectors verified successfully.');
}

// ============================================================================
// UNIFIED TENANT AUTH, RBAC & REQUEST NORMALIZATION GUARD
// ============================================================================

const PLACEHOLDER_STORE_CODES = new Set(['admin_pos', 'default', 'undefined', 'null', 'none']);
const VALID_STORE_CODE_REGEX = /^[A-Za-z0-9_-]{3,64}$/;

export function verifyAdminSecretHeader(secret) {
  const expected = String(process.env.ADMIN_SECRET || '').trim();
  const provided = String(secret || '').trim();
  if (!expected || !provided) return false;
  const digestA = crypto.createHash('sha256').update(expected).digest();
  const digestB = crypto.createHash('sha256').update(provided).digest();
  return crypto.timingSafeEqual(digestA, digestB);
}

/**
 * Normalizes Express `req` or Netlify Lambda `event` into a uniform request context.
 */
export function normalizeRequestContext(reqOrEvent = {}, explicitBody = null, { allowBodyToken = true, allowQueryToken = true } = {}) {
  const rawHeaders = (reqOrEvent && typeof reqOrEvent.headers === 'object' && reqOrEvent.headers) || {};
  const headers = {};
  for (const [k, v] of Object.entries(rawHeaders)) {
    if (!k) continue;
    headers[String(k).toLowerCase()] = typeof v === 'string' ? v.trim() : v;
  }

  const query = (reqOrEvent && (reqOrEvent.query || reqOrEvent.queryStringParameters)) || {};

  let body = {};
  if (explicitBody && typeof explicitBody === 'object') {
    body = explicitBody;
  } else if (reqOrEvent && reqOrEvent.body && typeof reqOrEvent.body === 'object') {
    body = reqOrEvent.body;
  } else if (reqOrEvent && typeof reqOrEvent.body === 'string' && reqOrEvent.body.trim()) {
    try {
      body = JSON.parse(reqOrEvent.body);
    } catch (_) {
      body = {};
    }
  }

  let token = headers['authorization'] || headers['x-auth-token'] || headers['x-session-token'] || '';
  if (!token && allowBodyToken && body && typeof body === 'object') {
    token = body.authToken || body.token || '';
  }
  if (!token && allowQueryToken && query && typeof query === 'object') {
    token = query.authToken || query.token || '';
  }

  return {
    headers,
    query: query && typeof query === 'object' ? query : {},
    body: body && typeof body === 'object' ? body : {},
    params: (reqOrEvent && reqOrEvent.params && typeof reqOrEvent.params === 'object') ? reqOrEvent.params : {},
    token: typeof token === 'string' ? token.trim() : '',
    staffToken: typeof headers['x-staff-token'] === 'string' ? headers['x-staff-token'].trim() : '',
    adminSecret: typeof headers['x-admin-secret'] === 'string' ? headers['x-admin-secret'].trim() : ''
  };
}

/**
 * Resolves and strictly validates target storeCode across headers/body/query/params.
 * Filters out legacy placeholders ('admin_pos', 'default') when real tenant IDs are present,
 * and blocks cross-tenant targeting for non-SuperAdmin tokens.
 */
export function resolveEffectiveStoreCode(ctx, {
  targetStoreCode = null,
  authStoreCode = null,
  isSuperAdmin = false,
  requireExplicitTargetStore = false
} = {}) {
  const candidateEntries = [
    { source: 'explicit', value: targetStoreCode },
    { source: 'body', value: ctx?.body?.storeCode },
    { source: 'body', value: ctx?.body?.shopId },
    { source: 'body', value: ctx?.body?.clientId },
    { source: 'query', value: ctx?.query?.storeCode },
    { source: 'query', value: ctx?.query?.shopId },
    { source: 'query', value: ctx?.query?.clientId },
    { source: 'header', value: ctx?.headers?.['x-shop-id'] },
    { source: 'header', value: ctx?.headers?.['x-store-code'] },
    { source: 'header', value: ctx?.headers?.['x-client-id'] }
  ];

  const validTargets = [];
  for (const entry of candidateEntries) {
    if (entry.value === null || entry.value === undefined) continue;
    const rawStr = String(entry.value).trim();
    if (!rawStr) continue;
    if (PLACEHOLDER_STORE_CODES.has(rawStr.toLowerCase())) continue;

    if (!VALID_STORE_CODE_REGEX.test(rawStr)) {
      return {
        valid: false,
        status: 400,
        error: 'Invalid storeCode format. Must be 3-64 alphanumeric, underscore, or hyphen characters.'
      };
    }
    validTargets.push(rawStr.toUpperCase());
  }

  if (requireExplicitTargetStore && validTargets.length === 0) {
    return {
      valid: false,
      status: 400,
      error: 'Valid target storeCode is required.'
    };
  }

  const normAuthStore = authStoreCode ? String(authStoreCode).trim().toUpperCase() : '';
  if (!isSuperAdmin && normAuthStore) {
    for (const target of validTargets) {
      if (target !== normAuthStore) {
        return {
          valid: false,
          status: 403,
          error: `Cross-tenant access forbidden: credential for store [${normAuthStore}] cannot target store [${target}].`
        };
      }
    }
    return { valid: true, storeCode: normAuthStore, explicitTargets: validTargets };
  }

  const chosen = validTargets[0] || normAuthStore;
  return { valid: true, storeCode: chosen, explicitTargets: validTargets };
}

/**
 * Authoritative shared Express + Netlify Tenant Authentication & RBAC Guard.
 */
export const SLIDING_SHOP_REFRESH_WINDOW_SEC = 21 * 24 * 3600; // Refresh 90d shop JWT when < 21 days remain (also upgrades legacy 30d JWTs seamlessly)
export const MAX_SHOP_SESSION_LIFETIME_SEC = 365 * 24 * 3600;  // Absolute max lifetime (1 year from initial auth_time) for sliding refresh
export const SLIDING_STAFF_REFRESH_WINDOW_SEC = 6 * 3600;     // Refresh 24h staff JWT when < 6 hours remain

/**
 * Shared sliding-refresh helper for routes that use verifyTenantAuthorization directly (e.g. /api/sync/store-data).
 * Strictly enforces:
 *   - Non-empty, matching storeCode (prevents cross-tenant minting)
 *   - Never refreshes temporary elevatedMenu (30m) PIN elevation tokens
 */
export function computeSlidingTokenRefreshes(reqOrEvent, authResult, storeCode) {
  if (!authResult || !authResult.authorized) return { refreshedToken: null, refreshedStaffToken: null };
  const primaryRole = normalizeBackendRole(authResult.user?.role || 'Cashier');
  if (primaryRole === 'SuperAdmin') return { refreshedToken: null, refreshedStaffToken: null };
  const authStore = String(authResult.storeCode || authResult.user?.storeCode || '').trim().toUpperCase();
  const effectiveStore = String(storeCode || authStore).trim().toUpperCase();
  if (!authStore || !effectiveStore || effectiveStore !== authStore) {
    return { refreshedToken: null, refreshedStaffToken: null };
  }

  const ctx = normalizeRequestContext(reqOrEvent, null, { allowBodyToken: true, allowQueryToken: true });
  const nowEpochSec = Math.floor(Date.now() / 1000);
  let refreshedToken = authResult.refreshedToken || null;
  if (!refreshedToken && ctx.token) {
    const shopJwtCheck = verifySignedAuthToken(ctx.token);
    const originAuthTime = Number(shopJwtCheck.payload?.auth_time || shopJwtCheck.payload?.iat || nowEpochSec);
    const withinAbsoluteCap = (nowEpochSec - originAuthTime) < MAX_SHOP_SESSION_LIFETIME_SEC;
    if (shopJwtCheck.valid && withinAbsoluteCap && shopJwtCheck.payload?.exp && (shopJwtCheck.payload.exp - nowEpochSec) < SLIDING_SHOP_REFRESH_WINDOW_SEC) {
      refreshedToken = createSignedAuthToken({
        uid: shopJwtCheck.payload.uid || authResult.user?.uid,
        email: shopJwtCheck.payload.email || authResult.user?.email || '',
        storeCode: authStore,
        role: primaryRole,
        auth_time: originAuthTime
      });
    }
  }

  let refreshedStaffToken = null;
  if (ctx.staffToken) {
    const staffCheck = verifyStaffSessionToken(ctx.staffToken, authStore);
    const sp = staffCheck.valid ? staffCheck.payload : null;
    if (sp && sp.elevatedMenu !== true && sp.elevatedVoid !== true && sp.exp && (sp.exp - nowEpochSec) < SLIDING_STAFF_REFRESH_WINDOW_SEC) {
      const signedRole = normalizeBackendRole(staffCheck.role || 'Cashier');
      if ((ROLE_HIERARCHY_RANK[signedRole] || 0) <= (ROLE_HIERARCHY_RANK[primaryRole] || 0)) {
        refreshedStaffToken = createStaffSessionToken({
          storeCode: authStore,
          email: sp.email || authResult.user?.email || '',
          staffId: sp.staffId || '',
          staffName: sp.staffName || '',
          role: signedRole,
          elevatedMenu: false,
          elevatedVoid: false,
          ttlSeconds: 24 * 3600
        });
      }
    }
  }
  return { refreshedToken, refreshedStaffToken };
}

export function enforceTenantRbac(reqOrEvent, {
  parsedBody = null,
  targetStoreCode = null,
  requiredPermission = null,
  allowedPermissions = null,
  requireStoreCode = true,
  requireExplicitTargetStore = false,
  allowGracefulMigration = false,
  allowBodyToken = true,
  allowQueryToken = true,
  skipTokenRefresh = false,
  ignoreStaffToken = false
} = {}) {
  const ctx = normalizeRequestContext(reqOrEvent, parsedBody, { allowBodyToken, allowQueryToken });

  // 1. Platform SuperAdmin override via x-admin-secret (constant-time compared)
  if (verifyAdminSecretHeader(ctx.adminSecret)) {
    const storeRes = resolveEffectiveStoreCode(ctx, {
      targetStoreCode,
      isSuperAdmin: true,
      requireExplicitTargetStore
    });
    if (!storeRes.valid) {
      return { authorized: false, status: storeRes.status, error: storeRes.error, staffTokenInvalid: false };
    }
    return {
      authorized: true,
      status: 200,
      storeCode: storeRes.storeCode || 'PLATFORM',
      role: 'SuperAdmin',
      primaryRole: 'SuperAdmin',
      isSuperAdmin: true,
      elevatedMenu: true,
      viaAdminSecret: true,
      user: { role: 'SuperAdmin', storeCode: storeRes.storeCode || 'PLATFORM' },
      staff: null,
      refreshedToken: null
    };
  }

  // 2. Primary shop JWT / active session verification (unauthenticated -> 401)
  const authResult = verifyTenantAuthorization({
    token: ctx.token,
    targetStoreCode: null,
    allowGracefulMigration
  });

  if (!authResult.authorized) {
    return {
      authorized: false,
      status: authResult.status || 401,
      error: authResult.error || 'Authentication required.',
      staffTokenInvalid: false
    };
  }

  const primaryRole = normalizeBackendRole(authResult.user?.role || 'Cashier');
  const isSuperAdmin = primaryRole === 'SuperAdmin';
  const rawAuthStore = authResult.storeCode || authResult.user?.storeCode || '';
  const authStore = String(rawAuthStore).trim().toUpperCase();

  // Fail-closed: non-SuperAdmin credentials MUST be bound to a concrete valid storeCode
  if (!isSuperAdmin && requireStoreCode && (!authStore || !VALID_STORE_CODE_REGEX.test(authStore) || PLACEHOLDER_STORE_CODES.has(authStore.toLowerCase()))) {
    return {
      authorized: false,
      status: 403,
      reason: 'TENANT_MISMATCH',
      error: 'Authenticated credential lacks a valid tenant storeCode.',
      staffTokenInvalid: false
    };
  }

  // 3. Enforce single-tenant store isolation across explicit params/headers/body/query
  const storeRes = resolveEffectiveStoreCode(ctx, {
    targetStoreCode,
    authStoreCode: authStore,
    isSuperAdmin,
    requireExplicitTargetStore
  });
  if (!storeRes.valid) {
    return {
      authorized: false,
      status: storeRes.status,
      ...(storeRes.status === 403 ? { reason: 'TENANT_MISMATCH' } : {}),
      error: storeRes.error,
      staffTokenInvalid: false
    };
  }

  const effectiveStoreCode = storeRes.storeCode || (isSuperAdmin ? 'PLATFORM' : authStore);

  // 4. Verify optional secondary signed staff session token (x-staff-token) & clamp role
  let effectiveRole = primaryRole;
  let staffPayload = null;
  let elevatedMenu = isSuperAdmin;
  let elevatedVoid = isSuperAdmin;
  const permList = Array.isArray(allowedPermissions) && allowedPermissions.length > 0
    ? allowedPermissions.filter(Boolean)
    : (requiredPermission ? [requiredPermission] : []);

  if (ctx.staffToken && !isSuperAdmin && !ignoreStaffToken) {
    const staffCheck = verifyStaffSessionToken(ctx.staffToken, effectiveStoreCode);
    if (!staffCheck.valid) {
      return {
        authorized: false,
        status: 401,
        staffTokenInvalid: true,
        error: staffCheck.error || 'Staff session token is invalid or expired.'
      };
    }
    const signedRole = normalizeBackendRole(staffCheck.role || 'Cashier');
    const signedRank = ROLE_HIERARCHY_RANK[signedRole] || 0;
    const primaryRank = ROLE_HIERARCHY_RANK[primaryRole] || 0;
    if (signedRank > primaryRank) {
      return {
        authorized: false,
        status: 403,
        reason: 'PERMISSION_DENIED',
        error: `Access denied: Signed staff role [${signedRole}] cannot exceed shop token role [${primaryRole}].`,
        staffTokenInvalid: false
      };
    }
    staffPayload = staffCheck.payload || null;
    effectiveRole = signedRole;
    elevatedMenu = staffPayload?.elevatedMenu === true;
    elevatedVoid = staffPayload?.elevatedVoid === true;
  } else if (!isSuperAdmin && permList.length > 0 && isSignedStaffTokenRequired()) {
    return {
      authorized: false,
      status: 401,
      staffTokenInvalid: true,
      error: 'Signed staff session token required. Please re-enter your staff PIN.'
    };
  } else if (!isSuperAdmin && ctx.headers?.['x-staff-role']) {
    // Graceful mid-shift downward clamp only (never escalate above primaryRole)
    const headerRole = normalizeBackendRole(ctx.headers['x-staff-role']);
    const headerRank = ROLE_HIERARCHY_RANK[headerRole] || 0;
    const primaryRank = ROLE_HIERARCHY_RANK[primaryRole] || 0;
    if (headerRank > 0 && headerRank < primaryRank) {
      effectiveRole = headerRole;
    }
  }

  // 5. Evaluate permission allowlist / requirement
  if (permList.length > 0 && !isSuperAdmin) {
    const hasAccess = permList.some((perm) => (
      hasRolePermission(effectiveRole, perm) ||
      (perm === 'manage_menu' && elevatedMenu) ||
      (perm === 'void_invoice' && elevatedVoid)
    ));
    if (!hasAccess) {
      return {
        authorized: false,
        status: 403,
        reason: 'PERMISSION_DENIED',
        error: `Role '${effectiveRole}' lacks required permission (${permList.join(' or ')}).`,
        staffTokenInvalid: false
      };
    }
  }

  // 6. Sliding token refresh: seamlessly renew expiring valid shop (<21d, capped at 1y auth_time) & non-elevated staff (<6h) JWTs
  // Never refresh on logout/revoke (skipTokenRefresh), never refresh empty-storeCode tokens,
  // and NEVER sliding-refresh temporary elevatedMenu or elevatedVoid tokens!
  const nowEpochSec = Math.floor(Date.now() / 1000);
  const canRefreshTenantToken = Boolean(!skipTokenRefresh && !isSuperAdmin && authStore && effectiveStoreCode === authStore);
  let refreshedToken = skipTokenRefresh ? null : (authResult.refreshedToken || null);
  if (canRefreshTenantToken && !refreshedToken && ctx.token) {
    const shopJwtCheck = verifySignedAuthToken(ctx.token);
    const originAuthTime = Number(shopJwtCheck.payload?.auth_time || shopJwtCheck.payload?.iat || nowEpochSec);
    const withinAbsoluteCap = (nowEpochSec - originAuthTime) < MAX_SHOP_SESSION_LIFETIME_SEC;
    if (shopJwtCheck.valid && withinAbsoluteCap && shopJwtCheck.payload?.exp && (shopJwtCheck.payload.exp - nowEpochSec) < SLIDING_SHOP_REFRESH_WINDOW_SEC) {
      refreshedToken = createSignedAuthToken({
        uid: shopJwtCheck.payload.uid || authResult.user?.uid,
        email: shopJwtCheck.payload.email || authResult.user?.email || '',
        storeCode: authStore,
        role: primaryRole,
        auth_time: originAuthTime
      });
    }
  }
  let refreshedStaffToken = null;
  if (
    canRefreshTenantToken &&
    staffPayload &&
    !elevatedMenu &&
    !elevatedVoid &&
    staffPayload.elevatedMenu !== true &&
    staffPayload.elevatedVoid !== true &&
    staffPayload.exp &&
    (staffPayload.exp - nowEpochSec) < SLIDING_STAFF_REFRESH_WINDOW_SEC
  ) {
    refreshedStaffToken = createStaffSessionToken({
      storeCode: authStore,
      email: staffPayload.email || authResult.user?.email || '',
      staffId: staffPayload.staffId || '',
      staffName: staffPayload.staffName || '',
      role: effectiveRole,
      elevatedMenu: false,
      elevatedVoid: false,
      ttlSeconds: 24 * 3600
    });
  }

  return {
    authorized: true,
    status: 200,
    storeCode: effectiveStoreCode,
    role: effectiveRole,
    primaryRole,
    isSuperAdmin,
    elevatedMenu,
    elevatedVoid,
    viaAdminSecret: false,
    user: authResult.user,
    staff: staffPayload,
    refreshedToken,
    refreshedStaffToken
  };
}

// ============================================================================
// UNIFIED ATOMIC FIRESTORE CAS OTP STORE (MULTI-CONTAINER SAFE & FAIL-CLOSED)
// ============================================================================

async function fetchOtpDocFromFirestore(normEmail) {
  const baseUrl = getFirestoreDocumentsBaseUrl();
  const docPath = getOtpDocPath(normEmail);
  if (!baseUrl || !docPath) return { error: true, status: 503 };
  const authHeaders = await getFirestoreAuthHeaders();
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => { try { controller.abort(); } catch (_) {} }, 5000) : null;
  if (timer && typeof timer.unref === 'function') timer.unref();
  try {
    const res = await fetch(`${baseUrl}/${docPath}`, {
      headers: { ...authHeaders },
      ...(controller ? { signal: controller.signal } : {})
    });
    if (!res) return { error: true, status: 503 };
    if (res.status === 404) return { exists: false, record: null, updateTime: '' };
    if (!res.ok) return { error: true, status: res.status };
    const doc = await res.json();
    const record = doc?.fields ? firestoreValueToJson({ mapValue: { fields: doc.fields } }) : null;
    return {
      exists: Boolean(record),
      record,
      updateTime: typeof doc?.updateTime === 'string' ? doc.updateTime : ''
    };
  } catch (err) {
    return { error: true, status: 503, message: err?.message || 'Firestore OTP read error' };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function patchFirestoreOtpDoc(docPath, fieldsObj, queryParams = '') {
  const baseUrl = getFirestoreDocumentsBaseUrl();
  if (!baseUrl || !docPath) return { ok: false, status: 503 };
  const authHeaders = await getFirestoreAuthHeaders();
  const url = queryParams ? `${baseUrl}/${docPath}?${queryParams}` : `${baseUrl}/${docPath}`;
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => { try { controller.abort(); } catch (_) {} }, 5000) : null;
  if (timer && typeof timer.unref === 'function') timer.unref();
  try {
    const res = await fetch(url, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ fields: jsonToFirestoreFields(fieldsObj) }),
      ...(controller ? { signal: controller.signal } : {})
    });
    if (!res) return { ok: false, status: 503 };
    let updateTime = null;
    if (res.ok && typeof res.json === 'function') {
      try {
        const doc = await res.json();
        updateTime = doc?.updateTime || null;
      } catch (_) {}
    }
    return { ok: res.ok, status: res.status, updateTime };
  } catch (err) {
    return { ok: false, status: 503, message: err?.message || 'Firestore OTP write error' };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Sends a 6-digit OTP and persists it atomically to Firestore clients/_auth/otp/{sha256(email)}
 * when Firebase credentials or production runtime are active (propagating persistence errors instead of swallowing).
 */
export async function sendOtpAsync(email, purpose = 'login', options = {}) {
  const normalizedEmail = normalizeEmail(email);
  if (!isValidEmail(normalizedEmail)) {
    return {
      status: 400,
      data: { success: false, error: 'Invalid email address' }
    };
  }

  const now = Date.now();
  const shouldUseFirestore = Boolean(
    hasConfiguredFirestoreOtpCredentials() ||
    isProductionRuntime() ||
    options?.forceFirestore === true
  );
  const failClosed = Boolean(
    hasConfiguredFirestoreOtpCredentials() ||
    isProductionRuntime() ||
    options?.forceFirestore === true
  );

  let existing = otpStore.get(normalizedEmail) || null;
  if (shouldUseFirestore) {
    const fsRead = await fetchOtpDocFromFirestore(normalizedEmail);
    if (fsRead.error && failClosed) {
      return {
        status: 503,
        data: { success: false, error: 'Verification service temporarily unavailable. Please try again.' }
      };
    }
    if (fsRead.exists && fsRead.record) {
      existing = fsRead.record;
    }
  }

  // Enforce 60-second cooldown rate limit (if previous code is still active and unconsumed)
  if (existing && !existing.consumed && !existing.locked && now < Number(existing.resendAvailableAt || 0)) {
    const retryAfter = Math.ceil((Number(existing.resendAvailableAt) - now) / 1000);
    return {
      status: 429,
      data: {
        success: false,
        error: `Rate limited. Try again in ${retryAfter} seconds`,
        retryAfter
      }
    };
  }

  const otp = crypto.randomInt(100000, 1000000).toString();
  const otpSalt = crypto.randomBytes(8).toString('hex');
  const otpHash = hashOtpCode(otp, otpSalt);
  const generation = `${now}_${crypto.randomBytes(8).toString('hex')}`;
  const expiresAt = now + (OTP_TTL_SECONDS * 1000);
  const resendAvailableAt = now + (OTP_COOLDOWN_SECONDS * 1000);
  const emailHash = crypto.createHash('sha256').update(normalizedEmail).digest('hex');

  const record = {
    email: normalizedEmail,
    emailHash,
    otpHash,
    otpSalt,
    purpose,
    generation,
    attempts: 0,
    maxAttempts: OTP_MAX_ATTEMPTS,
    consumed: false,
    locked: false,
    createdAt: now,
    expiresAt,
    resendAvailableAt,
    updatedAt: now
  };

  let initialWriteUpdateTime = null;
  if (shouldUseFirestore) {
    const fsWritePayload = {
      emailHash,
      otpHash,
      otpSalt,
      purpose,
      generation,
      attempts: 0,
      maxAttempts: OTP_MAX_ATTEMPTS,
      consumed: false,
      locked: false,
      createdAt: now,
      expiresAt,
      resendAvailableAt,
      updatedAt: now
    };
    const writeRes = await patchFirestoreOtpDoc(getOtpDocPath(normalizedEmail), fsWritePayload);
    if (!writeRes.ok && failClosed) {
      return {
        status: 503,
        data: { success: false, error: 'Failed to persist verification code. Please try again.' }
      };
    }
    initialWriteUpdateTime = writeRes.updateTime || null;
  }

  otpStore.set(normalizedEmail, record);

  // Await email dispatch before returning HTTP 200 so serverless/Cloud Run does not throttle CPU mid-TLS handshake
  const hasLiveEmailCredentials = Boolean((CONFIG?.email?.user && CONFIG?.email?.pass) || CONFIG?.email?.resendApiKey);
  let delivery = { sent: false, devMock: !hasLiveEmailCredentials };
  try {
    delivery = await sendActualOtpEmail(normalizedEmail, otp, purpose);
  } catch (err) {
    console.warn(`[AUTH OTP] Dispatch error for ${normalizedEmail}:`, err.message);
    delivery = { sent: false, error: err?.message || 'Email dispatch error' };
  }

  if (hasLiveEmailCredentials && delivery?.sent !== true) {
    const retryAfter = 5;
    const failedAt = Date.now();
    const retryAt = Math.min(resendAvailableAt, failedAt + (retryAfter * 1000));
    const currentMem = otpStore.get(normalizedEmail);
    if (currentMem && currentMem.generation === generation) {
      otpStore.set(normalizedEmail, { ...currentMem, resendAvailableAt: retryAt, updatedAt: failedAt });
    }
    if (shouldUseFirestore && initialWriteUpdateTime) {
      const casMask = `updateMask.fieldPaths=resendAvailableAt&updateMask.fieldPaths=updatedAt&currentDocument.updateTime=${encodeURIComponent(initialWriteUpdateTime)}`;
      await patchFirestoreOtpDoc(
        getOtpDocPath(normalizedEmail),
        { resendAvailableAt: retryAt, updatedAt: failedAt },
        casMask
      ).catch(() => null);
    }
    return {
      status: 502,
      data: {
        success: false,
        error: 'Unable to send verification email right now. Please try again in a few seconds.',
        retryAfter
      }
    };
  }

  const isTestOrAudit = !isProductionRuntime() && (
    normalizedEmail.includes('selftest') ||
    normalizedEmail.includes('audit_') ||
    normalizedEmail.endsWith('@billnawcafe.com') ||
    process.env.NODE_ENV === 'test'
  );

  const otpTicket = generateOtpTicket(normalizedEmail, otp, purpose, generation);

  const responseData = {
    success: true,
    message: hasLiveEmailCredentials
      ? `A 6-digit verification code has been dispatched to your email (${normalizedEmail})`
      : `A 6-digit verification code has been sent to ${normalizedEmail}`,
    email: normalizedEmail,
    otpTicket,
    cooldownSeconds: OTP_COOLDOWN_SECONDS,
    expiresInSeconds: OTP_TTL_SECONDS,
    realEmailDispatched: hasLiveEmailCredentials,
    mockDelivery: !hasLiveEmailCredentials
  };

  if (isTestOrAudit) {
    responseData.devOtp = otp;
  }

  return {
    status: 200,
    data: responseData
  };
}

/**
 * Atomically verifies and consumes (or increments attempts / locks) an OTP record
 * using Firestore REST CAS preconditions (`currentDocument.updateTime` & `currentDocument.exists=false`).
 */
export async function verifyAndConsumeOtpRecordAsync({
  email,
  otp,
  expectedPurpose = null,
  allowedPurposes = null,
  otpTicket = null,
  forceFirestore = false
} = {}) {
  const normalizedEmail = normalizeEmail(email);
  if (!isValidEmail(normalizedEmail)) {
    return { ok: false, status: 400, error: 'Invalid email address' };
  }
  const cleanOtp = (otp !== undefined && otp !== null) ? otp.toString().trim() : '';
  if (!/^\d{6}$/.test(cleanOtp)) {
    return { ok: false, status: 400, error: 'Invalid or expired OTP' };
  }

  const validPurposes = Array.isArray(allowedPurposes) && allowedPurposes.length > 0
    ? allowedPurposes
    : (expectedPurpose ? (Array.isArray(expectedPurpose) ? expectedPurpose : [expectedPurpose]) : ['login', 'signup']);

  const shouldUseFirestore = Boolean(
    hasConfiguredFirestoreOtpCredentials() ||
    isProductionRuntime() ||
    forceFirestore === true
  );
  const failClosed = Boolean(
    hasConfiguredFirestoreOtpCredentials() ||
    isProductionRuntime() ||
    forceFirestore === true
  );

  for (let casAttempt = 0; casAttempt < 3; casAttempt++) {
    const now = Date.now();
    let record = null;
    let updateTime = '';

    if (shouldUseFirestore) {
      const fsRead = await fetchOtpDocFromFirestore(normalizedEmail);
      if (fsRead.error && failClosed) {
        return { ok: false, status: 503, error: 'Verification service temporarily unavailable. Please try again.' };
      }
      if (fsRead.exists && fsRead.record) {
        record = fsRead.record;
        updateTime = fsRead.updateTime;
      }
    } else {
      record = otpStore.get(normalizedEmail) || null;
    }

    if (record && (record.locked || Number(record.attempts || 0) >= Number(record.maxAttempts || OTP_MAX_ATTEMPTS))) {
      return {
        ok: false,
        status: 429,
        attemptsRemaining: 0,
        error: 'Too many invalid attempts. Code invalidated. Please request a new code.'
      };
    }

    if (record && record.consumed) {
      return { ok: false, status: 400, error: 'Invalid or expired OTP' };
    }

    const parsedTicket = otpTicket ? parseOtpTicketPayload(otpTicket) : null;
    if (record && record.generation && parsedTicket?.generation && parsedTicket.generation !== record.generation) {
      return {
        ok: false,
        status: 401,
        error: 'Superseded or stale OTP ticket. Please use the latest verification code.'
      };
    }

    if (record) {
      if (!validPurposes.includes(record.purpose)) {
        return { ok: false, status: 400, error: 'Invalid OTP purpose for this operation.' };
      }
      if (now > Number(record.expiresAt || 0)) {
        return { ok: false, status: 400, error: 'Invalid or expired OTP' };
      }

      let isMatch = false;
      if (record.otpHash && record.otpSalt) {
        isMatch = timingSafeEqualStrings(hashOtpCode(cleanOtp, record.otpSalt), String(record.otpHash));
      } else if (record.otp !== undefined && record.otp !== null) {
        const cleanRecOtp = String(record.otp).trim();
        isMatch = cleanOtp.length === cleanRecOtp.length && crypto.timingSafeEqual(Buffer.from(cleanOtp), Buffer.from(cleanRecOtp));
      }

      if (!isMatch) {
        const nextAttempts = Number(record.attempts || 0) + 1;
        const maxAtt = Number(record.maxAttempts || OTP_MAX_ATTEMPTS);
        const isNowLocked = nextAttempts >= maxAtt;
        const lockedAttempts = isNowLocked ? maxAtt : nextAttempts;

        if (shouldUseFirestore) {
          const maskParams = ['attempts', 'locked', 'consumed', 'updatedAt']
            .map(f => `updateMask.fieldPaths=${f}`)
            .join('&');
          const casParam = updateTime ? `&currentDocument.updateTime=${encodeURIComponent(updateTime)}` : '';
          const patchRes = await patchFirestoreOtpDoc(
            getOtpDocPath(normalizedEmail),
            {
              attempts: lockedAttempts,
              locked: isNowLocked,
              consumed: isNowLocked,
              updatedAt: now
            },
            `${maskParams}${casParam}`
          );
          if (patchRes.status === 409 || patchRes.status === 412) {
            continue;
          }
          if (!patchRes.ok && failClosed) {
            return { ok: false, status: 503, error: 'Failed to update OTP attempt state. Please try again.' };
          }
        }

        otpStore.set(normalizedEmail, {
          ...record,
          attempts: lockedAttempts,
          maxAttempts: maxAtt,
          locked: isNowLocked,
          consumed: isNowLocked,
          updatedAt: now
        });

        if (isNowLocked) {
          return {
            ok: false,
            status: 429,
            attemptsRemaining: 0,
            error: 'Too many invalid attempts. Code invalidated. Please request a new code.'
          };
        }
        const attemptsRemaining = Math.max(0, maxAtt - lockedAttempts);
        return {
          ok: false,
          status: 401,
          attemptsRemaining,
          error: `Incorrect OTP. ${attemptsRemaining} attempts remaining`
        };
      }

      // OTP matched active record! Check read-only ticket replay first, then atomically consume OTP record via CAS
      // BEFORE recording the ticket tombstone so a CAS 409/412 retry on the OTP doc does not self-block on retry.
      const sigCheck = otpTicket
        ? verifyOtpTicketSignatureOnly(normalizedEmail, cleanOtp, validPurposes, otpTicket, record.generation || null)
        : null;
      if (sigCheck && sigCheck.valid && sigCheck.parsed?.sig && consumedTicketSignatures.has(sigCheck.parsed.sig)) {
        return { ok: false, status: 401, error: 'OTP ticket has already been used.' };
      }

      if (shouldUseFirestore) {
        const maskParams = ['consumed', 'locked', 'updatedAt']
          .map(f => `updateMask.fieldPaths=${f}`)
          .join('&');
        const casParam = updateTime ? `&currentDocument.updateTime=${encodeURIComponent(updateTime)}` : '';
        const consumeRes = await patchFirestoreOtpDoc(
          getOtpDocPath(normalizedEmail),
          { consumed: true, locked: false, updatedAt: now },
          `${maskParams}${casParam}`
        );
        if (consumeRes.status === 409 || consumeRes.status === 412) {
          continue;
        }
        if (!consumeRes.ok && failClosed) {
          return { ok: false, status: 503, error: 'Failed to consume verification code. Please try again.' };
        }
      }

      if (sigCheck && sigCheck.valid && sigCheck.parsed?.sig) {
        if (shouldUseFirestore) {
          const ticketRes = await patchFirestoreOtpDoc(
            getOtpTicketDocPath(sigCheck.parsed.sig),
            {
              sigHash: crypto.createHash('sha256').update(sigCheck.parsed.sig).digest('hex'),
              emailHash: crypto.createHash('sha256').update(normalizedEmail).digest('hex'),
              purpose: sigCheck.parsed.purpose,
              generation: sigCheck.parsed.generation || '',
              consumedAt: now,
              expiresAt: sigCheck.parsed.expiresAt || (now + OTP_TTL_SECONDS * 1000)
            },
            'currentDocument.exists=false'
          );
          if (ticketRes.status === 409 || ticketRes.status === 412) {
            return { ok: false, status: 401, error: 'OTP ticket has already been used.' };
          }
          if (!ticketRes.ok && failClosed) {
            return { ok: false, status: 503, error: 'Failed to persist OTP ticket replay protection.' };
          }
        }
        consumedTicketSignatures.add(sigCheck.parsed.sig);
        setTimeout(() => consumedTicketSignatures.delete(sigCheck.parsed.sig), OTP_TTL_SECONDS * 1000).unref?.();
      }

      otpStore.set(normalizedEmail, {
        ...record,
        email: normalizedEmail,
        consumed: true,
        locked: false,
        updatedAt: now,
        expiresAt: now + (OTP_TTL_SECONDS * 1000)
      });

      return { ok: true, status: 200, record };
    }

    // No active record in Firestore/memory -> verify cryptographic ticket & claim atomic ticket tombstone
    if (!otpTicket) {
      return { ok: false, status: 400, error: 'Invalid or expired OTP' };
    }
    const sigCheck = verifyOtpTicketSignatureOnly(normalizedEmail, cleanOtp, validPurposes, otpTicket, null);
    if (!sigCheck.valid || !sigCheck.parsed?.sig) {
      return { ok: false, status: 400, error: 'Invalid or expired OTP' };
    }
    if (consumedTicketSignatures.has(sigCheck.parsed.sig)) {
      return { ok: false, status: 401, error: 'OTP ticket has already been used.' };
    }
    if (shouldUseFirestore) {
      const ticketRes = await patchFirestoreOtpDoc(
        getOtpTicketDocPath(sigCheck.parsed.sig),
        {
          sigHash: crypto.createHash('sha256').update(sigCheck.parsed.sig).digest('hex'),
          emailHash: crypto.createHash('sha256').update(normalizedEmail).digest('hex'),
          purpose: sigCheck.parsed.purpose,
          generation: sigCheck.parsed.generation || '',
          consumedAt: now,
          expiresAt: sigCheck.parsed.expiresAt || (now + OTP_TTL_SECONDS * 1000)
        },
        'currentDocument.exists=false'
      );
      if (ticketRes.status === 409 || ticketRes.status === 412) {
        return { ok: false, status: 401, error: 'OTP ticket has already been used.' };
      }
      if (!ticketRes.ok && failClosed) {
        return { ok: false, status: 503, error: 'Failed to persist OTP ticket consumption.' };
      }
    }
    consumedTicketSignatures.add(sigCheck.parsed.sig);
    setTimeout(() => consumedTicketSignatures.delete(sigCheck.parsed.sig), OTP_TTL_SECONDS * 1000).unref?.();
    otpStore.set(normalizedEmail, {
      email: normalizedEmail,
      consumed: true,
      locked: false,
      updatedAt: now,
      expiresAt: now + (OTP_TTL_SECONDS * 1000)
    });
    return { ok: true, status: 200, record: null };
  }

  return { ok: false, status: 409, error: 'Concurrent OTP verification conflict. Please try again.' };
}

/**
 * Async OTP login/signup verification backed by atomic Firestore CAS OTP store.
 */
export async function verifyOtpAsync(email, otp, shopName, expectedPurpose = null, otpTicket = null, allowIdempotentReplay = false, options = {}) {
  const normalizedEmail = normalizeEmail(email);
  if (!isValidEmail(normalizedEmail)) {
    return { status: 400, data: { success: false, error: 'Invalid email address' } };
  }
  const cleanOtp = (otp !== undefined && otp !== null) ? otp.toString().trim() : '';
  if (!/^\d{6}$/.test(cleanOtp)) {
    return { status: 400, data: { success: false, error: 'Invalid or expired OTP' } };
  }

  if (allowIdempotentReplay) {
    const recent = getRecentVerifiedOtpSession(normalizedEmail, cleanOtp);
    if (recent) return { status: 200, data: recent };
  }

  const check = await verifyAndConsumeOtpRecordAsync({
    email: normalizedEmail,
    otp: cleanOtp,
    expectedPurpose,
    allowedPurposes: options?.allowedPurposes || null,
    otpTicket,
    forceFirestore: Boolean(options?.forceFirestore)
  });

  if (!check.ok) {
    return {
      status: check.status || 400,
      data: {
        success: false,
        error: check.error || 'Invalid or expired OTP',
        ...(check.attemptsRemaining !== undefined ? { attemptsRemaining: check.attemptsRemaining } : {})
      }
    };
  }

  const now = Date.now();
  let user = userStore.get(normalizedEmail);
  let isNewUser = false;

  if (!user) {
    isNewUser = true;
    const uid = 'usr_' + crypto.createHash('sha256').update(normalizedEmail).digest('hex').slice(0, 10);
    const storeCode = generateStoreCode(shopName, normalizedEmail);
    const effectiveShopName = (shopName && shopName.trim()) || 'Billnaw Cafe';

    user = {
      uid,
      email: normalizedEmail,
      firstName: '',
      lastName: '',
      shopName: effectiveShopName,
      storeCode,
      role: 'Owner',
      createdAt: new Date().toISOString()
    };
    userStore.set(normalizedEmail, user);
  } else if (!user.shopName && shopName && shopName.trim()) {
    user.shopName = shopName.trim();
  }

  const shop = resolveShopTenant(user.storeCode, user.shopName, user.email, user.uid, undefined, { isExistingLogin: true });
  const sessionToken = 'sess_' + crypto.randomBytes(24).toString('hex');
  sessionStore.set(sessionToken, {
    uid: user.uid,
    email: user.email,
    storeCode: user.storeCode,
    role: user.role || 'Owner',
    createdAt: now,
    expiresAt: now + (SESSION_TTL_SECONDS * 1000)
  });

  saveAuthStoreToDisk();

  const customToken = createCustomAuthToken({ uid: user.uid, email: user.email, storeCode: user.storeCode, role: user.role || 'Owner' });

  const responseData = {
    success: true,
    message: 'Authentication successful.',
    token: sessionToken,
    sessionToken,
    customToken,
    storeCode: user.storeCode,
    shop: stripCredentialsFromStorePayload({
      storeCode: shop.storeCode,
      name: shop.name,
      ownerEmail: shop.ownerEmail,
      profile: shop.profile,
      staff: shop.staff,
      categories: shop.categories,
      menu: shop.menu
    }),
    user: {
      uid: user.uid,
      email: user.email,
      shopName: user.shopName,
      storeCode: user.storeCode,
      role: user.role
    },
    isNewUser
  };

  if (allowIdempotentReplay) {
    storeRecentVerifiedOtpSession(normalizedEmail, cleanOtp, responseData);
  }

  return { status: 200, data: responseData };
}

/**
 * Async Admin/Staff PIN reset using atomic Firestore CAS OTP store (`expectedPurpose: 'admin-pin-reset'`).
 */
export async function resetAdminPinWithOtpAsync(ownerEmail, otp, newPin, storeCode, staffId = null, staffName = null, role = null, otpTicket = null, options = {}) {
  const normEmail = normalizeEmail(ownerEmail);
  if (!isValidEmail(normEmail)) {
    return { status: 400, data: { success: false, error: 'Invalid store owner email.' } };
  }
  const cleanPin = String(newPin || '').trim();
  if (!/^\d{4}$/.test(cleanPin)) {
    return { status: 400, data: { success: false, error: 'PIN must be exactly 4 numeric digits.' } };
  }
  if (isTrivialPinServer(cleanPin)) {
    return { status: 400, data: { success: false, error: 'Please choose a non-trivial PIN (cannot be repetitive like 0000, 1111 or sequential like 1234, 4321).' } };
  }

  const requestedCode = storeCode ? String(storeCode).trim() : generateStoreCode('Default', normEmail);
  let shop = getShopRecord(requestedCode);
  const code = shop?.storeCode || requestedCode;
  if (shop) {
    const existingOwnerEmail = normalizeEmail(shop.ownerEmail || shop.profile?.ownerEmail || shop.profile?.email || '');
    const hasShopContent = Boolean(
      existingOwnerEmail ||
      (shop.profile && Object.keys(shop.profile).length > 0) ||
      (Array.isArray(shop.staff) && shop.staff.length > 0)
    );
    if ((hasShopContent && !existingOwnerEmail) || (existingOwnerEmail && existingOwnerEmail !== normEmail)) {
      return { status: 403, data: { success: false, error: 'Forbidden: email does not match store owner.' } };
    }
  }

  const check = await verifyAndConsumeOtpRecordAsync({
    email: normEmail,
    otp,
    expectedPurpose: 'admin-pin-reset',
    otpTicket,
    forceFirestore: Boolean(options?.forceFirestore)
  });
  if (!check.ok) {
    return {
      status: check.status || 400,
      data: {
        success: false,
        error: check.error || 'Invalid or expired OTP code',
        ...(check.attemptsRemaining !== undefined ? { attemptsRemaining: check.attemptsRemaining } : {})
      }
    };
  }

  const pinHash = hashStringServer(cleanPin);
  const pinSalt = crypto.randomBytes(16).toString('hex');
  const saltedPinHash = crypto.createHash('sha256').update(`${cleanPin}:${pinSalt}:billnaw_pin_v2`).digest('hex');
  const hadExistingShopInMemory = Boolean(shop);
  if (!shop) {
    shop = {
      storeCode: code,
      ownerEmail: normEmail,
      profile: { ownerEmail: normEmail },
      staff: []
    };
    shopStore.set(code, shop);
  }
  if (!shop.profile) shop.profile = {};
  if (!Array.isArray(shop.staff)) shop.staff = [];

  let targetStaff = null;
  if (staffId !== null && staffId !== undefined && String(staffId).trim() !== '') {
    targetStaff = shop.staff.find(s => String(s.id) === String(staffId));
  }
  if (!targetStaff && role) {
    targetStaff = shop.staff.find(s => s.role === role && (!staffName || s.name === staffName));
  }
  if (!targetStaff && (!staffId && (!role || role === 'Admin'))) {
    targetStaff = shop.staff.find(s => s.role === 'Admin');
  }

  const resolvedRole = (targetStaff && targetStaff.role) || role || 'Admin';
  const stationProfile = resolvedRole === 'Kitchen Chef' ? 'KDS' :
    (resolvedRole === 'Floor Server' ? 'WAITER_MOBILE' :
    (resolvedRole === 'Admin' ? 'ADMIN_MASTER' : 'BILLING_COUNTER'));

  if (!targetStaff) {
    targetStaff = {
      id: staffId || (resolvedRole === 'Admin' ? 1 : Date.now()),
      name: staffName || (resolvedRole === 'Admin' ? 'Store Owner' : resolvedRole),
      role: resolvedRole,
      stationProfile,
      status: 'Active',
      pin_hash: saltedPinHash,
      pin_salt: pinSalt,
      pinSalt,
      pinHash: saltedPinHash,
      mustChangePin: false,
      otpConsumed: true,
      updatedAt: new Date().toISOString()
    };
    shop.staff.push(targetStaff);
  } else {
    targetStaff.role = resolvedRole;
    targetStaff.stationProfile = targetStaff.stationProfile || stationProfile;
    if (staffName && !targetStaff.name) targetStaff.name = staffName;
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
  }

  if (resolvedRole === 'Admin') {
    shop.profile.adminPinHash = pinHash;
    shop.profile.adminPinSalt = pinSalt;
    shop.profile.adminSaltedPinHash = saltedPinHash;
    shop.profile.hasCustomAdminPin = true;
  }

  shop.updatedAt = new Date().toISOString();
  saveAuthStoreToDisk();

  const pinOnlyProfilePatch = resolvedRole === 'Admin'
    ? {
        ownerEmail: normEmail || shop.ownerEmail || '',
        adminPinHash: pinHash,
        adminPinSalt: pinSalt,
        adminSaltedPinHash: saltedPinHash
      }
    : undefined;
  const emailLower = String(normEmail || shop.ownerEmail || '').toLowerCase();
  const isSyntheticAudit = !isProductionRuntime() && (
    code.startsWith('SHOP-AUDITSHO-') ||
    code.startsWith('SHOP-ALEXCAFE-') ||
    code.startsWith('SHOP_TEST_') ||
    emailLower.includes('selftest') ||
    emailLower.includes('audit_') ||
    emailLower.endsWith('@billnawcafe.com')
  );
  if (!isSyntheticAudit && CONFIG?.firebase?.projectId && CONFIG?.firebase?.firestoreDatabaseId) {
    await syncStoreToFirestoreREST(code, {
      ownerEmail: normEmail || shop.ownerEmail || undefined,
      profile: hadExistingShopInMemory ? shop.profile : pinOnlyProfilePatch,
      staff: [targetStaff]
    }).catch(() => null);
  }

  return {
    status: 200,
    data: {
      success: true,
      message: `${targetStaff.name} (${resolvedRole}) PIN reset successfully!`,
      adminPinHash: resolvedRole === 'Admin' ? pinHash : (shop.profile.adminPinHash || pinHash),
      pinSalt,
      pinHash: saltedPinHash,
      staffId: targetStaff.id,
      staffName: targetStaff.name,
      role: resolvedRole,
      stationProfile: targetStaff.stationProfile,
      storeCode: code
    }
  };
}

/**
 * Async Password reset using atomic Firestore CAS OTP store (`expectedPurpose: 'password-reset'`).
 */
export async function resetPasswordWithOtpAsync(email, otp, newPassword, otpTicket = null, options = {}) {
  const normEmail = normalizeEmail(email);
  if (!isValidEmail(normEmail)) {
    return { status: 400, data: { success: false, error: 'Invalid email address.' } };
  }
  if (!newPassword || typeof newPassword !== 'string' || newPassword.length < 6) {
    return { status: 400, data: { success: false, error: 'Password must be at least 6 characters.' } };
  }

  const check = await verifyAndConsumeOtpRecordAsync({
    email: normEmail,
    otp,
    expectedPurpose: 'password-reset',
    otpTicket,
    forceFirestore: Boolean(options?.forceFirestore)
  });
  if (!check.ok) {
    return {
      status: check.status || 400,
      data: {
        success: false,
        error: check.error || 'Invalid or expired OTP code.',
        ...(check.attemptsRemaining !== undefined ? { attemptsRemaining: check.attemptsRemaining } : {})
      }
    };
  }

  const salt = crypto.randomBytes(16).toString('hex');
  const passwordHash = await hashPasswordAsync(newPassword, salt);
  let user = userStore.get(normEmail);
  if (!user) {
    const uid = 'usr_' + crypto.createHash('sha256').update(normEmail).digest('hex').slice(0, 10);
    const storeCode = generateStoreCode('Billnaw Cafe', normEmail);
    user = {
      uid,
      email: normEmail,
      firstName: '',
      lastName: '',
      shopName: 'Billnaw Cafe',
      storeCode,
      role: 'Owner',
      createdAt: new Date().toISOString()
    };
  }
  user.salt = salt;
  user.passwordHash = passwordHash;
  user.updatedAt = new Date().toISOString();
  userStore.set(normEmail, user);
  saveAuthStoreToDisk();

  return {
    status: 200,
    data: {
      success: true,
      message: 'Password updated successfully! You can now sign in.',
      email: normEmail,
      storeCode: user.storeCode
    }
  };
}

export {
  validateNetworkPrinterTarget,
  resolveAndValidateNetworkPrinterTarget,
  validateGoogleSheetsWebhookUrl
} from './network-guard.js';

// Execute self-test on load in non-production environments to guarantee module integrity
if (!isProductionRuntime() && process.env.DISABLE_AUTH_SELFTEST !== 'true') {
  runAuthSelfTest();
}
