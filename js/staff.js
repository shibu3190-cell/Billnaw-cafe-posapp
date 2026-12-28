// ============================================================
// 👥 JS/STAFF.JS - Two-Tier POS Staff, Cryptographic PIN & RBAC
// ============================================================

const _staffEsc = (str) => (typeof escapeHtml === 'function')
    ? escapeHtml(str)
    : String(str ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;' }[c]));

// 🔑 Salted SHA-256 Cryptographic PIN Engine (Compatible with src/core/rbac.js)
function generatePinSalt() {
    if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
        const arr = new Uint8Array(16);
        crypto.getRandomValues(arr);
        return Array.from(arr).map(b => b.toString(16).padStart(2, '0')).join('');
    }
    return 'xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx'.replace(/[x]/g, () => ((Math.random() * 16) | 0).toString(16));
}
window.generatePinSalt = generatePinSalt;
window.generateSalt = generatePinSalt;

function timingSafeEqual(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string') return false;
    if (a.length !== b.length) return false;
    let result = 0;
    for (let i = 0; i < a.length; i++) {
        result |= a.charCodeAt(i) ^ b.charCodeAt(i);
    }
    return result === 0;
}
window.timingSafeEqual = timingSafeEqual;

async function hashPin(pin, salt) {
    const cleanPin = String(pin).trim();
    const actualSalt = salt !== undefined ? String(salt).trim() : generatePinSalt();
    const cleanSalt = actualSalt;
    const data = new TextEncoder().encode(`${cleanPin}:${cleanSalt}:billnaw_pin_v2`);
    let hashHex = '';
    if (typeof crypto !== 'undefined' && crypto.subtle && typeof crypto.subtle.digest === 'function') {
        const hashBuffer = await crypto.subtle.digest('SHA-256', data);
        const hashArray = Array.from(new Uint8Array(hashBuffer));
        hashHex = hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
    } else {
        if (typeof hashString === 'function') {
            hashHex = hashString(cleanPin + cleanSalt);
        } else {
            hashHex = cleanPin;
        }
    }
    if (salt === undefined) {
        return { pinHash: hashHex, salt: actualSalt };
    }
    return hashHex;
}
window.hashPin = hashPin;
window.hashPinWithSalt = hashPin;

const MAX_STAFF_PROFILES = 10;
window.MAX_STAFF_PROFILES = MAX_STAFF_PROFILES;

function generateStaffOtp() {
    return String(Math.floor(1000 + Math.random() * 9000));
}
window.generateStaffOtp = generateStaffOtp;

async function verifyPin(enteredPin, salt, expectedHash) {
    if (!enteredPin || !salt || !expectedHash) return false;
    const computedHash = await hashPin(enteredPin, salt);
    return timingSafeEqual(computedHash, expectedHash);
}
window.verifyPin = verifyPin;

function isTrivialPinClient(pin) {
    const clean = String(pin || '').trim();
    if (!/^\d{4}$/.test(clean)) return true;
    if (/^(\d)\1{3}$/.test(clean)) return true;
    return clean === '1234' || clean === '4321' || clean === '0123' || clean === '9876';
}
window.isTrivialPinClient = isTrivialPinClient;

function _hasLocalStaffPinMaterial(staff) {
    return Boolean(staff && (staff.pin_hash || staff.pinHash || staff.hash || staff.pin || staff.otpHash || staff.initialOtp));
}

function _hasLocalAdminPinMaterial() {
    const list = (typeof staffList !== 'undefined' && Array.isArray(staffList)) ? staffList : (window.staffList || []);
    return Boolean(
        (typeof shopProfile !== 'undefined' && (shopProfile?.adminPinHash || shopProfile?.adminSaltedPinHash)) ||
        (typeof localStorage !== 'undefined' && localStorage.getItem('billnaw_admin_pin_hash')) ||
        list.some(s => s && (s.role === 'Admin' || s.role === 'Owner') && _hasLocalStaffPinMaterial(s))
    );
}

async function _cacheVerifiedStaffPinLocally(staff, rawPin) {
    if (!staff || !rawPin) return;
    try {
        const cleanPin = String(rawPin).trim();
        const salt = generatePinSalt();
        const hash = await hashPin(cleanPin, salt);
        staff.pin_salt = salt;
        staff.pin_hash = hash;
        staff.pinSalt = salt;
        staff.pinHash = hash;
        delete staff.pin;

        const list = (typeof staffList !== 'undefined' && Array.isArray(staffList))
            ? staffList
            : (typeof window !== 'undefined' && Array.isArray(window.staffList) ? window.staffList : null);
        if (list) {
            const idx = list.findIndex(s => s && String(s.id) === String(staff.id));
            if (idx >= 0) {
                list[idx] = { ...list[idx], ...staff };
            } else {
                list.push({ ...staff });
            }
            if (typeof window !== 'undefined') window.staffList = list;
            try { localStorage.setItem('billnaw_store_staff', JSON.stringify(list)); } catch (_) {}
            if (typeof idb !== 'undefined' && idb.set) idb.set('cafe_staff', list).catch(() => {});
        }
        if ((staff.role === 'Admin' || staff.role === 'Owner') && typeof hashString === 'function') {
            const legacyAdminHash = hashString(cleanPin);
            if (typeof shopProfile !== 'undefined' && shopProfile) {
                shopProfile.adminPinHash = legacyAdminHash;
                shopProfile.adminPinSalt = salt;
                shopProfile.adminSaltedPinHash = hash;
            }
            if (typeof window !== 'undefined' && window.shopProfile) {
                window.shopProfile.adminPinHash = legacyAdminHash;
                window.shopProfile.adminPinSalt = salt;
                window.shopProfile.adminSaltedPinHash = hash;
            }
            try { localStorage.setItem('billnaw_admin_pin_hash', legacyAdminHash); } catch (_) {}
        }
        if (typeof saveToLocal === 'function') saveToLocal();
    } catch (_) {}
}

function _refreshFirebaseAuthOnStaffChange() {
    if (typeof window === 'undefined') return;
    if (typeof window.forceRefreshFirebaseAuthForStaffChange === 'function') {
        window.forceRefreshFirebaseAuthForStaffChange().catch(() => {});
    } else if (typeof window.hydrateFirebaseAuthSessionFromBackend === 'function') {
        window.hydrateFirebaseAuthSessionFromBackend(true).catch(() => {});
    }
}

async function _verifyStaffPinWithBackend(candidateStaff, rawPin, options = {}) {
    if (!rawPin || typeof fetch !== 'function') return { ok: false, offline: true };
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return { ok: false, offline: true };
    const activeShopToken = (typeof localStorage !== 'undefined' && localStorage.getItem('billnaw_auth_token'))
        || (typeof sessionStorage !== 'undefined' && sessionStorage.getItem('billnaw_auth_token'))
        || '';
    const storeCode = String(
        (typeof shopProfile !== 'undefined' && shopProfile?.storeCode)
        || (typeof localStorage !== 'undefined' && (localStorage.getItem('billnaw_store_code') || localStorage.getItem('billnaw_shop_code')))
        || ''
    ).trim().toUpperCase();
    if (!activeShopToken || !storeCode) return { ok: false, unauthenticated: true };

    const isElevate = Boolean(options && options.elevateMenu);
    const isElevateVoid = Boolean(options && options.elevateVoid);
    const headers = {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${activeShopToken}`,
        'x-auth-token': activeShopToken,
        'x-shop-id': storeCode,
        'x-store-code': storeCode
    };
    if (isElevate || isElevateVoid) {
        const callerToken = (typeof localStorage !== 'undefined' && localStorage.getItem('billnaw_staff_token'))
            || (typeof sessionStorage !== 'undefined' && sessionStorage.getItem('billnaw_staff_token'))
            || '';
        if (callerToken) headers['x-staff-token'] = callerToken;
    }

    let reqPromise = null;
    try {
        reqPromise = fetch('/api/auth/staff-token', {
            method: 'POST',
            headers,
            body: JSON.stringify({
                storeCode,
                pin: String(rawPin).trim(),
                staffId: candidateStaff && candidateStaff.id !== undefined ? candidateStaff.id : undefined,
                elevateMenu: isElevate,
                elevateVoid: isElevateVoid
            })
        });
        if (!isElevate && !isElevateVoid && options.trackInFlight !== false && typeof window !== 'undefined') {
            window._staffTokenInFlightPromise = reqPromise;
        }
        const res = await reqPromise;
        const data = res ? await res.json().catch(() => null) : null;
        const result = {
            ok: Boolean(res && res.ok && data && data.success),
            status: res ? res.status : 0,
            staffToken: (data && data.staffToken) || null,
            requiresFirstLoginPinChange: Boolean(data && data.requiresFirstLoginPinChange),
            adminPinSetupRequired: Boolean(data && data.adminPinSetupRequired),
            staff: (data && data.staff) || null,
            error: (data && data.error) || ''
        };
        if (typeof window !== 'undefined') window._lastStaffTokenResult = result;
        return result;
    } catch (err) {
        const result = { ok: false, status: 0, error: err?.message || 'Network error' };
        if (typeof window !== 'undefined') window._lastStaffTokenResult = result;
        return result;
    } finally {
        if (typeof window !== 'undefined' && window._staffTokenInFlightPromise === reqPromise) {
            window._staffTokenInFlightPromise = null;
        }
    }
}

function generateSecureUniqueStaffPin() {
    const trivial = new Set(['0000', '1111', '2222', '3333', '4444', '5555', '6666', '7777', '8888', '9999', '1234', '4321', '0123', '9876']);
    let pin;
    let count = 0;
    do {
        pin = String(Math.floor(1000 + Math.random() * 9000));
        count++;
        if (count > 200) break;
    } while (
        trivial.has(pin) ||
        /^(\d)\1{3}$/.test(pin) ||
        (typeof staffList !== 'undefined' && Array.isArray(staffList) && staffList.some(s => s.pin === pin))
    );
    return pin;
}
window.generateSecureUniqueStaffPin = generateSecureUniqueStaffPin;

const ROLES = {
    ADMIN: 'Admin',
    MANAGER: 'Manager',
    CASHIER: 'Cashier',
    CHEF: 'Kitchen Chef',
    SERVER: 'Floor Server',
    WAITER: 'Floor Server',
    KITCHEN: 'Kitchen Chef'
};
window.ROLES = ROLES;

const ROLE_PERMISSIONS = {
    [ROLES.ADMIN]: ['can_take_orders', 'can_settle_bills', 'can_apply_discount', 'can_void_invoice', 'can_manage_menu', 'can_view_reports', 'can_view_expenses', 'can_change_settings', 'can_manage_devices', 'can_manage_staff', 'can_view_kds', 'can_update_prep_status', 'can_dispatch_kot', 'can_view_tables'],
    [ROLES.MANAGER]: ['can_take_orders', 'can_settle_bills', 'can_apply_discount', 'can_void_invoice', 'can_manage_menu', 'can_view_reports', 'can_view_expenses', 'can_view_kds', 'can_dispatch_kot', 'can_view_tables'],
    [ROLES.CASHIER]: ['can_take_orders', 'can_settle_bills', 'can_manage_menu', 'can_dispatch_kot', 'can_view_tables'],
    [ROLES.CHEF]: ['can_view_kds', 'can_update_prep_status'],
    [ROLES.SERVER]: ['can_take_orders', 'can_dispatch_kot', 'can_view_tables']
};
window.ROLE_PERMISSIONS = ROLE_PERMISSIONS;

function normalizeRole(roleInput) {
    if (!roleInput || typeof roleInput !== 'string') return ROLES.CASHIER;
    const clean = roleInput.trim().toLowerCase();
    if (clean === 'admin' || clean === 'owner') return ROLES.ADMIN;
    if (clean === 'manager') return ROLES.MANAGER;
    if (clean === 'cashier') return ROLES.CASHIER;
    if (clean === 'kitchen' || clean === 'kitchen chef' || clean === 'chef') return ROLES.CHEF;
    if (
        clean === 'waiter' || clean === 'server' || clean === 'servers' ||
        clean === 'floor server' || clean === 'waiters' || clean === 'floor_server' ||
        clean === 'floor-server' || clean === 'floorserver' || clean === 'floor staff' ||
        clean === 'floor_staff' || clean === 'floor-staff' || clean === 'steward' ||
        clean === 'runner' || clean === 'table server' || clean === 'captain' ||
        clean === 'waitstaff' || clean === 'dining server' || clean === 'staff'
    ) return ROLES.SERVER;
    return ROLES.CASHIER;
}
window.normalizeRole = normalizeRole;

function isFloorServerRole(staffOrRole = (typeof currentStaff !== 'undefined' ? currentStaff : null)) {
    if (!staffOrRole) return false;
    const raw = typeof staffOrRole === 'string' ? staffOrRole : staffOrRole.role;
    return normalizeRole(raw) === ROLES.SERVER;
}
window.isFloorServerRole = isFloorServerRole;

function hasPermission(userOrRole, permission) {
    if (!userOrRole) return false;
    const rawRole = typeof userOrRole === 'string' ? userOrRole : userOrRole.role;
    if (!rawRole) return false;
    const normRole = normalizeRole(rawRole);
    const allowed = ROLE_PERMISSIONS[normRole] || [];
    return allowed.includes(permission);
}
window.hasPermission = hasPermission;

function checkPermission(roleOrUser, permission) {
    return hasPermission(roleOrUser, permission);
}
window.checkPermission = checkPermission;

async function verifyAdminPin(enteredPin) {
    if (!enteredPin) return false;
    const cleanPin = String(enteredPin).trim();
    if (!cleanPin) return false;

    // 1. Direct check against in-memory shopProfile.adminPinHash / adminSaltedPinHash
    if (typeof shopProfile !== 'undefined' && shopProfile) {
        if (shopProfile.adminSaltedPinHash && shopProfile.adminPinSalt && typeof verifyPin === 'function') {
            const isSaltedMatch = await verifyPin(cleanPin, shopProfile.adminPinSalt, shopProfile.adminSaltedPinHash);
            if (isSaltedMatch) return true;
        }
        if (shopProfile.adminPinHash && typeof hashString === 'function' && hashString(cleanPin) === shopProfile.adminPinHash) {
            return true;
        }
    }

    // 2. Redundant LocalStorage backup adminPinHash
    const backupPinHash = (typeof localStorage !== 'undefined') ? localStorage.getItem('billnaw_admin_pin_hash') : null;
    if (backupPinHash && typeof hashString === 'function' && hashString(cleanPin) === backupPinHash) {
        return true;
    }

    // 3. Admin staff in staffList (both salted SHA-256 and legacy representations)
    const list = (typeof staffList !== 'undefined' && Array.isArray(staffList)) ? staffList : (window.staffList || []);
    const adminStaff = list.find(s => s && (s.role === 'Admin' || s.role === 'Owner'));
    if (adminStaff) {
        const hash = adminStaff.pin_hash || adminStaff.pinHash;
        const salt = adminStaff.pin_salt || adminStaff.pinSalt || '';
        if (hash && salt && typeof verifyPin === 'function') {
            const isMatch = await verifyPin(cleanPin, salt, hash);
            if (isMatch) return true;
        }
        if (adminStaff.pin && String(adminStaff.pin).trim() === cleanPin) {
            return true;
        }
        if (hash && !salt && typeof hashString === 'function' && hashString(cleanPin) === hash) {
            return true;
        }
    }

    return false;
}
window.verifyAdminPin = verifyAdminPin;

async function verifyStaffPin(staff, enteredPin) {
    if (!staff || !enteredPin) return false;
    const cleanPin = String(enteredPin).trim();
    if (!cleanPin) return false;

    // If staff is Admin or Owner, also allow valid Master Admin PIN
    if (staff.role === 'Admin' || staff.role === 'Owner') {
        const isAdminMatch = await verifyAdminPin(cleanPin);
        if (isAdminMatch) return true;
    }

    // Legacy on-the-fly migration: if staff has plaintext pin, migrate to salted SHA-256
    if (staff.pin) {
        if (String(staff.pin).trim() === cleanPin) {
            const salt = staff.pin_salt || staff.pinSalt || generatePinSalt();
            const hash = await hashPin(cleanPin, salt);
            staff.pin_salt = salt;
            staff.pin_hash = hash;
            staff.pinSalt = salt;
            staff.pinHash = hash;
            delete staff.pin;
            if (typeof saveToLocal === 'function') saveToLocal();
            if (typeof idb !== 'undefined' && idb.set) idb.set('cafe_staff', staffList).catch(() => {});
            if (typeof persistStaffToFirestore === 'function') persistStaffToFirestore(staff);
            return true;
        }
    }
    const hash = staff.pin_hash || staff.hash || staff.pinHash;
    const salt = staff.pin_salt || staff.salt || staff.pinSalt || '';
    if (hash && salt) {
        return verifyPin(cleanPin, salt, hash);
    }
    if (hash && !salt && typeof hashString === 'function' && hashString(cleanPin) === hash) {
        return true;
    }
    return false;
}
window.verifyStaffPin = verifyStaffPin;

// Global state for terminal lock & RBAC mode
let isTerminalLocked = false;
window.isTerminalLocked = isTerminalLocked;
window.STRICT_RBAC_MODE = true;
if (typeof selectedLoginStaffId === 'undefined') {
    globalThis.selectedLoginStaffId = null;
}
if (typeof window !== 'undefined') {
    window.selectedLoginStaffId = selectedLoginStaffId;
}
let failedPinAttempts = 0;
let pinLockoutUntil = null;

function renderStaffManagementUI() {
    const tbody = document.getElementById('staffTableBody');
    if (!tbody) return;

    if (!staffList || staffList.length === 0) {
        tbody.innerHTML = `<tr><td colspan="6" style="text-align: center; color: var(--text-muted); padding: 20px;">No staff members added yet. Click "Add Staff Member" to add one.</td></tr>`;
        return;
    }

    const sessions = (typeof window !== 'undefined' && window.activeStaffSessions) || [];
    const devices = (typeof window !== 'undefined' && Array.isArray(window.authorizedDevices)) ? window.authorizedDevices : (function() {
        try { return JSON.parse(localStorage.getItem('billnaw_authorized_devices') || '[]'); } catch(e) { return []; }
    })();
    const esc = typeof escapeHtml === 'function' ? escapeHtml : (str => String(str || '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])));

    tbody.innerHTML = staffList.map(staff => {
        const safeNameRaw = String(staff.name || 'Staff');
        const initials = safeNameRaw ? safeNameRaw.split(' ').map(n => n[0]).join('').substring(0, 2).toUpperCase() : 'ST';
        const roleCls = staff.role ? `role-${_staffEsc(String(staff.role).toLowerCase())}` : 'role-cashier';
        const isActive = staff.status !== 'Inactive' && staff.status !== 'Suspended';
        const matchingSessions = sessions
            .filter(s => s && s.status !== 'ENDED' && (String(s.staffId) === String(staff.id) || (s.staffName && s.staffName.toLowerCase() === safeNameRaw.toLowerCase())))
            .sort((a, b) => (Date.parse(b.lastActiveAt || b.shiftStartedAt || '') || 0) - (Date.parse(a.lastActiveAt || a.shiftStartedAt || '') || 0));
        const liveSess = matchingSessions.find(s => s.status === 'ONLINE' && !s.isLocked) || matchingSessions[0] || null;

        // Resolve Assigned Terminal / Station Profile
        const staffDevId = staff.deviceId || staff.assignedDeviceId;
        let assignedDev = devices.find(d => d.deviceId === staffDevId || d.id === staffDevId);
        if (!assignedDev && liveSess && liveSess.deviceId) {
            assignedDev = devices.find(d => d.deviceId === liveSess.deviceId || d.id === liveSess.deviceId);
        }
        if (!assignedDev && staff.role === 'Admin') {
            assignedDev = devices.find(d => d.isMaster === true);
        }
        if (!assignedDev) {
            if (staff.role === 'Kitchen Chef' || staff.role === 'Chef') assignedDev = devices.find(d => d.stationProfile === 'KDS');
            else if (staff.role === 'Floor Server' || staff.role === 'Server') assignedDev = devices.find(d => d.stationProfile === 'WAITER_MOBILE');
            else if (staff.role === 'Cashier') assignedDev = devices.find(d => d.stationProfile === 'BILLING_COUNTER' && !d.isMaster);
        }

        const stationProfile = (assignedDev && assignedDev.stationProfile) || staff.stationProfile || (
            staff.role === 'Kitchen Chef' ? 'KDS' :
            (staff.role === 'Floor Server' ? 'WAITER_MOBILE' :
            (staff.role === 'Admin' ? 'ADMIN_MASTER' : 'BILLING_COUNTER'))
        );
        const stationLabel = stationProfile === 'KDS' ? 'Kitchen KDS' :
            (stationProfile === 'WAITER_MOBILE' ? 'Waiter Mobile' :
            (stationProfile === 'ADMIN_MASTER' || stationProfile === 'ADMIN' ? 'Master Terminal' : 'Billing Register'));

        let terminalDisplay = '';
        if (assignedDev) {
            const isAuth = assignedDev.status === 'AUTHORIZED';
            terminalDisplay = `
                <div style="display: flex; flex-direction: column; gap: 2px;">
                    <span style="display: inline-flex; align-items: center; gap: 5px; font-size: 13px; font-weight: 600; color: var(--text-dark);">
                        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="20" height="14" rx="2" ry="2"></rect><line x1="8" y1="21" x2="16" y2="21"></line><line x1="12" y1="17" x2="12" y2="21"></line></svg>
                        <strong>${esc(assignedDev.deviceName || 'Terminal')}</strong>
                    </span>
                    <span style="font-size: 10px; color: ${isAuth ? '#059669' : '#D97706'}; font-weight: 700; display: inline-flex; align-items: center; gap: 4px;">
                        <span style="width: 5px; height: 5px; border-radius: 50%; background: ${isAuth ? '#059669' : '#D97706'};"></span>
                        ${esc(assignedDev.status || 'AUTHORIZED')}
                    </span>
                </div>
            `;
        } else {
            terminalDisplay = `
                <span style="font-size: 11px; color: var(--text-muted); font-style: italic; display: inline-flex; align-items: center; gap: 4px;">
                    <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"></circle><line x1="12" y1="8" x2="12" y2="12"></line><line x1="12" y1="16" x2="12.01" y2="16"></line></svg>
                    Dynamic / Any
                </span>
            `;
        }

        const effectiveLastActive = (liveSess && liveSess.lastActiveAt) || staff.lastLoginAt || staff.lastSeen || staff.lastActiveAt;
        const hasNeverLoggedIn = !liveSess && !staff.lastLoginAt && !staff.lastSeen && !staff.lastActiveAt;
        const isFresh = liveSess
            ? (liveSess.status !== 'OFFLINE' && liveSess.status !== 'LOCKED' && liveSess.status !== 'REVOKED' && isSessionOnline(liveSess.lastActiveAt, new Date(), 15))
            : Boolean(effectiveLastActive && isSessionOnline(effectiveLastActive, new Date(), 15));

        let presenceBadge = '';
        if (liveSess) {
            const isAdminMember = normalizeRole(staff.role) === ROLES.ADMIN;
            const isLocked = !isAdminMember && liveSess.status !== 'ENDED' && (liveSess.status === 'LOCKED' || liveSess.status === 'REVOKED' || liveSess.isLocked === true);
            if (isLocked) {
                presenceBadge = `<span style="display: block; font-size: 10px; color: #DC2626; font-weight: 700; margin-top: 2px;">🔴 Locked (${esc(liveSess.deviceName || 'Terminal')})</span>`;
            } else if (isFresh) {
                const rawLast = formatLastActiveTime(liveSess.lastActiveAt);
                const relTime = rawLast === 'Active just now' ? 'Active now' : rawLast;
                presenceBadge = `<span style="display: block; font-size: 10px; color: #059669; font-weight: 700; margin-top: 2px;">🟢 Online (${relTime}) &bull; ${esc(liveSess.deviceName || 'Terminal')}</span>`;
            } else {
                const relTime = formatLastActiveTime(liveSess.lastActiveAt);
                presenceBadge = `<span style="display: block; font-size: 10px; color: #64748B; font-weight: 600; margin-top: 2px;">⚪ Offline (${relTime}) &bull; ${esc(liveSess.deviceName || 'Terminal')}</span>`;
            }
        }

        let statusDisplay = '';
        if (hasNeverLoggedIn) {
            statusDisplay = `
                <span style="display: inline-flex; align-items: center; gap: 5px; font-size: 12px; font-weight: 600; color: #64748B;">
                    <span style="width: 7px; height: 7px; border-radius: 50%; background: #94A3B8;"></span>
                    Inactive (Never Logged In)
                </span>
            `;
        } else if (isFresh) {
            const rawLast = formatLastActiveTime(effectiveLastActive);
            const relTime = rawLast === 'Active just now' ? 'Active now' : rawLast;
            statusDisplay = `
                <span style="display: inline-flex; align-items: center; gap: 5px; font-size: 12px; font-weight: 600; color: var(--success);">
                    <span style="width: 7px; height: 7px; border-radius: 50%; background: var(--success);"></span>
                    Active (${relTime})
                </span>
            `;
        } else {
            const rawLast = formatLastActiveTime(effectiveLastActive);
            statusDisplay = `
                <span style="display: inline-flex; align-items: center; gap: 5px; font-size: 12px; font-weight: 600; color: #64748B;">
                    <span style="width: 7px; height: 7px; border-radius: 50%; background: #94A3B8;"></span>
                    Offline (${rawLast})
                </span>
            `;
        }

        const safeStaffId = esc(String(staff.id ?? ''));
        return `
            <tr>
                <td>
                    <div style="display: flex; align-items: center; gap: 10px;">
                        <div class="staff-avatar">${esc(initials)}</div>
                        <div>
                            <strong style="font-size: 14px; color: var(--text-dark);">${esc(staff.name || '')}</strong>
                            ${String(staff.id) === String(currentStaff?.id) ? '<span style="margin-left: 6px; font-size: 10px; background: rgba(74, 51, 42, 0.1); color: var(--primary); padding: 2px 6px; border-radius: 4px; font-weight: 700;">ACTIVE SESSION</span>' : ''}
                        </div>
                    </div>
                </td>
                <td>
                    <span class="staff-badge ${roleCls}">${esc(staff.role || '')}</span>
                    <span style="display: block; font-size: 10px; color: var(--text-muted); font-weight: 600; margin-top: 3px;">Station: ${esc(stationLabel)}</span>
                </td>
                <td>${terminalDisplay}</td>
                <td style="font-size: 13px;">
                    <div>${esc(staff.phone || '-')}</div>
                    <span style="font-family: monospace; letter-spacing: 2px; font-size: 11px; color: var(--text-muted);">••••</span>
                </td>
                <td>
                    ${statusDisplay}
                    ${presenceBadge}
                </td>
                <td>
                    <button class="btn btn-outline" style="padding: 5px 10px; font-size: 12px; margin-right: 5px; display: inline-flex; align-items: center; gap: 4px;" data-staff-id="${safeStaffId}" onclick="openEditStaffModal(this.dataset.staffId)"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 3a2.828 2.828 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z"></path></svg><span>Edit</span></button>
                    ${staff.role !== 'Admin' ? `<button class="btn btn-outline" style="padding: 5px 10px; font-size: 12px; color: var(--danger); border-color: var(--danger); display: inline-flex; align-items: center; justify-content: center;" data-staff-id="${safeStaffId}" onclick="deleteStaffMember(this.dataset.staffId)" title="Delete Staff Member"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path></svg></button>` : ''}
                </td>
            </tr>
        `;
    }).join('');
}
window.renderStaffManagementUI = renderStaffManagementUI;

function renderLoginStaffPicker() {
    const container = document.getElementById('loginStaffPicker');
    if (!container) return;

    if (!staffList || staffList.length === 0) {
        container.innerHTML = `<p style="color: var(--text-muted); font-size: 12px;">No staff registered yet. Default Admin access.</p>`;
        return;
    }

    // Smart Defaults: Station Profile matching (KDS -> Kitchen Chef, WAITER_MOBILE -> Floor Server) or last active staff
    const stationProfile = (typeof localStorage !== 'undefined') ? localStorage.getItem('billnaw_station_profile') : null;
    const savedStaffId = (typeof localStorage !== 'undefined') ? localStorage.getItem('billnaw_last_staff_id') : null;
    if (!selectedLoginStaffId || !staffList.some(s => String(s.id) === String(selectedLoginStaffId))) {
        if (stationProfile === 'KDS') {
            const chef = staffList.find(s => s.role === 'Kitchen Chef' || s.role === 'Chef');
            if (chef) selectedLoginStaffId = chef.id;
        } else if (stationProfile === 'WAITER_MOBILE') {
            const waiter = staffList.find(s => s.role === 'Floor Server' || s.role === 'Server');
            if (waiter) selectedLoginStaffId = waiter.id;
        }
        if (!selectedLoginStaffId || !staffList.some(s => String(s.id) === String(selectedLoginStaffId))) {
            if (savedStaffId && staffList.some(s => String(s.id) === String(savedStaffId))) {
                const matchedSaved = staffList.find(s => String(s.id) === String(savedStaffId));
                selectedLoginStaffId = matchedSaved ? matchedSaved.id : staffList[0].id;
            } else if (staffList.length > 0) {
                selectedLoginStaffId = staffList[0].id;
            }
        }
    }

    container.innerHTML = staffList.map(staff => {
        const initials = staff.name ? staff.name.split(' ').map(n => n[0]).join('').substring(0, 2).toUpperCase() : 'ST';
        const roleCls = staff.role ? `role-${_staffEsc(String(staff.role).toLowerCase())}` : 'role-cashier';
        const isSelected = (String(staff.id) === String(selectedLoginStaffId));
        const safeStaffId = _staffEsc(String(staff.id ?? ''));
        return `
            <div class="staff-card ${isSelected ? 'selected' : ''}" data-staff-id="${safeStaffId}" onclick="selectLoginStaff(this.dataset.staffId)">
                <div class="staff-avatar" style="margin: 0 auto 6px auto;">${_staffEsc(initials)}</div>
                <div class="staff-name">${_staffEsc(staff.name || '')}</div>
                <div style="margin-top: 4px;"><span class="staff-badge ${roleCls}">${_staffEsc(staff.role || '')}</span></div>
            </div>
        `;
    }).join('');

    // Auto-Advance Focus: Focus immediately on 4-digit PIN input
    setTimeout(() => {
        const pinInput = document.getElementById('staffLoginPinInput');
        if (pinInput && document.getElementById('loginOverlay') && document.getElementById('loginOverlay').style.display !== 'none') {
            pinInput.focus();
        }
    }, 80);
}
window.renderLoginStaffPicker = renderLoginStaffPicker;

function selectLoginStaff(staffId) {
    selectedLoginStaffId = staffId;
    renderLoginStaffPicker();
    const pinInput = document.getElementById('staffLoginPinInput');
    if (pinInput) {
        pinInput.value = '';
        pinInput.focus();
    }
}
window.selectLoginStaff = selectLoginStaff;

// 🔒 Fast Unlock & Smart PIN Recognition
let _terminalPinInFlight = false;
async function confirmStaffLogin() {
    if (_terminalPinInFlight) return;
    if (pinLockoutUntil && Date.now() < pinLockoutUntil) {
        const remainingSec = Math.ceil((pinLockoutUntil - Date.now()) / 1000);
        showToast(`Keypad locked due to failed attempts. Try again in ${remainingSec}s.`, "error");
        return;
    }

    const pinInput = document.getElementById('staffLoginPinInput');
    const enteredPin = pinInput ? pinInput.value.trim() : '';

    if (!enteredPin) {
        return showToast("Please enter your 4-digit PIN.");
    }

    _terminalPinInFlight = true;
    try {
    let staffToLogin = null;

    // 1. Check pre-selected staff first
    const preselected = (staffList || []).find(s => s.id === selectedLoginStaffId);
    if (preselected && await verifyStaffPin(preselected, enteredPin)) {
        staffToLogin = preselected;
    }

    // 2. SMART AUTO-RECOGNITION: Scan all staff members in current store
    // Recognizes staff automatically by their unique PIN without needing manual avatar pre-selection!
    if (!staffToLogin && Array.isArray(staffList)) {
        for (const s of staffList) {
            if (await verifyStaffPin(s, enteredPin)) {
                staffToLogin = s;
                selectedLoginStaffId = s.id;
                renderLoginStaffPicker(); // Visual auto-selection feedback
                break;
            }
        }
    }

    // 3. Admin PIN Fallback (no hardcoded '1234' fallback)
    const isValidAdminPin = (typeof verifyAdminPin === 'function')
        ? await verifyAdminPin(enteredPin)
        : (typeof hashString === 'function' && Boolean(shopProfile?.adminPinHash) && hashString(enteredPin) === shopProfile.adminPinHash);
    if (!staffToLogin && isValidAdminPin) {
        staffToLogin = (staffList || []).find(s => s.role === 'Admin') || { id: 1, name: "Admin", role: "Admin" };
        selectedLoginStaffId = staffToLogin.id;
        renderLoginStaffPicker();
    }

    // 4. Dual-path backend verification when local hashes are stripped/absent (supports auto-PIN scan without avatar selection)
    let backendIssuedToken = null;
    if (!staffToLogin) {
        const hasMissingLocalHashes = !Array.isArray(staffList) || staffList.length === 0 ||
            !_hasLocalAdminPinMaterial() ||
            staffList.some(s => s && !_hasLocalStaffPinMaterial(s));
        if (hasMissingLocalHashes) {
            const backendRes = await _verifyStaffPinWithBackend(preselected || null, enteredPin);
            if (backendRes && backendRes.ok) {
                failedPinAttempts = 0;
                pinLockoutUntil = null;
                const matchedLocal = (backendRes.staff && backendRes.staff.id !== undefined && Array.isArray(staffList))
                    ? staffList.find(s => String(s.id) === String(backendRes.staff.id))
                    : null;
                staffToLogin = matchedLocal
                    ? { ...matchedLocal, ...(backendRes.staff || {}) }
                    : (backendRes.staff || { id: 1, name: 'Admin', role: 'Admin' });
                if (staffToLogin && staffToLogin.id !== undefined) {
                    selectedLoginStaffId = staffToLogin.id;
                    renderLoginStaffPicker();
                }
                if (backendRes.requiresFirstLoginPinChange) {
                    openFirstLoginPinModal(staffToLogin, enteredPin);
                    return;
                }
                if (backendRes.staffToken) {
                    backendIssuedToken = backendRes.staffToken;
                    try {
                        localStorage.setItem('billnaw_staff_token', backendIssuedToken);
                        sessionStorage.setItem('billnaw_staff_token', backendIssuedToken);
                    } catch (_) {}
                    await _cacheVerifiedStaffPinLocally(staffToLogin, enteredPin);
                }
            } else if (backendRes && backendRes.adminPinSetupRequired) {
                if (pinInput) {
                    pinInput.value = '';
                    pinInput.focus();
                }
                showToast("Admin PIN is not configured yet. Please set one via Forgot PIN or Settings.", "warning");
                return;
            }
        }
    }

    if (staffToLogin) {
        failedPinAttempts = 0;
        pinLockoutUntil = null;
        const isFirstLogin = staffToLogin.mustChangePin === true || Boolean(staffToLogin.initialOtp && !staffToLogin.otpConsumed);
        if (isFirstLogin) {
            openFirstLoginPinModal(staffToLogin, enteredPin);
            return;
        }
        if (backendIssuedToken) {
            unlockTerminal(staffToLogin, true, { preserveStaffToken: true });
            _refreshFirebaseAuthOnStaffChange();
        } else {
            unlockTerminal(staffToLogin);
            Promise.resolve(requestSignedStaffToken(staffToLogin, enteredPin)).then((tok) => {
                if (tok) _refreshFirebaseAuthOnStaffChange();
            }).catch(() => {});
        }
    } else {
        failedPinAttempts++;
        if (pinInput) {
            pinInput.value = '';
            pinInput.focus();
        }
        const authBox = document.querySelector('#loginOverlay .auth-box');
        if (authBox) {
            authBox.classList.remove('pin-shake');
            void authBox.offsetWidth;
            authBox.classList.add('pin-shake');
            setTimeout(() => authBox.classList.remove('pin-shake'), 400);
        }
        if (failedPinAttempts >= 5) {
            pinLockoutUntil = Date.now() + 30000;
            showToast("5 failed PIN attempts. Keypad throttled for 30 seconds.", "error");
        } else {
            showToast(`❌ Incorrect PIN. (${5 - failedPinAttempts} attempts remaining)`);
        }
    }
    } finally {
        _terminalPinInFlight = false;
    }
}
window.confirmStaffLogin = confirmStaffLogin;
window.submitStaffPinLogin = confirmStaffLogin;

// ============================================================================
// 🛡️ CANONICAL FIREBASE STAFF ROLE & PERMISSIONS CACHE (Zero-Migration Safe)
// Auto-derives permissions & allowedTabs from role for all existing shops and
// merges any explicit Firebase overrides so role access works offline & live.
// ============================================================================
function buildStaffAccessProfile(staff) {
    const normRole = (staff && staff.role) ? normalizeRole(staff.role) : ROLES.SERVER;
    const isAdmin = (normRole === ROLES.ADMIN);
    const isManager = (normRole === ROLES.MANAGER);
    const isCashier = (normRole === ROLES.CASHIER);
    const isFloorServer = (normRole === ROLES.SERVER);
    const isChef = (normRole === ROLES.CHEF);

    const defaultAllowedTabs = isAdmin
        ? ['pos', 'tables', 'kds', 'menu', 'inventory', 'khata', 'customers', 'dashboard', 'whatsapp', 'staff', 'devices', 'settings']
        : isManager
            ? ['pos', 'tables', 'kds', 'menu', 'inventory', 'khata', 'customers', 'dashboard', 'settings']
            : isCashier
                ? ['pos', 'tables', 'customers', 'khata', 'menu', 'dashboard', 'settings']
                : isChef
                    ? ['kds', 'settings']
                    : ['tables', 'pos', 'settings'];

    const defaultPermissions = {
        canCheckout: isAdmin || isManager || isCashier,
        canReadyForBilling: isFloorServer,
        canPrintKot: isAdmin || isManager || isCashier || isFloorServer || isChef,
        canAccessReports: isAdmin || isManager,
        canManageMenu: isAdmin || isManager || isCashier,
        canManageStaff: isAdmin,
        canManageDevices: isAdmin,
        canAccessWhatsApp: isAdmin,
        canAccessSettings: true,
        canCloudShopLogout: isAdmin
    };

    const mergedPermissions = (staff && staff.permissions && typeof staff.permissions === 'object')
        ? { ...defaultPermissions, ...staff.permissions, canCheckout: isFloorServer ? false : (staff.permissions.canCheckout !== undefined ? Boolean(staff.permissions.canCheckout) : defaultPermissions.canCheckout) }
        : defaultPermissions;

    const mergedTabs = (staff && Array.isArray(staff.allowedTabs) && staff.allowedTabs.length > 0)
        ? Array.from(new Set([...staff.allowedTabs, 'settings']))
        : defaultAllowedTabs;

    return {
        id: staff ? staff.id : null,
        name: staff ? (staff.name || 'Staff') : 'Staff',
        role: normRole,
        permissions: mergedPermissions,
        allowedTabs: mergedTabs,
        syncedAt: Date.now()
    };
}
window.buildStaffAccessProfile = buildStaffAccessProfile;

function cacheStaffAccessProfile(staff) {
    const access = buildStaffAccessProfile(staff);
    const derivedStation = access.role === ROLES.CHEF ? 'KDS'
        : (access.role === ROLES.SERVER ? 'WAITER_MOBILE'
        : (access.role === ROLES.ADMIN ? 'ADMIN' : 'BILLING_COUNTER'));
    const activeObj = {
        id: access.id,
        name: access.name,
        role: access.role,
        permissions: access.permissions,
        allowedTabs: access.allowedTabs
    };
    currentStaff = activeObj;
    window.currentStaff = activeObj;
    window.currentStaffAccess = access;
    currentRole = (access.role === ROLES.ADMIN) ? 'admin' : 'staff';
    window.currentRole = currentRole;
    try {
        localStorage.setItem('billnaw_active_staff', JSON.stringify(activeObj));
        localStorage.setItem('billnaw_staff_access_cache', JSON.stringify(access));
        localStorage.setItem('billnaw_station_profile', derivedStation);
    } catch (e) {}
    return access;
}
window.cacheStaffAccessProfile = cacheStaffAccessProfile;

function getCachedStaffAccessProfile() {
    if (typeof window !== 'undefined' && window.currentStaffAccess) return window.currentStaffAccess;
    try {
        const raw = localStorage.getItem('billnaw_staff_access_cache');
        if (raw) return JSON.parse(raw);
    } catch (e) {}
    const active = (typeof currentStaff !== 'undefined' && currentStaff) ? currentStaff : (typeof window !== 'undefined' ? window.currentStaff : null);
    return active ? buildStaffAccessProfile(active) : null;
}
window.getCachedStaffAccessProfile = getCachedStaffAccessProfile;

const _staffTokenEpoch = { base: 0, elevated: 0, elevatedVoid: 0 };
const _staffTokenControllers = { base: null, elevated: null, elevatedVoid: null };

function clearSignedStaffTokens(lane = 'all') {
    const clearBase = lane === 'all' || lane === 'base';
    const clearElevated = lane === 'all' || lane === 'elevated';
    const clearElevatedVoid = lane === 'all' || lane === 'elevated' || lane === 'elevatedVoid';
    if (clearBase) {
        _staffTokenEpoch.base += 1;
        if (_staffTokenControllers.base) {
            try { _staffTokenControllers.base.abort(); } catch (e) {}
            _staffTokenControllers.base = null;
        }
        if (typeof window !== 'undefined') {
            window._staffTokenInFlightPromise = null;
        }
        try {
            localStorage.removeItem('billnaw_staff_token');
            sessionStorage.removeItem('billnaw_staff_token');
        } catch (e) {}
    }
    if (clearElevated) {
        _staffTokenEpoch.elevated += 1;
        if (_staffTokenControllers.elevated) {
            try { _staffTokenControllers.elevated.abort(); } catch (e) {}
            _staffTokenControllers.elevated = null;
        }
        try {
            sessionStorage.removeItem('billnaw_elevated_staff_token');
        } catch (e) {}
    }
    if (clearElevatedVoid) {
        _staffTokenEpoch.elevatedVoid += 1;
        if (_staffTokenControllers.elevatedVoid) {
            try { _staffTokenControllers.elevatedVoid.abort(); } catch (e) {}
            _staffTokenControllers.elevatedVoid = null;
        }
        if (typeof window !== 'undefined') {
            window._voidOverrideAuthorizedUntil = 0;
        }
        try {
            sessionStorage.removeItem('billnaw_void_override_token');
            sessionStorage.removeItem('billnaw_void_override_until');
        } catch (e) {}
    }
}
window.clearSignedStaffTokens = clearSignedStaffTokens;

function requestSignedStaffToken(staff, rawPin, options = {}) {
    if (!rawPin || typeof fetch !== 'function') return Promise.resolve(null);
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return Promise.resolve(null);
    const isElevate = Boolean(options && options.elevateMenu);
    const isElevateVoid = Boolean(options && options.elevateVoid);
    const isElevatedLane = isElevate || isElevateVoid;
    const lane = isElevateVoid ? 'elevatedVoid' : (isElevate ? 'elevated' : 'base');
    const shopToken = (typeof localStorage !== 'undefined' && localStorage.getItem('billnaw_auth_token'))
        || (typeof sessionStorage !== 'undefined' && sessionStorage.getItem('billnaw_auth_token'))
        || '';
    if (!shopToken) return Promise.resolve(null);
    const storeCode = String(
        (typeof shopProfile !== 'undefined' && shopProfile?.storeCode)
        || (typeof localStorage !== 'undefined' && (localStorage.getItem('billnaw_store_code') || localStorage.getItem('billnaw_shop_code')))
        || ''
    ).trim().toUpperCase();
    if (!storeCode) return Promise.resolve(null);

    // Clear any stale previous staff member's base token BEFORE incrementing epoch and fetching
    // so an aborted/slow fetch can never leave a previous lower-role token attached to requests.
    if (!isElevatedLane) {
        try {
            const existingBaseTok = (typeof localStorage !== 'undefined' && localStorage.getItem('billnaw_staff_token'))
                || (typeof sessionStorage !== 'undefined' && sessionStorage.getItem('billnaw_staff_token'))
                || '';
            if (existingBaseTok) {
                let clearExisting = true;
                try {
                    const parts = String(existingBaseTok).split('.');
                    if (parts.length === 3 && staff && staff.id !== undefined) {
                        const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
                        const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
                        const decoded = JSON.parse(atob(padded));
                        const expectedRoleNorm = String(staff.role || '').trim().toLowerCase();
                        const decodedRoleNorm = String(decoded?.role || '').trim().toLowerCase();
                        const sameRole = !expectedRoleNorm || !decodedRoleNorm ||
                            decodedRoleNorm === expectedRoleNorm ||
                            ((expectedRoleNorm === 'admin' || expectedRoleNorm === 'owner') && (decodedRoleNorm === 'admin' || decodedRoleNorm === 'owner'));
                        if (decoded && decoded.staffId !== undefined && String(decoded.staffId) === String(staff.id) &&
                            sameRole &&
                            String(decoded.storeCode || '').trim().toUpperCase() === storeCode) {
                            clearExisting = false;
                        }
                    }
                } catch (_) {}
                if (clearExisting) {
                    clearSignedStaffTokens('base');
                }
            }
        } catch (_) {}
    }

    const myEpoch = ++_staffTokenEpoch[lane];
    if (_staffTokenControllers[lane]) {
        try { _staffTokenControllers[lane].abort(); } catch (e) {}
    }

    const timeoutMs = (options && Number(options.timeoutMs)) || 8000;
    const maxAttempts = (options && Number.isFinite(Number(options.maxAttempts))) ? Math.max(1, Number(options.maxAttempts)) : (isElevatedLane ? 1 : 2);
    let activeController = null;

    let inFlightPromise = null;
    inFlightPromise = (async () => {
        try {
            let res = null;
            for (let attempt = 1; attempt <= maxAttempts; attempt++) {
                if (myEpoch !== _staffTokenEpoch[lane]) return null;
                if (typeof window !== 'undefined' && window.isTerminalLocked) return null;
                const controller = (typeof AbortController !== 'undefined') ? new AbortController() : null;
                activeController = controller;
                _staffTokenControllers[lane] = controller;
                const timeoutId = controller ? setTimeout(() => { try { controller.abort(); } catch (_) {} }, timeoutMs) : null;
                try {
                    const reqHeaders = {
                        'Content-Type': 'application/json',
                        'Authorization': `Bearer ${shopToken}`,
                        'x-auth-token': shopToken,
                        'x-shop-id': storeCode,
                        'x-store-code': storeCode
                    };
                    if (isElevate || isElevateVoid) {
                        const callerBaseToken = (typeof localStorage !== 'undefined' && localStorage.getItem('billnaw_staff_token'))
                            || (typeof sessionStorage !== 'undefined' && sessionStorage.getItem('billnaw_staff_token'))
                            || '';
                        if (callerBaseToken) {
                            reqHeaders['x-staff-token'] = callerBaseToken;
                        }
                    }
                    res = await fetch('/api/auth/staff-token', {
                        method: 'POST',
                        headers: reqHeaders,
                        body: JSON.stringify({
                            storeCode,
                            pin: String(rawPin).trim(),
                            staffId: staff && staff.id !== undefined ? staff.id : undefined,
                            elevateMenu: isElevate,
                            elevateVoid: isElevateVoid
                        }),
                        signal: controller ? controller.signal : undefined
                    });
                    if (timeoutId) clearTimeout(timeoutId);
                    break;
                } catch (fetchErr) {
                    if (timeoutId) clearTimeout(timeoutId);
                    if (attempt >= maxAttempts || myEpoch !== _staffTokenEpoch[lane]) {
                        if (typeof window !== 'undefined') {
                            window._lastStaffTokenResult = { ok: false, status: 0, error: fetchErr?.message || 'Fetch error' };
                        }
                        return null;
                    }
                    await new Promise(r => setTimeout(r, 300));
                }
            }
            if (!res || !res.ok) {
                const errJson = res ? await res.json().catch(() => null) : null;
                if (typeof window !== 'undefined') {
                    window._lastStaffTokenResult = {
                        ok: false,
                        status: res ? res.status : 0,
                        error: (errJson && errJson.error) || '',
                        adminPinSetupRequired: Boolean(errJson && errJson.adminPinSetupRequired)
                    };
                }
                if (!isElevatedLane && res && (res.status === 401 || res.status === 403)) {
                    clearSignedStaffTokens('base');
                }
                return null;
            }
            const data = await res.json();
            if (!data || !data.success || !data.staffToken) {
                if (typeof window !== 'undefined') {
                    window._lastStaffTokenResult = {
                        ok: false,
                        status: res.status,
                        error: (data && data.error) || 'Missing staff token',
                        requiresFirstLoginPinChange: Boolean(data && data.requiresFirstLoginPinChange)
                    };
                }
                return null;
            }
            if (typeof window !== 'undefined') {
                window._lastStaffTokenResult = { ok: true, status: res.status, staffToken: data.staffToken, staff: data.staff || null };
            }

            // Post-await staleness & race protection: never overwrite a newer switch, lock, logout, or tenant switch
            if (myEpoch !== _staffTokenEpoch[lane]) return null;
            if (typeof window !== 'undefined' && window.isTerminalLocked) return null;
            const currentStore = String(
                (typeof shopProfile !== 'undefined' && shopProfile?.storeCode)
                || (typeof localStorage !== 'undefined' && (localStorage.getItem('billnaw_store_code') || localStorage.getItem('billnaw_shop_code')))
                || ''
            ).trim().toUpperCase();
            if (currentStore && currentStore !== storeCode) return null;

            if (isElevateVoid) {
                const voidUntil = Number((typeof window !== 'undefined' && window._voidOverrideAuthorizedUntil) || (typeof sessionStorage !== 'undefined' && sessionStorage.getItem('billnaw_void_override_until')) || 0);
                if (!(voidUntil > Date.now())) return null;
                try { sessionStorage.setItem('billnaw_void_override_token', data.staffToken); } catch (e) {}
            } else if (isElevate) {
                const pinAuthUntil = Number((typeof window !== 'undefined' && window._menuAdminPinAuthorizedUntil) || (typeof sessionStorage !== 'undefined' && sessionStorage.getItem('billnaw_admin_pin_auth_until')) || 0);
                if (!(pinAuthUntil > Date.now())) return null;
                try { sessionStorage.setItem('billnaw_elevated_staff_token', data.staffToken); } catch (e) {}
            } else {
                const activeStaffNow = (typeof window !== 'undefined' && window.currentStaff) || (typeof currentStaff !== 'undefined' ? currentStaff : null);
                if (!activeStaffNow) return null;
                if (staff && staff.id !== undefined && String(activeStaffNow.id) !== String(staff.id)) return null;
                try {
                    localStorage.setItem('billnaw_staff_token', data.staffToken);
                    sessionStorage.setItem('billnaw_staff_token', data.staffToken);
                } catch (e) {}
            }
            return data.staffToken;
        } catch (e) {
            // Offline-safe: local shift continues seamlessly without blocking POS checkout
            return null;
        } finally {
            if (_staffTokenControllers[lane] === activeController) {
                _staffTokenControllers[lane] = null;
            }
            if (!isElevatedLane && typeof window !== 'undefined' && window._staffTokenInFlightPromise === inFlightPromise) {
                window._staffTokenInFlightPromise = null;
            }
        }
    })();

    if (!isElevatedLane && typeof window !== 'undefined') {
        window._staffTokenInFlightPromise = inFlightPromise;
    }
    return inFlightPromise;
}
window.requestSignedStaffToken = requestSignedStaffToken;

function unlockTerminal(staff, showWelcomeToast = true, options = {}) {
    isTerminalLocked = false;
    window.isTerminalLocked = false;
    if (typeof window !== 'undefined') {
        window._isDefaultBootStaffFallback = false;
        window._menuAdminPinAuthorizedUntil = 0;
    }
    if (options && options.preserveStaffToken === true) {
        clearSignedStaffTokens('elevated');
    } else {
        clearSignedStaffTokens('all');
    }
    const accessProfile = cacheStaffAccessProfile(staff);
    try {
        sessionStorage.removeItem('billnaw_admin_pin_auth_until');
        localStorage.removeItem('billnaw_terminal_locked');
        localStorage.setItem('billnaw_last_staff_id', staff.id);
        localStorage.setItem('billnaw_pin_verified_at', Date.now().toString());
    } catch (e) {}

    // Milestone 4: Staff Session Lifecycle & Cloud Sync
    const devId = (typeof getOrCreateDeviceId === 'function') ? getOrCreateDeviceId() : (localStorage.getItem('billnaw_device_id') || localStorage.getItem('bongbhoj_device_id') || 'DEV_MASTER');
    const sessionId = `sess_${devId}_${staff.id}`;
    window.currentSessionId = sessionId;
    try {
        localStorage.setItem('billnaw_current_session_id', sessionId);
    } catch (e) {}

    const devName = localStorage.getItem('billnaw_station_name') || (window.currentDeviceRecord && window.currentDeviceRecord.deviceName) || 'Counter 1';
    const stationProfile = localStorage.getItem('billnaw_station_profile') || (accessProfile.role === ROLES.SERVER ? 'WAITER_MOBILE' : (accessProfile.role === ROLES.CHEF ? 'KDS' : 'BILLING_COUNTER'));
    const nowIso = new Date().toISOString();
    const sessionRecord = {
        sessionId: sessionId,
        staffId: staff.id,
        staffName: staff.name,
        staffRole: staff.role || 'Cashier',
        deviceId: devId,
        deviceName: devName,
        stationProfile: stationProfile,
        status: 'ONLINE',
        shiftStartedAt: nowIso,
        lastActiveAt: nowIso,
        isLocked: false
    };

    if (typeof syncSessionRecordToCloud === 'function') {
        syncSessionRecordToCloud(sessionRecord);
    }
    if (typeof startSessionHeartbeat === 'function') {
        startSessionHeartbeat(sessionRecord);
    }
    if (typeof registerStaffSessionCloud === 'function') {
        registerStaffSessionCloud(staff);
    }

    const overlay = document.getElementById('loginOverlay');
    if (overlay) overlay.style.display = 'none';
    const pinInput = document.getElementById('staffLoginPinInput');
    if (pinInput) pinInput.value = '';

    enforcePermissions();
    updateStaffTopbarDisplay();
    if (typeof attachFirestoreListener === 'function') {
        try { attachFirestoreListener(); } catch(_) {}
    }
    if (typeof ensureShopProfileHydrated === 'function') {
        Promise.resolve(ensureShopProfileHydrated()).then(() => {
            if (typeof updateProfileVisuals === 'function') updateProfileVisuals();
        }).catch(() => {});
    } else if (typeof updateProfileVisuals === 'function') {
        updateProfileVisuals();
    }

    // Milestone 3: Route immediately to tailored station view
    const initialView = (typeof resolveInitialViewForStation === 'function')
        ? resolveInitialViewForStation(typeof getStationProfile === 'function' ? getStationProfile() : null, staff ? staff.role : null)
        : 'pos';
    if (typeof switchView === 'function') {
        switchView(initialView);
    } else if (typeof switchTab === 'function') {
        switchTab(initialView);
    }
    if (typeof applyStationProfileRestrictions === 'function') {
        applyStationProfileRestrictions();
    }
    if (typeof evaluateKitchenStationConsumer === 'function') {
        try { evaluateKitchenStationConsumer(); } catch (_) {}
    }
    if (typeof publishDevicePrinterCapability === 'function') {
        try { publishDevicePrinterCapability(true); } catch (_) {}
    }
    if (typeof checkAndRolloverStaleTables === 'function') {
        checkAndRolloverStaleTables({ force: true });
    }

    if (showWelcomeToast && typeof showToast === 'function') {
        showToast(`Welcome, ${currentStaff.name}! (${currentStaff.role || 'Staff'})`);
    }
}
window.unlockTerminal = unlockTerminal;

function lockTerminal(notify = true) {
    // Do NOT open PIN lock overlay while unauthenticated, during shop login, cloud sync, or v3 update install
    const isAuthStore = (typeof isStoreAuthenticated === 'function')
        ? isStoreAuthenticated()
        : Boolean((typeof localStorage !== 'undefined') && (localStorage.getItem('billnaw_auth_token') || localStorage.getItem('billnaw_auth_mode') === 'demo'));
    const activeOv = (typeof window.getActiveAuthOverlay === 'function') ? window.getActiveAuthOverlay() : null;
    if (!isAuthStore || activeOv === 'shopAuthModal' || activeOv === 'cloudSyncOverlay' || activeOv === 'appUpdateInstallOverlay' || activeOv === 'devicePairingOverlay') {
        return;
    }

    isTerminalLocked = true;
    window.isTerminalLocked = true;
    if (typeof stopSessionHeartbeat === 'function') stopSessionHeartbeat();
    if (typeof stopStaffPresenceHeartbeat === 'function') stopStaffPresenceHeartbeat();
    currentStaff = null;
    window.currentStaff = null;
    if (typeof window !== 'undefined') window._menuAdminPinAuthorizedUntil = 0;
    clearSignedStaffTokens();
    if (typeof window !== 'undefined') {
        if (typeof window.signOutFirebaseForTerminalLock === 'function') {
            window.signOutFirebaseForTerminalLock().catch(() => {});
        } else if (window.auth && typeof window.firebaseSignOut === 'function') {
            window.firebaseSignOut(window.auth).catch(() => {});
        }
    }
    try {
        sessionStorage.removeItem('billnaw_admin_pin_auth_until');
        sessionStorage.removeItem('billnaw_active_staff');
        localStorage.removeItem('billnaw_active_staff');
        localStorage.setItem('billnaw_terminal_locked', 'true');
    } catch (e) {}

    // P2: Dismiss open operational modals while preserving auth & security lockout overlays
    if (typeof document !== 'undefined') {
        const preservedAuthIds = new Set([
            'loginOverlay', 'shopAuthModal', 'cloudSyncOverlay', 'appUpdateInstallOverlay',
            'devicePairingOverlay', 'deviceRevokedOverlay', 'deviceLockedOverlay',
            'subscriptionRevokedOverlay', 'activationOverlay'
        ]);
        if (typeof closePrinterSelectModal === 'function') {
            try { closePrinterSelectModal(null); } catch (_) {}
        }
        document.querySelectorAll('.modal-overlay').forEach(m => {
            if (m && !preservedAuthIds.has(m.id)) {
                m.style.display = 'none';
            }
        });
    }

    if (typeof window.setActiveAuthOverlay === 'function') {
        window.setActiveAuthOverlay('loginOverlay');
    } else {
        const overlay = document.getElementById('loginOverlay');
        if (overlay) {
            overlay.style.display = 'flex';
            overlay.style.zIndex = '1000005';
        }
    }
    renderLoginStaffPicker();
    const pinInput = document.getElementById('staffLoginPinInput');
    if (pinInput) {
        pinInput.value = '';
        setTimeout(() => pinInput.focus(), 60);
    }
    if (notify && typeof showToast === 'function') {
        showToast("🔒 POS Terminal Locked. Enter staff PIN to resume.", "info");
    }
}
window.lockTerminal = lockTerminal;

// ============================================================================
// 📡 Milestone 4: Session Heartbeat, Remote Lockout & Live Session Hub
// ============================================================================

let sessionHeartbeatInterval = null;
let lastLocalActivityTimestamp = Date.now();
let lastCloudHeartbeatTimestamp = 0;
let currentSessionRecord = null;

function trackUserInteraction() {
    lastLocalActivityTimestamp = Date.now();
}

function startSessionHeartbeat(sessionRecord) {
    stopSessionHeartbeat();
    currentSessionRecord = sessionRecord;
    lastLocalActivityTimestamp = Date.now();
    lastCloudHeartbeatTimestamp = Date.now();

    if (typeof window !== 'undefined' && window.addEventListener) {
        window.addEventListener('pointerdown', trackUserInteraction, { passive: true });
        window.addEventListener('keydown', trackUserInteraction, { passive: true });
        window.addEventListener('touchstart', trackUserInteraction, { passive: true });
    }

    sessionHeartbeatInterval = setInterval(async () => {
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
        if (!currentSessionRecord || !currentSessionRecord.sessionId) return;
        if (isTerminalLocked) return;

        const now = Date.now();
        const inactiveMs = now - lastLocalActivityTimestamp;
        const timeSinceCloudHeartbeat = now - lastCloudHeartbeatTimestamp;

        if (timeSinceCloudHeartbeat >= 300 * 1000) {
            if (inactiveMs <= 5 * 60 * 1000) {
                const nowIso = new Date().toISOString();
                currentSessionRecord.lastActiveAt = nowIso;
                currentSessionRecord.status = 'ONLINE';
                lastCloudHeartbeatTimestamp = now;
                if (typeof syncSessionRecordToCloud === 'function') {
                    await syncSessionRecordToCloud(currentSessionRecord);
                }
            } else if (currentSessionRecord.status === 'ONLINE') {
                currentSessionRecord.status = 'IDLE';
                lastCloudHeartbeatTimestamp = now;
                if (typeof syncSessionRecordToCloud === 'function') {
                    await syncSessionRecordToCloud(currentSessionRecord);
                }
            }
        }
    }, 30 * 1000);
}
window.startSessionHeartbeat = startSessionHeartbeat;

function stopSessionHeartbeat() {
    if (sessionHeartbeatInterval) {
        clearInterval(sessionHeartbeatInterval);
        sessionHeartbeatInterval = null;
    }
    currentSessionRecord = null;
    if (typeof window !== 'undefined' && window.removeEventListener) {
        window.removeEventListener('pointerdown', trackUserInteraction);
        window.removeEventListener('keydown', trackUserInteraction);
        window.removeEventListener('touchstart', trackUserInteraction);
    }
}
window.stopSessionHeartbeat = stopSessionHeartbeat;

function formatShiftDuration(shiftStartedAt, now = new Date()) {
    if (!shiftStartedAt) return '0m';
    const start = new Date(shiftStartedAt).getTime();
    if (isNaN(start)) return '0m';
    const current = new Date(now).getTime();
    const diffMs = Math.max(0, current - start);
    const diffMins = Math.floor(diffMs / 60000);
    if (diffMins === 0) return '0m';
    const hours = Math.floor(diffMins / 60);
    const mins = diffMins % 60;
    if (hours === 0) return `${mins}m`;
    return `${hours}h ${mins}m`;
}
window.formatShiftDuration = formatShiftDuration;

function isSessionOnline(lastActiveAt, now = new Date(), thresholdMinutes = 5) {
    if (!lastActiveAt) return false;
    const last = new Date(lastActiveAt).getTime();
    if (isNaN(last)) return false;
    const current = new Date(now).getTime();
    const diffMinutes = (current - last) / (1000 * 60);
    return diffMinutes <= thresholdMinutes;
}
window.isSessionOnline = isSessionOnline;

function formatLastActiveTime(lastActiveAt, now = new Date()) {
    if (!lastActiveAt) return 'Active just now';
    const last = new Date(lastActiveAt).getTime();
    if (isNaN(last)) return 'Active just now';
    const current = new Date(now).getTime();
    const diffMs = Math.max(0, current - last);
    const diffMins = Math.floor(diffMs / 60000);
    if (diffMins <= 0) return 'Active just now';
    if (diffMins < 60) return `Active ${diffMins}m ago`;
    const hours = Math.floor(diffMins / 60);
    return `Active ${hours}h ago`;
}
window.formatLastActiveTime = formatLastActiveTime;

function lockTerminalByRemote(lockedSession) {
    if (typeof isMasterTerminal === 'function' && isMasterTerminal()) return false;
    if (typeof localStorage !== 'undefined' && localStorage.getItem('billnaw_is_master') === 'true') return false;
    const activeRoleForLock = (typeof currentStaff !== 'undefined' && currentStaff && currentStaff.role)
        ? normalizeRole(currentStaff.role)
        : ((typeof window !== 'undefined' && window.currentStaff && window.currentStaff.role) ? normalizeRole(window.currentStaff.role) : '');
    if (activeRoleForLock === ROLES.ADMIN || (lockedSession && lockedSession.staffRole === 'Admin')) return false;

    // 1. Clear in-progress cart (Customer Privacy)
    if (typeof clearCart === 'function') clearCart();
    if (typeof window !== 'undefined' && typeof window.clearCart === 'function') window.clearCart();
    if (typeof window !== 'undefined') window.cart = [];
    if (typeof currentCart !== 'undefined') currentCart = [];
    if (typeof renderCart === 'function') renderCart();
    try { localStorage.removeItem('billnaw_active_cart'); } catch (e) {}

    // 2. Purge active staff
    if (typeof stopSessionHeartbeat === 'function') stopSessionHeartbeat();
    if (typeof stopStaffPresenceHeartbeat === 'function') stopStaffPresenceHeartbeat();
    if (typeof window !== 'undefined') {
        window.currentSessionId = null;
        window.currentStaff = null;
        window.currentRole = null;
        window._menuAdminPinAuthorizedUntil = 0;
    }
    clearSignedStaffTokens();
    if (typeof window !== 'undefined') {
        if (typeof window.signOutFirebaseForTerminalLock === 'function') {
            window.signOutFirebaseForTerminalLock().catch(() => {});
        } else if (window.auth && typeof window.firebaseSignOut === 'function') {
            window.firebaseSignOut(window.auth).catch(() => {});
        }
    }
    try {
        sessionStorage.removeItem('billnaw_admin_pin_auth_until');
        sessionStorage.removeItem('billnaw_active_staff');
        localStorage.removeItem('billnaw_current_session_id');
        localStorage.removeItem('billnaw_active_staff');
        localStorage.removeItem('billnaw_last_staff_id');
    } catch (e) {}
    currentStaff = null;
    currentRole = null;
    if (typeof updateStaffTopbarDisplay === 'function') updateStaffTopbarDisplay();

    // 3. Dismiss open modals
    if (typeof document !== 'undefined') {
        document.querySelectorAll('.modal-overlay').forEach(m => {
            if (m.id !== 'loginOverlay') m.style.display = 'none';
        });
    }

    // 4. Set locked flags
    isTerminalLocked = true;
    if (typeof window !== 'undefined') window.isTerminalLocked = true;
    try { localStorage.setItem('billnaw_terminal_locked', 'true'); } catch (e) {}

    // 5. Engage #loginOverlay via state machine (only if store is authenticated; never trample shopAuth/pairing/update overlays)
    const isAuthStoreRemote = (typeof isStoreAuthenticated === 'function')
        ? isStoreAuthenticated()
        : Boolean(typeof localStorage !== 'undefined' && (localStorage.getItem('billnaw_auth_token') || localStorage.getItem('billnaw_auth_mode') === 'demo'));
    const curOvRemote = (typeof window.getActiveAuthOverlay === 'function') ? window.getActiveAuthOverlay() : null;
    if (isAuthStoreRemote && curOvRemote !== 'shopAuthModal' && curOvRemote !== 'appUpdateInstallOverlay' && curOvRemote !== 'devicePairingOverlay') {
        if (typeof window.setActiveAuthOverlay === 'function') {
            window.setActiveAuthOverlay('loginOverlay');
        } else {
            const overlay = typeof document !== 'undefined' ? document.getElementById('loginOverlay') : null;
            if (overlay) {
                overlay.style.display = 'flex';
                overlay.style.zIndex = '1000005';
            }
        }
    }

    // 6. Render login staff picker
    if (typeof renderLoginStaffPicker === 'function') renderLoginStaffPicker();

    // 7. Clear & focus PIN input
    const pinInput = typeof document !== 'undefined' ? document.getElementById('staffLoginPinInput') : null;
    if (pinInput) {
        pinInput.value = '';
        setTimeout(() => pinInput.focus(), 80);
    }

    // 8. Operator notification
    if (typeof showToast === 'function') {
        showToast("🔒 Session remotely locked by Administrator. Enter staff PIN to resume.", "warning");
    }

    // Enforce locked permissions
    if (typeof enforcePermissions === 'function') enforcePermissions();

    // 9. Dispatch event
    if (typeof window !== 'undefined' && window.dispatchEvent) {
        window.dispatchEvent(new CustomEvent('billnaw:terminal-remotely-locked', {
            detail: { session: lockedSession, timestamp: new Date().toISOString() }
        }));
    }
}
window.lockTerminalByRemote = lockTerminalByRemote;

async function remoteLockStaffSession(sessionId) {
    if (!sessionId) return { error: { code: 'INVALID_ID', message: 'sessionId is required' } };

    // RBAC validation: only Admin or authorized staff with can_manage_staff can execute remote lock
    const active = (typeof currentStaff !== 'undefined' && currentStaff) ? currentStaff : (typeof window !== 'undefined' ? window.currentStaff : null);
    const canManage = (active && (normalizeRole(active.role) === ROLES.ADMIN || hasPermission(active, 'can_manage_staff'))) ||
                      (!active && currentRole === 'admin') ||
                      (typeof isMasterTerminal === 'function' && isMasterTerminal()) ||
                      (typeof localStorage !== 'undefined' && localStorage.getItem('billnaw_is_master') === 'true');
    if (!canManage) {
        if (typeof showToast === 'function') showToast('Only Administrators can remotely lock sessions.', 'warning');
        return { error: { code: 'UNAUTHORIZED', message: 'Admin role required' } };
    }

    // Retrieve active sessions list
    let sessions = (typeof window !== 'undefined' && window.activeStaffSessions) || [];
    if ((!sessions || sessions.length === 0) && typeof localStorage !== 'undefined') {
        try {
            const cached = localStorage.getItem('billnaw_active_sessions');
            if (cached) sessions = JSON.parse(cached);
        } catch (e) {}
    }

    const session = sessions.find(s => s.sessionId === sessionId || s.id === sessionId);
    if (!session) {
        if (typeof showToast === 'function') showToast('Session not found', 'warning');
        return { data: null, error: { code: 'SESSION_NOT_FOUND', message: 'Session not found' } };
    }

    // Master Admin protection guard
    const myDevId = (typeof getOrCreateDeviceId === 'function') ? getOrCreateDeviceId() : (typeof localStorage !== 'undefined' ? (localStorage.getItem('billnaw_device_id') || localStorage.getItem('bongbhoj_device_id')) : null);
    const isMaster = (typeof isMasterTerminal === 'function' && isMasterTerminal()) || (typeof localStorage !== 'undefined' && localStorage.getItem('billnaw_is_master') === 'true');
    if (session.isMaster === true || session.deviceId === 'DEV_MASTER_01' || (session.deviceId === myDevId && isMaster) || normalizeRole(session.staffRole) === ROLES.ADMIN) {
        if (typeof showToast === 'function') showToast('Master Admin Terminal cannot be remotely locked.', 'warning');
        return { error: { code: 'IMMUNE_TARGET', message: 'Master Admin Terminal cannot be remotely locked' } };
    }

    // Idempotency: if already ended, do not reactivate
    if (session.status === 'ENDED') {
        return { data: session, error: null };
    }
    // If already locked, return idempotently
    if (session.status === 'LOCKED' && session.isLocked === true) {
        return { data: session, error: null };
    }

    const updates = {
        status: 'LOCKED',
        isLocked: true,
        lockedAt: new Date().toISOString(),
        lockedByAdminId: currentStaff ? currentStaff.id : 'admin'
    };

    // Optimistic local update
    Object.assign(session, updates);
    if (typeof window !== 'undefined' && window.activeStaffSessions) {
        const idx = window.activeStaffSessions.findIndex(s => s.sessionId === sessionId || s.id === sessionId);
        if (idx >= 0) window.activeStaffSessions[idx] = { ...window.activeStaffSessions[idx], ...updates };
    }
    try {
        localStorage.setItem('billnaw_active_sessions', JSON.stringify(sessions));
    } catch (e) {}

    // Cloud synchronization (Admin SDK backend API first, legacy Firestore fallback only when offline/test sandbox)
    try {
        const activeShopToken = (typeof localStorage !== 'undefined' && localStorage.getItem('billnaw_auth_token'))
            || (typeof sessionStorage !== 'undefined' && sessionStorage.getItem('billnaw_auth_token'))
            || '';
        const storeCode = String(
            (typeof shopProfile !== 'undefined' && shopProfile?.storeCode)
            || (typeof localStorage !== 'undefined' && (localStorage.getItem('billnaw_store_code') || localStorage.getItem('billnaw_shop_code')))
            || ''
        ).trim().toUpperCase();
        if (typeof window !== 'undefined' && typeof window.dispatchBackendSessionSync === 'function') {
            await window.dispatchBackendSessionSync('remote_lock', { sessionId, ...updates });
        } else if (typeof fetch === 'function' && activeShopToken && storeCode && (typeof navigator === 'undefined' || navigator.onLine !== false)) {
            const staffToken = (typeof localStorage !== 'undefined' && localStorage.getItem('billnaw_staff_token'))
                || (typeof sessionStorage !== 'undefined' && sessionStorage.getItem('billnaw_staff_token'))
                || '';
            await fetch('/api/sessions/sync', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${activeShopToken}`,
                    'x-auth-token': activeShopToken,
                    'x-shop-id': storeCode,
                    'x-store-code': storeCode,
                    ...(staffToken ? { 'x-staff-token': staffToken } : {})
                },
                body: JSON.stringify({ storeCode, action: 'remote_lock', sessionId, session: { sessionId, ...updates }, ...updates })
            });
        } else if (typeof setTenantSession === 'function') {
            await setTenantSession(sessionId, updates);
        } else if (typeof syncSessionRecordToCloud === 'function') {
            await syncSessionRecordToCloud({ sessionId, ...updates });
        } else if ((!activeShopToken || typeof fetch !== 'function') && typeof window !== 'undefined' && window.firestoreDB && window.firestoreSetDoc && typeof getStoreSubdocRef === 'function') {
            const sRef = getStoreSubdocRef('sessions', sessionId);
            if (sRef) await window.firestoreSetDoc(sRef, updates, { merge: true });
        }
    } catch (err) {
        console.warn('remoteLockStaffSession cloud sync error:', err.message);
    }

    if (typeof renderLiveSessionCards === 'function') renderLiveSessionCards();
    if (typeof showToast === 'function') {
        showToast(`🔒 Remote lock signal dispatched to ${session.staffName || 'session'}.`, 'success');
    }
    return { data: session, error: null };
}
window.remoteLockStaffSession = remoteLockStaffSession;
window.remoteLockSession = remoteLockStaffSession;

function renderLiveSessionCards() {
    const container = typeof document !== 'undefined' ? document.getElementById('activeSessionsListContainer') : null;
    if (!container) return;

    let sessions = (typeof window !== 'undefined' && window.activeStaffSessions) || [];
    if ((!sessions || sessions.length === 0) && typeof localStorage !== 'undefined') {
        try {
            const cached = localStorage.getItem('billnaw_active_sessions');
            if (cached) sessions = JSON.parse(cached);
        } catch (e) {}
    }

    // Modern Revocation-Safe Filter: purge revoked, ended, or deleted staff sessions
    const sList = (typeof staffList !== 'undefined' && Array.isArray(staffList)) ? staffList : (window.staffList || []);
    const existingStaffIds = new Set(sList.map(s => String(s.id)));

    sessions = (Array.isArray(sessions) ? sessions : []).filter(s => {
        if (!s) return false;
        if (s.status === 'REVOKED' || s.status === 'DELETED' || s.status === 'ENDED') return false;
        if (s.staffId && !existingStaffIds.has(String(s.staffId))) return false;
        return true;
    });

    if (sessions.length === 0) {
        container.innerHTML = `
            <div style="text-align: center; padding: 24px; color: var(--text-muted); font-size: 13px;">
                No active staff sessions found. This device is the primary counter terminal.
            </div>
        `;
        return;
    }

    const esc = typeof escapeHtml === 'function' ? escapeHtml : (str => String(str || '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])));
    const myDevId = (typeof getOrCreateDeviceId === 'function') ? getOrCreateDeviceId() : (typeof localStorage !== 'undefined' ? (localStorage.getItem('billnaw_device_id') || localStorage.getItem('bongbhoj_device_id')) : null);
    const mySessId = (typeof window !== 'undefined' && window.currentSessionId) || (typeof localStorage !== 'undefined' ? localStorage.getItem('billnaw_current_session_id') : null);
    const isMaster = (typeof isMasterTerminal === 'function' && isMasterTerminal()) || (typeof localStorage !== 'undefined' && localStorage.getItem('billnaw_is_master') === 'true');

    container.innerHTML = sessions.map(s => {
        const staffName = s.staffName || 'Staff Member';
        const staffRole = s.staffRole || 'Cashier';
        const initials = staffName.split(' ').map(p => p[0]).join('').slice(0, 2).toUpperCase() || 'ST';
        const devName = s.deviceName || (s.deviceId ? `Terminal ${s.deviceId.slice(-4)}` : 'POS Terminal');
        const devId = s.deviceId || '';
        const isCurrent = Boolean((s.sessionId && s.sessionId === mySessId) || (devId && devId === myDevId));
        const isMasterDevice = Boolean(s.isMaster || devId === 'DEV_MASTER_01' || (isMaster && isCurrent));

        const now = Date.now();
        const lastActiveMs = s.lastActiveAt ? new Date(s.lastActiveAt).getTime() : 0;
        const diffMinutes = lastActiveMs ? Math.floor((now - lastActiveMs) / 60000) : 0;

        const isLocked = s.status === 'LOCKED' || s.isLocked === true;
        const isOnline = !isLocked && (s.status === 'ONLINE' || isSessionOnline(s.lastActiveAt));
        const isIdle = !isLocked && !isOnline;

        let dotClass = 'presence-dot online';
        let statusTitle = 'Online';
        let activityStr = '';
        if (isLocked) {
            dotClass = 'presence-dot locked';
            statusTitle = 'Locked';
            activityStr = 'Locked';
        } else if (isOnline) {
            dotClass = 'presence-dot online';
            statusTitle = 'Active now';
            activityStr = 'Active now';
        } else {
            dotClass = 'presence-dot idle';
            statusTitle = 'Inactive';
            if (diffMinutes < 60) {
                activityStr = `Inactive for ${Math.max(1, diffMinutes)}m`;
            } else {
                const hours = Math.floor(diffMinutes / 60);
                const remM = diffMinutes % 60;
                activityStr = `Inactive for ${hours}h${remM > 0 ? ' ' + remM + 'm' : ''}`;
            }
        }

        const durationStr = formatShiftDuration(s.shiftStartedAt);
        const roleClean = String(staffRole).toLowerCase().replace(/[^a-z0-9-]+/g, '-');
        const roleBadgeClass = `staff-badge role-${esc(roleClean)}`;

        let actionHtml = '';
        if (isMasterDevice) {
            actionHtml = `<span class="minimal-pill is-emerald">Master</span>`;
        } else if (isCurrent) {
            actionHtml = `<span class="minimal-pill is-mint">This Device</span>`;
        } else if (isLocked) {
            actionHtml = `<span class="minimal-pill is-danger">Locked</span>`;
        } else {
            actionHtml = `
                <button type="button" class="btn btn-outline minimal-action-btn is-danger session-remote-lock-btn" data-session-id="${esc(String(s.sessionId || s.id || ''))}" onclick="remoteLockStaffSession(this.dataset.sessionId)" aria-label="Remote Lock ${esc(staffName)}">
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
                        <rect x="3" y="11" width="18" height="11" rx="2" ry="2"></rect>
                        <path d="M7 11V7a5 5 0 0 1 10 0v4"></path>
                    </svg>
                    <span>Lock</span>
                </button>
            `;
        }

        const dotStateCls = isLocked ? 'is-revoked' : (isOnline ? 'is-online' : 'is-idle');
        return `
            <div class="session-card minimal-session-card ${isLocked ? 'is-locked' : ''}">
                <div class="minimal-device-main">
                    <div class="session-avatar minimal-session-avatar">${esc(initials)}</div>
                    <div class="minimal-device-info">
                        <div class="minimal-device-title-row">
                            <strong class="minimal-device-name">${esc(staffName)}</strong>
                            <span class="${roleBadgeClass} minimal-role-chip">${esc(staffRole)}</span>
                        </div>
                        <div class="minimal-device-meta">
                            <span class="minimal-status-dot ${dotStateCls}" title="${esc(statusTitle)}"></span>
                            <span>${esc(activityStr)}</span>
                            <span class="minimal-meta-sep">·</span>
                            <span>${esc(devName)}</span>
                            <span class="minimal-meta-sep">·</span>
                            <span>Shift ${esc(durationStr)}</span>
                        </div>
                    </div>
                </div>
                <div class="minimal-device-actions">
                    ${actionHtml}
                </div>
            </div>
        `;
    }).join('');
}
window.renderLiveSessionCards = renderLiveSessionCards;

function quickStaffLoginAsSelected() {
    if (window.STRICT_RBAC_MODE !== false) {
        showToast("Strict RBAC active: PIN entry required to unlock terminal.", "warning");
        const pinInput = document.getElementById('staffLoginPinInput');
        if (pinInput) pinInput.focus();
        return;
    }
    const matchedStaff = staffList.find(s => s.id === selectedLoginStaffId) || staffList[0];
    if (matchedStaff && matchedStaff.mustChangePin === true) {
        showToast("First-time login requires PIN verification. Enter temporary PIN.", "warning");
        const pinInput = document.getElementById('staffLoginPinInput');
        if (pinInput) pinInput.focus();
        return;
    }
    unlockTerminal(matchedStaff || { id: 2, name: "Staff", role: "Cashier" });
    showToast(`Quick POS Session: ${currentStaff.name}`);
}
window.quickStaffLoginAsSelected = quickStaffLoginAsSelected;

function updateStaffTopbarDisplay(staffNameArg = null, staffRoleArg = null) {
    const el = document.getElementById('activeStaffName');
    const slideStaffName = document.getElementById('slideStaffName');
    const popoverStaffName = document.getElementById('popoverStaffName');
    const active = (typeof currentStaff !== 'undefined' && currentStaff) ? currentStaff : (typeof window !== 'undefined' ? window.currentStaff : null);
    const roleBadge = staffRoleArg || (active && active.role) || 'Locked';
    const name = staffNameArg || (active && active.name) || 'Locked';

    if (el) {
        el.innerHTML = `${_staffEsc(name)} <span style="font-size: 10px; font-weight: 700; padding: 2px 6px; border-radius: 6px; background: rgba(20,56,50,0.1); color: var(--primary); margin-left: 4px;">${_staffEsc(roleBadge)}</span>`;
    }
    if (slideStaffName) slideStaffName.innerText = `${name} (${roleBadge})`;
    if (popoverStaffName) popoverStaffName.innerText = `${name} (${roleBadge})`;
}
window.updateStaffTopbarDisplay = updateStaffTopbarDisplay;

// 🔢 Keypad Touch Handlers for Terminal PIN Pad
function appendTerminalPin(digit) {
    const pinInput = document.getElementById('staffLoginPinInput');
    if (!pinInput) return;
    if (pinInput.value.length < 4) {
        pinInput.value += digit;
    }
    if (pinInput.value.length === 4) {
        confirmStaffLogin();
    }
}
window.appendTerminalPin = appendTerminalPin;

function clearTerminalPin() {
    const pinInput = document.getElementById('staffLoginPinInput');
    if (pinInput) {
        pinInput.value = '';
        pinInput.focus();
    }
}
window.clearTerminalPin = clearTerminalPin;

function backspaceTerminalPin() {
    const pinInput = document.getElementById('staffLoginPinInput');
    if (pinInput && pinInput.value.length > 0) {
        pinInput.value = pinInput.value.slice(0, -1);
    }
}
window.backspaceTerminalPin = backspaceTerminalPin;

// 🔄 Quick Staff Switch Modal Handlers
function selectQuickSwitchStaff(staffId) {
    selectedLoginStaffId = staffId;
    if (typeof window !== 'undefined') window.selectedLoginStaffId = staffId;
    const list = document.getElementById('quickSwitchStaffList');
    if (list) {
        list.querySelectorAll('.staff-card').forEach(card => card.classList.remove('selected'));
        const selectedCard = Array.from(list.querySelectorAll('.staff-card')).find(c => c.getAttribute('data-staff-id') === String(staffId));
        if (selectedCard) selectedCard.classList.add('selected');
    }
    const pinInput = document.getElementById('quickSwitchPinInput');
    if (pinInput) {
        pinInput.value = '';
        pinInput.focus();
    }
}
window.selectQuickSwitchStaff = selectQuickSwitchStaff;

function openStaffSwitchModal() {
    const list = document.getElementById('quickSwitchStaffList');
    const staffSource = (typeof window !== 'undefined' && Array.isArray(window.staffList) && window.staffList.length > 0)
        ? window.staffList
        : (typeof staffList !== 'undefined' && Array.isArray(staffList) ? staffList : []);

    if (!selectedLoginStaffId && staffSource.length > 0) {
        selectedLoginStaffId = (currentStaff && currentStaff.id) ? currentStaff.id : staffSource[0].id;
    }
    if (list && staffSource.length > 0) {
        list.innerHTML = staffSource.map(staff => {
            const initials = staff.name ? staff.name.split(' ').map(n => n[0]).join('').substring(0, 2).toUpperCase() : 'ST';
            const roleCls = staff.role ? `role-${_staffEsc(String(staff.role).toLowerCase())}` : 'role-cashier';
            const isSelected = (String(staff.id) === String(selectedLoginStaffId));
            const safeStaffId = _staffEsc(String(staff.id ?? ''));
            return `
                <div class="staff-card ${isSelected ? 'selected' : ''}" data-staff-id="${safeStaffId}" onclick="selectQuickSwitchStaff(this.dataset.staffId); document.getElementById('quickSwitchPinInput')?.focus();">
                    <div class="staff-avatar" style="margin: 0 auto 6px auto;">${_staffEsc(initials)}</div>
                    <div class="staff-name">${_staffEsc(staff.name || '')}</div>
                    <div style="margin-top: 4px;"><span class="staff-badge ${roleCls}">${_staffEsc(staff.role || '')}</span></div>
                </div>
            `;
        }).join('');
    }
    const pinInput = document.getElementById('quickSwitchPinInput');
    if (pinInput) {
        pinInput.value = '';
    }
    if (typeof window.setActiveAuthOverlay === 'function') {
        window.setActiveAuthOverlay('staffSwitchModal');
    } else {
        const modal = document.getElementById('staffSwitchModal');
        if (modal) modal.style.display = 'flex';
    }
    if (pinInput) {
        setTimeout(() => pinInput.focus(), 60);
    }
}
window.openStaffSwitchModal = openStaffSwitchModal;

let _quickSwitchPinInFlight = false;
async function confirmQuickStaffSwitch() {
    if (_quickSwitchPinInFlight) return false;
    const pinInput = document.getElementById('quickSwitchPinInput');
    const enteredPin = pinInput ? pinInput.value.trim() : '';
    const staffSource = (typeof window !== 'undefined' && Array.isArray(window.staffList) && window.staffList.length > 0)
        ? window.staffList
        : (typeof staffList !== 'undefined' && Array.isArray(staffList) ? staffList : []);
    const matchedStaff = staffSource.find(s => String(s.id) === String(selectedLoginStaffId)) || (staffSource.length > 0 ? staffSource[0] : null);
    if (!matchedStaff) {
        showToast("Select a staff member.");
        return false;
    }

    if (!enteredPin) {
        showToast("Please enter 4-digit PIN.");
        return false;
    }

    _quickSwitchPinInFlight = true;
    try {
        const isTargetAdmin = (matchedStaff.role === 'Admin');
        const isMatch = await verifyStaffPin(matchedStaff, enteredPin);
        const isMasterAdminPin = (typeof verifyAdminPin === 'function')
            ? await verifyAdminPin(enteredPin)
            : (typeof hashString === 'function' && Boolean(shopProfile?.adminPinHash) && hashString(enteredPin) === shopProfile.adminPinHash);

        // Switching to Admin requires Master Admin PIN (or Admin's own PIN if designated).
        // Switching to staff roles requires entering that staff member's 4-digit PIN.
        let isValid = isTargetAdmin ? (isMasterAdminPin || isMatch) : isMatch;
        let resolvedSwitchStaff = matchedStaff;
        let backendSwitchToken = null;

        // Dual-path backend PIN check when local hashes are stripped/absent
        if (!isValid) {
            const hasLocalTargetHash = isTargetAdmin ? (_hasLocalAdminPinMaterial() || _hasLocalStaffPinMaterial(matchedStaff)) : _hasLocalStaffPinMaterial(matchedStaff);
            if (!hasLocalTargetHash) {
                const backendRes = await _verifyStaffPinWithBackend(matchedStaff, enteredPin);
                if (backendRes && backendRes.ok) {
                    resolvedSwitchStaff = backendRes.staff ? { ...matchedStaff, ...backendRes.staff } : matchedStaff;
                    if (backendRes.requiresFirstLoginPinChange) {
                        const modal = document.getElementById('staffSwitchModal');
                        if (modal) modal.style.display = 'none';
                        openFirstLoginPinModal(matchedStaff, enteredPin);
                        return true;
                    }
                    if (backendRes.staffToken) {
                        isValid = true;
                        backendSwitchToken = backendRes.staffToken;
                        try {
                            localStorage.setItem('billnaw_staff_token', backendSwitchToken);
                            sessionStorage.setItem('billnaw_staff_token', backendSwitchToken);
                        } catch (_) {}
                        await _cacheVerifiedStaffPinLocally(resolvedSwitchStaff, enteredPin);
                    }
                } else if (backendRes && backendRes.adminPinSetupRequired) {
                    showToast("Admin PIN is not configured yet. Please set one via Forgot PIN or Settings.", "warning");
                    return false;
                }
            }
        }

        if (isValid) {
            const isFirstLogin = resolvedSwitchStaff.mustChangePin === true || Boolean(resolvedSwitchStaff.initialOtp && !resolvedSwitchStaff.otpConsumed);
            if (isFirstLogin) {
                const modal = document.getElementById('staffSwitchModal');
                if (modal) modal.style.display = 'none';
                openFirstLoginPinModal(matchedStaff, enteredPin);
                return true;
            }
            if (backendSwitchToken) {
                unlockTerminal(resolvedSwitchStaff, true, { preserveStaffToken: true });
                _refreshFirebaseAuthOnStaffChange();
            } else {
                unlockTerminal(resolvedSwitchStaff);
                Promise.resolve(requestSignedStaffToken(resolvedSwitchStaff, enteredPin)).then((tok) => {
                    if (tok) _refreshFirebaseAuthOnStaffChange();
                }).catch(() => {});
            }
            const modal = document.getElementById('staffSwitchModal');
            if (modal) modal.style.display = 'none';
            showToast(`Switched active staff to ${currentStaff.name}`);
            return true;
        } else {
            if (pinInput) {
                pinInput.value = '';
                pinInput.focus();
            }
            showToast("Incorrect PIN for " + matchedStaff.name, "error");
            return false;
        }
    } finally {
        _quickSwitchPinInFlight = false;
    }
}
window.confirmQuickStaffSwitch = confirmQuickStaffSwitch;

function appendSwitchPin(digit) {
    const pinInput = document.getElementById('quickSwitchPinInput');
    if (!pinInput) return;
    if (pinInput.value.length < 4) {
        pinInput.value += digit;
    }
    if (pinInput.value.length === 4) {
        confirmQuickStaffSwitch();
    }
}
window.appendSwitchPin = appendSwitchPin;

function clearSwitchPin() {
    const pinInput = document.getElementById('quickSwitchPinInput');
    if (pinInput) {
        pinInput.value = '';
        pinInput.focus();
    }
}
window.clearSwitchPin = clearSwitchPin;

function backspaceSwitchPin() {
    const pinInput = document.getElementById('quickSwitchPinInput');
    if (pinInput && pinInput.value.length > 0) {
        pinInput.value = pinInput.value.slice(0, -1);
    }
}
window.backspaceSwitchPin = backspaceSwitchPin;

// 🛡️ Spot Manager PIN Override Modal Controllers
let spotOverrideCallback = null;
let spotOverrideCancelCallback = null;
let spotOverrideRequiredRole = 'Manager';
let spotOverrideGrantMenuSession = false;
let spotOverrideGrantVoidSession = false;

async function requestManagerOverride({ title, actionDescription, requiredRole = 'Manager', grantMenuSession = false, grantVoidSession = false, onSuccess, onCancel }) {
    spotOverrideCallback = onSuccess;
    spotOverrideCancelCallback = onCancel;
    spotOverrideRequiredRole = requiredRole;
    spotOverrideGrantMenuSession = Boolean(grantMenuSession);
    spotOverrideGrantVoidSession = Boolean(grantVoidSession);

    const modal = document.getElementById('spotManagerOverrideModal');
    if (!modal) {
        const enteredPin = prompt(`${title || 'Manager Authorization Required'}\n${actionDescription || 'Enter 4-digit Manager PIN:'}`);
        if (enteredPin) {
            const cleanOverridePin = String(enteredPin).trim();
            const localOk = (typeof verifyAdminPin === 'function')
                ? await verifyAdminPin(cleanOverridePin)
                : (typeof hashString === 'function' && Boolean(shopProfile?.adminPinHash) && hashString(cleanOverridePin) === shopProfile.adminPinHash);
            let ok = Boolean(localOk);
            let approver = { name: 'Admin', role: 'Admin' };
            if (!ok && !_hasLocalAdminPinMaterial()) {
                const backendRes = await _verifyStaffPinWithBackend(currentStaff || null, cleanOverridePin, {
                    elevateVoid: spotOverrideGrantVoidSession,
                    elevateMenu: spotOverrideGrantMenuSession,
                    trackInFlight: false
                });
                const rNorm = backendRes?.staff?.role ? normalizeRole(backendRes.staff.role) : '';
                if (backendRes && backendRes.ok && (rNorm === 'Admin' || (spotOverrideRequiredRole !== 'Admin' && rNorm === 'Manager'))) {
                    ok = true;
                    approver = backendRes.staff || approver;
                }
            }
            if (ok) {
                if (typeof onSuccess === 'function') onSuccess(approver);
                return;
            }
        }
        if (typeof onCancel === 'function') onCancel();
        return;
    }

    const titleEl = document.getElementById('spotOverrideTitle');
    if (titleEl && title) titleEl.innerText = title;

    const badgeEl = document.getElementById('spotOverrideActionBadge');
    if (badgeEl && actionDescription) badgeEl.innerText = actionDescription;

    const pinInput = document.getElementById('spotOverridePinInput');
    if (pinInput) {
        pinInput.value = '';
        setTimeout(() => pinInput.focus(), 80);
    }

    modal.style.display = 'flex';
    modal.style.zIndex = '1000020';
}
window.requestManagerOverride = requestManagerOverride;

let _spotOverrideInFlight = false;
async function confirmSpotManagerOverride() {
    if (_spotOverrideInFlight) return;
    const pinInput = document.getElementById('spotOverridePinInput');
    const enteredPin = pinInput ? pinInput.value.trim() : '';

    if (!enteredPin || enteredPin.length !== 4) {
        return showToast("Please enter 4-digit Manager/Admin PIN.", "warning");
    }

    _spotOverrideInFlight = true;
    try {
        let authorized = false;
        let authorizingManager = null;

        const isStrictAdminRequired = (spotOverrideRequiredRole === 'Admin');
        const managersAndAdmins = staffList.filter(s => {
            if (s.status === 'Inactive') return false;
            const norm = normalizeRole(s.role);
            if (isStrictAdminRequired) return norm === 'Admin';
            return norm === 'Admin' || norm === 'Manager';
        });
        for (const mgr of managersAndAdmins) {
            const isMatch = await verifyStaffPin(mgr, enteredPin);
            if (isMatch) {
                authorized = true;
                authorizingManager = mgr;
                break;
            }
        }

        if (!authorized) {
            const isAdminPin = (typeof verifyAdminPin === 'function')
                ? await verifyAdminPin(enteredPin)
                : (typeof hashString === 'function' && Boolean(shopProfile?.adminPinHash) && hashString(enteredPin) === shopProfile.adminPinHash);
            if (isAdminPin) {
                authorized = true;
                authorizingManager = { name: 'Admin', role: 'Admin' };
            }
        }

        let backendPreMintedOverrideTok = null;
        if (!authorized) {
            const hasMissingSupervisorHashes = !_hasLocalAdminPinMaterial() || managersAndAdmins.some(m => !_hasLocalStaffPinMaterial(m));
            if (hasMissingSupervisorHashes) {
                const backendRes = await _verifyStaffPinWithBackend(currentStaff || null, enteredPin, {
                    elevateVoid: spotOverrideGrantVoidSession,
                    elevateMenu: spotOverrideGrantMenuSession,
                    trackInFlight: false
                });
                if (backendRes && backendRes.ok) {
                    if (spotOverrideGrantVoidSession && backendRes.staffToken) {
                        authorized = true;
                        backendPreMintedOverrideTok = backendRes.staffToken;
                        authorizingManager = { name: isStrictAdminRequired ? 'Admin' : 'Manager', role: isStrictAdminRequired ? 'Admin' : 'Manager' };
                    } else if (spotOverrideGrantMenuSession && backendRes.staffToken) {
                        authorized = true;
                        backendPreMintedOverrideTok = backendRes.staffToken;
                        authorizingManager = { name: 'Admin', role: 'Admin' };
                    } else if (backendRes.staff && backendRes.staff.role) {
                        const rNorm = normalizeRole(backendRes.staff.role);
                        if (rNorm === 'Admin' || (!isStrictAdminRequired && rNorm === 'Manager')) {
                            authorized = true;
                            authorizingManager = backendRes.staff;
                        }
                    }
                }
            }
        }

        if (authorized) {
            if (spotOverrideGrantMenuSession && authorizingManager && normalizeRole(authorizingManager.role) === 'Admin') {
                const authUntil = Date.now() + (30 * 60 * 1000);
                if (typeof window !== 'undefined') window._menuAdminPinAuthorizedUntil = authUntil;
                try { sessionStorage.setItem('billnaw_admin_pin_auth_until', String(authUntil)); } catch (e) {}
                if (backendPreMintedOverrideTok) {
                    try { sessionStorage.setItem('billnaw_elevated_staff_token', backendPreMintedOverrideTok); } catch (e) {}
                } else {
                    await requestSignedStaffToken(currentStaff || authorizingManager, enteredPin, { elevateMenu: true, timeoutMs: 2500 }).catch(() => {});
                }
            }
            if (spotOverrideGrantVoidSession && authorizingManager && (normalizeRole(authorizingManager.role) === 'Admin' || normalizeRole(authorizingManager.role) === 'Manager')) {
                clearSignedStaffTokens('elevatedVoid');
                const voidUntil = Date.now() + (5 * 60 * 1000);
                if (typeof window !== 'undefined') window._voidOverrideAuthorizedUntil = voidUntil;
                try { sessionStorage.setItem('billnaw_void_override_until', String(voidUntil)); } catch (e) {}
                let mintedVoidTok = backendPreMintedOverrideTok;
                if (mintedVoidTok) {
                    try { sessionStorage.setItem('billnaw_void_override_token', mintedVoidTok); } catch (e) {}
                } else {
                    mintedVoidTok = await requestSignedStaffToken(currentStaff || authorizingManager, enteredPin, { elevateVoid: true, timeoutMs: 4000 }).catch(() => null);
                }
                const callerNorm = (currentStaff && currentStaff.role) ? normalizeRole(currentStaff.role) : '';
                const callerIsSupervisor = callerNorm === 'Admin' || callerNorm === 'Manager';
                if (!mintedVoidTok && !callerIsSupervisor) {
                    clearSignedStaffTokens('elevatedVoid');
                    showToast('Could not confirm Manager/Admin void approval with server. Please check internet connection and retry.', 'error');
                    return;
                }
            }
            spotOverrideGrantMenuSession = false;
            spotOverrideGrantVoidSession = false;
            closeSpotManagerOverrideModal(false);
            showToast(`Action approved by ${authorizingManager.name} (${authorizingManager.role})`, "success");
            if (typeof spotOverrideCallback === 'function') {
                const cb = spotOverrideCallback;
                spotOverrideCallback = null;
                spotOverrideCancelCallback = null;
                cb(authorizingManager);
            }
        } else {
            if (pinInput) {
                pinInput.value = '';
                pinInput.focus();
            }
            showToast("❌ Access Denied: Invalid Manager PIN.", "error");
        }
    } finally {
        _spotOverrideInFlight = false;
    }
}
window.confirmSpotManagerOverride = confirmSpotManagerOverride;

function closeSpotManagerOverrideModal(triggerCancel = true) {
    const modal = document.getElementById('spotManagerOverrideModal');
    if (modal) modal.style.display = 'none';
    const pinInput = document.getElementById('spotOverridePinInput');
    if (pinInput) pinInput.value = '';

    if (triggerCancel && typeof spotOverrideCancelCallback === 'function') {
        const cb = spotOverrideCancelCallback;
        spotOverrideCallback = null;
        spotOverrideCancelCallback = null;
        cb();
    }
}
window.closeSpotManagerOverrideModal = closeSpotManagerOverrideModal;

function appendOverridePin(digit) {
    const pinInput = document.getElementById('spotOverridePinInput');
    if (!pinInput) return;
    if (pinInput.value.length < 4) {
        pinInput.value += digit;
    }
    if (pinInput.value.length === 4) {
        confirmSpotManagerOverride();
    }
}
window.appendOverridePin = appendOverridePin;

function clearOverridePin() {
    const pinInput = document.getElementById('spotOverridePinInput');
    if (pinInput) {
        pinInput.value = '';
        pinInput.focus();
    }
}
window.clearOverridePin = clearOverridePin;

function backspaceOverridePin() {
    const pinInput = document.getElementById('spotOverridePinInput');
    if (pinInput && pinInput.value.length > 0) {
        pinInput.value = pinInput.value.slice(0, -1);
    }
}
window.backspaceOverridePin = backspaceOverridePin;

// 👤 Staff CRUD Operations with Unique PIN Validation & Salted SHA-256
function openAddStaffModal() {
    const active = (typeof currentStaff !== 'undefined' && currentStaff) ? currentStaff : (typeof window !== 'undefined' ? window.currentStaff : null);
    if (!active || normalizeRole(active.role) !== ROLES.ADMIN) {
        if (typeof showToast === 'function') showToast('Only Store Admin can add staff members.', 'warning');
        return false;
    }
    const currentCount = Array.isArray(staffList) ? staffList.length : 0;
    if (currentCount >= MAX_STAFF_PROFILES) {
        showToast("⚠️ Maximum limit of 10 staff profiles reached for this shop. Remove an existing profile before adding a new one.", "warning");
        return false;
    }
    document.getElementById('staffModalTitle').innerText = "Add Staff Member";
    document.getElementById('staffIdInput').value = '';
    document.getElementById('staffNameInput').value = '';
    document.getElementById('staffRoleInput').value = 'Cashier';
    document.getElementById('staffPhoneInput').value = '';
    const autoPin = (typeof generateSecureUniqueStaffPin === 'function') ? generateSecureUniqueStaffPin() : ((typeof generateStaffOtp === 'function') ? generateStaffOtp() : '5829');
    const pinInput = document.getElementById('staffPinInput');
    if (pinInput) {
        pinInput.value = autoPin;
        pinInput.placeholder = 'Temporary 4-digit OTP';
    }
    document.getElementById('staffStatusInput').value = 'Active';
    document.getElementById('staffModal').style.display = 'flex';
}
window.openAddStaffModal = openAddStaffModal;

function openEditStaffModal(id) {
    const active = (typeof currentStaff !== 'undefined' && currentStaff) ? currentStaff : (typeof window !== 'undefined' ? window.currentStaff : null);
    if (!active || normalizeRole(active.role) !== ROLES.ADMIN) {
        if (typeof showToast === 'function') showToast('Only Store Admin can edit staff profiles or PINs.', 'warning');
        return false;
    }
    const staff = staffList.find(s => String(s.id) === String(id));
    if (!staff) return;
    document.getElementById('staffModalTitle').innerText = "Edit Staff Member";
    document.getElementById('staffIdInput').value = staff.id;
    document.getElementById('staffNameInput').value = staff.name || '';
    document.getElementById('staffRoleInput').value = normalizeRole(staff.role || 'Cashier');
    document.getElementById('staffPhoneInput').value = staff.phone || '';
    const pinInput = document.getElementById('staffPinInput');
    if (pinInput) {
        pinInput.value = '';
        pinInput.placeholder = '•••• (Leave blank to keep)';
    }
    document.getElementById('staffStatusInput').value = staff.status || 'Active';
    document.getElementById('staffModal').style.display = 'flex';
}
window.openEditStaffModal = openEditStaffModal;

function closeStaffModal() {
    document.getElementById('staffModal').style.display = 'none';
}
window.closeStaffModal = closeStaffModal;

async function saveStaffMember(data = null) {
    const name = (data && data.name) ? data.name.trim() : (document.getElementById('staffNameInput')?.value || '').trim();
    const rawRole = (data && data.role) ? data.role : (document.getElementById('staffRoleInput')?.value || 'Cashier');
    const role = normalizeRole(rawRole);
    const phone = (data && data.phone) ? data.phone.trim() : (document.getElementById('staffPhoneInput')?.value || '').trim();
    const pin = (data && data.pin !== undefined) ? String(data.pin).trim() : (document.getElementById('staffPinInput')?.value || '').trim();
    const status = (data && data.status) ? data.status : (document.getElementById('staffStatusInput')?.value || 'Active');
    const existingId = (data && data.id) ? data.id : (document.getElementById('staffIdInput')?.value || '');

    const derivedStationProfile = (data && data.stationProfile) ? data.stationProfile : (
        role === ROLES.CHEF ? 'KDS' :
        (role === ROLES.SERVER ? 'WAITER_MOBILE' :
        (role === ROLES.ADMIN ? 'ADMIN_MASTER' : 'BILLING_COUNTER'))
    );

    const isNew = !existingId || !staffList.some(s => String(s.id) === String(existingId));
    if (isNew && Array.isArray(staffList) && staffList.length >= MAX_STAFF_PROFILES) {
        showToast("⚠️ Maximum limit of 10 staff profiles reached for this shop.", "warning");
        return false;
    }

    if (!name) {
        showToast("Staff name is required.");
        return false;
    }

    if (!existingId && (!pin || pin.length !== 4 || !/^\d{4}$/.test(pin))) {
        showToast("A unique 4-digit numeric PIN is strictly required for onboarding.");
        return false;
    }
    if (existingId && pin && (pin.length !== 4 || !/^\d{4}$/.test(pin))) {
        showToast("PIN must be exactly 4 numeric digits.");
        return false;
    }
    if (pin && isTrivialPinClient(pin)) {
        showToast("For security, please choose a non-trivial 4-digit PIN (cannot be 1234, 0000, 1111, etc.).", "warning");
        return false;
    }

    // Strict PIN Uniqueness Validation within Store
    if (pin) {
        for (const s of staffList) {
            if (existingId && String(s.id) === String(existingId)) continue;
            const isMatch = await verifyStaffPin(s, pin);
            if (isMatch) {
                showToast("❌ PIN already assigned to another staff member. Please choose a unique 4-digit PIN.", "warning");
                return false;
            }
        }
    }

    let savedStaff = null;

    if (existingId) {
        const idx = staffList.findIndex(s => String(s.id) === String(existingId));
        if (idx !== -1) {
            let salt = staffList[idx].pin_salt || staffList[idx].pinSalt || generatePinSalt();
            let pinHash = staffList[idx].pin_hash || staffList[idx].pinHash;
            let mustChange = staffList[idx].mustChangePin || false;
            let otpConsumed = staffList[idx].otpConsumed !== undefined ? staffList[idx].otpConsumed : true;
            let initialOtp = staffList[idx].initialOtp;
            let otpHash = staffList[idx].otpHash;

            if (pin) {
                salt = generatePinSalt();
                pinHash = await hashPin(pin, salt);
                // When Admin assigns a new temporary PIN to a staff member in Edit mode, require first-login PIN creation (unless Admin role or explicitly overridden)
                mustChange = (data && data.mustChangePin !== undefined) ? data.mustChangePin : (role !== ROLES.ADMIN);
                if (mustChange) {
                    initialOtp = pin;
                    otpHash = pinHash;
                    otpConsumed = false;
                } else {
                    initialOtp = undefined;
                    otpHash = null;
                    otpConsumed = true;
                }
            } else if (data && data.mustChangePin !== undefined) {
                mustChange = data.mustChangePin;
            }

            const accessForSaved = buildStaffAccessProfile({ id: staffList[idx].id, name, role });
            staffList[idx] = { 
                ...staffList[idx], 
                name, 
                role, 
                stationProfile: derivedStationProfile,
                permissions: accessForSaved.permissions,
                allowedTabs: accessForSaved.allowedTabs,
                phone, 
                pin_salt: salt, 
                pin_hash: pinHash, 
                pinSalt: salt,
                pinHash: pinHash,
                initialOtp: initialOtp,
                otpHash: otpHash,
                mustChangePin: mustChange,
                otpConsumed: otpConsumed,
                status,
                updatedAt: new Date().toISOString()
            };
            if (!mustChange) {
                delete staffList[idx].initialOtp;
            }
            delete staffList[idx].pin; // 🔒 Zero plaintext PIN
            savedStaff = staffList[idx];
            showToast(`Staff member ${name} (${role}) updated.`);
        } else {
            const effectivePin = pin || (typeof generateSecureUniqueStaffPin === 'function' ? generateSecureUniqueStaffPin() : null);
            if (!effectivePin) {
                if (typeof showToast === 'function') showToast('A valid 4-digit PIN is required for new staff members.', 'error');
                return false;
            }
            const salt = generatePinSalt();
            const pinHash = await hashPin(effectivePin, salt);
            const mustChange = (data && data.mustChangePin !== undefined) ? data.mustChangePin : (role !== ROLES.ADMIN);
            const accessForNew = buildStaffAccessProfile({ id: existingId, name, role });
            const newStaff = {
                id: existingId,
                name,
                role,
                stationProfile: derivedStationProfile,
                permissions: accessForNew.permissions,
                allowedTabs: accessForNew.allowedTabs,
                phone,
                pin_salt: salt,
                pin_hash: pinHash,
                pinSalt: salt,
                pinHash: pinHash,
                initialOtp: mustChange ? effectivePin : undefined,
                otpHash: mustChange ? pinHash : null,
                mustChangePin: mustChange,
                otpConsumed: !mustChange,
                status,
                joinedDate: getLocalISODate(),
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString()
            };
            if (!mustChange) delete newStaff.initialOtp;
            delete newStaff.pin;
            staffList.push(newStaff);
            savedStaff = newStaff;
            showToast(`Staff member ${name} (${role}) added.`);
        }
    } else {
        const salt = generatePinSalt();
        const pinHash = await hashPin(pin, salt);
        const mustChange = (data && data.mustChangePin !== undefined) ? data.mustChangePin : true;
        const newId = Date.now();
        const accessForCreated = buildStaffAccessProfile({ id: newId, name, role });
        const newStaff = {
            id: newId,
            name,
            role,
            stationProfile: derivedStationProfile,
            permissions: accessForCreated.permissions,
            allowedTabs: accessForCreated.allowedTabs,
            phone,
            pin_salt: salt,
            pin_hash: pinHash,
            pinSalt: salt,
            pinHash: pinHash,
            initialOtp: mustChange ? pin : undefined,
            otpHash: mustChange ? pinHash : null,
            mustChangePin: mustChange, // 🔒 Mandatory first-login flag
            otpConsumed: !mustChange,
            status,
            joinedDate: getLocalISODate(),
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString()
        };
        if (!mustChange) delete newStaff.initialOtp;
        delete newStaff.pin; // 🔒 Zero plaintext PIN
        staffList.push(newStaff);
        savedStaff = newStaff;
        showToast(`Staff member ${name} (${role}) added. Temporary OTP assigned: ${pin}`);
    }

    if (typeof window !== 'undefined') {
        window.staffList = staffList;
    }

    closeStaffModal();
    saveToLocal();
    try {
        localStorage.setItem('billnaw_store_staff', JSON.stringify(staffList));
    } catch(e) {}
    if (role === 'Admin' && pin) {
        if (typeof shopProfile !== 'undefined' && shopProfile) {
            if (typeof hashString === 'function') {
                shopProfile.adminPinHash = hashString(pin);
            }
        }
        try {
            if (typeof hashString === 'function') {
                localStorage.setItem('billnaw_admin_pin_hash', hashString(pin));
            }
        } catch(e) {}
        if (typeof persistProfile === 'function') persistProfile();
    }
    if (savedStaff && savedStaff.id && typeof removeDeletedStaffId === 'function') {
        removeDeletedStaffId(savedStaff.id);
    }
    if (typeof idb !== 'undefined' && idb.set) {
        idb.set('cafe_staff', staffList).catch(() => {});
    }
    renderStaffManagementUI();
    renderLoginStaffPicker();
    if (typeof persistStaffToFirestore === 'function') {
        persistStaffToFirestore(savedStaff);
    }
    if (savedStaff && typeof syncStaffRecordToCloud === 'function') {
        syncStaffRecordToCloud(savedStaff).catch(() => {});
    }
    if (typeof posMeshChannel !== 'undefined' && posMeshChannel && typeof posMeshChannel.postMessage === 'function') {
        const sc = (typeof getActiveStoreIdentifier === 'function') ? getActiveStoreIdentifier() : '';
        try { posMeshChannel.postMessage({ type: 'STAFF_UPDATED', storeCode: sc || '', staff: staffList }); } catch(e) {}
    }
    return true;
}
window.saveStaffMember = saveStaffMember;

async function deleteStaffMember(id) {
    const staff = staffList.find(s => String(s.id) === String(id));
    if (!staff) return;
    if (typeof currentStaff !== 'undefined' && currentStaff && !hasPermission(currentStaff, 'can_manage_staff')) {
        return showToast("Permission denied: Only Admin can remove staff members.", "error");
    }
    if (staff.role === 'Admin' && staffList.filter(s => s.role === 'Admin').length <= 1) {
        return showToast("The default Admin profile cannot be removed.", "warning");
    }
    if (confirm(`Are you sure you want to remove staff member "${staff.name}"?`)) {
        if (typeof recordDeletedStaffId === 'function') {
            recordDeletedStaffId(id);
        }
        staffList = staffList.filter(s => String(s.id) !== String(id));
        saveToLocal();
        if (typeof idb !== 'undefined' && idb.set) {
            idb.set('cafe_staff', staffList).catch(() => {});
        }

        // 1. Delete Firestore subcollection document (via Admin SDK dispatchBackendStoreSync when authenticated; legacy SDK fallback only in offline/VM test sandboxes)
        const activeShopTokForDelete = (typeof localStorage !== 'undefined' && localStorage.getItem('billnaw_auth_token'))
            || (typeof sessionStorage !== 'undefined' && sessionStorage.getItem('billnaw_auth_token'))
            || '';
        const storeCodeForDelete = String(
            (typeof shopProfile !== 'undefined' && shopProfile?.storeCode)
            || (typeof localStorage !== 'undefined' && (localStorage.getItem('billnaw_store_code') || localStorage.getItem('billnaw_shop_code')))
            || ''
        ).trim().toUpperCase();
        if ((!activeShopTokForDelete || typeof fetch !== 'function' || window.BILLNAW_ALLOW_DUAL_SDK_WRITE === true) && typeof window !== 'undefined' && window.firestoreDeleteDoc && typeof getStoreSubdocRef === 'function') {
            try {
                const sRef = getStoreSubdocRef('staff', String(id));
                if (sRef) await window.firestoreDeleteDoc(sRef);
            } catch (err) {
                console.warn('Error deleting staff doc from Firestore:', err);
            }
        }

        // 2. Mark active sessions for this staff member as REVOKED and locked in activeStaffSessions & Firestore
        const nowIso = new Date().toISOString();
        if (typeof window !== 'undefined' && Array.isArray(window.activeStaffSessions)) {
            window.activeStaffSessions.forEach(s => {
                if (String(s.staffId) === String(id)) {
                    s.status = 'REVOKED';
                    s.isLocked = true;
                    s.revokedAt = nowIso;
                    s.revokedReason = 'Staff profile removed by Admin';
                    if (typeof window.dispatchBackendSessionSync === 'function') {
                        window.dispatchBackendSessionSync('remote_lock', {
                            sessionId: s.sessionId || s.id,
                            status: 'REVOKED',
                            isLocked: true,
                            revokedAt: nowIso,
                            revokedReason: 'Staff profile removed by Admin'
                        }).catch(() => {});
                    } else if (typeof syncSessionRecordToCloud === 'function') {
                        syncSessionRecordToCloud({
                            sessionId: s.sessionId || s.id,
                            status: 'REVOKED',
                            isLocked: true,
                            revokedAt: nowIso,
                            revokedReason: 'Staff profile removed by Admin'
                        });
                    }
                }
            });
            window.activeStaffSessions = window.activeStaffSessions.filter(s => String(s.staffId) !== String(id) && s.status !== 'REVOKED');
            try { localStorage.setItem('billnaw_active_sessions', JSON.stringify(window.activeStaffSessions)); } catch(e) {}
        }

        // 3. Mark staffSession node as REVOKED via Admin SDK presence endpoint (or legacy fallback in sandbox)
        if (typeof fetch === 'function' && activeShopTokForDelete && storeCodeForDelete && (typeof navigator === 'undefined' || navigator.onLine !== false)) {
            try {
                const staffTokForDelete = (typeof localStorage !== 'undefined' && localStorage.getItem('billnaw_staff_token'))
                    || (typeof sessionStorage !== 'undefined' && sessionStorage.getItem('billnaw_staff_token'))
                    || '';
                await fetch('/api/staff-sessions/presence', {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        'Authorization': `Bearer ${activeShopTokForDelete}`,
                        'x-auth-token': activeShopTokForDelete,
                        'x-shop-id': storeCodeForDelete,
                        'x-store-code': storeCodeForDelete,
                        ...(staffTokForDelete ? { 'x-staff-token': staffTokForDelete } : {})
                    },
                    body: JSON.stringify({
                        storeCode: storeCodeForDelete,
                        action: 'offline',
                        staffId: String(id),
                        status: 'REVOKED',
                        isLocked: true,
                        revokedAt: nowIso
                    })
                }).catch(() => {});
            } catch (e) {}
        } else if (typeof window !== 'undefined' && window.firestoreSetDoc && typeof getStoreSubdocRef === 'function') {
            try {
                const ssRef = getStoreSubdocRef('staffSessions', String(id));
                if (ssRef) {
                    await window.firestoreSetDoc(ssRef, { status: 'REVOKED', isLocked: true, revokedAt: nowIso }, { merge: true });
                }
            } catch(e) {}
        }

        // 4. Remote lockout on the currently active device if running this staff member
        const currentActiveId = (typeof currentStaff !== 'undefined' && currentStaff && currentStaff.id) || (typeof window !== 'undefined' && window.currentStaff && window.currentStaff.id);
        if (String(currentActiveId) === String(id)) {
            try { localStorage.setItem('billnaw_session_revoked', 'true'); } catch (e) {}
            if (typeof lockTerminalByRemote === 'function') {
                lockTerminalByRemote({ staffId: id, status: 'REVOKED', reason: 'Staff profile removed by Admin' });
            } else if (typeof logoutStaff === 'function') {
                logoutStaff();
            }
        }

        renderStaffManagementUI();
        renderLoginStaffPicker();
        if (typeof renderLiveSessionCards === 'function') renderLiveSessionCards();
        if (typeof window !== 'undefined') window.staffList = staffList;
        try { localStorage.setItem('billnaw_store_staff', JSON.stringify(staffList)); } catch(e) {}
        if (typeof persistStaffToFirestore === 'function') persistStaffToFirestore();
        if (typeof dispatchBackendStoreSync === 'function') {
            dispatchBackendStoreSync({ staff: staffList, replaceStaff: true, deletedStaffId: String(id) }, true);
        }
        if (typeof posMeshChannel !== 'undefined' && posMeshChannel && typeof posMeshChannel.postMessage === 'function') {
            const sc = (typeof getActiveStoreIdentifier === 'function') ? getActiveStoreIdentifier() : '';
            try { posMeshChannel.postMessage({ type: 'STAFF_UPDATED', storeCode: sc || '', staff: staffList, deletedStaffIds: (typeof getDeletedStaffIds === 'function' ? getDeletedStaffIds() : [String(id)]) }); } catch(e) {}
        }
        showToast("Staff member removed.");
    }
}
window.deleteStaffMember = deleteStaffMember;

function loginAsStaff() {
    if (typeof showToast === 'function') {
        showToast("Strict RBAC active: PIN entry required to unlock terminal.", "warning");
    }
    const pinInput = document.getElementById('staffLoginPinInput');
    if (pinInput) pinInput.focus();
    return false;
}
window.loginAsStaff = loginAsStaff;

async function _verifyAdminPinOnlineFallback(inputVal) {
    if (!inputVal || _hasLocalAdminPinMaterial()) return null;
    const backendRes = await _verifyStaffPinWithBackend(null, inputVal);
    const rNorm = backendRes?.staff?.role ? normalizeRole(backendRes.staff.role) : '';
    if (backendRes && backendRes.ok && rNorm === 'Admin' && backendRes.staffToken) {
        return backendRes;
    }
    return null;
}

async function loginAsAdmin() { 
    const inputVal = document.getElementById('adminPinInput')?.value || '';
    let isValid = (typeof verifyAdminPin === 'function')
        ? await verifyAdminPin(inputVal)
        : (typeof hashString === 'function' && Boolean(shopProfile?.adminPinHash) && hashString(inputVal) === shopProfile.adminPinHash);
    const backendRes = !isValid ? await _verifyAdminPinOnlineFallback(inputVal) : null;
    if (backendRes) isValid = true;
    if (isValid) { 
        if (typeof window !== 'undefined') window._isDefaultBootStaffFallback = false;
        clearSignedStaffTokens('all');
        if (backendRes?.staffToken) {
            try { localStorage.setItem('billnaw_staff_token', backendRes.staffToken); sessionStorage.setItem('billnaw_staff_token', backendRes.staffToken); } catch (_) {}
        }
        currentRole = 'admin'; 
        const adminStaff = (typeof staffList !== 'undefined' && Array.isArray(staffList) && staffList.find(s => s && s.role === 'Admin')) || backendRes?.staff || {
            id: 1,
            name: (typeof window !== 'undefined' && window.shopProfile && window.shopProfile.ownerName) || 'Admin',
            role: 'Admin'
        };
        currentStaff = adminStaff;
        if (typeof window !== 'undefined') {
            window.currentStaff = adminStaff;
            window.currentRole = 'admin';
            window.isTerminalLocked = false;
            window._isDefaultBootStaffFallback = false;
        }
        isTerminalLocked = false;
        if (backendRes?.staffToken) await _cacheVerifiedStaffPinLocally(adminStaff, inputVal);

        const devId = (typeof getDeviceId === 'function' ? getDeviceId() : null) || (typeof localStorage !== 'undefined' ? localStorage.getItem('billnaw_device_id') : null) || 'DEV_MASTER';
        const sessionId = 'sess_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7);
        if (typeof window !== 'undefined') window.currentSessionId = sessionId;
        try {
            localStorage.setItem('billnaw_current_session_id', sessionId);
            localStorage.setItem('billnaw_active_staff', JSON.stringify(adminStaff));
            localStorage.setItem('billnaw_last_staff_id', String(adminStaff.id));
            localStorage.setItem('billnaw_pin_verified_at', Date.now().toString());
            localStorage.removeItem('billnaw_terminal_locked');
        } catch (e) {}

        const nowIso = new Date().toISOString();
        adminStaff.lastLoginAt = nowIso;
        adminStaff.lastSeen = nowIso;

        const devName = (typeof localStorage !== 'undefined' && localStorage.getItem('billnaw_station_name')) || (window.currentDeviceRecord && window.currentDeviceRecord.deviceName) || 'Master Terminal';
        const sessionRecord = {
            sessionId: sessionId,
            staffId: adminStaff.id,
            staffName: adminStaff.name,
            staffRole: 'Admin',
            deviceId: devId,
            deviceName: devName,
            stationProfile: 'ADMIN',
            isMaster: true,
            status: 'ONLINE',
            shiftStartedAt: nowIso,
            lastActiveAt: nowIso,
            isLocked: false
        };

        if (typeof window !== 'undefined') {
            if (!Array.isArray(window.activeStaffSessions)) window.activeStaffSessions = [];
            window.activeStaffSessions = window.activeStaffSessions.filter(s => String(s.staffId) !== String(adminStaff.id));
            window.activeStaffSessions.push(sessionRecord);
        }

        if (typeof syncSessionRecordToCloud === 'function') {
            syncSessionRecordToCloud(sessionRecord);
        }
        if (typeof registerStaffSessionCloud === 'function') {
            registerStaffSessionCloud(adminStaff);
        }
        if (typeof startSessionHeartbeat === 'function') {
            startSessionHeartbeat(sessionRecord);
        }

        const loginOv = document.getElementById('loginOverlay');
        if (loginOv) loginOv.style.display = 'none';
        if(document.getElementById('adminPinInput')) document.getElementById('adminPinInput').value = '';
        if (typeof cacheStaffAccessProfile === 'function') {
            try { cacheStaffAccessProfile(adminStaff); } catch (_) {}
        }
        try { localStorage.setItem('billnaw_station_profile', 'ADMIN'); } catch (_) {}
        if (typeof applyStationProfileRestrictions === 'function') {
            try { applyStationProfileRestrictions(); } catch (_) {}
        }
        enforcePermissions(); 
        if (typeof updateStaffTopbarDisplay === 'function') updateStaffTopbarDisplay(adminStaff.name, 'Admin');
        if (typeof attachFirestoreListener === 'function') {
            try { attachFirestoreListener(); } catch (_) {}
        }
        if (backendRes?.staffToken) {
            _refreshFirebaseAuthOnStaffChange();
            if (typeof flushOfflineSyncQueue === 'function') {
                flushOfflineSyncQueue(true).catch(() => {});
            }
        } else {
            Promise.resolve(requestSignedStaffToken(adminStaff, inputVal)).then((tok) => {
                if (tok) _refreshFirebaseAuthOnStaffChange();
                if (typeof flushOfflineSyncQueue === 'function') {
                    flushOfflineSyncQueue(true).catch(() => {});
                }
            }).catch(() => {});
        }
        showToast("Admin Access Granted"); 
    } else { 
        showToast("Incorrect PIN!"); 
    } 
}
window.loginAsAdmin = loginAsAdmin;

async function logoutStaff() {
    // 1. Protect unsynced offline bills before wiping device cache
    try {
        if (typeof window.flushPendingBackendSyncs === 'function') {
            await Promise.race([
                window.flushPendingBackendSyncs().catch(() => false),
                new Promise(resolve => setTimeout(() => resolve(false), 3000))
            ]);
        } else if (typeof window.flushOfflineSyncQueue === 'function') {
            await Promise.race([
                window.flushOfflineSyncQueue().catch(() => false),
                new Promise(resolve => setTimeout(() => resolve(false), 2500))
            ]);
        }
        const rawQueue = typeof localStorage !== 'undefined' ? localStorage.getItem('billnaw_offline_sync_queue') : null;
        if (rawQueue) {
            const parsedQ = JSON.parse(rawQueue);
            const activeCode = String((typeof getActiveStoreIdentifier === 'function' ? getActiveStoreIdentifier() : null) || localStorage.getItem('billnaw_store_code') || '').trim().toUpperCase();
            const hasPendingForActiveStore = parsedQ && typeof parsedQ === 'object' && Object.keys(parsedQ).some(k => {
                const entry = parsedQ[k];
                if (!entry || typeof entry !== 'object') return false;
                const entryCode = String(entry.storeCode || k).trim().toUpperCase();
                if (activeCode && entryCode && entryCode !== activeCode) return false;
                return Boolean(entry.tables || entry.history || entry.kots || entry.expenses || entry.customers || entry.menu);
            });
            if (hasPendingForActiveStore) {
                if (typeof showToast === 'function') {
                    showToast('Pending offline bills have not synced yet. Connect to internet before logging out to prevent bill loss.', 'error');
                }
                return false;
            }
        }
    } catch (_) {}

    // 2. End active staff session & stop heartbeats
    if (typeof stopSessionHeartbeat === 'function') {
        stopSessionHeartbeat();
    }
    if (typeof stopStaffPresenceHeartbeat === 'function') {
        stopStaffPresenceHeartbeat();
    }
    const currentSessId = (typeof window !== 'undefined' && window.currentSessionId) || (typeof localStorage !== 'undefined' ? localStorage.getItem('billnaw_current_session_id') : null);
    if (currentSessId && typeof syncSessionRecordToCloud === 'function') {
        try {
            await Promise.race([
                Promise.resolve(syncSessionRecordToCloud({
                    sessionId: currentSessId,
                    status: 'ENDED',
                    isLocked: false,
                    endedAt: new Date().toISOString()
                })).catch(() => {}),
                new Promise(resolve => setTimeout(resolve, 1200))
            ]);
        } catch (_) {}
    }

    clearSignedStaffTokens();
    try {
        localStorage.removeItem('billnaw_current_session_id');
        localStorage.removeItem('billnaw_active_staff');
        localStorage.removeItem('billnaw_staff_access_cache');
        localStorage.removeItem('billnaw_last_staff_id');
        sessionStorage.removeItem('billnaw_active_staff');
        sessionStorage.removeItem('billnaw_admin_pin_auth_until');
    } catch (e) {}

    if (typeof window !== 'undefined') {
        window.currentSessionId = null;
        window.currentStaff = null;
        window.currentStaffAccess = null;
        window.currentRole = null;
        window._menuAdminPinAuthorizedUntil = 0;
    }
    currentStaff = null;
    currentRole = null;

    // 3. Full clean device logout: wipe ALL localStorage, sessionStorage, cookies, IndexedDB & SW Cache Storage and prompt Shop Login as a fresh device
    if (typeof window.logoutShop === 'function') {
        return await window.logoutShop({ systemInitiated: true, reason: 'staff_logout' });
    }

    if (typeof clearAllTenantLocalData === 'function') {
        await clearAllTenantLocalData();
    }
    if (typeof window.purgeDeviceCookiesAndCaches === 'function') {
        await window.purgeDeviceCookiesAndCaches();
    }
    if (typeof openShopAuthModal === 'function') {
        openShopAuthModal(true);
    } else {
        lockTerminal(false);
    }
    enforcePermissions();
    showToast("Logged out & local cache cleared. Sign in to continue.");
    return true;
}
window.logoutStaff = logoutStaff;

function lockSystem() { 
    lockTerminal();
}
window.lockSystem = lockSystem;

// 🔒 RBAC Access Verification & UI Guards
function isMenuPinSessionActive() {
    if (typeof window !== 'undefined' && window._menuAdminPinAuthorizedUntil && Date.now() < window._menuAdminPinAuthorizedUntil) {
        return true;
    }
    try {
        if (typeof sessionStorage !== 'undefined') {
            const authUntil = Number(sessionStorage.getItem('billnaw_admin_pin_auth_until') || 0);
            if (authUntil > Date.now()) return true;
        }
    } catch (e) {}
    return false;
}
window.isMenuPinSessionActive = isMenuPinSessionActive;

function canStaffAccessTab(staff, tabId) {
    if (!staff || !staff.role || !tabId) return false;
    const normRole = normalizeRole(staff.role);

    if (normRole === ROLES.ADMIN) return true;

    // Shop-wide baseline: EVERY authenticated staff role can open Settings (scoped to Printer, Updates & Staff Logout)
    if (tabId === 'settings') return true;

    if (normRole === ROLES.MANAGER) {
        // Admin-only areas: Staff Hub, Devices, WhatsApp Marketing (Manager has Full Reports)
        if (['staff', 'devices', 'whatsapp'].includes(tabId)) return false;
        return ['pos', 'tables', 'kds', 'menu', 'inventory', 'khata', 'customers', 'dashboard'].includes(tabId);
    }

    if (normRole === ROLES.CASHIER) {
        return ['pos', 'tables', 'customers', 'khata', 'menu', 'dashboard'].includes(tabId);
    }

    if (normRole === ROLES.CHEF) {
        return ['kds'].includes(tabId);
    }

    if (normRole === ROLES.SERVER) {
        if (tabId === 'menu' && isMenuPinSessionActive()) {
            return true;
        }
        return ['tables', 'pos'].includes(tabId);
    }

    return false;
}
window.canStaffAccessTab = canStaffAccessTab;

function enforcePermissions() {
    const active = (typeof currentStaff !== 'undefined' && currentStaff) ? currentStaff : (typeof window !== 'undefined' ? window.currentStaff : null);
    const navMenu = document.getElementById('nav-menu');
    const navSettings = document.getElementById('nav-settings');
    const navReports = document.getElementById('nav-dashboard');
    const navInventory = document.getElementById('nav-inventory');
    const navKhata = document.getElementById('nav-khata');
    const navTables = document.getElementById('nav-tables');
    const navCustomers = document.getElementById('nav-customers');
    const navKds = document.getElementById('nav-kds');

    if (!active || !active.role) {
        ['nav-menu', 'nav-settings', 'nav-dashboard', 'nav-inventory', 'nav-khata', 'nav-tables', 'nav-customers'].forEach(id => {
            const el = document.getElementById(id);
            if (el) el.classList.add('locked');
        });
        if (navKds) navKds.style.display = 'none';
        if (typeof applySettingsRoleRestrictions === 'function') {
            applySettingsRoleRestrictions();
        }
        return;
    }

    const normRole = normalizeRole(active.role);

    if (normRole === ROLES.ADMIN) {
        ['nav-menu', 'nav-settings', 'nav-dashboard', 'nav-inventory', 'nav-khata', 'nav-tables', 'nav-customers'].forEach(id => {
            const el = document.getElementById(id);
            if (el) el.classList.remove('locked');
        });
    } else if (normRole === ROLES.MANAGER) {
        if (navReports) navReports.classList.remove('locked');
        if (navSettings) navSettings.classList.remove('locked');
        if (navMenu) navMenu.classList.remove('locked');
        if (navInventory) navInventory.classList.remove('locked');
        if (navKhata) navKhata.classList.remove('locked');
        if (navTables) navTables.classList.remove('locked');
        if (navCustomers) navCustomers.classList.remove('locked');
        const resetTile = document.getElementById('settingTileResetAllData');
        if (resetTile) resetTile.style.opacity = '0.5';
    } else if (normRole === ROLES.CASHIER) {
        if (navReports) navReports.classList.remove('locked');
        if (navSettings) navSettings.classList.remove('locked');
        if (navInventory) navInventory.classList.add('locked');
        if (navMenu) navMenu.classList.remove('locked');
        if (navKhata) navKhata.classList.remove('locked');
        if (navTables) navTables.classList.remove('locked');
        if (navCustomers) navCustomers.classList.remove('locked');
    } else if (normRole === ROLES.CHEF) {
        if (navReports) navReports.classList.add('locked');
        if (navSettings) navSettings.classList.remove('locked');
        if (navInventory) navInventory.classList.add('locked');
        if (navMenu) navMenu.classList.add('locked');
        if (navKhata) navKhata.classList.add('locked');
        if (navCustomers) navCustomers.classList.add('locked');
    } else if (normRole === ROLES.SERVER) {
        if (navReports) navReports.classList.add('locked');
        if (navSettings) navSettings.classList.remove('locked');
        if (navInventory) navInventory.classList.add('locked');
        if (navMenu) {
            if (isMenuPinSessionActive()) navMenu.classList.remove('locked');
            else navMenu.classList.add('locked');
        }
        if (navKhata) navKhata.classList.add('locked');
        if (navCustomers) navCustomers.classList.add('locked');
        if (navTables) navTables.classList.remove('locked');
    }

    // Dynamic settings role enforcement + dashboard role scoping + hide Admin-only triggers
    if (typeof applySettingsRoleRestrictions === 'function') {
        applySettingsRoleRestrictions();
    }
    if (typeof applyDashboardRoleRestrictions === 'function') {
        applyDashboardRoleRestrictions();
    }
    try {
        const isAdminRole = (normRole === ROLES.ADMIN);
        const waTabBtn = document.getElementById('custTabBtn-marketing');
        if (waTabBtn) waTabBtn.style.display = isAdminRole ? '' : 'none';
        document.querySelectorAll('.brand-edit-hint, [onclick*="openStoreProfileModal"], [onclick*="openActiveSessionsModal"]').forEach(el => {
            if (el.closest('#settings')) return; // Settings hub manages its own tiles
            el.style.display = isAdminRole ? '' : 'none';
        });
    } catch (_) {}

    // Dynamic KDS Role Presentation: present solely for Chef or for Supervisor on KDS-assigned terminal
    if (navKds) {
        const isKdsStation = (typeof getStationProfile === 'function' ? getStationProfile() : (typeof localStorage !== 'undefined' ? localStorage.getItem('billnaw_station_profile') : null)) === 'KDS';
        if (normRole === ROLES.CHEF || (isKdsStation && (normRole === ROLES.ADMIN || normRole === ROLES.MANAGER))) {
            navKds.style.display = 'flex';
        } else {
            navKds.style.display = 'none';
        }
    }

    // Dedicated Tables Floor View: accessible on 5-tab bar for all counter, floor server and admin profiles
    if (navTables) {
        const isKds = normRole === ROLES.CHEF || (typeof getStationProfile === 'function' && getStationProfile() === 'KDS');
        navTables.style.display = isKds ? 'none' : 'flex';
    }
}
window.enforcePermissions = enforcePermissions;

// 🔐 First-Login Mandatory PIN Change Modal Controllers
let pendingFirstLoginStaff = null;
let _pendingFirstLoginOtp = '';
window.pendingFirstLoginStaff = pendingFirstLoginStaff;

function openFirstLoginPinModal(staff, currentOtp = '') {
    if (!staff) return;
    pendingFirstLoginStaff = staff;
    _pendingFirstLoginOtp = String(currentOtp || '').trim();
    window.pendingFirstLoginStaff = pendingFirstLoginStaff;

    const modal = document.getElementById('firstLoginPinModal');
    if (!modal) return;

    const nameEl = document.getElementById('firstLoginStaffName');
    const roleEl = document.getElementById('firstLoginStaffRole');
    const avatarEl = document.getElementById('firstLoginStaffAvatar');
    const newPinInput = document.getElementById('firstLoginNewPin');
    const confirmPinInput = document.getElementById('firstLoginConfirmPin');
    const errorEl = document.getElementById('firstLoginPinError');

    const initials = staff.name ? staff.name.split(' ').map(n => n[0]).join('').substring(0, 2).toUpperCase() : 'ST';
    const norm = normalizeRole(staff.role);
    const roleCls = `role-${norm.toLowerCase().replace(/\s+/g, '-')}`;

    if (nameEl) nameEl.textContent = staff.name;
    if (roleEl) {
        roleEl.textContent = staff.role;
        roleEl.className = `staff-badge ${roleCls}`;
    }
    if (avatarEl) avatarEl.textContent = initials;

    if (newPinInput) newPinInput.value = '';
    if (confirmPinInput) confirmPinInput.value = '';
    if (errorEl) errorEl.style.display = 'none';

    // Hide login overlay & display intercept modal
    const loginOverlay = document.getElementById('loginOverlay');
    if (loginOverlay) loginOverlay.style.display = 'none';

    modal.style.display = 'flex';
    setTimeout(() => {
        if (newPinInput) newPinInput.focus();
    }, 100);
}
window.openFirstLoginPinModal = openFirstLoginPinModal;

function cancelFirstLoginPin() {
    const modal = document.getElementById('firstLoginPinModal');
    if (modal) modal.style.display = 'none';
    const newPinInput = document.getElementById('firstLoginNewPin');
    const confirmPinInput = document.getElementById('firstLoginConfirmPin');
    const errorEl = document.getElementById('firstLoginPinError');
    if (newPinInput) newPinInput.value = '';
    if (confirmPinInput) confirmPinInput.value = '';
    if (errorEl) errorEl.style.display = 'none';

    pendingFirstLoginStaff = null;
    _pendingFirstLoginOtp = '';
    window.pendingFirstLoginStaff = null;
    lockTerminal(false); // Return to loginOverlay in locked state
}
window.cancelFirstLoginPin = cancelFirstLoginPin;
window.cancelFirstLoginPinChange = cancelFirstLoginPin;

let _firstLoginPinInFlight = false;
async function submitFirstLoginPin() {
    if (_firstLoginPinInFlight) return;
    _firstLoginPinInFlight = true;
    try {
    const newPinInput = document.getElementById('firstLoginNewPin');
    const confirmPinInput = document.getElementById('firstLoginConfirmPin');
    const errorEl = document.getElementById('firstLoginPinError');
    const errorTextEl = document.getElementById('firstLoginPinErrorText');

    function showError(msg) {
        if (errorEl && errorTextEl) {
            errorTextEl.textContent = msg;
            errorEl.style.display = 'flex';
        } else {
            showToast(msg, 'warning');
        }
    }

    const newPin = (newPinInput?.value || '').trim();
    const confirmPin = (confirmPinInput?.value || '').trim();

    // Rule 1: Exactly 4 numeric digits
    if (!/^\d{4}$/.test(newPin)) {
        showError("PIN must be exactly 4 numeric digits.");
        if (newPinInput) newPinInput.focus();
        return;
    }

    // Rule 2: Reject trivial, repetitive, and sequential PINs (e.g. 0000, 1111, 2222, 1234, 4321, 0123, 9876)
    if (/^(\d)\1{3}$/.test(newPin) || newPin === '1234' || newPin === '4321' || newPin === '0123' || newPin === '9876' || newPin === '1111') {
        showError("For security, please choose a non-trivial PIN (cannot be repetitive like 0000, 1111 or sequential like 1234, 4321).");
        if (typeof showToast === 'function') {
            showToast("⚠️ Please choose a stronger, non-trivial PIN (avoid 0000, 1111, 1234, etc.).");
        }
        if (newPinInput) newPinInput.focus();
        return;
    }

    // Rule 3: Match confirmation PIN
    if (newPin !== confirmPin) {
        showError("PINs do not match. Please verify your confirmation PIN.");
        if (confirmPinInput) confirmPinInput.focus();
        return;
    }

    const targetStaff = pendingFirstLoginStaff || staffList.find(s => s.id === selectedLoginStaffId);
    if (!targetStaff) {
        showError("Unable to identify active staff account.");
        return;
    }

    // Rule 4: Store uniqueness check
    for (const s of staffList) {
        if (String(s.id) === String(targetStaff.id)) continue;
        const isMatch = await verifyStaffPin(s, newPin);
        if (isMatch) {
            showError("This PIN is already assigned to another staff member. Please choose a unique PIN.");
            if (newPinInput) newPinInput.focus();
            return;
        }
    }

    // Authoritative first-login PIN setup on backend (persists via SA Firestore + mints signed staffToken)
    let serverPinSalt = null;
    let serverPinHash = null;
    let serverAdminPinHash = null;
    let serverStaffToken = null;
    const submittedFirstOtp = String(_pendingFirstLoginOtp || targetStaff.initialOtp || '').trim();
    const activeShopToken = (typeof localStorage !== 'undefined' && localStorage.getItem('billnaw_auth_token'))
        || (typeof sessionStorage !== 'undefined' && sessionStorage.getItem('billnaw_auth_token'))
        || '';
    const activeStoreCode = String(
        (typeof shopProfile !== 'undefined' && shopProfile?.storeCode)
        || (typeof localStorage !== 'undefined' && (localStorage.getItem('billnaw_store_code') || localStorage.getItem('billnaw_shop_code')))
        || ''
    ).trim().toUpperCase();
    const isOnlineNow = (typeof navigator === 'undefined' || navigator.onLine !== false);

    if (activeShopToken && activeStoreCode && submittedFirstOtp && isOnlineNow && typeof fetch === 'function') {
        const controller = (typeof AbortController !== 'undefined') ? new AbortController() : null;
        const timeoutId = controller ? setTimeout(() => controller.abort(), 4000) : null;
        try {
            const firstPinRes = await fetch('/api/auth/staff-first-login-pin', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    storeCode: activeStoreCode,
                    staffId: targetStaff.id,
                    currentOtp: submittedFirstOtp,
                    newPin
                }),
                signal: controller ? controller.signal : undefined
            });
            if (timeoutId) clearTimeout(timeoutId);
            const firstPinData = await firstPinRes.json().catch(() => null);
            if (firstPinRes.ok && firstPinData && firstPinData.success) {
                serverPinSalt = firstPinData.pinSalt || null;
                serverPinHash = firstPinData.pinHash || null;
                serverAdminPinHash = firstPinData.adminPinHash || null;
                serverStaffToken = firstPinData.staffToken || null;
            } else if (firstPinRes.status >= 400 && firstPinData && firstPinData.error) {
                showError(firstPinData.error);
                return;
            } else if (firstPinRes.status >= 500) {
                showError("Cloud server temporarily unavailable. Please try again in a moment.");
                return;
            }
        } catch (_) {
            if (timeoutId) clearTimeout(timeoutId);
            // Offline-safe fallback continues locally when unreachable/timed out
        }
    }

    // Stale-async guard: abort if tenant switched or logout started mid-request
    if (typeof window !== 'undefined' && window._billnawLoggingOut) return;
    const currentStoreNow = String(
        (typeof shopProfile !== 'undefined' && shopProfile?.storeCode)
        || (typeof localStorage !== 'undefined' && (localStorage.getItem('billnaw_store_code') || localStorage.getItem('billnaw_shop_code')))
        || ''
    ).trim().toUpperCase();
    if (activeStoreCode && currentStoreNow && currentStoreNow !== activeStoreCode) return;

    // Cryptographic Salt & SHA-256 Digest
    const newSalt = serverPinSalt || generatePinSalt();
    const newHash = serverPinHash || await hashPin(newPin, newSalt);
    const preservedRole = normalizeRole(targetStaff.role || 'Cashier');
    const derivedStationProfile = targetStaff.stationProfile || (
        preservedRole === ROLES.CHEF ? 'KDS' :
        (preservedRole === ROLES.SERVER ? 'WAITER_MOBILE' :
        (preservedRole === ROLES.ADMIN ? 'ADMIN_MASTER' : 'BILLING_COUNTER'))
    );

    targetStaff.role = preservedRole;
    targetStaff.stationProfile = derivedStationProfile;
    targetStaff.pin_salt = newSalt;
    targetStaff.pin_hash = newHash;
    targetStaff.pinSalt = newSalt;
    targetStaff.pinHash = newHash;
    targetStaff.mustChangePin = false;
    targetStaff.otpConsumed = true;
    targetStaff.otpFailedAttempts = 0;
    delete targetStaff.initialOtp;
    delete targetStaff.otp;
    targetStaff.otpHash = null;
    targetStaff.updatedAt = new Date().toISOString();
    delete targetStaff.pin; // Purge plaintext PIN

    // Update staffList reference
    const idx = staffList.findIndex(s => String(s.id) === String(targetStaff.id));
    if (idx !== -1) {
        staffList[idx] = { ...targetStaff };
    }
    if (typeof window !== 'undefined' && Array.isArray(window.staffList)) {
        const wIdx = window.staffList.findIndex(s => String(s.id) === String(targetStaff.id));
        if (wIdx !== -1) {
            window.staffList[wIdx] = { ...targetStaff };
        } else {
            window.staffList.push({ ...targetStaff });
        }
    }

    // Persist locally first (never trigger REST /api/sync/* before storing serverStaffToken)
    saveToLocal();
    try {
        localStorage.setItem('billnaw_store_staff', JSON.stringify(staffList));
    } catch(e) {}
    const shouldUpdateProfileAdminPin = targetStaff.role === 'Admin' && (
        Boolean(serverAdminPinHash) || String(targetStaff.id) === '1' || String(targetStaff.id) === 'admin'
    );
    if (shouldUpdateProfileAdminPin) {
        const nextAdminPinHash = serverAdminPinHash || (typeof hashString === 'function' ? hashString(newPin) : newHash);
        if (typeof shopProfile !== 'undefined' && shopProfile) {
            shopProfile.adminPinHash = nextAdminPinHash;
            shopProfile.adminPinSalt = newSalt;
            shopProfile.adminSaltedPinHash = newHash;
        }
        try {
            localStorage.setItem('billnaw_admin_pin_hash', nextAdminPinHash);
        } catch(e) {}
    }
    if (typeof idb !== 'undefined' && idb.set) {
        idb.set('cafe_staff', staffList).catch(() => {});
    }
    renderStaffManagementUI();
    renderLoginStaffPicker();

    // Close modal & unlock POS with signed staffToken ALREADY in storage (zero 401 race)
    const modal = document.getElementById('firstLoginPinModal');
    if (modal) modal.style.display = 'none';
    if (newPinInput) newPinInput.value = '';
    if (confirmPinInput) confirmPinInput.value = '';
    if (errorEl) errorEl.style.display = 'none';

    pendingFirstLoginStaff = null;
    _pendingFirstLoginOtp = '';
    window.pendingFirstLoginStaff = null;

    if (serverStaffToken) {
        try {
            localStorage.setItem('billnaw_staff_token', serverStaffToken);
            sessionStorage.setItem('billnaw_staff_token', serverStaffToken);
        } catch (e) {}
        unlockTerminal(targetStaff, true, { preserveStaffToken: true });
        _refreshFirebaseAuthOnStaffChange();
    } else {
        unlockTerminal(targetStaff);
        Promise.resolve(requestSignedStaffToken(targetStaff, newPin)).then((tok) => {
            if (tok) _refreshFirebaseAuthOnStaffChange();
            if (shouldUpdateProfileAdminPin && typeof persistProfile === 'function') persistProfile();
            if (preservedRole === 'Admin' && typeof persistStaffToFirestore === 'function') persistStaffToFirestore(targetStaff);
        }).catch(() => {});
    }
    showToast(`Private PIN configured successfully! Welcome, ${targetStaff.name} (${targetStaff.role})!`, "success");
    } finally {
        _firstLoginPinInFlight = false;
    }
}
window.submitFirstLoginPin = submitFirstLoginPin;
window.submitFirstLoginPinChange = submitFirstLoginPin;
window.confirmFirstLoginPin = submitFirstLoginPin;

// ========================================================
// 🔐 MASTER ADMIN FORGOT PIN & EMAIL OTP RESET CONTROLLERS
// ========================================================

let forgotPinCooldownTimer = null;
let forgotPinCooldownSeconds = 0;

function openAdminForgotPinModal(targetStaffId = null) {
    const modal = document.getElementById('adminForgotPinModal');
    if (!modal) return;
    modal.style.display = 'flex';

    // Populate staff profile selector with selective roles
    const staffSelect = document.getElementById('forgotPinStaffSelect');
    const sList = (typeof staffList !== 'undefined' && Array.isArray(staffList) && staffList.length > 0)
        ? staffList
        : ((typeof window !== 'undefined' && Array.isArray(window.staffList) && window.staffList.length > 0)
            ? window.staffList
            : [{ id: 1, name: 'Store Owner', role: 'Admin' }]);

    const preferredStaffId = targetStaffId || (typeof selectedLoginStaffId !== 'undefined' ? selectedLoginStaffId : null);
    if (staffSelect) {
        const esc = typeof escapeHtml === 'function' ? escapeHtml : (str => String(str || '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])));
        staffSelect.innerHTML = sList.map(s => {
            const roleLabel = normalizeRole(s.role || 'Admin');
            const isSelected = preferredStaffId
                ? (String(s.id) === String(preferredStaffId))
                : (roleLabel === 'Admin');
            return `<option value="${esc(String(s.id))}" data-role="${esc(roleLabel)}" ${isSelected ? 'selected' : ''}>${esc(s.name || roleLabel)} (${esc(roleLabel)})</option>`;
        }).join('');
    }

    const emailInput = document.getElementById('forgotPinEmailInput');
    const ownerEmail = (typeof shopProfile !== 'undefined' && (shopProfile?.ownerEmail || shopProfile?.email)) ||
        localStorage.getItem('billnaw_auth_email') ||
        localStorage.getItem('billnaw_owner_email') ||
        localStorage.getItem('billnaw_shop_email') || '';
    if (emailInput) {
        emailInput.value = ownerEmail;
        setTimeout(() => emailInput.focus(), 60);
    }

    const s1 = document.getElementById('forgotPinStep1');
    const s2 = document.getElementById('forgotPinStep2');
    if (s1) s1.style.display = 'block';
    if (s2) s2.style.display = 'none';

    const fb1 = document.getElementById('forgotPinStep1Feedback');
    const fb2 = document.getElementById('forgotPinFeedback');
    if (fb1) fb1.innerHTML = '';
    if (fb2) fb2.innerHTML = '';
}
window.openAdminForgotPinModal = openAdminForgotPinModal;

function closeAdminForgotPinModal() {
    const modal = document.getElementById('adminForgotPinModal');
    if (modal) modal.style.display = 'none';
    if (forgotPinCooldownTimer) {
        clearInterval(forgotPinCooldownTimer);
        forgotPinCooldownTimer = null;
    }
}
window.closeAdminForgotPinModal = closeAdminForgotPinModal;

async function submitAdminForgotPinOtpRequest() {
    const emailInput = document.getElementById('forgotPinEmailInput');
    const email = (emailInput?.value || '').trim();
    const fb = document.getElementById('forgotPinStep1Feedback');
    const btn = document.getElementById('btnForgotPinSendOtp');

    if (!email || !email.includes('@')) {
        if (fb) fb.innerHTML = '<span style="color: #DC2626; font-size: 12px; font-weight: 600;">Please enter a valid store owner email address.</span>';
        if (emailInput) emailInput.focus();
        return;
    }

    if (fb) fb.innerHTML = '<span style="color: var(--primary); font-size: 12px;">Sending verification code...</span>';
    if (btn) btn.disabled = true;

    try {
        const storeCode = (typeof shopProfile !== 'undefined' && shopProfile?.storeCode) || localStorage.getItem('billnaw_store_code') || '';
        const res = await fetch('/api/auth/admin-forgot-pin/send-otp', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email, storeCode })
        });
        const data = await res.json();

        if (data.success) {
            if (data.otpTicket) {
                window._adminForgotPinTicket = data.otpTicket;
                try {
                    sessionStorage.setItem('billnaw_admin_pin_ticket', data.otpTicket);
                } catch(e) {}
            }
            const s1 = document.getElementById('forgotPinStep1');
            const s2 = document.getElementById('forgotPinStep2');
            const displayEl = document.getElementById('forgotPinTargetEmailDisplay');
            if (s1) s1.style.display = 'none';
            if (s2) s2.style.display = 'block';
            if (displayEl) displayEl.textContent = data.email || email;

            startForgotPinCooldown(data.cooldownSeconds || 60);

            if (data.devOtp) {
                showToast(`[DEV/TEST] Verification code: ${data.devOtp}`, "info");
            } else {
                showToast("Verification code dispatched to your email!", "success");
            }

            const otpInput = document.getElementById('forgotPinOtpInput');
            if (otpInput) {
                otpInput.value = data.devOtp || '';
                setTimeout(() => otpInput.focus(), 80);
            }
        } else {
            if (fb) fb.innerHTML = `<span style="color: #DC2626; font-size: 12px; font-weight: 600;">${_staffEsc(data.error || 'Failed to dispatch verification code.')}</span>`;
        }
    } catch (err) {
        if (fb) fb.innerHTML = `<span style="color: #DC2626; font-size: 12px; font-weight: 600;">Network error: ${_staffEsc(err.message)}</span>`;
    } finally {
        if (btn) btn.disabled = false;
    }
}
window.submitAdminForgotPinOtpRequest = submitAdminForgotPinOtpRequest;

function startForgotPinCooldown(seconds) {
    if (forgotPinCooldownTimer) clearInterval(forgotPinCooldownTimer);
    forgotPinCooldownSeconds = seconds;
    const cooldownEl = document.getElementById('forgotPinCooldownText');

    function update() {
        if (!cooldownEl) return;
        if (forgotPinCooldownSeconds > 0) {
            cooldownEl.textContent = `Resend in ${forgotPinCooldownSeconds}s`;
            forgotPinCooldownSeconds--;
        } else {
            cooldownEl.textContent = '';
            clearInterval(forgotPinCooldownTimer);
            forgotPinCooldownTimer = null;
        }
    }
    update();
    forgotPinCooldownTimer = setInterval(update, 1000);
}

async function resendAdminForgotPinOtp() {
    if (forgotPinCooldownSeconds > 0) {
        showToast(`Please wait ${forgotPinCooldownSeconds}s before requesting a new code.`, "warning");
        return;
    }
    const emailInput = document.getElementById('forgotPinEmailInput');
    const email = (emailInput?.value || '').trim();
    if (!email) return;

    try {
        const storeCode = (typeof shopProfile !== 'undefined' && shopProfile?.storeCode) || localStorage.getItem('billnaw_store_code') || '';
        const res = await fetch('/api/auth/admin-forgot-pin/send-otp', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email, storeCode })
        });
        const data = await res.json();
        if (data.success) {
            if (data.otpTicket) {
                window._adminForgotPinTicket = data.otpTicket;
                try {
                    sessionStorage.setItem('billnaw_admin_pin_ticket', data.otpTicket);
                } catch(e) {}
            }
            startForgotPinCooldown(data.cooldownSeconds || 60);
            if (data.devOtp) {
                showToast(`[DEV/TEST] Fresh code: ${data.devOtp}`, "info");
                const otpInput = document.getElementById('forgotPinOtpInput');
                if (otpInput) otpInput.value = data.devOtp;
            } else {
                showToast("A fresh verification code has been dispatched.", "success");
            }
        } else {
            showToast(data.error || "Failed to resend code.", "error");
        }
    } catch (e) {
        showToast("Error requesting code: " + e.message, "error");
    }
}
window.resendAdminForgotPinOtp = resendAdminForgotPinOtp;

async function submitAdminForgotPinReset() {
    const emailInput = document.getElementById('forgotPinEmailInput');
    const otpInput = document.getElementById('forgotPinOtpInput');
    const newPinInput = document.getElementById('forgotPinNewPinInput');
    const confirmPinInput = document.getElementById('forgotPinConfirmPinInput');
    const staffSelect = document.getElementById('forgotPinStaffSelect');
    const fb = document.getElementById('forgotPinFeedback');
    const btn = document.getElementById('btnForgotPinSubmitReset');

    const rawEmail = (emailInput?.value || document.getElementById('forgotPinTargetEmailDisplay')?.textContent || (typeof shopProfile !== 'undefined' && (shopProfile?.ownerEmail || shopProfile?.email)) || localStorage.getItem('billnaw_auth_email') || '').trim();
    const email = rawEmail.toLowerCase();
    const otp = (otpInput?.value || '').trim();
    const newPin = (newPinInput?.value || '').trim();
    const confirmPin = (confirmPinInput?.value || '').trim();
    const selectedStaffIdVal = staffSelect ? staffSelect.value : null;

    const otpTicket = window._adminForgotPinTicket || (function() {
        try { return sessionStorage.getItem('billnaw_admin_pin_ticket') || ''; } catch(e) { return ''; }
    })();

    if (!/^\d{6}$/.test(otp)) {
        if (fb) fb.innerHTML = '<span style="color: #DC2626; font-size: 12px; font-weight: 600;">OTP must be exactly 6 numeric digits.</span>';
        if (otpInput) otpInput.focus();
        return;
    }
    if (!/^\d{4}$/.test(newPin)) {
        if (fb) fb.innerHTML = '<span style="color: #DC2626; font-size: 12px; font-weight: 600;">PIN must be exactly 4 numeric digits.</span>';
        if (newPinInput) newPinInput.focus();
        return;
    }
    if (/^(\d)\1{3}$/.test(newPin) || ['0000', '1111', '1234', '4321', '0123', '9876'].includes(newPin)) {
        if (fb) fb.innerHTML = '<span style="color: #DC2626; font-size: 12px; font-weight: 600;">Please choose a stronger, non-trivial PIN (avoid 0000, 1111, 1234, etc.).</span>';
        if (newPinInput) newPinInput.focus();
        return;
    }
    if (newPin !== confirmPin) {
        if (fb) fb.innerHTML = '<span style="color: #DC2626; font-size: 12px; font-weight: 600;">Confirmation PIN does not match.</span>';
        if (confirmPinInput) confirmPinInput.focus();
        return;
    }

    const sList = (typeof staffList !== 'undefined' && Array.isArray(staffList)) ? staffList : (window.staffList || []);
    let targetStaff = null;
    if (selectedStaffIdVal) {
        targetStaff = sList.find(s => String(s.id) === String(selectedStaffIdVal));
    }
    if (!targetStaff) {
        targetStaff = sList.find(s => s.role === 'Admin') || sList[0] || { id: 1, name: 'Store Owner', role: 'Admin' };
    }

    // Store uniqueness check across other staff profiles
    for (const s of sList) {
        if (String(s.id) === String(targetStaff.id)) continue;
        const isMatch = await verifyStaffPin(s, newPin);
        if (isMatch) {
            if (fb) fb.innerHTML = '<span style="color: #DC2626; font-size: 12px; font-weight: 600;">This PIN is already assigned to another staff member. Please choose a unique PIN.</span>';
            if (newPinInput) newPinInput.focus();
            return;
        }
    }

    const preservedRole = normalizeRole(targetStaff.role || 'Admin');
    if (fb) fb.innerHTML = `<span style="color: var(--primary); font-size: 12px;">Verifying &amp; resetting PIN for ${_staffEsc(targetStaff.name)} (${_staffEsc(preservedRole)})...</span>`;
    if (btn) btn.disabled = true;

    try {
        const storeCode = (typeof shopProfile !== 'undefined' && shopProfile?.storeCode) || localStorage.getItem('billnaw_store_code') || '';
        const res = await fetch('/api/auth/admin-forgot-pin/reset', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                email,
                otp,
                newPin,
                storeCode,
                staffId: targetStaff.id,
                staffName: targetStaff.name,
                role: preservedRole,
                otpTicket
            })
        });
        const data = await res.json();

        if (data.success) {
            window._adminForgotPinTicket = null;
            try { sessionStorage.removeItem('billnaw_admin_pin_ticket'); } catch(e) {}
            const salt = data.pinSalt || (typeof generatePinSalt === 'function' ? generatePinSalt() : null);
            if (!salt) throw new Error('Unable to generate cryptographic salt for PIN reset.');
            const saltedHash = data.pinHash || (typeof hashPin === 'function' ? await hashPin(newPin, salt) : null);
            if (!saltedHash) throw new Error('Unable to hash reset PIN securely.');
            const validPinHash = data.adminPinHash || (typeof hashString === 'function' ? hashString(newPin) : saltedHash);
            if (preservedRole === 'Admin') {
                if (typeof shopProfile !== 'undefined') {
                    if (!shopProfile) shopProfile = {};
                    shopProfile.adminPinHash = validPinHash;
                    shopProfile.adminPinSalt = salt;
                    shopProfile.adminSaltedPinHash = saltedHash;
                }
                try {
                    localStorage.setItem('billnaw_admin_pin_hash', validPinHash);
                } catch(e) {}
            }
            const derivedStationProfile = targetStaff.stationProfile || (
                preservedRole === ROLES.CHEF ? 'KDS' :
                (preservedRole === ROLES.SERVER ? 'WAITER_MOBILE' :
                (preservedRole === ROLES.ADMIN ? 'ADMIN_MASTER' : 'BILLING_COUNTER'))
            );

            targetStaff.role = preservedRole;
            targetStaff.stationProfile = derivedStationProfile;
            targetStaff.pin_salt = salt;
            targetStaff.pin_hash = saltedHash;
            targetStaff.pinSalt = salt;
            targetStaff.pinHash = saltedHash;
            targetStaff.mustChangePin = false;
            targetStaff.otpConsumed = true;
            delete targetStaff.initialOtp;
            delete targetStaff.otp;
            targetStaff.otpHash = null;
            targetStaff.updatedAt = new Date().toISOString();
            delete targetStaff.pin;

            const idx = sList.findIndex(s => String(s.id) === String(targetStaff.id));
            if (idx !== -1) {
                sList[idx] = { ...targetStaff };
            } else {
                sList.push({ ...targetStaff });
            }
            if (typeof window !== 'undefined') {
                window.staffList = sList;
            }

            if (typeof saveToLocal === 'function') saveToLocal();
            if (typeof idb !== 'undefined' && idb.set) {
                idb.set('cafe_staff', sList).catch(() => {});
            }
            try {
                localStorage.setItem('billnaw_store_staff', JSON.stringify(sList));
            } catch(e) {}

            // /api/auth/admin-forgot-pin/reset already persisted the reset PIN + profile to Firestore server-side;
            // unlock and mint signed staffToken BEFORE any client REST profile/staff sync so strict mode never 401-locks
            renderStaffManagementUI();
            renderLoginStaffPicker();

            // Unlock and close modals
            closeAdminForgotPinModal();
            const pairModal = document.getElementById('deviceApprovalPinModal');
            if (pairModal) pairModal.style.display = 'none';
            const switchModal = document.getElementById('staffSwitchModal');
            if (switchModal) switchModal.style.display = 'none';

            if (targetStaff && typeof unlockTerminal === 'function') {
                unlockTerminal(targetStaff);
                Promise.resolve(requestSignedStaffToken(targetStaff, newPin)).then((tok) => {
                    if (tok) _refreshFirebaseAuthOnStaffChange();
                    if (preservedRole === 'Admin' && typeof persistProfile === 'function') persistProfile();
                    if (preservedRole === 'Admin' && typeof syncStaffRecordToCloud === 'function') {
                        syncStaffRecordToCloud(targetStaff).catch(() => {});
                    }
                }).catch(() => {});
            } else {
                const overlay = document.getElementById('loginOverlay');
                if (overlay) overlay.style.display = 'none';
            }

            showToast(`${targetStaff.name} (${preservedRole}) PIN updated & synced! Welcome back.`, "success");
        } else {
            if (fb) fb.innerHTML = `<span style="color: #DC2626; font-size: 12px; font-weight: 600;">${_staffEsc(data.error || 'Failed to reset PIN.')}</span>`;
        }
    } catch (err) {
        if (fb) fb.innerHTML = `<span style="color: #DC2626; font-size: 12px; font-weight: 600;">Network error: ${_staffEsc(err.message)}</span>`;
    } finally {
        if (btn) btn.disabled = false;
    }
}
window.submitAdminForgotPinReset = submitAdminForgotPinReset;


